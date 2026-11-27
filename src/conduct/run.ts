import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  runUnit,
  type ParentSummary,
  type RoleRunner,
  type RunRoleSpec,
  type RunUnitConfig,
  type RunUnitResult,
  type UnitJobResult,
} from "../../conductors/core/index.ts";
import { runRole as coreRunRole } from "../../conductors/core/index.ts";
import { newRunId, type Ctx } from "../context.ts";
import type { AssertionId } from "../build/types.ts";
import { formatRunStartAnnouncement } from "./announce.ts";
import { makeOnRequestWritten } from "./decisionParked.ts";
import { loadForbidRolePrompt } from "../build/holdout.ts";
import { mergedBuildEnv } from "../build/env.ts";
import { runSession, type RunResult, type RunSessionParams } from "../sdk/session.ts";
import { pullUpstream } from "../util/git.ts";
import { exists, writeText } from "../util/io.ts";
import { detail, info, ok, warn } from "../util/log.ts";
import { makeBrain, type Brain } from "./brain.ts";
import { decomposeConduct } from "./decompose.ts";
import {
  buildDecisionRequest,
  type DecisionRecord,
  type DecisionSource,
  type DecisionVia,
  type JudgmentKind,
} from "./decision.ts";
import {
  makeReadlineTty,
  resolveDecision,
  type DecisionEngineDeps,
  type TtySeam,
} from "./decisionEngine.ts";
import { buildUnitRoleSpecs, resolveSparraBin, type UnitRoleSpecs } from "./roleSpecs.ts";
import { landAcceptedUnits, type LandingDeps, type LandingGit } from "./merge.ts";
import { createShadowJudge, shadowEngineDeps, type ShadowClientFactory, type ShadowJudge } from "./shadowJudge.ts";
import type { ConductCommitGit } from "./commit.ts";
import { ensureUnitWorktree, type EnsureUnitWorktreeResult } from "../build/unitWorktree.ts";
import { conductAttemptLedgerPath, recordAttemptLedger } from "../build/attemptLedger.ts";
import type { removeUnitWorktree } from "../build/unitWorktree.ts";
import { conductRunDir, isSafeRunId, runStatePath, RunStateWriter } from "./runState.ts";
import { deterministicStrategy, type JudgmentStrategy } from "./strategy.ts";
import type { RecoveryCaps } from "./recovery.ts";
import { runUnitHybrid, runUnitLlm, strikeContractAssertion, type ConductRoundRecord, type ConductUnitDeps, type ConductUnitResult } from "./unitRunner.ts";
import type { ConductRunState, ConductUnit, UnitOutcome, UnitStateEntry } from "./types.ts";
import { runScriptHooks } from "../scriptHooks.ts";
import { runScheduled } from "./schedule.ts";
import { stackDependencies, type StackGit } from "./stack.ts";
import { writeStopReport, type StopReportInput } from "../stopReport.ts";
import {
  ConductLearningWriter,
  composeDecisionLearning,
  composeUnitLearning,
  decisionLearningDedup,
  unitLearningDedup,
} from "./learnings.ts";
import type { appendLearning } from "../memory.ts";

/**
 * `src/conduct/run.ts` — the conductor core: decompose a prompt into units, then per
 * unit negotiate → generate → cross-model evaluate → decide, all through `conductors/core`
 * (`runUnit` over an injected `RoleRunner`), units started by the dependency-aware ready-set
 * scheduler (`./schedule.ts`; a dependent runs only after its dependencies are accepted, stacked on
 * their work by `./stack.ts`, else it is `blocked`). Filesystem is the source
 * of truth: `.sparra/conduct/<runId>/run.json` + per-unit briefs/contracts are written incrementally
 * and atomically, so a crashed run is both inspectable AND resumable in place (`resumeConduct` /
 * `sparra conduct --resume <runId>`). By default nothing lands anywhere — every unit generates on its
 * own persistent `sparra/<name>` unit worktree, and even the opt-in `--commit`/`--merge` landing flags
 * (`src/conduct/merge.ts`) stop at a run/feature branch, never the repo's default branch, UNLESS the
 * further opt-in `--land` (plus `conduct.landToDefault: true`) fast-forwards it there — and even THEN
 * conduct never touches the remote unless the further opt-in `--push` (plus `conduct.push: true`)
 * pushes the landed default branch to its configured upstream.
 */

export interface ConductOptions {
  prompt: string;
  /** Max units after decompose clamp (default 4, set by the CLI). */
  maxUnits: number;
  /** Bounded concurrency across units (default 2). */
  concurrency: number;
  /** Per-role-run USD cap; `0` = unlimited. */
  budget?: number;
  /** Per-role-run turn cap. */
  maxTurns?: number;
  /** Decompose + write briefs only — no role spend beyond the decomposer. */
  dryRun: boolean;
  /** Conductor brain mode. Absent → the plain deterministic path (U1, unchanged). `hybrid` consults
   *  the brain/decision engine at the five judgment points; `llm` drives turn-by-turn. */
  brain?: "hybrid" | "llm";
  /** How judgment-point decisions surface (default from config, `park-timeout`). */
  surface?: "park" | "park-timeout" | "auto";
  /** Seconds a parked decision waits before auto-resolving under `park-timeout`. */
  timeoutSec?: number;
  /** Opt-in: after a unit is ACCEPTED, commit its worktree WIP onto its `sparra/<name>` branch. */
  commit?: boolean;
  /** Opt-in (implies `commit`): integrate accepted branches into a safe target (never the default
   *  branch, UNLESS `land` below is also set). Rebase+ff preferred, merge-commit fallback,
   *  conflicts/dirty target parked. */
  merge?: boolean;
  /** Opt-in (implies `merge`, which implies `commit`; ALSO requires `conduct.landToDefault: true` in
   *  config — a double gate enforced by the CLI before this reaches here): once the run's accepted
   *  units all landed cleanly on the run branch, fast-forward the DEFAULT branch to it. Only on a
   *  default-branch-started, fully-clean, true fast-forward run; a non-ff or unclean run PARKS a
   *  `land-blocked` decision instead. Never a merge commit, never `--force`. `--land` itself never
   *  pushes anywhere — see `push` below for the separate opt-in that does. See `src/conduct/merge.ts`. */
  land?: boolean;
  /** Opt-in (implies `land`, which implies `merge`/`commit`; ALSO requires `conduct.push: true` in
   *  config — a SECOND double gate, enforced by the CLI before this reaches here, distinct from
   *  `land`'s own): immediately after a SUCCESSFUL `land`, push the just-landed default branch to its
   *  configured upstream — a plain, non-force `git push` (never `--force`, no `--ff-only`, which isn't
   *  a valid `git push` flag; a non-force push is inherently fast-forward-only, since git rejects a
   *  non-fast-forward remote update by default). A push failure (offline, a divergent/non-ff remote, no
   *  upstream configured) is ALWAYS non-fatal — the completed land is never rolled back — and the
   *  outcome is recorded durably in `run.json` (`pushed`) either way. See `src/conduct/merge.ts`. */
  push?: boolean;
}

export interface ConductDeps {
  /** Isolated role runner (default: core `runRole` spawning `sparra role run … --json`). */
  runRole?: RoleRunner;
  /** Decomposer session runner (default: real `runSession`). */
  runSessionFn?: (p: RunSessionParams) => Promise<RunResult>;
  /** Judgment strategy consulted at each build-cycle decision (default: deterministic). */
  strategy?: JudgmentStrategy;
  /** Override the spawned sparra bin (default: `resolveSparraBin()`). */
  sparraBin?: string;
  /** Opt-in (`git.pullBeforeWork`) ff-only upstream sync, run ONCE on `ctx.root` at the start of a
   *  FRESH `runConduct` — before decomposition and before any unit worktree can be created.
   *  `resumeConduct` never calls this (units already exist on disk). Real fn by default. */
  pullUpstream?: typeof pullUpstream;

  // ── U2 conductor-brain + decision-engine seams (all injectable so tests run with no live calls) ──
  /** The conductor brain. A `Brain` object uses it directly; `null` forces NO brain (deterministic
   *  policy at judgment points); `undefined` builds one from `brainSessionFn` when `opts.brain` set. */
  brain?: Brain | null;
  /** Session runner the brain is built over (default: real `runSession`). Distinct from the
   *  decomposer's `runSessionFn` so a test fakes them independently. */
  brainSessionFn?: (p: RunSessionParams) => Promise<RunResult>;
  /** Clock (ms) for decision expiry — injectable for deterministic timeout tests. */
  now?: () => number;
  /** Poll delay (default a real timer). Tests inject an immediate/clock-advancing sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** Poll cadence in ms (default 500). */
  pollMs?: number;
  /** Terminal answer channel (production: readline when stdin is a TTY). */
  tty?: TtySeam;
  /** Test seam: every written `*.request.json` path. */
  onDecisionRequest?: (requestPath: string) => void;
  /** Test seam: every brain prompt (holdout-safety assertions). */
  onBrainPrompt?: (prompt: string) => void;
  /** Shadow-mode Jev judge. A `ShadowJudge` is used as-is (tests); `null` forces none; `undefined`
   *  builds one from `conduct.shadowJudge` config when enabled and the key env var is set. */
  shadowJudge?: ShadowJudge | null;
  /** Client factory for the config-built shadow judge (default: the real TypeSafe client). */
  shadowClientFactory?: ShadowClientFactory;

  // ── commit/merge landing seams (all injectable so tests run with real-git fakes, no model calls) ──
  /** Injectable git seam for the merge path (rebase/ff/merge/abort/target selection). */
  landingGit?: Partial<LandingGit>;
  /** Injectable git seam for the commit path (changedFiles/diff/commit/rev-parse). */
  commitGit?: Partial<ConductCommitGit>;
  /** Committer session runner (agent-commit mode). Distinct from the decomposer's `runSessionFn`. */
  committerSessionFn?: (p: RunSessionParams) => Promise<RunResult>;
  /** Unit-worktree teardown seam (default real `removeUnitWorktree`). */
  removeUnitWorktreeFn?: typeof removeUnitWorktree;
  /** Worktree reuse/recreate seam (default real `ensureUnitWorktree`). Used by `resumeConduct` to
   *  reuse-or-recreate each unit's stable-named worktree before re-entry, and by dependency stacking
   *  to cut a dependent's worktree from its dependency's branch. */
  ensureUnitWorktreeFn?: typeof ensureUnitWorktree;
  /** Injectable git seam for dependency stacking (branch probe / merge / abort). */
  stackGit?: Partial<StackGit>;

