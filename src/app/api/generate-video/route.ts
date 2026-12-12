import fs from "fs";
import { NextRequest, NextResponse } from "next/server";
import { runAgenticSession } from "@/lib/browser-automation";
import { generateDemoPlan } from "@/lib/demo-planner";
import { DemoMode, SpeechSegment } from "@/lib/demo-types";
import {
  createJob,
  getJob,
  setJobStatus,
  updateJob,
} from "@/lib/job-manager";
import { checkRateLimit, validatePublicUrl } from "@/lib/security";
import {
  parseSpeechScript,
  synthesizeSpeechSegments,
  validateSpeechSegments,
} from "@/lib/speech-script";
import { muxNarrationAudio } from "@/lib/video-refiner-v2";

export async function POST(req: NextRequest) {
  const clientIp = req.headers.get("x-forwarded-for") || "local";
  const rate = checkRateLimit(`generate:${clientIp}`, 15, 60_000);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: `Rate limit exceeded. Retry in ${rate.retryAfterSeconds}s.` },
      { status: 429 }
    );
  }

  let activeJobId: string | undefined;

  try {
    const body = await req.json();
    const {
      url,
      mode,
      content,
      instructions,
      segments,
      rawScript,
      jobId: providedJobId,
    } = body as {
      url?: string;
      mode?: DemoMode;
      content?: string;
      instructions?: string;
      segments?: SpeechSegment[];
      rawScript?: string;
      jobId?: string;
    };

    const resolvedMode: DemoMode = mode || "script";
    const scriptText = (content ?? instructions ?? "").trim();

    if (resolvedMode === "speech") {
      if (!url) {
        return NextResponse.json(
          { error: "Website URL is required." },
          { status: 400 }
        );
      }

      const validSegments =
        Array.isArray(segments) && segments.length > 0
          ? validateSpeechSegments(segments)
          : rawScript?.trim()
            ? parseSpeechScript(rawScript)
            : [];

      if (validSegments.length === 0) {
        return NextResponse.json(
          { error: "At least one valid narration segment is required." },
          { status: 400 }
        );
      }

      const parsedUrl = await validatePublicUrl(url);
      const job =
        (providedJobId ? getJob(providedJobId) : undefined) ||
        createJob(parsedUrl.toString(), "speech");
      activeJobId = job.jobId;

      let cleanupDir: string | undefined;
      try {
        setJobStatus(
          activeJobId,
          "synthesizing_speech",
          "Synthesizing speech narration segments..."
        );

        const synth = await synthesizeSpeechSegments(validSegments, activeJobId);
        cleanupDir = synth.cleanupDir;

        setJobStatus(
          activeJobId,
          "executing_actions",
          "Recording synchronized browser demonstration..."
        );

        const result = await runAgenticSession(parsedUrl.toString(), {
          jobId: activeJobId,
          speechSegments: validSegments,
          targetTotalDuration: synth.totalDuration,
          onProgress: (msg, currentAction) => {
            setJobStatus(activeJobId!, "recording_video", msg, {
              currentAction,
            });
          },
        });

        if (!result.videoUrl) {
          throw new Error("Failed to record browser video.");
        }

        setJobStatus(
          activeJobId,
          "muxing_audio",
          "Synchronizing narration audio with recorded video..."
        );

        const narratedVideoUrl = await muxNarrationAudio(
          result.videoUrl,
          synth.combinedAudioPath
        );

        updateJob(activeJobId, {
          rawVideoUrl: narratedVideoUrl,
          actionsTaken: result.actionsTaken,
          status: "completed",
          statusMessage: "Narrated video ready.",
          completedAt: Date.now(),
        });

        return NextResponse.json({
          success: true,
          jobId: activeJobId,
          videoUrl: narratedVideoUrl,
          actions: result.actionsTaken,
          segments: validSegments,
        });
      } finally {
        if (cleanupDir) {
          try {
            fs.rmSync(cleanupDir, { recursive: true, force: true });
          } catch {
            // Ignore temp audio cleanup errors
          }
        }
      }
    }

    if (resolvedMode === "report") {
      // Report mode requires prior analysis & confirmation (or verified non-missing plan)
      if (!providedJobId) {
        return NextResponse.json(
          {
            error:
              "Report mode requires completing /api/analyze-report (and /api/confirm-demonstration if missing functionalities exist) first.",
          },
          { status: 400 }
        );
      }

      const job = getJob(providedJobId);
      if (!job) {
        return NextResponse.json(
          { error: "Demonstration job not found." },
          { status: 404 }
        );
      }
      activeJobId = job.jobId;

      if (job.cancelled || job.status === "cancelled") {
        return NextResponse.json(
          { error: "Demonstration job was cancelled." },
          { status: 409 }
        );
      }

      if (job.status === "waiting_for_confirmation") {
        return NextResponse.json(
          {
            error:
              "Missing functionalities require user confirmation via /api/confirm-demonstration before recording.",
          },
          { status: 409 }
        );
      }

      let demoPlan = job.demoPlan;
      if (!demoPlan) {
        if (!job.reportAnalysis || !job.verificationResults) {
          return NextResponse.json(
            { error: "Report analysis and verification results are missing." },
            { status: 400 }
          );
        }
        setJobStatus(
          activeJobId,
          "generating_plan",
          "Generating demonstration plan..."
        );
        demoPlan = await generateDemoPlan(
          job.reportAnalysis.functionalities,
          job.verificationResults,
          "report",
          { targetUrl: job.websiteUrl }
        );
        updateJob(activeJobId, { demoPlan });
      }

      if (demoPlan.steps.length === 0) {
        return NextResponse.json(
          { error: "No verified demonstrable steps are available in the plan." },
          { status: 422 }
        );
      }

      setJobStatus(
        activeJobId,
        "executing_actions",
        "Executing approved demonstration plan..."
      );

      const result = await runAgenticSession(job.websiteUrl, {
        jobId: activeJobId,
        demoPlan,
        onProgress: (msg, currentAction) => {
          setJobStatus(activeJobId!, "recording_video", msg, {
            currentAction,
          });
        },
      });

      if (!result.videoUrl) {
        throw new Error("Failed to record video.");
      }

      updateJob(activeJobId, {
        rawVideoUrl: result.videoUrl,
        actionsTaken: result.actionsTaken,
        status: "completed",
        statusMessage: "Video ready.",
        completedAt: Date.now(),
      });

      return NextResponse.json({
        success: true,
        jobId: activeJobId,
        videoUrl: result.videoUrl,
        actions: result.actionsTaken,
        demoPlan,
      });
    }

    // Script mode (default & backward compatible)
    if (!url || !scriptText) {
      return NextResponse.json(
        { error: "Website URL and demonstration script are required." },
        { status: 400 }
      );
    }

    const parsedUrl = await validatePublicUrl(url);
    const job =
      (providedJobId ? getJob(providedJobId) : undefined) ||
      createJob(parsedUrl.toString(), "script");
    activeJobId = job.jobId;

    setJobStatus(
      activeJobId,
      "analyzing_script",
      "Analysing script and inspecting website..."
    );

    const result = await runAgenticSession(parsedUrl.toString(), scriptText, {
      jobId: activeJobId,
      onProgress: (msg, currentAction) => {
        setJobStatus(activeJobId!, "executing_actions", msg, {
          currentAction,
        });
      },
    });

    if (!result.videoUrl) {
      throw new Error("Failed to record video or session failed.");
    }

    const demoPlan = await generateDemoPlan([], [], "script", {
      targetUrl: parsedUrl.toString(),
      scriptActions: result.actionsTaken,
    });

    updateJob(activeJobId, {
      demoPlan,
      rawVideoUrl: result.videoUrl,
      actionsTaken: result.actionsTaken,
      status: "completed",
      statusMessage: "Video ready.",
      completedAt: Date.now(),
    });

    return NextResponse.json({
      success: true,
      jobId: activeJobId,
      videoUrl: result.videoUrl,
      actions: result.actionsTaken,
      demoPlan,
    });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Internal Server Error";
    console.error("Generate API Error:", error);
    if (activeJobId) {
      setJobStatus(activeJobId, "failed", message, { error: message });
    }
    return NextResponse.json(
      { error: message, jobId: activeJobId },
      { status: 500 }
    );
  }
}
