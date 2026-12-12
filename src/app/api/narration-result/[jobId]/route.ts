import { NextRequest, NextResponse } from "next/server";
import {
  fetchRemoteNarrationMedia,
  getRemoteNarrationResult,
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
  req: NextRequest,
  context: { params: Promise<{ jobId: string }> }
) {
  try {
    const { jobId } = await context.params;
    const mediaParam = req.nextUrl.searchParams.get("media");

    // Proxy remote media securely to browser
    if (mediaParam) {
      const match = mediaParam.match(/^(speech|audio|output)\/([a-zA-Z0-9._-]+)$/);
      if (!match) {
        return NextResponse.json({ error: "Invalid media parameter." }, { status: 400 });
      }
      const [, kind, filename] = match;
      const remoteResp = await fetchRemoteNarrationMedia(
        jobId,
        kind as "speech" | "audio" | "output",
        filename
      );

      const contentType =
        remoteResp.headers.get("content-type") || "application/octet-stream";

      return new Response(remoteResp.body, {
        status: 200,
        headers: {
          "Content-Type": contentType,
          "Cache-Control": "private, max-age=3600",
        },
      });
    }

    const result = await getRemoteNarrationResult(jobId);

    return NextResponse.json({
      ...result,
      master_audio_url: toProxyMediaUrl(jobId, result.master_audio_url),
      final_video_url: toProxyMediaUrl(jobId, result.final_video_url),
      segments: (result.segments || []).map((seg) => ({
        ...seg,
        clip_url: toProxyMediaUrl(jobId, seg.clip_url),
      })),
    });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to retrieve narration result.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