  // ── U3 cross-unit learning seam ──
  /** The `appendLearning` used by the coordinator's ONE serialized learning writer at every unit
   *  terminal + pivot/generalize-spec decision. Default: the real `src/memory.ts` append (best-effort,
   *  capped). Injected in tests so a rejection / capture can be asserted without touching real memory. */
  appendLearningFn?: typeof appendLearning;

  // ── U2 script-hook fire-point seam ──
  /** The `runScriptHooks` (U1) invocation used at every conduct fire point (onRunStart/onRunComplete/
   *  onUnitStart/onUnitComplete, and — via `handleDecisionParked` — `onDecisionParked` on every parked
   *  decision). Default: the real runner. Injected in tests so the wiring is asserted without a real
   *  spawn. */
  runScriptHooksFn?: typeof runScriptHooks;
  /** Best-effort stop-report writer used at the shared unit-finalization choke point for terminal
   *  non-pass units. Injectable so a test can force a write failure and assert the outcome is
   *  unchanged and `stopReport` is NOT set (never falsely claims the artifact exists). */
  writeStopReportFn?: typeof writeStopReport;
}

/** The result of a conduct run: the final run state + where it lives. */
export interface ConductResult {
  runId: string;
  runDir: string;
  state: ConductRunState;
}

/**
 * Wrap a base {@link RoleRunner} so that after EACH role-run its `ParentSummary` is attributed to the
 * owning unit (via the `SPARRA_CONDUCT_UNIT` env tag) and an incremental run.json snapshot lands.
 * Shared by the fresh run and the resume path. Holdout-safe: only allowlisted control fields are read.
 */
function makeTrackedRunRole(
  base: RoleRunner,
  entryByUnit: Map<string, UnitStateEntry>,
  state: ConductRunState,
  writer: RunStateWriter,
): RoleRunner {
  return async (spec: RunRoleSpec) => {
    const summary = await base(spec);
    const unitId = spec.env?.SPARRA_CONDUCT_UNIT as string | undefined;
    const entry = unitId ? entryByUnit.get(unitId) : undefined;
    if (entry) {
      if (entry.outcome === "pending") entry.outcome = "running";
      entry.cost = (entry.cost ?? 0) + (summary.costUsd ?? 0);
      entry.tokens = (entry.tokens ?? 0) + (summary.tokens ?? 0);
      if (summary.weightedTotal !== undefined) entry.score = summary.weightedTotal;
      if (summary.unitWorktree) {
        entry.worktree = summary.unitWorktree.name;
        entry.branch = summary.unitWorktree.branch;
      }
      // Persist each graded round's runner-persisted redacted verdict path (paths only), in round
      // order, so a later re-grade (normal OR resumed) can thread it forward as `--prior-blocking`.
      if (summary.roleKind === "evaluator" && summary.verdictPath) {
        (entry.verdictPaths ??= []).push(summary.verdictPath);
      }
      await writer.write(state);
    }
    return summary;
  };
}

/** Sum `costUsd` over a list of summaries. */
function sumCost(summaries: ParentSummary[]): number {
  return summaries.reduce((acc, s) => acc + (s.costUsd ?? 0), 0);
}

/** Sum `tokens` over a list of summaries (tokens is a required `ParentSummary` field). */
function sumTokens(summaries: ParentSummary[]): number {
  return summaries.reduce((acc, s) => acc + (s.tokens ?? 0), 0);
}

/** Every role summary a unit produced (contract + build cycle), for cost/score/worktree derivation. */
function unitSummaries(r: RunUnitResult): ParentSummary[] {
  const out: ParentSummary[] = [];
  for (const round of r.contract.rounds) {
    if (round.generator) out.push(round.generator);
    out.push(round.evaluator);
  }
  for (const round of r.cycle?.rounds ?? []) {
    out.push(round.generator, round.evaluator);
  }
  return out;
}

/**
 * A brain-and-deterministic-path-agnostic normalization of a finished unit — the SINGLE shape the
 * shared finalization choke point ({@link finalizeUnit}) consumes, so BOTH the deterministic
 * scheduled-`runUnit` branch and the brain (`runUnitHybrid`/`runUnitLlm`) branch route unit
 * finalization + stop-report writing through ONE function (no path can bypass reporting).
 */
interface UnitFinalization {
  outcome: UnitOutcome;
  contractAgreed?: boolean;
  contractForced?: boolean;
  /** Authoritative summed cost/tokens (deterministic recompute). Undefined on the brain/error paths →
   *  keep the incrementally-tracked `entry.cost`/`entry.tokens`. */
  cost?: number;
  tokens?: number;
  worktree?: string;
  branch?: string;
  error?: string;
  /** Entry score (final verdict / last evaluator), preserving each path's existing derivation. */
  finalScore?: number;
  /** Every evaluated build round (round + evaluator summary + pivot flag), in order. */
  rounds: ConductRoundRecord[];
}

/** Deterministic path: normalize a core `RunUnitResult`. */
function finalizationFromRunUnitResult(r: RunUnitResult): UnitFinalization {
  const summaries = unitSummaries(r);
  const genWt = r.cycle?.rounds.map((rd) => rd.generator.unitWorktree).find((w) => w);
  const finalVerdict = r.cycle?.finalVerdict;
  const lastEval = r.cycle?.rounds.at(-1)?.evaluator;
  return {
    outcome: r.outcome,
    contractAgreed: r.contract.agreed,
    contractForced: !r.contract.agreed,
    cost: sumCost(summaries),
    tokens: sumTokens(summaries),
    ...(genWt ? { worktree: genWt.name, branch: genWt.branch } : {}),
    ...(finalVerdict?.weightedTotal ?? lastEval?.weightedTotal) !== undefined
      ? { finalScore: finalVerdict?.weightedTotal ?? lastEval?.weightedTotal }
      : {},
    rounds: (r.cycle?.rounds ?? []).map((rd) => ({
      round: rd.round,
      evaluator: rd.evaluator,
      pivoted: rd.decision === "pivot",
    })),
  };
}

/** Brain path: normalize a `ConductUnitResult` (cost/tokens stay on the tracked entry). */
function finalizationFromConductResult(res: ConductUnitResult): UnitFinalization {
  return {
    outcome: res.outcome,
    contractAgreed: res.contractAgreed,
    contractForced: res.contractForced,
    ...(res.finalVerdict?.weightedTotal !== undefined ? { finalScore: res.finalVerdict.weightedTotal } : {}),
    rounds: res.rounds,
  };
}

/** Best score/round, pivot count, and the MOST RECENT round's redacted unresolved items. */
function factsFromConductRounds(rounds: ConductRoundRecord[]): {
  bestScore?: number;
  bestRound?: number;
  pivots: number;
  blocking: string[];
  failedAssertions: { id: AssertionId; evidence: string }[];
  verdictPath?: string;
} {
  let bestScore: number | undefined;
  let bestRound: number | undefined;
  let pivots = 0;
  for (const r of rounds) {
    if (r.pivoted) pivots += 1;
    const s = r.evaluator.weightedTotal;
    if (s !== undefined && (bestScore === undefined || s > bestScore)) {
      bestScore = s;
      bestRound = r.round;
    }
  }
  const latest = rounds.at(-1)?.evaluator;
  return {
    ...(bestScore !== undefined ? { bestScore, bestRound } : {}),
    pivots,
    blocking: latest?.blocking ?? [],
    failedAssertions: (latest?.failedAssertions ?? []).map((a) => ({ id: a.id, evidence: a.evidence })),
    ...(latest?.verdictPath ? { verdictPath: latest.verdictPath } : {}),
  };
}

const CONDUCT_STOP_OUTCOMES: ReadonlySet<UnitOutcome> = new Set(["exhausted", "abandoned", "error"]);

function conductStopReason(f: UnitFinalization, maxRounds: number): string {
  switch (f.outcome) {
    case "exhausted":
      return `rounds exhausted — reached the round cap build.maxRoundsPerItem ${maxRounds} without acceptance`;
    case "abandoned":
      return "the conductor/human abandoned the unit deliberately (no acceptance)";
    case "error":
      return `unit errored: ${f.error ?? "unknown error"}`;
    default:
      return String(f.outcome);
  }
}

function conductNextAction(outcome: UnitOutcome, maxRounds: number): string {
  switch (outcome) {
    case "exhausted":
      return `Raise build.maxRoundsPerItem (currently ${maxRounds}) or split the unit; pivot to a different approach.`;
    case "abandoned":
      return "Re-plan or split the unit before rebuilding; abandonment is a deliberate stop.";
    case "error":
      return "Investigate the error above, fix the environment/config, and re-run the unit.";
    default:
      return "Review the unit's artifacts and decide next steps.";
  }
}

interface UnitFinalizeCtx {
  runDir: string;
  maxRounds: number;
  writeStopReportFn: typeof writeStopReport;
}

/** Name every unit that actually wrote a stop report at run-END, so the diagnostic artifact is
 *  discoverable straight from the completion output (not just per-unit at write time). */
function reportWrittenStopReports(state: ConductRunState): void {
  for (const u of state.units) {
    if (u.stopReport) info(`conduct: ${u.id} (${u.outcome}) stop report: ${u.stopReport}`);
  }
}

/**
 * The SINGLE unit-finalization choke point. Applies the normalized result to the run.json entry, then
 * — on a terminal NON-PASS outcome (`exhausted`/`abandoned`/`error`) — writes a best-effort structured
 * stop report and records its concrete path on `entry.stopReport`. Both the deterministic and brain
 * branches call this, so neither can silently skip reporting. Best-effort: a write failure warns and
 * leaves `stopReport` unset (never falsely claims the artifact).
 */
