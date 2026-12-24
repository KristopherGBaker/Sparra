import { readJson, writeJson, exists } from "./util/io.ts";
import type { Paths } from "./paths.ts";
import type { AssertionId } from "./build/types.ts";
import type { WorkspaceRestore } from "./build/attemptLedger.ts";

export type Mode = "greenfield" | "existing";

/** The phases of the Sparra state machine. Transitions are command-driven; the only
 *  edge that advances toward building is the human-run `freeze`. */
export type Phase =
  | "init" // detected, scaffolded, not yet oriented/planned
  | "orient" // mapping an existing codebase (Phase 0)
  | "plan" // collaborative planning (Phase A)
  | "prototype" // last action was a prototype (Phase B); still pre-freeze
  | "frozen" // freeze gate passed; build input captured
  | "build" // autonomous build in progress (Phase C)
  | "done";

export interface ItemState {
  /** `blocked` = not attempted because a dependency ended non-passed (see `build/depGraph.ts`);
   *  re-checked on every build run, so a dependency that passes later unblocks it. */
  status: "pending" | "contracting" | "building" | "passed" | "failed" | "abandoned" | "budget_exceeded" | "blocked";
  /** The direct dependencies that blocked this item (set only while `status` is `blocked`). */
  blockedBy?: string[];
  round: number;
  pivots: number;
  /** Consecutive rounds each rubric criterion stayed below the pivot threshold. */
  criterionFailStreak: Record<string, number>;
  /** Consecutive rounds each ASSERTION (keyed by id) has FAILED — the finer-grained companion to
   *  `criterionFailStreak`. Drives the escalation register: once an id reaches
   *  `ASSERTION_ESCALATE_AFTER` (src/build/pivot.ts), the patch feedback uncaps its evidence + demands a root-cause
   *  diagnosis. Advanced only on evaluated, non-blocked, non-all-un-run rounds (un-run ids excluded);
   *  reset to `{}` on a GAN pivot alongside `criterionFailStreak`. */
  assertionFailStreak?: Record<string, number>;
  lastScore?: number;
  /** Best weighted score across ALL evaluated rounds (not just the terminal round), and the round it
   *  was achieved in — surfaced verbatim in the stop report so a late-round regression doesn't hide a
   *  better earlier attempt. Additive; absent on older/pre-feature runs. */
  bestScore?: number;
  bestRound?: number;
  /** The MOST RECENT evaluated round's holdout-redacted verdict facts, kept durable so a terminal
   *  non-pass path (budget/rounds-exhausted/abandon) can render the unresolved items into the stop
   *  report without re-reading the verdict file. Content is Verdict-derived + already redacted
   *  (blocking/evidence), UN-RUN assertion ids excluded — never raw evaluator output or holdout. */
  lastVerdict?: {
    round: number;
    /** Absent when that round's verdict file could not be written (`EvalOutput.verdictWriteError`). */
    verdictPath?: string;
    blocking: string[];
    failedAssertions: { id: AssertionId; evidence: string }[];
  };
  /** Cumulative USD spent on this item across all rounds (feeds the budget guard). */
  costUsd?: number;
  /** Cumulative tokens spent on this item across all rounds (feeds the token budget guard). */
  tokensUsed?: number;
  /** ACTIVE wall-clock ms spent on this item (contract, rounds, provider-limit waits, post-accept
   *  work), cumulative across resumes — feeds `build.maxWallClockMinutesPerItem`. Additive. */
  elapsedMs?: number;
  generatorSessionId?: string;
  /** Backend the stored generatorSessionId belongs to — a session id isn't portable across
   *  providers, so on a fallback to another backend we must start fresh, not resume. */
  generatorBackend?: string;
  /** FAILED rounds accumulated toward quality escalation (`build.escalateAfterRounds`).
   *  Blocked (inconclusive) rounds and limit-fallback rounds don't count. */
  failedRounds?: number;
  /** This item's generator switched to its `escalation` role (per-item, one-way). */
  escalated?: boolean;
  /** Attempt ledger: one entry per GAN pivot ({round, approach, failure}, capped — see
   *  build/attempts.ts). Rendered into the FRESH restart's prompt as "PRIOR ATTEMPTS" so a
   *  pivot can't silently repeat a failed approach. Built ONLY from the generator's own report
   *  + already-redacted Verdict fields (the feedback.ts redaction wall). */
  attempts?: { round: number; approach: string; failure: string }[];
  /** The most recent generator report (capped) — durable so a HUMAN pivot decided on resume
   *  (a later process, where the round's GenerateOutput is out of scope) can still record what
   *  the discarded attempt tried. */
  lastReport?: string;

