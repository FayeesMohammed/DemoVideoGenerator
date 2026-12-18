import { NextRequest, NextResponse } from "next/server";
import {
  getPythonBackendSecret,
  getPythonBackendUrl,
} from "@/lib/python-backend-client";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ jobId: string; kind: string; filename: string }> }
) {
  const { jobId, kind, filename } = await context.params;
  const base = getPythonBackendUrl();
  if (!base) {
    return NextResponse.json(
      { error: "PYTHON_BACKEND_URL is not configured." },
      { status: 500 }
    );
  }

  const headers: Record<string, string> = {};
  const secret = getPythonBackendSecret();
  if (secret) {
    headers["x-service-secret"] = secret;
    headers["Authorization"] = `Bearer ${secret}`;
  }

  const upstream = await fetch(
    `${base}/api/jobs/${encodeURIComponent(jobId)}/media/${encodeURIComponent(kind)}/${encodeURIComponent(filename)}`,
    { headers, cache: "no-store" }
  );

  if (!upstream.ok) {
    return NextResponse.json(
      { error: `Failed to fetch media (${upstream.status})` },
      { status: upstream.status }
    );
  }

  const contentType = upstream.headers.get("content-type") || "video/mp4";
  const body = await upstream.arrayBuffer();
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Disposition": `inline; filename="${filename}"`,
      "Cache-Control": "private, max-age=3600",
    },
  });
}
