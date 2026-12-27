import { Writable } from "node:stream";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadCtxForRole, autoProbeCtx, type Ctx } from "../context.ts";
import { EVALUATOR_MODES, EXERCISE_MECHANISMS, parseEvaluatorMode, parseExerciseMechanism, type EvaluatorMode, type ExerciseMechanism } from "../config.ts";
import { runRole, defaultRoleRunTraceDir, validateEvalProvenance, validateBaselineCommand, validateBaselineFailingGates, validateEvaluatorMode, validateReportPath, validateAddendum, validateExistingTestCommand, validateRoleInputs, ADDENDUM_MAX_BYTES, type RoleKind, type RoleRunRequest, type RoleRunResult } from "../build/roleRun.ts";
import { EXTRA_INPUT_MAX_BYTES, EXTRA_INPUTS_TOTAL_MAX_BYTES, validateConductorEvidenceFlags } from "../build/roleInputs.ts";
import { assertionKey, assertionKeySet } from "../build/assertionId.ts";
import { startHeartbeat } from "./heartbeat.ts";
import { sessionsPath } from "../sdk/session.ts";
import { removeUnitWorktree } from "../build/unitWorktree.ts";
import { validateLoopRef } from "../loopLedger.ts";
import { validateEvaluatorHomeOptions } from "../build/scratchHome.ts";
import { startupScratchSweep } from "../util/scratch.ts";
import { buildPromptDriftNote, promptDrift } from "../prompts.ts";

// The canonical runner↔conductor envelope now lives in `src/roleEnvelope.ts` (a neutral module both
// the MCP server and conductor hosts can import without pulling in the MCP server itself). Re-exported
// here for back-compat with existing importers (`phases/role.ts`, tests).
export type { RunRolePayload, PromptDriftNote } from "../roleEnvelope.ts";
import type { RunRolePayload, PromptDriftNote } from "../roleEnvelope.ts";
import { parseContractAgreement } from "../roleEnvelope.ts";
import { createStalenessCheck, runnerVersion, type StaleServer } from "../runnerVersion.ts";
import { redactLeaseSecrets, redactLeaseSecretsDeep } from "../build/touchstoneLease.ts";

/** The `run_role` tool's argument shape (mirrors the zod schema below). */
export interface RunRoleToolArgs {
  roleKind: RoleKind;
  brief?: string;
  briefPath?: string;
  contractPath?: string;
  priorCritiquePaths?: string[];
  /** Artifact-evaluator re-grade ONLY: paths to the prior round's ACCEPTED blocking items. */
  priorBlockingPaths?: string[];
  /** Evaluator ONLY: path to the generator's completion report; the runner reads, holdout-scrubs,
   *  and inlines it under a generator-report label (contents never returned). */
  reportPath?: string;
  /** A one-off conductor instruction for THIS run, appended to the brief under a heading. */
  addendum?: string;
  workspace?: string;
  holdoutPath?: string;
  backend?: string;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  out?: string;
  maxBudgetUsd?: number;
  /** Per-call turn-cap override (overrides `build.maxTurnsPerSession`). POSITIVE INTEGER only;
   *  unlike `maxBudgetUsd`'s `0` (unlimited), `0`/negative/fractional/absent fall back to config. */
  maxTurns?: number;
  allowVerify?: boolean;
  worktree?: boolean;
  keepWorktree?: boolean;
  unitWorktree?: string;
  expectedHead?: string;
  evalBaseRef?: string;
  resumeSessionId?: string;
  resumeBackend?: string;
  /** Evaluator path: the generator's `{ backend, model }` identity (from a prior `run_role` result).
   *  When supplied, the runner sets `sameModelGrade: true` on the result/payload if the evaluator's
   *  ACTUAL post-fallback identity matches this baseline — signalling the cross-model gate collapsed.
   *  Absent → no `sameModelGrade` on the result (backwards-compatible). */
  crossModelBaseline?: { backend?: string; model?: string };
  /** Evaluator-only opt-in: run this command (must match a `build.verifyCommands` entry) at the
   *  `evalBaseRef` SHA in a throwaway worktree and inject a runner-owned `[VERIFIED BASELINE]`
   *  block the evaluator trusts over any brief prose. Requires `evalBaseRef`. */
  baselineCommand?: string;
  /** Evaluator-only opt-in (requires `evalBaseRef`, `evidence` mode): rerun the harness evidence
   *  bundle's failing gates (first 3) at the base SHA and inject them as `[VERIFIED BASELINE]` blocks. */
  baselineFailingGates?: boolean;
  /** The `/sparra-loop` loop + unit this role-run belongs to: the runner appends one line per
   *  role-run to `.sparra/loop/<id>/ledger.jsonl` (paths + metadata only). Both ids must be safe. */
  loop?: { id: string; unit: string };
  /** This run's `exercise.mechanism` (overrides the config value for this call only). */
  exerciseMechanism?: ExerciseMechanism;
  /** Evaluator only: HOW the judge obtains its evidence (overrides `evaluator.mode` for this call). */
  evaluatorMode?: EvaluatorMode;
  /** Any role: text files the runner inlines into the task as labelled reference data (capped). */
  extraInputs?: string[];
  /** Evaluator only: text logs of commands the conductor ran itself (never `reportPath`). */
  conductorEvidence?: string[];
  /** With `conductorEvidence`: the commit sha the conductor says those logs ran at. */
  conductorEvidenceCommit?: string;
  /** Evaluator only: replaces `exercise.existingTestCommand` for this run; `""` = no existing suite. */
  existingTestCommand?: string;
  /** Evaluator only: run with a scratch home (overrides `evaluator.scratchHome`, `false` included). */
  scratchHome?: boolean;
  /** Evaluator only: extra paths to watch for changes (added to `evaluator.guardPaths`). */
  guardPaths?: string[];
}

/**
 * Map the MCP tool args onto a `runRole` request. Pure + exported so the forwarding is
 * unit-testable — the `worktree`→`useWorktree` mapping is the one that, when it was silently
 * dropped, made every `run_role` evaluator exercise run IN-PLACE read-only and false-block on
 * scratch writes (EPERM on node_modules/.vite-temp), so it stays covered by a test.
 */
