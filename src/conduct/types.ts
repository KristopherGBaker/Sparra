import type { RunUnitResult } from "./cycle.ts";
import type { DecisionRecord } from "./decision.ts";

/**
 * `src/conduct/types.ts` — the on-disk shapes for a `sparra conduct` run.
 *
 * The filesystem is the source of truth (like every other Sparra phase): a run's `run.json` plus
 * its per-unit briefs/contracts under `.sparra/conduct/<runId>/` fully describe it, so a crashed or
 * interrupted run is both inspectable AND resumable in place via `sparra conduct --resume <runId>`.
 * Only holdout-safe, `ParentSummary`-derived control values are recorded —
 * never a raw transcript, a verdict dump, holdout text, or an evaluator trace dir.
 */

/** One decomposed unit (prompt → 1..N of these via the `decomposer` role). */
export interface ConductUnit {
  /** Stable id, e.g. `unit-001`. */
  id: string;
  title: string;
  summary: string;
  /** The full brief text written to `<runDir>/<id>/brief.md`. */
  brief: string;
  /** Ids of units this one needs (validated by `src/build/depGraph.ts`: no unknown/self/duplicate
   *  edges, acyclic). A unit starts only once every dependency is `accepted`. `[]` = independent. */
  dependsOn: string[];
}

/** Terminal-or-pending outcome recorded for one unit. Mirrors `RunUnitResult["outcome"]` (`./cycle.ts`)
 *  plus the conduct-only lifecycle markers. */
export type UnitOutcome =
  | RunUnitResult["outcome"]
  | "pending"
  | "running"
  | "dry-run"
  | "error"
  /** A conductor decision (brain or human) ended the unit deliberately without acceptance. */
  | "abandoned"
  /** Never run: a dependency ended non-accepted (or its dependencies' work could not be stacked) —
   *  `blockedBy` names the blocker(s). Re-enterable on `--resume`. */
  | "blocked";

/** One unit's persisted entry in `run.json`. Fields (score/cost/branch/worktree) are derived from
 *  the unit's role `ParentSummary`s — never hardcoded. */
export interface UnitStateEntry {
  id: string;
  title: string;
  outcome: UnitOutcome;
  briefPath: string;
  contractPath?: string;
  /** True when the contract negotiation converged (evaluator agreed); false when it was forced
   *  (rounds exhausted, proceeded with the latest proposal). */
  contractAgreed?: boolean;
  contractForced?: boolean;
  /** Final evaluator weighted score (`ParentSummary.weightedTotal`). */
  score?: number;
  /** Summed `costUsd` across the unit's role runs. */
  cost?: number;
  /** Summed `tokens` across the unit's role runs (`ParentSummary.tokens`). Additive; feeds the stop
   *  report's exact spend line. Absent on older/pre-feature runs. */
  tokens?: number;
  /** Path to this unit's structured stop report (`<runDir>/<unitId>/stop.md`), set ONLY when a
   *  terminal non-pass outcome (`exhausted`/`abandoned`/`error`) actually wrote one. Absent when the
   *  unit passed, when reporting is not applicable, or when the best-effort write FAILED (so the field
   *  never falsely claims the artifact exists). Older runs without this field render without markers. */
  stopReport?: string;
  /** The unit worktree's branch (`generator.unitWorktree.branch`). */
  branch?: string;
  /** The unit worktree's name (`generator.unitWorktree.name`). */
  worktree?: string;
  /** Set when the unit threw (scheduler `{ id, error }`). */
  error?: string;
  /** The unit's validated dependency ids (`[]` = independent). Absent on pre-dependency runs, which
   *  load as independent. */
  dependsOn?: string[];
  /** Set only on a `blocked` unit: the direct dependency/dependencies that stopped it. */
  blockedBy?: string[];
  /** Set only on a `blocked` unit whose block was not a plain non-accepted dependency — e.g.
   *  `merge conflict stacking <dep> onto <dep1>`. */
  blockedReason?: string;
  /** Every judgment-point decision surfaced for this unit (park/timeout/auto), in order. */
  decisions?: DecisionRecord[];
  /** Each graded round's runner-persisted redacted verdict FILE path (never contents), in round
   *  order. Threaded forward as repeatable `--prior-blocking` on a later round's evaluator (a normal
   *  multi-round re-grade AND a resumed re-grade) so settled blocking ground is verified, not
   *  re-litigated. Holdout-safe: the verdict file the runner writes is already holdout-redacted. */
  verdictPaths?: string[];
  /** Opt-in `--commit`: the `sparra/<name>` branch tip (40-hex) after the unit's WIP was committed.
   *  ALSO set (without `--commit`) when an accepted unit had a dependent to stack onto it — the one
   *  implicit commit, onto the unit's OWN branch only (see `src/conduct/stack.ts`). Absent when no
   *  flag/dependent asked for a commit, or the unit produced no committable WIP. */
  committedSha?: string;
  /** Opt-in `--merge`: the target branch this accepted unit was merged into (`sparra/<runId>` or the
   *  current non-default branch). Absent when only `--commit`, or the merge parked/failed. */
  mergedInto?: string;
}

