import { callGeminiJson } from "./ai-agent";
import { DemoPlan, Functionality } from "./demo-types";

export interface AutoNarrationSegment {
  id: string;
  kind: "intro" | "step" | "outro";
  stepId?: string;
  functionalityId?: string;
  feature: string;
  text: string;
  estimatedDurationSec: number;
}

interface GeminiAutoSpeechResponse {
  introduction?: string;
  steps?: Array<{
    stepId?: string;
    functionalityId?: string;
    feature?: string;
    narration?: string;
  }>;
  conclusion?: string;
}

export function estimateSpeechDurationSeconds(
  text: string,
  speakingSpeed: number = 1.0
): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const wordsPerSecond = 2.4 * Math.max(0.6, Math.min(1.6, speakingSpeed));
  return Math.max(2.5, Math.ceil((words / wordsPerSecond) * 10) / 10);
}

/**
 * Generates a concise, natural narration script directly from the finalized
 * DemoPlan and verified functionalities, matching the exact demonstration order
 * without inventing features or describing missing/unverified functionalities.
 */
export async function generateAutoSpeechScript(params: {
  websiteUrl: string;
  reportSummary?: string;
  technologies?: string[];
  verifiedFunctionalities: Functionality[];
  demoPlan: DemoPlan;
  speakingSpeed?: number;
}): Promise<AutoNarrationSegment[]> {
  const {
    websiteUrl,
    reportSummary,
    technologies = [],
    verifiedFunctionalities,
    demoPlan,
    speakingSpeed = 1.0,
  } = params;

  const verifiedMap = new Map(verifiedFunctionalities.map((f) => [f.id, f]));

  const stepPayload = demoPlan.steps.map((step, idx) => {
    const fn = step.functionalityId
      ? verifiedMap.get(step.functionalityId)
      : undefined;
    return {
      order: idx + 1,
      stepId: step.id,
      functionalityId: step.functionalityId,
      feature: step.feature,
      description: step.description,
      expectedOutcome: step.expectedOutcome,
      actions: step.actions.map((a) => ({
        action: a.action,
        description: a.description,
      })),
      technologyDetails: fn?.technologyDetails || [],
    };
  });

  const prompt = `
You are a professional SaaS product demo narrator for AutoDemo.ai.
Generate a concise, engaging voiceover script for a live website demonstration of ${websiteUrl}.

REPORT OVERVIEW:
${reportSummary || "Verified website functionality walkthrough."}
Technologies (report-provided): ${technologies.join(", ") || "Web application"}

FINALIZED DEMONSTRATION PLAN (THE ONLY FEATURES BEING DEMONSTRATED):
${JSON.stringify(stepPayload, null, 2)}

STRICT RULES:
1. Follow the EXACT order of steps in the FINALIZED DEMONSTRATION PLAN.
2. Do NOT mention or claim any missing, unverified, or excluded features (${demoPlan.excludedFunctionalities.join(", ") || "none"}).
3. Keep each segment concise (1-2 clear sentences, ~10-22 words) so the video stays crisp and well-paced.
4. Explain what the user is seeing on screen during each step, including relevant technical details only where helpful.
5. Include a brief introduction and a brief conclusion.

Return ONLY a JSON object matching:
{
  "introduction": "Brief 1-sentence welcome introducing the website.",
  "steps": [
    {
      "stepId": "step-1",
      "functionalityId": "func-1",
      "feature": "Feature Name",
      "narration": "1-2 concise sentences describing this interaction and outcome."
    }
  ],
  "conclusion": "Brief 1-sentence wrap-up."
}
`;

  let aiResp: GeminiAutoSpeechResponse | null = null;
  try {
    aiResp = await callGeminiJson<GeminiAutoSpeechResponse>(prompt);
  } catch (err) {
    console.warn("[AutoSpeech] Gemini generation fallback triggered:", err);
  }

  const segments: AutoNarrationSegment[] = [];

  const introText =
    aiResp?.introduction?.trim() ||
    `Welcome to ${demoPlan.title || "this website demonstration"}. Let's walk through the verified features.`;
  segments.push({
    id: "auto-intro",
    kind: "intro",
    feature: "Introduction",
    text: introText,
    estimatedDurationSec: estimateSpeechDurationSeconds(introText, speakingSpeed),
  });

  const aiStepMap = new Map(
    (aiResp?.steps || []).map((s) => [s.stepId || s.functionalityId || "", s])
  );

  for (const step of demoPlan.steps) {
    const matched =
      aiStepMap.get(step.id) ||
      (step.functionalityId ? aiStepMap.get(step.functionalityId) : undefined);
    const text =
      matched?.narration?.trim() ||
      `${step.description || step.feature}. ${step.expectedOutcome || ""}`.trim();

    segments.push({
      id: `auto-${step.id}`,
      kind: "step",
      stepId: step.id,
      functionalityId: step.functionalityId,
      feature: step.feature,
      text,
      estimatedDurationSec: estimateSpeechDurationSeconds(text, speakingSpeed),
    });
  }

  const outroText =
    aiResp?.conclusion?.trim() ||
    "That concludes our automated walkthrough of the verified website functionalities.";
  segments.push({
    id: "auto-outro",
    kind: "outro",
    feature: "Conclusion",
    text: outroText,
    estimatedDurationSec: estimateSpeechDurationSeconds(outroText, speakingSpeed),
  });

  return segments;
}