  // ── Interactive (`sparra build --step`) — unused in autonomous builds ──
  /** Round whose verdict a `--step=round` pause is waiting on (so resume applies the
   *  human's decision instead of re-evaluating). */
  lastEvaluatedRound?: number;
  /** Deviations from the paused round's generation, so a resumed human "accept" can
   *  still reconcile the plan + build the commit message. */
  lastDeviations?: { summary: string; rationale: string; scope: "in-scope" | "out-of-scope" }[];
  /** The contract checkpoint has been acknowledged for this item (don't re-pause). */
  contractAcked?: boolean;
  /** Reason recorded when a human ACCEPTED a round the evaluator failed (audit trail). */
  overrideReason?: string;

  /** Durability bookkeeping for acceptance — each side effect runs exactly once across a
   *  crash/resume. Once `status` is "passed" this ledger drives `finishAcceptance`: a missing
   *  flag means that side effect still has to run; a kill between any two effects resumes
   *  mid-finish and re-drives only the unfinished ones. `committed` marks the commit STEP
   *  *resolved* — actually committed, human-skipped (commit gate), or N/A (autoCommit off / no
   *  branch) — so it never repeats and is never silently dropped. (A legacy passed item from
   *  before this field existed has no `acceptance` and is treated as already-finished.)
   *  `measured` gates the OPTIONAL, config-gated post-accept measure step (see phases/build.ts);
   *  it is deliberately NOT part of `acceptanceComplete`, so a measure-disabled project still
   *  completes acceptance and resumes correctly. */
  acceptance?: { reconciled?: boolean; committed?: boolean; memoryAppended?: boolean; measured?: boolean };

  /** Best-round ratchet (`build.roundSnapshots`, see build/snapshot.ts + build/bestRound.ts). Durable
   *  so a resumed item still restores its best round. Additive; absent when the knob is off / on
   *  older runs. */
  ratchet?: {
    /** One entry per EVALUATED round: its rankable facts + the snapshot ref (null = snapshot failed). */
    rounds: { round: number; ref: string | null; verdict: "pass" | "fail"; failedAssertions: number; blockingCount: number; weightedTotal: number }[];
    /** The evaluated round whose output the workspace holds right now; null once a later generation
     *  (or a pivot reset) replaced it with not-yet-evaluated output. */
    treeRound: number | null;
    /** The terminal restore outcome (set on a terminal non-pass). */
    restore?: WorkspaceRestore;
  };
}

/** The run-level cap knobs (`build.*`) that can stop a whole `sparra build` run. */
export type RunCapKnob = "build.maxBudgetUsdPerRun" | "build.maxWallClockMinutesPerRun";

/** Why and where a run cap stopped the build — persisted for `sparra status` + the run stop report. */
export interface RunStop {
  cap: RunCapKnob;
  /** The configured cap value (USD or minutes). */
  capValue: number;
  /** The item in flight when the cap tripped. */
  haltedItem: string;
  /** `budget_exceeded` = halted before acceptance; `passed` = it tripped during post-accept work. */
  haltedItemStatus: "budget_exceeded" | "passed";
  /** The checkpoint phase it tripped at, e.g. `contract` | `generate` | `evaluate` | `review` |
   *  `post-accept:reconcile` | `post-accept:measure` | `post-accept:commit`. */
  haltedAt: string;
  /** Run spend (USD) and active wall-clock (ms) when the run stopped. */
  spentUsd: number;
  elapsedMs: number;
  /** ISO timestamp of the stop. */
  at: string;
}

