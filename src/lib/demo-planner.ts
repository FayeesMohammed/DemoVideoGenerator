import { callGeminiJson } from "./ai-agent";
import {
  BrowserAction,
  DemoMode,
  DemoPlan,
  DemoStep,
  Functionality,
  FunctionalityVerification,
} from "./demo-types";
import { validateBrowserActions } from "./security";

interface GeminiDemoPlanResponse {
  title?: string;
  steps?: Array<{
    id?: string;
    functionalityId?: string;
    feature?: string;
    description?: string;
    expectedOutcome?: string;
    actions?: BrowserAction[];
  }>;
}

const PRIORITY_RANK: Record<Functionality["demonstrationPriority"], number> = {
  high: 0,
  medium: 1,
  low: 2,
};

/**
 * Generates a standardized DemoPlan for either script mode or report mode.
 * In report mode, missing and unverified functionalities (and any features
 * dependent on them) are excluded before generating browser actions.
 */
export async function generateDemoPlan(
  functionalities: Functionality[],
  verificationResults: FunctionalityVerification[],
  mode: DemoMode,
  options?: {
    targetUrl?: string;
    scriptActions?: BrowserAction[];
  }
): Promise<DemoPlan> {
  if (mode === "script") {
    const actions = options?.scriptActions || [];
    const steps: DemoStep[] = actions
      .filter((a) => a.action !== "done")
      .map((action, idx) => ({
        id: `script-step-${idx + 1}`,
        feature: action.description || `${action.action} action`,
        description: action.description || `Execute ${action.action}`,
        actions: [action],
        expectedOutcome: action.expectedOutcome || "Action completes as instructed",
      }));

    return {
      title: "Script-Based Website Demonstration",
      mode: "script",
      steps,
      excludedFunctionalities: [],
      estimatedDuration: Math.max(5, steps.length * 2),
    };
  }

  // Report mode: filter out missing & unverified functionalities
  const statusById = new Map(
    verificationResults.map((v) => [v.functionalityId, v.status])
  );
  const excludedSet = new Set<string>();
  const excludedNames: string[] = [];

  for (const fn of functionalities) {
    const status = statusById.get(fn.id) ?? fn.verificationStatus;
    if (status !== "present") {
      excludedSet.add(fn.id);
      excludedSet.add(fn.name.toLowerCase());
      excludedNames.push(fn.name);
    }
  }

  // Propagate dependency exclusions
  let changed = true;
  while (changed) {
    changed = false;
    for (const fn of functionalities) {
      if (excludedSet.has(fn.id)) continue;
      const hasExcludedDep = fn.dependencies.some(
        (dep) => excludedSet.has(dep) || excludedSet.has(dep.toLowerCase())
      );
      if (hasExcludedDep) {
        excludedSet.add(fn.id);
        excludedSet.add(fn.name.toLowerCase());
        excludedNames.push(`${fn.name} (depends on excluded feature)`);
        changed = true;
      }
    }
  }

  const verifiedFunctionalities = functionalities
    .filter((fn) => !excludedSet.has(fn.id))
    .sort(
      (a, b) =>
        PRIORITY_RANK[a.demonstrationPriority] -
        PRIORITY_RANK[b.demonstrationPriority]
    );

  if (verifiedFunctionalities.length === 0) {
    return {
      title: "Report-Based Website Demonstration",
      mode: "report",
      steps: [],
      excludedFunctionalities: excludedNames,
      estimatedDuration: 0,
    };
  }

  const evidenceMap = new Map(
    verificationResults.map((v) => [v.functionalityId, v.evidence])
  );

  const prompt = `
You are an expert demo video director for AutoDemo.ai.
Generate a focused, accurate Playwright demonstration plan for ONLY the verified PRESENT functionalities below on ${options?.targetUrl || "the target website"}.

VERIFIED FUNCTIONALITIES:
${JSON.stringify(
  verifiedFunctionalities.map((f) => ({
    id: f.id,
    name: f.name,
    description: f.description,
    expectedBehaviour: f.expectedBehaviour,
    userJourney: f.userJourney,
    observedEvidence: evidenceMap.get(f.id) || [],
  })),
  null,
  2
)}

RULES:
1. Do NOT include any excluded/missing/unverified features.
2. Do NOT invent features not listed above.
3. Preserve logical dependency order and keep steps concise and visual.
4. Use robust Playwright selectors (text, aria-label, role, id, placeholder, or CSS).
5. Avoid destructive, financial, or account-mutating actions.
6. Every action MUST use the exact schema below (never omit "selector" for click/type/hover/select or "value" for type/select/navigate):
   - { "action": "click", "selector": "...", "description": "..." }
   - { "action": "type", "selector": "...", "value": "sample text", "description": "..." }
   - { "action": "select", "selector": "...", "value": "option", "description": "..." }
   - { "action": "hover", "selector": "...", "description": "..." }
   - { "action": "press", "selector": "...", "value": "Enter", "description": "..." }
   - { "action": "scroll", "value": "down" | "up" | "top" | "bottom", "description": "..." }
   - { "action": "wait", "value": "1200", "description": "..." }
   - { "action": "navigate", "value": "https://...", "description": "..." }
7. Return ONLY a JSON object matching:
{
  "title": "Concise demo title",
  "steps": [
    {
      "id": "step-1",
      "functionalityId": "func-1",
      "feature": "Feature name",
      "description": "What this step demonstrates",
      "expectedOutcome": "Observable result in the UI",
      "actions": [
        { "action": "click", "selector": "...", "description": "..." }
      ]
    }
  ]
}
`;

  const aiPlan = await callGeminiJson<GeminiDemoPlanResponse>(prompt);
  const steps: DemoStep[] = [];

  for (let i = 0; i < (aiPlan.steps || []).length; i++) {
    const rawStep = aiPlan.steps![i];
    const validatedActions = await validateBrowserActions(
      rawStep.actions || [],
      10
    );
    if (validatedActions.length === 0) continue;

    steps.push({
      id: rawStep.id || `step-${i + 1}`,
      functionalityId: rawStep.functionalityId,
      feature: rawStep.feature || `Step ${i + 1}`,
      description: rawStep.description || "",
      actions: validatedActions.map((a) => ({
        ...a,
        functionalityId: rawStep.functionalityId,
      })),
      expectedOutcome: rawStep.expectedOutcome || "",
    });
  }

  const totalActions = steps.reduce((sum, s) => sum + s.actions.length, 0);

  return {
    title: aiPlan.title?.trim() || "Report-Based Website Demonstration",
    mode: "report",
    steps,
    excludedFunctionalities: excludedNames,
    estimatedDuration: Math.max(5, totalActions * 2),
  };
}