export function toRunRoleRequest(ctx: Ctx, args: RunRoleToolArgs): RoleRunRequest {
  return {
    ctx,
    roleKind: args.roleKind,
    brief: args.brief,
    briefPath: args.briefPath,
    contractPath: args.contractPath,
    priorCritiquePaths: args.priorCritiquePaths,
    priorBlockingPaths: args.priorBlockingPaths,
    reportPath: args.reportPath,
    ...(args.addendum !== undefined ? { addendum: args.addendum } : {}),
    workspace: args.workspace,
    holdoutPath: args.holdoutPath,
    backend: args.backend,
    model: args.model,
    effort: args.effort,
    out: args.out,
    maxBudgetUsd: args.maxBudgetUsd,
    // Turn cap: forward only a POSITIVE INTEGER (matching `parseMaxTurns` in phases/role.ts and the
    // RoleRunRequest.maxTurns doc-comment); `0`/negative/fractional/absent → undefined so the
    // `req.maxTurns ?? build.maxTurnsPerSession` fallback at the session-build site applies. Unlike
    // `maxBudgetUsd`, `0` is NOT an unlimited sentinel here (an unbounded turn cap is a footgun).
    maxTurns:
      typeof args.maxTurns === "number" && Number.isInteger(args.maxTurns) && args.maxTurns >= 1
        ? args.maxTurns
        : undefined,
    allowVerify: args.allowVerify,
    useWorktree: args.worktree,
    keepWorktree: args.keepWorktree,
    unitWorktree: args.unitWorktree,
    expectedHead: args.expectedHead,
    evalBaseRef: args.evalBaseRef,
    resumeSessionId: args.resumeSessionId,
    resumeBackend: args.resumeBackend,
    crossModelBaseline: args.crossModelBaseline,
    baselineCommand: args.baselineCommand,
    ...(args.baselineFailingGates !== undefined ? { baselineFailingGates: args.baselineFailingGates } : {}),
    ...(args.loop !== undefined ? { loop: args.loop } : {}),
    // Validated here too (the zod enum guards the wire): an unknown value throws before any call.
    ...(args.exerciseMechanism !== undefined ? { exerciseMechanism: parseExerciseMechanism(args.exerciseMechanism) } : {}),
    ...(args.evaluatorMode !== undefined ? { evaluatorMode: parseEvaluatorMode(args.evaluatorMode) } : {}),
    ...(args.extraInputs !== undefined ? { extraInputs: args.extraInputs } : {}),
    ...(args.conductorEvidence !== undefined ? { conductorEvidence: args.conductorEvidence } : {}),
    ...(args.conductorEvidenceCommit !== undefined ? { conductorEvidenceCommit: args.conductorEvidenceCommit } : {}),
    // `""` is a real override (no existing suite) — kept, never dropped as falsy.
    ...(args.existingTestCommand !== undefined ? { existingTestCommand: args.existingTestCommand } : {}),
    ...(args.scratchHome !== undefined ? { scratchHome: args.scratchHome } : {}),
    ...(args.guardPaths !== undefined ? { guardPaths: args.guardPaths } : {}),
  };
}

/**
 * Shape the holdout-safe MCP payload from a role result. Pure + exported so the wall-critical
 * split is unit-testable: the EVALUATOR branch (has a verdict) returns the parsed verdict and
 * **omits `traceDir`** (its trace is holdout-bearing); every other role returns its result text
 * plus `traceDir` (holdout-free by scope) so the conductor can tail it for live progress. Neither
 * branch ever carries holdout contents.
 */
