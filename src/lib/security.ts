import dns from "dns/promises";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { BrowserAction, BrowserActionType } from "./demo-types";

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "169.254.169.254",
]);

const VALID_ACTIONS = new Set<BrowserActionType>([
  "click",
  "type",
  "scroll",
  "wait",
  "navigate",
  "hover",
  "select",
  "press",
  "screenshot",
  "extract",
  "done",
]);

const MAX_ACTIONS_PER_PLAN = 35;
const MAX_WAIT_MS = 10000;
const MAX_CONCURRENT_BROWSERS = Math.max(
  1,
  parseInt(process.env.MAX_CONCURRENT_BROWSERS || "1", 10) || 1
);

const rateLimitStore = new Map<string, { count: number; resetAt: number }>();

const globalForConcurrency = globalThis as unknown as {
  __activeBrowsers?: number;
};

/**
 * Checks whether an IPv4 or IPv6 address belongs to a private, loopback,
 * link-local, or reserved network range.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.replace(/^::ffff:/i, "");
  const version = net.isIP(normalized);
  if (version === 0) return true;

  if (version === 4) {
    const parts = normalized.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;

    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
    if (a >= 224) return true; // multicast & reserved
    return false;
  }

  // IPv6 checks
  const lower = normalized.toLowerCase();
  if (lower === "::" || lower === "::1") return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // fc00::/7 ULA
  if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) {
    return true; // fe80::/10 link-local
  }
  if (lower.startsWith("ff")) return true; // multicast
  return false;
}

/**
 * Validates a target URL against SSRF rules: protocol must be http/https,
 * hostname must not be localhost/internal, and resolved IPs must be public.
 */
export async function validatePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid URL format.");
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error("Only http:// and https:// URLs are permitted.");
  }

  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname ||
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".localhost")
  ) {
    throw new Error("Access to localhost or internal network addresses is blocked.");
  }

  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error("Access to private or reserved IP addresses is blocked.");
    }
    return parsed;
  }

  try {
    const records = await dns.lookup(hostname, { all: true });
    if (!records.length) {
      throw new Error("Hostname could not be resolved.");
    }
    for (const record of records) {
      if (isPrivateOrReservedIp(record.address)) {
        throw new Error("Target hostname resolves to a private or internal IP address.");
      }
    }
  } catch (err: unknown) {
    if (err instanceof Error && err.message.includes("private")) {
      throw err;
    }
    if (err instanceof Error && err.message.includes("resolved")) {
      throw err;
    }
    throw new Error(`Unable to resolve target hostname: ${hostname}`);
  }

  return parsed;
}

/**
 * Validates and sanitizes Gemini-generated BrowserAction objects.
 */
export async function validateBrowserActions(
  actions: unknown,
  maxActions: number = MAX_ACTIONS_PER_PLAN
): Promise<BrowserAction[]> {
  if (!Array.isArray(actions)) {
    throw new Error("Action plan must be an array.");
  }

  const sanitized: BrowserAction[] = [];

  for (const item of actions.slice(0, maxActions)) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const actionType = String(raw.action || "").toLowerCase() as BrowserActionType;

    if (!VALID_ACTIONS.has(actionType)) continue;

    const rawValue =
      typeof raw.value === "string"
        ? raw.value
        : typeof raw.text === "string"
          ? raw.text
          : typeof raw.input === "string"
            ? raw.input
            : typeof raw.url === "string"
              ? raw.url
              : undefined;

    const clean: BrowserAction = {
      id: typeof raw.id === "string" ? raw.id.slice(0, 120) : undefined,
      sceneId: typeof raw.sceneId === "string" ? raw.sceneId.slice(0, 120) : undefined,
      action: actionType,
      selector: typeof raw.selector === "string" ? raw.selector.trim().slice(0, 500) : undefined,
      value: rawValue !== undefined ? rawValue.slice(0, 2000) : undefined,
      description: typeof raw.description === "string" ? raw.description.slice(0, 500) : undefined,
      expectedOutcome:
        typeof raw.expectedOutcome === "string" ? raw.expectedOutcome.slice(0, 500) : undefined,
      functionalityId:
        typeof raw.functionalityId === "string" ? raw.functionalityId.slice(0, 120) : undefined,
      segmentId:
        typeof raw.segmentId === "string" ? raw.segmentId.slice(0, 120) : undefined,
      targetStartTime:
        typeof raw.targetStartTime === "number" &&
        Number.isFinite(raw.targetStartTime) &&
        raw.targetStartTime >= 0
          ? Math.min(raw.targetStartTime, 600)
          : undefined,
      required: typeof raw.required === "boolean" ? raw.required : undefined,
    };

    if ((actionType === "click" || actionType === "hover") && !clean.selector) {
      continue;
    }

    if ((actionType === "type" || actionType === "select") && (!clean.selector || !clean.value)) {
      continue;
    }

    if (actionType === "navigate" && !clean.value) {
      continue;
    }

    if (actionType === "wait" && clean.value) {
      const ms = Math.min(Math.max(parseInt(clean.value, 10) || 500, 100), MAX_WAIT_MS);
      clean.value = String(ms);
    }

    if (actionType === "navigate" && clean.value) {
      await validatePublicUrl(clean.value);
    }

    sanitized.push(clean);
  }

  return sanitized;
}

