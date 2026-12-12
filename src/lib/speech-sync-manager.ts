import { AutoNarrationSegment } from "./auto-speech-generator";
import { BrowserAction, DemoPlan, DemoStep, SpeechSegment } from "./demo-types";
import { formatSecondsLabel } from "./speech-script-parser";

/**
 * Stage A: Aligns the DemoPlan's browser actions with the estimated
 * narration timeline so each step executes while its narration is playing.
 */
export function prepareSynchronizedDemoPlan(
  demoPlan: DemoPlan,
  narrationSegments: AutoNarrationSegment[]
): {
  synchronizedPlan: DemoPlan;
  estimatedTotalDuration: number;
} {
  const introSeg = narrationSegments.find((s) => s.kind === "intro");
  let cursorSec = introSeg ? Math.min(introSeg.estimatedDurationSec, 6) : 1.5;

  const stepSegMap = new Map(
    narrationSegments
      .filter((s) => s.kind === "step" && s.stepId)
      .map((s) => [s.stepId!, s])
  );

  const synchronizedSteps: DemoStep[] = demoPlan.steps.map((step) => {
    const seg = stepSegMap.get(step.id);
    const stepStart = cursorSec;
    const segDur = seg ? seg.estimatedDurationSec : Math.max(3, step.actions.length * 2);

    const actions: BrowserAction[] = step.actions.map((act, idx) => ({
      ...act,
      segmentId: seg?.id || step.id,
      targetStartTime: idx === 0 ? Math.round(stepStart * 10) / 10 : undefined,
    }));

    cursorSec += Math.max(2.5, segDur);

    return {
      ...step,
      actions,
    };
  });

  const outroSeg = narrationSegments.find((s) => s.kind === "outro");
  const estimatedTotalDuration =
    cursorSec + (outroSeg ? outroSeg.estimatedDurationSec : 2.5);

  return {
    synchronizedPlan: {
      ...demoPlan,
      steps: synchronizedSteps,
      estimatedDuration: Math.ceil(estimatedTotalDuration),
    },
    estimatedTotalDuration,
  };
}

/**
 * Stage B: Reconciles narration segments with actual executed browser actions.
 * - Drops narration for any step whose actions all failed (never claiming a
 *   failed action succeeded).
 * - Updates segment startTime/endTime using actual recorded timestamps.
 */
export function reconcileNarrationWithExecution(
  narrationSegments: AutoNarrationSegment[],
  synchronizedPlan: DemoPlan,
  actionsTaken: BrowserAction[]
): {
  speechSegments: SpeechSegment[];
  scriptText: string;
} {
  // Map stepId / functionalityId -> actual execution stats
  const stepStats = new Map<
    string,
    { succeeded: number; failed: number; firstSuccessSec: number | null }
  >();

  for (const act of actionsTaken) {
    const key = act.segmentId || act.functionalityId || "";
    if (!key) continue;
    const entry = stepStats.get(key) || {
      succeeded: 0,
      failed: 0,
      firstSuccessSec: null,
    };
    if (act.success !== false) {
      entry.succeeded += 1;
      const sec = typeof act.timestamp === "number" ? act.timestamp / 1000 : 0;
      if (entry.firstSuccessSec === null || sec < entry.firstSuccessSec) {
        entry.firstSuccessSec = sec;
      }
    } else {
      entry.failed += 1;
    }
    stepStats.set(key, entry);
  }

  const finalSegments: SpeechSegment[] = [];
  let cursorSec = 0;

  for (const seg of narrationSegments) {
    if (seg.kind === "step") {
      const stats =
        stepStats.get(seg.id) ||
        (seg.stepId ? stepStats.get(seg.stepId) : undefined) ||
        (seg.functionalityId ? stepStats.get(seg.functionalityId) : undefined);

      // If this step's actions all failed, exclude its narration
      if (stats && stats.succeeded === 0 && stats.failed > 0) {
        continue;
      }

      const actualStart =
        stats && stats.firstSuccessSec !== null
          ? Math.max(cursorSec, Math.floor(stats.firstSuccessSec))
          : cursorSec;
      const dur = Math.max(2, Math.ceil(seg.estimatedDurationSec));
      const end = actualStart + dur;

      finalSegments.push({
        id: seg.id,
        startTime: actualStart,
        endTime: end,
        text: seg.text,
        functionality: seg.feature,
      });
      cursorSec = end;
    } else {
      const start = cursorSec;
      const dur = Math.max(2, Math.ceil(seg.estimatedDurationSec));
      const end = start + dur;
      finalSegments.push({
        id: seg.id,
        startTime: start,
        endTime: end,
        text: seg.text,
        functionality: seg.feature,
      });
      cursorSec = end;
    }
  }

  // Ensure at least intro/outro remain if every step failed
  const scriptText = finalSegments
    .map((s) => {
      const header = `${formatSecondsLabel(s.startTime)} - ${formatSecondsLabel(s.endTime)}`;
      const tag = s.functionality ? `\n[Functionality: ${s.functionality}]` : "";
      return `${header}${tag}\n${s.text}`;
    })
    .join("\n\n");

  return {
    speechSegments: finalSegments,
    scriptText,
  };
}

export function isStepInPlan(step: DemoStep, actionsTaken: BrowserAction[]): boolean {
  return actionsTaken.some(
    (a) =>
      a.success !== false &&
      (a.segmentId === step.id ||
        (step.functionalityId && a.functionalityId === step.functionalityId))
  );
}
