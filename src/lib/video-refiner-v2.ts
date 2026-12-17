import path from "path";
import fs from "fs";
import { execFile, spawn } from "child_process";
import { promisify } from "util";
import { BrowserAction } from "./demo-types";
import { getVideoDir, isReadOnlyServerless, resolveJobVideoPath, toClientVideoUrl } from "./security";

const execFileAsync = promisify(execFile);

async function probeMediaDuration(filePath: string): Promise<number> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ffprobePath: string = require("@ffprobe-installer/ffprobe").path;
    const { stdout } = await execFileAsync(ffprobePath, [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      filePath,
    ]);
    const val = parseFloat(stdout.trim());
    return Number.isFinite(val) ? val : 0;
  } catch {
    return 0;
  }
}

let ffmpegPath: string;

try {
  if (typeof window === "undefined") {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ffmpegInstaller = require("@ffmpeg-installer/ffmpeg");
    ffmpegPath = ffmpegInstaller.path;
  }
} catch {
  console.warn("FFmpeg binaries not found at module load");
}

export const DEFAULT_TRIM_START_SECONDS = 0;

/**
 * Computes an action-aware leading trim offset (in seconds):
 * - Never blindly cuts into the first meaningful browser action (preserves a 0.6s lead-in).
 * - When trimStartSeconds is omitted, trims only genuinely idle opening dead-air (> 1.8s).
 */
export function computeSmartTrimStart(
  actions: BrowserAction[],
  rawDuration: number,
  requestedTrim?: number
): number {
  const firstActionMs = (actions || [])
    .filter((a) => a.success !== false && typeof a.timestamp === "number" && Number.isFinite(a.timestamp))
    .reduce<number | null>((min, a) => {
      const ts = a.timestamp!;
      return min === null || ts < min ? ts : min;
    }, null);

  const safeMaxTrim =
    firstActionMs !== null ? Math.max(0, firstActionMs / 1000 - 0.6) : 0;

  if (typeof requestedTrim === "number" && requestedTrim > 0) {
    const capped = Math.min(requestedTrim, safeMaxTrim);
    return rawDuration > capped + 1.5 ? Number(capped.toFixed(2)) : 0;
  }

  if (firstActionMs !== null) {
    const leadSec = firstActionMs / 1000;
    if (leadSec > 1.8 && rawDuration > leadSec + 1.2) {
      return Number(Math.max(0, leadSec - 0.6).toFixed(2));
    }
  }
  return 0;
}

export async function validateRenderedVideo(
  filePath: string,
  requireAudio: boolean = false
): Promise<{ valid: boolean; duration: number; width: number; height: number; reason?: string }> {
  try {
    if (!fs.existsSync(filePath) || fs.statSync(filePath).size < 1024) {
      return { valid: false, duration: 0, width: 0, height: 0, reason: "Output file missing or empty." };
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ffprobePath: string = require("@ffprobe-installer/ffprobe").path;
    const { stdout } = await execFileAsync(ffprobePath, [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-show_entries",
      "stream=codec_type,width,height,r_frame_rate",
      "-of",
      "json",
      filePath,
    ]);
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
    };
    const duration = parseFloat(parsed.format?.duration || "0") || 0;
    const videoStream = parsed.streams?.find((s) => s.codec_type === "video");
    const audioStream = parsed.streams?.find((s) => s.codec_type === "audio");

    if (!videoStream || duration < 0.3) {
      return { valid: false, duration, width: 0, height: 0, reason: "Missing video stream or zero duration." };
    }
    if (requireAudio && !audioStream) {
      return {
        valid: false,
        duration,
        width: videoStream.width || 0,
        height: videoStream.height || 0,
        reason: "Expected audio stream missing.",
      };
    }
    return {
      valid: true,
      duration,
      width: videoStream.width || 1280,
      height: videoStream.height || 720,
    };
  } catch (err) {
    return {
      valid: false,
      duration: 0,
      width: 0,
      height: 0,
      reason: err instanceof Error ? err.message : "FFprobe validation failed",
    };
  }
}