async function finalizeUnit(entry: UnitStateEntry, f: UnitFinalization, rc: UnitFinalizeCtx): Promise<void> {
  entry.outcome = f.outcome;
  if (f.contractAgreed !== undefined) entry.contractAgreed = f.contractAgreed;
  if (f.contractForced !== undefined) entry.contractForced = f.contractForced;
  if (f.error !== undefined) entry.error = f.error;
  if (f.cost !== undefined) entry.cost = f.cost;
  if (f.tokens !== undefined) entry.tokens = f.tokens;
  if (f.worktree) {
    entry.worktree = f.worktree;
    if (f.branch) entry.branch = f.branch;
  }
  if (f.finalScore !== undefined) entry.score = f.finalScore;

  if (!CONDUCT_STOP_OUTCOMES.has(f.outcome)) return;

  const facts = factsFromConductRounds(f.rounds);
  const input: StopReportInput = {
    scope: "conduct",
    id: entry.id,
    outcome: f.outcome,
    reason: conductStopReason(f, rc.maxRounds),
    bestScore: facts.bestScore ?? "unknown",
    bestRound: facts.bestRound ?? "unknown",
    // The best-round ratchet is build-loop only (conduct follow-up) — conduct doesn't track it.
    workspaceRound: "unknown",
    rounds: f.rounds.length,
    pivots: facts.pivots,
    costUsd: entry.cost ?? "unknown",
    tokensUsed: entry.tokens ?? "unknown",
    artifact: {
      ...(entry.worktree ? { worktree: entry.worktree } : {}),
      ...(entry.branch ? { branch: entry.branch } : {}),
      // `committed` is known from run.json (`committedSha` set only by opt-in --commit); whether the
      // worktree still holds uncommitted WIP is `unknown` — finalization does not run `git status`, so
      // we never claim a cleanliness we didn't verify (explicit unknown over a guess).
      committed: !!entry.committedSha,
      uncommitted: "unknown",
    },
    blocking: facts.blocking,
    failedAssertions: facts.failedAssertions,
    verdictPath: facts.verdictPath ?? false,
    nextAction: conductNextAction(f.outcome, rc.maxRounds),
  };
  const res = await rc.writeStopReportFn({
    filePath: path.join(rc.runDir, entry.id, "stop.md"),
    input,
    warn,
  });
  if (res.written && res.path) {
    entry.stopReport = res.path;
    info(`conduct: ${entry.id} ${f.outcome} — stop report → ${res.path}`);
  }
}

/** The unit's final parent-safe verdict summary from a deterministic `RunUnitResult` (final verdict, or
 *  the last round's evaluator) — for composing its terminal memory learning. Never holdout-bearing. */
function finalSummaryOf(r: RunUnitResult): ParentSummary | undefined {
  return r.cycle?.finalVerdict ?? r.cycle?.rounds.at(-1)?.evaluator;
}

/**
 * Emit ONE parent-safe terminal learning for a completed unit, routed through the coordinator's ONE
 * serialized writer with a file-based `runId+unitId+outcome` dedup guard. Best-effort (never rejects).
 * Composed ONLY from the entry's harness scalars + the parent-safe `ParentSummary` — no holdout content.
 */
function emitTerminalLearning(
  writer: ConductLearningWriter,
  runId: string,
  entry: UnitStateEntry,
  info: { rounds: number; summary?: ParentSummary; error?: string },
): Promise<void> {
  const learning = composeUnitLearning({
    runId,
    unitId: entry.id,
    title: entry.title,
    outcome: entry.outcome,
    rounds: info.rounds,
    ...(info.summary ? { summary: info.summary } : {}),
    ...(info.error ? { error: info.error } : {}),
  });
  return writer.write(learning, unitLearningDedup({ runId, unitId: entry.id, outcome: entry.outcome }));
}

/** The per-run context dependency scheduling shares across both paths (blocked finalization +
 *  stacking). */
interface DepRunCtx {
  ctx: Ctx;
  deps: ConductDeps;
  runId: string;
  runDir: string;
  state: ConductRunState;
  writer: RunStateWriter;
  entryByUnit: Map<string, UnitStateEntry>;
  learningWriter: ConductLearningWriter;
  finalizeCtx: UnitFinalizeCtx;
  /** Serializes stacking (dependency commits + worktree adds) across concurrently-starting units. */
  stackChain: { tail: Promise<unknown> };
}

function makeDepRunCtx(
  ctx: Ctx,
  deps: ConductDeps,
  p: Pick<DepRunCtx, "runId" | "runDir" | "state" | "writer" | "entryByUnit" | "learningWriter">,
): DepRunCtx {
  return {
    ctx,
    deps,
    ...p,
    finalizeCtx: {
      runDir: p.runDir,
      maxRounds: ctx.config.build.maxRoundsPerItem,
      writeStopReportFn: deps.writeStopReportFn ?? writeStopReport,
    },
    stackChain: { tail: Promise.resolve() },
  };
}

/**
 * Finalize a unit as `blocked` (never run): through the shared {@link finalizeUnit} choke point (no
 * stop report — `blocked` is not a stop outcome, mirroring build), `blockedBy` naming the blocker(s),
 * a terminal learning through the ONE writer, and the best-effort `onUnitComplete` hook.
 */
async function blockUnit(dc: DepRunCtx, entry: UnitStateEntry, blockedBy: string[], reason?: string): Promise<void> {
  await finalizeUnit(entry, { outcome: "blocked", rounds: [] }, dc.finalizeCtx);
  delete entry.error;
  entry.blockedBy = blockedBy;
  if (reason) entry.blockedReason = reason;
  else delete entry.blockedReason;
  await dc.writer.write(dc.state);
  const why = reason ?? `blocked by ${blockedBy.join(", ") || "an unresolved dependency"} (dependency not accepted)`;
  warn(`conduct: unit ${entry.id} not run — ${why}.`);
  await emitTerminalLearning(dc.learningWriter, dc.runId, entry, { rounds: 0, error: why });
  const runHooks = dc.deps.runScriptHooksFn ?? runScriptHooks;
  await runHooks("onUnitComplete", { unit: entry.id, runId: dc.runId, runDir: dc.runDir, status: entry.outcome }, dc.ctx.config);
}

/**
 * Before a unit with dependencies starts: stack its worktree on the dependencies' accepted work
 * (`./stack.ts`, serialized across units). Returns `true` to proceed; `false` when the unit was
 * already finalized here — `blocked` on a stacking merge conflict, `error` if stacking threw.
 */
async function prepareUnitStack(dc: DepRunCtx, unit: ConductUnit): Promise<boolean> {
  const entry = dc.entryByUnit.get(unit.id);
  if (!entry || unit.dependsOn.length === 0) return true;
  const depEntries = unit.dependsOn
    .map((id) => dc.entryByUnit.get(id))
    .filter((e): e is UnitStateEntry => !!e && e.outcome === "accepted");
  const run = dc.stackChain.tail.then(() =>
    stackDependencies(
      dc.ctx,
      {
        runId: dc.runId,
        runDir: dc.runDir,
        unitId: unit.id,
        deps: depEntries,
        ...(hasHoldout(dc.ctx) ? { holdoutPaths: [dc.ctx.paths.holdout, dc.ctx.paths.frozenHoldout] } : {}),
      },
      {
        ...(dc.deps.stackGit ? { git: dc.deps.stackGit } : {}),
        ...(dc.deps.commitGit ? { commitGit: dc.deps.commitGit } : {}),
        ...(dc.deps.committerSessionFn ? { committerSessionFn: dc.deps.committerSessionFn } : {}),
        ...(dc.deps.ensureUnitWorktreeFn ? { ensureUnitWorktreeFn: dc.deps.ensureUnitWorktreeFn } : {}),
        ...(dc.deps.removeUnitWorktreeFn ? { removeUnitWorktreeFn: dc.deps.removeUnitWorktreeFn } : {}),
      },
    ),
  );
  dc.stackChain.tail = run.catch(() => {});
  try {
    const res = await run;
    await dc.writer.write(dc.state); // persist any dependency `committedSha` the stacking commit set
    if (res.ok) {
      detail(`conduct: unit ${unit.id} — ${res.note}.`);
      return true;
    }
    await blockUnit(dc, entry, res.blockedBy, res.reason);
    return false;
  } catch (e) {
    const error = `stacking dependencies failed: ${e instanceof Error ? e.message : String(e)}`;
    await finalizeUnit(entry, { outcome: "error", error, rounds: [] }, dc.finalizeCtx);
    await dc.writer.write(dc.state);
    await emitTerminalLearning(dc.learningWriter, dc.runId, entry, { rounds: 0, error });
    const runHooks = dc.deps.runScriptHooksFn ?? runScriptHooks;
    await runHooks("onUnitComplete", { unit: unit.id, runId: dc.runId, runDir: dc.runDir, status: entry.outcome }, dc.ctx.config);
    return false;
  }
}

/** Drive `units` through the ready-set scheduler: `runUnitFn` executes + finalizes one runnable unit;
 *  a unit whose dependency settled non-accepted is finalized `blocked` instead. The graph is the FULL
 *  run (a resume's already-settled units count by their persisted outcome). */
async function scheduleUnits(
  dc: DepRunCtx,
  units: ConductUnit[],
  concurrency: number,
  runUnitFn: (unit: ConductUnit) => Promise<void>,
): Promise<void> {
  const unitById = new Map(units.map((u) => [u.id, u] as const));
  await runScheduled({
    graph: dc.state.units.map((u) => ({ id: u.id, dependsOn: unitById.get(u.id)?.dependsOn ?? u.dependsOn ?? [] })),
    ids: units.map((u) => u.id),
    concurrency,
    outcomeOf: (id) => dc.entryByUnit.get(id)?.outcome,
    run: (id) => runUnitFn(unitById.get(id)!),
    block: async (id, blockedBy) => {
      const entry = dc.entryByUnit.get(id);
      if (entry) await blockUnit(dc, entry, blockedBy);
    },
  });
}

/**
 * Run the full conduct flow. Pure over its injected deps (no live model / spawn / network when a
 * fake `runRole` + `runSessionFn` are supplied). Returns the final state; `run.json` is also
 * persisted incrementally under `.sparra/conduct/<runId>/`.
 */