export function buildRunRolePayload(
  r: RoleRunResult,
  passThreshold: number,
  drift?: PromptDriftNote | null
): RunRolePayload {
  // Only surface the drift note when there's something actionable (a newer default / conflict) —
  // don't add noise to every call. The MCP server's `PromptDriftGate` decides repeats: a
  // stale-only note goes on every result of a stale role, once per process for unrelated roles.
  // Role names + the note line + per-role change counts only; never a body, never holdout.
  const driftField = drift ? { promptDrift: drift } : {};
  // Which Sparra CODE answered. A long-lived MCP server keeps the modules it imported at launch, so
  // "is this run stale?" was previously unanswerable from the envelope (see `runnerVersion`).
  const versionField = { runnerVersion: runnerVersion() };
  // An evaluator stopped before or without a verdict (idle stop, no pool simulator) withholds its
  // holdout-bearing trace and text.
  const judgeIdle = r.roleKind === "evaluator" && (!!r.idleTimeout || !!r.simulatorUnavailable || !!r.sessionNotStarted);
  const simulatorField = r.simulator ? { simulator: r.simulator } : {};
  // rr-inputs: which config applied, the re-critique hint and the refused contract verify lines —
  // paths, a count and one fixed note (holdout-safe), on both branches.
  const inputsFields = {
    ...(r.configPath ? { configPath: r.configPath } : {}),
    ...(r.workspaceConfigPath ? { workspaceConfigPath: r.workspaceConfigPath } : {}),
    ...(r.priorCritiqueHint ? { priorCritiqueHint: r.priorCritiqueHint } : {}),
    ...(r.verifyAllowRefused?.length ? { verifyAllowRefused: r.verifyAllowRefused, verifyAllowRefusedCount: r.verifyAllowRefused.length } : {}),
  };
  // fk-contract: the contract changed after the generator read it (a path, two hashes, a fixed hint),
  // on both branches. `contractReadHash` is the ledger's alone and never rides the envelope.
  const driftFields = r.contractDrift ? { contractDrift: r.contractDrift } : {};
  return r.verdict
    ? {
        ...driftField,
        ...versionField,
        ...inputsFields,
        ...driftFields,
        roleKind: r.roleKind,
        backend: r.backend,
        model: r.model,
        sessionId: r.sessionId,
        ok: r.ok,
        verdict: r.verdict.verdict,
        // Fail only: why, computed by the harness over normalized, redacted ids + numbers.
        ...(r.verdict.failReason ? { failReason: r.verdict.failReason } : {}),
        weightedTotal: r.verdict.weightedTotal,
        passThreshold,
        blocking: r.verdict.blocking,
        // Genuine failures ONLY — an UN-RUN assertion (an environment/tooling no-signal) is neither a
        // pass nor a behavioral failure, so it is excluded here exactly as `src/build/evaluate.ts`
        // excludes it from the persisted verdict's "Failed assertions" section. Keeps a conductor's
        // stop report and re-grade feedback from treating no-signal as a real bounce.
        failedAssertions: (() => {
          const unrun = assertionKeySet(r.verdict.unrunAssertionIds);
          return r.verdict.assertions.filter((a) => !a.pass && !unrun.has(assertionKey(a.id)));
        })(),
        // fk-unrun: the ids graded from the conductor's own logs (present only when it supplied some).
        ...(r.verdict.conductorEvidenceAssertionIds ? { conductorEvidenceAssertionIds: r.verdict.conductorEvidenceAssertionIds } : {}),
        // The auto-persisted redacted verdict (always written for the evaluator) — surfaced so the
        // conductor/reflect can find it. Distinct from the caller-chosen `outPath`. Holdout-safe:
        // a PATH under .sparra/verdicts/, never verdict/holdout contents.
        verdictPath: r.verdictPath,
        // Where the inlined generator report came from: the caller's `reportPath` or the loop ledger.
        ...(r.reportPathSource ? { reportPathSource: r.reportPathSource } : {}),
        // The runner-owned evidence bundle, only when the evaluator ran with harness evidence.
        ...(r.evidencePath ? { evidencePath: r.evidencePath } : {}),
        // How many bundle entries ran to an exit code (0 included — that is the loud case, with
        // "observed no gate" lines in `errors`). A number, holdout-safe.
        ...(r.gatesObserved !== undefined ? { gatesObserved: r.gatesObserved } : {}),
        // The final attempt's requested / effective evaluator mode (+ the `auto` reason). Metadata only.
        ...(r.evaluatorMode ? { evaluatorMode: r.evaluatorMode } : {}),
        // scratchHome outcome (present whenever it was on) and guarded-path changes: paths + kinds only.
        ...(r.scratchHome ? { scratchHome: r.scratchHome } : {}),
        ...(r.guardedPathChanges?.length ? { guardedPathChanges: r.guardedPathChanges } : {}),
        outPath: r.outPath,
        tokens: r.tokens,
        costUsd: r.costUsd, // THIS run's spend, also on a resume (the session total is sessionCostUsd)
        sessionCostUsd: r.sessionCostUsd, // resumed runs only: the session's cumulative cost
        sessionTokens: r.sessionTokens, // resumed runs only: the session's cumulative tokens
        limitHit: r.limitHit, // present → provider limit, NOT a real fail: rate/usage/session may retry/fall back; kind "auth" stops (see authFailure)
        authFailure: r.authFailure, // present → expired/missing login: fix per hint and re-run; never fell back
        idleTimeout: r.idleTimeout, // present → idle watchdog stop: INFRASTRUCTURE, not a verdict/limit/fault
        ...simulatorField, // the pool simulator the run held + its wait (metadata only)
        hitMaxTurns: r.hitMaxTurns, // present → hit the turn cap unfinished: RESUME the session, NOT a fail
        hitBudget: r.hitBudget, // present → stopped on OUR budget cap: RESUME via sessionId, NOT a fail
        budgetExceeded: r.budgetExceeded, // present → THIS run's spend reached the cap (telemetry)
        endReason: r.endReason, // backend's own end-of-session facts; permissionDenials>0 → "user stopped" in a report means refused calls, named in permissionDenied [{tool,input}]
        // Fallback provenance: present when the run fell back from the requested backend/model.
        // backend/model above already carry the ACTUAL post-fallback identity — do not rename.
        fallbackFrom: r.fallbackFrom, // {backend, model?} of the requested role that hit a limit
        // Same-model-grade signal (evaluator branch only): true when the actual post-fallback
        // evaluator identity matches the crossModelBaseline (the generator). Signals the cross-model
        // gate collapsed. undefined when crossModelBaseline was not supplied.
        sameModelGrade: r.sameModelGrade,
        // F1: brief-remap neutralization count (>0 → a .sparra prose ref was neutralized on a
        // worktree remap; code spans exempt). Holdout-safe. Absent for an in-place / no-.sparra brief.
        remapCount: r.remapCount,
        // Inputs the guard refused this role. Holdout-safe (tool + target PATH only) and decision-
        // relevant: the artifact below was built WITHOUT something the role went looking for.
        degraded: r.degraded,
        deniedInputs: r.deniedInputs,
        // The final text ends by asking/waiting for the user (a flag — no text crosses). Holdout-safe.
        ...(r.awaitingUser ? { awaitingUser: true } : {}),
        // limitHit + sessionId → the exact resume (ids + flags only). Holdout-safe.
        ...(r.resumeHint ? { resumeHint: r.resumeHint } : {}),
        errors: r.errors,
      }
    : {
        ...driftField,
        ...versionField,
        ...inputsFields,
        ...driftFields,
        roleKind: r.roleKind,
        backend: r.backend,
        model: r.model,
        sessionId: r.sessionId,
        ok: r.ok,
        // An idle-stopped EVALUATOR lands here (no verdict) — its partial text and trace are
        // holdout-bearing, so neither rides this branch for it.
        resultText: judgeIdle ? "" : r.resultText,
        idleTimeout: r.idleTimeout, // present → idle watchdog stop: INFRASTRUCTURE, not a verdict/limit/fault; re-run
        // present → the backend refused to START the session (pre-spend): INFRASTRUCTURE — no verdict,
        // no fallback; fix the cause named in `reason` (the backend's own error line) and re-run.
        ...(r.sessionNotStarted ? { sessionNotStarted: { kind: r.sessionNotStarted.kind, reason: r.sessionNotStarted.reason } } : {}),
        ...simulatorField,
        // present → no pool simulator came free in time: ENVIRONMENT, no session/spend/verdict; re-run
        ...(r.simulatorUnavailable ? { simulatorUnavailable: r.simulatorUnavailable } : {}),
        // An evaluator without a verdict (idle stop, launch failure) still reports these two.
        ...(r.scratchHome ? { scratchHome: r.scratchHome } : {}),
        ...(r.guardedPathChanges?.length ? { guardedPathChanges: r.guardedPathChanges } : {}),
        // contract-evaluator only: surface the agreement as structured fields so a conductor reading
        // the (resultText-dropped) parent summary can act without re-parsing prose. THREE states:
        // a judge that accepts the contract PROVIDED specific requirements are met has agreed —
        // reporting that as `false` made conductors re-open negotiation on an accepted contract — so
        // `contractAgreed` is true for both agreement forms and `contractStatus`/`caveats` carry the
        // difference. Holdout-safe (contract-evaluator output is holdout-free). Absent for other roles.
        ...(r.roleKind === "contract-evaluator"
          ? (({ status, caveats }) => ({
              contractAgreed: status !== "rejected",
              contractStatus: status,
              ...(caveats.length ? { caveats } : {}),
            }))(r.contractAgreement ?? parseContractAgreement(r.resultText))
          : {}),
        // contract-generator / contract-evaluator: verify lines the harness executor would refuse
        // (static lint, no spawn). Non-empty on a contract-evaluator → the agreement was downgraded.
        ...(r.verifyLint?.length ? { verifyLint: r.verifyLint } : {}),
        // Holdout-free for these roles (holdout is dropped from their scope) — the conductor
        // may tail `<traceDir>/NN-*.md` for live progress. NOT included in the evaluator
        // (verdict) branch above, whose trace is holdout-bearing.
        traceDir: judgeIdle ? undefined : r.traceDir,
        outPath: r.outPath,
        // contract-evaluator: the runner-persisted critique. Hand this back as `priorCritiquePaths`
        // on the next round — the critique lives nowhere else once the worker's context is gone.
        critiquePath: r.critiquePath,
        // reviewer: the runner-persisted findings; generator: the runner-persisted report (a loop
        // evaluator for the unit picks it up automatically). Paths only.
        ...(r.reviewPath ? { reviewPath: r.reviewPath } : {}),
        ...(r.generatorReportPath ? { generatorReportPath: r.generatorReportPath } : {}),
        // contract-generator: the draft's self-applied `CONTRACT: AGREED` was stripped (not agreement).
        ...(r.selfAgreementStripped ? { selfAgreementStripped: true } : {}),
        tokens: r.tokens,
        costUsd: r.costUsd, // THIS run's spend, also on a resume (the session total is sessionCostUsd)
        sessionCostUsd: r.sessionCostUsd, // resumed runs only: the session's cumulative cost
        sessionTokens: r.sessionTokens, // resumed runs only: the session's cumulative tokens
        limitHit: r.limitHit, // present → provider limit, NOT a real fail: rate/usage/session may retry/fall back; kind "auth" stops (see authFailure)
        authFailure: r.authFailure, // present → expired/missing login: fix per hint and re-run; never fell back
        budgetExceeded: r.budgetExceeded, // present → THIS run's spend reached the cap (telemetry)
        hitMaxTurns: r.hitMaxTurns, // present → hit the turn cap unfinished: RESUME the session, NOT a fail
        noProgress: r.noProgress, // writer changed no files → blocked reads/brief, NOT a behavioral fail
        emptyCompletion: r.emptyCompletion, // writer's report failed to emit but files changed → work LANDED: resume/accept, NOT a fail
        filesChanged: r.filesChanged, // writer telemetry: newly-changed path count (>0 → work landed)
        hitBudget: r.hitBudget, // present → stopped on OUR budget cap: RESUME via sessionId, NOT a fail
        endReason: r.endReason, // backend's own end-of-session facts; permissionDenials>0 → "user stopped" in a report means refused calls, named in permissionDenied [{tool,input}]
        unitWorktree: r.unitWorktree, // persistent per-unit writer tree {name,dir,branch,created} — reuse next round / tear down on accept
        // Verify-gate advisory: present when the contract gates on configured verify commands but
        // self-verify is off → these commands were approval-blocked, claims may be "unverified".
        // Fix: re-run with allowVerify:true or on a worktree boundary.  HOLDOUT-SAFE.
        verifyGateWarning: r.verifyGateWarning,
        // Unit-worktree WIP gap: the tree was cut from HEAD and lacks a path the work NAMES.
        wipGapWarning: r.wipGapWarning,
        // Fallback provenance: present when the run fell back from the requested backend/model.
        // backend/model above already carry the ACTUAL post-fallback identity — do not rename.
        fallbackFrom: r.fallbackFrom, // {backend, model?} of the requested role that hit a limit
        // F1: brief-remap neutralization count (>0 → a .sparra prose ref was neutralized; code spans
        // exempt). Holdout-safe. Absent for an in-place / no-.sparra brief.
        remapCount: r.remapCount,
        // Inputs the guard refused this role (see above).
        degraded: r.degraded,
        deniedInputs: r.deniedInputs,
        // writer: files changed but no completion report, even after the one report re-ask.
        ...(r.reportMissing ? { reportMissing: true } : {}),
        // The final text ends by asking/waiting for the user — nobody answers a headless role.
        ...(r.awaitingUser ? { awaitingUser: true } : {}),
        // contract-evaluator: the marker was MENTIONED but refused — the quoted line says why.
        ...(r.contractMarkerWarning ? { contractMarkerWarning: r.contractMarkerWarning } : {}),
        // limitHit + sessionId → the exact resume: `cliArgs` for the CLI, the ids for MCP.
        ...(r.resumeHint ? { resumeHint: r.resumeHint } : {}),
        errors: r.errors,
      };
}

