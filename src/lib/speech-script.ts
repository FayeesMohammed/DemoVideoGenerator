import { execFile, spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { promisify } from "util";
import { SpeechSegment } from "./demo-types";

const execFileAsync = promisify(execFile);

function getFfmpegPath(): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("@ffmpeg-installer/ffmpeg").path;
}

function getFfprobePath(): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("@ffprobe-installer/ffprobe").path;
}

export function parseTimestampToSeconds(ts: string): number {
  const cleaned = ts.trim();
  const parts = cleaned.split(":").map((p) => Number(p.trim()));
  if (parts.some((n) => Number.isNaN(n) || n < 0)) {
    throw new Error(`Invalid timestamp format: "${ts}"`);
  }
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  throw new Error(`Unsupported timestamp format: "${ts}"`);
}

export function formatSecondsToTimestamp(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/**
 * Parses a pasted timestamped speech script into SpeechSegment[].
 * Supports formats such as:
 * 00:00 - 00:08
 * Welcome to AutoDemo.ai...
 */
export function parseSpeechScript(rawScript: string): SpeechSegment[] {
  const lines = rawScript.replace(/\r\n/g, "\n").split("\n");
  const segments: SpeechSegment[] = [];
  const timeRangeRegex =
    /^(\d{1,2}:\d{2}(?::\d{2})?)\s*[-–—]\s*(\d{1,2}:\d{2}(?::\d{2})?)(?:\s*[:|-]\s*(.*))?$/;
  const funcTagRegex = /^\[(?:Functionality|Feature)\s*:\s*(.+?)\]$/i;

  let current: {
    startTime: number;
    endTime: number;
    functionality?: string;
    textLines: string[];
  } | null = null;

  const flush = () => {
    if (!current) return;
    const text = current.textLines.join(" ").replace(/\s+/g, " ").trim();
    if (text.length > 0) {
      segments.push({
        id: `seg-${segments.length + 1}`,
        startTime: current.startTime,
        endTime: current.endTime,
        text,
        functionality: current.functionality,
      });
    }
    current = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const match = line.match(timeRangeRegex);
    if (match) {
      flush();
      const startTime = parseTimestampToSeconds(match[1]);
      const endTime = parseTimestampToSeconds(match[2]);
      const inlineText = (match[3] || "").trim();
      current = {
        startTime,
        endTime,
        textLines: inlineText ? [inlineText] : [],
      };
      continue;
    }

    if (!current) continue;
    if (!line) continue;

    const funcMatch = line.match(funcTagRegex);
    if (funcMatch && !current.functionality) {
      current.functionality = funcMatch[1].trim();
      continue;
    }

    current.textLines.push(line);
  }

  flush();
  return validateSpeechSegments(segments);
}

/**
 * Validates and sorts speech segments by startTime.
 */
export function validateSpeechSegments(
  segments: SpeechSegment[]
): SpeechSegment[] {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new Error("At least one narration segment is required.");
  }

  const cleaned = segments.map((seg, idx) => {
    const startTime = Number(seg.startTime);
    const endTime = Number(seg.endTime);
    const text = String(seg.text || "").trim();

    if (!Number.isFinite(startTime) || startTime < 0) {
      throw new Error(`Segment ${idx + 1} has an invalid start time.`);
    }
    if (!Number.isFinite(endTime) || endTime <= startTime) {
      throw new Error(
        `Segment ${idx + 1} end time must be greater than start time.`
      );
    }
    if (!text) {
      throw new Error(`Segment ${idx + 1} cannot have empty speech text.`);
    }

    return {
      id: seg.id || `seg-${idx + 1}`,
      startTime,
      endTime,
      text: text.slice(0, 1500),
      functionality: seg.functionality?.trim() || undefined,
    };
  });

  return cleaned.sort((a, b) => a.startTime - b.startTime);
}