export async function runConduct(
  ctx: Ctx,
  opts: ConductOptions,
  deps: ConductDeps = {},
): Promise<ConductResult> {
  const runId = newRunId("conduct");
  const runDir = conductRunDir(ctx.paths.dir, runId);
  const writer = new RunStateWriter(runDir);
  const now = () => new Date().toISOString();
  const runHooks = deps.runScriptHooksFn ?? runScriptHooks;

  // Run-START announcement (BEFORE any unit work): a stable, documented `runId → runDir` line the
  // HTTP bridge parses from child stdout to associate a spawned conduct job with its run — the
  // run-END `run: <runId> → <runDir>` summary lands only after every unit has finished.
  info(formatRunStartAnnouncement(runId, runDir));

  const state: ConductRunState = {
    runId,
    prompt: opts.prompt,
    status: "pending",
    createdAt: now(),
    updatedAt: now(),
    maxUnits: opts.maxUnits,
    concurrency: opts.concurrency,
    dryRun: opts.dryRun,
    units: [],
  };

  // onRunStart (gate): fires right after the run-START announcement, before decomposition — the
  // FIRST possible fire point, so a required hook can veto a run before any role spend. A gate
  // failure aborts the run entirely; `onRunComplete` is NOT fired here (the run never truly
  // "started" in the sense the other three terminal returns below represent).
  const runStartOutcome = await runHooks(
    "onRunStart",
    { runId, runDir, ...(ctx.root ? { root: ctx.root } : {}) },
    ctx.config,
  );
  if (!runStartOutcome.ok) {
    state.status = "error";
    await writer.write(state);
    warn(`conduct: onRunStart script hook gate failed${describeGateFailure(runStartOutcome)} — run aborted before decomposition.`);
    return { runId, runDir, state };
  }

  // Best-effort `onRunComplete`, fired on every terminal return of `runConduct` below (no-units
  // error, --dry-run, and the normal completed path) — carries the run's FINAL status. A single
  // helper keeps the three call sites DRY and guarantees the same shape at each.
  const fireRunComplete = async (status: string): Promise<void> => {
    await runHooks("onRunComplete", { runId, runDir, status }, ctx.config);
  };

  // Opt-in (`git.pullBeforeWork`): ff-only sync the current branch with its upstream ONCE at fresh
  // run start — BEFORE decomposition and before any unit worktree can be created, so a stale local
  // clone doesn't silently build on stale code. Non-fatal — a failed pull never blocks the run.
  if (ctx.config.git.pullBeforeWork) {
    const pull = (deps.pullUpstream ?? pullUpstream)(ctx.root);
    detail(`upstream pull: ${pull.note}`);
  }

  // 1. Decompose (the ONE role that always runs, even on --dry-run).
  const units = await decomposeConduct(
    ctx,
    { prompt: opts.prompt, maxUnits: opts.maxUnits, traceDir: runDir },
    deps.runSessionFn,
  );
  if (units.length === 0) {
    state.status = "error";
    await writer.write(state);
    warn("conduct: decomposition produced no units — nothing to run.");
    await fireRunComplete(state.status);
    return { runId, runDir, state };
  }

  // 2. Write each unit's brief + seed its run.json entry.
  const entryByUnit = new Map<string, UnitStateEntry>();
  for (const unit of units) {
    const unitDir = path.join(runDir, unit.id);
    const briefPath = path.join(unitDir, "brief.md");
    await writeText(briefPath, unit.brief);
    const entry: UnitStateEntry = {
      id: unit.id,
      title: unit.title,
      outcome: opts.dryRun ? "dry-run" : "pending",
      briefPath,
      contractPath: path.join(unitDir, "contract.md"),
      dependsOn: [...unit.dependsOn],
    };
    state.units.push(entry);
    entryByUnit.set(unit.id, entry);
  }

  state.status = opts.dryRun ? "dry-run" : "running";
  await writer.write(state);

  if (opts.dryRun) {
    ok(`conduct: dry run — decomposed ${units.length} unit(s), briefs written under ${runDir}.`);
    await fireRunComplete(state.status);
    return { runId, runDir, state };
  }

  // 3. Shared seams: judgment strategy + spawned bin + the incremental role-run persister.
  const strategy = deps.strategy ?? deterministicStrategy;
  const sparraBin = deps.sparraBin ?? resolveSparraBin();

  // Incremental persister: after EACH role, attribute it to its unit (via the env tag) and persist
  // a snapshot, so a crashed run shows completed units' fields + a non-final status.
  const baseRunRole = deps.runRole ?? coreRunRole;
  const trackedRunRole = makeTrackedRunRole(baseRunRole, entryByUnit, state, writer);

  // Run-global decision sequence + the conductor brain, both shared between the per-unit brain path
  // and the post-accept merge-landing decisions (so seq never collides across the two).
  const seqRef = { n: 0 };
  const brain = await buildConductBrain(ctx, opts, deps, runDir);
  const shadow = buildShadowJudge(ctx, deps);

  // The ONE coordinator-owned serialized learning writer for this run: every completion route + every
  // pivot/generalize-spec decision publishes through it, so concurrent completions never interleave a
  // write to `.sparra/memory.md`. Best-effort; holdout-safe by construction (parent-safe fields only).
  const learningWriter = new ConductLearningWriter(
    ctx.paths,
    deps.appendLearningFn ? { appendLearningFn: deps.appendLearningFn } : {},
  );
  const depRun = makeDepRunCtx(ctx, deps, { runId, runDir, state, writer, entryByUnit, learningWriter });

  if (opts.brain) {
    // 3b/4b/5b. Conductor-brain path: hybrid/llm per-unit orchestration + the decision engine.
    // `runBrainUnits` fires `onUnitStart`/`onUnitComplete` itself, per unit, at the top/bottom of
    // each unit's (concurrent) iteration — see its doc comment for the deterministic-path timing
    // contrast. A required `onUnitStart` failure there is reported back as `gateAborted`.
    state.brain = opts.brain;
    state.decisionSurface = opts.surface ?? ctx.config.conduct.decisions.surface;
    await writer.write(state);
    const brainResult = await runBrainUnits(ctx, opts, deps, {
      runId,
      runDir,
      units,
      entryByUnit,
      state,
      writer,
      strategy,
      sparraBin,
      trackedRunRole,
      brain,
      shadow,
      seqRef,
      learningWriter,
      depRun,
    });
    if (brainResult.gateAborted) {
      state.status = "error";
      await writer.write(state);
      warn(`conduct: onUnitStart script hook gate failed for unit ${brainResult.gateAborted.unitId} — run aborted.`);
      await fireRunComplete(state.status);
      return { runId, runDir, state };
    }
  } else {
    // 4. Deterministic path (U1): one core `runUnit` per unit, started by the dependency-aware
    // ready-set scheduler (bounded by --concurrency; a dependent waits for its accepted dependencies).
    //
    // onUnitStart (gate): fired for EVERY unit in a SEQUENTIAL loop up front, BEFORE
    // the scheduler is ever started — unlike the brain path (which fires it per unit at the
    // top of each unit's own concurrent iteration), so a required gate failure on any one unit
    // aborts the WHOLE batch before any unit's actual work begins (no partial concurrent progress
    // to reconcile). A failure marks the offending unit `error`, the run `error`, persists, fires
    // `onRunComplete` exactly once, and returns immediately — the unit batch never runs, `runLanding`
    // never runs, and `state.status` never reaches `"completed"`.
    for (const unit of units) {
      const gateOutcome = await runHooks("onUnitStart", { unit: unit.id, runId, runDir }, ctx.config);
      if (!gateOutcome.ok) {
        const entry = entryByUnit.get(unit.id);
        if (entry) entry.outcome = "error";
        state.status = "error";
        await writer.write(state);
        warn(`conduct: onUnitStart script hook gate failed for unit ${unit.id}${describeGateFailure(gateOutcome)} — run aborted.`);
        await fireRunComplete(state.status);
        return { runId, runDir, state };
      }
    }

    info(`conduct: running ${units.length} unit(s), concurrency ${opts.concurrency}.`);
    await scheduleUnits(depRun, units, opts.concurrency, async (unit) => {
      const entry = entryByUnit.get(unit.id);
      if (!entry) return;
      if (!(await prepareUnitStack(depRun, unit))) return;
      const config = buildUnitConfig(ctx, unit, runId, runDir, opts, sparraBin, strategy);
      let res: UnitJobResult;
      try {
        res = { id: unit.id, result: await runUnit({ runRole: trackedRunRole }, config) };
      } catch (e) {
        res = { id: unit.id, error: e instanceof Error ? e.message : String(e) };
      }
      // Route BOTH the unit-error and the completed result through the shared choke point so a
      // terminal non-pass unit always gets a stop report (no direct deterministic caller can bypass it).
      const finalization: UnitFinalization =
        "error" in res
          ? { outcome: "error", error: res.error, rounds: [] }
          : finalizationFromRunUnitResult(res.result);
      await finalizeUnit(entry, finalization, depRun.finalizeCtx);
      await writer.write(state);
      // Terminal learning routed through the ONE writer like every other terminal (after finalizeUnit
      // so the entry's outcome is settled): a scheduler-level exception carries the error message as
      // the failure reason (no `blocking` available); a completed unit its final summary.
      if ("error" in res) {
        await emitTerminalLearning(learningWriter, runId, entry, { rounds: 0, error: res.error });
      } else {
        const summary = finalSummaryOf(res.result);
        await emitTerminalLearning(learningWriter, runId, entry, {
          rounds: res.result.cycle?.rounds.length ?? 0,
          ...(summary ? { summary } : {}),
        });
      }
      // onUnitComplete (best-effort): fired after each result is finalized/errored.
      await runHooks("onUnitComplete", { unit: res.id, runId, runDir, status: entry.outcome }, ctx.config);
    });
  }

  // Drain the learning queue so every terminal/decision line is durable before the run finalizes.
  await learningWriter.drain();

  // 5. Opt-in commit/merge landing (no flags → this block never runs; behavior is byte-identical to
  // today). `--merge` implies `--commit`. Serialized across accepted units.
  await runLanding(ctx, opts, deps, { runId, runDir, writer, state, brain, shadow, seqRef });

  state.status = "completed";
  await writer.write(state);
  ok(`conduct: run ${runId} complete — ${unitTally(state)}. Artifacts under ${runDir}.`);
  // Name each successfully-written stop report so a terminal non-pass unit's diagnostic artifact is
  // discoverable straight from the run-END output (never left log-only).
  reportWrittenStopReports(state);
  await fireRunComplete(state.status);
  return { runId, runDir, state };
}