/**
 * The MCP `run_role` server — the *interactive* surface of the role-runner for a
 * Claude Code session. The conductor calls `run_role` instead of shelling out, so
 * the holdout boundary is enforced server-side: the conductor passes a holdout
 * PATH, never contents, and the server returns only normalized artifacts — for the
 * evaluator, the parsed VERDICT (never the raw evaluator output, which could quote
 * holdout). It works config-less (no `sparra init` needed) — a missing `.sparra/`
 * yields a default-backed context; an existing `.sparra/` config (per-role backends,
 * rubric) is honored unchanged.
 *
 * Wire it into Claude Code as an MCP server pointed at your project root, e.g.:
 *   { "mcpServers": { "sparra-run": { "command": "node",
 *       "args": ["<sparra>/bin/sparra-run-mcp.mjs", "--root", "<project>"] } } }
 */

const RUN_ROLE_DESC =
  "Run ONE Sparra role once on a chosen backend (claude/codex/…), with the holdout wall enforced " +
  "server-side. Roles: generator (writes), evaluator (grades, read-only; `evaluatorMode` picks whether it exercises, grades a harness-run evidence bundle, or only inspects), " +
  "contract-generator/contract-evaluator (negotiate 'done', read-only), reviewer (code review, read-only). " +
  "Pass the holdout by PATH only — its contents are never returned, and only the evaluator ever sees them. " +
  "For the evaluator the result is the normalized verdict; the conductor reads verdicts, not holdout. " +
  "A rate/usage/session limit falls back along the role's `fallback` chain; an expired login does NOT — the result " +
  "carries `authFailure` {backend, model, hint} with the fix. `costUsd` is this call's spend, also on a resume " +
  "(`sessionCostUsd` is the resumed session's total).";

/** The MCP progress-notification plumbing `handleRunRole` uses for its keep-alive. */
export interface RunRoleExtra {
  sendNotification?: unknown;
  _meta?: { progressToken?: string | number };
}

/**
 * Which prompt-drift notes a server has already sent. A stale-only note goes on EVERY result of a
 * stale role (newer default, no conflict, the result's role is itself stale); it is the same line on every
 * result of a long session, so for UNRELATED roles a server sends it once per process — on the
 * first result (of an unrelated role) that has it. Two exceptions go out on every
 * result: a note with a `conflict`, and a note on a result of a role that is ITSELF stale (every
 * evaluator result while `evaluator` is stale) — so a conductor that didn't relay the first note
 * still sees it where it matters. Neither exception uses up the unrelated-role one send.
 */
export interface PromptDriftGate {
  /** The note to put on THIS result (or null), recording an unrelated-role stale note as sent. */
  pass(drift: PromptDriftNote | null, roleKind?: string): PromptDriftNote | null;
}

