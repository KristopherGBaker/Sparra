/**
 * Per-item budget guard — "start closed". The build loop tracks an item's
 * cumulative cost and stops working it the moment it crosses the configured cap,
 * marking it BUDGET_EXCEEDED rather than silently continuing. The run-level guards
 * (total USD per run, item/run wall-clock) share the same shape.
 *
 * Convention (matches the rest of the config): a cap of 0 (or negative) means
 * "no cap / unlimited".
 */

/** True when the cap is active and accumulated spend has reached/passed it. */
export function budgetExceeded(capUsd: number, spentUsd: number): boolean {
  return capUsd > 0 && spentUsd >= capUsd;
}

/**
 * Token-based variant of the same guard. On a subscription account the dollar
 * figure is only a notional proxy (you're billed in tokens against rate limits,
 * not in USD), so a token cap is the more direct lever. Same convention: 0 = no cap.
 */
export function tokensExceeded(capTokens: number, usedTokens: number): boolean {
  return capTokens > 0 && usedTokens >= capTokens;
}

/**
 * The budget still available for the next session, given a per-item cap and what
 * the item has already spent. Returns 0 when there is no cap (0 = unlimited),
 * which the session layer also treats as "no per-session budget".
 */
export function remainingBudget(capUsd: number, spentUsd: number): number {
  if (capUsd <= 0) return 0; // no cap
  return Math.max(0, capUsd - spentUsd);
}

/** Treat missing/non-finite backend cost as zero so summaries and state never drift to NaN. */
export function costUsdOrZero(costUsd: number | null | undefined): number {
  return typeof costUsd === "number" && Number.isFinite(costUsd) ? costUsd : 0;
}

/** A finite measurement, else 0 — a NaN/±Infinity spend or elapsed reading never trips a cap. */
const finiteOrZero = (v: number): number => (Number.isFinite(v) ? v : 0);

/**
 * Run-level USD guard (`build.maxBudgetUsdPerRun`): true when the cap is active and the run's
 * cumulative spend (see {@link runSpendUsd}) has reached/passed it. Same 0/negative = off convention.
 */
export function runBudgetExceeded(capUsd: number, runSpentUsd: number): boolean {
  return capUsd > 0 && finiteOrZero(runSpentUsd) >= capUsd;
}

/**
 * Wall-clock guard (`build.maxWallClockMinutesPerItem` / `…PerRun`): true when the cap (minutes)
 * is active and the accumulated ACTIVE elapsed time (ms) has reached/passed it.
 */
export function wallClockExceeded(capMinutes: number, elapsedMs: number): boolean {
  return capMinutes > 0 && finiteOrZero(elapsedMs) >= capMinutes * 60_000;
}

/** A run's cumulative spend: the sum of its items' persisted `costUsd` (non-finite entries → 0). */
export function runSpendUsd(items: readonly { costUsd?: number | null }[]): number {
  return items.reduce((sum, it) => sum + costUsdOrZero(it.costUsd), 0);
}

/**
 * The fallback token cap applies only when an active USD cap cannot bind because reported
 * accumulated cost is zero/unknown, and only when the user has not set an explicit token cap.
 */
export function zeroCostTokenFallbackExceeded(args: {
  usdCap: number;
  explicitTokenCap: number;
  zeroCostTokenCap: number;
  spentUsd: number;
  usedTokens: number;
}): boolean {
  return args.usdCap > 0 && args.explicitTokenCap <= 0 && args.spentUsd <= 0 && tokensExceeded(args.zeroCostTokenCap, args.usedTokens);
}
