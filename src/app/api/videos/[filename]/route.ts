import fs from "fs";
import path from "path";
import { NextRequest, NextResponse } from "next/server";
import { getVideoDir } from "@/lib/security";

export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ filename: string }> }
) {
  try {
    const { filename } = await context.params;
    const safeName = path.basename(decodeURIComponent(filename));
    if (!safeName || safeName !== filename || safeName.includes("..")) {
      return NextResponse.json({ error: "Invalid filename." }, { status: 400 });
    }

    const videoDir = getVideoDir();
    const targetPath = path.resolve(videoDir, safeName);
    if (!targetPath.startsWith(videoDir + path.sep)) {
      return NextResponse.json({ error: "Invalid path." }, { status: 400 });
    }

    if (!fs.existsSync(targetPath)) {
      return NextResponse.json({ error: "Video not found." }, { status: 404 });
    }

    const buffer = fs.readFileSync(targetPath);
    const contentType = safeName.endsWith(".mp4")
      ? "video/mp4"
      : safeName.endsWith(".webm")
        ? "video/webm"
        : "application/octet-stream";

    return new Response(buffer, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(buffer.length),
        "Cache-Control": "private, max-age=3600",
      },
    });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to read video.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