/** The run summary's unit tally: `N/M unit(s) accepted`, plus `, K blocked` when any unit was blocked. */
function unitTally(state: ConductRunState): string {
  const accepted = state.units.filter((u) => u.outcome === "accepted").length;
  const blocked = state.units.filter((u) => u.outcome === "blocked").length;
  return `${accepted}/${state.units.length} unit(s) accepted` + (blocked ? `, ${blocked} blocked` : "");
}

/** Format a short, human-readable suffix (`": \`cmd\` exited N"`) from a script-hook gate failure —
 *  or `""` when the outcome carries none (defensive; `ok:false` always carries one in practice). */
function describeGateFailure(outcome: { gateFailure?: { command: string; exitCode?: number | null; timedOut?: boolean } }): string {
  const gf = outcome.gateFailure;
  if (!gf) return "";
  return `: \`${gf.command}\` exited ${gf.exitCode ?? "?"}${gf.timedOut ? " (timed out)" : ""}`;
}

/** The unit outcomes a `--resume` RE-ENTERS (mid-flight, errored, or blocked — a blocked unit runs
 *  once its dependencies are accepted, else it is blocked again). Everything else — `accepted`,
 *  `dry-run`, and the deliberate terminals (`abandoned`/`exhausted`/`inconclusive`/…) — is skipped. */
const RESUMABLE_OUTCOMES: ReadonlySet<UnitOutcome> = new Set(["pending", "running", "error", "blocked"]);

/** Options for `sparra conduct --resume` (a subset of `ConductOptions` — the rest is loaded from the
 *  persisted `run.json`). */
export interface ResumeConductOptions {
  commit?: boolean;
  merge?: boolean;
  /** Opt-in (implies `merge`/`commit`; ALSO requires `conduct.landToDefault: true`). See
   *  {@link ConductOptions.land}. */
  land?: boolean;
  /** Opt-in (implies `land`/`merge`/`commit`; ALSO requires `conduct.push: true`). See
   *  {@link ConductOptions.push}. */
  push?: boolean;
  surface?: "park" | "park-timeout" | "auto";
  timeoutSec?: number;
}

/** The result of a resume attempt: the run was unknown, had nothing to continue, or was resumed. */
export type ResumeConductResult =
  | { status: "unknown-run"; runId: string; runDir: string }
  | { status: "nothing-to-do"; runId: string; runDir: string; state: ConductRunState }
  | { status: "resumed"; runId: string; runDir: string; state: ConductRunState };

/**
 * Resume a persisted conduct run IN PLACE: reload `.sparra/conduct/<runId>/run.json`, skip
 * accepted/dry-run units, re-enter pending/running/error units at the correct stage (an agreed/forced
 * contract file → straight to generate with NO contract role-run; otherwise renegotiate from the
 * persisted brief), reuse-or-recreate each unit worktree by its stable `<runId>-<unitId>` name, and
 * APPEND to the same run.json (monotonic decision seq continuing from the persisted max; a per-resume
 * `resumedAt`). Composes with `--commit`/`--merge` and the decision engine unchanged; prior parked
 * decisions stay answerable and a resume re-parks anything unresolved. No decomposer runs.
 *
 * An unknown runId returns `{ status: "unknown-run" }` with ZERO side effects (no run dir touched).
 * A run with no re-enterable units (e.g. a terminal all-accepted `completed`) is a no-op.
 */
export async function resumeConduct(
  ctx: Ctx,
  runId: string,
  opts: ResumeConductOptions = {},
  deps: ConductDeps = {},
): Promise<ResumeConductResult> {
  const runDir = conductRunDir(ctx.paths.dir, runId);
  const statePath = runStatePath(runDir);
  // Validate the runId as an OPAQUE identifier BEFORE trusting any path built from it: a `../`,
  // separator, or otherwise-unsafe id can never reach `exists()`/a write, so resume cannot escape
  // `.sparra/conduct/` or mutate an unrelated `run.json`. An unsafe (or simply unknown) id is rejected
  // with ZERO side effects — `path.join` above is pure, and `exists()` runs only for a safe id.
  if (!isSafeRunId(runId) || !exists(statePath)) return { status: "unknown-run", runId, runDir };

  const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as ConductRunState;
  // A run.json from before dependencies existed has no `dependsOn`: every unit is independent.
  for (const u of state.units) if (!Array.isArray(u.dependsOn)) u.dependsOn = [];
  const now = () => new Date().toISOString();
  const writer = new RunStateWriter(runDir);

  const reenter = state.units.filter((u) => RESUMABLE_OUTCOMES.has(u.outcome));
  if (reenter.length === 0) {
    ok(
      `conduct --resume ${runId}: nothing to do — no pending/running/error/blocked unit to continue ` +
        `(${state.units.filter((u) => u.outcome === "accepted").length}/${state.units.length} accepted).`,
    );
    return { status: "nothing-to-do", runId, runDir, state };
  }

  // Record THIS resume (append; never overwrite prior resume stamps).
  (state.resumedAt ??= []).push(now());

  const entryByUnit = new Map<string, UnitStateEntry>();
  for (const u of state.units) entryByUnit.set(u.id, u);
  const reenterIds = new Set(reenter.map((u) => u.id));

  // Reconstruct run options from the persisted state; a plain (brainless) run resumes deterministic.
  const runOpts: ConductOptions = {
    prompt: state.prompt,
    maxUnits: state.maxUnits,
    concurrency: state.concurrency,
    dryRun: false,
    brain: state.brain ?? "hybrid",
    surface: opts.surface ?? state.decisionSurface ?? ctx.config.conduct.decisions.surface,
    timeoutSec: opts.timeoutSec ?? ctx.config.conduct.decisions.timeoutSec,
    ...(opts.commit || opts.merge || opts.land || opts.push ? { commit: true } : {}),
    ...(opts.merge || opts.land || opts.push ? { merge: true } : {}),
    ...(opts.land || opts.push ? { land: true } : {}),
    ...(opts.push ? { push: true } : {}),
  };

  // Decision seq continues MONOTONICALLY from the persisted max (every prior decision, all units).
  const maxSeq = state.units.reduce(
    (m, u) => (u.decisions ?? []).reduce((mm, d) => Math.max(mm, d.seq), m),
    0,
  );
  const seqRef = { n: maxSeq };

  state.status = "running";
  state.brain = runOpts.brain;
  state.decisionSurface = runOpts.surface;
  await writer.write(state);

  info(formatRunStartAnnouncement(runId, runDir));

  const strategy = deps.strategy ?? deterministicStrategy;
  const sparraBin = deps.sparraBin ?? resolveSparraBin();
  // A plain (no-brain) run resumes WITHOUT a live conductor brain (deterministic policy); a
  // brain-mode run rebuilds it. An injected brain always wins (tests).
  let brain: Brain | undefined;
  if (deps.brain) brain = deps.brain;
  else if (deps.brain === null) brain = undefined;
  else if (state.brain) brain = await buildConductBrain(ctx, runOpts, deps, runDir);

  // Recover any UNRESOLVED persisted parked decision BEFORE re-entering units: re-surface it with a
  // fresh seq above the persisted max, answerable through the real `conduct --decide` path, and BLOCK
  // resume progress until it is answered (park) or auto-resolves (auto/park-timeout). This unblocks a
  // run that crashed mid-decision. `seqRef` already sits at the persisted max, so every recovered
  // decision (and everything after) is strictly above it. The RECOVERED ANSWER is then APPLIED to
  // control flow — a recovered `abandon`/`accept` STOPS the unit here (marked + excluded from
  // re-entry below) rather than being resolved-then-ignored while generation proceeds anyway.
  // The ONE serialized learning writer for this resume (a fresh process). Every terminal — recovered
  // below, and each re-run unit inside `runBrainUnits` — publishes through it.
  const learningWriter = new ConductLearningWriter(
    ctx.paths,
    deps.appendLearningFn ? { appendLearningFn: deps.appendLearningFn } : {},
  );

  const shadow = buildShadowJudge(ctx, deps);
  const recovered = await recoverParkedDecisions(ctx, runOpts, deps, { runDir, state, writer, brain, shadow, seqRef });

  // Apply recovered terminal decisions to resumed units (only ones actually re-entering — a leftover
  // parked decision on an already-terminal unit is retired, never used to re-decide that unit).
  const stopped = new Set<string>();
  for (const [unitId, outcome] of recovered) {
    if (!reenterIds.has(unitId)) continue;
    const entry = entryByUnit.get(unitId);
    if (!entry) continue;
    entry.outcome = outcome;
    delete entry.error;
    stopped.add(unitId);
    info(`conduct --resume: unit ${unitId} ${outcome} by recovered parked decision — not re-run.`);
    // Recovered terminal (accept/abandon) — no evaluator summary here, so the line carries `score n/a`.
    await emitTerminalLearning(learningWriter, runId, entry, { rounds: 0 });
  }
  await writer.write(state);

  // The units to actually re-run this resume: re-enterable AND not stopped by a recovered decision.
  const active = reenter.filter((u) => !stopped.has(u.id));

  // Reconstruct the units to continue (brief text from disk — NO decomposer role ever runs).
  const units: ConductUnit[] = active.map((entry) => ({
    id: entry.id,
    title: entry.title,
    summary: "",
    brief: exists(entry.briefPath) ? fs.readFileSync(entry.briefPath, "utf8") : "",
    dependsOn: [...(entry.dependsOn ?? [])],
  }));

  // Per-unit re-entry plan + reuse/recreate the stable-named worktrees (only for units we re-run).
  const ensureWt = deps.ensureUnitWorktreeFn ?? ensureUnitWorktree;
  const resumePlanByUnit = new Map<string, UnitResumePlan>();
  for (const entry of active) {
    const contractReady =
      !!entry.contractPath &&
      exists(entry.contractPath) &&
      (entry.contractAgreed === true || entry.contractForced === true);
    resumePlanByUnit.set(entry.id, {
      seedVerdictPaths: [...(entry.verdictPaths ?? [])],
      ...(contractReady
        ? { resumeContract: { agreed: entry.contractAgreed ?? false, forced: entry.contractForced ?? false } }
        : {}),
    });
    const wtName = `${runId}-${entry.id}`;
    // A unit with dependencies whose worktree was never created (e.g. it was blocked) is NOT cut from
    // HEAD here — stacking creates it on its dependencies' work right before the unit starts.
    if ((entry.dependsOn ?? []).length > 0 && !entry.worktree) {
      entry.outcome = "pending";
      delete entry.error;
      delete entry.blockedBy;
      delete entry.blockedReason;
      continue;
    }
    try {
      // RESUME reuses each stable worktree, but VERIFIES it is still a live tree on the expected
      // branch (`reverifyReuse`): a stale registry entry (dir removed, or now on another branch) is
      // repaired/recreated under the SAME identity rather than handed back pointing at nothing.
      const wt: EnsureUnitWorktreeResult = await ensureWt(ctx, wtName, ctx.root, { reverifyReuse: true });
      detail(`conduct --resume: unit ${entry.id} worktree ${wtName} ${wt.created ? "recreated" : "reused"} (${wt.dir}).`);
    } catch (e) {
      warn(
        `conduct --resume: unit ${entry.id} worktree ${wtName} not pre-provisioned ` +
          `(${e instanceof Error ? e.message : String(e)}); the generator role will (re)create it.`,
      );
    }
    // Re-enter clean: clear the prior error/block and reset to pending so the tracked runner flips it.
    entry.outcome = "pending";
    delete entry.error;
    delete entry.blockedBy;
    delete entry.blockedReason;
  }
  await writer.write(state);

  info(`conduct --resume: continuing ${units.length} unit(s) in run ${runId} (${runOpts.brain} mode).`);

  const baseRunRole = deps.runRole ?? coreRunRole;
  const trackedRunRole = makeTrackedRunRole(baseRunRole, entryByUnit, state, writer);

  // Per-unit `onUnitStart`/`onUnitComplete` fire here "by construction" — `runBrainUnits` is the
  // SAME function the fresh-run brain path uses. Run-level `onRunStart`/`onRunComplete` are OUT of
  // scope for `--resume` (scoped to `runConduct` only; see the U2 contract) — a resume never fires
  // them, even on a gate abort below.
  const brainResult = await runBrainUnits(ctx, runOpts, deps, {
    runId,
    runDir,
    units,
    entryByUnit,
    state,
    writer,
    strategy,
    sparraBin,
    trackedRunRole,
    brain,
    shadow,
    seqRef,
    learningWriter,
    resumePlanByUnit,
    depRun: makeDepRunCtx(ctx, deps, { runId, runDir, state, writer, entryByUnit, learningWriter }),
  });
  await learningWriter.drain();
  if (brainResult.gateAborted) {
    state.status = "error";
    await writer.write(state);
    warn(`conduct --resume: onUnitStart script hook gate failed for unit ${brainResult.gateAborted.unitId} — resume aborted.`);
    return { status: "resumed", runId, runDir, state };
  }

  // Land ONLY the units re-run this resume — never re-commit/re-merge prior-run accepted units.
  await runLanding(ctx, runOpts, deps, {
    runId,
    runDir,
    writer,
    state,
    brain,
    shadow,
    seqRef,
    restrictTo: new Set(reenter.map((u) => u.id)),
  });

  state.status = "completed";
  await writer.write(state);
  ok(`conduct --resume ${runId}: continued — ${unitTally(state)}. Artifacts under ${runDir}.`);
  reportWrittenStopReports(state);
  return { status: "resumed", runId, runDir, state };
}

