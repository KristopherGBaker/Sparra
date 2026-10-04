import { readiness, type DepNode } from "../build/depGraph.ts";

/**
 * `src/conduct/schedule.ts` — the ready-set scheduler both conduct paths (deterministic + brain)
 * drive their units through.
 *
 * A unit STARTS only once every dependency is `accepted`; independent units still overlap up to
 * `concurrency`. A unit whose dependency settled non-accepted is never run — it is handed to `block`
 * with the blocker(s) named (transitively, via `src/build/depGraph.ts` `readiness`). No deadlock:
 * when nothing is runnable and nothing is in flight, every remaining unit is blocked too.
 *
 * Pure over its hooks (no I/O of its own): `run` executes + finalizes one unit (its resulting outcome
 * is read back via `outcomeOf`), `block` records a blocked unit. Outcomes map onto depGraph statuses:
 * `accepted` → passed; `pending`/`running`/absent → not settled; anything else (`exhausted`,
 * `abandoned`, `error`, `inconclusive`, `grade-not-independent`, `blocked`, …) → failed.
 */

export interface ScheduleParams {
  /** The FULL unit graph of the run (including units not scheduled this invocation, e.g. a resume's
   *  already-accepted units) — a validated, acyclic graph. */
  graph: DepNode[];
  /** The units to execute this invocation, in input order. */
  ids: string[];
  concurrency: number;
  /** The persisted outcome of any unit in the graph (read after `run` settles to learn the result). */
  outcomeOf: (id: string) => string | undefined;
  /** Execute + finalize one unit. A rejection is treated as a non-accepted settle (never stalls). */
  run: (id: string) => Promise<void>;
  /** Record one unit as blocked by its direct non-accepted dependencies. */
  block: (id: string, blockedBy: string[]) => Promise<void>;
}

export interface ScheduleResult {
  /** Units handed to `run`, in start order. */
  started: string[];
  /** Units handed to `block`, in block order. */
  blocked: { id: string; blockedBy: string[] }[];
  /** The most units ever in flight at once. */
  peakConcurrency: number;
}

/** Map a persisted unit outcome onto a depGraph status (`undefined` = not settled yet). */
export function scheduleStatus(outcome: string | undefined): string | undefined {
  if (outcome === "accepted") return "passed";
  if (outcome === undefined || outcome === "pending" || outcome === "running") return undefined;
  return "failed";
}

export async function runScheduled(p: ScheduleParams): Promise<ScheduleResult> {
  const scheduled = new Set(p.ids);
  const inFlight = new Map<string, Promise<void>>();
  const done = new Set<string>();
  const blockedIds = new Set<string>();
  const result: ScheduleResult = { started: [], blocked: [], peakConcurrency: 0 };
  const limit = Math.max(1, Math.floor(p.concurrency) || 1);

  const statusOf = (id: string): string | undefined => {
    if (!scheduled.has(id)) {
      // Not executed this invocation: its persisted outcome is final; a still-`pending`/`running` one
      // is treated as in flight elsewhere — it neither readies nor blocks (deadlock rule covers it).
      const s = scheduleStatus(p.outcomeOf(id));
      return s ?? "running";
    }
    if (blockedIds.has(id)) return "blocked";
    if (inFlight.has(id)) return "running";
    if (done.has(id)) return scheduleStatus(p.outcomeOf(id)) ?? "failed";
    return undefined;
  };
  const settled = (id: string): boolean => done.has(id) || blockedIds.has(id) || inFlight.has(id);
  const markBlocked = async (id: string, blockedBy: string[]): Promise<void> => {
    blockedIds.add(id);
    result.blocked.push({ id, blockedBy });
    await p.block(id, blockedBy);
  };

  for (;;) {
    const r = readiness(p.graph, statusOf);
    for (const b of r.blocked) {
      if (scheduled.has(b.id) && !settled(b.id)) await markBlocked(b.id, b.blockedBy);
    }
    const ready = r.ready.filter((id) => scheduled.has(id) && !settled(id));
    for (const id of ready) {
      if (inFlight.size >= limit) break;
      result.started.push(id);
      const task = p
        .run(id)
        .catch(() => {})
        .then(() => {
          inFlight.delete(id);
          done.add(id);
        });
      inFlight.set(id, task);
      result.peakConcurrency = Math.max(result.peakConcurrency, inFlight.size);
    }
    if (inFlight.size === 0) {
      // Nothing runnable and nothing in flight: resolve every remaining unit as blocked by its
      // dependencies that are not accepted (never a hang).
      const remaining = p.ids.filter((id) => !settled(id));
      if (remaining.length === 0) break;
      const byId = new Map(p.graph.map((n) => [n.id, n] as const));
      for (const id of remaining) {
        const deps = byId.get(id)?.dependsOn ?? [];
        await markBlocked(id, deps.filter((d) => statusOf(d) !== "passed"));
      }
      break;
    }
    await Promise.race(inFlight.values());
  }
  return result;
}
