import { assertionKey, assertionKeySet } from "./assertionId.ts";
import { autoEnvBlockedKeys } from "./envBlockJudge.ts";
import type { Verdict } from "./types.ts";

/**
 * `src/build/bestRound.ts` — the pure BEST-ROUND selection rule behind the build loop's ratchet
 * (see `build/snapshot.ts` + docs/build-loop.md "Best-round ratchet").
 *
 * Ranking over EVALUATED rounds only (a round whose evaluator never graded — `verdict: null` — is
 * excluded; there is no grade to rank), best first:
 *   1. a PASSING verdict beats a failing one (even at a lower weighted score);
 *   2. FEWER failed assertions — an assertion counts as failed only when it did not pass AND it is
 *      neither un-run (`unrunAssertionIds`) nor Jev-judged environment-blocked (`envBlock` auto
 *      band), the same exclusion `build/pivot.ts` applies (no behavioral signal ≠ a failure);
 *   3. FEWER blocking items;
 *   4. HIGHER weighted total;
 *   5. a full tie → the LATER round (it carries the most feedback).
 * Empty / all-unevaluated input → `undefined` (nothing to restore to).
 */

/** One round's rankable facts. `verdict: null` = the round was never evaluated (excluded). */
export interface RoundOutcome {
  round: number;
  verdict: "pass" | "fail" | null;
  failedAssertions: number;
  blockingCount: number;
  weightedTotal: number;
}

/** An evaluated round (what {@link selectBestRound} returns). */
export type EvaluatedRoundOutcome = RoundOutcome & { verdict: "pass" | "fail" };

/** Genuinely-failed assertions in a verdict: `!pass`, excluding un-run and env-blocked (auto) ids. */
export function countFailedAssertions(verdict: Pick<Verdict, "assertions" | "unrunAssertionIds" | "envBlock">): number {
  const unrun = assertionKeySet(verdict.unrunAssertionIds);
  const envBlocked = autoEnvBlockedKeys(verdict);
  return verdict.assertions.filter((a) => {
    if (a.pass) return false;
    const key = assertionKey(a.id);
    return !unrun.has(key) && !envBlocked.has(key);
  }).length;
}

/** The rankable outcome of one evaluated round, from its (already redacted) verdict. */
export function roundOutcomeFromVerdict(round: number, verdict: Verdict): EvaluatedRoundOutcome {
  return {
    round,
    verdict: verdict.verdict === "pass" ? "pass" : "fail",
    failedAssertions: countFailedAssertions(verdict),
    blockingCount: verdict.blocking.length,
    weightedTotal: verdict.weightedTotal,
  };
}

/** Negative when `a` ranks BETTER than `b` (the documented rule, ties → later round). */
export function compareRounds(a: EvaluatedRoundOutcome, b: EvaluatedRoundOutcome): number {
  const passA = a.verdict === "pass" ? 1 : 0;
  const passB = b.verdict === "pass" ? 1 : 0;
  if (passA !== passB) return passB - passA;
  if (a.failedAssertions !== b.failedAssertions) return a.failedAssertions - b.failedAssertions;
  if (a.blockingCount !== b.blockingCount) return a.blockingCount - b.blockingCount;
  if (a.weightedTotal !== b.weightedTotal) return b.weightedTotal - a.weightedTotal;
  return b.round - a.round;
}

/** The best evaluated round per the documented rule, or `undefined` when none was evaluated.
 *  Order-independent: the input may be in any order. */
export function selectBestRound(rounds: readonly RoundOutcome[]): EvaluatedRoundOutcome | undefined {
  let best: EvaluatedRoundOutcome | undefined;
  for (const r of rounds) {
    if (r.verdict === null) continue;
    const cand = r as EvaluatedRoundOutcome;
    if (!best || compareRounds(cand, best) < 0) best = cand;
  }
  return best;
}
