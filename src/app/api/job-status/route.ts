import { NextRequest, NextResponse } from "next/server";
import { cancelJob, getJob, subscribeToJob } from "@/lib/job-manager";
import {
  isPythonBackendEnabled,
  proxyJson,
  type PythonJobStatus,
} from "@/lib/python-backend-client";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const jobId = req.nextUrl.searchParams.get("jobId");
  if (!jobId) {
    return NextResponse.json({ error: "jobId is required" }, { status: 400 });
  }

  if (isPythonBackendEnabled()) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        let closed = false;
        req.signal.addEventListener("abort", () => {
          closed = true;
          try {
            controller.close();
          } catch {
            // Closed
          }
        });
        while (!closed) {
          try {
            const st = await proxyJson<PythonJobStatus>(
              `/api/jobs/${encodeURIComponent(jobId)}`
            );
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  jobId,
                  status: st.status,
                  statusMessage: st.message,
                  currentAction: st.current_action || undefined,
                  completedActions: st.completed_actions || [],
                })}\n\n`
              )
            );
            if (["completed", "failed", "cancelled"].includes(st.status)) {
              controller.close();
              break;
            }
          } catch {
            // Wait and retry until aborted
          }
          await new Promise((r) => setTimeout(r, 1200));
        }
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  }

  const initialJob = getJob(jobId) ?? {
    jobId,
    status: "executing_actions" as const,
    statusMessage: "Processing demonstration...",
    currentAction: undefined,
    completedActions: [],
    generatedSpeechScript: undefined,
  };

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    start(controller) {
      const send = (data: unknown) => {
        try {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(data)}\n\n`)
          );
        } catch {
          // Stream closed
        }
      };

      send({
        jobId: initialJob.jobId,
        status: initialJob.status,
        statusMessage: initialJob.statusMessage,
        currentAction: initialJob.currentAction,
        completedActions: initialJob.completedActions,
        generatedSpeechScript: initialJob.generatedSpeechScript,
      });

      const unsubscribe = subscribeToJob(jobId, (job) => {
        send({
          jobId: job.jobId,
          status: job.status,
          statusMessage: job.statusMessage,
          currentAction: job.currentAction,
          completedActions: job.completedActions,
          generatedSpeechScript: job.generatedSpeechScript,
        });

        if (
          job.status === "completed" ||
          job.status === "failed" ||
          job.status === "cancelled"
        ) {
          unsubscribe();
          try {
            controller.close();
          } catch {
            // Already closed
          }
        }
      });

      req.signal.addEventListener("abort", () => {
        unsubscribe();
        try {
          controller.close();
        } catch {
          // Already closed
        }
      });
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { jobId, action } = body as { jobId?: string; action?: string };
    if (!jobId || action !== "cancel") {
      return NextResponse.json(
        { error: "jobId and action='cancel' are required." },
        { status: 400 }
      );
    }

    if (isPythonBackendEnabled()) {
      const pyRes = await proxyJson<{ status: string }>(
        `/api/jobs/${encodeURIComponent(jobId)}/cancel`,
        { method: "POST" }
      );
      return NextResponse.json({ success: true, jobId, status: pyRes.status });
    }

    const cancelled = cancelJob(jobId, "Cancelled by user.");
    if (!cancelled) {
      return NextResponse.json({ error: "Job not found." }, { status: 404 });
    }

    return NextResponse.json({ success: true, jobId, status: cancelled.status });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Failed to cancel job";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
