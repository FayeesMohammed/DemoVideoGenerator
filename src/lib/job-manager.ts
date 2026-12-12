import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { DemoJob, DemoMode, JobStatus } from "./demo-types";

type JobListener = (job: DemoJob) => void;

const JOB_STORE_DIR = path.join(os.tmpdir(), "autodemo-jobs");

const globalForJobs = globalThis as unknown as {
  __demoJobs?: Map<string, DemoJob>;
  __demoJobListeners?: Map<string, Set<JobListener>>;
};

function getJobMap(): Map<string, DemoJob> {
  if (!globalForJobs.__demoJobs) {
    globalForJobs.__demoJobs = new Map<string, DemoJob>();
  }
  return globalForJobs.__demoJobs;
}

function getListenerMap(): Map<string, Set<JobListener>> {
  if (!globalForJobs.__demoJobListeners) {
    globalForJobs.__demoJobListeners = new Map<string, Set<JobListener>>();
  }
  return globalForJobs.__demoJobListeners;
}

function ensureJobStoreDir(): void {
  if (!fs.existsSync(JOB_STORE_DIR)) {
    fs.mkdirSync(JOB_STORE_DIR, { recursive: true });
  }
}

function persistJob(job: DemoJob): void {
  try {
    ensureJobStoreDir();
    const filePath = path.join(JOB_STORE_DIR, `${job.jobId}.json`);
    fs.writeFileSync(filePath, JSON.stringify(job, null, 2), "utf8");
  } catch (err) {
    console.warn("[JobManager] Failed to persist job:", err);
  }
}

function loadJobFromDisk(jobId: string): DemoJob | undefined {
  try {
    if (!/^[a-zA-Z0-9-]+$/.test(jobId)) return undefined;
    const filePath = path.join(JOB_STORE_DIR, `${jobId}.json`);
    if (!fs.existsSync(filePath)) return undefined;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as DemoJob;
    getJobMap().set(jobId, parsed);
    return parsed;
  } catch {
    return undefined;
  }
}

export function createJob(websiteUrl: string, demonstrationMode: DemoMode): DemoJob {
  const jobId = crypto.randomUUID();
  const job: DemoJob = {
    jobId,
    websiteUrl,
    demonstrationMode,
    status: "preparing",
    statusMessage: "Preparing request...",
    completedActions: [],
    cancelled: false,
    createdAt: Date.now(),
  };

  getJobMap().set(jobId, job);
  persistJob(job);
  return job;
}

export function getJob(jobId: string): DemoJob | undefined {
  return getJobMap().get(jobId) ?? loadJobFromDisk(jobId);
}

export function updateJob(
  jobId: string,
  patch: Partial<DemoJob>
): DemoJob | undefined {
  const existing = getJob(jobId);
  if (!existing) return undefined;

  const updated: DemoJob = {
    ...existing,
    ...patch,
  };

  getJobMap().set(jobId, updated);
  persistJob(updated);
  emitJobUpdate(updated);
  return updated;
}

export function setJobStatus(
  jobId: string,
  status: JobStatus,
  statusMessage: string,
  extra?: Partial<DemoJob>
): DemoJob | undefined {
  return updateJob(jobId, {
    status,
    statusMessage,
    ...extra,
  });
}

export function markJobActionCompleted(jobId: string, label: string): void {
  const job = getJob(jobId);
  if (!job) return;
  const completedActions = [...job.completedActions, label];
  updateJob(jobId, { completedActions, currentAction: undefined });
}

export function cancelJob(jobId: string, reason = "Cancelled by user"): DemoJob | undefined {
  return updateJob(jobId, {
    cancelled: true,
    status: "cancelled",
    statusMessage: reason,
    completedAt: Date.now(),
  });
}

export function isJobCancelled(jobId?: string): boolean {
  if (!jobId) return false;
  const job = getJob(jobId);
  return Boolean(job?.cancelled);
}

export function subscribeToJob(jobId: string, listener: JobListener): () => void {
  const listenersMap = getListenerMap();
  let set = listenersMap.get(jobId);
  if (!set) {
    set = new Set<JobListener>();
    listenersMap.set(jobId, set);
  }
  set.add(listener);

  return () => {
    set?.delete(listener);
    if (set && set.size === 0) {
      listenersMap.delete(jobId);
    }
  };
}

function emitJobUpdate(job: DemoJob): void {
  const listeners = getListenerMap().get(job.jobId);
  if (!listeners) return;
  for (const listener of listeners) {
    try {
      listener(job);
    } catch {
      // Ignore closed stream listeners
    }
  }
}

function getSigningSecret(): string {
  return (
    process.env.PYTHON_MEDIA_SERVICE_SECRET ||
    process.env.GEMINI_API_KEY ||
    "autodemo-local-signing-key"
  );
}

/**
 * Signs a trusted DemoJob snapshot with HMAC-SHA256 so stateless Vercel
 * serverless containers can restore verified job state without trusting the client.
 */
export function createJobStateToken(job: DemoJob): string {
  const payload = Buffer.from(JSON.stringify(job), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", getSigningSecret())
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

export function restoreJobFromToken(token?: string): DemoJob | undefined {
  if (!token || typeof token !== "string") return undefined;
  const parts = token.split(".");
  if (parts.length !== 2) return undefined;
  const [payload, sig] = parts;
  const expectedSig = crypto
    .createHmac("sha256", getSigningSecret())
    .update(payload)
    .digest("base64url");
  try {
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return undefined;
    }
    const parsed = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8")
    ) as DemoJob;
    getJobMap().set(parsed.jobId, parsed);
    persistJob(parsed);
    return parsed;
  } catch {
    return undefined;
  }
}
