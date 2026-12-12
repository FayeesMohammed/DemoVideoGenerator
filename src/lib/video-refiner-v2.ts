import path from "path";
import fs from "fs";
import { execFile, spawn } from "child_process";
import { promisify } from "util";
import { BrowserAction } from "./demo-types";
import { getVideoDir, resolveJobVideoPath, toClientVideoUrl } from "./security";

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

interface FocusWindow {
  start: number;
  end: number;
  x: number;
  y: number;
}

/**
 * Merges overlapping or adjacent zoom windows so zoom never stacks abruptly
 * and transitions smoothly between focused regions.
 */
function buildFocusWindows(actions: BrowserAction[]): FocusWindow[] {
  const raw = actions
    .filter(
      (a) =>
        a.success !== false &&
        a.coordinates &&
        typeof a.timestamp === "number" &&
        Number.isFinite(a.timestamp)
    )
    .map((a) => ({
      start: Math.max(0, (a.timestamp! - 350) / 1000),
      end: (a.timestamp! + 2000) / 1000,
      x: Math.max(0, Math.min(1280, a.coordinates!.x)),
      y: Math.max(0, Math.min(720, a.coordinates!.y)),
    }))
    .sort((a, b) => a.start - b.start);

  const merged: FocusWindow[] = [];
  for (const win of raw) {
    const prev = merged[merged.length - 1];
    if (prev && win.start <= prev.end + 0.3) {
      prev.end = Math.max(prev.end, win.end);
      prev.x = Math.round((prev.x + win.x) / 2);
      prev.y = Math.round((prev.y + win.y) / 2);
    } else {
      merged.push({ ...win });
    }
  }
  return merged;
}

export async function refineVideo(
  videoUrl: string,
  actions: BrowserAction[]
): Promise<string> {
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

  const inputFileName = path.basename(inputPath);
  const outputFileName = `refined-${inputFileName.replace(/\.(webm|mp4)$/i, ".mp4")}`;
  const outputPath = path.join(videoDir, outputFileName);

  const windows = buildFocusWindows(actions || []);

  // Build smooth trapezoidal zoom (1.0 -> 1.45 -> 1.0) with 0.35s ease-in/out
  // and edge-clamped pan coordinates. Normalize input to 30fps BEFORE zoompan
  // so d=1 preserves exact 1.00x real-time duration!
  let filterComplex: string;
  if (windows.length > 0) {
    const ramp = 0.35;
    const zoomGain = 0.45;
    const zTerms: string[] = [];
    const xTerms: string[] = [];
    const yTerms: string[] = [];

    for (const w of windows) {
      const s = w.start.toFixed(2);
      const e = w.end.toFixed(2);
      const eRamp = Math.max(w.start + ramp, w.end - ramp).toFixed(2);

      // Smooth 0..1 envelope: ramp up, hold 1, ramp down
      const env = `(gte(on/30,${s})*lte(on/30,${e})*min(1,min((on/30-${s})/${ramp},(${e}-on/30)/${ramp})))`;
      // Guard against zero-width ramp when window is short
      const safeEnv =
        w.end - w.start > ramp * 2
          ? env
          : `(gte(on/30,${s})*lte(on/30,${e})*min(1,(on/30-${s})/${ramp})*min(1,(${eRamp}-on/30+${ramp})/${ramp}))`;

      zTerms.push(`(${zoomGain}*${safeEnv})`);

      const shiftX = Math.round(w.x - 640);
      const shiftY = Math.round(w.y - 360);
      xTerms.push(`(${shiftX}*${safeEnv})`);
      yTerms.push(`(${shiftY}*${safeEnv})`);
    }

    const zoomExpr = `min(1+${zTerms.join("+")},1.5)`;
    const xExpr = `max(0,min(iw-iw/zoom,(iw/2)-(iw/zoom/2)+${xTerms.join("+")}))`;
    const yExpr = `max(0,min(ih-ih/zoom,(ih/2)-(ih/zoom/2)+${yTerms.join("+")}))`;

    filterComplex = `[0:v]fps=30,setpts=PTS-STARTPTS[norm];[norm]zoompan=z='${zoomExpr}':x='${xExpr}':y='${yExpr}':d=1:s=1280x720:fps=30[vout]`;
  } else {
    filterComplex = `[0:v]fps=30,setpts=PTS-STARTPTS,scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2[vout]`;
  }

  const scriptFileName = `filter-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.txt`;
  const scriptPath = path.join(videoDir, scriptFileName);
  fs.writeFileSync(scriptPath, filterComplex, "utf8");

  return new Promise((resolve, reject) => {
    const args = [
      "-i",
      inputFileName,
      "-filter_complex_script",
      scriptFileName,
      "-map",
      "[vout]",
      "-map",
      "0:a?",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "20",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "-c:a",
      "aac",
      "-y",
      outputFileName,
    ];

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

    proc.on("close", (code) => {
      try {
        fs.unlinkSync(scriptPath);
      } catch {
        // Ignore cleanup failure
      }

      if (code === 0 && fs.existsSync(outputPath)) {
        resolve(toClientVideoUrl(outputPath, outputFileName));
      } else {
        console.error("[Refine] FFmpeg failed:", errorLog.slice(-1000));
        reject(new Error(`Video refinement failed (FFmpeg exit code ${code})`));
      }
    });
  });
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
      "20",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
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
