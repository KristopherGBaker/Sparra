import type { LimitHit } from "../sdk/backend.ts";
import { sleep } from "../util/sleep.ts";

/** Cap on a SINGLE limit wait: 6h, long enough to wait out a Claude 5-hour plan window in one sleep
 *  (formerly `build.autoRestart.maxWaitSec`). A longer window → wait the cap, retry, wait again. */
export const AUTO_RESTART_MAX_WAIT_SEC = 21_600;
/** Recheck cadence when the backend gives no reset time, e.g. Codex (formerly `…autoRestart.pollSec`). */
export const AUTO_RESTART_POLL_SEC = 300;
/** Total wait cycles per run before the build stops, resumably (formerly `…autoRestart.maxRestarts`). */
export const AUTO_RESTART_MAX_RESTARTS = 20;

/**
 * The "heartbeat": when the build loop hits a provider rate/usage limit, wait for the
 * window to reopen instead of burning a round on a dead session.
 *
 * A single wait is bounded by `AUTO_RESTART_MAX_WAIT_SEC`. When the backend reports a reset time
 * (Claude plan limits do), we sleep until then (+ a small cushion), capped by that bound.
 * When it doesn't (Codex), we sleep one `AUTO_RESTART_POLL_SEC` interval and let the caller retry —
 * a still-limited retry produces another LimitHit and another wait. The caller bounds the total
 * number of these cycles via `AUTO_RESTART_MAX_RESTARTS`, so a stuck limit can't loop forever.
 */

/** How long a single wait should sleep, in ms. Pure (clock injected) so it's unit-testable. */
export function waitMsFor(hit: LimitHit, nowMs: number): number {
  const capMs = AUTO_RESTART_MAX_WAIT_SEC * 1000;
  if (hit.resetAt && hit.resetAt > nowMs) {
    return Math.min(hit.resetAt - nowMs + 5_000, capMs); // +5s cushion past the reset
  }
  return Math.min(AUTO_RESTART_POLL_SEC * 1000, capMs); // no reset time → one poll interval
}

/** Sleep out one limit-wait cycle, narrating progress. Injected as a BuildDeps seam so
 *  tests substitute an instant no-op (no real time passes). */
export async function waitForLimit(
  hit: LimitHit,
  log: (m: string) => void,
  signal?: AbortSignal,
  nowMs: number = Date.now()
): Promise<void> {
  const ms = waitMsFor(hit, nowMs);
  const resumes = hit.resetAt
    ? `~${new Date(hit.resetAt).toLocaleTimeString()}`
    : `recheck in ${Math.ceil(ms / 1000)}s`;
  log(
    `${hit.kind} limit hit${hit.rateLimitType ? ` (${hit.rateLimitType})` : ""} — pausing ${Math.ceil(ms / 1000)}s, resumes ${resumes}.`
  );
  await sleep(ms, signal);
}
