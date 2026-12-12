import { NextRequest, NextResponse } from "next/server";
import {
  cancelRemoteNarrationJob,
  getRemoteNarrationStatus,
} from "@/lib/narration-client";

export const dynamic = "force-dynamic";

function toProxyMediaUrl(jobId: string, remotePath?: string | null): string | null {
  if (!remotePath) return null;
  const match = remotePath.match(/\/media\/(speech|audio|output)\/([^/?#]+)$/);
  if (!match) return null;
  const [, kind, filename] = match;
  return `/api/narration-result/${encodeURIComponent(jobId)}?media=${encodeURIComponent(`${kind}/${filename}`)}`;
}

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ jobId: string }> }
) {
  try {
    const { jobId } = await context.params;
    const status = await getRemoteNarrationStatus(jobId);

    return NextResponse.json({
      ...status,
      master_audio_url: toProxyMediaUrl(jobId, status.master_audio_url),
      final_video_url: toProxyMediaUrl(jobId, status.final_video_url),
      segments: (status.segments || []).map((seg) => ({
        ...seg,
        clip_url: toProxyMediaUrl(jobId, seg.clip_url),
      })),
    });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to fetch narration status.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ jobId: string }> }
) {
  try {
    const { jobId } = await context.params;
    const body = await req.json().catch(() => ({}));
    if (body.action === "cancel") {
      await cancelRemoteNarrationJob(jobId);
      return NextResponse.json({ success: true, jobId, status: "cancelled" });
    }
    return NextResponse.json({ error: "Unsupported action." }, { status: 400 });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to cancel narration job.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