async function synthesizeSingleWavWindows(
  text: string,
  outWavPath: string,
  voice?: string
): Promise<void> {
  const b64Text = Buffer.from(text, "utf8").toString("base64");
  const isFemale =
    voice &&
    /(jenny|sonia|aria|natasha|female)/i.test(voice);
  const genderHint = isFemale
    ? "try { $synth.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::Female) } catch {}"
    : "try { $synth.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::Male) } catch {}";

  const psScript = [
    "Add-Type -AssemblyName System.Speech",
    "$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer",
    genderHint,
    `$text = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64Text}'))`,
    `$synth.SetOutputToWaveFile('${outWavPath.replace(/'/g, "''")}')`,
    "$synth.Speak($text)",
    "$synth.Dispose()",
  ].join("; ");

  await execFileAsync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-Command", psScript],
    { timeout: 30000 }
  );
}

async function getAudioDurationSeconds(audioPath: string): Promise<number> {
  const ffprobePath = getFfprobePath();
  const { stdout } = await execFileAsync(ffprobePath, [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    audioPath,
  ]);
  const parsed = parseFloat(stdout.trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

async function runFfmpeg(args: string[]): Promise<void> {
  const ffmpegPath = getFfmpegPath();
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { stdio: "pipe" });
    let errLog = "";
    proc.stderr.on("data", (d) => {
      errLog += d.toString();
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg audio error (${code}): ${errLog.slice(-600)}`));
    });
  });
}

/**
 * Synthesizes TTS audio for each segment and aligns them onto a single
 * timeline WAV file at their exact startTime offsets.
 */
export async function synthesizeSpeechSegments(
  segments: SpeechSegment[],
  jobId: string,
  voice?: string
): Promise<{
  combinedAudioPath: string;
  totalDuration: number;
  cleanupDir: string;
}> {
  const validSegments = validateSpeechSegments(segments);
  const workDir = path.join(os.tmpdir(), `autodemo-speech-${jobId}`);
  fs.mkdirSync(workDir, { recursive: true });

  const segmentFiles: Array<{ path: string; startTime: number }> = [];

  for (let i = 0; i < validSegments.length; i++) {
    const seg = validSegments[i];
    const rawWav = path.join(workDir, `seg-${i}-raw.wav`);
    const fitWav = path.join(workDir, `seg-${i}-fit.wav`);

    await synthesizeSingleWavWindows(seg.text, rawWav, voice);
    const actualDuration = await getAudioDurationSeconds(rawWav);
    const targetWindow = seg.endTime - seg.startTime;

    // Gently speed up if spoken audio exceeds the segment window
    if (actualDuration > targetWindow + 0.25 && targetWindow >= 1) {
      const ratio = Math.min(actualDuration / targetWindow, 1.6);
      await runFfmpeg([
        "-i",
        rawWav,
        "-filter:a",
        `atempo=${ratio.toFixed(3)}`,
        "-y",
        fitWav,
      ]);
      segmentFiles.push({ path: fitWav, startTime: seg.startTime });
    } else {
      segmentFiles.push({ path: rawWav, startTime: seg.startTime });
    }
  }

  const combinedAudioPath = path.join(workDir, `narration-${jobId}.wav`);

  if (segmentFiles.length === 1 && segmentFiles[0].startTime === 0) {
    fs.copyFileSync(segmentFiles[0].path, combinedAudioPath);
  } else {
    const inputArgs: string[] = [];
    const filterParts: string[] = [];
    const mixLabels: string[] = [];

    segmentFiles.forEach((sf, idx) => {
      inputArgs.push("-i", sf.path);
      const delayMs = Math.max(0, Math.round(sf.startTime * 1000));
      const label = `a${idx}`;
      filterParts.push(`[${idx}:a]adelay=${delayMs}|${delayMs}[${label}]`);
      mixLabels.push(`[${label}]`);
    });

    const filterComplex = `${filterParts.join(";")};${mixLabels.join("")}amix=inputs=${segmentFiles.length}:duration=longest[outa]`;

    await runFfmpeg([
      ...inputArgs,
      "-filter_complex",
      filterComplex,
      "-map",
      "[outa]",
      "-y",
      combinedAudioPath,
    ]);
  }

  const maxEnd = Math.max(...validSegments.map((s) => s.endTime));
  const audioDur = await getAudioDurationSeconds(combinedAudioPath);

  return {
    combinedAudioPath,
    totalDuration: Math.max(maxEnd, audioDur),
    cleanupDir: workDir,
  };
}
