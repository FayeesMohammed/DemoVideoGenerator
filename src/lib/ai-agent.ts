import { GoogleGenerativeAI } from "@google/generative-ai";
import { BrowserAction, SpeechSegment } from "./demo-types";
import { validateBrowserActions } from "./security";

export type { BrowserAction };

const MODELS_TO_TRY = [
  "gemini-3.5-flash-lite",
  "gemini-flash-latest",
  "gemini-2.0-flash",
];

const PER_MODEL_TIMEOUT_MS = 30_000;

function getGenAI(): GoogleGenerativeAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured in environment variables.");
  }
  return new GoogleGenerativeAI(apiKey);
}

/**
 * Calls Gemini with automatic model fallback and rate-limit handling,
 * returning parsed JSON of type T.
 */
export async function callGeminiJson<T>(prompt: string): Promise<T> {
  const genAI = getGenAI();
  let lastError: Error | null = null;

  for (const modelName of MODELS_TO_TRY) {
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        generationConfig: { responseMimeType: "application/json" },
      });

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PER_MODEL_TIMEOUT_MS);
      const result = await Promise.race([
        model.generateContent(prompt, { signal: controller.signal }),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error(`Model ${modelName} timed out after ${PER_MODEL_TIMEOUT_MS}ms`)),
            PER_MODEL_TIMEOUT_MS
          )
        ),
      ]).finally(() => clearTimeout(timer));
      const text = result.response.text().trim();

      // Extract JSON array or object cleanly
      const jsonMatch = text.match(/(\[[\s\S]*\]|\{[\s\S]*\})/);
      if (!jsonMatch) {
        throw new Error(`Model ${modelName} did not return valid JSON.`);
      }

      return JSON.parse(jsonMatch[0]) as T;
    } catch (error: unknown) {
      const err = error instanceof Error ? error : new Error(String(error));
      const isModelNotFound =
        err.message.includes("404") || err.message.includes("is no longer available");
      if (!lastError || !isModelNotFound) {
        lastError = err;
      }

      if (
        err.message.includes("ACCESS_TOKEN_TYPE_UNSUPPORTED") ||
        err.message.includes("API key not valid")
      ) {
        throw new Error(
          "GEMINI_API_KEY was rejected by the Gemini API (invalid or unsupported token type). Please update GEMINI_API_KEY with a valid Google AI Studio API key."
        );
      }

      if (err.message.includes("429") || err.message.includes("Too Many Requests")) {
        console.log(
          `[AI Agent] Rate limit hit for ${modelName}. Falling back immediately...`
        );
      } else {
        console.warn(`[AI Agent] ${modelName} failed (${err.message}). Trying next model...`);
      }
    }
  }

  throw new Error(`AI request failed: ${lastError?.message || "Unknown error"}`);
}

function normalizeActionArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.actions)) return obj.actions;
    if (Array.isArray(obj.steps)) return obj.steps;
    return [raw];
  }
  return [];
}

/**
 * Converts a user-provided demonstration script into an ordered sequence of
 * structured Playwright BrowserAction objects, strictly respecting the user's
 * sequence and intent without adding unrelated navigation or features.
 */
export async function generateScriptActions(
  script: string,
  currentUrl: string,
  pageState: string
): Promise<BrowserAction[]> {
  const prompt = `
You are an expert browser automation agent for AutoDemo.ai.
Your task is to convert the user's explicit demonstration script into a sequence of Playwright browser actions.

TARGET URL: ${currentUrl}

USER SCRIPT:
"""
${script}
"""

INITIAL PAGE STATE (Simplified visible DOM):
${pageState.slice(0, 12000)}

STRICT RULES:
1. Prioritize and preserve the exact order of operations requested in the user script.
2. Do NOT add unrelated features, unrequested pages, or unnecessary navigation.
3. Resolve ambiguous steps into concrete Playwright actions without altering the user's intended outcome.
4. Identify dependencies between steps (e.g., opening a menu before clicking an item inside it, waiting for navigation/results after submitting).
5. Use specific selectors from the INITIAL PAGE STATE (id, aria-label, name, placeholder, text, or CSS) when visible. If an element will appear on a later page or modal, use a robust semantic or text-based Playwright selector (e.g., button:has-text("Add to Cart"), a:has-text("Products"), input[placeholder*="Search"]).
6. Return ONLY a JSON Array of action objects.

Available Actions:
- { "action": "click", "selector": "...", "description": "...", "expectedOutcome": "..." }
- { "action": "type", "selector": "...", "value": "...", "description": "...", "expectedOutcome": "..." }
- { "action": "select", "selector": "...", "value": "...", "description": "...", "expectedOutcome": "..." }
- { "action": "hover", "selector": "...", "description": "...", "expectedOutcome": "..." }
- { "action": "press", "selector": "...", "value": "Enter", "description": "...", "expectedOutcome": "..." }
- { "action": "scroll", "value": "down" | "up" | "bottom" | "top", "description": "..." }
- { "action": "wait", "value": "1500", "description": "..." }
- { "action": "navigate", "value": "https://...", "description": "..." }
- { "action": "done", "description": "Finish demonstration" }
`;

  const raw = await callGeminiJson<unknown>(prompt);
  const arr = normalizeActionArray(raw);
  return await validateBrowserActions(arr);
}

/**
 * Generates browser actions synchronized to timestamped SpeechSegments.
 */
export async function generateSpeechSyncActions(
  segments: SpeechSegment[],
  currentUrl: string,
  pageState: string
): Promise<BrowserAction[]> {
  const prompt = `
You are an expert browser automation & narration choreographer for AutoDemo.ai.
Generate a sequence of Playwright browser actions synchronized with the user's timestamped speech narration segments.

TARGET URL: ${currentUrl}

SPEECH NARRATION TIMELINE:
${JSON.stringify(
  segments.map((s) => ({
    segmentId: s.id,
    startTimeSeconds: s.startTime,
    endTimeSeconds: s.endTime,
    functionality: s.functionality || null,
    narrationText: s.text,
  })),
  null,
  2
)}

INITIAL PAGE STATE (Simplified visible DOM):
${pageState.slice(0, 12000)}

RULES:
1. For each narration segment, generate 1-3 visual browser actions that demonstrate what the narrator is describing (and the specified functionality, if provided) during [startTimeSeconds, endTimeSeconds].
2. Include "segmentId" and "targetStartTime" (in seconds, matching or within the segment's [startTimeSeconds, endTimeSeconds] window) on each action.
3. For introductory/overview narration segments where no click is needed, use gentle "scroll" or "hover" or "wait" actions so the viewer sees the relevant area.
4. Use specific selectors from INITIAL PAGE STATE when visible, or robust text/role selectors for subsequent UI states.
5. Return ONLY a JSON Array of BrowserAction objects.

Example:
[
  { "action": "scroll", "value": "top", "segmentId": "seg-1", "targetStartTime": 0, "description": "Show homepage hero" },
  { "action": "click", "selector": "a:has-text('Products')", "segmentId": "seg-2", "targetStartTime": 8, "description": "Open Products section" }
]
`;

  const raw = await callGeminiJson<unknown>(prompt);
  const arr = normalizeActionArray(raw);
  return await validateBrowserActions(arr);
}

/**
 * Backward-compatible alias for legacy callers.
 */
export async function generateBrowserActions(
  instructions: string,
  currentUrl: string,
  pageState: string
): Promise<BrowserAction[]> {
  return generateScriptActions(instructions, currentUrl, pageState);
}
