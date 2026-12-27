import path from "node:path";
import { createHash } from "node:crypto";
import type { Ctx } from "../context.ts";
import { newRunId } from "../context.ts";
import type { ItemState, RunCapKnob, RunStop } from "../state.ts";
import { banner, color, detail, info, ok, step, warn } from "../util/log.ts";
import { reserveRunSimulator, SimulatorPoolError, type RunSimulator } from "../build/simulatorPool.ts";
import { appendText, exists, readText } from "../util/io.ts";
import { prepareWorkspace, changedFiles, pullUpstream } from "../util/git.ts";
import { provisionWorkspaceDeps, prewarmSwiftPackages } from "../util/provision.ts";
import { commitItem } from "../build/commit.ts";
import { partitionControlPaths } from "../paths.ts";
import { writeScopeViolations } from "../sdk/scoping.ts";
import { ensureAutoProbed } from "../sdk/guard.ts";
import { decompose } from "../build/decompose.ts";
import { negotiateContract } from "../build/contract.ts";
import { generateItem } from "../build/generate.ts";
import { evaluateItem, readPriorRetirements } from "../build/evaluate.ts";
import { reviewItem } from "../build/review.ts";
import type { ReviewOutput } from "../build/review.ts";
import type { Deviation } from "../build/generate.ts";
import {
  updateStreaksAndDecide,
  updateAssertionStreaks,
  assertionsToEscalate,
  ASSERTION_ESCALATE_AFTER,
  PIVOT_THRESHOLD,
} from "../build/pivot.ts";
import { maybeResetWorkspace } from "../build/reset.ts";
import { snapshotRound, restoreSnapshot, pruneSnapshotRefs, type SnapshotResult } from "../build/snapshot.ts";
import { roundOutcomeFromVerdict, selectBestRound } from "../build/bestRound.ts";
import { recordAttempt, attemptFailure, renderPriorAttempts, APPROACH_CAP } from "../build/attempts.ts";
import { buildAttemptLedgerPath, recordAttemptLedger, type AttemptKind, type AttemptInput, type WorkspaceRestore } from "../build/attemptLedger.ts";
import { renderPatchFeedback, renderPivotFeedback, renderBlockedFeedback } from "../build/feedback.ts";
import {
  budgetExceeded,
  tokensExceeded,
  remainingBudget,
  costUsdOrZero,
  runBudgetExceeded,
  runSpendUsd,
  wallClockExceeded,
} from "../build/budget.ts";
import { waitForLimit, AUTO_RESTART_MAX_RESTARTS, AUTO_RESTART_POLL_SEC } from "../build/autoRestart.ts";
import { recordDeviations, reconcilePlan } from "../build/reconcile.ts";
import { measureAcceptedItem, renderMeasureLearning } from "../build/measure.ts";
import { diffClaims, renderClaimGap } from "../build/claims.ts";
import { assertNoHoldoutLeak, readHoldout, redactHoldout } from "../build/holdout.ts";
import {
  extractVerifyCommands,
  rerunVerifyCommands,
  runVerifyCommand,
  verifyTimeoutMs,
  type CommandExecutor,
  type LoadSpawner,
} from "../build/exec.ts";
import { mergedBuildEnv } from "../build/env.ts";
import { gateSlotApplies, gateSlotEnv, withGateSlot, type GateSlotDeps } from "../build/gateSlot.ts";
import {
  writeContractPause,
  writeRoundPause,
  readRoundDecision,
  writeCommitPause,
  readCommitDecision,
  writeItemPause,
  readItemDecision,
  pauseDirRel,
  type Step,
  type Decision,
} from "../build/interactive.ts";
import { authRemediationHint, type LimitHit, type SessionNotStarted } from "../sdk/backend.ts";
import {
  appendLearning,
  readMemory,
  readRecords,
  selectLearnings,
  renderLearnings,
  hasLearning,
  hasTechniqueNote,
  distillTechnique,
  RELEVANT_TOKEN_BUDGET,
  type Learning,
} from "../memory.ts";
import { promptDrift, summarizePromptDrift } from "../prompts.ts";
import type { AssertionId, Verdict, WorkItem } from "../build/types.ts";
import { assertionKey, assertionKeySet } from "../build/assertionId.ts";
import { unrunShare } from "../build/unrunShare.ts";
import { normalizeMemoryConfig, type RoleConfig } from "../config.ts";
import { writeStopReport, writeRunStopReport, formatMinutes, type StopReportInput, type MaybeNumber, type RunStopReportInput } from "../stopReport.ts";
import { readiness, validateDepGraph } from "../build/depGraph.ts";

/** Injectable seams so the build orchestration is testable without the SDK/git. */
export interface BuildDeps {
  ensureAutoProbed: typeof ensureAutoProbed;
  prepareWorkspace: typeof prepareWorkspace;
  /** Opt-in (`git.pullBeforeWork`) ff-only upstream sync, run on `ctx.root` right BEFORE cutting a
   *  FRESH workspace (never on resume, never with `workspaceOverride`). Real fn by default. */
  pullUpstream: typeof pullUpstream;
  decompose: typeof decompose;
  negotiateContract: typeof negotiateContract;
  generateItem: typeof generateItem;
  evaluateItem: typeof evaluateItem;
  reviewItem: typeof reviewItem;
  recordDeviations: typeof recordDeviations;
  reconcilePlan: typeof reconcilePlan;
  appendLearning: typeof appendLearning;
  readMemory: typeof readMemory;
  /** The `memory.retrieval: "relevant"` source (memory.jsonl records). */
  readRecords: typeof readRecords;
  commitItem: typeof commitItem;
  waitForLimit: typeof waitForLimit;
  provisionWorkspaceDeps: typeof provisionWorkspaceDeps;
  prewarmSwiftPackages: typeof prewarmSwiftPackages;
  /** Gate-checked workspace reset on a pivot (destructive; see build/reset.ts). */
  maybeResetWorkspace: typeof maybeResetWorkspace;
  /** No-model safe executor for the contract verify-probe + flakiness rerun gate. */
  execVerifyCommand: CommandExecutor;
  /** Concurrent-load spawner for the rerun gate's opt-in load pass (absent → `spawnCpuLoad`);
   *  injectable so a test can observe the `maxMs` the gate hands it without spawning workers. */
  spawnLoad?: LoadSpawner;
  /** Gate-slot seams for the rerun gate (`build.serialGates` on only; absent → defaults). */
  gateSlotDeps?: GateSlotDeps;
  /** Config-gated post-accept measure step (injectable so build.test.ts can fake the whole run). */
  measureAccepted: typeof measureAcceptedItem;
  /** Best-effort structured stop-report writer for terminal non-pass outcomes. Injectable so a test
   *  can force a write failure and assert the outcome is unchanged and the report is NOT claimed. */
  writeStopReport: typeof writeStopReport;
  /** Best-round ratchet (`build.roundSnapshots`, see build/snapshot.ts): the per-round workspace
   *  snapshot to a hidden ref, the terminal best-round restore, and the post-commit ref prune. */
  snapshotRound: typeof snapshotRound;
  restoreSnapshot: typeof restoreSnapshot;
  pruneSnapshotRefs: typeof pruneSnapshotRefs;
  /** Best-effort run stop summary writer (`.sparra/reports/<runId>/run.stop.md`) for a RUN-cap stop. */
  writeRunStopReport: typeof writeRunStopReport;
  /** Epoch-ms clock — the ONLY time source for the wall-clock caps' elapsed accounting (injected in
   *  tests so they never sleep). The provider-limit windows keep their own `Date.now()`. */
  now: () => number;
  /** One simulator-pool reservation per generator/evaluator call (`exercise.ios.simulators`);
   *  `undefined` when the pool does not apply (src/build/simulatorPool.ts). */
  reserveSimulator: typeof reserveRunSimulator;
}

/** Flakiness rerun gate: how many times a PASSING round's contract verify commands are re-run
 *  (formerly `build.flakinessReruns`). */
const FLAKINESS_RERUNS = 2;

const defaultDeps: BuildDeps = {
  ensureAutoProbed,
  prepareWorkspace,
  pullUpstream,
  decompose,
  negotiateContract,
  generateItem,
  evaluateItem,
  reviewItem,
  recordDeviations,
  reconcilePlan,
  appendLearning,
  readMemory,
  readRecords,
  commitItem,
  waitForLimit,
  provisionWorkspaceDeps,
  prewarmSwiftPackages,
  maybeResetWorkspace,
  execVerifyCommand: runVerifyCommand,
  measureAccepted: measureAcceptedItem,
  writeStopReport,
  snapshotRound,
  restoreSnapshot,
  pruneSnapshotRefs,
  writeRunStopReport,
  now: Date.now,
  reserveSimulator: reserveRunSimulator,
};

/** Provider account a role runs against — the granularity a rate/usage limit applies to.
 *  (Claude's plan window is account-wide across models, so we key by backend, not model.) */
const backendKey = (r: RoleConfig): string => r.backend ?? "claude";

/** Walk a role's fallback chain and return the first whose backend is NOT in a limit window.
 *  Falls back to the primary (which will then trigger a wait) when all are limited. */
function pickRole(
  primary: RoleConfig,
  limited: Map<string, number>,
  now: number
): { role: RoleConfig; usedFallback: boolean } {
  let r: RoleConfig | undefined = primary;
  let usedFallback = false;
  for (let guard = 0; r && guard < 10; guard++) {
    const until = limited.get(backendKey(r));
    if (!until || until <= now) return { role: r, usedFallback };
    r = r.fallback;
    usedFallback = true;
  }
  return { role: primary, usedFallback: false }; // every model in the chain is limited → wait
}

/** True when `role` has any fallback in its chain on a backend that isn't currently limited. */
function hasAvailableFallback(role: RoleConfig, limited: Map<string, number>, now: number): boolean {
  let r = role.fallback;
  for (let guard = 0; r && guard < 10; guard++) {
    const until = limited.get(backendKey(r));
    if (!until || until <= now) return true;
    r = r.fallback;
  }
  return false;
}

function freshItemState(): ItemState {
  return { status: "pending", round: 0, pivots: 0, criterionFailStreak: {}, costUsd: 0, tokensUsed: 0 };
}

/** `cmdBuild`'s result. `runCap` is set only when a RUN cap stopped the build (resumable). */
export interface BuildResult {
  passed: number;
  failed: number;
  budgetExceeded: number;
  blocked: number;
  total: number;
  runId: string;
  runCap?: { cap: RunCapKnob; haltedItem: string };
}

type BuildOpts = { fresh?: boolean; only?: string; workspaceOverride?: string; quiet?: boolean; step?: Step[] };

/**
 * Run the autonomous build. While it runs, `state.build.activeBuild` marks it live on disk (set and
 * saved at entry, cleared and saved on every return and on a throw) — the one signal that tells a
 * running build apart from a state.json some role run, plan or freeze rewrote.
 */
export async function cmdBuild(ctx: Ctx, opts: BuildOpts = {}, depOverrides: Partial<BuildDeps> = {}): Promise<BuildResult> {
  ctx.store.data.build.activeBuild = { pid: process.pid, startedAt: new Date().toISOString() };
  await ctx.store.save();
  const simReleases = new Set<() => unknown>(); // every pool reservation still held when the run ends or throws
  try {
    return await runBuild(ctx, opts, depOverrides, simReleases);
  } finally {
    for (const release of simReleases) release();
    delete ctx.store.data.build.activeBuild;
    await ctx.store.save();
  }
}

