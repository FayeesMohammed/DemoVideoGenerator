export function getPythonBackendUrl(): string {
  return (
    process.env.PYTHON_BACKEND_URL ||
    process.env.PYTHON_MEDIA_SERVICE_URL ||
    ""
  )
    .trim()
    .replace(/\/+$/, "");
}

export function getPythonBackendSecret(): string {
  return (
    process.env.PYTHON_BACKEND_SECRET ||
    process.env.PYTHON_MEDIA_SERVICE_SECRET ||
    ""
  ).trim();
}

export function isPythonBackendEnabled(): boolean {
  return Boolean((process.env.PYTHON_BACKEND_URL || "").trim());
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra || {}) };
  const secret = getPythonBackendSecret();
  if (secret) {
    headers["x-service-secret"] = secret;
    headers["Authorization"] = `Bearer ${secret}`;
  }
  return headers;
}

export async function proxyJson<T = Record<string, unknown>>(
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const base = getPythonBackendUrl();
  if (!base) {
    throw new Error("PYTHON_BACKEND_URL is not configured.");
  }

  const resp = await fetch(`${base}${path}`, {
    ...init,
    headers: authHeaders({
      "Content-Type": "application/json",
      ...(init.headers as Record<string, string> | undefined),
    }),
    cache: "no-store",
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const detail = (data as { detail?: string; error?: string }).detail || (data as { error?: string }).error;
    throw new Error(detail || `Python backend error (${resp.status})`);
  }
  return data as T;
}

export function rewriteBackendMediaUrl(rawUrl?: string | null): string {
  if (!rawUrl) return "";
  // Relative /api/jobs/{jobId}/media/{kind}/{filename} -> Next.js authenticated proxy
  const match = rawUrl.match(/^\/api\/jobs\/([^/]+)\/media\/([^/]+)\/([^/?#]+)/);
  if (match) {
    return `/api/backend-media/${encodeURIComponent(match[1])}/${encodeURIComponent(match[2])}/${encodeURIComponent(match[3])}`;
  }
  return rawUrl;
}

export interface PythonJobStatus {
  job_id: string;
  status: string;
  stage: string;
  progress: number;
  message: string;
  current_action?: string | null;
  completed_actions?: string[];
  final_video_url?: string | null;
  error?: string | null;
}

export interface PythonJobResult {
  job_id: string;
  success: boolean;
  final_video_url?: string | null;
  actions?: unknown[];
  demo_plan?: unknown;
  generated_speech_script?: string | null;
  segments?: unknown[];
  feature_coverage?: unknown[];
  scene_results?: unknown[];
  report_analysis?: unknown;
  verification_results?: unknown[];
  missing_functionalities?: unknown[];
  unverified_functionalities?: unknown[];
  requires_confirmation?: boolean;
}

export async function pollPythonJob(
  jobId: string,
  onTick?: (status: PythonJobStatus) => void,
  timeoutMs: number = 270_000
): Promise<PythonJobResult> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const st = await proxyJson<PythonJobStatus>(`/api/jobs/${encodeURIComponent(jobId)}`);
    onTick?.(st);

    if (st.status === "completed") {
      const res = await proxyJson<PythonJobResult>(
        `/api/jobs/${encodeURIComponent(jobId)}/result`
      );
      if (res.final_video_url) {
        res.final_video_url = rewriteBackendMediaUrl(res.final_video_url);
      }
      return res;
    }

    if (st.status === "failed") {
      throw new Error(st.error || st.message || "Python backend job failed.");
    }

    if (st.status === "cancelled") {
      throw new Error(st.message || "Job was cancelled.");
    }

    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error("Python backend job timed out while waiting for completion.");
}