/** Opt-in commit/merge/land/push landing, shared by the fresh run and the resume path. No flags →
 *  no-op (byte-identical to a report-only run). `--push` implies `--land` implies `--merge` implies
 *  `--commit` — re-applied HERE (not just at the CLI) so any programmatic caller gets the same
 *  implication chain. Accepted
 *  units are serialized; `restrictTo`, when present (resume), lands ONLY the units re-run this
 *  invocation — prior-run accepted units are left as they were (the `--land` gate itself, however,
 *  always evaluates the FULL persisted state — see `computeLandReadiness` in `merge.ts`). */
async function runLanding(
  ctx: Ctx,
  opts: ConductOptions,
  deps: ConductDeps,
  p: {
    runId: string;
    runDir: string;
    writer: RunStateWriter;
    state: ConductRunState;
    brain: Brain | undefined;
    shadow: ShadowJudge | undefined;
    seqRef: { n: number };
    restrictTo?: Set<string>;
  },
): Promise<void> {
  const land = opts.land === true || opts.push === true;
  const merge = opts.merge === true || land;
  const commit = merge || opts.commit === true;
  if (!commit) return;
  const surface = opts.surface ?? ctx.config.conduct.decisions.surface;
  const timeoutSec = opts.timeoutSec ?? ctx.config.conduct.decisions.timeoutSec;
  const nowMs = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const landingDeps: LandingDeps = {
    mode: merge ? "merge" : "commit",
    ...(land ? { land: true } : {}),
    ...(opts.push ? { push: true } : {}),
    runId: p.runId,
    runDir: p.runDir,
    writer: p.writer,
    state: p.state,
    ...(hasHoldout(ctx) ? { holdoutPaths: [ctx.paths.holdout, ctx.paths.frozenHoldout] } : {}),
    ...(deps.landingGit ? { git: deps.landingGit } : {}),
    ...(deps.commitGit ? { commitGit: deps.commitGit } : {}),
    ...(deps.committerSessionFn ? { runSessionFn: deps.committerSessionFn } : {}),
    ...(deps.removeUnitWorktreeFn ? { removeUnitWorktreeFn: deps.removeUnitWorktreeFn } : {}),
    surface,
    nowMs,
    sleep,
    ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
    timeoutSec,
    ...(p.brain ? { brainJudge: (r) => p.brain!.judge(r) } : {}),
    ...(p.shadow ? { shadow: p.shadow } : {}),
    ...(deps.tty ? { tty: deps.tty } : {}),
    ...(deps.onDecisionRequest ? { onDecisionRequest: deps.onDecisionRequest } : {}),
    ...(deps.runScriptHooksFn ? { runScriptHooksFn: deps.runScriptHooksFn } : {}),
    ...(p.restrictTo ? { restrictTo: p.restrictTo } : {}),
    seqRef: p.seqRef,
  };
  await landAcceptedUnits(ctx, landingDeps);
}

/**
 * RESUME: recover every UNRESOLVED persisted parked decision. A run that crashed while a decision was
 * parked leaves a `status: "pending"` record in `run.json`. On resume each is RE-SURFACED under a
 * fresh seq (strictly above the persisted max, since `seqRef` starts at that max) as a NEW pending
 * record, resolved through the SAME decision engine as a live judgment point — so it is answerable by
 * the real `sparra conduct --decide <runId> <newSeq> <answer>` path (which writes the `<newSeq>` file
 * the poller here reads). Under `park` this BLOCKS resume until answered; under `auto`/`park-timeout`
 * it auto-resolves. The stale pending record is transitioned to resolved in place (carrying the same
 * answer + a note pointing at the recovering seq) so one interrupted decision never lingers pending.
 *
 * Returns a map of unit id → the TERMINAL outcome a recovered answer implies (`abandon` → `abandoned`,
 * `accept`/`accept-anyway` → `accepted`), so the caller can STOP those units instead of resolving a
 * decision and then re-running the unit to a different outcome anyway. Non-terminal answers (finalize,
 * revise-brief, pivot, retry, wait, …) leave the unit to re-enter and continue normally.
 */
async function recoverParkedDecisions(
  ctx: Ctx,
  opts: ConductOptions,
  deps: ConductDeps,
  p: {
    runDir: string;
    state: ConductRunState;
    writer: RunStateWriter;
    brain: Brain | undefined;
    shadow: ShadowJudge | undefined;
    seqRef: { n: number };
  },
): Promise<Map<string, UnitOutcome>> {
  const terminal = new Map<string, UnitOutcome>();
  // Snapshot the stale pending records FIRST (we append new pending records below — never re-scan the
  // growing array, or a just-appended recovery record would itself look stale).
  const stale: Array<{ entry: UnitStateEntry; rec: DecisionRecord }> = [];
  for (const entry of p.state.units) {
    for (const rec of entry.decisions ?? []) {
      if (rec.status === "pending") stale.push({ entry, rec });
    }
  }
  if (stale.length === 0) return terminal;

  const surface = opts.surface ?? ctx.config.conduct.decisions.surface;
  const timeoutSec = opts.timeoutSec ?? ctx.config.conduct.decisions.timeoutSec;
  const nowMs = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  for (const { entry, rec } of stale) {
    const seq = (p.seqRef.n += 1); // strictly above the persisted max
    const requestedAt = new Date(nowMs()).toISOString();
    const req = buildDecisionRequest({
      seq,
      unit: rec.unit,
      kind: rec.kind,
      nowMs: nowMs(),
      timeoutSec,
      passThreshold: ctx.config.rubric.passThreshold,
    });
    const pending: DecisionRecord = {
      seq,
      unit: rec.unit,
      kind: rec.kind,
      question: req.question,
      options: req.options,
      default: req.default,
      status: "pending",
      requestedAt,
    };
    (entry.decisions ??= []).push(pending);
    await p.writer.write(p.state);
    info(
      `conduct --resume: recovering parked decision (was #${rec.seq}, ${rec.kind}) on ${rec.unit} ` +
        `as #${seq} — answer with \`sparra conduct --decide ${p.state.runId} ${seq} <answer>\`.`,
    );

    const tty: TtySeam | undefined =
      deps.tty ?? (surface !== "auto" && process.stdin.isTTY ? makeReadlineTty() : undefined);
    const engine: DecisionEngineDeps = {
      surface,
      runDir: p.runDir,
      nowMs,
      sleep,
      ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
      ...(p.brain ? { brainJudge: (r) => p.brain!.judge(r) } : {}),
      ...shadowEngineDeps(p.shadow),
      ...(tty ? { tty } : {}),
      // On park: announce line (stdout) + always-fired best-effort onDecisionParked hook + the
      // preserved onDecisionRequest test seam, as a caught fire-and-forget (the seam stays sync).
      onRequestWritten: makeOnRequestWritten(ctx, deps, { runId: p.state.runId, runDir: p.runDir }),
    };
    const res = await resolveDecision(req, engine);

    // Resolve the RE-SURFACED record.
    pending.status = "resolved";
    pending.chosen = res.answer;
    pending.source = res.source;
    pending.via = res.via;
    if (res.rationale) pending.rationale = res.rationale;
    if (res.note) pending.note = res.note;
    if (res.shadow) pending.shadow = res.shadow;
    pending.resolvedAt = new Date(nowMs()).toISOString();
    // Retire the STALE record in place (carry the same answer + a recovery note) so no interrupted
    // decision lingers pending after a resume.
    rec.status = "resolved";
    rec.chosen = res.answer;
    rec.source = res.source;
    rec.via = res.via;
    rec.note = `recovered on resume as #${seq}`;
    rec.resolvedAt = pending.resolvedAt;
    await p.writer.write(p.state);
    info(`conduct --resume: parked decision #${seq} on ${rec.unit} → "${res.answer}" (source ${res.source}, via ${res.via}).`);

    // Map a TERMINAL recovered answer onto the unit's outcome so the caller stops it. `abandon`
    // always terminates; `accept`/`accept-anyway` finalize the unit as accepted. (A later stale
    // record on the same unit can only ESCALATE to abandon, never downgrade an abandon to accept.)
    const outcome = terminalOutcomeFor(res.answer);
    if (outcome) {
      const prior = terminal.get(rec.unit);
      if (!(prior === "abandoned" && outcome === "accepted")) terminal.set(rec.unit, outcome);
    }
  }
  return terminal;
}

