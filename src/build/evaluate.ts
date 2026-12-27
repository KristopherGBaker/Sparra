import type { Ctx } from "../context.ts";
import { fill, loadPrompt } from "../prompts.ts";
import { getBackend, runSession } from "../sdk/session.ts";
import type { RunResult, RunSessionParams } from "../sdk/session.ts";
import { boundIdleTimeout, type IdleTimeout, type LimitHit, type SessionNotStarted } from "../sdk/backend.ts";
import { evaluatorGuard } from "../sdk/guard.ts";
import { skillsForRole } from "../sdk/skills.ts";
import { buildExerciser, exerciseRunInstruction, type Exerciser } from "../sdk/exercise.ts";
import type { ReservedSimulator } from "./simulatorPool.ts";
import { redactLeaseSecrets, redactLeaseSecretsDeep } from "./touchstoneLease.ts";
import {
  snapshotArtifact,
  enforceArtifactIntegrity,
  realIntegrityDeps,
  splitIntegrityEntries,
  integrityWriteClause,
  type IntegrityDeps,
} from "./integrity.ts";
import { appleSandboxWarning, exerciseSandboxMode, fullAccessRefusalWarning } from "./exerciseScratch.ts";
import { isLinkedWorktree } from "../util/git.ts";
import { buildReadDirs } from "./readscope.ts";
import { budgetExceeded, costUsdOrZero } from "./budget.ts";
import { extractAllJson, extractJsonWhere } from "../util/extract.ts";
import { reaskBudgetUsd, reportReaskOverrides, verdictReaskPrompt } from "./jsonReask.ts";
import { readText, writeText } from "../util/io.ts";
import { info, ok, warn } from "../util/log.ts";
import { readMemory, memorySection } from "../memory.ts";
import {
  readHoldout,
  holdoutSection,
  redactHoldout,
  holdoutLines,
  holdoutId,
  normalizeHoldout,
  renderRetiredHoldouts,
  parseRetiredHoldouts,
} from "./holdout.ts";
import { assertionBullet, redactAssertion, redactAssertionId, redactRawAssertionIds, structuredEvidenceFrom } from "./structuredEvidence.ts";
import { RETIRED_HOLDOUT_INSTRUCTION } from "./contract.ts";
import { failReason, failReasonLine } from "./failReason.ts";
import { calibrationText, existingTestsText, rubricText } from "./modeText.ts";
import { assertionKey, assertionKeySet, normalizeUnrunIds, verdictAssertionIds } from "./assertionId.ts";
import { RUBRIC_CRITERIA, type AssertionId, type ExerciseStatus, type HoldoutContradiction, type RetiredHoldout, type Verdict, type WorkItem } from "./types.ts";
import { idleTimeoutMs, type RoleConfig, type SparraConfig } from "../config.ts";
import { createSandboxSessionEnv, detectJudgeStack, judgeCapabilityNotesText, withJudgeSandboxFlag } from "./judgeScratch.ts";
import { resolveScratchHome, scratchHomeGateEnv, scratchHomeGatesOnlyError, scratchHomeSessionEnv, scratchHomeSessionMode } from "./scratchHome.ts";
import { guardedPathsWarning, renderGuardedPathsSection, resolveGuardPaths, startGuardWatch } from "./guardPaths.ts";
import { SCRATCH_DIR_ENV } from "../util/scratch.ts";
import { accrueResumedSegment, reportsCumulativeOnResume } from "./sessionCost.ts";
import { assembleEvidencePlan, evidenceWarnings, prepareHarnessEvidence, unfinishedTestGates, type EvidenceDeps } from "./evidence.ts";
import { DEFAULT_MAX_UNRUN_FRACTION, unrunShare } from "./unrunShare.ts";
import {
  evaluatorModeClause,
  evaluatorModeLine,
  evaluatorTaskInstruction,
  inspectReadingLine,
  resolveEvaluatorMode,
  type EvaluatorModeResolution,
} from "./evaluatorMode.ts";
import type { EvaluatorMode } from "../config.ts";

export interface EvalOutput {
  verdict: Verdict;
  raw: string;
  sessionId: string;
  /** Set when the session failed on a provider rate/usage limit — the build loop waits + retries. */
  limitHit?: LimitHit;
  /** Set when the judge went idle twice (one retry). INFRASTRUCTURE: `verdict` is a placeholder the
   *  round loop never consumes — no FAIL round, no verdict file. Strings bounded + holdout-redacted. */
  idleTimeout?: IdleTimeout;
  /** Set when the backend refused to start the judge's session (pre-spend). INFRASTRUCTURE like
   *  `idleTimeout`: `verdict` is a placeholder the round loop never consumes — no FAIL round, no
   *  verdict file, no re-ask. */
  sessionNotStarted?: SessionNotStarted;
  costUsd: number;
  tokens: number;
  /** Bundle rounds only (`evidence` mode, or the `harnessEvidence` seam): the persisted runner-owned
   *  evidence bundle (JSON under `.sparra/evidence/`). Absent otherwise or when the write failed. */
  evidencePath?: string;
  /** The requested / effective evaluator mode and the `auto` reason (`src/build/evaluatorMode.ts`).
   *  Always set by `evaluateItem`; optional so injected build-loop fakes needn't carry it. */
  evaluatorMode?: EvaluatorModeResolution;
  /** Set when the verdict file could NOT be written (ENOSPC, EACCES…): the error line, which says
   *  plainly `verdict NOT written … not auditable`. The verdict above is still the real, redacted
   *  one; the build loop records no `verdictPath` for this round. */
  verdictWriteError?: string;
}

/** Normalize the rubric weights and compute the weighted total ourselves (don't trust model arithmetic). */
function computeWeighted(ctx: Ctx, scores: Verdict["scores"]): number {
  const w = ctx.config.rubric.weights;
  const sum = w.design + w.originality + w.craft + w.functionality || 1;
  const total =
    (scores.design * w.design + scores.originality * w.originality + scores.craft * w.craft + scores.functionality * w.functionality) / sum;
  return Math.round(total * 10) / 10;
}

function parseExerciseStatus(v: unknown): ExerciseStatus {
  return v === "blocked" || v === "mixed" ? v : "ran";
}