async function hasAudioStream(filePath: string): Promise<boolean> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ffprobePath: string = require("@ffprobe-installer/ffprobe").path;
    const { stdout } = await execFileAsync(ffprobePath, [
      "-v",
      "error",
      "-select_streams",
      "a",
      "-show_entries",
      "stream=index",
      "-of",
      "csv=p=0",
      filePath,
    ]);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

interface FocusWindow {
  start: number;
  end: number;
  x: number;
  y: number;
  zoomGain: number;
}

/**
 * Computes restrained zoom gain (1.18x - 1.28x) based on element size:
 * smaller buttons/links receive slightly more emphasis (1.28x), larger
 * inputs/cards receive gentler framing (1.18x).
 */
function computeRestrainedZoomGain(bounds?: {
  width: number;
  height: number;
}): number {
  if (!bounds) return 0.24;
  const area = bounds.width * bounds.height;
  if (area < 5_000) return 0.28; // 1.28x for small buttons/icons
  if (area < 20_000) return 0.24; // 1.24x for standard buttons/links
  return 0.18; // 1.18x for larger interactive regions
}

/**
 * Merges overlapping or adjacent zoom windows so zoom never stacks abruptly
 * and transitions smoothly between focused interactive elements.
 */
function buildFocusWindows(actions: BrowserAction[]): FocusWindow[] {
  const raw = actions
    .filter((a) => {
      if (a.success === false || a.action !== "click") return false;
      if (!a.coordinates || typeof a.timestamp !== "number" || !Number.isFinite(a.timestamp)) {
        return false;
      }
      if (a.elementBounds) {
        if (a.elementBounds.width < 10 || a.elementBounds.height < 10) return false;
        if (a.elementBounds.width > 520 || a.elementBounds.height > 220) return false;
      }
      return true;
    })
    .map((a) => {
      const start = Math.max(0, (a.timestamp! - 250) / 1000);
      const end = (a.timestamp! + 1150) / 1000;
      return {
        start,
        end,
        x: Math.max(0, Math.min(1280, a.coordinates!.x)),
        y: Math.max(0, Math.min(720, a.coordinates!.y)),
        zoomGain: computeRestrainedZoomGain(a.elementBounds),
      };
    })
    .filter((w) => w.end > 0.15)
    .sort((a, b) => a.start - b.start);

  const merged: FocusWindow[] = [];
  for (const win of raw) {
    const prev = merged[merged.length - 1];
    if (prev && win.start <= prev.end + 0.35) {
      prev.end = Math.max(prev.end, win.end);
      prev.x = Math.round((prev.x + win.x) / 2);
      prev.y = Math.round((prev.y + win.y) / 2);
      prev.zoomGain = Math.max(prev.zoomGain, win.zoomGain);
    } else {
      merged.push({ ...win });
    }
  }
  return merged;
}

export interface EditPipelineOptions {
  trimStartSeconds?: number;
  outputPrefix?: string;
}

export interface EditPipelineResult {
  videoUrl: string;
  trimOffsetSeconds: number;
  editedDuration: number;
  adjustedActions: BrowserAction[];
}

/**
 * Reusable professional video editing stage:
 * 1. Trims the configured opening seconds (default 7s) when recording is long enough
 * 2. Shifts action timestamps to match the trimmed timeline
 * 3. Applies smooth, restrained (1.18x-1.28x) zoom-in/out on clicked elements
 * 4. Applies subtle fade-in/fade-out transitions at 30 FPS CFR H.264
 */
