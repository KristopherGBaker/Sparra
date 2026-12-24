import type { SparraConfig } from "../config.ts";
import type { ItemState } from "../state.ts";
import { assertionKey, assertionKeySet } from "./assertionId.ts";
import { RUBRIC_CRITERIA, type AssertionId, type Verdict } from "./types.ts";
import { DEFAULT_MAX_UNRUN_FRACTION, unrunShare } from "./unrunShare.ts";
import type { EffectiveEvaluatorMode } from "./evaluatorMode.ts";

/** A criterion scoring below this counts toward the GAN-pivot streak (formerly `pivot.threshold`). */
export const PIVOT_THRESHOLD = 50;

/** A failed assertion's streak at which its patch feedback escalates — uncapped evidence plus a
 *  diagnose-first instruction (formerly `build.assertionEscalateAfter`). */
export const ASSERTION_ESCALATE_AFTER = 2;

export interface PivotDecision {
  pivot: boolean;
  criterion?: string;
  streaks: Record<string, number>;
}

/**
 * GAN-style pivot: update per-criterion fail streaks from this round's verdict.
 * If any single criterion has stayed below the threshold for N consecutive rounds,
 * signal a pivot (discard & restart the item from scratch rather than patching).
 */
export function updateStreaksAndDecide(item: ItemState, verdict: Verdict, config: SparraConfig, mode?: EffectiveEvaluatorMode): PivotDecision {
  // A BLOCKED exercise is inconclusive (environment, not the artifact) — it must not move the
  // GAN-pivot machinery at all: don't advance any streak, never pivot. Keeps correct work from
  // being discarded just because the exercise couldn't run.
  if (verdict.exerciseStatus === "blocked") {
    return { pivot: false, criterion: undefined, streaks: { ...item.criterionFailStreak } };
  }
  // So is an UNGRADED one — every assertion, or more than `evaluator.maxUnrunFraction` of them, un-run
  // (the share part does not apply to an `inspect` verdict: `mode` is the round's effective mode).
  const max = config.evaluator?.maxUnrunFraction ?? DEFAULT_MAX_UNRUN_FRACTION;
  if (unrunShare(verdict.assertions, verdict.unrunAssertionIds, max, mode).ungraded) {
    return { pivot: false, criterion: undefined, streaks: { ...item.criterionFailStreak } };
  }
  const streaks = { ...item.criterionFailStreak };
  let pivot = false;
  let criterion: string | undefined;

  for (const c of RUBRIC_CRITERIA) {
    const score = verdict.scores[c] ?? 0;
    if (score < PIVOT_THRESHOLD) {
      streaks[c] = (streaks[c] ?? 0) + 1;
      if (streaks[c]! >= config.pivot.N) {
        pivot = true;
        criterion = c;
      }
    } else {
      streaks[c] = 0;
    }
  }

  return { pivot, criterion, streaks };
}

/**
 * Per-ASSERTION fail streaks — the finer-grained companion to the per-criterion GAN streaks,
 * feeding the escalation register (`ASSERTION_ESCALATE_AFTER`) in the patch branch.
 *
 * Mirrors `updateStreaksAndDecide`'s guards: a BLOCKED exercise or an UNGRADED verdict (all-un-run,
 * or mostly un-run — above `maxUnrunFraction`, default 0.5, except in `inspect` `mode`, which is exempt
 * from the mostly-un-run part) is inconclusive (environment, not the
 * artifact) and advances NO streak. Otherwise each FAILED, RUN
 * (non-un-run) assertion's streak increments; every OTHER previously-tracked id that carries a live
 * signal this round (passed, or simply not failing/absent) resets to 0 — exactly as
 * `updateStreaksAndDecide` zeroes a criterion whose score is at/above threshold, so a fixed
 * assertion can't keep a stale streak and spuriously escalate. Un-run ids carry no signal and are
 * left untouched. Returns a fresh map (never mutates `item`).
 */
export function updateAssertionStreaks(
  item: ItemState,
  verdict: Verdict,
  maxUnrunFraction: number = DEFAULT_MAX_UNRUN_FRACTION,
  mode?: EffectiveEvaluatorMode
): Record<string, number> {
  const streaks = { ...(item.assertionFailStreak ?? {}) };
  if (verdict.exerciseStatus === "blocked") return streaks;
  if (unrunShare(verdict.assertions, verdict.unrunAssertionIds, maxUnrunFraction, mode).ungraded) return streaks;
  const unrun = assertionKeySet(verdict.unrunAssertionIds);
  // Keys of the ids that FAILED with a live signal this round (un-run ids are no-signal, excluded).
  const failing = new Set(verdict.assertions.filter((a) => !a.pass && !unrun.has(assertionKey(a.id))).map((a) => assertionKey(a.id)));
  // Reset every previously-tracked id that is NOT failing this round and still carries a signal
  // (i.e. it is not un-run now) — a fixed/absent assertion drops back to 0.
  for (const key of Object.keys(streaks)) {
    if (unrun.has(key)) continue; // no signal — leave this id's streak as-is
    if (!failing.has(key)) streaks[key] = 0;
  }
  // Advance the failing ids.
  for (const key of failing) streaks[key] = (streaks[key] ?? 0) + 1;
  return streaks;
}

/** Failed assertion ids whose streak has reached the escalation threshold (`>= after`, `after > 0`).
 *  Un-run ids never qualify. Empty when escalation is disabled (`after <= 0`) or nothing is at
 *  streak. */
export function assertionsToEscalate(streaks: Record<string, number>, verdict: Verdict, after: number): AssertionId[] {
  if (after <= 0) return [];
  const unrun = assertionKeySet(verdict.unrunAssertionIds);
  return verdict.assertions
    .filter((a) => !a.pass && !unrun.has(assertionKey(a.id)) && (streaks[assertionKey(a.id)] ?? 0) >= after)
    .map((a) => a.id);
}