/** The terminal unit outcome a recovered parked-decision answer implies, or `undefined` when the
 *  answer means "keep going" (the unit re-enters and continues its build). */
function terminalOutcomeFor(answer: string): UnitOutcome | undefined {
  if (answer === "abandon") return "abandoned";
  if (answer === "accept" || answer === "accept-anyway") return "accepted";
  return undefined;
}

/** Build one unit's four role-spec builders (shared by the deterministic + brain paths). */
function buildUnitSpecs(
  ctx: Ctx,
  unit: ConductUnit,
  runId: string,
  runDir: string,
  opts: ConductOptions,
  sparraBin: string,
): UnitRoleSpecs {
  const unitDir = path.join(runDir, unit.id);
  const unitWorktree = `${runId}-${unit.id}`;
  return buildUnitRoleSpecs({
    roles: {
      contractGenerator: ctx.config.roles.contractGenerator,
      contractEvaluator: ctx.config.roles.contractEvaluator,
      generator: ctx.config.roles.generator,
      evaluator: ctx.config.roles.evaluator,
    },
    workspace: ctx.root,
    unitDir,
    briefPath: path.join(unitDir, "brief.md"),
    contractPath: path.join(unitDir, "contract.md"),
    ...(hasHoldout(ctx) ? { holdoutPath: ctx.paths.holdout } : {}),
    unitWorktree,
    ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
    ...(opts.maxTurns !== undefined ? { maxTurns: opts.maxTurns } : {}),
    unitId: unit.id,
    sparraBin,
  });
}

/** Build the core `RunUnitConfig` for one unit: the contract negotiation (generator + evaluator) +
 *  the generate → evaluate → decide build cycle, with the injected judgment strategy wired in. */
function buildUnitConfig(
  ctx: Ctx,
  unit: ConductUnit,
  runId: string,
  runDir: string,
  opts: ConductOptions,
  sparraBin: string,
  strategy: JudgmentStrategy,
): RunUnitConfig {
  const specs = buildUnitSpecs(ctx, unit, runId, runDir, opts, sparraBin);

  const config: RunUnitConfig = {
    contract: {
      contractGeneratorSpec: specs.contractGeneratorSpec,
      contractEvaluatorSpec: specs.contractEvaluatorSpec,
      maxRounds: ctx.config.contract.maxNegotiationRounds,
    },
    generatorSpec: specs.generatorSpec,
    evaluatorSpec: specs.evaluatorSpec,
    maxRounds: ctx.config.build.maxRoundsPerItem,
    pivotAfterFailures: ctx.config.pivot.N,
    requireCrossModel: true,
    decide: strategy.decide,
    // Non-convergence proceeds with the latest proposal (forced finalization), recorded as forced.
    proceedIfNotAgreed: true,
  };
  return config;
}

/** True when the project has a holdout file on disk. Only its PATH ever reaches an evaluator spec —
 *  the content is never read here (holdout wall). */
function hasHoldout(ctx: Ctx): boolean {
  return exists(ctx.paths.holdout);
}

/** A PASS within this many points of threshold is a BORDERLINE accept (a judgment point). */
const BORDERLINE_MARGIN = 5;

/** The shared context a brain run threads through its per-unit orchestration. */
interface BrainRunParams {
  runId: string;
  runDir: string;
  units: ConductUnit[];
  entryByUnit: Map<string, UnitStateEntry>;
  state: ConductRunState;
  writer: RunStateWriter;
  strategy: JudgmentStrategy;
  sparraBin: string;
  trackedRunRole: RoleRunner;
  /** The conductor brain (built once in `runConduct`), or undefined for deterministic policy. */
  brain: Brain | undefined;
  /** The run's shadow-mode Jev judge (built once), or undefined when shadow mode is off. */
  shadow: ShadowJudge | undefined;
  /** Run-global monotonic decision sequence (shared with the landing phase so seq never collides). */
  seqRef: { n: number };
  /** The run's ONE serialized learning writer (shared with the deterministic + recovered-terminal
   *  routes) — every unit terminal + pivot/generalize-spec decision publishes through it. */
  learningWriter: ConductLearningWriter;
  /** RESUME only: per-unit re-entry plan (skip-contract state + seed verdict paths). Absent on a
   *  fresh run — every unit negotiates from scratch and seeds no prior verdicts. */
  resumePlanByUnit?: Map<string, UnitResumePlan>;
  /** Dependency scheduling context (blocked finalization + stacking), shared with the caller. */
  depRun: DepRunCtx;
}

/** RESUME: how one unit re-enters on `conduct --resume`. */
export interface UnitResumePlan {
  /** Present → skip the contract phase and reuse the persisted contract file with this state. */
  resumeContract?: { agreed: boolean; forced: boolean };
  /** Prior rounds' persisted redacted verdict paths to seed `--prior-blocking` on the re-grade. */
  seedVerdictPaths: string[];
}

/**
 * Build the conductor brain once (holdout-safe, read-only), shared by the per-unit brain path and
 * the post-accept merge-landing decisions. `deps.brain === null` forces NO brain (deterministic
 * policy at every judgment point); a supplied `deps.brain` is used as-is; otherwise one is built from
 * `deps.brainSessionFn` (real `runSession` by default) when `opts.brain` is set.
 */
export async function buildConductBrain(
  ctx: Ctx,
  opts: ConductOptions,
  deps: ConductDeps,
  runDir: string,
): Promise<Brain | undefined> {
  if (!opts.brain) return undefined;
  if (deps.brain === null) return undefined;
  if (deps.brain) return deps.brain;
  return makeBrain({
    runSessionFn: deps.brainSessionFn ?? runSession,
    role: ctx.config.roles.conductor,
    systemPrompt: await loadForbidRolePrompt(ctx, "conductor"),
    cwd: runDir,
    traceDir: runDir,
    jsonReask: ctx.config.build.jsonReask,
    env: mergedBuildEnv(ctx.config),
    ...(deps.onBrainPrompt ? { onPrompt: deps.onBrainPrompt } : {}),
  });
}

/**
 * Build the run's shadow-mode Jev judge ONCE (shared by the per-unit brain path, resume recovery and
 * the landing decisions). An injected `deps.shadowJudge` wins (`null` = none); otherwise it is built
 * from `conduct.shadowJudge` config — `undefined` (no client constructed) unless enabled with a key.
 */
function buildShadowJudge(ctx: Ctx, deps: ConductDeps): ShadowJudge | undefined {
  if (deps.shadowJudge !== undefined) return deps.shadowJudge ?? undefined;
  return createShadowJudge(ctx.config.conduct.shadowJudge, deps.shadowClientFactory);
}

/** What `runBrainUnits` reports back to its caller: a required `onUnitStart` gate failure on any
 *  one unit (first by INPUT order, not completion order), so
 *  `runConduct`/`resumeConduct` can abort the run instead of proceeding to landing/"completed". */
export interface BrainUnitsResult {
  gateAborted?: { unitId: string; message: string };
}

/**
 * The conductor-brain path: run each unit's hybrid/llm orchestration through the dependency-aware
 * ready-set scheduler (bounded-concurrent; dependents wait for accepted dependencies, blocked when one
 * settles non-accepted), wiring the
 * decision engine (park/timeout/auto) at each judgment point and recording every decision into
 * `run.json`. The brain + decision-sequence counter are supplied by `runConduct` (shared with the
 * landing phase).
 *
 * Also fires the per-unit `onUnitStart` (gate)/`onUnitComplete` (best-effort) script hooks (U2) at
 * the top/bottom of EACH unit's own iteration — unlike the deterministic path's up-front sequential
 * `onUnitStart` loop, here units run bounded-CONCURRENTLY (`runScheduled`), so a gate failure on one
 * unit does not stop units already in flight; it marks the offending unit `error` and reports
 * `gateAborted` back to the caller, which then aborts the whole run (never lands / never
 * "completed") once this call settles.
 */