export async function editAndPolishVideo(
  videoUrl: string,
  actions: BrowserAction[],
  options: EditPipelineOptions = {}
): Promise<EditPipelineResult> {
  if (!ffmpegPath) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const ffmpegInstaller = require("@ffmpeg-installer/ffmpeg");
      ffmpegPath = ffmpegInstaller.path;
    } catch {
      throw new Error("FFmpeg binaries are missing on the server.");
    }
  }

  const videoDir = getVideoDir();
  const inputPath = resolveJobVideoPath(videoUrl);
  if (!fs.existsSync(inputPath)) {
    throw new Error(`Video file not found: ${inputPath}`);
  }

  const [rawDuration, inputHasAudio] = await Promise.all([
    probeMediaDuration(inputPath),
    hasAudioStream(inputPath),
  ]);

  const effectiveTrimStart = computeSmartTrimStart(
    actions || [],
    rawDuration,
    options.trimStartSeconds
  );

  const editedDuration = Math.max(0.5, rawDuration - effectiveTrimStart);

  // Shift action timestamps so downstream narration/refinement stays aligned
  const adjustedActions: BrowserAction[] = (actions || []).map((a) => {
    if (typeof a.timestamp !== "number" || !Number.isFinite(a.timestamp)) {
      return { ...a };
    }
    return {
      ...a,
      timestamp: Math.max(0, a.timestamp - effectiveTrimStart * 1000),
    };
  });

  const inputFileName = path.basename(inputPath);
  const prefix = options.outputPrefix || "polished";
  const outputFileName = `${prefix}-${inputFileName.replace(/\.(webm|mp4)$/i, ".mp4")}`;
  const outputPath = path.join(videoDir, outputFileName);

  const windows = buildFocusWindows(adjustedActions);
  const fadeOutFilter =
    editedDuration > 1.8
      ? `,fade=t=in:st=0:d=0.35,fade=t=out:st=${Math.max(0.5, editedDuration - 0.4).toFixed(2)}:d=0.40`
      : ",fade=t=in:st=0:d=0.25";

  let filterComplex: string;
  if (windows.length > 0) {
    const ramp = 0.3;
    const zTerms: string[] = [];
    const xTerms: string[] = [];
    const yTerms: string[] = [];

    for (const w of windows) {
      const s = w.start.toFixed(2);
      const e = w.end.toFixed(2);
      const eRamp = Math.max(w.start + ramp, w.end - ramp).toFixed(2);

      const env = `(gte(on/30,${s})*lte(on/30,${e})*min(1,min((on/30-${s})/${ramp},(${e}-on/30)/${ramp})))`;
      const safeEnv =
        w.end - w.start > ramp * 2
          ? env
          : `(gte(on/30,${s})*lte(on/30,${e})*min(1,(on/30-${s})/${ramp})*min(1,(${eRamp}-on/30+${ramp})/${ramp}))`;

      zTerms.push(`(${w.zoomGain.toFixed(2)}*${safeEnv})`);

      const shiftX = Math.round(w.x - 640);
      const shiftY = Math.round(w.y - 360);
      xTerms.push(`(${shiftX}*${safeEnv})`);
      yTerms.push(`(${shiftY}*${safeEnv})`);
    }

    const zoomExpr = `min(1+${zTerms.join("+")},1.30)`;
    const xExpr = `max(0,min(iw-iw/zoom,(iw/2)-(iw/zoom/2)+${xTerms.join("+")}))`;
    const yExpr = `max(0,min(ih-ih/zoom,(ih/2)-(ih/zoom/2)+${yTerms.join("+")}))`;

    filterComplex = `[0:v]fps=30,setpts=PTS-STARTPTS[norm];[norm]zoompan=z='${zoomExpr}':x='${xExpr}':y='${yExpr}':d=1:s=1280x720:fps=30${fadeOutFilter}[vout]`;
  } else {
    filterComplex = `[0:v]fps=30,setpts=PTS-STARTPTS,scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2${fadeOutFilter}[vout]`;
  }

  if (inputHasAudio) {
    const audioFade =
      editedDuration > 1.8
        ? `asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.25,afade=t=out:st=${Math.max(0.5, editedDuration - 0.35).toFixed(2)}:d=0.35`
        : "asetpts=PTS-STARTPTS";
    filterComplex += `;[0:a]${audioFade}[aout]`;
  }

  const scriptFileName = `filter-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.txt`;
  const scriptPath = path.join(videoDir, scriptFileName);
  fs.writeFileSync(scriptPath, filterComplex, "utf8");

  return new Promise((resolve, reject) => {
    const args: string[] = [];
    if (effectiveTrimStart > 0) {
      args.push("-ss", effectiveTrimStart.toFixed(2));
    }
    args.push(
      "-i",
      inputFileName,
      "-filter_complex_script",
      scriptFileName,
      "-map",
      "[vout]"
    );
    if (inputHasAudio) {
      args.push("-map", "[aout]", "-c:a", "aac", "-b:a", "160k");
    }
    args.push(
      "-c:v",
      "libx264",
      "-preset",
      isReadOnlyServerless() ? "ultrafast" : "veryfast",
      "-crf",
      "22",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "-y",
      outputFileName
    );

    const proc = spawn(ffmpegPath, args, {
      cwd: videoDir,
      stdio: "pipe",
    });

    let errorLog = "";
    proc.stderr.on("data", (data) => {
      errorLog += data.toString();
    });

    proc.on("error", (err) => {
      try {
        fs.unlinkSync(scriptPath);
      } catch {
        // Ignore cleanup failure
      }
      reject(err);
    });

    proc.on("close", async (code) => {
      try {
        fs.unlinkSync(scriptPath);
      } catch {
        // Ignore cleanup failure
      }

      if (code === 0 && fs.existsSync(outputPath)) {
        const check = await validateRenderedVideo(outputPath, inputHasAudio);
        if (!check.valid) {
          reject(new Error(`Rendered video validation failed: ${check.reason}`));
          return;
        }
        resolve({
          videoUrl: toClientVideoUrl(outputPath, outputFileName),
          trimOffsetSeconds: effectiveTrimStart,
          editedDuration: check.duration || editedDuration,
          adjustedActions,
        });
      } else {
        console.error("[Refine] FFmpeg failed:", errorLog.slice(-1000));
        reject(new Error(`Video editing failed (FFmpeg exit code ${code})`));
      }
    });
  });
}