export function createPromptDriftGate(): PromptDriftGate {
  let staleSent = false;
  return {
    pass(drift, roleKind) {
      if (!drift) return null;
      if (drift.conflict.length) return drift;
      if (roleKind && drift.stale.includes(roleKind)) return drift;
      if (staleSent) return null;
      staleSent = true;
      return drift;
    },
  };
}

/** Injectable seams for `handleRunRole` (tests stay offline: no live probe, no backend call). */
export interface RunRoleHandlerDeps {
  loadCtxFn?: typeof loadCtxForRole;
  autoProbeFn?: typeof autoProbeCtx;
  runRoleFn?: typeof runRole;
  promptDriftFn?: typeof promptDrift;
  /** The server instance's drift gate. Absent → every actionable note is sent (no de-duplication). */
  driftGate?: PromptDriftGate;
  /** The server instance's staleness check (`createStalenessCheck`). Absent → no `staleServer`. */
  staleCheckFn?: () => StaleServer | undefined;
}

/** Put `staleServer` on a JSON result while the server is stale (field omitted otherwise). */
function withStaleServer<T extends object>(payload: T, check?: () => StaleServer | undefined): T & { staleServer?: StaleServer } {
  const staleServer = check?.();
  return staleServer ? { ...payload, staleServer } : payload;
}

/** The text-result (isError) form: the same note as one appended `staleServer:` JSON line. */
function staleServerLine(text: string, check?: () => StaleServer | undefined): string {
  const staleServer = check?.();
  return staleServer ? `${text}\nstaleServer: ${JSON.stringify(staleServer)}` : text;
}

/** Injectable seams for `handleRemoveUnitWorktree`. */
export interface RemoveUnitWorktreeDeps {
  loadCtxFn?: typeof loadCtxForRole;
  removeFn?: typeof removeUnitWorktree;
  staleCheckFn?: () => StaleServer | undefined;
}

/** The `remove_unit_worktree` tool handler — every result (ok, refused, thrown) carries
 *  `staleServer` while the server is stale. */
export async function handleRemoveUnitWorktree(
  root: string,
  args: { name: string; force?: boolean; into?: string },
  deps: RemoveUnitWorktreeDeps = {}
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  try {
    const ctx = await (deps.loadCtxFn ?? loadCtxForRole)(root);
    const r = await (deps.removeFn ?? removeUnitWorktree)(ctx, args.name, { force: args.force, into: args.into });
    return { content: [{ type: "text" as const, text: JSON.stringify(withStaleServer(r, deps.staleCheckFn), null, 2) }], isError: !r.ok };
  } catch (e) {
    return { content: [{ type: "text" as const, text: staleServerLine(`remove_unit_worktree failed: ${(e as Error).message}`, deps.staleCheckFn) }], isError: true };
  }
}

/**
 * One server instance's `run_role` handler: `handleRunRole` bound to `root` plus a drift gate of its
 * own, so the stale-only prompt-drift note goes out once per server process for unrelated roles —
 * and on every result of a role that is itself stale (`startRunRoleServer`
 * builds exactly one). A fresh instance sends it again.
 */
export function createRunRoleHandler(
  root: string,
  deps: Omit<RunRoleHandlerDeps, "driftGate"> = {} // staleCheckFn: the server's staleness check
): (args: RunRoleToolArgs, extra?: RunRoleExtra) => ReturnType<typeof handleRunRole> {
  const driftGate = createPromptDriftGate();
  return (args, extra) => handleRunRole(root, args, extra, { ...deps, driftGate });
}

/**
 * The `run_role` tool handler. The config trust gate runs FIRST (`loadCtxForRole`), so an untrusted
 * command-bearing config fails the call before any validation, probe, or role session.
 */
export async function handleRunRole(
  root: string,
  args: RunRoleToolArgs,
  extra?: RunRoleExtra,
  deps: RunRoleHandlerDeps = {}
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  // Keep-alive: a verify-heavy role can spend half an hour inside one Bash call, and an MCP
  // client aborts a tool call that sends nothing for its idle window (observed: 1800s). Beat for
  // the life of the call so the guard kills a genuinely wedged run, not a working one.
  let stopHeartbeat = () => {};
  try {
    // Defer the auto-permission probe (a live SDK query) so a request that fails
    // eval-provenance validation (bad expectedHead/evalBaseRef) aborts with ZERO model tokens;
    // probe (idempotent) only after validation, preserving probe-then-run for valid requests.
    const ctx = await (deps.loadCtxFn ?? loadCtxForRole)(root, { deferAutoProbe: true });
    const req = toRunRoleRequest(ctx, args);
    validateEvalProvenance(req);
    validateBaselineCommand(req);
    validateBaselineFailingGates(req);
    validateReportPath(req);
    validateEvaluatorMode(req);
    validateLoopRef(req.loop);
    validateAddendum(req);
    validateEvaluatorHomeOptions(req);
    // The suite override, the extra inputs, the conductor evidence and the unreadable-.sparra-mention
    // scan — before the probe.
    validateExistingTestCommand(req);
    validateConductorEvidenceFlags(req);
    await validateRoleInputs(req);
    // Pin the trace dir HERE (rather than letting runRole default it) so the heartbeat can name
    // the session-id sidecar up front: on an abort the envelope never arrives, and that file is
    // the only thing standing between "resume" and "re-run from scratch". Withheld for the
    // evaluator, whose trace is holdout-bearing by design.
    req.traceDir = req.traceDir ?? defaultRoleRunTraceDir(ctx, req.roleKind);
    if (extra?.sendNotification) {
      stopHeartbeat = startHeartbeat({
        progressToken: extra._meta?.progressToken,
        sendNotification: extra.sendNotification as Parameters<typeof startHeartbeat>[0]["sendNotification"],
        label: `run_role ${req.roleKind}`,
        detail: req.roleKind === "evaluator" ? undefined : `resume id in ${sessionsPath(req.traceDir)}`,
      });
    }
    await (deps.autoProbeFn ?? autoProbeCtx)(ctx);
    const r = await (deps.runRoleFn ?? runRole)(req);
    // Surface a newer-default (`stale`) / conflicting prompt to the /sparra-loop conductor, so
    // a fresh loop learns an adoptable default exists. Holdout-safe: role names + the note line
    // ONLY (never a prompt body, never holdout), and only when actionable. The server's gate sends a
    // stale-only note once per process for unrelated roles, every time for a role that is itself
    // stale; a conflict goes out every time. `changes` summarizes each stale role's diff.
    const actionable: PromptDriftNote | null = await buildPromptDriftNote(ctx.paths, deps.promptDriftFn ?? promptDrift);
    const drift = deps.driftGate ? deps.driftGate.pass(actionable, req.roleKind) : actionable;
    // Never return holdout: evaluator → verdict summary only; others → result text. The
    // holdout-safe field split (incl. evaluator omitting `traceDir`) lives in buildRunRolePayload.
    // A Touchstone lease handle never leaves in the envelope (runRole redacts too; defense in depth).
    const payload = redactLeaseSecretsDeep(withStaleServer(buildRunRolePayload(r, ctx.config.rubric.passThreshold, drift), deps.staleCheckFn));
    return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
  } catch (e) {
    // Holdout-leak, untrusted-config and other failures surface as a (sanitized) tool error.
    const text = redactLeaseSecrets(staleServerLine(`run_role failed: ${(e as Error).message}`, deps.staleCheckFn));
    return { content: [{ type: "text" as const, text }], isError: true };
  } finally {
    stopHeartbeat();
  }
}

