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

  // Only zoom into verified, successful actions with coordinates & timestamps
  const zoomableActions = (actions || []).filter(
    (a) =>
      a.success !== false &&
      a.coordinates &&
      typeof a.timestamp === "number" &&
      Number.isFinite(a.timestamp)
  );

  let zOffsets = "";
  let xOffsets = "";
  let yOffsets = "";

  for (const action of zoomableActions) {
    const startT = Math.max(0, (action.timestamp! - 400) / 1000);
    const endT = (action.timestamp! + 2200) / 1000;

    // FFmpeg zoompan uses frame counter `on` (at fps=30 -> on/30 = seconds)
    // and gte()/lte() functions instead of >= / <= operators.
    const active = `(gte(on/30,${startT.toFixed(2)})*lte(on/30,${endT.toFixed(2)}))`;

    zOffsets += `+${active}`;

    const shiftX = Math.round(action.coordinates!.x - 640);
    const shiftY = Math.round(action.coordinates!.y - 360);

    xOffsets += `+(${shiftX}*${active})`;
    yOffsets += `+(${shiftY}*${active})`;
  }

  const filterComplex =
    zoomableActions.length > 0
      ? `[0:v]zoompan=z='min(1${zOffsets},2)':x='(iw/2)-(iw/zoom/2)${xOffsets}':y='(ih/2)-(ih/zoom/2)${yOffsets}':d=1:s=1280x720:fps=30[vout]`
      : `[0:v]scale=1280:720,fps=30[vout]`;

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
      "fast",
      "-crf",
      "22",
      "-pix_fmt",
      "yuv420p",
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
 * producing an MP4 in public/videos/.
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

  return new Promise((resolve, reject) => {
    const args = [
      "-i",
      inputFileName,
      "-i",
      audioPath,
      ...(padSeconds > 0
        ? ["-vf", `tpad=stop_mode=clone:stop_duration=${padSeconds.toFixed(2)}`]
        : []),
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-c:v",
      "libx264",
      "-preset",
      "fast",
      "-crf",
      "22",
      "-pix_fmt",
      "yuv420p",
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