export async function refineVideo(
  videoUrl: string,
  actions: BrowserAction[]
): Promise<string> {
  const res = await editAndPolishVideo(videoUrl, actions, {
    trimStartSeconds: 0,
    outputPrefix: "refined",
  });
  return res.videoUrl;
}

/**
 * Muxes a synthesized narration audio file onto a recorded browser video,
 * normalizing to 30fps CFR and padding video if audio is longer.
 */
export async function muxNarrationAudio(
  videoUrl: string,
  audioPath: string
): Promise<string> {
  if (!ffmpegPath) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ffmpegPath = require("@ffmpeg-installer/ffmpeg").path;
  }

  const videoDir = getVideoDir();
  const inputPath = resolveJobVideoPath(videoUrl);
  if (!fs.existsSync(inputPath)) {
    throw new Error(`Recorded video not found: ${inputPath}`);
  }
  if (!fs.existsSync(audioPath)) {
    throw new Error(`Narration audio not found: ${audioPath}`);
  }

  const inputFileName = path.basename(inputPath);
  const outputFileName = `narrated-${inputFileName.replace(/\.(webm|mp4)$/i, ".mp4")}`;
  const outputPath = path.join(videoDir, outputFileName);

  const [videoDur, audioDur] = await Promise.all([
    probeMediaDuration(inputPath),
    probeMediaDuration(audioPath),
  ]);
  const padSeconds = audioDur > videoDur + 0.1 ? audioDur - videoDur : 0;

  const vfChain =
    padSeconds > 0
      ? `fps=30,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${padSeconds.toFixed(2)}`
      : `fps=30,setpts=PTS-STARTPTS`;

  return new Promise((resolve, reject) => {
    const args = [
      "-i",
      inputFileName,
      "-i",
      audioPath,
      "-vf",
      vfChain,
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "22",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "-c:a",
      "aac",
      "-b:a",
      "160k",
      "-y",
      outputFileName,
    ];

    const proc = spawn(ffmpegPath, args, {
      cwd: videoDir,
      stdio: "pipe",
    });

    let errLog = "";
    proc.stderr.on("data", (d) => {
      errLog += d.toString();
    });

    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0 && fs.existsSync(outputPath)) {
        resolve(toClientVideoUrl(outputPath, outputFileName));
      } else {
        console.error("[Mux] FFmpeg failed:", errLog.slice(-1000));
        reject(new Error(`Audio muxing failed (FFmpeg exit code ${code})`));
      }
    });
  });
}