async function runBuild(
  ctx: Ctx,
  opts: BuildOpts,
  depOverrides: Partial<BuildDeps>,
  simReleases: Set<() => unknown> = new Set()
): Promise<BuildResult> {
  const d: BuildDeps = { ...defaultDeps, ...depOverrides };
  // Simulator pool: one reservation per generateItem/evaluateItem call, taken before the call (so a
  // wait spends nothing and arms no idle watchdog). Any pool error (an expired wait, a bad entry,
  // a failed simctl listing) is an ENVIRONMENT stop: the caller gives the round back and stops
  // resumably, like the idle stop.
  const reserveFor = async (roleKind: "generator" | "evaluator", itemId: string): Promise<RunSimulator | undefined | "unavailable"> => {
    try {
      const reserved = await d.reserveSimulator(ctx.config, {
        roleKind,
        evaluatorMode: ctx.config.evaluator?.mode,
        repo: ctx.root,
        workspace: ctx.store.data.build.workspaceDir ?? ctx.root,
      });
      if (!reserved) return reserved;
      // A Touchstone lease lost mid-call (a renewal failed) is an environment cause: say so once.
      let reported = false;
      const sim: RunSimulator = {
        ...reserved,
        release: () => {
          const released = reserved.release();
          if (!reported && reserved.report.touchstone?.leaseLost) {
            reported = true;
            warn(
              `the ${roleKind} for ${itemId} lost its Touchstone lease on ${reserved.report.name} mid-call — \`touchstone\` commands ` +
                "under it exit 64. An environment cause, not a grade."
            );
          }
          return released;
        },
      };
      simReleases.add(sim.release);
      return sim;
    } catch (e) {
      if (!(e instanceof SimulatorPoolError)) throw e;
      warn(
        `the ${roleKind} for ${itemId} got no pool simulator — ${e.message}. An environment stop, not graded and not ` +
          "counted as a failed round. Re-run `sparra build` to resume."
      );
      return "unavailable";
    }
  };
  const simCtx = (sim: RunSimulator | undefined): Ctx => (sim ? { ...ctx, config: sim.config } : ctx);
  const simArg = (sim: RunSimulator | undefined) =>
    sim ? { simulator: { name: sim.report.name, udid: sim.report.udid, ...(sim.report.touchstone?.lease ? { lease: true as const } : {}) } } : {};
  // Active wall-clock accounting starts at process entry — the idle gap since a prior process is
  // never counted. `foldElapsed` (below) folds each segment into the run + the active item.
  let segStart = d.now();
  banner("Phase C · AUTONOMOUS BUILD");
  const b = ctx.store.data;

  if (b.phase !== "frozen" && b.phase !== "build" && b.phase !== "done") {
    warn(`Build requires a frozen plan. Current phase: ${b.phase}. Run \`sparra freeze\` first.`);
    return { passed: 0, failed: 0, budgetExceeded: 0, blocked: 0, total: 0, runId: "" };
  }
  if (!exists(ctx.paths.frozenPlan) && !exists(ctx.paths.plan)) {
    warn("No plan found to build from.");
    return { passed: 0, failed: 0, budgetExceeded: 0, blocked: 0, total: 0, runId: "" };
  }

  // Surface prompt drift once at build start via the shared summarizer, so this note reads
  // identically to the role-runner / loop note (single source of truth). Only ACTIONABLE drift is
  // surfaced — a newer default (`stale`, adoptable) or a `conflict` — since the build reads the
  // local copies under .sparra/prompts/. Pure local edits are intentional and stay quiet.
  if (!opts.quiet) {
    const summary = summarizePromptDrift(await promptDrift(ctx.paths));
    if (summary.actionable && summary.line) info(`Note: ${summary.line}.`);
  }

  // Run id + workspace (resumable).
  if (opts.fresh || !b.build.runId) {
    b.build.runId = newRunId("build");
    b.build.traceSeq = 0;
    b.build.items = {};
    b.build.workspaceDir = undefined;
    // A fresh run must not inherit a prior run's interactive mode or a stale pause.
    b.build.step = undefined;
    b.build.paused = undefined;
    // Run wall-clock is per runId: a new run starts from zero (a resume keeps accumulating).
    b.build.runElapsedMs = 0;
  }
  // A prior run-cap stop is history once the build runs again (resume after raising the cap).
  b.build.runStop = undefined;

  // ── Active wall-clock accounting (`build.maxWallClockMinutesPer{Item,Run}`). Time is measured only
  // via the injectable `d.now`; each fold adds the segment since the last fold to the run total and
  // to the item in flight, then re-bases — so a provider-limit wait inside a segment COUNTS. ──
  let activeItem: ItemState | undefined;
  const foldElapsed = (): void => {
    const t = d.now();
    const delta = Number.isFinite(t - segStart) ? Math.max(0, t - segStart) : 0;
    segStart = t;
    b.build.runElapsedMs = (b.build.runElapsedMs ?? 0) + delta;
    if (activeItem) activeItem.elapsedMs = (activeItem.elapsedMs ?? 0) + delta;
  };
  // Single exit choke point after the runId exists: fold the segment accrued since the last fold
  // (idempotent — re-bases `segStart`, so a repeat fold adds only NEW time) and persist, THEN return.
  // Every post-runId `cmdBuild` return goes through here so no active time is left unsaved.
  const finish = async (result: BuildResult): Promise<BuildResult> => {
    foldElapsed();
    if (b.build.runStop) b.build.runStop.elapsedMs = b.build.runElapsedMs ?? 0;
    await ctx.store.save();
    return result;
  };
  // Switch which item accrues elapsed time (undefined = between items: run time only).
  const setActiveItem = (st: ItemState | undefined): void => {
    foldElapsed();
    activeItem = st;
  };
  const runId = b.build.runId!;
  const traceDir = ctx.paths.traceDir(runId);
  await ctx.store.transition("build", true);
  await d.ensureAutoProbed(ctx);

  if (!b.build.workspaceDir) {
    if (opts.workspaceOverride) {
      b.build.workspaceDir = opts.workspaceOverride;
      b.build.workspaceNote = `isolated workspace ${path.relative(ctx.root, opts.workspaceOverride)}`;
    } else {
      // Opt-in (`git.pullBeforeWork`): ff-only sync the current branch with its upstream BEFORE
      // cutting the fresh worktree/branch, so a stale local clone doesn't silently build on stale
      // code. Non-fatal — a failed pull never blocks workspace creation.
      if (ctx.config.git.pullBeforeWork) {
        const pull = d.pullUpstream(ctx.root);
        detail(`upstream pull: ${pull.note}`);
      }
      const ws = d.prepareWorkspace(ctx.root, ctx.config.git.strategy, ctx.config.git.branchPrefix, runId);
      b.build.workspaceDir = ws.dir;
      b.build.branch = ws.branch;
      b.build.workspaceNote = ws.note;
    }
    // Provision the repo's deps into the isolated worktree so the generator's verify commands and
    // the evaluator's `npm test` can run there. Gated to the worktree boundary (NOT `b.build.branch`,
    // which a workspace override never sets) — an in-place run already has the deps. Non-fatal.
    // Deliberately NOT gated on `provisionDeps.enabled`: that knob gates only the dep-dir copy
    // inside, while submodule init (`provisionDeps.submodules`) still runs on the worktree.
    if (b.build.workspaceDir !== ctx.root) {
      d.provisionWorkspaceDeps(ctx.root, b.build.workspaceDir!, ctx.config.git.provisionDeps);
      // SwiftPM dep-prewarm (network available NOW): resolve a Swift package's deps into the durable
      // worktree-local SwiftPM cache the generator/evaluator/contract sessions consume, so a later
      // OFFLINE `swift build`/`swift test` in the worktree runs as-shipped. No-op off-knob / non-Swift.
      d.prewarmSwiftPackages(ctx.root, b.build.workspaceDir!, ctx.config.git.provisionDeps);
    }
    await ctx.store.save();
  }
  const workspaceDir = b.build.workspaceDir!;
  info(`run: ${runId}`);
  detail(`workspace: ${b.build.workspaceNote}`);
  detail(`exercise mechanism: ${ctx.config.exercise.mechanism} · deviation: ${ctx.store.data.mode}/${ctx.config.deviation.strictness}`);

  // Warn on the classic "I re-froze but build did nothing" trap: the frozen plan changed,
  // but the run isn't being re-decomposed, so the old (already-passed) items are reused.
  const planText = (await readText(ctx.paths.frozenPlan)) ?? (await readText(ctx.paths.plan)) ?? "";
  const planHash = createHash("sha1").update(planText).digest("hex").slice(0, 12);
  if (!opts.fresh && exists(ctx.paths.workitemsFile) && b.build.lastBuiltPlanHash && b.build.lastBuiltPlanHash !== planHash) {
    warn("The frozen plan changed since these work items were decomposed.");
    info("Re-run with `sparra build --fresh` to rebuild from the new plan, or `sparra new` to start a fresh cycle. (Continuing with the existing items for now.)");
  }

  // Decompose (idempotent).
  const allItems = await d.decompose(ctx, traceDir, opts.fresh, workspaceDir);
  b.build.lastBuiltPlanHash = planHash;
  await ctx.store.save();
  if (allItems.length === 0) {
    await ctx.store.transition("done", true);
    return finish({ passed: 0, failed: 0, budgetExceeded: 0, blocked: 0, total: 0, runId });
  }
  // Dependency order: run items topologically (ties keep decomposer order). `decompose` already
  // validated + warned on the graph; re-validating here is silent and only guarantees an acyclic,
  // dangling-free graph even for an injected/hand-built item list. `--only` filters that order.
  const graph = validateDepGraph(allItems);
  const byId = new Map(graph.items.map((it) => [it.id, it] as const));
  const ordered = graph.order.map((id) => byId.get(id)!);
  const items = opts.only ? ordered.filter((i) => i.id === opts.only) : ordered;

  // A single interactive pause is in flight at a time. Refuse a `--only` that would skip it
  // (which would orphan or overwrite the pause); resume the paused item first, or start fresh.
  if (b.build.paused && opts.only && opts.only !== b.build.paused.itemId) {
    warn(
      `Item ${b.build.paused.itemId} is paused at an interactive checkpoint — resume it first ` +
        `(\`sparra build\` without --only) or restart with \`sparra build --fresh\`.`
    );
    return finish({ passed: 0, failed: 0, budgetExceeded: 0, blocked: 0, total: 0, runId });
  }

  const nextSeq = () => {
    b.build.traceSeq = (b.build.traceSeq ?? 0) + 1;
    return b.build.traceSeq;
  };

  let totalCost = 0;
  const cap = ctx.config.build.maxBudgetUsdPerItem; // 0 = unlimited (opt-out)
  const tokenCap = ctx.config.build.maxTokensPerItem; // 0 = unlimited (opt-out)
  const overBudget = (s: ItemState) => budgetExceeded(cap, s.costUsd ?? 0) || tokensExceeded(tokenCap, s.tokensUsed ?? 0);
  const stamp = () => new Date().toISOString();
  const memoryCfg = normalizeMemoryConfig(ctx.config.memory);
  const effectiveTokenCapName = (): string =>
    tokenCap > 0 ? `build.maxTokensPerItem (${tokenCap} tokens)` : "no token cap (build.maxTokensPerItem=0)";
  // ── Run-level + wall-clock caps. ONE check = the per-item USD/token guard ∪ item wall-clock ∪ run
  // USD ∪ run wall-clock (priority in that order for the halt reason). Every knob 0 = off. The run
  // spend is summed from PERSISTED item costs, so a resumed runId counts its prior spend. ──
  const runUsdCap = ctx.config.build.maxBudgetUsdPerRun ?? 0;
  const itemWallCap = ctx.config.build.maxWallClockMinutesPerItem ?? 0;
  const runWallCap = ctx.config.build.maxWallClockMinutesPerRun ?? 0;
  type ItemTrip = { kind: "budget" | "wall" };
  type RunTrip = { cap: RunCapKnob; capValue: number };
  const currentRunSpend = (): number => runSpendUsd(Object.values(b.build.items));
  const capTrips = (s: ItemState): { item?: ItemTrip; run?: RunTrip } => {
    const item: ItemTrip | undefined = overBudget(s)
      ? { kind: "budget" }
      : wallClockExceeded(itemWallCap, s.elapsedMs ?? 0)
      ? { kind: "wall" }
      : undefined;
    const run: RunTrip | undefined = runBudgetExceeded(runUsdCap, currentRunSpend())
      ? { cap: "build.maxBudgetUsdPerRun", capValue: runUsdCap }
      : wallClockExceeded(runWallCap, b.build.runElapsedMs ?? 0)
      ? { cap: "build.maxWallClockMinutesPerRun", capValue: runWallCap }
      : undefined;
    return { item, run };
  };
  const runCapDesc = (t: RunTrip): string => (t.cap === "build.maxBudgetUsdPerRun" ? `${t.cap} $${t.capValue}` : `${t.cap} ${t.capValue}`);
  // The tripped cap: what crossed (`which`) + the config KNOB and its configured value (`capDesc`).
  const describeTrip = (s: ItemState, trip: ItemTrip | RunTrip): { which: string; capDesc: string } => {
    if ("cap" in trip) {
      const capDesc = runCapDesc(trip);
      return trip.cap === "build.maxBudgetUsdPerRun"
        ? { which: `run spend $${currentRunSpend().toFixed(3)} ≥ ${capDesc}`, capDesc }
        : { which: `run active wall-clock ${formatMinutes(b.build.runElapsedMs ?? 0)} ≥ ${capDesc} min`, capDesc };
    }
    if (trip.kind === "wall") {
      const capDesc = `build.maxWallClockMinutesPerItem ${itemWallCap}`;
      return { which: `item active wall-clock ${formatMinutes(s.elapsedMs ?? 0)} ≥ ${capDesc} min`, capDesc };
    }
    // The per-item USD/token guard (which one bound, in priority order).
    if (tokensExceeded(tokenCap, s.tokensUsed ?? 0)) {
      return { which: `${s.tokensUsed} tokens ≥ cap ${tokenCap}`, capDesc: `build.maxTokensPerItem ${tokenCap}` };
    }
    return { which: `$${(s.costUsd ?? 0).toFixed(3)} ≥ cap $${cap}`, capDesc: `build.maxBudgetUsdPerItem $${cap.toFixed(2)}` };
  };

  // Set once a RUN cap trips: the in-flight item is terminalized (or, post-accept, stays passed), the
  // item loop breaks before any interactive pause or the next item, and the run stops resumably.
  let runCapped = false;
  const recordRunStop = async (
    trip: RunTrip,
    itemId: string,
    haltedItemStatus: RunStop["haltedItemStatus"],
    haltedAt: string
  ): Promise<void> => {
    runCapped = true;
    b.build.runStop = {
      cap: trip.cap,
      capValue: trip.capValue,
      haltedItem: itemId,
      haltedItemStatus,
      haltedAt,
      spentUsd: currentRunSpend(),
      elapsedMs: b.build.runElapsedMs ?? 0,
      at: stamp(),
    };
    warn(`run cap ${runCapDesc(trip)} crossed (during ${haltedAt} of ${itemId}) — stopping the run; untouched items stay pending.`);
    await ctx.store.save();
  };

  const warnZeroCostUsdIneffective = (itemId: string, s: ItemState): void => {
    if (cap <= 0 || (s.tokensUsed ?? 0) <= 0 || (s.costUsd ?? 0) > 0) return;
    warn(
      `${itemId}: USD cap did not bind because reported cost was zero or unknown; effective token bound: ${effectiveTokenCapName()}.`
    );
  };

  // Artifact state for a terminal non-pass stop report. A non-pass build item is NEVER committed
  // (only an accepted item commits), so `committed` is a truthful `false`. Whether the working tree
  // holds uncommitted WIP is `unknown` — the terminal path deliberately does NOT run `git status`, so
  // we never CLAIM a cleanliness we didn't verify (explicit unknown over a guess). Location is the
  // isolated worktree/branch (relative to root) when building isolated, else in-place.
  const buildArtifact = (): StopReportInput["artifact"] => {
    const isolated = !!b.build.workspaceDir && b.build.workspaceDir !== ctx.root;
    return {
      ...(isolated
        ? { worktree: path.relative(ctx.root, b.build.workspaceDir!) || b.build.workspaceDir! }
        : {}),
      ...(b.build.branch ? { branch: b.build.branch } : {}),
      committed: false,
      uncommitted: "unknown",
    };
  };

  // Write a best-effort structured stop report for a terminal non-pass item + name it in the log.
  // Content is sourced ONLY from harness-owned redacted state (best score/round, spend counters, and
  // the latest verdict's already-redacted blocking/evidence) — never raw evaluator output or holdout.
  const writeBuildStop = async (
    st: ItemState,
    item: WorkItem,
    args: { outcome: string; reason: string; nextAction: string; workspace?: { round: MaybeNumber; note?: string } },
  ): Promise<void> => {
    const input: StopReportInput = {
      scope: "build",
      id: item.id,
      outcome: args.outcome,
      reason: args.reason,
      bestScore: st.bestScore ?? "unknown",
      bestRound: st.bestRound ?? "unknown",
      // Which round's code the tree holds now (the ratchet may have restored an earlier round);
      // without a ratchet outcome it is the last round run.
      workspaceRound: args.workspace?.round ?? st.round ?? "unknown",
      ...(args.workspace?.note ? { workspaceNote: args.workspace.note } : {}),
      rounds: st.round ?? 0,
      pivots: st.pivots ?? 0,
      costUsd: st.costUsd ?? "unknown",
      tokensUsed: st.tokensUsed ?? "unknown",
      artifact: buildArtifact(),
      blocking: st.lastVerdict?.blocking ?? [],
      failedAssertions: st.lastVerdict?.failedAssertions ?? [],
      verdictPath: st.lastVerdict?.verdictPath ?? false,
      nextAction: args.nextAction,
    };
    const res = await d.writeStopReport({ filePath: ctx.paths.stopReportFile(runId, item.id), input, warn });
    if (res.written) warn(`${item.id}: stop report → ${res.path}`);
  };

  // ── Best-round ratchet (`build.roundSnapshots`; build/snapshot.ts + build/bestRound.ts). Every
  // evaluated round is snapshotted to `refs/sparra/snapshots/<runId>/<itemId>/r<N>` (HEAD/branch/
  // index/worktree untouched); a terminal non-pass (rounds exhausted / budget halt) restores the
  // BEST round's snapshot when the tree doesn't already hold it. Snapshot/restore failures never fail
  // the item — they warn and are recorded truthfully (ledger + stop report). Holdout files are never
  // captured into (or touched by) a snapshot. ──
  const ratchetOn = ctx.config.build.roundSnapshots;
  const holdoutPaths = [ctx.paths.holdout, ctx.paths.frozenHoldout];
  const snapshotWarned = new Set<string>();

  const snapshotEvaluatedRound = async (st: ItemState, item: WorkItem, verdict: Verdict): Promise<void> => {
    if (!ratchetOn) return;
    let res: SnapshotResult;
    try {
      res = d.snapshotRound({ workspaceDir, runId, itemId: item.id, round: st.round, exclude: holdoutPaths });
    } catch (e) {
      res = { ok: false, reason: (e as Error).message };
    }
    if (!res.ok) {
      const key = `${item.id}\0${res.reason}`;
      if (!snapshotWarned.has(key)) {
        snapshotWarned.add(key);
        warn(`${item.id}: round ${st.round} workspace snapshot failed (the round continues; it can't be restored later): ${res.reason}`);
      }
    }
    const ratchet = (st.ratchet ??= { rounds: [], treeRound: null });
    ratchet.rounds = ratchet.rounds.filter((r) => r.round !== st.round);
    ratchet.rounds.push({ ...roundOutcomeFromVerdict(st.round, verdict), ref: res.ok ? res.ref : null });
    ratchet.treeRound = st.round;
    await ctx.store.save();
  };

  // A generation (or pivot reset) replaced the tree's evaluated content with not-yet-evaluated output.
  const markTreeUnevaluated = (st: ItemState): void => {
    if (st.ratchet) st.ratchet.treeRound = null;
  };

  /** The ledger `snapshotRef` for a round: the ref, null when none (absent field when the knob is off). */
  const snapshotRefFor = (st: ItemState, round: number): { snapshotRef?: string | null } =>
    ratchetOn ? { snapshotRef: st.ratchet?.rounds.find((r) => r.round === round)?.ref ?? null } : {};

  // Terminal non-pass: pick the best evaluated round and restore its snapshot when the tree doesn't
  // already hold it. Returns the ledger outcome + which round the workspace holds afterwards.
  const settleWorkspace = async (
    st: ItemState,
    item: WorkItem,
  ): Promise<{ restore?: WorkspaceRestore; workspace: { round: MaybeNumber; note?: string } }> => {
    if (!ratchetOn) return { workspace: { round: st.round } };
    const ratchet = (st.ratchet ??= { rounds: [], treeRound: null });
    const holdsUnevaluated = ratchet.treeRound === null;
    let restore: WorkspaceRestore;
    let workspace: { round: MaybeNumber; note?: string };
    // Eligible: rounds with a snapshot, plus the round the tree already holds (no restore needed).
    const best = selectBestRound(ratchet.rounds.filter((r) => r.ref !== null || r.round === ratchet.treeRound));
    if (!best) {
      const reason = ratchet.rounds.length ? "no snapshot of any evaluated round" : "no evaluated round";
      restore = { kind: "none", round: null, reason };
      workspace = { round: st.round, note: `unevaluated — ${reason} to restore` };
    } else if (best.round === ratchet.treeRound) {
      restore = { kind: "none", round: best.round };
      workspace = { round: best.round, note: "best evaluated round; no restore needed" };
    } else {
      const ref = ratchet.rounds.find((r) => r.round === best.round)!.ref!;
      const held = holdsUnevaluated ? "unevaluated output; " : "";
      try {
        const rr = d.restoreSnapshot({
          workspaceDir,
          persistedWorkspaceDir: b.build.workspaceDir,
          recordedBranch: b.build.branch,
          branchPrefix: ctx.config.git.branchPrefix, // ownership gate — never restore onto a non-Sparra branch
          ref,
          exclude: holdoutPaths,
        });
        if (rr.restored) {
          ratchet.treeRound = best.round;
          restore = { kind: "restored", round: best.round, ref };
          workspace = { round: best.round, note: `best round, restored from ${ref}` };
          info(`${item.id}: workspace restored to its best round (r${best.round}) from ${ref}.`);
        } else {
          restore = { kind: "refused", round: best.round, reason: rr.reason };
          workspace = { round: st.round, note: `${held}best round ${best.round} NOT restored — restore refused: ${rr.reason}` };
          detail(`${item.id}: best round r${best.round} not restored (${rr.reason}); inspect it with \`git show ${ref}\`.`);
        }
      } catch (e) {
        const reason = (e as Error).message.slice(0, 300);
        ratchet.treeRound = null; // state unknown after a failed restore — never claim a round
        restore = { kind: "failed", round: best.round, reason };
        workspace = { round: st.round, note: `restore failed (target round ${best.round}; the tree may be PARTIALLY restored): ${reason}` };
        warn(
          `${item.id}: restore of best round r${best.round} FAILED — the workspace may be partially restored; recover with \`git restore\`/\`git clean\` or re-run the restore from ${ref}: ${reason}`
        );
      }
    }
    ratchet.restore = restore;
    await ctx.store.save();
    return { restore, workspace };
  };

  // An accepted item that was ACTUALLY committed no longer needs its round snapshots.
  const pruneItemSnapshots = (st: ItemState, item: WorkItem): void => {
    if (!st.ratchet?.rounds.some((r) => r.ref)) return;
    try {
      const pr = d.pruneSnapshotRefs(workspaceDir, { runId, itemId: item.id });
      if (!pr.ok) warn(`${item.id}: could not prune round snapshot refs (\`sparra clean --yes\` removes them later): ${pr.reason}`);
    } catch (e) {
      warn(`${item.id}: could not prune round snapshot refs (\`sparra clean --yes\` removes them later): ${(e as Error).message}`);
    }
  };

  // Auto-restart / fallback state (the "heartbeat"). limitedUntil tracks which backends are in
  // a limit window; it survives a process restart via b.build.limitedRoles.
  const ar = ctx.config.build.autoRestart;
  let restarts = b.build.restarts ?? 0;
  let stopRun = false;
  let notStartedStop = false; // stopRun because a session never started — the pause banner must not blame a limit
  const limitedUntil = new Map<string, number>(Object.entries(b.build.limitedRoles ?? {}));
  const persistLimits = () => {
    b.build.limitedRoles = Object.fromEntries(limitedUntil);
  };

  // Interactive checkpoints (`sparra build --step=contract,round`). Empty set = fully
  // autonomous: every interactive branch below is skipped, so behavior is unchanged.
  const steps = new Set<Step>(opts.step ?? b.build.step ?? []);
  if (opts.step) {
    b.build.step = [...steps];
    await ctx.store.save();
  }
  let pausedRun = false;
  let humanStop = false; // an `item`-gate "stop" decision ended this run cleanly (resumable)

  // A holdout-free summary of the change about to be committed (file paths only), for the
  // commit checkpoint's pause.md. Never reads holdout content — the holdout file itself is
  // excluded from the listing (it's evaluator-only machinery).
  const commitPlanText = (): string => {
    const holdoutRel = [ctx.paths.holdout, ctx.paths.frozenHoldout]
      .map((p) => path.relative(workspaceDir, p))
      .filter((p) => p && !p.startsWith(".."));
    // Mirrors `commitItem`'s exclusions: never the holdout, never a `.sparra/` control file.
    const { commit: files, control } = partitionControlPaths(
      changedFiles(workspaceDir)
        .map((p) => path.relative(workspaceDir, p))
        .filter((f) => !holdoutRel.includes(f))
    );
    const cap = 50;
    const shown = files.slice(0, cap).map((f) => `- ${f}`);
    if (files.length > cap) shown.push(`- …(+${files.length - cap} more)`);
    if (control.length) shown.push(`- (left uncommitted — Sparra control files: ${control.join(", ")})`);
    return shown.join("\n");
  };

  // ── Interactive: ITEM gate. Pause before advancing to the NEXT item (never after the last
  // item in this run). Returns true when a pause was written (caller sets pausedRun + breaks). ──
  const maybeItemGate = async (it: WorkItem, st: ItemState): Promise<boolean> => {
    if (!steps.has("item")) return false;
    const idx = items.findIndex((i) => i.id === it.id);
    if (idx < 0 || idx >= items.length - 1) return false; // not found, or the last item → no pause
    await writeItemPause(ctx, { runId, itemId: it.id, itemTitle: it.title, status: st.status, holdoutText: await readHoldout(ctx) });
    b.build.paused = { kind: "item", itemId: it.id, round: st.round };
    await ctx.store.save();
    info(`${it.id}: paused after the item (${st.status}) — decide in ${pauseDirRel(ctx, runId, it.id)}/decision.json, then \`sparra build\`.`);
    return true;
  };

  // The ONE build-loop learning writer: every item learning goes through here so its record in
  // memory.jsonl carries the item's `relevantPaths` and id-only provenance (run, round, and the
  // round's repo-relative verdict path once that round was evaluated). Call sites keep their own
  // kind/detail; nothing verdict- or holdout-derived is added beyond those already-redacted strings.
  const appendItemLearning = (st: ItemState, item: WorkItem, l: Learning): Promise<void> => {
    const evaluated = st.lastVerdict?.round === st.round && st.lastVerdict.verdictPath ? path.relative(ctx.root, st.lastVerdict.verdictPath) : "";
    const verdictPath = evaluated && !evaluated.startsWith("..") && !path.isAbsolute(evaluated) ? evaluated : undefined;
    return d.appendLearning(ctx.paths, {
      ...l,
      ...(item.relevantPaths?.length ? { paths: [...item.relevantPaths] } : {}),
      provenance: { runId, round: st.round, ...(verdictPath ? { verdictPath } : {}) },
    });
  };

  // Config-gated (`build.distillTechnique`) terminal step: distill ONE transferable technique from
  // the item's durable round history and append it as a MARKED, holdout-redacted `note` — never the
  // score. Deterministic (no model). Dedup keys on the technique marker in memory.md (NOT the `note`
  // kind, which collides with the abandonment/blocked/escalation notes), so it runs EXACTLY ONCE per
  // item terminal even across a crash/resume or an autonomous failed-item retry. Best-effort: a
  // failure here never blocks acceptance or terminalization (appendLearning already swallows its own).
  const maybeDistillTechnique = async (
    st: ItemState,
    item: WorkItem,
    status: "passed" | "failed"
  ): Promise<void> => {
    if (!ctx.config.build.distillTechnique) return;
    try {
      if (await hasTechniqueNote(ctx.paths, item.id)) return;
      const detail = distillTechnique({ item: item.id, status, lastReport: st.lastReport, attempts: st.attempts });
      if (!detail) return;
      const redacted = redactHoldout(detail, await readHoldout(ctx));
      await appendItemLearning(st, item, { item: item.id, kind: "note", detail: redacted, at: stamp() });
    } catch {
      // memory is best-effort; a distillation hiccup must never break the build.
    }
  };

  // The "passed" memory line for an autonomously-accepted item, reconstructable from durable
  // state alone — so a resume that finishes a crashed/deferred acceptance records the same
  // learning the inline accept would have (a commit-gate / crash defers the memory step to a
  // later run where the round verdict is no longer in scope). `overrideReason` is durable, so
  // a human override keeps its wording across a resume too.
  const passedDetail = (st: ItemState): string =>
    st.overrideReason
      ? `human-accepted round ${st.round} OVERRIDING evaluator (score ${st.lastScore ?? 0}): ${st.overrideReason}`
      : `accepted in round ${st.round} (score ${st.lastScore ?? 0}); $${(st.costUsd ?? 0).toFixed(3)} spent${st.pivots ? `, ${st.pivots} pivot(s)` : ""}.`;

  // True once every acceptance side effect has been resolved for a passed item.
  const acceptanceComplete = (a: NonNullable<ItemState["acceptance"]>): boolean =>
    !!a.reconciled && !!a.committed && !!a.memoryAppended;

  // ── Idempotent acceptance finisher. The SINGLE path both accept routes funnel through, so a
  // process kill anywhere between "mark passed" and the reconcile/commit/memory side effects can
  // neither LOSE nor DOUBLE them. Each step is guarded by its durable sub-state flag and
  // persisted the instant the flag flips, so a resume re-drives only the unfinished steps.
  //   "done"       → all side effects resolved
  //   "paused"     → parked at the commit gate (caller sets pausedRun + breaks; resume finishes it)
  //   "run-capped" → a RUN cap tripped at a post-accept checkpoint: the item stays passed with its
  //                  completed step flags, NO pause is written; the caller must skip the item gate
  //                  and break the item loop (a resume re-drives only the unfinished steps) ──
  // Post-accept cap checkpoint (after each cost/time-producing acceptance step, BEFORE the next one
  // and before any commit-gate pause). An ITEM cap here never un-accepts: it is recorded (warn + one
  // memory note) and acceptance continues. A RUN cap stops the run → true.
  const postAcceptNoted = new Set<string>();
  const postAcceptCheck = async (st: ItemState, item: WorkItem, phase: string): Promise<boolean> => {
    foldElapsed();
    await ctx.store.save();
    const trips = capTrips(st);
    if (trips.item && !postAcceptNoted.has(item.id)) {
      postAcceptNoted.add(item.id);
      const { capDesc } = describeTrip(st, trips.item);
      warn(`${item.id}: ${capDesc} crossed during post-accept (${phase}) — already accepted, stays passed.`);
      await appendItemLearning(st, item, {
        item: item.id,
        kind: "note",
        detail: `${capDesc} crossed during post-accept (${phase}) — already accepted, stays passed ($${(st.costUsd ?? 0).toFixed(3)}, ${formatMinutes(st.elapsedMs ?? 0)} active).`,
        at: stamp(),
      });
    }
    if (trips.run) {
      await recordRunStop(trips.run, item.id, "passed", phase);
      return true;
    }
    return false;
  };

  // A session the backend refused to start (`sessionNotStarted`: pre-spend, nothing ran) is an
  // INFRASTRUCTURE stop exactly like an idle stop — never a verdict, a failed round, a pivot, an
  // escalation or a fallback. Callers give the round back (where there is one), save, and stop the
  // run resumably; this is the ONE warning, and it carries the backend's reason.
  const warnNotStarted = (label: string, sns: SessionNotStarted): void => {
    notStartedStop = true;
    warn(
      `${label}: session was not started (${sns.reason}) — an infrastructure stop, not graded and not counted as a failed round. ` +
        `Re-run \`sparra build\` to resume.`
    );
  };

  const finishAcceptance = async (
    st: ItemState,
    item: WorkItem,
    deviations: Deviation[],
    opts: { overrideReason?: string; memoryDetail?: string } = {}
  ): Promise<"done" | "paused" | "run-capped" | "stopped"> => {
    // Mark passed + open the acceptance ledger ATOMICALLY: a crash anywhere after this save is
    // recoverable (status="passed" with an incomplete ledger drives the top-of-loop resume).
    if (st.status !== "passed" || !st.acceptance) {
      st.status = "passed";
      st.acceptance ??= {};
      // Persist the deviations BEFORE opening acceptance: crash-recovery at the top of the loop
      // re-drives the finisher with `st.lastDeviations`, so without this a recovered accept would
      // reconcile/commit with LOST deviation context. (On a re-entry — status already passed with
      // a ledger — this block is skipped, so the stored deviations are never clobbered.)
      st.lastDeviations = deviations;
      if (opts.overrideReason) st.overrideReason = opts.overrideReason;
      await ctx.store.save();
    }
    const acc = st.acceptance!;

    // 1) reconcile (exactly once).
    if (!acc.reconciled) {
      const rec = await d.reconcilePlan(ctx, item, deviations, traceDir, nextSeq());
      // A reconciler the backend refused to start did NOT reconcile: leave the ledger step open (no
      // commit, no memory yet) and stop resumably — the crash-recovery resume re-drives the finisher.
      if (rec?.sessionNotStarted) {
        warnNotStarted(`${item.id} reconcile`, rec.sessionNotStarted);
        return "stopped";
      }
      acc.reconciled = true;
      await ctx.store.save();
    }
    // Checked even when reconcile already ran in an earlier process, so a resume that re-enters with
    // a run cap still exhausted stops here — never at the commit gate below.
    if (await postAcceptCheck(st, item, "post-accept:reconcile")) return "run-capped";

    // 1.5) measure — OPTIONAL, config-gated, exactly once (guarded by `!acc.measured`), positioned
    //      AFTER reconcile and BEFORE the commit. NON-BLOCKING by design: it never changes `status`
    //      and never prevents the commit — a regression is a SIGNAL (artifact + memory line + reflect
    //      feed), not a gate. Runs the command with cwd = the WORKTREE holding the accepted artifact
    //      (`workspaceDir`); the baseline lives under the MAIN repo `.sparra` so it survives worktree
    //      teardown (see build/measure.ts). `measured` is NOT in `acceptanceComplete` (a disabled
    //      project must still complete acceptance), and is persisted the instant it flips.
    if (!acc.measured && ctx.config.measure.enabled && ctx.config.measure.command) {
      try {
        const mr = await d.measureAccepted(ctx, workspaceDir);
        const summary = renderMeasureLearning(mr);
        await appendItemLearning(st, item, { item: item.id, kind: "measure", detail: summary, at: stamp() });
        if (mr.regressions.length) {
          warn(
            `${item.id}: measure flagged ${mr.regressions.length} regression(s) — SIGNAL only, commit proceeds` +
              (mr.reportPath ? ` (report: ${path.relative(ctx.root, mr.reportPath)})` : "") + "."
          );
        } else {
          detail(`${item.id}: ${summary}`);
        }
      } catch (e) {
        // Measure is a signal; a failure here must never block the commit or reopen the item.
        warn(`${item.id}: measure step errored (non-fatal, commit proceeds): ${(e as Error).message}`);
      }
      acc.measured = true;
      await ctx.store.save();
      if (await postAcceptCheck(st, item, "post-accept:measure")) return "run-capped";
    }

    // 2) commit — resolved exactly once (committed | human-skipped | N/A).
    if (!acc.committed) {
      const autoCommit = ctx.config.git.autoCommit && !!b.build.branch;
      const gate = steps.has("commit") && autoCommit;
      const parked = b.build.paused?.itemId === item.id && b.build.paused.kind === "commit";
      if (gate && !parked) {
        // Item A's commit gate: accepted (passed) but defer the commit to the human. Stash the
        // deviations so the resume can build the commit; leave `committed` unset (not resolved).
        st.lastDeviations = deviations;
        await writeCommitPause(ctx, { runId, itemId: item.id, itemTitle: item.title, planText: commitPlanText(), holdoutText: await readHoldout(ctx) });
        b.build.paused = { kind: "commit", itemId: item.id, round: st.round };
        await ctx.store.save();
        return "paused";
      }
      // Resolve: gate off → commit (when autoCommit); gate on → honour the human's commit/skip.
      const decision = parked ? await readCommitDecision(ctx, runId, item.id) : "commit";
      const commitRuns = decision === "commit" && autoCommit;
      if (commitRuns) {
        const cr = await d.commitItem(ctx, { item, deviations, runId, workspaceDir, traceDir, traceSeq: nextSeq() });
        detail(cr.commits ? `committed ${item.id} (${cr.commits} commit${cr.commits > 1 ? "s" : ""}) → ${b.build.branch}` : `commit skipped (${item.id})`);
        // Ratchet cleanup ONLY after an actual commit — an uncommitted/skipped accept keeps its
        // snapshots (the refs are then removed by `sparra clean --yes` / `finish --teardown`).
        if (cr.commits > 0) pruneItemSnapshots(st, item);
      } else if (parked) {
        detail(`${item.id}: commit skipped by human (item stays passed).`);
      }
      if (parked) b.build.paused = undefined;
      // Flag-AFTER-effect (deliberate): `committed` is saved only once commitItem has returned.
      // Setting it BEFORE the commit would risk LOSING the commit on a crash (worse than a re-run).
      // The cost is that a kill in the post-commit / pre-save window resumes here and re-invokes
      // commitItem — but that is a NO-OP: the change was committed on the pre-crash attempt, so the
      // working tree is clean and commitItem finds nothing to stage (returns `{ commits: 0 }`). The
      // NET effect across the crash is therefore exactly one commit object, never two.
      acc.committed = true;
      await ctx.store.save();
      if (commitRuns && (await postAcceptCheck(st, item, "post-accept:commit"))) return "run-capped";
    }

    // 3) memory (exactly once). The flag alone can't guarantee this: a crash AFTER the append but
    // BEFORE the flag saves would re-append on resume (appendLearning is append-only). So dedup on
    // the durable artifact — skip if a `passed` line for this item already exists — which holds
    // even when the flag-save was lost.
    if (!acc.memoryAppended) {
      if (!(await hasLearning(ctx.paths, item.id, "passed"))) {
        await appendItemLearning(st, item, { item: item.id, kind: "passed", detail: opts.memoryDetail ?? passedDetail(st), at: stamp() });
      }
      // Alongside the `passed` line: the config-gated transferable technique (own marker-based dedup).
      await maybeDistillTechnique(st, item, "passed");
      acc.memoryAppended = true;
      await ctx.store.save();
    }
    return "done";
  };

  // Accept an item on a human decision (--step mode): drive the idempotent finisher (reconcile →
  // commit → memory). Mirrors the autonomous accept minus the review gate — the human IS the gate
  // here. Returns "commit-paused" when the commit gate deferred the commit, or "run-capped" when a run
  // cap tripped during post-accept work (either way the caller must break, without the item gate).
  const acceptItem = async (
    st: ItemState,
    item: WorkItem,
    deviations: Deviation[],
    overrideReason?: string
  ): Promise<"done" | "commit-paused" | "run-capped" | "stopped"> => {
    const memoryDetail = overrideReason
      ? `human-accepted round ${st.round} OVERRIDING evaluator (score ${st.lastScore ?? 0}): ${overrideReason}`
      : `human-accepted round ${st.round} (score ${st.lastScore ?? 0}).`;
    const res = await finishAcceptance(st, item, deviations, { overrideReason, memoryDetail });
    ok(`${item.id} accepted by human${overrideReason ? " (override)" : ""} in round ${st.round}.`);
    if (res === "run-capped" || res === "stopped") return res;
    if (res === "paused") {
      info(`${item.id}: paused before commit — review ${pauseDirRel(ctx, runId, item.id)}/pause.md, then \`sparra build\`.`);
      return "commit-paused";
    }
    return "done";
  };

  // Called after every generator/evaluator session. On a provider rate/usage limit it either
  // switches to a fallback model or waits the window out, then asks the caller to redo the round.
  // An auth limit only waits and retries on the SAME backend (never the fallback).
  //   "none"  → no limit (or auto-restart off): proceed normally
  //   "retry" → handled (fell back, or waited): redo this round (role is re-picked at the top)
  //   "halt"  → out of restarts: stop the run cleanly (resume later with `sparra build`)
  const onLimit = async (
    st: ItemState,
    roleUsed: RoleConfig,
    hit: LimitHit | undefined,
    label: string
  ): Promise<"none" | "retry" | "halt"> => {
    if (!hit || !ar.enabled) return "none";
    const key = backendKey(roleUsed);
    const until = hit.resetAt ?? Date.now() + AUTO_RESTART_POLL_SEC * 1000;
    // An auth failure is not a limit WINDOW and never a reason to switch backends (an expired login
    // doesn't fix itself; a fallback model would hide it). So the backend isn't marked limited —
    // which would make `pickRole` choose the fallback next round — and only the same-backend
    // wait-and-retry below applies.
    const auth = hit.kind === "auth";
    if (!auth) {
      limitedUntil.set(key, until);
      persistLimits();
    } else {
      warn(`${label}: ${key} failed authentication — not falling back; ${authRemediationHint(key)}.`);
    }
    st.round = Math.max(0, st.round - 1); // a limit isn't a failed attempt — give the round back

    // Prefer an immediate switch to an available fallback model over sleeping.
    if (!auth && hasAvailableFallback(roleUsed, limitedUntil, Date.now())) {
      warn(`${label}: ${key} hit a ${hit.kind} limit — switching to a fallback model.`);
      await ctx.store.save();
      return "retry";
    }
    // No fallback available → wait for the window to reopen (bounded by AUTO_RESTART_MAX_RESTARTS).
    if (restarts >= AUTO_RESTART_MAX_RESTARTS) {
      warn(`${label}: ${key} ${hit.kind} limit and the wait limit (${AUTO_RESTART_MAX_RESTARTS}) reached — stopping. Re-run \`sparra build\` to resume.`);
      return "halt";
    }
    b.build.restarts = ++restarts;
    b.build.waitingUntil = until;
    await ctx.store.save(); // checkpoint BEFORE sleeping: a kill mid-wait still resumes from disk
    await d.waitForLimit(hit, (m) => detail(m));
    limitedUntil.delete(key); // window assumed reopened after the wait
    b.build.waitingUntil = undefined;
    persistLimits();
    await ctx.store.save();
    return "retry";
  };

  for (const item of items) {
    setActiveItem(undefined); // close the previous item's elapsed segment (between items = run time only)
    const st = (b.build.items[item.id] ??= freshItemState());
    if (st.costUsd == null) st.costUsd = 0;
    if (st.tokensUsed == null) st.tokensUsed = 0;

    // ── Crash-recovery + commit-gate resume. Detected BEFORE the passed/abandoned/budget skip
    // below, because the item is already `passed` — skipping it would drop any acceptance side
    // effect that never ran. A passed item with an INCOMPLETE acceptance ledger (a kill between
    // "mark passed" and reconcile/commit/memory, OR a deferred commit gate) finishes the
    // remaining effects here via the idempotent finisher; each runs exactly once. (A legacy
    // passed item predating the ledger has no `acceptance` and is treated as already-finished.) ──
    if (st.status === "passed" && st.acceptance && !acceptanceComplete(st.acceptance)) {
      setActiveItem(st); // post-accept work counts toward the item's wall-clock too
      const res = await finishAcceptance(st, item, (st.lastDeviations ?? []) as Deviation[], { memoryDetail: passedDetail(st) });
      if (res === "paused") { pausedRun = true; break; } // still waiting on the commit gate
      if (res === "stopped") { stopRun = true; break; } // a finisher session was never started — resumable
      if (res === "run-capped") break; // a run cap outranks every interactive pause
      // The item is already passed — fall through to the item gate, then the passed-skip.
      if (await maybeItemGate(item, st)) { pausedRun = true; break; }
    }

    // ── Interactive: resume an ITEM pause. The item is already terminal; apply continue/stop. ──
    if (b.build.paused?.itemId === item.id && b.build.paused.kind === "item") {
      const decision = await readItemDecision(ctx, runId, item.id);
      b.build.paused = undefined;
      await ctx.store.save();
      if (decision === "stop") {
        info(`${item.id}: run stopped by human — \`sparra build\` resumes from the next item.`);
        humanStop = true;
        break;
      }
      // continue → fall through to the terminal-status skip, which advances to the next item.
    }

    // A FAILED item that exhausted its rounds is terminal under the ITEM gate: on resume it must
    // be advanced PAST (an item-gate "stop" then a later `sparra build` lands on the NEXT item),
    // never re-contracted/rebuilt. Scoped to `steps.has("item")` so the autonomous failed-item
    // retry-on-resume semantics are unchanged.
    const exhaustedFail = st.status === "failed" && st.round >= ctx.config.build.maxRoundsPerItem;
    if (
      st.status === "passed" ||
      st.status === "abandoned" ||
      st.status === "budget_exceeded" ||
      (steps.has("item") && exhaustedFail)
    ) {
      detail(`${item.id} already ${st.status} — skipping.`);
      continue;
    }

    // ── Dependency gate. Evaluated against the CURRENT statuses (items earlier in the topological
    // order have already run this pass), so a dependency that passed later unblocks a `blocked`
    // item. A dependency that ended non-passed blocks it: recorded as `blocked` and NOT attempted
    // (no spend on a missing foundation). `--only` is an explicit human override: it warns on any
    // unmet dependency and proceeds. An in-flight interactive pause of this item is resumed as-is. ──
    let unmetNote: string | undefined;
    if (b.build.paused?.itemId !== item.id) {
      const statusOf = (id: string) => b.build.items[id]?.status;
      const blockers = readiness(graph.items, statusOf).blocked.find((x) => x.id === item.id)?.blockedBy ?? [];
      if (blockers.length && !opts.only) {
        st.status = "blocked";
        st.blockedBy = blockers;
        await ctx.store.save();
        warn(`${item.id} blocked by ${blockers.map((id) => `${id} (${statusOf(id)})`).join(", ")} — dependency did not pass; not attempted.`);
        continue;
      }
      if (st.status === "blocked") {
        st.status = "pending";
        delete st.blockedBy;
        await ctx.store.save();
        if (!opts.only) info(`${item.id}: dependencies now passed — unblocked.`);
      }
      const unmet = item.dependsOn.filter((id) => statusOf(id) !== "passed");
      if (unmet.length) {
        unmetNote =
          `${item.id} has unmet dependencies (${unmet.map((id) => `${id}: ${statusOf(id) ?? "not run"}`).join(", ")})` +
          (opts.only ? " — --only is an explicit override; proceeding." : " — proceeding.");
      }
    }
    b.build.currentItem = item.id;
    // The item's elapsed segment starts HERE — before contract negotiation, so contract time counts.
    setActiveItem(st);

    // ── Attempt ledger (U1): the durable, append-only per-round record of what was tried, what it
    // scored, and what the loop decided AFTER grading — with reconstructable lineage (patch descends
    // from the prior round; a pivot opens a new descent line). Holdout-safe by construction: every
    // `reason` is built only from already-redacted Verdict fields / redacted feedback. Best-effort
    // telemetry (never a gate) persisted to `.sparra/runs/<runId>/<itemId>/attempts.jsonl`.
    const attemptLedgerFile = buildAttemptLedgerPath(ctx.paths, runId, item.id);
    let roundKind: AttemptKind = "initial";
    // `verdictPath` is absent for a round whose verdict file could not be written (`verdictWriteError`).
    let roundEval: { score: number; verdict: "pass" | "fail"; verdictPath?: string } | undefined;
    // The last round produced NO behavioral signal (exercise blocked OR every assertion un-run) — so a
    // terminal record is `terminal-inconclusive` (null verdict), not a behavioral `terminal-fail`.
    let lastRoundInconclusive = false;
    // Every record carries its round's ratchet snapshot ref (null when none; absent when the knob is off).
    const ledger = (input: AttemptInput) =>
      recordAttemptLedger(attemptLedgerFile, { ...snapshotRefFor(st, input.round), ...input });
    const ledgerEvaluated = (decision: AttemptInput["decision"], reason: string) =>
      ledger({
        round: st.round,
        kind: roundKind,
        decision,
        score: roundEval?.score ?? null,
        verdict: roundEval?.verdict ?? null,
        verdictPath: roundEval?.verdictPath ?? null,
        reason,
        cost: st.costUsd ?? null,
      });
    const ledgerUnevaluated = (decision: AttemptInput["decision"], reason: string) =>
      ledger({ round: st.round, kind: roundKind, decision, score: null, verdict: null, verdictPath: null, reason, cost: st.costUsd ?? null });

    step(`${item.id}: ${item.title}`);
    if (unmetNote) warn(unmetNote);

    // Prior cross-run learnings — read once per item, threaded into every role. `"recent"` (default)
    // is the most-recent memory.md text; `"relevant"` ranks memory.jsonl records by the item's paths.
    const priorLearnings =
      memoryCfg.retrieval === "relevant"
        ? renderLearnings(
            selectLearnings(await d.readRecords(ctx.paths), { item: item.id, paths: item.relevantPaths, tokenBudget: RELEVANT_TOKEN_BUDGET })
          )
        : await d.readMemory(ctx.paths);

    // Hybrid generation: items tagged `gen: "local"` route to the optional local generator
    // (e.g. a local LM Studio model) for trivially-simple/privacy-sensitive work; everything
    // else uses the main generator. Falls back with a warning if no local generator is set.
    const genRole =
      item.gen === "local" && ctx.config.roles.generatorLocal
        ? ctx.config.roles.generatorLocal
        : ctx.config.roles.generator;
    if (item.gen === "local" && !ctx.config.roles.generatorLocal) {
      warn(`${item.id} tagged gen:local but roles.generatorLocal is unset — using the main generator.`);
    } else if (genRole !== ctx.config.roles.generator) {
      detail(`${item.id} → local generator (${genRole.model}${genRole.baseUrl ? ` @ ${genRole.baseUrl}` : ""}).`);
    }

    // The ONE terminal handler for a cap halt — per-item USD/token/wall-clock AND run caps alike:
    // status budget_exceeded, memory line, best-round restore (U3 ratchet), ledger `budget-halt`, stop
    // report. `trip` names the cap that bound; only the reason / next-action text differ by cap.
    const haltOnBudget = async (phase: string, trip: ItemTrip | RunTrip = { kind: "budget" }): Promise<void> => {
      st.status = "budget_exceeded";
      await ctx.store.save();
      const { which, capDesc } = describeTrip(st, trip);
      warn(`${item.id} halted on budget: ${which} (during ${phase}).`);
      await appendItemLearning(st, item, {
        item: item.id,
        kind: "budget_exceeded",
        detail: `halted (${phase}) at ${which}; spent $${(st.costUsd ?? 0).toFixed(3)} / ${st.tokensUsed ?? 0} tokens; best score ${st.lastScore ?? 0} in ${st.round} round(s).`,
        at: stamp(),
      });
      // Best-round ratchet: restore the best evaluated round (every halt phase — a pre-evaluation halt
      // leaves unevaluated output in the tree, so even the last evaluated round is restored).
      const settled = await settleWorkspace(st, item);
      // Ledger the budget halt: a POST-evaluation halt carries this round's score/verdict (roundEval
      // set); a PRE-evaluation halt (halt after generation, before grading) carries null eval fields —
      // never fabricated. The terminal record (it carries `restore`) lands even when this round already has a continue/pivot record.
      await ledger({
        ...(settled.restore ? { restore: settled.restore } : {}),
        round: st.round,
        kind: roundKind,
        decision: "budget-halt",
        score: roundEval?.score ?? null,
        verdict: roundEval?.verdict ?? null,
        verdictPath: roundEval?.verdictPath ?? null,
        reason: `budget halt (${phase}): ${which}`,
        cost: st.costUsd ?? null,
      });
      const knob = capDesc.split(" ")[0];
      await writeBuildStop(st, item, {
        outcome: "budget_exceeded",
        reason: `${which} — crossed cap ${capDesc} (during ${phase})`,
        nextAction:
          "cap" in trip
            ? `Raise ${knob} (currently ${capDesc.slice(knob!.length + 1)}) and re-run \`sparra build\` — it resumes the untouched items; this item stays budget_exceeded on resume. Run stop summary (when written): ${path.relative(ctx.root, ctx.paths.runStopReportFile(runId))}.`
            : `Resume with a raised cap (${knob}), or split the item into smaller pieces.`,
        workspace: settled.workspace,
      });
    };

    // ── The single cap checkpoint, run after EVERY cost/time-producing operation regardless of its
    // outcome (a passing grade or clean review that crosses a cap halts, never accepts). Folds the
    // elapsed segment + persists first. An item cap halts only THIS item; a run cap
    // halts it through the same handler AND stops the run (`runCapped`). True → caller stops the item. ──
    const checkCaps = async (phase: string): Promise<boolean> => {
      foldElapsed();
      await ctx.store.save();
      const trips = capTrips(st);
      if (!trips.item && !trips.run) return false;
      await haltOnBudget(phase, trips.item ?? trips.run!);
      if (trips.run) await recordRunStop(trips.run, item.id, "budget_exceeded", phase);
      return true;
    };

    // 1) Negotiate the "done" contract.
    st.status = "contracting";
    await ctx.store.save();
    const contract = await d.negotiateContract(ctx, item, traceDir, nextSeq(), priorLearnings, workspaceDir, undefined, d.execVerifyCommand);
    // negotiateContract advanced the global seq via its own writes; bump our counter past it.
    b.build.traceSeq = (b.build.traceSeq ?? 0) + contract.tracesUsed;

    // Contract negotiation is a cap checkpoint (its wall time + any spend it recorded count) — BEFORE
    // the contract pause, so a tripped cap never parks the item at an interactive checkpoint.
    if (await checkCaps("contract")) {
      if (b.build.paused?.itemId === item.id) b.build.paused = undefined; // the item is terminal now
      await ctx.store.save();
      if (runCapped) break;
      if (await maybeItemGate(item, st)) { pausedRun = true; break; }
      continue;
    }
    // A negotiation session that never started is no agreement: nothing to build against. No AGREED
    // section was written, so the next `sparra build` renegotiates. Stop resumably, like an idle stop.
    if (contract.sessionNotStarted) {
      await ctx.store.save();
      warnNotStarted(`${item.id}: contract negotiation`, contract.sessionNotStarted);
      stopRun = true;
      break;
    }

    // ── Interactive: CONTRACT checkpoint ──
    if (b.build.paused?.itemId === item.id && b.build.paused.kind === "contract") {
      // Resuming a contract pause: negotiateContract re-read (and leak-checked) the
      // possibly human-edited contract above. Acknowledge and proceed to generation.
      st.contractAcked = true;
      b.build.paused = undefined;
      await ctx.store.save();
      info(`${item.id}: contract acknowledged — building.`);
    } else if (steps.has("contract") && !st.contractAcked) {
      await writeContractPause(ctx, { runId, itemId: item.id, itemTitle: item.title, contractFile: ctx.paths.contractFile(item.id) });
      b.build.paused = { kind: "contract", itemId: item.id, round: st.round };
      await ctx.store.save();
      info(`${item.id}: paused at the contract — review ${pauseDirRel(ctx, runId, item.id)}/pause.md, then \`sparra build\`.`);
      pausedRun = true;
      break;
    }

    // 2) Generate ↔ evaluate loop with GAN pivots, bounded by the per-item budget.
    st.status = "building";
    let feedback: string | undefined;
    let fresh = false;
    // (Q7c) Assertion ids where the generator's assertionsClaimed contradicted an evaluator
    // verdict this item — accumulated across rounds; surfaced as one memory note on completion.
    const claimGapIds: AssertionId[] = [];
    // Whether the most recent round's exercise was BLOCKED (inconclusive) rather than a real fail —
    // used so the terminal message doesn't call an unverifiable item a behavioral failure.
    let lastBlocked = false;
    // Resume only a generator session from the SAME backend as the role we're about to run —
    // a session id isn't portable, so a fallback to another provider must start fresh.
    const resumeFor = (key: string): string | undefined =>
      !fresh && st.generatorBackend === key ? st.generatorSessionId : undefined;

    // ── Interactive: apply a pending ROUND decision (resume) ──
    if (b.build.paused?.itemId === item.id && b.build.paused.kind === "round") {
      const res = await readRoundDecision(ctx, runId, item.id);
      const wasFail = (st.lastScore ?? 0) < ctx.config.rubric.passThreshold;
      if (res.decision === "accept" && wasFail && !res.reason.trim()) {
        // Overriding a FAILED round requires a recorded reason — stay paused until provided.
        warn(`${item.id}: accept overrides a FAILED round — add a "reason" to ${pauseDirRel(ctx, runId, item.id)}/decision.json, then \`sparra build\`.`);
        pausedRun = true;
        break;
      }
      b.build.paused = undefined;
      // The paused round was already evaluated (its verdict is what the human is deciding on); record
      // the human decision against it. `kind` is a heuristic on resume (the pre-pause generation kind
      // isn't durably tracked): initial for round 1, else patch.
      const pausedKind: AttemptKind = st.round <= 1 ? "initial" : "patch";
      // No path when that round's verdict file was never written (its `lastVerdict` carries none).
      const unwritten = st.lastVerdict?.round === st.round && !st.lastVerdict.verdictPath;
      const pausedVerdictPath = st.lastEvaluatedRound && !unwritten ? ctx.paths.verdictFile(item.id, st.round, runId) : null;
      const humanWasFail = (st.lastScore ?? 0) < ctx.config.rubric.passThreshold;
      if (res.decision === "abandon") {
        st.status = "abandoned";
        await appendItemLearning(st, item, { item: item.id, kind: "note", detail: `human-abandoned round ${st.round} (score ${st.lastScore ?? 0}).`, at: stamp() });
        await ledger({
          round: st.round,
          kind: pausedKind,
          decision: "human-abandon",
          score: st.lastScore ?? null,
          verdict: humanWasFail ? "fail" : "pass",
          verdictPath: pausedVerdictPath,
          reason: `human abandoned round ${st.round} (score ${st.lastScore ?? 0})`,
          cost: st.costUsd ?? null,
        });
        await ctx.store.save();
        warn(`${item.id}: abandoned by human.`);
        await writeBuildStop(st, item, {
          outcome: "abandoned",
          reason: `human abandoned the item after round ${st.round} (score ${st.lastScore ?? 0})`,
          nextAction: "Re-plan or split the item before rebuilding; abandonment is a deliberate human stop.",
        });
        if (await maybeItemGate(item, st)) { pausedRun = true; break; }
        continue;
      }
      if (res.decision === "accept") {
        // An override reason is persisted to memory.md, which is injected into future
        // generators — so leak-check it too (not just feedback.md).
        if (wasFail) {
          try {
            assertNoHoldoutLeak("accept reason", res.reason, await readHoldout(ctx));
          } catch {
            throw new Error(`${item.id}: your accept reason contains holdout content — remove it (holdout is evaluator-only).`);
          }
        }
        await ledger({
          round: st.round,
          kind: pausedKind,
          decision: "human-accept",
          score: st.lastScore ?? null,
          verdict: wasFail ? "fail" : "pass",
          verdictPath: pausedVerdictPath,
          reason: wasFail ? `human accept OVERRIDING evaluator (round ${st.round}): ${res.reason.trim()}` : `human accept (round ${st.round}, score ${st.lastScore ?? 0})`,
          cost: st.costUsd ?? null,
        });
        const accepted = await acceptItem(st, item, (st.lastDeviations ?? []) as Deviation[], wasFail ? res.reason.trim() : undefined);
        if (accepted === "commit-paused") { pausedRun = true; break; }
        if (accepted === "run-capped") break; // a run cap outranks the item gate
        if (accepted === "stopped") { stopRun = true; break; } // finisher session never started — resumable
        if (await maybeItemGate(item, st)) { pausedRun = true; break; }
        continue;
      }
      // continue / pivot → steer the next generation round (leak-check human-edited feedback first)
      try {
        assertNoHoldoutLeak("interactive feedback", res.feedback, await readHoldout(ctx));
      } catch {
        throw new Error(`${item.id}: your feedback.md contains holdout content — remove it (holdout is evaluator-only).`);
      }
      if (res.decision === "pivot") {
        st.pivots += 1;
        st.criterionFailStreak = {};
        // Ledger the discarded attempt from durable fields (the round's GenerateOutput/Verdict
        // belong to the process that paused; lastReport/lastScore survived the resume).
        recordAttempt(st, {
          round: st.round,
          approach: st.lastReport ?? "",
          failure: `human pivot after round ${st.round} (score ${st.lastScore ?? 0})${res.feedback ? `: ${res.feedback}` : ""}`,
        });
        fresh = true;
        feedback = res.feedback || "GAN PIVOT: discard the previous approach and rebuild from scratch with a fundamentally different design.";
        warn(`${item.id}: human pivot → rebuilding from scratch (pivot #${st.pivots}).`);
        await ledger({
          round: st.round,
          kind: pausedKind,
          decision: "pivot",
          score: st.lastScore ?? null,
          verdict: humanWasFail ? "fail" : "pass",
          verdictPath: pausedVerdictPath,
          reason: `human pivot after round ${st.round} (score ${st.lastScore ?? 0})`,
          cost: st.costUsd ?? null,
        });
      } else {
        fresh = false;
        feedback = res.feedback;
        detail(`${item.id}: human continue → patching for round ${st.round + 1}.`);
        await ledger({
          round: st.round,
          kind: pausedKind,
          decision: "continue-patch",
          score: st.lastScore ?? null,
          verdict: humanWasFail ? "fail" : "pass",
          verdictPath: pausedVerdictPath,
          reason: `human continue after round ${st.round} (score ${st.lastScore ?? 0})`,
          cost: st.costUsd ?? null,
        });
      }
    }

    let evalSim: RunSimulator | undefined; // held from the evaluator call through a pass's rerun gate
    while (st.round < ctx.config.build.maxRoundsPerItem) {
      evalSim?.release();
      if (await checkCaps("pre-round")) break;
      st.round += 1;
      // Attempt-ledger bookkeeping for THIS round: `kind` describes the generation about to run
      // (round 1 = initial; a fresh/pivot restart = pivot; otherwise a patch). `roundEval` is cleared
      // and only re-set once the evaluator has graded, so a pre-evaluation halt records null eval.
      roundKind = st.round === 1 ? "initial" : fresh ? "pivot" : "patch";
      roundEval = undefined;
      lastRoundInconclusive = false;
      // Quality escalation (per-item, one-way): once the item has accumulated
      // `build.escalateAfterRounds` FAILED rounds, switch its generator to the role's configured
      // `escalation` for the remaining rounds. Quality-triggered — distinct from the
      // limit-triggered `fallback` below, which applies unchanged to the escalated role too.
      const escalateAfter = ctx.config.build.escalateAfterRounds;
      if (!st.escalated && genRole.escalation && escalateAfter > 0 && (st.failedRounds ?? 0) >= escalateAfter) {
        st.escalated = true;
        // New session for the new role (round feedback carries the context) — same rule as a
        // backend switch: never resume the pre-escalation session into the escalated model.
        st.generatorSessionId = undefined;
        st.generatorBackend = undefined;
        info(`${item.id}: escalating generator to ${genRole.escalation.model} after ${st.failedRounds} failed round(s).`);
        await appendItemLearning(st, item, {
          item: item.id,
          kind: "note",
          detail: `escalated generator to ${genRole.escalation.model} after ${st.failedRounds} failed round(s) (quality escalation).`,
          at: stamp(),
        });
        await ctx.store.save();
      }
      const activeGenRole = st.escalated && genRole.escalation ? genRole.escalation : genRole;
      // Pick the generator role, swapping to a fallback model when the primary's backend is in
      // a limit window. activeGenRole is the (possibly local, possibly escalated) primary;
      // pickRole applies that role's own fallback chain.
      const genPick = pickRole(activeGenRole, limitedUntil, Date.now());
      const genKey = backendKey(genPick.role);
      if (genPick.usedFallback) info(`${item.id}: ${backendKey(activeGenRole)} limited — generating with fallback ${genPick.role.model}.`);
      // A FAILED round advances the escalation counter — but not when this round's generation ran
      // on a limit-triggered fallback (a limit isn't a quality signal about the primary), and
      // never for blocked rounds (which take a different branch below).
      const noteFailedRound = () => {
        if (!genPick.usedFallback) st.failedRounds = (st.failedRounds ?? 0) + 1;
      };
      // ── Real pivot (Q6): a fresh restart must not re-anchor on the failed attempt's files.
      // The reset runs BEFORE the fresh generateItem and only when every anchor gate holds
      // (config + live git state — see build/reset.ts); any gate false → no reset (today's
      // behavior). A reset FAILURE halts the item — never generate on a dirty tree. ──
      if (fresh) {
        let rr;
        try {
          rr = d.maybeResetWorkspace({
            workspaceDir,
            persistedWorkspaceDir: b.build.workspaceDir,
            recordedBranch: b.build.branch,
            branchPrefix: ctx.config.git.branchPrefix, // ownership gate: never reset a non-Sparra branch
            autoCommit: ctx.config.git.autoCommit,
          });
        } catch (e) {
          const msg = (e as Error).message;
          st.status = "failed";
          await appendItemLearning(st, item, {
            item: item.id,
            kind: "note",
            detail: `round ${st.round}: pivot workspace reset FAILED — ${msg.slice(0, 200)}`,
            at: stamp(),
          });
          await ctx.store.save();
          throw new Error(`${item.id}: pivot workspace reset failed — halting rather than generating on a dirty tree: ${msg}`);
        }
        if (rr.reset) markTreeUnevaluated(st); // earlier lineages survive only as snapshot refs
        if (rr.reset) detail(`${item.id}: workspace reset to the item-start state for the fresh restart.`);
        else detail(`${item.id}: fresh restart without a workspace reset (${rr.reason}).`);
      }
      const genSim = await reserveFor("generator", item.id);
      if (genSim === "unavailable") {
        st.round = Math.max(0, st.round - 1);
        fresh = false;
        await ctx.store.save();
        stopRun = true;
        break;
      }
      const gen = await d.generateItem({
        ...simArg(genSim),
        ctx: simCtx(genSim),
        item,
        contractText: contract.text,
        workspaceDir,
        traceDir,
        traceSeq: nextSeq(),
        feedback,
        resumeSessionId: resumeFor(genKey),
        fresh,
        priorAttempts: fresh ? renderPriorAttempts(st.attempts) : undefined,
        priorLearnings,
        role: genPick.role,
        maxBudgetUsd: remainingBudget(cap, st.costUsd ?? 0),
      }).finally(() => genSim?.release());
      const genCost = costUsdOrZero(gen.costUsd);
      totalCost += genCost;
      st.costUsd = (st.costUsd ?? 0) + genCost;
      st.tokensUsed = (st.tokensUsed ?? 0) + gen.tokens;
      // ── Session not started: the backend refused before any spend, so nothing was built. Same
      // shape as the idle stop below, but BEFORE the session/report/tree bookkeeping — the prior
      // resumable session, report and evaluated-tree marker all still describe the real tree.
      if (gen.sessionNotStarted) {
        st.round = Math.max(0, st.round - 1);
        fresh = false;
        await ctx.store.save();
        warnNotStarted(`${item.id}: generator`, gen.sessionNotStarted);
        stopRun = true;
        break;
      }
      st.generatorSessionId = gen.sessionId;
      st.generatorBackend = genKey;
      st.lastReport = gen.report.slice(0, APPROACH_CAP); // durable, for a human pivot on resume
      markTreeUnevaluated(st); // the tree now holds this generation's (not yet evaluated) output
      await ctx.store.save();

      // A limit bounce (incl. an autoRestart WAIT, which counts toward the wall-clock caps) is a cap
      // checkpoint too; a cap that tripped outranks the provider-limit pause.
      const gl = await onLimit(st, genPick.role, gen.limitHit, `${item.id} generate`);
      if (gl === "halt") {
        if (!(await checkCaps("generate")) || !runCapped) stopRun = true;
        break;
      }
      if (gl === "retry") {
        if (await checkCaps("generate")) break;
        continue;
      }

      // ── Idle stop (rr-procs). The watchdog aborted a generator that produced no backend event for
      // `build.idleTimeoutMinutes`: an INFRASTRUCTURE outcome (a hung tool, a wedged backend), not a
      // generator fault and not a provider limit. Never auto-retried (a writer may have half-landed
      // work), never evaluated, no failed round / pivot / limit wait: give the round back and stop
      // the run resumably — `sparra build` picks the item up again once the cause is looked at.
      if (gen.idleTimeout) {
        st.round = Math.max(0, st.round - 1);
        fresh = false;
        await ctx.store.save();
        warn(
          `${item.id}: generator stopped after ${gen.idleTimeout.minutes} min with no backend activity` +
            `${gen.idleTimeout.lastCommand ? ` (last command: ${gen.idleTimeout.lastCommand})` : ""} — an infrastructure stop, ` +
            `not graded and not counted as a failed round. Re-run \`sparra build\` to resume.`
        );
        stopRun = true;
        break;
      }

      // ── Budget-death short-circuit (U1). The generator session died on OUR per-role USD budget
      // cap (`error_max_budget_usd`): the SDK enforces the cap only at turn boundaries, so a
      // high-effort turn can overshoot before it trips, killing the session mid-work with an
      // admittedly-incomplete artifact. NEVER hand that tree to the evaluator this round — mirror
      // the interactive conductor's "unfinished, resume" classification. The dead session's spend
      // already accrued above (truthful telemetry, never laundered), so:
      //   • item budget exhausted → the existing haltOnBudget path (status budget_exceeded).
      //   • headroom remains → give the round slot back (like onLimit) and RESUME the SAME session
      //     next generation via resumeFor(genKey) — its id/backend were recorded above. Not a
      //     behavioral FAIL: no failedRounds/streak bump, and NO ledger record (a bounce reusing
      //     this round number must leave it free for the later genuine decision). A budget death on
      //     a fresh pivot must not re-run the pivot's workspace reset, so clear `fresh` — the reset
      //     already ran this round and the next generation resumes with fresh:false.
      if (gen.hitBudget) {
        if (await checkCaps("generate")) break;
        st.round = Math.max(0, st.round - 1); // a budget death isn't a failed attempt — give the round back
        fresh = false;
        await ctx.store.save();
        warn(
          `${item.id}: generator hit its per-session budget cap in round ${st.round + 1} with per-item budget remaining — resuming the same session next round; NOT grading this incomplete artifact.`
        );
        continue;
      }

      // Sandbox-first backstop: whatever scoped the writes (Claude hooks / Codex
      // sandbox), verify nothing escaped the work scope into the repo. Harness-managed
      // paths are allowed; anything else is a real escape.
      const escapes = writeScopeViolations(changedFiles(ctx.root), [
        workspaceDir,
        ctx.paths.dir,
        ctx.paths.plan,
        ctx.paths.changelog,
        ctx.paths.proposals,
        ctx.paths.codebaseMap,
        ctx.paths.prototypes,
      ]);
      if (escapes.length) {
        warn(
          `${item.id}: ${escapes.length} write(s) ESCAPED the work scope: ${escapes.slice(0, 5).map((p) => path.relative(ctx.root, p)).join(", ")}${escapes.length > 5 ? ` …(+${escapes.length - 5})` : ""}`
        );
      }

      if (await checkCaps("generate")) break;

      const dev = await d.recordDeviations(ctx, item, gen.deviations);

      const evalPick = pickRole(ctx.config.roles.evaluator, limitedUntil, Date.now());
      if (evalPick.usedFallback) info(`${item.id}: ${backendKey(ctx.config.roles.evaluator)} limited — evaluating with fallback ${evalPick.role.model}.`);
      // U3: thread any prior-round RETIRED-HOLDOUT records from the durable verdict channel into this
      // round's evaluator (no-whipsaw). Read from disk here so the threading is resume-safe.
      const priorRetirements = await readPriorRetirements(ctx, item.id, st.round, runId);
      const evSim = await reserveFor("evaluator", item.id);
      if (evSim === "unavailable") {
        st.round = Math.max(0, st.round - 1);
        await ctx.store.save();
        stopRun = true;
        break;
      }
      evalSim = evSim;
      const ev = await d.evaluateItem({
        ...simArg(evSim),
        ctx: simCtx(evSim),
        item,
        contractText: contract.text,
        workspaceDir,
        round: st.round,
        runId,
        traceDir,
        traceSeq: nextSeq(),
        priorLearnings,
        role: evalPick.role,
        maxBudgetUsd: remainingBudget(cap, st.costUsd ?? 0),
        priorRetirements,
      }).catch((e: unknown) => {
        evSim?.release();
        throw e;
      });
      // Only a pass keeps the simulator: its rerun gate below runs under the same reservation.
      if (ev.verdict?.verdict !== "pass") evSim?.release();
      const evCost = costUsdOrZero(ev.costUsd);
      totalCost += evCost;
      st.costUsd = (st.costUsd ?? 0) + evCost;
      st.tokensUsed = (st.tokensUsed ?? 0) + ev.tokens;

      const el = await onLimit(st, evalPick.role, ev.limitHit, `${item.id} evaluate`);
      if (el === "halt") {
        if (!(await checkCaps("evaluate")) || !runCapped) stopRun = true;
        break;
      }
      if (el === "retry") {
        if (await checkCaps("evaluate")) break;
        continue;
      }

      // ── Judge session not started (pre-spend refusal): its placeholder verdict is never consumed —
      // no score, snapshot, best round, ledger record, failed round or pivot. Same resumable stop.
      if (ev.sessionNotStarted) {
        st.round = Math.max(0, st.round - 1);
        fresh = false;
        await ctx.store.save();
        warnNotStarted(`${item.id}: evaluator`, ev.sessionNotStarted);
        stopRun = true;
        break;
      }

      // ── Idle stop for the judge (already retried once inside evaluateItem): its placeholder
      // verdict is never consumed — no FAIL round, no score, no ledger record. Same resumable stop.
      if (ev.idleTimeout) {
        st.round = Math.max(0, st.round - 1);
        await ctx.store.save();
        warn(
          `${item.id}: evaluator went idle twice (${ev.idleTimeout.minutes} min each) — an infrastructure stop, not a verdict. ` +
            `Re-run \`sparra build\` to resume.`
        );
        stopRun = true;
        break;
      }

      st.lastScore = ev.verdict.weightedTotal;
      // This round now has a grade — record it for the ledger so a post-evaluation budget halt / a
      // demotion / a terminal record can carry the round's real score + verdict + artifact path.
      // An unwritten verdict file (`verdictWriteError`, e.g. ENOSPC) records NO path: the grade is
      // kept, but nothing may point at an artifact that does not exist or read it as auditable.
      const roundVerdictPath = ev.verdictWriteError ? undefined : ctx.paths.verdictFile(item.id, st.round, runId);
      roundEval = {
        score: ev.verdict.weightedTotal,
        verdict: ev.verdict.verdict === "pass" ? "pass" : "fail",
        ...(roundVerdictPath ? { verdictPath: roundVerdictPath } : {}),
      };
      // Best-round ratchet: snapshot this evaluated round's full workspace BEFORE any decision (a
      // pivot reset below must not lose it — earlier lineages stay restorable via their refs).
      await snapshotEvaluatedRound(st, item, ev.verdict);
      // Best score/round across ALL evaluated rounds (not just the terminal round), plus the latest
      // verdict's redacted unresolved items — durable so a terminal non-pass stop report renders the
      // best attempt and the FRESHEST blocking/evidence without re-reading the verdict file. UN-RUN
      // assertion ids are excluded (no behavioral signal); the verdict fields are already redacted.
      if (st.bestScore === undefined || ev.verdict.weightedTotal > st.bestScore) {
        st.bestScore = ev.verdict.weightedTotal;
        st.bestRound = st.round;
      }
      {
        const unrun = assertionKeySet(ev.verdict.unrunAssertionIds);
        st.lastVerdict = {
          round: st.round,
          ...(roundVerdictPath ? { verdictPath: roundVerdictPath } : {}),
          blocking: ev.verdict.blocking,
          failedAssertions: ev.verdict.assertions
            .filter((a) => !a.pass && !unrun.has(assertionKey(a.id)))
            .map((a) => ({ id: a.id, evidence: a.evidence })),
        };
      }

      // (Q7c) Calibration gap: pure claims-vs-verdict diff. Omitted/empty assertionsClaimed is a
      // complete no-op. The gap carries assertion ids + count ONLY (never evaluator/holdout text),
      // so the verdict's holdout-redaction flow is untouched; it lands in the round's verdict
      // data + artifact and the run log here, and in one memory note on item completion below.
      const claimGap = diffClaims(gen.assertionsClaimed, ev.verdict.assertions);
      if (claimGap.count > 0) {
        ev.verdict.claimMismatches = claimGap;
        // Only onto a verdict file that was written — and never fatally: the same full disk that lost
        // the verdict would otherwise throw here and take the whole round with it.
        if (roundVerdictPath) {
          await appendText(roundVerdictPath, renderClaimGap(claimGap)).catch((e: unknown) =>
            warn(`${item.id} round ${st.round}: calibration gap NOT appended to ${roundVerdictPath} (${(e as NodeJS.ErrnoException)?.code ?? (e as Error)?.message ?? e}).`)
          );
        }
        warn(
          `${item.id} round ${st.round}: calibration gap — the generator claimed the opposite of the evaluator on ${claimGap.count} assertion(s) (ids ${claimGap.ids.join(", ")}).`
        );
        for (const id of claimGap.ids) if (!claimGapIds.includes(id)) claimGapIds.push(id);
      }

      // Post-evaluate cap checkpoint — on a PASS as much as a fail, and before the round pause: an
      // evaluation that pushes the item/run over a cap halts here (the round is already graded and
      // snapshotted, so the halt record carries its score and the ratchet can restore the best round).
      if (await checkCaps("evaluate")) break;

      // ── Interactive: ROUND checkpoint — defer accept/pivot/continue to the human ──
      if (steps.has("round")) {
        st.lastEvaluatedRound = st.round;
        st.lastDeviations = gen.deviations;
        const passing = ev.verdict.verdict === "pass";
        const roundBlocked = ev.verdict.exerciseStatus === "blocked";
        const defaultFeedback = passing
          ? ""
          : `${roundBlocked ? "NOTE: the exercise was BLOCKED (inconclusive — it could not run; environment, not the artifact), so this is not a behavioral failure. Make the artifact exercisable, or accept/abandon as appropriate.\n\n" : ""}${renderPatchFeedback(ev.verdict)}`;
        await writeRoundPause(ctx, {
          runId,
          itemId: item.id,
          itemTitle: item.title,
          round: st.round,
          verdict: ev.verdict,
          holdoutText: await readHoldout(ctx),
          defaultDecision: (passing ? "accept" : "continue") as Decision,
          defaultFeedback,
        });
        b.build.paused = { kind: "round", itemId: item.id, round: st.round };
        await ctx.store.save();
        info(`${item.id}: paused after round ${st.round} (${ev.verdict.verdict}) — decide in ${pauseDirRel(ctx, runId, item.id)}/decision.json, then \`sparra build\`.`);
        pausedRun = true;
        break;
      }

      if (ev.verdict.verdict === "pass") {
        // Flakiness RERUN gate (no model): re-run the contract's verify commands
        // FLAKINESS_RERUNS times. ANY non-ok result prevents a clean pass — mixed exits = FLAKY,
        // deterministic nonzero = failing-as-shipped, UNSAFE (safety rules rejected it, never ran —
        // the contracted command can never be witnessed exiting 0) — demoted with the command +
        // output as blocking feedback.
        const rerunBad = (
          await rerunVerifyCommands(
            workspaceDir,
            extractVerifyCommands(contract.text, { root: workspaceDir, gates: ctx.config.build.verifyCommands }),
            FLAKINESS_RERUNS,
            d.execVerifyCommand,
            ctx.config.build.verifyCommands, // explicit opt-in past the executor's argv[0] allowlist
            // The evaluator's reservation covers its reruns; `build.serialGates` adds the nesting marker.
            gateSlotEnv(ctx.config, mergedBuildEnv(simCtx(evSim).config)),
            // Opt-in concurrent-load pass — surfaces a suite that only times out under machine
            // load. No-op unless build.flakinessLoadRerun is on (default off keeps CI unaffected).
            { enabled: ctx.config.build.flakinessLoadRerun, spawnLoad: d.spawnLoad },
            // build.verifyTimeoutSeconds bounds every rerun (and the load workers' lifetime).
            verifyTimeoutMs(ctx.config.build),
            // `build.serialGates`: each rerun (a load pass as one unit) holds the machine-wide gate slot.
            gateSlotApplies(ctx.config) ? async (run) => (await withGateSlot(ctx.config, run, d.gateSlotDeps)).value : undefined
          )
        ).filter((r) => r.status !== "ok");
        evSim?.release();
        if (await checkCaps("rerun-gate")) break; // the reruns' wall time counts
        if (rerunBad.length) {
          const holdout = await readHoldout(ctx);
          const describe = (r: (typeof rerunBad)[number]) =>
            r.status === "flaky"
              ? "FLAKY (mixed exits across reruns)"
              : r.status === "unsafe"
              ? "UNSAFE for the harness executor (never ran — contract verify commands must be single self-contained commands the harness can run)"
              : r.status === "timeout"
              ? // A timeout is a bound, not a verdict: say so, and point at the knob, never "failing".
                `TIMED OUT after ${verifyTimeoutMs(ctx.config.build) / 1000}s on at least one rerun (killed by the executor, not a failing exit — make the suite faster or raise build.verifyTimeoutSeconds)`
              : "FAILING-AS-SHIPPED (nonzero on every rerun)";
          const lines = rerunBad.map(
            (r) => `- \`${r.command}\` is ${describe(r)}${r.exitCodes.length ? ` [exits: ${r.exitCodes.join(", ")}]` : ""}\n${r.detail}`
          );
          warn(`${item.id}: pass demoted by the rerun gate — ${rerunBad.length} verify command(s) did not stay green over ${FLAKINESS_RERUNS} rerun(s).`);
          noteFailedRound();
          await appendItemLearning(st, item, {
            item: item.id,
            kind: "failed",
            detail: `round ${st.round}: pass demoted by rerun gate — ${rerunBad.map((r) => `${r.command} (${r.status})`).join("; ").slice(0, 200)}`,
            at: stamp(),
          });
          if (await checkCaps("rerun-gate")) break;
          if (st.round >= ctx.config.build.maxRoundsPerItem) break;
          // Ledger: the evaluator PASSED but the rerun gate demoted — recorded as continue-patch (NOT
          // accept), carrying the evaluator's own pass verdict + score.
          await ledgerEvaluated(
            "continue-patch",
            `rerun gate demote: ${rerunBad.map((r) => `${r.command} (${r.status})`).join("; ")}`,
          );
          // Blocking feedback through the existing (holdout-redacted) feedback path.
          feedback = redactHoldout(
            `Your implementation passed the evaluator, but the HARNESS RERUN GATE demoted it: the contract's verify commands must be harness-runnable and exit 0 on EVERY rerun (${FLAKINESS_RERUNS}×). Fix the flakiness/failure/unsafe command — rerun-to-green does not pass:\n${lines.join("\n")}`,
            holdout
          );
          fresh = false;
          continue;
        }

        // ── Optional SECOND-OPINION gate (config-gated, off by default). On a behaviorally-passing
        // verdict ONLY (bounded cost), a SECOND evaluator on a DIFFERENT backend/model re-grades the
        // SAME inputs; a real disagreement (fail) demotes the accept so a lenient primary evaluator
        // can't quietly launder slop. Mirrors the code-review gate's shape. Independence guard:
        // NO-OP + warn when `roles.evaluatorSecond` is unset, OR resolves to the SAME effective
        // backend+model as the ACTUALLY-SELECTED primary evaluator (`evalPick.role` — i.e. AFTER
        // fallback resolution, not just the configured `roles.evaluator`); a same-model second
        // opinion is pointless. Never crashes. ──
        if (ctx.config.evaluator.secondOpinion.enabled) {
          const second = ctx.config.roles.evaluatorSecond;
          const sameAsPrimary =
            !!second && backendKey(second) === backendKey(evalPick.role) && second.model === evalPick.role.model;
          if (!second || sameAsPrimary) {
            warn(
              `${item.id}: second-opinion gate is a no-op — ${
                !second
                  ? "roles.evaluatorSecond is unset"
                  : `evaluatorSecond resolves to the same backend+model as the selected primary evaluator (${backendKey(evalPick.role)}/${evalPick.role.model})`
              }; a same-model second opinion is pointless.`
            );
          } else {
            info(`${item.id}: second-opinion re-grade with ${second.model} (round ${st.round})…`);
            const ev2Sim = await reserveFor("evaluator", item.id);
            if (ev2Sim === "unavailable") {
              st.round = Math.max(0, st.round - 1);
              await ctx.store.save();
              stopRun = true;
              break;
            }
            const ev2 = await d.evaluateItem({
              ...simArg(ev2Sim),
              ctx: simCtx(ev2Sim),
              item,
              contractText: contract.text,
              workspaceDir,
              round: st.round,
              runId,
              traceDir,
              traceSeq: nextSeq(),
              priorLearnings,
              role: second,
              maxBudgetUsd: remainingBudget(cap, st.costUsd ?? 0),
              priorRetirements,
            }).finally(() => ev2Sim?.release());
            const ev2Cost = costUsdOrZero(ev2.costUsd);
            totalCost += ev2Cost;
            st.costUsd = (st.costUsd ?? 0) + ev2Cost;
            st.tokensUsed = (st.tokensUsed ?? 0) + ev2.tokens;
            await ctx.store.save();
            // Cap checkpoint on EVERY second-opinion outcome — an agreeing re-grade that crosses a
            // cap halts; it never proceeds to acceptance.
            if (await checkCaps("second-opinion")) break;
            // Second judge never started: neither a disagreement (no demote, no continue-patch record)
            // nor an agreement (no accept) — give the round back and stop resumably.
            if (ev2.sessionNotStarted) {
              st.round = Math.max(0, st.round - 1);
              fresh = false;
              await ctx.store.save();
              warnNotStarted(`${item.id}: second-opinion evaluator`, ev2.sessionNotStarted);
              stopRun = true;
              break;
            }

            // Demote ONLY on a REAL fail — a produced `fail` verdict that is NOT a provider limit /
            // true-empty completion (both carry `limitHit` at this boundary), whose exercise wasn't
            // BLOCKED, and that wasn't UNGRADED (all-un-run, or mostly un-run — above
            // `evaluator.maxUnrunFraction`, `inspect` exempt). A limit/empty/blocked/ungraded second grade is "no
            // second opinion" → accept proceeds (never demote on un-run gates).
            // A garbled, non-empty, non-limit completion normalizes to `fail` in evaluateItem and
            // DEMOTES here (fail-closed: a broken second grader must not launder a primary PASS).
            // The second grade's own effective mode: an `inspect` fail is a real disagreement.
            const secondShare = unrunShare(ev2.verdict.assertions, ev2.verdict.unrunAssertionIds, ctx.config.evaluator.maxUnrunFraction, ev2.evaluatorMode?.effective);
            const secondUngraded = secondShare.ungraded;
            const secondBlocked = ev2.verdict.exerciseStatus === "blocked";
            const realDisagreement =
              ev2.verdict.verdict === "fail" && !ev2.limitHit && !secondBlocked && !secondUngraded;
            if (realDisagreement) {
              warn(
                `${item.id}: SECOND-OPINION disagreement — ${second.model} FAILED a primary PASS in round ${st.round}; demoting the accept.`
              );
              noteFailedRound();
              await appendItemLearning(st, item, {
                item: item.id,
                kind: "failed",
                detail: `round ${st.round}: second-opinion disagreement — ${ev2.verdict.blocking.slice(0, 3).join("; ").slice(0, 200)}`,
                at: stamp(),
              });
              if (await checkCaps("second-opinion")) break;
              if (st.round >= ctx.config.build.maxRoundsPerItem) break;
              // Ledger: the primary evaluator PASSED but the independent second opinion demoted —
              // recorded as continue-patch (NOT accept), carrying the primary's pass verdict + score.
              await ledgerEvaluated(
                "continue-patch",
                `second-opinion disagreement: ${ev2.verdict.blocking.slice(0, 3).join("; ") || ev2.verdict.notes}`,
              );
              // Merge the second opinion's blocking into the next round's feedback, marked as a
              // second-opinion disagreement. evaluateItem already redacted the verdict, but re-run
              // every line (and the whole message) through the holdout wall per the feedback contract.
              const holdout = await readHoldout(ctx);
              feedback = redactHoldout(
                `Your implementation passed the primary evaluator, but an INDEPENDENT SECOND-OPINION evaluator on a different backend/model DISAGREED and FAILED it — a lenient primary must not launder a bad pass. Fix these blocking issues before it's accepted:\n${ev2.verdict.blocking.map((b) => `- ${redactHoldout(b, holdout)}`).join("\n")}`,
                holdout
              );
              fresh = false;
              continue;
            }
            if (secondBlocked || secondUngraded) {
              const why = secondBlocked
                ? "exercise blocked"
                : secondShare.allUnrun
                  ? "all assertions un-run"
                  : `ungraded: ${secondShare.unrun}/${secondShare.total} assertions un-run`;
              detail(`${item.id}: second opinion INCONCLUSIVE (${why}) — no demote, acceptance proceeds.`);
            } else if (ev2.limitHit) {
              detail(`${item.id}: second opinion unavailable (provider limit / empty completion) — no demote, acceptance proceeds.`);
            } else {
              ok(`${item.id}: second opinion AGREED (pass) in round ${st.round}.`);
            }
          }
        }

        // Optional independent code-review gate on the (behaviorally passing) change.
        const review: ReviewOutput | null = ctx.config.review.enabled
          ? await d.reviewItem({
              ctx,
              item,
              contractText: contract.text,
              workspaceDir,
              round: st.round,
              traceDir,
              traceSeq: nextSeq(),
              maxBudgetUsd: remainingBudget(cap, st.costUsd ?? 0),
            })
          : null;
        if (review) {
          const reviewCost = costUsdOrZero(review.costUsd);
          totalCost += reviewCost;
          st.costUsd = (st.costUsd ?? 0) + reviewCost;
          st.tokensUsed = (st.tokensUsed ?? 0) + review.tokens;
          await ctx.store.save();
          // Cap checkpoint on EVERY review outcome — a clean review that crosses a cap halts.
          if (await checkCaps("review")) break;
          // A reviewer that never started is not a clean review (no accept) nor a blocking one (no
          // failed round): give the round back and stop resumably.
          if (review.sessionNotStarted) {
            st.round = Math.max(0, st.round - 1);
            fresh = false;
            await ctx.store.save();
            warnNotStarted(`${item.id}: reviewer`, review.sessionNotStarted);
            stopRun = true;
            break;
          }
        }

        if (!review || review.blocking.length === 0) {
          // Drive the idempotent finisher: mark passed → reconcile → commit (only onto the
          // Sparra branch, never your main; opt-in) → memory. The durable ledger makes a kill
          // anywhere in here lose nothing and double nothing — a resume completes the rest.
          const memoryDetail = `accepted in round ${st.round} (score ${ev.verdict.weightedTotal}${review ? ", code review clean" : ""}); $${(st.costUsd ?? 0).toFixed(3)} spent${st.pivots ? `, ${st.pivots} pivot(s)` : ""}.`;
          const res = await finishAcceptance(st, item, gen.deviations, { memoryDetail });
          // Ledger the accept: this round's real score/verdict/path + a reason drawn from the (already
          // redacted) verdict notes/blocking so the record's reason is provenance-bearing, not hardcoded.
          await ledgerEvaluated(
            "accept",
            `accepted (score ${ev.verdict.weightedTotal}${review ? ", code review clean" : ""}) — ${ev.verdict.blocking.slice(0, 3).join("; ") || ev.verdict.notes || "clean"}`,
          );
          ok(`${item.id} accepted in round ${st.round} (score ${ev.verdict.weightedTotal}${review ? " + code review" : ""}). cumulative $${totalCost.toFixed(3)}`);
          if (res === "stopped") {
            // The reconciler never started: the item stays passed with its acceptance ledger open,
            // and the next `sparra build` finishes it through the crash-recovery resume.
            stopRun = true;
            break;
          }
          if (res === "paused") {
            // ── Interactive: COMMIT gate — accepted (passed); the commit is deferred to the human. ──
            info(`${item.id}: paused before commit — review ${pauseDirRel(ctx, runId, item.id)}/pause.md, then \`sparra build\`.`);
            pausedRun = true;
            break;
          }
          break; // "done", or "run-capped" (runCapped is set → the item loop breaks below, no item gate)
        }

        // Behaviorally passing but code review blocked → fail the round with review feedback.
        warn(`${item.id}: exercise passed but code review found ${review.blocking.length} blocking issue(s) in round ${st.round}.`);
        noteFailedRound();
        await appendItemLearning(st, item, {
          item: item.id,
          kind: "failed",
          detail: `round ${st.round}: code review blocked — ${review.blocking.slice(0, 3).join("; ").slice(0, 200)}`,
          at: stamp(),
        });
        if (await checkCaps("review")) break;
        if (st.round >= ctx.config.build.maxRoundsPerItem) break;
        // Ledger: exercise passed but code review blocked — continue-patch (NOT accept).
        await ledgerEvaluated("continue-patch", `code review blocked: ${review.blocking.slice(0, 3).join("; ")}`);
        feedback = `Your implementation runs and meets the contract, but an independent CODE REVIEW found blocking issues that must be fixed before it's accepted:\n${review.blocking.map((b) => `- ${b}`).join("\n")}`;
        fresh = false;
        continue;
      }

      // A BLOCKED exercise is inconclusive (environment, not the artifact): don't pivot, don't
      // advance the fail streak, keep the score — just surface it and steer toward exercisability.
      const blocked = ev.verdict.exerciseStatus === "blocked";
      lastBlocked = blocked;
      if (blocked) lastRoundInconclusive = true;
      if (blocked) {
        warn(`${item.id}: exercise BLOCKED in round ${st.round} — could not verify (environment, not the artifact); not a behavioral fail, not pivoting.`);
        await appendItemLearning(st, item, {
          item: item.id,
          kind: "note",
          detail: `round ${st.round}: exercise BLOCKED (inconclusive) — ${(ev.verdict.blocking.slice(0, 2).join("; ") || ev.verdict.notes).slice(0, 200)}`,
          at: stamp(),
        });
        await ctx.store.save();
        if (await checkCaps("evaluate")) break;
        if (st.round >= ctx.config.build.maxRoundsPerItem) break;
        // Ledger: an inconclusive BLOCKED round that continues — no behavioral verdict (null).
        await ledger({
          round: st.round,
          kind: roundKind,
          decision: "continue-patch",
          score: roundEval?.score ?? null,
          verdict: null,
          verdictPath: roundEval?.verdictPath ?? null,
          reason: `exercise blocked (inconclusive): ${(ev.verdict.blocking.slice(0, 2).join("; ") || ev.verdict.notes)}`,
          cost: st.costUsd ?? null,
        });
        feedback = renderBlockedFeedback(ev.verdict);
        fresh = false;
        continue;
      }
      // UNGRADED — every assertion un-run, or MORE than `evaluator.maxUnrunFraction` of them: the
      // environment couldn't run the gates, so (like a blocked exercise) no behavioral signal, no
      // failed round, no pivot. The all-un-run texts are unchanged; a mostly-un-run round says so.
      // An `inspect` round is exempt from the mostly-un-run part (it executes nothing by design).
      const evalMode = ev.evaluatorMode?.effective;
      const share = unrunShare(ev.verdict.assertions, ev.verdict.unrunAssertionIds, ctx.config.evaluator.maxUnrunFraction, evalMode);
      if (share.ungraded) {
        lastRoundInconclusive = true;
        const unrunLabel = share.allUnrun
          ? "all assertions un-run"
          : `ungraded: ${share.unrun}/${share.total} assertions un-run`;
        warn(
          share.allUnrun
            ? `${item.id}: all contract assertions were UN-RUN in round ${st.round} — no behavioral signal; not counting as a failed round or pivoting.`
            : `${item.id}: ${share.unrun}/${share.total} contract assertions were UN-RUN in round ${st.round} (> ${Math.round(ctx.config.evaluator.maxUnrunFraction * 100)}%, ungraded) — no behavioral signal; not counting as a failed round or pivoting.`
        );
        await appendItemLearning(st, item, {
          item: item.id,
          kind: "note",
          detail: `round ${st.round}: ${share.allUnrun ? "all assertions UN-RUN" : `${share.unrun}/${share.total} assertions UN-RUN, ungraded`} (inconclusive) — ${(ev.verdict.notes || ev.verdict.blocking.join("; ")).slice(0, 200)}`,
          at: stamp(),
        });
        await ctx.store.save();
        if (await checkCaps("evaluate")) break;
        if (st.round >= ctx.config.build.maxRoundsPerItem) break;
        // Ledger: an inconclusive UNGRADED round that continues — no behavioral verdict (null).
        await ledger({
          round: st.round,
          kind: roundKind,
          decision: "continue-patch",
          score: roundEval?.score ?? null,
          verdict: null,
          verdictPath: roundEval?.verdictPath ?? null,
          reason: `${unrunLabel} (inconclusive): ${(ev.verdict.notes || ev.verdict.blocking.join("; "))}`,
          cost: st.costUsd ?? null,
        });
        feedback = share.allUnrun
          ? `The evaluator could not execute any contract assertion in its environment; this is UN-RUN/no-signal, not a behavioral failure.\n${renderPatchFeedback(ev.verdict)}`
          : `The evaluator could not execute ${share.unrun} of ${share.total} contract assertions in its environment; the round is UNGRADED — UN-RUN/no-signal, not a behavioral failure.\n${renderPatchFeedback(ev.verdict)}`;
        fresh = false;
        continue;
      }

      noteFailedRound();
      const decision = updateStreaksAndDecide(st, ev.verdict, ctx.config, evalMode);
      st.criterionFailStreak = decision.streaks;
      st.assertionFailStreak = updateAssertionStreaks(st, ev.verdict, ctx.config.evaluator.maxUnrunFraction, evalMode);
      await ctx.store.save();

      if (await checkCaps("evaluate")) break;
      if (st.round >= ctx.config.build.maxRoundsPerItem) break;

      if (decision.pivot) {
        st.pivots += 1;
        st.criterionFailStreak = {};
        st.assertionFailStreak = {};
        // Attempt ledger: what this discarded attempt tried (the generator's own report) and why
        // it failed (top blocking items — Verdict fields only, already holdout-redacted). The
        // NEXT fresh generate renders these as PRIOR ATTEMPTS so it can't repeat the approach.
        recordAttempt(st, { round: st.round, approach: gen.report, failure: attemptFailure(ev.verdict) });
        await ctx.store.save();
        // Ledger the pivot decision for THIS (patch/initial) round — the NEXT round opens a new
        // descent line (kind=pivot). Reason from the already-redacted Verdict fields.
        await ledgerEvaluated(
          "pivot",
          `GAN pivot on "${decision.criterion}": ${ev.verdict.blocking.slice(0, 3).join("; ") || ev.verdict.notes}`,
        );
        fresh = true;
        feedback = renderPivotFeedback(ev.verdict, {
          criterion: decision.criterion ?? "(criterion)",
          threshold: PIVOT_THRESHOLD,
          rounds: ctx.config.pivot.N,
        });
        warn(`${item.id}: GAN pivot on "${decision.criterion}" → restarting from scratch (pivot #${st.pivots}).`);
        await appendItemLearning(st, item, {
          item: item.id,
          kind: "pivot",
          detail: `criterion "${decision.criterion}" stayed <${PIVOT_THRESHOLD} for ${ctx.config.pivot.N} rounds → rebuilt from scratch (pivot #${st.pivots}). Blocking: ${(ev.verdict.blocking.join("; ") || ev.verdict.notes || "n/a").slice(0, 200)}`,
          at: stamp(),
        });
      } else {
        fresh = false;
        // Ledger the patch-continue decision for THIS round — reason from the redacted Verdict fields.
        await ledgerEvaluated(
          "continue-patch",
          `patch: ${ev.verdict.blocking.slice(0, 3).join("; ") || ev.verdict.notes}`,
        );
        // Escalation register (between patch and pivot): assertions that have failed the SAME check
        // for `ASSERTION_ESCALATE_AFTER` consecutive rounds get UNCAPPED evidence + a
        // diagnose-first instruction naming them, so a thrashing generator stops patching symptoms.
        const escalateIds = assertionsToEscalate(st.assertionFailStreak ?? {}, ev.verdict, ASSERTION_ESCALATE_AFTER);
        feedback = renderPatchFeedback(ev.verdict, escalateIds.length ? { escalateAssertionIds: escalateIds } : {});
        if (escalateIds.length) {
          detail(`${item.id}: escalating assertion(s) ${escalateIds.map((i) => `#${i}`).join(", ")} (streak ≥ ${ASSERTION_ESCALATE_AFTER}) for round ${st.round + 1}.`);
        } else {
          detail(`${item.id}: patching for round ${st.round + 1}.`);
        }
      }
      void dev;
    }
    evalSim?.release();
    if (stopRun || pausedRun) break; // provider limit OR interactive checkpoint — resumable

    // (Q7c) The item just completed (terminal either way): one memory note when any evaluated
    // round showed a claims-vs-verdict calibration gap, so future generators self-report honestly.
    if (claimGapIds.length) {
      await appendItemLearning(st, item, {
        item: item.id,
        kind: "note",
        detail: `calibration gap: the generator's assertionsClaimed contradicted the evaluator on ${claimGapIds.length} assertion(s) (ids ${claimGapIds.join(", ")}) — self-reported passes ran hot; verify before claiming.`,
        at: stamp(),
      });
    }
    warnZeroCostUsdIneffective(item.id, st);

    // `haltOnBudget`/pass mutate st.status through a closure, which defeats TS's
    // flow narrowing here — read it back through the declared union.
    const finalStatus = st.status as ItemState["status"];
    if (finalStatus !== "passed" && finalStatus !== "budget_exceeded") {
      st.status = "failed";
      if (lastBlocked) {
        // Inconclusive, not a behavioral failure: the exercise never ran, so we couldn't verify.
        warn(`${item.id} is INCONCLUSIVE — the exercise was BLOCKED (could not run; environment, not the artifact) and it was never verified within ${ctx.config.build.maxRoundsPerItem} rounds. Needs human attention; not a behavioral failure.`);
        await appendItemLearning(st, item, {
          item: item.id,
          kind: "note",
          detail: `INCONCLUSIVE after ${ctx.config.build.maxRoundsPerItem} rounds — exercise BLOCKED (never ran); not verified, not a behavioral failure. $${(st.costUsd ?? 0).toFixed(3)} spent.`,
          at: stamp(),
        });
      } else {
        warn(`${item.id} did not pass within ${ctx.config.build.maxRoundsPerItem} rounds (best score ${st.lastScore ?? 0}).`);
        await appendItemLearning(st, item, {
          item: item.id,
          kind: "failed",
          detail: `did not pass in ${ctx.config.build.maxRoundsPerItem} rounds; best score ${st.lastScore ?? 0}, ${st.pivots} pivot(s), $${(st.costUsd ?? 0).toFixed(3)} spent.`,
          at: stamp(),
        });
      }
      // Alongside the failed/inconclusive line: the config-gated transferable technique from history.
      await maybeDistillTechnique(st, item, "failed");
      // Best-round ratchet: end holding the BEST round's code, not the last round's.
      const settled = await settleWorkspace(st, item);
      // Ledger the terminal outcome for the final round: an INCONCLUSIVE (blocked/ungraded) item
      // carries no behavioral verdict (null); a genuine behavioral FAIL carries the last grade.
      await ledger({
        ...(settled.restore ? { restore: settled.restore } : {}),
        round: st.round,
        kind: roundKind,
        decision: lastRoundInconclusive ? "terminal-inconclusive" : "terminal-fail",
        score: roundEval?.score ?? st.lastScore ?? null,
        verdict: lastRoundInconclusive ? null : roundEval?.verdict ?? "fail",
        verdictPath: roundEval?.verdictPath ?? null,
        reason: lastRoundInconclusive
          ? `inconclusive after ${ctx.config.build.maxRoundsPerItem} round(s) — no behavioral signal (blocked / all or most assertions un-run)`
          : `did not pass in ${ctx.config.build.maxRoundsPerItem} round(s); best score ${st.lastScore ?? 0}, ${st.pivots} pivot(s)`,
        cost: st.costUsd ?? null,
      });
      // Structured stop report for the rounds-exhausted terminalization (failed OR blocked/
      // inconclusive) — distinct reason + next action from the budget path.
      const maxR = ctx.config.build.maxRoundsPerItem;
      await writeBuildStop(st, item, lastBlocked
        ? {
            outcome: "inconclusive",
            reason: `exercise BLOCKED (inconclusive — could not run; environment, not the artifact) and never verified within build.maxRoundsPerItem ${maxR} round(s)`,
            nextAction: "Fix the exercise environment so the contract can be verified, then resume the item.",
            workspace: settled.workspace,
          }
        : {
            outcome: "failed",
            reason: `did not pass within build.maxRoundsPerItem ${maxR} round(s)`,
            nextAction: `Pivot the approach or split the item; raise build.maxRoundsPerItem (currently ${maxR}) to allow more rounds.`,
            workspace: settled.workspace,
          });
    }
    await ctx.store.save();

    // A run cap stopped the run on this item: no item gate, no next item.
    if (runCapped) break;

    // ── Interactive: ITEM gate — pause before advancing to the next item (the item just
    // terminalized: passed / failed / budget_exceeded). No pause after the final item. ──
    if (await maybeItemGate(item, st)) { pausedRun = true; break; }
  }
  setActiveItem(undefined); // close the last item's elapsed segment

  // Stopped at the human's request (`item` gate "stop"): stay in phase "build" — NOT done —
  // with no pause set, so a plain `sparra build` resumes from the NEXT item.
  // Summary.
  const states = Object.values(b.build.items);
  const passed = states.filter((s) => s.status === "passed").length;
  const failed = states.filter((s) => s.status === "failed").length;
  const budgetHalted = states.filter((s) => s.status === "budget_exceeded").length;
  const blocked = states.filter((s) => s.status === "blocked").length;
  // Truthful across resumes: spend + wall-clock come from PERSISTED state, not this process's tally.
  const runTotalsLine = (): string =>
    `cumulative $${currentRunSpend().toFixed(3)} · wall-clock ${formatMinutes(b.build.runElapsedMs ?? 0)}`;

  // ── Stopped by a RUN cap: stay in phase "build" (resumable), untouched items stay pending, and a
  // run stop summary is persisted. Outranks every interactive pause (none was written). ──
  // (`runCapped` is set inside closures, which defeats TS's flow narrowing — read it as boolean.)
  if ((runCapped as boolean) && b.build.runStop) {
    const rs: RunStop = b.build.runStop;
    rs.spentUsd = currentRunSpend();
    rs.elapsedMs = b.build.runElapsedMs ?? 0;
    b.build.currentItem = undefined;
    // Materialize never-visited items as explicit `pending` entries so state, status and the summary
    // agree on what remains (a fresh pending state — identical to what a resume would create).
    for (const it of ordered) b.build.items[it.id] ??= freshItemState();
    await ctx.store.save();

    const haltedSt = b.build.items[rs.haltedItem];
    const pendingSteps = (s: ItemState | undefined): string[] => {
      const a = s?.acceptance ?? {};
      return [
        ...(!a.reconciled ? ["reconcile"] : []),
        ...(!a.measured && ctx.config.measure.enabled && ctx.config.measure.command ? ["measure"] : []),
        ...(!a.committed ? ["commit"] : []),
        ...(!a.memoryAppended ? ["memory"] : []),
      ];
    };
    const haltedReport = ctx.paths.stopReportFile(runId, rs.haltedItem);
    const report: RunStopReportInput = {
      runId,
      cap: rs.cap,
      capValue: rs.capValue,
      haltedAt: rs.haltedAt,
      spentUsd: rs.spentUsd,
      elapsedMs: rs.elapsedMs,
      completed: ordered
        .filter((it) => b.build.items[it.id]?.status === "passed")
        .map((it) =>
          it.id === rs.haltedItem && rs.haltedItemStatus === "passed" ? { id: it.id, pendingSteps: pendingSteps(haltedSt) } : { id: it.id }
        ),
      ...(rs.haltedItemStatus === "budget_exceeded"
        ? { halted: { id: rs.haltedItem, ...(exists(haltedReport) ? { stopReportPath: path.relative(ctx.root, haltedReport) } : {}) } }
        : {}),
      untouched: ordered.filter((it) => b.build.items[it.id]?.status === "pending").map((it) => it.id),
      otherTerminal: ordered
        .filter((it) => it.id !== rs.haltedItem)
        .map((it) => ({ id: it.id, status: b.build.items[it.id]?.status ?? "pending" }))
        .filter((o) => o.status !== "passed" && o.status !== "pending"),
      nextAction: `Raise ${rs.cap} (currently ${rs.capValue}) — or set it to 0 — then re-run \`sparra build\`: it resumes the untouched items${
        rs.haltedItemStatus === "passed" ? ` and finishes ${rs.haltedItem}'s pending acceptance steps` : ""
      }. Items already budget_exceeded stay so.`,
    };
    const written = await d.writeRunStopReport({ filePath: ctx.paths.runStopReportFile(runId), input: report, warn });

    banner("BUILD STOPPED — run cap");
    warn(
      `Stopped by ${rs.cap} (${rs.capValue}) during ${rs.haltedAt} of ${rs.haltedItem} — ` +
        (rs.haltedItemStatus === "passed" ? `the run stopped after accepting it.` : `halted budget_exceeded.`)
    );
    ok(
      `${passed}/${items.length} items passed${failed ? `, ${failed} failed` : ""}${budgetHalted ? `, ${budgetHalted} over budget` : ""}${blocked ? `, ${blocked} blocked` : ""}, ${report.untouched.length} untouched. ${runTotalsLine()}`
    );
    if (written.written && written.path) info(`run stop report: ${path.relative(ctx.root, written.path)}`);
    info(`Raise ${rs.cap} and re-run \`sparra build\` to resume the untouched items.`);
    return finish({ passed, failed, budgetExceeded: budgetHalted, blocked, total: items.length, runId, runCap: { cap: rs.cap, haltedItem: rs.haltedItem } });
  }

  if (humanStop) {
    banner("BUILD STOPPED — by you");
    info("Stopped at your request. Re-run `sparra build` to resume from the next item.");
    return finish({ passed, failed, budgetExceeded: budgetHalted, blocked, total: items.length, runId });
  }

  // Paused at an interactive checkpoint (`--step`): stay in phase "build" — NOT done — and tell
  // the human what to edit. Resume with `sparra build` once they've recorded a decision.
  if (pausedRun) {
    banner("BUILD PAUSED — waiting for you");
    info(
      `Paused at an interactive checkpoint. Review/edit the steering folder under ` +
        `${path.relative(ctx.root, path.join(ctx.paths.dir, "interactive", runId))}, then re-run \`sparra build\` to continue.`
    );
    return finish({ passed, failed, budgetExceeded: budgetHalted, blocked, total: items.length, runId });
  }

  // Paused on a provider limit (auto-restart exhausted): stay in phase "build" — NOT done — so
  // the work is resumable. State (including the mid-flight item and limit windows) is on disk.
  if (stopRun && notStartedStop) {
    banner("BUILD PAUSED — a session could not start");
    warn("The reason is in the warning above. State is saved; fix the cause and re-run `sparra build` to resume from where it stopped.");
    return finish({ passed, failed, budgetExceeded: budgetHalted, blocked, total: items.length, runId });
  }
  if (stopRun) {
    banner("BUILD PAUSED — provider limit");
    warn(`Paused after ${restarts} auto-restart wait(s) (limit ${AUTO_RESTART_MAX_RESTARTS}). State is saved; re-run \`sparra build\` to resume from where it stopped.`);
    return finish({ passed, failed, budgetExceeded: budgetHalted, blocked, total: items.length, runId });
  }

  // An interactive pause set by a PRIOR run can survive if this run didn't touch that item
  // (e.g. `--only <other>`). Don't mark the build done — that would orphan the pause; stay in
  // phase "build" so a plain `sparra build` resumes the paused item.
  if (b.build.paused) {
    banner("BUILD — paused item remains");
    warn(
      `Item ${b.build.paused.itemId} is still paused at an interactive checkpoint (not part of this run). ` +
        `Run \`sparra build\` (no --only) to resume it, or \`sparra build --fresh\` to start over.`
    );
    return finish({ passed, failed, budgetExceeded: budgetHalted, blocked, total: items.length, runId });
  }

  b.build.currentItem = undefined;
  await ctx.store.transition("done", true);

  banner("BUILD COMPLETE");
  ok(
    `${passed}/${items.length} items passed${failed ? `, ${failed} failed` : ""}${budgetHalted ? `, ${budgetHalted} over budget` : ""}${blocked ? `, ${blocked} blocked` : ""}. ${runTotalsLine()}`
  );
  for (const item of items) {
    const s = b.build.items[item.id];
    const mark =
      s?.status === "passed"
        ? color.green("✓")
        : s?.status === "failed"
        ? color.red("✗")
        : s?.status === "budget_exceeded"
        ? color.yellow("$")
        : s?.status === "blocked"
        ? color.gray("⊣")
        : color.yellow("•");
    detail(
      `${mark} ${item.id} ${item.title} — ${s?.status}${s?.status === "blocked" ? ` by ${(s.blockedBy ?? []).join(", ")}` : ""} (rounds ${s?.round}, pivots ${s?.pivots}, score ${s?.lastScore ?? "-"}, $${(s?.costUsd ?? 0).toFixed(3)}, ${s?.tokensUsed ?? 0} tok)`
    );
  }
  info(`traces:    ${path.relative(ctx.root, traceDir)}`);
  info(`changelog: ${path.relative(ctx.root, ctx.paths.changelog)}`);
  if (exists(ctx.paths.proposals)) info(`proposals: ${path.relative(ctx.root, ctx.paths.proposals)} (out-of-scope items for you)`);
  if (b.build.branch) {
    info(`Work is on branch ${color.bold(b.build.branch)} — Sparra did NOT commit to your main branch.`);
    detail(b.build.workspaceNote ?? "");
  }
  info("Review the work, then `sparra reflect` to improve the prompts from this run's traces.");

  return finish({ passed, failed, budgetExceeded: budgetHalted, blocked, total: items.length, runId });
}

/** Read frozen plan for callers that want a quick sanity check. */
export async function frozenPlanExists(ctx: Ctx): Promise<boolean> {
  return (await readText(ctx.paths.frozenPlan)) != null;
}
