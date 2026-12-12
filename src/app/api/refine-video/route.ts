import { NextRequest, NextResponse } from "next/server";
import { setJobStatus, updateJob } from "@/lib/job-manager";
import { refineVideo } from "@/lib/video-refiner-v2";

export const maxDuration = 300;

export async function POST(req: NextRequest) {
  let jobId: string | undefined;

  try {
    const body = await req.json();
    const { videoUrl, actions, jobId: bodyJobId } = body;
    jobId = bodyJobId;

    if (!videoUrl || !Array.isArray(actions)) {
      return NextResponse.json(
        { error: "Video URL and actions array are required." },
        { status: 400 }
      );
    }

    if (jobId) {
      setJobStatus(jobId, "refining_video", "Refining video with dynamic zoom...");
    }

    const refinedVideoUrl = await refineVideo(videoUrl, actions);

    if (jobId) {
      updateJob(jobId, {
        refinedVideoUrl,
        status: "completed",
        statusMessage: "Video ready.",
        completedAt: Date.now(),
      });
    }

    return NextResponse.json({
      success: true,
      videoUrl: refinedVideoUrl,
    });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Refinement processing failed";
    console.error("Refine API Error:", error);
    if (jobId) {
      setJobStatus(jobId, "failed", message, { error: message });
    }
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
