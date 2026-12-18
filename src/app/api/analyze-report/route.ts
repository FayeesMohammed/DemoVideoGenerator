import { NextRequest, NextResponse } from "next/server";
import { verifyFunctionalities } from "@/lib/functionality-verifier";
import { createJob, createJobStateToken, setJobStatus, updateJob } from "@/lib/job-manager";
import { analyzeFunctionalityReport } from "@/lib/report-analyzer";
import { checkRateLimit, validatePublicUrl } from "@/lib/security";
import {
  isPythonBackendEnabled,
  pollPythonJob,
  proxyJson,
} from "@/lib/python-backend-client";

export const maxDuration = 300;

export async function POST(req: NextRequest) {
  const clientIp = req.headers.get("x-forwarded-for") || "local";
  const rate = checkRateLimit(`analyze:${clientIp}`, 15, 60_000);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: `Rate limit exceeded. Retry in ${rate.retryAfterSeconds}s.` },
      { status: 429 }
    );
  }

  let jobId: string | undefined;

  try {
    const body = await req.json();
    const { url, reportContent } = body as {
      url?: string;
      reportContent?: string;
    };

    if (!url || !reportContent || !reportContent.trim()) {
      return NextResponse.json(
        { error: "Website URL and functionality report content are required." },
        { status: 400 }
      );
    }

    const parsedUrl = await validatePublicUrl(url);

    if (isPythonBackendEnabled()) {
      const queued = await proxyJson<{ job_id: string }>("/api/report-jobs", {
        method: "POST",
        body: JSON.stringify({
          url: parsedUrl.toString(),
          report_content: reportContent,
        }),
      });
      const result = await pollPythonJob(queued.job_id);
      const analysis = (result.report_analysis || {}) as {
        summary?: string;
        technologies?: string[];
        functionalities?: unknown[];
      };
      const verifications = (result.verification_results || []) as Array<{ status?: string }>;
      const presentCount = verifications.filter((v) => v.status === "present").length;
      const missing = result.missing_functionalities || [];
      const unverified = result.unverified_functionalities || [];
      return NextResponse.json({
        success: true,
        jobId: queued.job_id,
        analysis: {
          totalFunctionalities: verifications.length,
          present: presentCount,
          missing: missing.length,
          unverified: unverified.length,
          summary: analysis.summary || "",
          technologies: analysis.technologies || [],
        },
        functionalities: analysis.functionalities || [],
        verificationResults: verifications,
        missingFunctionalities: missing,
        unverifiedFunctionalities: unverified,
        requiresConfirmation: Boolean(result.requires_confirmation),
      });
    }

    const job = createJob(parsedUrl.toString(), "report");
    jobId = job.jobId;

    setJobStatus(jobId, "analyzing_report", "Analysing functionality report...");
    const reportAnalysis = await analyzeFunctionalityReport(
      reportContent,
      parsedUrl.toString()
    );

    setJobStatus(jobId, "inspecting_website", "Inspecting website...", {
      reportAnalysis,
    });

    const verificationResults = await verifyFunctionalities(
      parsedUrl.toString(),
      reportAnalysis.functionalities,
      jobId,
      (msg) => {
        setJobStatus(jobId!, "verifying_functionalities", msg);
      }
    );

    // Sync verification status back into functionality records
    const resultMap = new Map(
      verificationResults.map((v) => [v.functionalityId, v])
    );
    const updatedFunctionalities = reportAnalysis.functionalities.map((fn) => {
      const v = resultMap.get(fn.id);
      return {
        ...fn,
        verificationStatus: v ? v.status : ("unverified" as const),
        verificationEvidence: v ? v.evidence : [],
      };
    });

    const updatedAnalysis = {
      ...reportAnalysis,
      functionalities: updatedFunctionalities,
    };

    const presentCount = verificationResults.filter(
      (v) => v.status === "present"
    ).length;
    const missingFunctionalities = verificationResults.filter(
      (v) => v.status === "missing"
    );
    const unverifiedFunctionalities = verificationResults.filter(
      (v) => v.status === "unverified"
    );

    const requiresConfirmation = missingFunctionalities.length > 0;

    const updatedJob = updateJob(jobId, {
      reportAnalysis: updatedAnalysis,
      verificationResults,
      status: requiresConfirmation
        ? "waiting_for_confirmation"
        : "generating_plan",
      statusMessage: requiresConfirmation
        ? "Waiting for user confirmation on missing functionalities."
        : "All checked functionalities verified. Ready to generate demonstration.",
    });

    return NextResponse.json({
      success: true,
      jobId,
      jobStateToken: updatedJob ? createJobStateToken(updatedJob) : undefined,
      analysis: {
        totalFunctionalities: verificationResults.length,
        present: presentCount,
        missing: missingFunctionalities.length,
        unverified: unverifiedFunctionalities.length,
        summary: updatedAnalysis.summary,
        technologies: updatedAnalysis.technologies,
      },
      functionalities: updatedFunctionalities,
      verificationResults,
      missingFunctionalities,
      unverifiedFunctionalities,
      requiresConfirmation,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Report analysis failed";
    if (jobId) {
      setJobStatus(jobId, "failed", message, { error: message });
    }
    return NextResponse.json({ error: message, jobId }, { status: 500 });
  }
}