export interface SparraState {
  version: 1;
  mode: Mode;
  phase: Phase;
  createdAt: string;
  updatedAt: string;
  planning: { sessionId?: string; turns: number };
  freeze: { frozenAt?: string; snapshot?: string };
  /** Cached result of probing whether SDK 'auto' permission mode works on this plan. */
  autoSupported?: boolean;
  build: {
    runId?: string;
    currentItem?: string;
    /** Where the build runs (root, or an isolated worktree). Persisted for resume. */
    workspaceDir?: string;
    branch?: string;
    workspaceNote?: string;
    /** Monotonic trace-file sequence within the run. */
    traceSeq?: number;
    /** Total auto-restart wait cycles spent this run (bounded by AUTO_RESTART_MAX_RESTARTS). */
    restarts?: number;
    /** Epoch-ms the current limit window reopens, while the loop is sleeping on it (else unset).
     *  Surfaced by `status` so a paused build reads as "waiting until …", not hung. */
    waitingUntil?: number;
    /** Backends currently in a limit window → epoch-ms they reopen. Drives fallback-model
     *  selection (skip a limited backend) and resumes correctly across a process restart. */
    limitedRoles?: Record<string, number>;
    items: Record<string, ItemState>;
    /** PERSISTENT per-unit writer worktrees (U-W), keyed by the caller-chosen `unitWorktree` name:
     *  each is created on first use on a `sparra/`-prefixed branch, reused across that unit's rounds
     *  (the generator's WIP survives round N → N+1), and torn down explicitly on accept/abandon.
     *  DISTINCT from the judges' throwaway `useWorktree` snapshots (which register nothing). `src` is
     *  the source checkout the worktree was cut from, so teardown removes it from the right repo. */
    unitWorktrees?: Record<string, { dir: string; branch: string; src: string }>;
    /** Hash of the frozen plan the current items were decomposed from — lets `build`
     *  warn when the plan changed but the run wasn't re-decomposed (`--fresh` / `new`). */
    lastBuiltPlanHash?: string;
    /** Interactive checkpoints enabled this run (`sparra build --step=contract,round,commit,item`).
     *  Persisted so a resume (`sparra build`) keeps the same human-in-the-loop mode. */
    step?: ("contract" | "round" | "commit" | "item")[];
    /** An active checkpoint the build is paused at, awaiting the human (then resume). */
    paused?: { kind: "contract" | "round" | "commit" | "item"; itemId: string; round: number };
    /** ACTIVE wall-clock ms spent on this runId (provider-limit waits included), cumulative across
     *  resumes — the idle gap between processes is NOT counted. Reset to 0 whenever a new runId is
     *  minted. Feeds `build.maxWallClockMinutesPerRun` and the build summary. */
    runElapsedMs?: number;
    /** Set when a RUN cap stopped the build (see phases/build.ts); cleared when `sparra build` next
     *  starts. Drives the "stopped by run cap" line in `sparra status`. */
    runStop?: RunStop;
    /** Set (and saved) by `cmdBuild` at entry and cleared on every exit, so a reader can tell a
     *  build that is RUNNING from a state.json a role run / plan / freeze merely rewrote (the
     *  `sparra-loop-discipline` git guard counts a build as live only with this AND a fresh mtime).
     *  Only `sparra build` sets it; a build killed by a signal leaves it until the next build. */
    activeBuild?: { pid: number; startedAt: string };
  };
  /** Last SDK session id per role, for resume/fork. */
  sessions: Record<string, string>;
}

export function newState(mode: Mode): SparraState {
  const now = new Date().toISOString();
  return {
    version: 1,
    mode,
    phase: "init",
    createdAt: now,
    updatedAt: now,
    planning: { turns: 0 },
    freeze: {},
    build: { items: {} },
    sessions: {},
  };
}

const VALID: Record<Phase, Phase[]> = {
  init: ["orient", "plan"],
  orient: ["plan"],
  plan: ["prototype", "plan", "frozen"],
  prototype: ["plan", "prototype", "frozen"],
  frozen: ["build", "plan"], // can thaw back to plan if needed
  build: ["build", "done", "plan"],
  done: ["build", "plan"],
};

export class StateStore {
  private constructor(public readonly paths: Paths, public data: SparraState) {}

  static async load(paths: Paths): Promise<StateStore | null> {
    if (!exists(paths.state)) return null;
    const data = await readJson<SparraState>(paths.state);
    if (!data) return null;
    return new StateStore(paths, data);
  }

  static create(paths: Paths, mode: Mode): StateStore {
    return new StateStore(paths, newState(mode));
  }

  async save(): Promise<void> {
    this.data.updatedAt = new Date().toISOString();
    await writeJson(this.paths.state, this.data);
  }

  canTransition(to: Phase): boolean {
    return VALID[this.data.phase]?.includes(to) ?? false;
  }

  async transition(to: Phase, force = false): Promise<void> {
    if (!force && !this.canTransition(to)) {
      throw new Error(`Illegal phase transition: ${this.data.phase} → ${to}`);
    }
    this.data.phase = to;
    await this.save();
  }

  async recordSession(role: string, sessionId: string): Promise<void> {
    this.data.sessions[role] = sessionId;
    await this.save();
  }
}