export async function startRunRoleServer(root: string): Promise<void> {
  // Keep stdout pristine for the JSON-RPC protocol: give the transport the REAL
  // stdout and redirect everything else (Sparra's console logs) to stderr.
  const realWrite = process.stdout.write.bind(process.stdout);
  const protocolOut = new Writable({
    write(chunk, encoding, callback) {
      return realWrite(chunk as Buffer | string, encoding as BufferEncoding, callback) as unknown as void;
    },
  });
  process.stdout.write = ((chunk: unknown, enc?: unknown, cb?: unknown) =>
    (process.stderr.write as (...a: unknown[]) => boolean)(chunk, enc, cb)) as typeof process.stdout.write;

  // Delete role scratch folders (sprj-*) orphaned by a crashed or killed earlier run. Fire-and-forget:
  // it never blocks the handshake, and it never touches a folder whose owner pid is still running or
  // a `foreign` one this uid can't prove it owns (a symlink, another uid's dir or owner file).
  // The sweep reads only the `scratch` knobs and runs no config command, so it is not trust-gated.
  loadCtxForRole(root, { deferAutoProbe: true, allowUntrusted: true })
    .then((ctx) => startupScratchSweep(ctx.config.scratch, { log: (m) => process.stderr.write(`sparra-run: ${m}\n`) }))
    .catch(() => {});

  const server = new McpServer({ name: "sparra-run", version: "0.1.0" });
  // `running` is stamped NOW, at launch — the code this process will keep serving — so a later
  // checkout move shows up as `staleServer` on every run_role / remove_unit_worktree result.
  const staleCheck = createStalenessCheck(runnerVersion());
  const runRoleHandler = createRunRoleHandler(root, { staleCheckFn: staleCheck }); // one drift gate for this server process

  server.tool(
    "run_role",
    RUN_ROLE_DESC,
    {
      roleKind: z.enum(["generator", "contract-generator", "contract-evaluator", "evaluator", "reviewer"]),
      brief: z.string().optional().describe("Task brief (inline). Provide this or briefPath."),
      briefPath: z.string().optional().describe("Path to a task-brief file."),
      contractPath: z
        .string()
        .optional()
        .describe(
          "Path to the agreed contract. For a contract-generator run the runner PERSISTS the produced contract here itself (the role is read-only): a fresh round creates the file, a revision round replaces the older draft pre-populated at the path, and the persisted path comes back on `outPath`. A run that yields no extractable contract AND no file at the path fails loudly (ok:false)."
        ),
      priorCritiquePaths: z
        .array(z.string())
        .optional()
        .describe(
          "contract-evaluator re-critique OR contract-generator revision: paths to this contract's prior-round critiques, in round order (Round 1 first). The runner reads them itself and inlines them (labeled by round, prefixed with the RE-CRITIQUE instruction) ahead of the contract — so a fresh contract-evaluator grades the DELTA and a contract-generator REVISES the standing draft against it, neither from scratch. Paths under .sparra/ work (the runner's read isn't subject to the role's readscope). A missing path fails the run; supplying it to any other role is an error."
        ),
      priorBlockingPaths: z
        .array(z.string())
        .optional()
        .describe(
          "artifact-evaluator re-grade ONLY: paths to the prior round's ACCEPTED blocking items, in document order. The runner reads them itself and inlines them (labeled by entry, prefixed with the ACCEPTED-BLOCKING instruction) ahead of the contract — so a fresh evaluator re-grade sees that the conductor accepted prior blockings (including any out-of-scope carve-out) and does not whipsaw-bounce an already-accepted fix. Paths under .sparra/ work (the runner's read isn't subject to the role's readscope). A missing path fails the run; supplying it to another role is an error."
        ),
      reportPath: z
        .string()
        .optional()
        .describe(
          "evaluator ONLY: path to the generator's completion report for the artifact under grade. The runner reads it itself (so a .sparra/ path works despite the evaluator's readscope), applies the SAME holdout scrub used for verdict persistence, and inlines the scrubbed content into the evaluator task under a generator-report label — the durable channel a 'X ran, or a deviation note explains why' clause is satisfied through. In a loop (`loop` set) it is optional: omitted, the runner defaults it to the unit's newest `generatorReportPath` in the loop ledger (if that file still exists) and the result carries reportPathSource \"loop-ledger\"; an explicit path always wins (reportPathSource \"explicit\"). Contents are NEVER returned. Supplying it to a non-evaluator role is rejected before any backend call; a missing path fails the run before any backend call."
        ),
      addendum: z
        .string()
        .optional()
        .describe(
          `A one-off conductor instruction for THIS run only (e.g. "use simulator B", "never bind port 8787"), any role. The runner appends it after the brief under "CONDUCTOR ADDENDUM (this run only):", and it goes through the same holdout prompt-leak check as the brief. At most ${ADDENDUM_MAX_BYTES} UTF-8 bytes — over the cap is rejected before any backend call. Blank = absent. The loop ledger records only addendum: true + addendumSha256, never the text.`
        ),
      extraInputs: z
        .array(z.string())
        .optional()
        .describe(
          `Any role: paths to TEXT files the runner reads itself and inlines into the task, in order, each as a labelled, fenced "Extra input N" block marked as reference data (not instructions) — the way to hand a role a draft or note under .sparra/ its read wall would refuse. At most ${EXTRA_INPUT_MAX_BYTES} bytes per file and ${EXTRA_INPUTS_TOTAL_MAX_BYTES} in total; a missing file, a directory, a binary file or one over a cap is refused before any backend call, naming it. A non-evaluator role is refused the holdout, verdicts, traces, evidence and other runner-owned .sparra/ files (symlinks resolved). Also: a brief/contract/addendum that names an existing .sparra/ file this role can't read is refused before launch — pass that file here.`
        ),
      conductorEvidence: z
        .array(z.string())
        .optional()
        .describe(
          `Evaluator ONLY: paths to TEXT logs of commands the CONDUCTOR ran itself (e.g. a test suite run) — conductor evidence, NOT reportPath (that channel is the generator's own report, and a generator's claim never counts as a run). The runner reads them before launch (≤${EXTRA_INPUT_MAX_BYTES} bytes each, ≤${EXTRA_INPUTS_TOTAL_MAX_BYTES} in total — a budget apart from extraInputs; missing / directory / binary / over-cap / the holdout are refused, naming the file), holdout-scrubs them and inlines them under "CONDUCTOR EVIDENCE (produced by the conductor, not the harness)". The judge lists the assertion ids it graded from them in conductorEvidenceAssertionIds; those count as run, not un-run, for the ungraded rule and the functionality cap, and come back on the result (ids only, never log text). It never passes an unfinished harness test gate, a blocked exercise, or a verdict where nothing else backs an assertion (each one rests on it or is un-run). Rejected before any backend call for another role.`
        ),
      conductorEvidenceCommit: z
        .string()
        .optional()
        .describe(
          "Evaluator ONLY, with conductorEvidence: the commit sha (7–40 hex) the conductor says its logs ran at — inlined as `conductor says: at commit <sha>`. Without conductorEvidence, or not a sha, it is rejected before any backend call."
        ),
      existingTestCommand: z
        .string()
        .optional()
        .describe(
          'Evaluator ONLY: replaces exercise.existingTestCommand for THIS run (the evidence bundle and the judge\'s EXISTING TEST SUITE line); "" = run no existing suite. A non-empty value runs even when the project is not in existing mode, and must pass the contract-verify-line safety rule (a known runner or a build.verifyCommands entry, no chaining, no .sparra/ operand) — refused before any backend call otherwise. The config is not changed.'
        ),
      workspace: z.string().optional().describe("Working dir / artifact dir (default: project root)."),
      holdoutPath: z.string().optional().describe("Holdout file PATH (evaluator-only). Contents are never returned."),
      backend: z.string().optional().describe("Backend override: claude | codex | agy | … (default: the role's config)."),
      model: z.string().optional().describe("Model override."),
      effort: z
        .enum(["low", "medium", "high", "xhigh", "max"])
        .optional()
        .describe("Reasoning-effort override (default: the role's config). Raise (e.g. xhigh) for a tougher adversarial pass."),
      out: z.string().optional().describe("Where to write the verdict/result on disk."),
      maxBudgetUsd: z
        .number()
        .optional()
        .describe("Per-call USD budget override for THIS run; overrides build.maxBudgetUsdPerItem. 0 = unlimited. Omit to use the config default."),
      maxTurns: z
        .number()
        .optional()
        .describe("Per-call turn-cap override for THIS run; overrides build.maxTurnsPerSession. POSITIVE INTEGER only — unlike maxBudgetUsd's 0=unlimited, a 0/negative/fractional value is NOT a sentinel and falls back to the config default. Omit to use the config default. Pre-size verify-heavy roles here."),
      allowVerify: z
        .boolean()
        .optional()
        .describe("Generator-only in-place opt-in: auto-run build.verifyCommands through the strict allow-hook. Read-only roles ignore this flag; a Claude contract-evaluator instead receives the hook automatically only with a real worktree boundary."),
      worktree: z
        .boolean()
        .optional()
        .describe("Read-only judge roles (evaluator/reviewer/contract-evaluator): run in a TEMPORARY linked git worktree snapshotted from `workspace`'s WIP (torn down after). Gives writable scratch + provisioned deps; a Claude contract-evaluator also gets the strict build.verifyCommands allow-hook on this boundary. In-place contract evaluation gets no automatic verification permission."),
      keepWorktree: z
        .boolean()
        .optional()
        .describe("With `worktree`: retain the temp worktree after the run (its path is printed) instead of tearing it down."),
      unitWorktree: z
        .string()
        .optional()
        .describe(
          "GENERATOR only: run in a PERSISTENT, NAMED per-unit git worktree (created on first use on a `sparra/<name>` branch, deps provisioned, reused across this unit's rounds so the generator's WIP survives round→round). Distinct from `worktree` (the judges' throwaway snapshot) and mutually exclusive with it. The returned `unitWorktree` {name,dir,branch} tells you where the WIP lives — reuse it next round with the SAME name; tear it down with `remove_unit_worktree` on accept/abandon. Lets parallel generators run iff distinct names/workspaces."
        ),
      expectedHead: z
        .string()
        .optional()
        .describe("Judge roles only (evaluator/reviewer/contract-evaluator): the commit SHA the brief cites as the artifact to grade. VERIFIED before launch against the source checkout's HEAD (worktree run) or the workspace HEAD (in place); a mismatch aborts naming both SHAs, so a judge never grades the wrong tree. A match injects a provenance header."),
      evalBaseRef: z
        .string()
        .optional()
        .describe("Judge roles only: a base ref that scopes the changed-files judgment to THIS unit (`<base>..HEAD` + the source tree's current WIP), so a worktree snapshot bundling another unit's uncommitted WIP doesn't fail scope/deviation assertions on foreign files. An unresolvable ref aborts pre-launch."),
      resumeSessionId: z
        .string()
        .optional()
        .describe("Resume a prior run's session (e.g. iterating the generator) — pass the `sessionId` from a previous run_role result so it doesn't re-read the workspace from scratch."),
      resumeBackend: z
        .string()
        .optional()
        .describe("The `backend` of that prior session. Resume is ignored (fresh session) if it differs from this call's backend — session ids aren't portable across backends."),
      crossModelBaseline: z
        .object({ backend: z.string().optional(), model: z.string().optional() })
        .optional()
        .describe(
          "Evaluator path only: the generator's { backend?, model? } identity (from the prior run_role result's `backend`/`model` fields). When supplied, the runner compares the evaluator's ACTUAL post-fallback backend+model against this baseline; if they match (same-model grade: the cross-model gate collapsed because the evaluator fell back to the generator's identity), the result and payload carry `sameModelGrade: true` and the verdict notes a warning. `false` when a baseline is present but differs; `undefined` when this field is absent (backwards-compatible). The result's `fallbackFrom` field (present when any fallback occurred) identifies the originally-requested evaluator role. Pass the generator's `backend`/`model` from its run_role result here."
        ),
      baselineFailingGates: z
        .boolean()
        .optional()
        .describe(
          "Evaluator-only opt-in (requires evalBaseRef; needs evaluatorMode \"evidence\"): when the harness evidence bundle has gates that ran and failed, the runner reruns the first 3 once at the base SHA in a throwaway worktree and injects each as a [VERIFIED BASELINE] block — 'does it fail at base too?' without the conductor. Passing gates are not rerun. Off by default."
        ),
      baselineCommand: z
        .string()
        .optional()
        .describe(
          "Evaluator-only opt-in (requires evalBaseRef): a command from build.verifyCommands to run at the base ref SHA in a throwaway detached worktree. The runner (not the generator) produces a [VERIFIED BASELINE] block the evaluator trusts over any brief prose — a generator that broke tests cannot launder them by claiming pre-existence. Chained/piped/subshell forms and non-allowlisted commands are rejected pre-launch without spawning. An infra failure after the base resolves yields a [VERIFIED BASELINE: UNAVAILABLE] note; the eval proceeds. Off by default."
        ),
      loop: z
        .object({ id: z.string(), unit: z.string() })
        .optional()
        .describe(
          "The /sparra-loop loop and unit this role-run belongs to (e.g. { id: \"auth-batch\", unit: \"auth-i1\" }). The runner appends ONE line per role-run to <project root>/.sparra/loop/<id>/ledger.jsonl (role, backend/model, sessionId, ok, cost, verdict/critique/out path, generatorReportPath, contract path + sha256, pass/score, sameModelGrade, addendum/addendumSha256 — presence + hash only) — paths and metadata only, never verdict/contract/brief/holdout text. Both ids must be safe ids (letters, digits, '.', '_', '-'; at most 64 chars), else the call fails before any backend call. `sparra loop trailer <id> <unit>` then prints the commit trailer and `sparra trace` follows it."
        ),
      exerciseMechanism: z
        .enum(EXERCISE_MECHANISMS)
        .optional()
        .describe(
          "This run's exercise.mechanism, overriding the config value for THIS call only (e.g. `ios` for an iOS unit in a repo configured `cli`): the evaluator's exerciser + guidance and the generator/reviewer Swift conventions follow it. What the mechanism needs (exercise.web.startCommand, customRecipe, exercise.ios.*) still comes from the trusted config. Omit to use the config value."
        ),
      evaluatorMode: z
        .enum(EVALUATOR_MODES)
        .optional()
        .describe(
          "Evaluator ONLY: HOW the judge obtains its evidence, overriding evaluator.mode for THIS call. `exercise` = it runs the gates itself; `evidence` = the runner runs the contract's verify commands (a failing gate once more; fail-then-pass is FLAKY) and injects a [HARNESS EVIDENCE] bundle the judge grades from (the bundle's status drives exerciseStatus; `evidencePath` on the result); `inspect` = read-only, nothing executed, runtime-only assertions come back un-run; `auto` (default) = `evidence` for an OS-sandboxed judge (Codex) on a Swift/Xcode project without exercise.sandbox: danger-full-access when there is a command to run; else `exercise` on a backend hosting the in-process exercise MCP (Claude), a web/ios/computer-use mechanism or an empty bundle, else `evidence` — re-resolved per fallback attempt. A verdict with more than evaluator.maxUnrunFraction (default 0.5) of its assertions un-run can't pass (failReason `ungraded: …`) — except in `inspect`, which is exempt from that part and records that it judged by reading. The result's `evaluatorMode` records {requested, effective, reason}. Rejected before any backend call for another role or an unknown value."
        ),
      scratchHome: z
        .boolean()
        .optional()
        .describe(
          "Evaluator ONLY: run with HOME, CFFIXED_USER_HOME (macOS), CLAUDE_CONFIG_DIR and XDG_{CONFIG,DATA,CACHE,STATE}_HOME in the session's throwaway scratch, overriding evaluator.scratchHome for THIS call (false turns a config true off). Codex: the session and every runner-run command are isolated (CODEX_HOME stays real so it stays signed in). Claude/agy: only the commands Sparra runs (evidence gates, the exercise tool) are isolated — the judge's own Bash still sees the real home; `errors` says so. The result's `scratchHome` records {session, gates, backend}. Rejected before any backend call for another role."
        ),
      guardPaths: z
        .array(z.string().min(1))
        .optional()
        .describe(
          "Evaluator ONLY: paths (`~` = the real home) to watch around this run, added to evaluator.guardPaths: a bounded metadata snapshot (names, size, mtime; no contents, symlinks not followed) before the evidence gates and after the session. A change is reported as `guardedPathChanges` [{path, change, paths?}] and a `## Guarded paths changed` verdict section — it never flips the verdict and nothing is reverted. Rejected before any backend call for another role."
        ),
    },
    async (args, extra) => runRoleHandler(args as RunRoleToolArgs, extra)
  );

  server.tool(
    "remove_unit_worktree",
    "Tear down a PERSISTENT per-unit generator worktree created via run_role's `unitWorktree` (on accept/abandon). " +
      "Call it right after a unit is accepted and merged — each unit worktree holds a full build (10+ GB). " +
      "By DEFAULT refuses a dirty tree (uncommitted WIP) and a branch not merged into the default branch, the source checkout's HEAD, or `into` — pass `force: true` to override each. " +
      "A tree with initialized git submodules is removed only when every submodule (recursively) is clean by its own `git status` and at its pinned commit; otherwise it refuses, naming the submodule and why (uncommitted changes / not at its pinned commit / not initialized / merge conflict). " +
      "If git still fails to remove the tree, its registry entry and branch are kept. " +
      "An unknown name lists the known ones. Always refuses (even with `force`, touching nothing) a registry record that does not re-derive from its name and git: " +
      "branch exactly `sparra/<name>`, a source that is a real git repo's top level, the dir that source's name-derived sibling, and that source's git listing the dir as a linked worktree on that branch. " +
      "Removes the worktree, deletes its `sparra/<name>` branch, and drops the registry entry.",
    {
      name: z.string().describe("The unitWorktree name to dispose of."),
      force: z.boolean().optional().describe("Override the dirty-tree, unmerged-branch and submodule refusals (force-remove + `branch -D`) — discards uncommitted work, including inside submodules."),
      into: z
        .string()
        .optional()
        .describe("The branch the unit was merged into (e.g. an integration branch). Default: the default branch or the HEAD of the checkout the unit was cut from."),
    },
    async (args) => handleRemoveUnitWorktree(root, args, { staleCheckFn: staleCheck })
  );

  await server.connect(new StdioServerTransport(process.stdin, protocolOut));
}

/** CLI entry: `node bin/sparra-run-mcp.mjs [--root <dir>]`. */
function rootFromArgv(): string {
  const i = process.argv.indexOf("--root");
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : process.cwd();
}

// Auto-start only when run as the entry point (the bin execs this file via tsx); stay importable
// so buildRunRolePayload can be unit-tested without launching the stdio server.
const isEntry = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  startRunRoleServer(rootFromArgv()).catch((e) => {
    process.stderr.write(`sparra-run MCP server failed: ${(e as Error).message}\n`);
    process.exit(1);
  });
}
