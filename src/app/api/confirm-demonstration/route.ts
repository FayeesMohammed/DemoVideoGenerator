import { NextRequest, NextResponse } from "next/server";
import { generateDemoPlan } from "@/lib/demo-planner";
import {
  cancelJob,
  createJobStateToken,
  getJob,
  restoreJobFromToken,
  setJobStatus,
  updateJob,
} from "@/lib/job-manager";
import { isPythonBackendEnabled, proxyJson } from "@/lib/python-backend-client";

export const maxDuration = 300;

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { jobId, decision, jobStateToken } = body as {
      jobId?: string;
      decision?: "continue" | "stop";
      jobStateToken?: string;
    };

    if (!jobId || (decision !== "continue" && decision !== "stop")) {
      return NextResponse.json(
        { error: "Valid jobId and decision ('continue' or 'stop') are required." },
        { status: 400 }
      );
    }

    if (isPythonBackendEnabled()) {
      const pyRes = await proxyJson<{
        success: boolean;
        decision: string;
        status?: string;
        demo_plan?: unknown;
      }>(`/api/video-jobs/${encodeURIComponent(jobId)}/confirm`, {
        method: "POST",
        body: JSON.stringify({ decision }),
      });

      if (decision === "stop") {
        return NextResponse.json({
          success: true,
          jobId,
          decision: "stop",
          status: "cancelled",
          message: "Video generation cancelled. No recording was started.",
        });
      }

      return NextResponse.json({
        success: true,
        jobId,
        decision: "continue",
        status: "executing_actions",
        demoPlan: pyRes.demo_plan,
      });
    }

    const job = getJob(jobId) ?? restoreJobFromToken(jobStateToken);
    if (!job) {
      return NextResponse.json(
        { error: "Demonstration job not found." },
        { status: 404 }
      );
    }

    // Duplicate-request protection
    if (job.confirmedDecision) {
      return NextResponse.json(
        {
          error: `Job has already been confirmed with decision '${job.confirmedDecision}'.`,
          status: job.status,
          demoPlan: job.demoPlan,
        },
        { status: 409 }
      );
    }

    if (job.cancelled || job.status === "cancelled") {
      return NextResponse.json(
        { error: "Job was already cancelled." },
        { status: 409 }
      );
    }

    if (decision === "stop") {
      updateJob(jobId, { confirmedDecision: "stop" });
      cancelJob(jobId, "Video generation stopped by user due to missing functionalities.");
      return NextResponse.json({
        success: true,
        jobId,
        decision: "stop",
        status: "cancelled",
        message: "Video generation cancelled. No recording was started.",
      });
    }

    // Decision is "continue": build DemoPlan from trusted stored analysis
    if (!job.reportAnalysis || !job.verificationResults) {
      return NextResponse.json(
        { error: "Stored report analysis and verification results are missing for this job." },
        { status: 400 }
      );
    }

    setJobStatus(
      jobId,
      "generating_plan",
      "Generating demonstration plan from verified functionalities...",
      { confirmedDecision: "continue" }
    );

    const demoPlan = await generateDemoPlan(
      job.reportAnalysis.functionalities,
      job.verificationResults,
      "report",
      { targetUrl: job.websiteUrl }
    );

    if (demoPlan.steps.length === 0) {
      setJobStatus(
        jobId,
        "failed",
        "No verified demonstrable functionalities remain after excluding missing/unverified features."
      );
      return NextResponse.json(
        {
          error:
            "No verified demonstrable functionalities remain after excluding missing and unverified features.",
          jobId,
          demoPlan,
        },
        { status: 422 }
      );
    }

    const updatedJob = updateJob(jobId, {
      demoPlan,
      status: "executing_actions",
      statusMessage: "Demonstration plan finalized. Ready to record.",
    });

    return NextResponse.json({
      success: true,
      jobId,
      jobStateToken: updatedJob ? createJobStateToken(updatedJob) : undefined,
      decision: "continue",
      status: "executing_actions",
      demoPlan,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Confirmation failed";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