/**
 * Returns a writable directory for generated videos.
 * On read-only serverless platforms like Vercel (/var/task), uses os.tmpdir().
 */
export function isReadOnlyServerless(): boolean {
  return Boolean(process.env.VERCEL) || process.cwd().startsWith("/var/task");
}

export function getVideoDir(): string {
  const dir = isReadOnlyServerless()
    ? path.join(os.tmpdir(), "autodemo-videos")
    : path.resolve(process.cwd(), "public", "videos");
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function toPublicVideoUrl(fileName: string): string {
  return isReadOnlyServerless()
    ? `/api/videos/${encodeURIComponent(fileName)}`
    : `/videos/${fileName}`;
}

/**
 * On Vercel serverless, returns a self-contained data: URL (when <= 3.1 MB raw,
 * i.e. ~4.13 MB base64, safely under Vercel's 4.5 MB response payload limit)
 * so video playback, download, refinement, and narration never 404 across
 * separate Lambda containers' /tmp directories.
 */
export function toClientVideoUrl(filePath: string, fileName: string): string {
  if (isReadOnlyServerless() && fs.existsSync(filePath)) {
    const buf = fs.readFileSync(filePath);
    if (buf.length <= 3_250_000) {
      const mime = fileName.endsWith(".mp4") ? "video/mp4" : "video/webm";
      return `data:${mime};base64,${buf.toString("base64")}`;
    }
  }
  return toPublicVideoUrl(fileName);
}

/**
 * Resolves a /videos/<filename>, /api/videos/<filename>, or data:video/... URL
 * into a local file path inside getVideoDir().
 */
export function resolveJobVideoPath(videoUrl: string): string {
  const videoDir = getVideoDir();

  if (videoUrl.startsWith("data:video/")) {
    const match = videoUrl.match(/^data:video\/(mp4|webm);base64,([A-Za-z0-9+/=]+)$/);
    if (!match) {
      throw new Error("Invalid base64 video data URL.");
    }
    const ext = match[1];
    const tmpName = `input-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`;
    const targetPath = path.resolve(videoDir, tmpName);
    fs.writeFileSync(targetPath, Buffer.from(match[2], "base64"));
    return targetPath;
  }

  const stripped = decodeURIComponent(
    videoUrl.replace(/^\/+(?:api\/)?videos\/+/, "")
  );
  if (!stripped || stripped.includes("..") || path.isAbsolute(stripped)) {
    throw new Error("Invalid video file path.");
  }
  const resolved = path.resolve(videoDir, stripped);
  if (!resolved.startsWith(videoDir + path.sep)) {
    throw new Error("Video path escapes allowed storage directory.");
  }
  return resolved;
}

/**
 * Simple sliding-window in-memory rate limiter.
 */
export function checkRateLimit(
  key: string,
  maxRequests: number = 20,
  windowMs: number = 60_000
): { allowed: boolean; retryAfterSeconds: number } {
  const now = Date.now();
  const entry = rateLimitStore.get(key);

  if (!entry || now > entry.resetAt) {
    rateLimitStore.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSeconds: 0 };
  }

  if (entry.count >= maxRequests) {
    return {
      allowed: false,
      retryAfterSeconds: Math.ceil((entry.resetAt - now) / 1000),
    };
  }

  entry.count += 1;
  return { allowed: true, retryAfterSeconds: 0 };
}

/**
 * Acquires a concurrency slot for Playwright browser sessions.
 */
export function acquireBrowserSlot(): void {
  const current = globalForConcurrency.__activeBrowsers ?? 0;
  if (current >= MAX_CONCURRENT_BROWSERS) {
    throw new Error(
      "Maximum concurrent browser sessions reached. Please try again in a moment."
    );
  }
  globalForConcurrency.__activeBrowsers = current + 1;
}

/**
 * Releases a Playwright browser concurrency slot.
 */
export function releaseBrowserSlot(): void {
  const current = globalForConcurrency.__activeBrowsers ?? 0;
  globalForConcurrency.__activeBrowsers = Math.max(0, current - 1);
}

/**
 * Checks whether an element label/text looks destructive or financial so
 * verification never triggers real purchases, deletions, or mutations.
 */
export function isDestructiveOrFinancialLabel(text: string): boolean {
  const lower = text.toLowerCase();
  return /\b(pay|purchase|checkout|buy now|place order|confirm order|delete account|remove account|transfer|withdraw|subscribe|billing|charge)\b/.test(
    lower
  );
}