async function runBrainUnits(
  ctx: Ctx,
  opts: ConductOptions,
  deps: ConductDeps,
  p: BrainRunParams,
): Promise<BrainUnitsResult> {
  const surface = opts.surface ?? ctx.config.conduct.decisions.surface;
  const timeoutSec = opts.timeoutSec ?? ctx.config.conduct.decisions.timeoutSec;
  const nowMs = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const runHooks = deps.runScriptHooksFn ?? runScriptHooks;

  const brain = p.brain;
  const nextSeq = () => (p.seqRef.n += 1);

  const runOne = async (unit: ConductUnit): Promise<{ gateAborted?: { unitId: string; message: string } }> => {
    const entry = p.entryByUnit.get(unit.id)!;

    // onUnitStart (gate): fired at the top of THIS unit's iteration (see the function doc for the
    // concurrency-timing contrast with the deterministic path). A required failure marks this unit
    // `error`, persists, and reports the abort — it never enters the build cycle below.
    const gateOutcome = await runHooks("onUnitStart", { unit: unit.id, runId: p.runId, runDir: p.runDir }, ctx.config);
    if (!gateOutcome.ok) {
      const message = `onUnitStart script hook gate failed${describeGateFailure(gateOutcome)}`;
      entry.outcome = "error";
      entry.error = message;
      await p.writer.write(p.state);
      return { gateAborted: { unitId: unit.id, message } };
    }

    // Stack on the dependencies' accepted work (a conflict finalizes the unit `blocked` here).
    if (!(await prepareUnitStack(p.depRun, unit))) return {};

    const plan = p.resumePlanByUnit?.get(unit.id);
    const unitDir = path.join(p.runDir, unit.id);
    const specs = buildUnitSpecs(ctx, unit, p.runId, p.runDir, opts, p.sparraBin);

    const record = (rec: DecisionRecord): void => {
      (entry.decisions ??= []).push(rec);
    };

    const judge = async (
      kind: JudgmentKind,
      summary?: ParentSummary,
    ): ReturnType<ConductUnitDeps["judge"]> => {
      const s = nextSeq();
      const requestedAt = new Date(nowMs()).toISOString();
      const req = buildDecisionRequest({
        seq: s,
        unit: unit.id,
        kind,
        nowMs: nowMs(),
        timeoutSec,
        ...(summary ? { summary } : {}),
        passThreshold: ctx.config.rubric.passThreshold,
      });
      // AUDIT TRAIL step 1: append the PENDING record + persist run.json + phase-log the request BEFORE
      // waiting for an answer, so an in-flight (parked) decision is durably inspectable.
      // Contract-defect: persist the poisoned (persistently-failing) assertion id(s) as the record's
      // `reason` — the concrete signature the strike-assertion decision acts on — so the run's decision
      // log carries which assertion was struck. Ids only (holdout-safe); the final round isolates one.
      const contractDefectReason =
        kind === "contract-defect" && summary?.failedAssertions && summary.failedAssertions.length > 0
          ? `poisoned assertion(s) #${summary.failedAssertions.map((a) => a.id).join(", #")}`
          : undefined;
      const pending: DecisionRecord = {
        seq: s,
        unit: unit.id,
        kind,
        question: req.question,
        options: req.options,
        default: req.default,
        status: "pending",
        requestedAt,
        ...(contractDefectReason ? { reason: contractDefectReason } : {}),
      };
      record(pending);
      await p.writer.write(p.state);
      detail(`conduct: decision #${s} [${kind}] on ${unit.id} — awaiting ${req.options.join("/")} (default ${req.default})`);

      // Production: when parking on a real terminal, offer an inline readline prompt too (first
      // answer wins, file vs TTY). Tests inject `deps.tty` (a fake seam) instead.
      const tty: TtySeam | undefined =
        deps.tty ?? (surface !== "auto" && process.stdin.isTTY ? makeReadlineTty() : undefined);
      const engine: DecisionEngineDeps = {
        surface,
        runDir: p.runDir,
        nowMs,
        sleep,
        ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
        ...(brain ? { brainJudge: (r) => brain!.judge(r) } : {}),
        ...shadowEngineDeps(p.shadow),
        ...(tty ? { tty } : {}),
        // On park: announce line (stdout) + always-fired best-effort onDecisionParked hook + the
        // preserved onDecisionRequest test seam, as a caught fire-and-forget (the seam stays sync).
        onRequestWritten: makeOnRequestWritten(ctx, deps, { runId: p.runId, runDir: p.runDir }),
      };
      const res = await resolveDecision(req, engine);

      // AUDIT TRAIL step 2: transition the SAME record pending → resolved (in place, matched by seq),
      // so one seq yields exactly one durable record. Phase-log the resolution.
      pending.status = "resolved";
      pending.chosen = res.answer;
      pending.source = res.source;
      pending.via = res.via;
      if (res.rationale) pending.rationale = res.rationale;
      if (res.note) pending.note = res.note;
      if (res.shadow) pending.shadow = res.shadow;
      pending.resolvedAt = new Date(nowMs()).toISOString();
      await p.writer.write(p.state);
      info(`conduct: decision #${s} [${kind}] → "${res.answer}" (source ${res.source}, via ${res.via})`);
      return res;
    };

    const noteDecision = (
      kind: JudgmentKind,
      answer: string,
      source: DecisionSource,
      via: DecisionVia,
      rationale?: string,
    ): void => {
      const at = new Date(nowMs()).toISOString();
      const s = nextSeq();
      record({
        seq: s,
        unit: unit.id,
        kind,
        question: `(auto) ${kind}`,
        options: [],
        default: answer,
        status: "resolved",
        chosen: answer,
        ...(rationale ? { rationale } : {}),
        source,
        via,
        requestedAt: at,
        resolvedAt: at,
      });
      detail(`conduct: decision #${s} [${kind}] → "${answer}" (source ${source}, via ${via})`);
    };

    const writeGeneralizedBrief = async (round: number): Promise<string> => {
      const gp = path.join(unitDir, `brief.generalized.r${round}.md`);
      await writeText(
        gp,
        `# Generalized brief (revision at round ${round})\n\n` +
          `Repeated rounds bounced on the SAME assertion — generalize the acceptance criteria to the ` +
          `underlying intent rather than the literal wording.\n\n(Original brief: ${entry.briefPath})\n`,
      );
      return gp;
    };

    // Publish a pivot / generalize-spec judgment decision through the ONE serialized writer, keyed on
    // runId+unitId+decision+round (stable across replay/resume). Fire-and-forget onto the queue (best-
    // effort); the run's `drain()` awaits it before finalizing.
    const recordDecisionLearning = (d: { decision: "pivot" | "generalize-spec"; round: number; summary?: ParentSummary }): void => {
      const learning = composeDecisionLearning({
        runId: p.runId,
        unitId: unit.id,
        decision: d.decision,
        round: d.round,
        ...(d.summary ? { summary: d.summary } : {}),
      });
      void p.learningWriter.write(
        learning,
        decisionLearningDedup({ runId: p.runId, unitId: unit.id, decision: d.decision, round: d.round }),
      );
    };

    const unitDeps: ConductUnitDeps = {
      runRole: p.trackedRunRole,
      specs,
      decide: p.strategy.decide,
      ...(brain ? { brain } : {}),
      judge,
      noteDecision,
      // Per-round attempt-ledger sink (U1): append a durable, holdout-safe record to
      // `.sparra/conduct/<runId>/<unitId>/attempts.jsonl`. Best-effort telemetry — never a gate.
      recordRound: (input) => {
        void recordAttemptLedger(conductAttemptLedgerPath(p.runDir, unit.id), input);
      },
      recordDecisionLearning,
      writeGeneralizedBrief,
      // Contract-defect / strike-assertion recovery: surgically strike the poisoned assertion in the
      // unit's on-disk contract, preserving its id + rationale as an inert annotation, so the follow-up
      // re-evaluation no longer grades an unsatisfiable criterion.
      strikeAssertion: (assertionId, rationale) =>
        strikeContractAssertion(entry.contractPath ?? path.join(unitDir, "contract.md"), assertionId, rationale),
      recoveryCaps: {
        role: ctx.config.roles.generator,
        ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
        ...(opts.maxTurns !== undefined ? { maxTurns: opts.maxTurns } : {}),
      },
      generatorRole: ctx.config.roles.generator,
      unit: unit.id,
      contractMaxRounds: ctx.config.contract.maxNegotiationRounds,
      maxRounds: ctx.config.build.maxRoundsPerItem,
      pivotAfterFailures: ctx.config.pivot.N,
      requireCrossModel: true,
      passThreshold: ctx.config.rubric.passThreshold,
      borderlineMargin: BORDERLINE_MARGIN,
      ...(plan?.resumeContract ? { resumeContract: plan.resumeContract } : {}),
      ...(plan?.seedVerdictPaths?.length ? { seedVerdictPaths: plan.seedVerdictPaths } : {}),
    };

    // Route BOTH a normal result and a thrown error through the SAME shared finalization choke point
    // the deterministic path uses, so a terminal non-pass unit always writes a stop report.
    const finalizeCtx: UnitFinalizeCtx = {
      runDir: p.runDir,
      maxRounds: ctx.config.build.maxRoundsPerItem,
      writeStopReportFn: deps.writeStopReportFn ?? writeStopReport,
    };
    try {
      const result =
        opts.brain === "llm" ? await runUnitLlm(unitDeps) : await runUnitHybrid(unitDeps);
      await finalizeUnit(entry, finalizationFromConductResult(result), finalizeCtx);
      // Terminal learning (after finalizeUnit so the entry's outcome/score are settled):
      // accepted → PASSED; any other outcome → a non-PASSED kind with its reason.
      await emitTerminalLearning(p.learningWriter, p.runId, entry, {
        rounds: result.rounds.length,
        ...(result.finalVerdict ? { summary: result.finalVerdict } : {}),
      });
    } catch (e) {
      await finalizeUnit(
        entry,
        { outcome: "error", error: e instanceof Error ? e.message : String(e), rounds: [] },
        finalizeCtx,
      );
      await emitTerminalLearning(p.learningWriter, p.runId, entry, { rounds: 0, error: entry.error ?? String(e) });
    }
    await p.writer.write(p.state);
    // onUnitComplete (best-effort): fired once this unit's outcome is finalized (accepted/error/…).
    await runHooks("onUnitComplete", { unit: unit.id, runId: p.runId, runDir: p.runDir, status: entry.outcome }, ctx.config);
    return {};
  };

  info(`conduct: running ${p.units.length} unit(s) in ${opts.brain} mode, concurrency ${opts.concurrency}.`);
  const aborts = new Map<string, { unitId: string; message: string }>();
  await scheduleUnits(p.depRun, p.units, opts.concurrency, async (unit) => {
    const r = await runOne(unit);
    if (r.gateAborted) aborts.set(unit.id, r.gateAborted);
  });
  // First gate abort by INPUT order — deterministic regardless of which concurrent unit's hook
  // actually settled first.
  const gateAborted = p.units.map((u) => aborts.get(u.id)).find((a) => a);
  return gateAborted ? { gateAborted } : {};
}