/** Overall run status. `running` and `pending` are NON-final; the rest are terminal. */
export type ConductOverallStatus = "pending" | "running" | "completed" | "dry-run" | "error";

/** The full `run.json` document. */
export interface ConductRunState {
  runId: string;
  prompt: string;
  status: ConductOverallStatus;
  createdAt: string;
  updatedAt: string;
  /** One ISO timestamp per `conduct --resume` of this run, in resume order. Absent until first
   *  resumed. Lets an inspector see the run was continued in place rather than re-created. */
  resumedAt?: string[];
  /** Effective (post-clamp) knobs, echoed for inspectability. */
  maxUnits: number;
  concurrency: number;
  dryRun: boolean;
  /** The conductor brain mode for this run (`hybrid`), or absent for the plain deterministic path
   *  (no brain). A run.json written before 2026-11-27 may carry the removed `"llm"`; resume treats
   *  it as `hybrid`. */
  brain?: "hybrid";
  /** How decisions surfaced for this run (`park`/`park-timeout`/`auto`). */
  decisionSurface?: "park" | "park-timeout" | "auto";
  units: UnitStateEntry[];
  /** Opt-in `--land` (implies `--merge`; requires `conduct.landToDefault: true`): once the run's
   *  accepted units all landed cleanly on the run branch, the DEFAULT branch was fast-forwarded to it —
   *  `"<defaultBranch>@<sha>"` (the branch name + the landed commit). Absent when `--land` was off,
   *  the run started off the default branch, the run wasn't fully clean, or the land parked/failed
   *  (see `landDecisions`). Never set except on a genuine fast-forward of the default branch. */
  landedInto?: string;
  /** Run-scoped (not per-unit) `land-blocked` decisions surfaced by the opt-in `--land` step — a
   *  non-fast-forward default branch, or a failure of the landing write itself. Mirrors each unit's
   *  `decisions` array but lives at the run level since `--land` targets the whole run, not one unit. */
  landDecisions?: DecisionRecord[];
  /** Opt-in `--push` (implies `--land`; requires `conduct.push: true`): the DURABLE outcome of the
   *  push step attempted immediately after `--land` resolves (success, failure, or park) this run —
   *  recorded for EVERY requested-push path, never left transient-log-only. `ok: true` on a successful
   *  push (`branch` names what was pushed); `ok: false` on a non-fatal push failure (offline, a
   *  divergent/non-ff remote, no upstream) OR when no land happened this run — `note` always carries
   *  the concrete reason. Absent when `--push` was off, or `--push`/`conduct.push` were not BOTH set.
   *  Never mutated by anything other than the push step itself; never affects `landedInto`. */
  pushed?: { ok: boolean; branch?: string; note: string };
}