/** Case/whitespace-folded normalization for the contract-clause resolution check. */
function foldForMatch(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Is a CONTRACT-CONTRADICTED entry's cited `contractClause` VALID? It must resolve to actual text
 * in the round's `contractText` (case/whitespace-folded substring) AND be DISTINCTIVE — ≥ 20
 * non-whitespace chars spanning ≥ 4 words after normalization — so a generic/partial token (`the`,
 * `must`) that merely appears in the contract never qualifies. Missing/empty → invalid.
 */
export function isValidContradictionClause(clause: string, contractText: string): boolean {
  const folded = foldForMatch(clause);
  if (!folded) return false;
  const nonWs = folded.replace(/\s/g, "").length;
  const words = folded.split(" ").filter(Boolean);
  if (nonWs < 20 || words.length < 4) return false;
  return foldForMatch(contractText).includes(folded);
}

/** Parse the raw `holdoutContradictions` array off a model verdict into typed entries (defensive:
 *  ignores non-array / non-object junk). */
function parseHoldoutContradictions(v: unknown): HoldoutContradiction[] {
  const raw = (v as { holdoutContradictions?: unknown })?.holdoutContradictions;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((e) => e && typeof e === "object")
    .map((e) => ({
      holdout: String((e as { holdout?: unknown }).holdout ?? ""),
      contractClause: String((e as { contractClause?: unknown }).contractClause ?? ""),
      reason: String((e as { reason?: unknown }).reason ?? ""),
    }));
}

/** Read the durable retirement records persisted by rounds BEFORE `round` for this item (the verdict
 *  channel under `.sparra/verdicts/`). Resume-safe: reads from disk, so a reload between rounds still
 *  threads the record. Deduped by `holdoutId` (a holdout retired once stays retired). */
export async function readPriorRetirements(ctx: Ctx, itemId: string, round: number, runId?: string): Promise<RetiredHoldout[]> {
  const byId = new Map<string, RetiredHoldout>();
  for (let r = 1; r < round; r++) {
    const text = await readText(ctx.paths.verdictFile(itemId, r, runId));
    if (!text) continue;
    for (const rec of parseRetiredHoldouts(text)) if (!byId.has(rec.holdoutId)) byId.set(rec.holdoutId, rec);
  }
  return [...byId.values()];
}

/** Compose the RETIRED-HOLDOUT re-grade block injected into a later round's evaluator task. "" when
 *  nothing was retired (anti-no-op: a first round injects no marker). */
function retirementBlock(records: RetiredHoldout[]): string {
  if (!records.length) return "";
  return `\n${RETIRED_HOLDOUT_INSTRUCTION}\n\nRETIRED HOLDOUTS (settled — do not re-raise):\n${renderRetiredHoldouts(records)}\n`;
}

function unrunIdsFrom(v: unknown, resolve?: (raw: unknown) => AssertionId): AssertionId[] {
  const raw = v as { unrunAssertionIds?: unknown; unRunAssertionIds?: unknown; unrunAssertions?: unknown };
  const arr = raw?.unrunAssertionIds ?? raw?.unRunAssertionIds ?? raw?.unrunAssertions;
  return normalizeUnrunIds(arr, resolve);
}

function runnableAssertions(assertions: Verdict["assertions"], unrunIds: AssertionId[]): Verdict["assertions"] {
  const unrun = assertionKeySet(unrunIds);
  return assertions.filter((a) => !unrun.has(assertionKey(a.id)));
}

/** How much verdict signal an object carries: any of `scores` (object), `verdict`, `weightedTotal`. */
function verdictSignal(o: Record<string, unknown>): number {
  return (o.scores && typeof o.scores === "object" ? 1 : 0) + ("verdict" in o ? 1 : 0) + ("weightedTotal" in o ? 1 : 0);
}

/** Among all parsed JSON blocks, the one bearing the MOST verdict signal — so an incidental
 *  command-output/config object (zero signal) is never mistaken for the verdict. Returns undefined
 *  when NO block carries any signal (then the wrong-shape re-ask falls back to the generic prompt). */
function bestVerdictLike(blocks: unknown[]): Record<string, unknown> | undefined {
  let best: Record<string, unknown> | undefined;
  let bestScore = 0;
  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    const o = b as Record<string, unknown>;
    const s = verdictSignal(o);
    if (s > bestScore) {
      bestScore = s;
      best = o;
    }
  }
  return best;
}

/** Which required verdict fields the candidate is missing/invalid — distinguishing a missing/
 *  non-object `scores` from a missing `verdict`/`weightedTotal` — to name in the targeted re-ask. */
function missingVerdictFields(candidate: Record<string, unknown>): string[] {
  const missing: string[] = [];
  if (!candidate.scores || typeof candidate.scores !== "object") missing.push("scores");
  if (!("verdict" in candidate) && !("weightedTotal" in candidate)) missing.push("verdict");
  return missing;
}

/**
 * The adversarial evaluator EXERCISES the artifact (via the pluggable exerciser)
 * and grades it against the agreed contract + rubric. Returns a structured verdict
 * with the weighted total recomputed by us. A Touchstone lease handle the model or a gate echoed is
 * redacted from the verdict file and from the returned verdict/raw (they feed state, attempts, stop
 * reports, memory and generator feedback).
 */
export async function evaluateItem(args: Parameters<typeof evaluateItemUnredacted>[0]): Promise<EvalOutput> {
  const write = args.writeTextFn ?? writeText;
  const out = await evaluateItemUnredacted({ ...args, writeTextFn: (file, content) => write(file, redactLeaseSecrets(content)) });
  return redactLeaseSecretsDeep(out);
}

