import fs from "fs";
import path from "path";
import {
  NarrationProvider,
  NarrationResultResponse,
  NarrationStatusResponse,
} from "./narration-types";
import { resolveJobVideoPath } from "./security";

function getPythonServiceConfig(): { baseUrl: string; secret: string } {
  const baseUrl = (process.env.PYTHON_MEDIA_SERVICE_URL || "").trim().replace(/\/+$/, "");
  const secret = (process.env.PYTHON_MEDIA_SERVICE_SECRET || "").trim();

  if (!baseUrl) {
    throw new Error(
      "PYTHON_MEDIA_SERVICE_URL is not configured. Deploy python-service and set PYTHON_MEDIA_SERVICE_URL in your server environment."
    );
  }

  return { baseUrl, secret };
}

function buildAuthHeaders(secret: string): Record<string, string> {
  if (!secret) return {};
  return {
    Authorization: `Bearer ${secret}`,
    "X-Service-Secret": secret,
  };
}

export async function startRemoteNarrationJob(params: {
  videoUrl: string;
  scriptText: string;
  voice: string;
  speakingSpeed: number;
  ttsProvider: NarrationProvider;
  elevenlabsVoiceId?: string;
  requestedJobId?: string;
}): Promise<{ jobId: string; status: string; stage: string }> {
  const { baseUrl, secret } = getPythonServiceConfig();

  const localVideoPath = resolveJobVideoPath(params.videoUrl);
  if (!fs.existsSync(localVideoPath)) {
    throw new Error(`Source recording not found: ${params.videoUrl}`);
  }

  const fileBuffer = fs.readFileSync(localVideoPath);
  const fileName = path.basename(localVideoPath);
  const mimeType = fileName.endsWith(".mp4") ? "video/mp4" : "video/webm";

  const form = new FormData();
  form.append("script_text", params.scriptText);
  form.append("voice", params.voice || "en-US-GuyNeural");
  form.append("speaking_speed", String(params.speakingSpeed || 1.0));
  form.append("tts_provider", params.ttsProvider || "edge");
  if (params.elevenlabsVoiceId) {
    form.append("elevenlabs_voice_id", params.elevenlabsVoiceId);
  }
  if (params.requestedJobId) {
    form.append("requested_job_id", params.requestedJobId);
  }
  form.append(
    "video_file",
    new Blob([fileBuffer], { type: mimeType }),
    fileName
  );

  const response = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers: buildAuthHeaders(secret),
    body: form,
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      data.detail || data.error || `Python media service error (${response.status})`
    );
  }

  return {
    jobId: data.job_id,
    status: data.status,
    stage: data.stage,
  };
}

export async function getRemoteNarrationStatus(
  remoteJobId: string
): Promise<NarrationStatusResponse> {
  const { baseUrl, secret } = getPythonServiceConfig();
  const response = await fetch(
    `${baseUrl}/api/jobs/${encodeURIComponent(remoteJobId)}`,
    {
      method: "GET",
      headers: buildAuthHeaders(secret),
      cache: "no-store",
    }
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.detail || `Failed to fetch narration status (${response.status})`);
  }
  return data as NarrationStatusResponse;
}

export async function getRemoteNarrationResult(
  remoteJobId: string
): Promise<NarrationResultResponse> {
  const { baseUrl, secret } = getPythonServiceConfig();
  const response = await fetch(
    `${baseUrl}/api/jobs/${encodeURIComponent(remoteJobId)}/result`,
    {
      method: "GET",
      headers: buildAuthHeaders(secret),
      cache: "no-store",
    }
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.detail || `Failed to fetch narration result (${response.status})`);
  }
  return data as NarrationResultResponse;
}

export async function cancelRemoteNarrationJob(remoteJobId: string): Promise<void> {
  const { baseUrl, secret } = getPythonServiceConfig();
  await fetch(
    `${baseUrl}/api/jobs/${encodeURIComponent(remoteJobId)}/cancel`,
    {
      method: "POST",
      headers: buildAuthHeaders(secret),
    }
  );
}

export async function fetchRemoteNarrationMedia(
  remoteJobId: string,
  kind: "speech" | "audio" | "output",
  filename: string
): Promise<Response> {
  const { baseUrl, secret } = getPythonServiceConfig();
  const safeName = path.basename(filename);
  const response = await fetch(
    `${baseUrl}/api/jobs/${encodeURIComponent(remoteJobId)}/media/${kind}/${encodeURIComponent(safeName)}`,
    {
      method: "GET",
      headers: buildAuthHeaders(secret),
      cache: "no-store",
    }
  );

  if (!response.ok) {
    throw new Error(`Failed to fetch remote media (${response.status})`);
  }
  return response;
}
