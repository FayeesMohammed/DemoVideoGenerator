import { NextRequest, NextResponse } from "next/server";
import { getJob } from "@/lib/job-manager";
import { startRemoteNarrationJob } from "@/lib/narration-client";
import { NarrationProvider } from "@/lib/narration-types";
import { checkRateLimit } from "@/lib/security";
import { parseTimestampedScript } from "@/lib/speech-script-parser";

export const maxDuration = 300;

export async function POST(req: NextRequest) {
  const clientIp = req.headers.get("x-forwarded-for") || "local";
  const rate = checkRateLimit(`narration:${clientIp}`, 15, 60_000);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: `Rate limit exceeded. Retry in ${rate.retryAfterSeconds}s.` },
      { status: 429 }
    );
  }

  try {
    const body = await req.json();
    const {
      jobId,
      videoUrl,
      scriptText,
      voice = "en-US-GuyNeural",
      speakingSpeed = 1.0,
      ttsProvider = "edge",
      elevenlabsVoiceId,
    } = body as {
      jobId?: string;
      videoUrl?: string;
      scriptText?: string;
      voice?: string;
      speakingSpeed?: number;
      ttsProvider?: NarrationProvider;
      elevenlabsVoiceId?: string;
    };

    if (!scriptText || !scriptText.trim()) {
      return NextResponse.json(
        { error: "Timestamped speech script is required." },
        { status: 400 }
      );
    }

    // Validate script timestamps before sending to remote Python service
    const parsedSegments = parseTimestampedScript(scriptText);

    const storedJob = jobId ? getJob(jobId) : undefined;
    const resolvedVideoUrl = videoUrl || storedJob?.rawVideoUrl;
    if (!resolvedVideoUrl) {
      return NextResponse.json(
        { error: "A generated video URL or valid jobId is required." },
        { status: 400 }
      );
    }

    const remote = await startRemoteNarrationJob({
      videoUrl: resolvedVideoUrl,
      scriptText,
      voice,
      speakingSpeed: Number(speakingSpeed) || 1.0,
      ttsProvider: ttsProvider === "elevenlabs" ? "elevenlabs" : "edge",
      elevenlabsVoiceId,
      requestedJobId: jobId || undefined,
    });

    return NextResponse.json({
      success: true,
      remoteJobId: remote.jobId,
      status: remote.status,
      stage: remote.stage,
      segmentCount: parsedSegments.length,
    });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to start narration job.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
