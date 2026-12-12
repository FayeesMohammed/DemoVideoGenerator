import { BrowserAction, DemoJob, SpeechSegment } from "./demo-types";

export interface ParsedScriptSegment {
  id: number;
  label: string;
  start: number;
  end: number;
  slot: number;
  text: string;
  functionality?: string;
}

export function parseTimeToSeconds(timeStr: string): number {
  const cleaned = timeStr.trim().replace(/^[\[(]+|[\])]+$/g, "");
  const parts = cleaned.split(":");
  if (parts.length === 2) {
    const minutes = parseInt(parts[0], 10);
    const seconds = parseFloat(parts[1]);
    if (
      Number.isNaN(minutes) ||
      Number.isNaN(seconds) ||
      minutes < 0 ||
      seconds < 0 ||
      seconds >= 60
    ) {
      throw new Error(`Invalid MM:SS timestamp: ${timeStr}`);
    }
    return minutes * 60 + seconds;
  }
  if (parts.length === 3) {
    const hours = parseInt(parts[0], 10);
    const minutes = parseInt(parts[1], 10);
    const seconds = parseFloat(parts[2]);
    if (
      Number.isNaN(hours) ||
      Number.isNaN(minutes) ||
      Number.isNaN(seconds) ||
      hours < 0 ||
      minutes < 0 ||
      minutes >= 60 ||
      seconds < 0 ||
      seconds >= 60
    ) {
      throw new Error(`Invalid HH:MM:SS timestamp: ${timeStr}`);
    }
    return hours * 3600 + minutes * 60 + seconds;
  }
  if (parts.length === 1) {
    const val = parseFloat(parts[0]);
    if (Number.isNaN(val) || val < 0) {
      throw new Error(`Invalid timestamp: ${timeStr}`);
    }
    return val;
  }
  throw new Error(`Unknown time format: ${timeStr}`);
}

export function formatSecondsLabel(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function parseTimestampedScript(rawText: string): ParsedScriptSegment[] {
  if (!rawText || !rawText.trim()) {
    throw new Error("Speech script text cannot be empty.");
  }

  const lines = rawText.trim().split(/\r?\n/);
  const segments: ParsedScriptSegment[] = [];
  const patternTime =
    /^\s*\[?\s*(\d{1,2}:\d{2}(?::\d{2})?|\d+(?:\.\d+)?)\s*[-–—~to]+\s*(\d{1,2}:\d{2}(?::\d{2})?|\d+(?:\.\d+)?)\s*\]?\s*[:\-]?\s*(.*)$/i;
  const patternFunc = /^\[(?:Functionality|Feature)\s*:\s*(.+?)\]$/i;

  let current: ParsedScriptSegment | null = null;

  const flush = () => {
    if (!current) return;
    const text = current.text.trim();
    if (text) {
      current.text = text;
      segments.push(current);
    }
    current = null;
  };

  for (const line of lines) {
    const clean = line.trim();
    if (!clean) continue;

    const match = clean.match(patternTime);
    if (match) {
      flush();
      const [, startStr, endStr, inlineText] = match;
      const startSec = parseTimeToSeconds(startStr);
      const endSec = parseTimeToSeconds(endStr);
      if (endSec <= startSec) {
        throw new Error(
          `Invalid segment '${startStr} - ${endStr}': end time must be greater than start time.`
        );
      }
      current = {
        id: segments.length + 1,
        label: `${startStr} – ${endStr}`,
        start: startSec,
        end: endSec,
        slot: Math.max(0.5, endSec - startSec),
        text: inlineText ? inlineText.trim() : "",
      };
    } else if (current) {
      const funcMatch = clean.match(patternFunc);
      if (funcMatch && !current.functionality) {
        current.functionality = funcMatch[1].trim();
      } else {
        current.text = current.text ? `${current.text} ${clean}` : clean;
      }
    }
  }

  flush();

  if (segments.length === 0) {
    throw new Error(
      "Could not detect any valid timestamped segments. Use format like '00:00 - 00:06' followed by narration text."
    );
  }

  segments.sort((a, b) => a.start - b.start);
  segments.forEach((s, idx) => {
    s.id = idx + 1;
  });
  return segments;
}

/**
 * Builds a timestamped narration script from an existing AutoDemo.ai job,
 * excluding missing or failed functionalities in Report Mode.
 */
export function buildGeneratedSpeechScript(
  job?: DemoJob,
  fallbackActions: BrowserAction[] = [],
  speechSegments?: SpeechSegment[]
): string {
  if (speechSegments && speechSegments.length > 0) {
    return speechSegments
      .map((s) => {
        const header = `${formatSecondsLabel(s.startTime)} - ${formatSecondsLabel(s.endTime)}`;
        const tag = s.functionality ? `\n[Functionality: ${s.functionality}]` : "";
        return `${header}${tag}\n${s.text}`;
      })
      .join("\n\n");
  }

  const actions = (job?.actionsTaken || fallbackActions).filter(
    (a) => a.success !== false && a.action !== "done"
  );

  if (actions.length === 0) {
    return `00:00 - 00:06\nWelcome to this website demonstration.\n\n00:06 - 00:12\nHere we explore the main interface and core user flow.`;
  }

  // Group or convert successful actions into clean narration segments
  const lines: string[] = [];
  for (let i = 0; i < actions.length; i++) {
    const act = actions[i];
    const startSec = Math.max(0, Math.round((act.timestamp || i * 3000) / 1000));
    const nextStart =
      i + 1 < actions.length
        ? Math.max(
            startSec + 3,
            Math.round((actions[i + 1].timestamp || (i + 1) * 3000) / 1000)
          )
        : startSec + 4;
    const desc =
      act.description ||
      `Now we ${act.action} on the page to demonstrate this interaction.`;
    lines.push(
      `${formatSecondsLabel(startSec)} - ${formatSecondsLabel(nextStart)}\n${desc}`
    );
  }

  return lines.join("\n\n");
}
