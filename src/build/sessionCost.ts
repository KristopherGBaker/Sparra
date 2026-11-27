import fs from "node:fs";
import path from "node:path";
import type { Paths } from "../paths.ts";
import { getBackend } from "../sdk/backend.ts";

/**
 * Per-run spend for a RESUMED role-run session.
 *
 * The Claude Agent SDK reports a resumed session's `total_cost_usd`/`modelUsage` as the session's
 * running total ("a resumed or forked session continues from the total its transcript saved"), so a
 * resumed generator that spent $1.58 on top of a $13.48 first run reported $15.06 — which read as a
 * blown $10 `maxBudgetUsd` cap. The SDK's own cap counts only this query's spend; only the reported
 * figure was cumulative.
 *
 * The fix needs the session's total BEFORE this run, which no SDK message carries. So the role runner
 * and the autonomous build loop's generator (`generate.ts`, whose patch rounds resume the previous
 * round's session) record every session's running total here when a run ends, and a later resume of
 * that session subtracts it. A JSON re-ask inside one call already holds the first segment's figures
 * in memory and splits against those instead (`accrueResumedSegment`). Numbers + ids only —
 * holdout-safe.
 */

export interface UsageTotals {
  costUsd: number;
  tokens: number;
}

/** One ledger line: a session's running totals as of the end of a role run. */
export interface SessionTotalsRecord extends UsageTotals {
  backend: string;
  sessionId: string;
  at: string;
}

/** The append-only ledger of session running totals, under `.sparra/traces/`. */
export function sessionCostLedgerPath(paths: Pick<Paths, "traces">): string {
  return path.join(paths.traces, "session-costs.jsonl");
}

/** The LAST recorded totals for `(backend, sessionId)`, or undefined when the session is unknown
 *  (never run through the role runner, or the ledger is missing). Skips torn/unparseable lines. */
export function readSessionTotals(file: string, backend: string, sessionId: string): UsageTotals | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  let found: UsageTotals | undefined;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Partial<SessionTotalsRecord>;
      if (r.backend === backend && r.sessionId === sessionId) {
        found = { costUsd: finite(r.costUsd), tokens: finite(r.tokens) };
      }
    } catch {
      // a torn line (killed mid-append) never hides the records around it
    }
  }
  return found;
}

/** Append a session's running totals. Best-effort: a ledger failure never fails the role run. */
export function recordSessionTotals(file: string, r: Omit<SessionTotalsRecord, "at">): void {
  if (!r.sessionId) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const rec: SessionTotalsRecord = { backend: r.backend, sessionId: r.sessionId, costUsd: finite(r.costUsd), tokens: finite(r.tokens), at: new Date().toISOString() };
    fs.appendFileSync(file, JSON.stringify(rec) + "\n");
  } catch {
    // best-effort only
  }
}

/**
 * Split what a resumed session REPORTED into this run's own spend and the session's running total.
 * Pure. Applied per field (cost and tokens), with `prior` = the session's total before this run:
 *   - no `prior` (a fresh session, or one the ledger never saw): `run` = `session` = reported;
 *   - a `cumulative` backend whose figure is at least `prior`: `run` = reported − prior,
 *     `session` = reported;
 *   - otherwise (a per-run backend, or a cumulative one whose transcript had no saved total, so the
 *     figure came back below `prior`): `run` = reported, `session` = prior + reported.
 */
export function splitResumedSpend(
  reported: UsageTotals,
  prior: UsageTotals | undefined,
  cumulative: boolean
): { run: UsageTotals; session: UsageTotals } {
  // No prior total: the reported figures pass through untouched (a fresh run's numbers are unchanged).
  if (!prior) return { run: { ...reported }, session: { ...reported } };
  const rep = { costUsd: finite(reported.costUsd), tokens: finite(reported.tokens) };
  const split = (now: number, before: number): [run: number, session: number] =>
    cumulative && now >= before ? [round(now - before), now] : [now, round(before + now)];
  const [runCost, sessionCost] = split(rep.costUsd, finite(prior.costUsd));
  const [runTokens, sessionTokens] = split(rep.tokens, finite(prior.tokens));
  return { run: { costUsd: runCost, tokens: runTokens }, session: { costUsd: sessionCost, tokens: sessionTokens } };
}

/** A session's spend so far, split as {@link splitResumedSpend} returns it. */
export interface SpendSplit {
  run: UsageTotals;
  session: UsageTotals;
}

/**
 * Add one more resumed segment of the SAME session (a JSON re-ask) to a running split: the segment's
 * reported figures are split against the session total as it stands now, and only its own spend is
 * added to `run`. Pure; built on {@link splitResumedSpend}.
 */
export function accrueResumedSegment(spend: SpendSplit, reported: UsageTotals, cumulative: boolean): SpendSplit {
  const seg = splitResumedSpend(reported, spend.session, cumulative);
  return {
    run: { costUsd: round(spend.run.costUsd + seg.run.costUsd), tokens: spend.run.tokens + seg.run.tokens },
    session: seg.session,
  };
}

/**
 * Whether `backend` (default `claude`) reports a RESUMED session's usage as the session's running
 * total (`capabilities.cumulativeUsageOnResume`). An unregistered id answers false: its figures pass
 * through unchanged, as they did before any split.
 */
export function reportsCumulativeOnResume(backend: string | undefined): boolean {
  try {
    return getBackend(backend ?? "claude").capabilities.cumulativeUsageOnResume === true;
  } catch {
    return false;
  }
}

const finite = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);
/** Strip float noise from a difference (15.06 − 13.48 = 1.5800000000000018). */
const round = (n: number): number => Math.round(n * 1e6) / 1e6;
