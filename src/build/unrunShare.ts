import { assertionKey, assertionKeySet } from "./assertionId.ts";
import type { EffectiveEvaluatorMode } from "./evaluatorMode.ts";
import type { AssertionId } from "./types.ts";

/**
 * `src/build/unrunShare.ts` — the ONE rule deciding whether a verdict is UNGRADED because too few of
 * its assertions actually ran (`unrunAssertionIds`): an environment that couldn't run the gates, not
 * a behavioral failure of the artifact. Both verdict parsers (`evaluate.ts`, `roleRun.ts`), the fail
 * reason (`failReason.ts`), the pivot streaks (`pivot.ts`) and the build loop's inconclusive branch
 * + second-opinion gate (`phases/build.ts`) all ask it, so the threshold lives here only.
 *
 *   - `allUnrun`    — every assertion un-run (the original rule, the 1.0 edge);
 *   - `mostlyUnrun` — the un-run SHARE is strictly ABOVE `evaluator.maxUnrunFraction`.
 *
 * Either one means the verdict can't be `pass` and the round carries no signal — EXCEPT that in
 * `inspect` mode `mostlyUnrun` alone does not: an inspect judge executes nothing by design, so a
 * runtime assertion it lists as un-run is the mode working, not a broken environment (its verdict
 * records that it judged by reading — `inspectReadingLine`). `allUnrun` stays ungraded in every
 * mode; `exercise` and `evidence` keep both parts. PURE.
 */

/** `evaluator.maxUnrunFraction`'s default — more than half the assertions un-run is ungraded. */
export const DEFAULT_MAX_UNRUN_FRACTION = 0.5;

export interface UnrunShare {
  /** Assertions in the verdict that are un-run. */
  unrun: number;
  /** Assertions in the verdict. */
  total: number;
  allUnrun: boolean;
  /** `total > 0 && unrun / total > maxUnrunFraction` (strict). True alongside `allUnrun` unless the
   *  fraction is 1. */
  mostlyUnrun: boolean;
  /** `allUnrun || mostlyUnrun` (only `allUnrun` in `inspect`) — ungraded for environment reasons. */
  ungraded: boolean;
}

/** The count-based core: `unrun` of `total` assertions un-run (clamped to [0, total]). `mode` is the
 *  EFFECTIVE evaluator mode (omitted ⇒ the `exercise`/`evidence` rule). */
export function unrunShareFromCounts(
  unrun: number,
  total: number,
  maxUnrunFraction: number = DEFAULT_MAX_UNRUN_FRACTION,
  mode?: EffectiveEvaluatorMode
): UnrunShare {
  const n = Math.max(0, Math.min(unrun, total));
  const allUnrun = total > 0 && n >= total;
  const mostlyUnrun = total > 0 && n / total > maxUnrunFraction;
  return { unrun: n, total, allUnrun, mostlyUnrun, ungraded: allUnrun || (mostlyUnrun && mode !== "inspect") };
}

/** The verdict form: counts the assertions whose id is in `unrunIds` (by key, so `7` and `"7"` match
 *  and a duplicate or stray id is never double-counted). */
export function unrunShare(
  assertions: readonly { id: AssertionId }[],
  unrunIds: readonly AssertionId[] | undefined,
  maxUnrunFraction: number = DEFAULT_MAX_UNRUN_FRACTION,
  mode?: EffectiveEvaluatorMode
): UnrunShare {
  const unrun = assertionKeySet(unrunIds);
  return unrunShareFromCounts(assertions.filter((a) => unrun.has(assertionKey(a.id))).length, assertions.length, maxUnrunFraction, mode);
}