async function evaluateItemUnredacted(args: {
  ctx: Ctx;
  item: WorkItem;
  contractText: string;
  workspaceDir: string;
  round: number;
  /** The build run id (`ctx.store.data.build.runId`). When given, the verdict file lands in a
   *  RUN-SCOPED subdir so two build runs that reuse item ids never clobber each other; a resumed run
   *  reuses the same id and keeps writing alongside its own earlier rounds. */
  runId?: string;
  traceDir: string;
  traceSeq: number;
  /** Prior learnings to inject (the build loop's per-item read: recent memory.md text, or
   *  path-ranked memory.jsonl records under `memory.retrieval: "relevant"`). When omitted, falls
   *  back to reading memory.md. */
  priorLearnings?: string;
  /** Per-session USD budget (remaining item budget). Defaults to the per-item cap. */
  maxBudgetUsd?: number;
  /** Evaluator role to use; defaults to `roles.evaluator`. The build loop passes a fallback
   *  model here when the primary evaluator's backend is in a limit window. */
  role?: RoleConfig;
  /** Injectable for tests; defaults to the real SDK session. */
  runSessionFn?: (p: RunSessionParams) => Promise<RunResult>;
  /** Injectable for tests; defaults to the real git/fs source-integrity deps. */
  integrityDeps?: IntegrityDeps;
  /** Injectable for tests; defaults to the real `buildExerciser`. Lets a test assert the
   *  harness-status override without driving a live model through run_command. */
  buildExerciserFn?: (
    config: SparraConfig,
    workspaceDir: string,
    opts?: { inProcessMcp?: boolean; envFn?: () => Record<string, string> | undefined; simulator?: ReservedSimulator }
  ) => Exerciser;
  /** The pool simulator the build loop reserved for this call (`exercise.ios.simulators`); its
   *  hand-over env already rides `ctx.config.build.env`. Named in the iOS guidance. */
  simulator?: ReservedSimulator;
  /** Retirement records from prior rounds to thread into THIS round (RETIRED-HOLDOUT no-whipsaw).
   *  Normally supplied by the build loop from the durable verdict channel; when omitted, evaluateItem
   *  reads them itself from disk (`readPriorRetirements`, resume-safe). */
  priorRetirements?: RetiredHoldout[];
  /** HOW this evaluator obtains its evidence; overrides `evaluator.mode` (default `auto`, resolved on
   *  THIS call's role, so the build loop's fallback pick re-resolves every round). */
  evaluatorMode?: EvaluatorMode;
  /** Seam: compute the `[HARNESS EVIDENCE]` bundle whatever the mode (it drives the exercise status
   *  only in `evidence` mode). Ignored in `inspect`. Unset → the mode decides. */
  harnessEvidence?: boolean;
  /** Injectable seams for the evidence bundle (tests fake the runner/git/clock). */
  harnessEvidenceDeps?: Partial<EvidenceDeps>;
  /** Injectable for tests: the verdict-file writer (default: the real `writeText`). */
  writeTextFn?: (file: string, content: string) => Promise<void>;
}): Promise<EvalOutput> {
  const { ctx, item, contractText, workspaceDir, round } = args;
  const role = args.role ?? ctx.config.roles.evaluator;
  const run = args.runSessionFn ?? runSession;
  // Capability-driven exercise wiring: only a backend that can HOST the in-process exercise MCP
  // server (createSdkMcpServer via req.mcpServers) gets it attached — on a backend without
  // inProcessMcp (Codex) the server is silently dropped, so we degrade to native-runner guidance and
  // never attach the phantom tool. Resolve via the SAME registry `runSession` uses (no hardcoded id).
  const inProcessMcp = getBackend(role.backend).capabilities.inProcessMcp;
  // HOW the judge gets its evidence — resolved for THIS role's backend. Counting the bundle's commands
  // is a pure read of the contract + config (nothing runs).
  const requestedMode = args.evaluatorMode ?? ctx.config.evaluator?.mode ?? "auto";
  const maxUnrunFraction = ctx.config.evaluator?.maxUnrunFraction ?? DEFAULT_MAX_UNRUN_FRACTION;
  // Only relax the Codex exercise sandbox on an isolated-checkout boundary — a Sparra build branch
  // OR a linked git worktree (the integrity guard needs git to revert). The relaxed mode is the one
  // `exercise.sandbox` requests: workspace-write (default) or the opt-in danger-full-access for a
  // gate Seatbelt denies outright (iOS/CoreSimulatorService). Either way the request carries
  // `exerciseScratch` + arms the source-integrity guard. `isLinkedWorktree` is computed lazily.
  // An `inspect` judge executes nothing, so it never gets the relaxed sandbox (read-only, no scratch)
  // and none of the exercise-sandbox warnings apply to it. Decided on the REQUESTED mode (only an
  // explicit `inspect` resolves to `inspect`), because `auto` needs the sandbox to resolve.
  const exerciseMode = exerciseSandboxMode({
    judge: requestedMode !== "inspect",
    sandbox: ctx.config.exercise.sandbox,
    hasBranch: !!ctx.store.data.build.branch,
    isWorktree: () => isLinkedWorktree(workspaceDir),
  });
  const hasOsSandbox = getBackend(role.backend).capabilities.sandbox;
  const apple = detectJudgeStack(workspaceDir).apple;
  const evidencePlan = assembleEvidencePlan(ctx, contractText, workspaceDir);
  const modeRes = resolveEvaluatorMode({
    requested: requestedMode,
    inProcessMcp,
    mechanism: ctx.config.exercise.mechanism,
    evidenceCommandCount: evidencePlan.commands.length,
    osSandbox: hasOsSandbox,
    exerciseSandbox: exerciseMode,
    apple,
    rejectedVerifyLines: evidencePlan.rejected,
    verifySectionMissing: evidencePlan.missingSection,
  });
  const mode = modeRes.effective;
  const inspect = mode === "inspect";
  // `evaluator.scratchHome` / `evaluator.guardPaths` (config only in the build loop): the guard's
  // before-snapshot precedes the gates; the runner's commands get the scratch home made with the session
  // scratch (created up front only when on, so the gates can use it — off keeps today's order).
  const guardWatch = (() => {
    const paths = resolveGuardPaths(ctx.config, undefined);
    return paths.length ? startGuardWatch(paths) : undefined;
  })();
  const homeOn = resolveScratchHome(ctx.config, undefined);
  const sandboxEnvOpts = { unitWorktrees: ctx.store?.data?.build?.unitWorktrees, ...(homeOn ? { scratchHome: true } : {}) };
  const homeSessionEnv = homeOn ? withJudgeSandboxFlag(createSandboxSessionEnv(ctx.config, workspaceDir, sandboxEnvOpts)) : undefined;
  const homeScratch = homeSessionEnv?.[SCRATCH_DIR_ENV];
  const gateEnv = homeScratch ? scratchHomeGateEnv(ctx.config, homeScratch) : undefined;
  const exerciser = (args.buildExerciserFn ?? buildExerciser)(ctx.config, workspaceDir, {
    inProcessMcp,
    ...(gateEnv ? { envFn: () => gateEnv } : {}),
    ...(args.simulator ? { simulator: args.simulator } : {}),
  });
  const exerciseScratch = exerciseMode !== "read-only";
  const refusal = inspect
    ? undefined
    : fullAccessRefusalWarning({
        requested: ctx.config.exercise.sandbox,
        mode: exerciseMode,
        roleLabel: `evaluator-${item.id}`,
      });
  if (refusal) warn(refusal);
  // Once per evaluator run, before the session (it doesn't need the verdict); recorded in the verdict
  // header below — the build loop's `EvalOutput` has no `errors` channel.
  const appleWarning = appleSandboxWarning({
    hasOsSandbox,
    mode: exerciseMode,
    apple,
    mechanism: ctx.config.exercise.mechanism,
    refused: !!refusal,
    roleLabel: `evaluator-${item.id}`,
    evaluatorMode: mode,
  });
  if (appleWarning) warn(appleWarning);
  const integrityDeps = args.integrityDeps ?? realIntegrityDeps();

  const system = fill(await loadPrompt(ctx.paths, "evaluator"), {
    EXERCISE_GUIDANCE: exerciser.guidance,
    // Backend-aware PROCESS-step run-instruction: a no-inProcessMcp evaluator's STATIC template must
    // carry NO `mcp__exercise__` mandate (it has no such tool) — same `inProcessMcp` flag threaded above.
    EXERCISE_RUN_INSTRUCTION: exerciseRunInstruction(inProcessMcp),
    EVALUATOR_MODE: evaluatorModeClause(mode),
    EXISTING_TESTS: existingTestsText(ctx),
    RUBRIC: rubricText(ctx),
    CALIBRATION: calibrationText(ctx),
  });
  const memory = memorySection(args.priorLearnings ?? (await readMemory(ctx.paths)));
  const holdoutText = await readHoldout(ctx);
  const holdout = holdoutSection(holdoutText);
  // RETIRED-HOLDOUT threading: later rounds inject the settled retirements (no whipsaw). Read from
  // the durable verdict channel on disk when the build loop didn't pass them (resume-safe).
  const priorRetirements = args.priorRetirements ?? (await readPriorRetirements(ctx, item.id, round, args.runId));
  const retirement = retirementBlock(priorRetirements);

  // KNOWN-limits block for THIS judge. A no-OS-sandbox Claude backend gets no sandbox-policy rows but
  // still receives the KNOWN RUNNER LIMITS note (the vitest worker/reporter-RPC CPU-saturation flake).
  // A sandboxed Codex judge additionally is told up front that e.g. unix-domain-socket LISTEN is
  // policy-denied even with a writable scratch TMPDIR, so a socket-dependent gate is UN-RUN, not re-proved.
  const capabilityNotes = judgeCapabilityNotesText({
    backendId: role.backend ?? "claude",
    hasOsSandbox: getBackend(role.backend).capabilities.sandbox,
    sandboxMode: exerciseMode,
    scratchEnabled: exerciseScratch,
    workspaceDir,
  });

  // Harness evidence (`evidence` mode, or the seam — never `inspect`): run the gates (a failing one
  // once more) before the integrity snapshot and the session, so their caches/writes are part of the
  // snapshot baseline and never attributed to the evaluator. Tracked files changed while a gate ran are
  // put back inside the bundle step only in an isolated linked worktree (in place they are left as
  // they are); either way the baseline below is taken AFTER the bundle.
  const evidence = !inspect && (mode === "evidence" || args.harnessEvidence)
    ? await prepareHarnessEvidence(
        ctx, workspaceDir, contractText, ctx.paths.evidenceFile(item.id, round, args.runId), args.harnessEvidenceDeps,
        gateEnv ? { env: gateEnv } : {}
      )
    : undefined;
  const evidenceBlock = evidence ? `${evidence.block}\n` : "";
  const evidencePath = evidence?.evidencePath;

  const task = `Adversarially evaluate work item ${item.id}: ${item.title} (round ${round}).

The artifact is in: ${workspaceDir}

AGREED CONTRACT (grade against THIS, not the plan prose):
---
${contractText}
---
${holdout}${retirement}${memory}${capabilityNotes}${evidenceBlock}${evaluatorTaskInstruction(mode)}`;

  info(
    `Evaluating ${item.id} (round ${round}) with ${role.model} — ${mode === "exercise" ? `exercising via ${ctx.config.exercise.mechanism}` : `${mode} mode`}…`
  );
  // Snapshot the artifact surface before an exercise that may write (Codex workspace-write); the
  // source-integrity guard reverts + reports any artifact mutation the evaluator makes below.
  const snap = exerciseScratch ? snapshotArtifact(workspaceDir, integrityDeps) : undefined;
  const baseReq: RunSessionParams = {
    role: `evaluator-${item.id}-r${round}`,
    prompt: task,
    systemPrompt: system,
    backend: role.backend,
    model: role.model,
    effort: role.effort,
    cwd: workspaceDir,
    additionalDirectories: buildReadDirs(ctx, workspaceDir),
    tools: ["Read", "Glob", "Grep", "Bash"],
    // Writable-scratch session env: redirect TMPDIR / clang cache into a per-run scratch dir so a
    // read-only Codex sandbox / unwritable $HOME doesn't EPERM Vitest's temp writes, the tsx IPC
    // socket PATH, or clang's ModuleCache before the exercise runs; SWIFTPM_CACHE_DIR points at the
    // DURABLE worktree-local cache the provisioning prewarm filled, so an offline `swift build`
    // reuses it. NB: PATH writability only — the sandbox still denies unix-socket LISTEN as policy.
    // SPARRA_JUDGE_SANDBOX=1 (judge-only) makes the socket-dependent real-bin/tsx suites vitest-SKIP
    // under this evaluator, so the full suite is expected green and a nonzero exit is a real signal —
    // EXCEPT the runner worker/reporter-RPC-timeout signature (whole-file aborts on onTaskUpdate with
    // zero failing assertions = CPU saturation → UN-RUN), which the injected KNOWN RUNNER LIMITS carves out.
    // scratchHome: Codex's session gets the scratch home too (CODEX_HOME kept real); Claude/agy keep it.
    env: homeSessionEnv
      ? scratchHomeSessionEnv(homeSessionEnv, homeScratch!, role.backend ?? "claude")
      : withJudgeSandboxFlag(createSandboxSessionEnv(ctx.config, workspaceDir, sandboxEnvOpts)),
    skills: skillsForRole(ctx, "evaluator"),
    // Attach the in-process exercise server ONLY to a backend that can host it; a Codex evaluator
    // would silently drop it, so it exercises via its native runner (see guidance) instead. An
    // `inspect` judge executes nothing, so it gets no exercise tool at all.
    ...(inProcessMcp && !inspect ? { allowedTools: exerciser.allowedTools, mcpServers: exerciser.mcpServers } : {}),
    readOnly: true,
    ...(exerciseScratch ? { exerciseScratch: true } : {}),
    // Picks WHICH relaxed mode the scratch carve-out grants (see `codexSandboxMode`); omitted for
    // workspace-write so the default request shape is byte-identical to before the knob existed.
    ...(exerciseMode === "danger-full-access" ? { sandbox: "danger-full-access" as const } : {}),
    ...evaluatorGuard(ctx),
    maxTurns: ctx.config.build.maxTurnsPerSession,
    maxBudgetUsd: args.maxBudgetUsd ?? ctx.config.build.maxBudgetUsdPerItem,
    traceDir: args.traceDir,
    traceSeq: args.traceSeq,
    // Run-level idle stop (inherited by the JSON re-ask, which spreads baseReq).
    idleTimeoutMs: idleTimeoutMs(ctx.config.build),
  };
  let res = await run(baseReq);
  // An idle stop is infrastructure, not a grade: a read-only judge is re-run ONCE, fresh.
  let idleCost = 0;
  let idleTokens = 0;
  if (res.idleTimeout) {
    warn(`Evaluator for ${item.id} round ${round}: idle for ${res.idleTimeout.minutes} min — retrying once.`);
    idleCost = costUsdOrZero(res.costUsd);
    idleTokens = res.tokens;
    res = await run({ ...baseReq, resume: undefined, traceSeq: args.traceSeq + 1 });
  }
  let resultText = res.resultText;
  let costUsd = costUsdOrZero(res.costUsd) + idleCost;
  let tokens = res.tokens + idleTokens;
  if (res.sessionNotStarted) {
    // The backend refused to start the judge (pre-spend): INFRASTRUCTURE, like an idle stop — no
    // JSON re-ask, no forced FAIL, no verdict file. The build loop gives the round back and stops
    // (and is the one place that warns, so the reason is reported exactly once).
    return {
      verdict: {
        assertions: [],
        scores: { design: 0, originality: 0, craft: 0, functionality: 0 },
        weightedTotal: 0,
        verdict: "fail",
        unrunAssertionIds: [],
        blocking: [],
        notes: "infra-not-started",
      },
      raw: "",
      sessionId: res.sessionId,
      sessionNotStarted: res.sessionNotStarted,
      costUsd,
      tokens,
      ...(evidencePath ? { evidencePath } : {}),
      evaluatorMode: modeRes,
    };
  }
  if (res.idleTimeout) {
    // Still idle: the INFRA outcome — no JSON re-ask, no forced FAIL, no verdict file.
    warn(`Evaluator for ${item.id} round ${round}: idle again — stopping as an infrastructure outcome, not a FAIL.`);
    return {
      verdict: {
        assertions: [],
        scores: { design: 0, originality: 0, craft: 0, functionality: 0 },
        weightedTotal: 0,
        verdict: "fail",
        unrunAssertionIds: [],
        blocking: [],
        notes: "infra-idle",
      },
      raw: "",
      sessionId: res.sessionId,
      idleTimeout: boundIdleTimeout(res.idleTimeout, holdoutText ? (s) => redactHoldout(s, holdoutText) : undefined),
      costUsd,
      tokens,
      ...(evidencePath ? { evidencePath } : {}),
      evaluatorMode: modeRes,
    };
  }

  // Shape-aware: the verdict is the JSON with rubric scores — not just the last
  // fenced block (evaluator output is full of incidental JSON/command snippets).
  const isVerdict = (v: any) =>
    v && typeof v === "object" && v.scores && typeof v.scores === "object" && ("verdict" in v || "weightedTotal" in v);
  let parsed = extractJsonWhere<Verdict>(resultText, isVerdict);

  // JSON re-ask (build.jsonReask): resume the session ONCE when we couldn't parse a verdict.
  // Two shapes: NO parseable JSON at all → a generic "re-emit the JSON block" prompt; a JSON
  // block of the WRONG shape (≥1 block but none passes isVerdict) → a TARGETED prompt naming the
  // required fields the best verdict-like candidate is missing (a generic re-ask can't fix a
  // block that was already emitted). ONE resumed re-emit call inside this step; never on a
  // provider-limit reply (the round loop's fallback chain owns those), and skipped when this
  // session already exhausted the item budget. If the re-ask still yields no valid verdict,
  // behavior is today's forced-FAIL fallback below (unchanged).
  // Routed through the shared `reportReaskOverrides` `tightCap` (same mechanics as the writer/
  // evaluator re-asks in `roleRun.ts` and the generator turn-cap re-ask in `generate.ts`) so the
  // resumed turn is genuinely ONE turn, text-only, and its `maxBudgetUsd` is derived via
  // `reaskBudgetUsd` from this session's own observed cost — never a blind literal.
  const itemBudget = args.maxBudgetUsd ?? ctx.config.build.maxBudgetUsdPerItem;
  const allBlocks = extractAllJson(resultText);
  const noJson = allBlocks.length === 0;
  if (!parsed && !res.limitHit && ctx.config.build.jsonReask && !budgetExceeded(itemBudget, costUsd)) {
    const candidate = noJson ? undefined : bestVerdictLike(allBlocks);
    const reaskPrompt = candidate
      ? verdictReaskPrompt(missingVerdictFields(candidate))
      : "Your previous reply had no parseable JSON verdict. Re-emit ONLY the JSON block per your instructions — nothing else.";
    warn(
      `Evaluator for ${item.id} returned ${candidate ? "a wrong-shape" : "no parseable"} verdict — re-asking once for the JSON block.`
    );
    const retry = await run({
      ...baseReq,
      ...reportReaskOverrides({
        role: `evaluator-${item.id}-r${round}-reask`,
        sessionId: res.sessionId,
        prompt: reaskPrompt,
        tightCap: { maxBudgetUsd: reaskBudgetUsd(costUsd, itemBudget) },
      }),
    });
    // The re-ask RESUMES this session: on a backend that reports a resumed session cumulatively
    // (Claude) its figure already includes the first segment, so count only its own segment.
    const spend = accrueResumedSegment(
      { run: { costUsd, tokens }, session: { costUsd, tokens } },
      { costUsd: costUsdOrZero(retry.costUsd), tokens: retry.tokens },
      reportsCumulativeOnResume(role.backend)
    );
    costUsd = spend.run.costUsd;
    tokens = spend.run.tokens;
    const reparsed = extractJsonWhere<Verdict>(retry.resultText, isVerdict);
    if (reparsed) {
      parsed = reparsed;
      resultText = `${res.resultText}\n\n${retry.resultText}`;
    }
  }

  // INFRA guard: backend signalled a limit, empty completion, or 0-turn "never ran" AND no
  // parseable verdict was produced. Skip the forced-FAIL synthesis and disk write; surface
  // limitHit so build.ts onLimit gives the round back. A genuine model-ran-but-unparseable
  // result (numTurns>=1, no limitHit) falls through to the forced FAIL below — that IS a
  // fail-worthy signal (the model ran and produced garbage output, which is behavioral).
  if (!parsed && (res.limitHit || res.emptyCompletion || res.numTurns === 0)) {
    warn(`Evaluator for ${item.id} round ${round}: infra result (${res.limitHit?.kind ?? "empty-completion"}) — not consuming as a FAIL round.`);
    return {
      verdict: {
        assertions: [],
        scores: { design: 0, originality: 0, craft: 0, functionality: 0 },
        weightedTotal: 0,
        verdict: "fail",
        unrunAssertionIds: [],
        blocking: [],
        notes: "infra-retry",
      },
      raw: resultText,
      sessionId: res.sessionId,
      limitHit: res.limitHit,
      costUsd,
      tokens,
      ...(evidencePath ? { evidencePath } : {}),
      evaluatorMode: modeRes,
    };
  }

  // The harness — not the model's self-report — decides whether run_command/http_request
  // verifications actually ran (from real exit codes); when it's not "none" it OVERRIDES the
  // model's `exerciseStatus`, on both the parsed and the no-parseable-verdict paths below.
  // In `evidence` mode the harness-run bundle IS the exercise: its status overrides both the model's
  // self-report and any probe the exerciser observed.
  const harnessStatus = exerciser.exerciseStatus();
  const bundleStatus = mode === "evidence" ? evidence?.bundle.status : undefined;
  const decideStatus = (modelStatus: ExerciseStatus): ExerciseStatus =>
    bundleStatus ?? (harnessStatus !== "none" ? harnessStatus : modelStatus);

  let verdict: Verdict;
  // The model's own pass/fail (undefined = unparseable), for the harness-computed fail reason.
  let modelVerdict: "pass" | "fail" | undefined;
  let capNote = ""; // set when the anchor cap actually lowered the functionality score
  let retiredRecords: RetiredHoldout[] = []; // holdouts retired THIS round (for the durable file)
  if (!parsed || !parsed.scores) {
    warn(`Evaluator for ${item.id} returned no parseable verdict — treating as FAIL.`);
    verdict = {
      assertions: [],
      scores: { design: 0, originality: 0, craft: 0, functionality: 0 },
      weightedTotal: 0,
      verdict: "fail",
      // A missing verdict is a real failure, not a block — UNLESS the harness observed a blocked
      // exercise (then it's inconclusive, not a behavioral fail to feed back).
      exerciseStatus: decideStatus("ran"),
      unrunAssertionIds: [],
      blocking: ["Evaluator did not produce a parseable JSON verdict; re-run."],
      notes: "no verdict parsed",
    };
  } else {
    // Clamp scores and recompute the weighted total ourselves.
    for (const c of RUBRIC_CRITERIA) {
      const v = Number(parsed.scores[c] ?? 0);
      parsed.scores[c] = Math.max(0, Math.min(100, isFinite(v) ? v : 0));
    }
    // Ids are bounded to a short safe label, an unsafe one replaced by a collision-free positional id (holdout wall).
    const idsOf = verdictAssertionIds(Array.isArray(parsed.assertions) ? parsed.assertions.map((a) => (a as { id?: unknown })?.id) : []);
    const rawAssertions = Array.isArray(parsed.assertions)
      ? parsed.assertions.map((a, i) => ({
          id: idsOf.ids[i]!,
          pass: Boolean((a as { pass?: unknown })?.pass),
          evidence: String((a as { evidence?: unknown })?.evidence ?? ""),
          ...structuredEvidenceFrom(a),
        }))
      : [];
    const rawBlocking = Array.isArray(parsed.blocking) ? parsed.blocking.map((b) => String(b)) : [];

    // U3 — holdout RETIREMENT. A CONTRACT-CONTRADICTED flag whose cited clause is VALID (resolves to
    // real contract text AND is distinctive) removes that holdout from THIS round's grading (its
    // failed-assertion line excluded from the cap, its derived blocking line dropped, no fail-forcing)
    // and is persisted holdout-redacted, keyed by a stable holdoutId. An INVALID flag is NOT honored:
    // no retirement, the holdout stays live, and the invalid claim surfaces as its own blocking line.
    // SELECTIVE per-holdout: only the flagged holdout is retired; other failed holdouts stay live.
    const contradictions = parseHoldoutContradictions(parsed);
    const retiredNorms: string[] = []; // normalized holdout texts of the retired holdouts
    const retiredIdSet = new Set<string>(); // stable holdoutIds of the retired holdouts (the structured key)
    const invalidBlocking: string[] = [];
    const holdoutContradictions: HoldoutContradiction[] = [];
    for (const c of contradictions) {
      if (isValidContradictionClause(c.contractClause, contractText)) {
        const id = holdoutId(c.holdout);
        retiredRecords.push({ holdoutId: id, contractClause: c.contractClause, reason: c.reason });
        retiredNorms.push(normalizeHoldout(c.holdout));
        retiredIdSet.add(id);
        holdoutContradictions.push(c);
      } else {
        invalidBlocking.push(
          `Holdout contradiction claim NOT honored (cited clause missing/unresolved/non-distinctive) — holdout stays live: "${c.contractClause.slice(0, 80)}"`
        );
      }
    }
    // TRUE when EVERY holdout in HOLDOUT.md is retired (keyed on the stable holdoutId — the harness
    // owns the source, so this needs no evaluator echo). Gates the paraphrase fallback below so a
    // still-LIVE holdout can never be swept, and a non-holdout failure never laundered.
    const allHoldoutIds = holdoutLines(holdoutText).map((l) => holdoutId(l));
    const allHoldoutsRetired = allHoldoutIds.length > 0 && allHoldoutIds.every((id) => retiredIdSet.has(id));
    // Does a failure LINE (failed-assertion evidence or a blocking line) belong to a RETIRED holdout?
    // The association is keyed on the structured record — NOT on the evaluator echoing the full holdout
    // verbatim (which broke a paraphrased/by-number failure note and pressured holdout repetition):
    //   1. the line references a retired holdout's text (holdoutId-stable, selective across holdouts); OR
    //   2. it is a holdout-derived failure named only by number/paraphrase (no holdout text) AND EVERY
    //      holdout is retired — so "HOLDOUT acceptance check #99 failed" is still retired, while a live
    //      holdout (a non-retired id present) blocks the sweep and keeps that failure live.
    // Both matched BEFORE redaction (the retired line is dropped, never persisted).
    const isHoldoutDerived = (text: string): boolean => /holdout/i.test(text);
    const belongsToRetired = (text: string): boolean => {
      if (!retiredRecords.length) return false;
      const n = normalizeHoldout(text);
      if (retiredNorms.some((h) => h.length > 0 && n.includes(h))) return true;
      return allHoldoutsRetired && isHoldoutDerived(text);
    };
    const hasRetirement = retiredRecords.length > 0;
    const assertions = hasRetirement ? rawAssertions.filter((a) => !belongsToRetired(a.evidence)) : rawAssertions;
    const blocking = [
      ...(hasRetirement ? rawBlocking.filter((b) => !belongsToRetired(b)) : rawBlocking),
      ...invalidBlocking,
    ];

    // Anchor functionality to the assertion outcomes (always on): with any
    // FAILED assertion, functionality is CEILINGED at round(100 × passed/total) — a cap only
    // lowers, never raises, so an already-low score stands. Zero assertions → no cap (nothing
    // to anchor to; also guards the division). Retired-holdout assertions are already excluded above.
    const unrunAssertionIds = unrunIdsFrom(parsed, idsOf.resolve).filter((id) => assertions.some((a) => assertionKey(a.id) === assertionKey(id)));
    const runnable = runnableAssertions(assertions, unrunAssertionIds);
    const passed = runnable.filter((a) => a.pass).length;
    if (runnable.length > 0 && passed < runnable.length) {
      const cap = Math.round((100 * passed) / runnable.length);
      if (parsed.scores.functionality > cap) {
        capNote = `functionality capped at ${cap} (model scored ${parsed.scores.functionality}; ${passed}/${runnable.length} assertions passed${unrunAssertionIds.length ? `; ${unrunAssertionIds.length} un-run excluded` : ""} — anchored to the assertion outcomes)`;
        parsed.scores.functionality = cap;
      }
    }
    const weighted = computeWeighted(ctx, parsed.scores);
    const modelSaidPass = parsed.verdict === "pass";
    const meetsThreshold = weighted >= ctx.config.rubric.passThreshold;
    // A BLOCKED exercise is inconclusive — it can NEVER be a pass (we couldn't verify), so an
    // unverified item is never silently accepted regardless of the model's verdict or score. The
    // harness-overridden status (not the raw self-report) gates the pass.
    const finalStatus = decideStatus(parseExerciseStatus(parsed.exerciseStatus));
    const isBlocked = finalStatus === "blocked";
    // Every assertion un-run, or MORE than `evaluator.maxUnrunFraction` of them: ungraded for
    // environment reasons — never a pass, whatever the model said or scored.
    // An `inspect` judge is exempt from the mostly-un-run part (it executes nothing by design).
    const ungraded = unrunShare(assertions, unrunAssertionIds, maxUnrunFraction, mode).ungraded;
    // When a holdout was retired, the model's own `verdict` may still read "fail" purely because of
    // the (now-retired) holdout. Re-derive the pass from what's LEFT: every runnable non-retired
    // assertion passing + no remaining blocking = the artifact is not failed by a retired holdout
    // alone. This override fires ONLY when a retirement occurred, so the no-flag path is byte-for-byte
    // today's behavior. A genuine FAILED contract assertion keeps the verdict fail (never laundered).
    const runnableLeft = runnableAssertions(assertions, unrunAssertionIds);
    const retirementClears =
      hasRetirement && runnableLeft.length > 0 && runnableLeft.every((a) => a.pass) && blocking.length === 0;
    const effectivePass = modelSaidPass || retirementClears;
    // A retirement that clears the model's fail counts as its pass (the fail was the retired holdout).
    modelVerdict = effectivePass ? "pass" : "fail";
    verdict = {
      assertions,
      unrunAssertionIds,
      scores: parsed.scores,
      weightedTotal: weighted,
      verdict: effectivePass && meetsThreshold && !isBlocked && !ungraded ? "pass" : "fail",
      exerciseStatus: finalStatus,
      blocking,
      notes: parsed.notes ?? "",
      ...(holdoutContradictions.length ? { holdoutContradictions } : {}),
    };
  }

  // Observed-run gate: a parsed PASS with ZERO observed mcp__exercise__ activity rests on pure
  // self-report — the override above never fired. Where run_command/http_request ARE the exercise
  // path (cli|web), demote the pass to fail with a blocking note (always on). ios/computer-use/custom are exempt (exercising legitimately flows through tools the
  // classifier can't see); failing verdicts and the no-parseable-verdict path are untouched.
  // Backend-aware: the gate can only fire when an observed run was actually POSSIBLE — i.e. the
  // eval backend hosts the in-process MCP server. On a no-inProcessMcp backend (Codex) the server
  // was never attached, so `harnessStatus === "none"` is EXPECTED and must NOT falsely-fail an
  // otherwise-honest pass. Mode-aware: an `evidence` bundle that observed runs (ran|mixed) IS the
  // observed run (a blocked one already failed the pass above), and an `inspect` judge executes
  // nothing by design, so the gate does not apply to it.
  const mech = ctx.config.exercise.mechanism;
  const observedRunGateApplies = inProcessMcp && !inspect && (mech === "cli" || mech === "web");
  const observedByBundle = bundleStatus === "ran" || bundleStatus === "mixed";
  const unobservedPass = verdict.verdict === "pass" && harnessStatus === "none" && !observedByBundle && observedRunGateApplies;
  if (unobservedPass) {
    verdict.verdict = "fail";
    verdict.blocking.push(
      "Unobserved pass: no mcp__exercise__ activity backed this pass; run gating commands via run_command so the harness can observe them."
    );
    warn(`${item.id} round ${round}: pass demoted to fail — no mcp__exercise__ activity observed (mechanism ${mech}).`);
  }

  // Unfinished test gate: in `evidence` mode, a contract test command the bundle never saw finish
  // (timed out, 127, runner error) with no other observed run covering it can't back a pass.
  const unfinished = mode === "evidence" ? unfinishedTestGates(evidence?.bundle) : [];
  if (unfinished.length && verdict.verdict === "pass") {
    verdict.verdict = "fail";
    verdict.blocking.push(`Unfinished test gate: ${unfinished.join("; ")} — the contract's test gate never ran to an exit code, so the bundle can't support a pass.`);
    warn(`${item.id} round ${round}: pass demoted to fail — unfinished test gate ${unfinished[0]}.`);
  }

  // Source-integrity guard: revert any artifact write the evaluator made during the exercise and,
  // if it mutated the surface, FORCE the verdict to fail (a verdict from an evaluator that edited
  // the code it grades cannot be trusted). Reverts BEFORE the verdict file is written so it records it.
  // A submodule entry (`<path> (submodule …)`) is counted apart from the artifact files.
  let integrityViolations = 0;
  let integritySubmodules = 0;
  if (snap) {
    const mutated = enforceArtifactIntegrity(workspaceDir, snap, integrityDeps);
    const split = splitIntegrityEntries(mutated);
    integrityViolations = split.files.length;
    integritySubmodules = split.submodules.length;
    if (mutated.length) {
      verdict.verdict = "fail";
      verdict.blocking.unshift(
        `Integrity violation: the evaluator ${integrityWriteClause(mutated, "during exercise")}. Verdict cannot be trusted.`
      );
      warn(`Integrity violation for ${item.id} round ${round}: evaluator ${integrityWriteClause(mutated)}.`);
    }
  }

  // Holdout wall: the evaluator is allowed to SEE holdout, but its verdict's blocking/notes/
  // assertion-evidence flow back into the NEXT generator round as feedback (src/phases/build.ts)
  // — and the raw output is recorded to disk — so any holdout the evaluator quoted must be
  // redacted here, exactly as the interactive runRole path does. Without this, holdout leaks to
  // the generator through feedback.
  if (holdoutLines(holdoutText).length) {
    verdict.blocking = verdict.blocking.map((b) => redactHoldout(b, holdoutText));
    verdict.notes = redactHoldout(verdict.notes, holdoutText);
    // Exact-schema rebuild: evidence AND every structured field (expected/actual/repro/files) redacted.
    verdict.assertions = verdict.assertions.map((a) => redactAssertion(a, holdoutText));
    // The un-run list references assertion ids — redact it identically so the keys still match.
    if (verdict.unrunAssertionIds) verdict.unrunAssertionIds = verdict.unrunAssertionIds.map((id) => redactAssertionId(id, holdoutText));
    // The retirement records are keyed by holdoutId (no holdout text) but the model-authored reason
    // could quote holdout — redact both the durable record and the returned contradiction entries
    // (whose `holdout` field IS holdout text) so nothing reaches the conductor/generator unredacted.
    retiredRecords = retiredRecords.map((r) => ({
      holdoutId: r.holdoutId,
      contractClause: redactHoldout(r.contractClause, holdoutText),
      reason: redactHoldout(r.reason, holdoutText),
    }));
    if (verdict.holdoutContradictions) {
      verdict.holdoutContradictions = verdict.holdoutContradictions.map((c) => ({
        holdout: redactHoldout(c.holdout, holdoutText),
        contractClause: redactHoldout(c.contractClause, holdoutText),
        reason: redactHoldout(c.reason, holdoutText),
      }));
    }
  }
  // Unsafe (index-replaced) ids are scrubbed from the raw output too, not just the parsed verdict.
  const safeRaw = redactRawAssertionIds(holdoutLines(holdoutText).length ? redactHoldout(resultText, holdoutText) : resultText);

  const unrunIds = verdict.unrunAssertionIds ?? [];
  // Computed AFTER redaction, from the same inputs the pass was decided on.
  const reason = failReason({
    verdict: verdict.verdict,
    modelVerdict,
    weightedTotal: verdict.weightedTotal,
    threshold: ctx.config.rubric.passThreshold,
    exerciseStatus: verdict.exerciseStatus,
    assertionCount: verdict.assertions.length,
    unrunAssertionIds: unrunIds,
    maxUnrunFraction,
    unobservedPass,
    integrityViolations,
    integritySubmodules,
    holdoutText,
    evaluatorMode: mode,
    unfinishedTestGates: unfinished,
  });
  if (reason) verdict.failReason = reason;
  // The bundle's timeouts (naming build.verifyTimeoutSeconds) and gate-dirtied files, in the verdict
  // header — the build loop's `EvalOutput` has no `errors` channel.
  const bundleWarnings = evidence ? evidenceWarnings(evidence.bundle).map((w) => `- warning: ${w}\n`).join("") : "";
  const unrun = assertionKeySet(unrunIds);
  const failedAssertions = verdict.assertions.filter((a) => !a.pass && !unrun.has(assertionKey(a.id)));
  const unrunAssertions = verdict.assertions.filter((a) => unrun.has(assertionKey(a.id)));
  const runnableCount = verdict.assertions.length - unrunAssertions.length;
  // Durable, holdout-SAFE retirement section (keyed by holdoutId, names the cited clause) — the
  // channel later rounds thread from (`readPriorRetirements`), mirroring the ACCEPTED-BLOCKING file.
  const retirementSection = retiredRecords.length ? `\n\n${renderRetiredHoldouts(retiredRecords)}` : "";
  // A failed verdict write (ENOSPC, EACCES…) after a full grading session must not lose the grade:
  // the verdict is still returned (already redacted, exactly what the file would hold), with a
  // `verdictWriteError` saying plainly that it is NOT on disk — so it is never read as auditable.
  const verdictFile = ctx.paths.verdictFile(item.id, round, args.runId);
  // guardPaths: the after-snapshot (session + re-ask done); reported in the verdict, never acted on.
  const guardChanges = guardWatch?.finish() ?? [];
  if (guardChanges.length) warn(`${item.id} round ${round}: ${guardedPathsWarning(guardChanges)}`);
  const homeLine =
    homeOn && scratchHomeSessionMode(role.backend ?? "claude") === "gates-only" ? `- warning: ${scratchHomeGatesOnlyError(role.backend ?? "claude")}\n` : "";
  let verdictWriteError: string | undefined;
  try {
    await (args.writeTextFn ?? writeText)(
      verdictFile,
      `# Verdict — ${item.id} round ${round}\n\n- verdict: **${verdict.verdict}**\n${failReasonLine(verdict.failReason)}- weighted total: **${verdict.weightedTotal}** (threshold ${ctx.config.rubric.passThreshold})\n- scores: design ${verdict.scores.design}, originality ${verdict.scores.originality}, craft ${verdict.scores.craft}, functionality ${verdict.scores.functionality}\n- exercise status: **${verdict.exerciseStatus ?? "ran"}**\n- un-run assertions: ${unrunIds.length ? unrunIds.map((id) => `#${id}`).join(", ") : "_none_"}\n${evaluatorModeLine(modeRes)}${inspectReadingLine(mode, unrunIds.length, verdict.assertions.length)}${appleWarning ? `- warning: ${appleWarning}\n` : ""}${homeLine}${bundleWarnings}${evidencePath ? `- evidence: ${evidencePath}\n` : ""}${capNote ? `- ${capNote}\n` : ""}${renderGuardedPathsSection(guardChanges)}\n## Failed assertions (${failedAssertions.length}/${runnableCount} runnable)\n${failedAssertions.map(assertionBullet).join("\n") || "_none_"}\n\n## Un-run assertions (no signal)\n${unrunAssertions.map(assertionBullet).join("\n") || "_none_"}\n\n## Blocking\n${verdict.blocking.map((b) => `- ${b}`).join("\n") || "_none_"}${retirementSection}\n\n## Notes\n${verdict.notes}\n\n---\n\n<details><summary>raw evaluator output</summary>\n\n${safeRaw}\n\n</details>\n`
    );
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    const why = typeof code === "string" ? code : e instanceof Error ? e.message : String(e);
    verdictWriteError =
      `${item.id} round ${round}: verdict NOT written to ${verdictFile} (${why}) — this verdict is not auditable on disk; ` +
      `it lives in the run state only.`;
    warn(verdictWriteError);
  }

  if (verdict.verdict === "pass") ok(`${item.id} PASSED round ${round} (${verdict.weightedTotal}).`);
  else warn(`${item.id} FAILED round ${round} (${verdict.weightedTotal}); ${verdict.blocking.length} blocking issue(s).`);

  return {
    verdict,
    raw: safeRaw,
    sessionId: res.sessionId,
    limitHit: res.limitHit,
    costUsd,
    tokens,
    ...(evidencePath ? { evidencePath } : {}),
    evaluatorMode: modeRes,
    ...(verdictWriteError ? { verdictWriteError } : {}),
  };
}
