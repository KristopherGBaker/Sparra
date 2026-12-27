import os from "node:os";
import path from "node:path";
import type { Ctx } from "../context.ts";
import { idleTimeoutMs, normalizeMemoryConfig, parseEvaluatorMode, parseExerciseMechanism, type EvaluatorMode, type ExerciseMechanism, type RoleConfig } from "../config.ts";
import { fill, loadPrompt } from "../prompts.ts";
import { getBackend, runSession } from "../sdk/session.ts";
import type { RunResult, RunSessionParams } from "../sdk/session.ts";
import { authRemediationHint, boundIdleTimeout, PERMISSION_DENIED_INPUT_LEN, type IdleTimeout, type LimitHit, type PermissionDenied, type SessionNotStarted } from "../sdk/backend.ts";
import { contractEvaluatorGuard, evaluatorGuard, readOnlyGuard, scopedWriterGuard, type Guard } from "../sdk/guard.ts";
import { skillsForRole } from "../sdk/skills.ts";
import { buildExerciser, exerciseRunInstruction, nativeRunnerGuidance, type Exerciser } from "../sdk/exercise.ts";
import { gateSlotApplies, gateSlotEnv, withGateSlot, type GateSlotDeps } from "./gateSlot.ts";
import { reserveRunSimulator, SimulatorPoolError, simulatorEnvKey, simulatorTaskBlock, type ReservedSimulator, type SimulatorPoolDeps, type SimulatorReport, type SimulatorUnavailable } from "./simulatorPool.ts";
import { redactLeaseSecrets, redactLeaseSecretsDeep } from "./touchstoneLease.ts";
import { buildReadDirs } from "./readscope.ts";
import { gateSandbox, isIsolatedWorkspace } from "./sandbox.ts";
import {
  snapshotArtifact,
  enforceArtifactIntegrity,
  realIntegrityDeps,
  splitIntegrityEntries,
  integrityWriteClause,
  type IntegrityDeps,
} from "./integrity.ts";
import { randomUUID } from "node:crypto";
import type { GuardDenial } from "../sdk/hooks.ts";
import { readHoldout, holdoutSection, assertNoHoldoutLeak, holdoutLines, redactHoldout, loadForbidRolePrompt, makeHoldoutReadDecider, holdoutId, renderRetiredHoldouts, RETIRED_HOLDOUT_MARKER } from "./holdout.ts";
import { assertionBullet, redactAssertion, redactAssertionId, redactRawAssertionIds, structuredEvidenceFrom } from "./structuredEvidence.ts";
import { extractVerifyEntries, lintVerifyCommands, runVerifyCommand, timedOutText, verifyTimeoutMs, type VerifyLintFinding } from "./exec.ts";
import {
  assertExtraInputsHoldoutFree,
  configProvenance,
  contractVerifyAllowList,
  existingTestCommandReason,
  hasConductorEvidence,
  HOLDOUT_MENTION_WARNING,
  priorCritiqueHint,
  readConductorEvidence,
  readExtraInputs,
  renderConductorEvidence,
  renderExtraInputs,
  validateConductorEvidenceFlags,
  unreadableMentionsError,
  unreadableSparraMentions,
  workspaceConfigNote,
  type ExtraInput,
  type PriorCritiqueHint,
} from "./roleInputs.ts";
import {
  assembleEvidencePlan,
  evidenceWarnings,
  noGateErrors,
  prepareHarnessEvidence,
  unfinishedTestGates,
  type EvidenceBundle,
  type EvidenceDeps,
  type HarnessEvidence,
} from "./evidence.ts";
import {
  evaluatorModeClause,
  evaluatorModeLine,
  inspectReadingLine,
  resolveEvaluatorMode,
  type EffectiveEvaluatorMode,
  type EvaluatorModeResolution,
} from "./evaluatorMode.ts";
import { unsafeVerifyCommandReason } from "../sdk/scoping.ts";

// Re-exported for the interactive runner's existing importers (and tests) — the implementation
// now lives in holdout.ts so the autonomous build-loop forbid roles share the exact same wall.
export { makeHoldoutReadDecider };
import { contractModeClauses, deviationPolicy, rubricText, calibrationText, existingTestsText, selfVerifyGuidance, verifyGateWarning } from "./modeText.ts";
import {
  RE_CRITIQUE_INSTRUCTION,
  ACCEPTED_BLOCKING_INSTRUCTION,
  RETIRED_HOLDOUT_INSTRUCTION,
  CONTRACT_ASSERTION_MIN,
  CONTRACT_ASSERTION_MAX,
} from "./contract.ts";
import { appleConventions, isApplePlatform } from "./swiftConventions.ts";
import { detectAppleProject } from "../detect.ts";
import { conductorEvidenceOnly, failReason, failReasonLine } from "./failReason.ts";
import { DEFAULT_MAX_UNRUN_FRACTION, unrunShare } from "./unrunShare.ts";
import { readMemory, readRecords, selectLearnings, renderLearnings, memorySection, RELEVANT_TOKEN_BUDGET } from "../memory.ts";
import { assertionKey, assertionKeySet, normalizeUnrunIds, verdictAssertionIds } from "./assertionId.ts";
import { RUBRIC_CRITERIA, type AssertionId, type ExerciseStatus, type HoldoutContradiction, type RetiredHoldout, type Verdict } from "./types.ts";
import { extractJsonWhere } from "../util/extract.ts";
import { exists, readText, writeText, stampFromDate } from "../util/io.ts";
import { addDetachedWorktreeAt, addWipWorktree, changedFiles, diffNames, fileContentHash, isLinkedWorktree, removeWipWorktree, revParse } from "../util/git.ts";
import { ensureUnitWorktree, unitWorktreeWipGap, unitWorktreeWipWarning, type UnitWorktreeDeps } from "./unitWorktree.ts";
import { provisionWorkspaceDeps, provisionSubmodules, prewarmSwiftPackages } from "../util/provision.ts";
import { appleSandboxWarning, exerciseSandboxMode, fullAccessRefusalWarning } from "./exerciseScratch.ts";
import { budgetExceeded, costUsdOrZero } from "./budget.ts";
import { readSessionTotals, recordSessionTotals, sessionCostLedgerPath, splitResumedSpend, type UsageTotals } from "./sessionCost.ts";
import { reaskBudgetUsd, reaskOverageNote, VERDICT_REASK_PROMPT, reportReaskOverrides, hasCompletionReport, selectReportText, LATER_REPLIES_HEADING } from "./jsonReask.ts";
import { normalizeOutCapture } from "./outCapture.ts";
import { mergedBuildEnv } from "./env.ts";
import { createSandboxSessionEnv, detectJudgeStack, judgeCapabilityNotesText, contractEvaluatorVerifyNoteText, withJudgeSandboxFlag } from "./judgeScratch.ts";
import { resolveScratchHome, SCRATCH_HOME_SUBDIRS, scratchHomeGateEnv, scratchHomeGatesOnlyError, scratchHomeReport, scratchHomeSessionEnv, validateEvaluatorHomeOptions, type ScratchHomeReport } from "./scratchHome.ts";
import { guardedPathsWarning, renderGuardedPathsSection, resolveGuardPaths, startGuardWatch, type GuardedPathChange, type GuardFs, type GuardWatch } from "./guardPaths.ts";
import { createScratch, ensureScratch, releaseScratch, SCRATCH_DIR_ENV } from "../util/scratch.ts";
import { environmentNotesSection } from "../environment.ts";
import { info, warn } from "../util/log.ts";
import { appendLoopLedger, contractDriftLine, contractDriftOf, gradeContractDrift, loopLedgerPath, loopLedgerRecord, newestGeneratorReportPath, parseLoopLedger, validateLoopRef, type ContractDrift } from "../loopLedger.ts";
import { contractMarkerMention, parseContractAgreement, stripTrailingAgreementMarker, type ContractAgreement } from "../roleEnvelope.ts";
import { contractHashOf } from "../lineage.ts";

/**
 * The policy role-runner — the seam that makes Sparra's roles callable from an
 * interactive Claude Code session (via `sparra role run` or the MCP `run_role`
 * tool) without reimplementing the engine.
 *
 * It sits ABOVE `runSession` (the backend choke point) and owns the *policy* the
 * build loop normally enforces: backend/guard/tool selection, backend-agnostic
 * safety intent (readOnly/writeScope so Codex roles sandbox correctly too), and —
 * critically — the HOLDOUT WALL. Holdout is a runner concern, never a generic
 * AgentRequest field: only the evaluator ever sees holdout contents; every other
 * ("forbid") role has its brief checked with `assertNoHoldoutLeak` BEFORE any
 * backend call AND is denied tool-reads of the holdout file on disk. The
 * interactive conductor passes a holdout *path*, never its contents, and a detected
 * leak surfaces a sanitized error (no holdout text).
 */

export type RoleKind = "generator" | "contract-generator" | "contract-evaluator" | "evaluator" | "reviewer";

/** Only the build evaluator is allowed to see holdout; everyone else is forbidden. */
function isEvaluator(kind: RoleKind): boolean {
  return kind === "evaluator";
}

/** The read-only JUDGE roles — the only ones that may carry eval-provenance controls
 *  (`expectedHead` / `evalBaseRef`) and run in a temp `--worktree`. */
function isJudgeRole(kind: RoleKind): boolean {
  return kind === "evaluator" || kind === "reviewer" || kind === "contract-evaluator";
}

/** Injectable git seams for eval-provenance verification/scoping — tests inject fakes so a unit test
 *  needs no real git repo. Defaults (below) resolve HEAD / a ref / changed files via `src/util/git.ts`. */
export interface EvalProvenanceDeps {
  /** Full SHA of the source tree's HEAD, or null if unresolvable. */
  headFn: (dir: string) => string | null;
  /** Full SHA a ref resolves to in the source tree, or null if unresolvable. */
  resolveRefFn: (dir: string, ref: string) => string | null;
  /** Absolute paths changed between `base` and HEAD, or null if the diff can't be computed. */
  diffNamesFn: (dir: string, base: string) => string[] | null;
  /** Absolute paths of the source tree's current WIP (uncommitted + untracked). */
  wipFn: (dir: string) => string[];
}

const defaultProvenanceDeps: EvalProvenanceDeps = {
  headFn: (dir) => revParse(dir, "HEAD"),
  resolveRefFn: (dir, ref) => revParse(dir, ref),
  diffNamesFn: (dir, base) => diffNames(dir, base),
  wipFn: (dir) => changedFiles(dir),
};

/** Bounded tail of combined output to capture in the baseline manifest (bytes). */
const BASELINE_OUTPUT_CAP = 10_000;

/** One baseline command run. `timedOut`/`timeoutMs` are set only when the executor killed it at
 *  `build.verifyTimeoutSeconds` — the manifest then says "timed out after Ns", not `exit null`. */
export interface BaselineRunResult {
  exitCode: number | null;
  combined: string;
  timedOut?: boolean;
  timeoutMs?: number;
}

/** Injectable seams for `computeVerifiedBaseline` — tests inject fakes so no real git worktree /
 *  dep copy / command spawn is needed. The real defaults run the actual git + provision + exec seams. */
export interface VerifiedBaselineDeps {
  /** Resolve a ref to its full SHA, or null if unresolvable. */
  resolveRefFn: (dir: string, ref: string) => string | null;
  /** Add a throwaway DETACHED worktree at an exact commit SHA (`git worktree add --detach`). */
  addDetachedWorktreeFn: (srcDir: string, wtDir: string, ref: string) => { ok: boolean; out: string };
  /** Provision deps into the baseline worktree (same call the eval worktree path uses). */
  provisionFn: typeof provisionWorkspaceDeps;
  /** Run the baseline command in the worktree and capture exit code + combined stdout+stderr.
   *  `allowPrefixes` is the project's `build.verifyCommands` list — passed through to the executor
   *  so custom entries (e.g. `./myverify`) that cleared `validateBaselineCommand` actually spawn. */
  runCommandFn: (cmd: string, cwd: string, allowPrefixes: string[], timeoutMs?: number, env?: Record<string, string>) => Promise<BaselineRunResult>;
  /** Remove the throwaway worktree (called in `finally` — always, even on error). */
  removeWorktreeFn: (srcDir: string, wtDir: string) => { ok: boolean; out: string };
  /** Where to create the baseline worktree (defaults to a uniquely-stamped sibling of the source). */
  worktreeDirFn?: (src: string) => string;
  /** Gate-slot seams (src/build/gateSlot.ts), used only with `build.serialGates` on. Absent → defaults. */
  gateSlotDeps?: GateSlotDeps;
}

function defaultBaselineWorktreeDir(src: string): string {
  return path.join(path.dirname(src), `${path.basename(src)}-baseline-${stampFromDate(new Date())}-${randomUUID().slice(0, 6)}`);
}

/** Default `runCommandFn`: runs the command via `runVerifyCommand` (no shell, bounded output,
 *  `build.verifyTimeoutSeconds` timeout — 5 min by default) and combines stdout+stderr into a single string for the manifest. `allowPrefixes` is the
 *  project's `build.verifyCommands` list — forwarded to the executor so custom entries (e.g.
 *  `./myverify`) that cleared `validateBaselineCommand` are also approved by the spawn guard.
 *
 *  Captures the TAIL of each stream (`capFrom: "tail"`) — the failing-test summary appears at the
 *  END of a test runner's output, so tail-capping makes the manifest useful with large outputs.
 *  The combined join is also tail-sliced so the cap is preserved end-to-end.
 *
 *  Exported for testing: tests that need the real spawn path can inject this directly. */
export async function defaultRunCommandFn(
  cmd: string,
  cwd: string,
  allowPrefixes: string[],
  timeoutMs?: number,
  env?: Record<string, string>
): Promise<BaselineRunResult> {
  const out = await runVerifyCommand(cwd, cmd, { outputCap: BASELINE_OUTPUT_CAP, allowPrefixes, capFrom: "tail", timeoutMs, ...(env ? { env } : {}) });
  if (!out.ran) return { exitCode: null, combined: `[not spawned: ${out.unsafeReason}]` };
  return {
    exitCode: out.exitCode,
    ...(out.timedOut ? { timedOut: true, timeoutMs: out.timeoutMs ?? timeoutMs } : {}),
    combined: [out.stdout, out.stderr].filter(Boolean).join("\n").slice(-BASELINE_OUTPUT_CAP),
  };
}

const defaultVerifiedBaselineDeps: VerifiedBaselineDeps = {
  resolveRefFn: (dir, ref) => revParse(dir, ref),
  addDetachedWorktreeFn: addDetachedWorktreeAt,
  provisionFn: provisionWorkspaceDeps,
  runCommandFn: defaultRunCommandFn,
  removeWorktreeFn: removeWipWorktree,
};

/**
 * Run `baselineCommand` in a THROWAWAY DETACHED worktree at `evalBaseRef`'s resolved SHA,
 * provision deps, capture bounded output, and return a manifest string the evaluator can trust.
 * The manifest is NOT produced by the generator — it is runner-owned and non-gameable.
 *
 * Returns an `UNAVAILABLE: <reason>` string on any post-valid-base infra failure (worktree add,
 * provision, or spawn error); the caller injects this as a note and does NOT abort the eval.
 * The worktree is ALWAYS torn down in the `finally` block, even on error.
 *
 * DOES NOT THROW — infra failures become UNAVAILABLE markers so the eval can proceed degraded.
 * The one case that throws is an UNRESOLVABLE evalBaseRef — that's a pre-launch configuration
 * error (the caller's `resolveEvalProvenance` already enforces it; this is defense-in-depth).
 */
export async function computeVerifiedBaseline(
  ctx: Ctx,
  sourceDir: string,
  baselineCommand: string,
  evalBaseRef: string,
  deps: VerifiedBaselineDeps = defaultVerifiedBaselineDeps,
  /** The env to run with (the gate's own, under `scratchHome`); absent → the executor default. */
  env?: Record<string, string>
): Promise<string> {
  const baseSha = deps.resolveRefFn(sourceDir, evalBaseRef);
  if (!baseSha) {
    // Should have been caught pre-launch, but fail-closed here too.
    throw new Error(`computeVerifiedBaseline: evalBaseRef "${evalBaseRef}" unresolvable in ${sourceDir}`);
  }

  const wtDir = (deps.worktreeDirFn ?? defaultBaselineWorktreeDir)(sourceDir);
  const added = deps.addDetachedWorktreeFn(sourceDir, wtDir, baseSha);
  if (!added.ok) {
    // Attempt teardown even on add failure — the add may have been partial (git left a stub dir).
    // Tolerate a removal failure (a dangling stub can be pruned with `git worktree prune`).
    deps.removeWorktreeFn(sourceDir, wtDir);
    return `UNAVAILABLE: could not create baseline worktree at ${baseSha}: ${added.out.trim().slice(0, 200)}`;
  }

  try {
    // Provision deps (and initialize submodules — the worktree's are empty) so the command
    // (e.g. `npm test`) can run offline.
    try {
      deps.provisionFn(sourceDir, wtDir, ctx.config.git.provisionDeps);
    } catch (e) {
      return `UNAVAILABLE: dep provisioning failed: ${(e as Error).message?.slice(0, 200) ?? String(e).slice(0, 200)}`;
    }

    // Run the command, capturing combined stdout+stderr.
    // Pass the project's verifyCommands as allowPrefixes so the executor's spawn guard accepts
    // custom entries (e.g. `./myverify`) that already cleared `validateBaselineCommand`.
    let result: BaselineRunResult;
    const timeoutMs = verifyTimeoutMs(ctx.config.build);
    try {
      if (gateSlotApplies(ctx.config)) {
        // `build.serialGates`: the run holds the machine-wide gate slot (its timeout starts once the
        // slot is ours), and its env carries the nesting marker over the inherited env.
        const slotEnv = gateSlotEnv(ctx.config, env)!;
        result = (
          await withGateSlot(ctx.config, () => deps.runCommandFn(baselineCommand, wtDir, ctx.config.build.verifyCommands, timeoutMs, slotEnv), deps.gateSlotDeps)
        ).value;
      } else {
        result = env
          ? await deps.runCommandFn(baselineCommand, wtDir, ctx.config.build.verifyCommands, timeoutMs, env)
          : await deps.runCommandFn(baselineCommand, wtDir, ctx.config.build.verifyCommands, timeoutMs);
      }
    } catch (e) {
      return `UNAVAILABLE: command spawn error: ${(e as Error).message?.slice(0, 200) ?? String(e).slice(0, 200)}`;
    }

    const cap = BASELINE_OUTPUT_CAP;
    const raw = result.combined;
    const output = raw.length > cap
      ? `…(output capped at ${cap} bytes; last ${cap} bytes shown)\n` + raw.slice(-cap)
      : raw;
    return (
      `command: ${baselineCommand}\n` +
      `base SHA: ${baseSha}\n` +
      // A timed-out baseline reads as a TIMEOUT, not a bare `exit null` the evaluator could take
      // for a failing base.
      (result.timedOut
        ? `exit code: TIMEOUT — ${timedOutText(result.timeoutMs ?? timeoutMs)} (killed by the executor; the base's outcome was not observed)\n\n`
        : `exit code: ${result.exitCode ?? "(null)"}\n\n`) +
      `--- output (combined stdout+stderr) ---\n${output}`
    );
  } finally {
    const removed = deps.removeWorktreeFn(sourceDir, wtDir);
    if (!removed.ok) {
      // Log only — teardown failure is not fatal; the dangling worktree can be pruned manually.
      warn(`computeVerifiedBaseline: teardown of baseline worktree ${wtDir} failed: ${removed.out.trim()}`);
    }
  }
}

/** True when the two refs name the same commit, tolerating a short-vs-full SHA (git abbreviations):
 *  a case-insensitive exact match OR one being a prefix of the other. */
function shaMatch(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (!x || !y) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

/**
 * Eval-provenance gate (JUDGE roles only). Verifies `expectedHead` against the SOURCE tree's HEAD
 * and/or scopes the changed-files judgment to `evalBaseRef`..HEAD (+ current WIP), returning the task
 * text to inject. THROWS — before any session launches — on a HEAD mismatch (naming both SHAs), an
 * unresolvable base ref (naming the ref), or either param on a non-judge role. Returns `""` when
 * neither param is set (today's behavior, byte-for-byte).
 *
 * `onWorktree` selects the header wording: on a worktree run the graded workspace is a DETACHED
 * WIP-snapshot commit whose PARENT is the verified source HEAD (`addWipWorktree`, `util/git.ts`), so
 * the judge is told its in-workspace `git rev-parse HEAD` will differ and that is NOT tampering; an
 * in-place run states the verified workspace HEAD directly.
 *
 * `baselineManifest` (optional, evaluator-only): when present, appends a `[VERIFIED BASELINE]`
 * block injecting the runner-owned manifest the evaluator must use for pre-existing-failure
 * determinations. A manifest starting with `UNAVAILABLE:` becomes a `[VERIFIED BASELINE: UNAVAILABLE]`
 * note; otherwise it becomes an authoritative `[VERIFIED BASELINE @ <base sha>]` block. PURE: does
 * NOT run commands or touch git itself — the manifest is computed by `computeVerifiedBaseline` and
 * threaded in as a string. The no-`baselineManifest` path is byte-for-byte unchanged.
 */
export function resolveEvalProvenance(
  req: Pick<RoleRunRequest, "roleKind" | "expectedHead" | "evalBaseRef">,
  sourceDir: string,
  opts: { onWorktree: boolean },
  deps: EvalProvenanceDeps = defaultProvenanceDeps,
  baselineManifest?: string
): string {
  const { roleKind, expectedHead, evalBaseRef } = req;
  if (!expectedHead && !evalBaseRef && baselineManifest === undefined) return "";
  if (!isJudgeRole(roleKind)) {
    throw new Error(
      `expectedHead/evalBaseRef are eval-provenance controls for the read-only judge roles ` +
        `(evaluator, reviewer, contract-evaluator) only; rejected for "${roleKind}". Drop them, or run a judge role.`
    );
  }
  let block = "";
  if (expectedHead) {
    const actual = deps.headFn(sourceDir);
    if (!actual)
      throw new Error(
        `expectedHead: could not resolve HEAD of ${sourceDir} to verify against "${expectedHead}" — aborting before launch.`
      );
    if (!shaMatch(actual, expectedHead)) {
      throw new Error(
        `expectedHead mismatch: the ${opts.onWorktree ? "SOURCE checkout" : "workspace"} is at HEAD ${actual} ` +
          `but the brief cites ${expectedHead}. Aborting before launch — check out ${expectedHead} or correct the brief.`
      );
    }
    block += opts.onWorktree
      ? `\n[EVAL PROVENANCE] VERIFIED source HEAD: ${actual} (matches the brief). NOTE: the graded ` +
        `workspace is a DETACHED WIP-SNAPSHOT commit whose PARENT is ${actual}, so \`git rev-parse HEAD\` ` +
        `inside it reports the snapshot commit, NOT ${actual} — this is expected, NOT tampering.\n`
      : `\n[EVAL PROVENANCE] VERIFIED workspace HEAD: ${actual} (matches the brief).\n`;
  }
  let baseSha: string | undefined;
  if (evalBaseRef) {
    const base = deps.resolveRefFn(sourceDir, evalBaseRef);
    if (!base)
      throw new Error(`evalBaseRef "${evalBaseRef}" could not be resolved in ${sourceDir} — aborting before launch.`);
    baseSha = base;
    const committed = deps.diffNamesFn(sourceDir, base) ?? [];
    const wip = deps.wipFn(sourceDir);
    const files = Array.from(new Set([...committed, ...wip])).sort();
    const list = files.length ? files.map((f) => `  - ${f}`).join("\n") : "  (none)";
    block +=
      `\n[EVAL SCOPE] This unit's changed files (\`${evalBaseRef}\`..HEAD plus the source tree's current WIP):\n${list}\n` +
      `Judge SCOPE and DEVIATION assertions ONLY against these files — treat every OTHER changed file in the ` +
      `workspace as pre-existing/foreign WIP and EXCLUDE it from scope/deviation judgments.\n`;
  }
  // Append the runner-owned verified baseline block — PURE (no git/commands here; manifest was
  // computed by computeVerifiedBaseline and passed in). The no-baselineManifest path is unchanged.
  if (baselineManifest !== undefined) {
    if (baselineManifest.startsWith("UNAVAILABLE:")) {
      const reason = baselineManifest.slice("UNAVAILABLE:".length).trim();
      block +=
        `\n[VERIFIED BASELINE: UNAVAILABLE — ${reason}]\n` +
        `Infrastructure failure prevented computing the baseline. NO verified baseline is available. ` +
        `Prose alone is NOT a verified pre-existing-failure manifest — do NOT treat the brief's listed ` +
        `failures as authoritative pre-existing failures.\n`;
    } else {
      const shaLabel = baseSha ?? "unknown";
      block +=
        `\n[VERIFIED BASELINE @ ${shaLabel}]\n` +
        `The following baseline was produced by the RUNNER (trusted) at the base commit, not the generator. ` +
        `Treat ONLY failures reflected in this baseline as pre-existing — any failure NOT in this baseline ` +
        `is a NEW regression that BLOCKS. Do NOT waive a failure on the brief's prose alone.\n\n` +
        `${baselineManifest}\n`;
    }
  }
  return block;
}

/** The SANDBOXED JUDGE roles: the evaluator and the contract-evaluator. Both exercise/probe the
 *  artifact and get writable scratch on an isolated checkout. A hooks-capable contract-evaluator
 *  additionally receives the strict configured verify-command allow-hook only on that boundary;
 *  Codex continues to rely on its native sandbox. */
function isSandboxedJudge(kind: RoleKind): boolean {
  return kind === "evaluator" || kind === "contract-evaluator";
}

interface RoleSpec {
  configKey: "generator" | "contractGenerator" | "contractEvaluator" | "evaluator" | "reviewer";
  promptName: string;
  skillsName: string;
  tools: string[];
  guard: "writer" | "evaluator" | "readonly";
}

const WRITER_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write", "Bash"];
const READ_TOOLS = ["Read", "Glob", "Grep", "Bash"];

const SPECS: Record<RoleKind, RoleSpec> = {
  generator: { configKey: "generator", promptName: "generator", skillsName: "generator", tools: WRITER_TOOLS, guard: "writer" },
  "contract-generator": { configKey: "contractGenerator", promptName: "contract-generator", skillsName: "contractGenerator", tools: READ_TOOLS, guard: "readonly" },
  "contract-evaluator": { configKey: "contractEvaluator", promptName: "contract-evaluator", skillsName: "contractEvaluator", tools: READ_TOOLS, guard: "readonly" },
  evaluator: { configKey: "evaluator", promptName: "evaluator", skillsName: "evaluator", tools: READ_TOOLS, guard: "evaluator" },
  reviewer: { configKey: "reviewer", promptName: "reviewer", skillsName: "reviewer", tools: READ_TOOLS, guard: "readonly" },
};

export interface RoleRunRequest {
  ctx: Ctx;
  roleKind: RoleKind;
  /** Where the artifact lives / the role runs (the cwd). Defaults to ctx.root. */
  workspace?: string;
  /** The task brief (inline) or a file to read it from. One is required. */
  brief?: string;
  briefPath?: string;
  /** The agreed contract (inline) or a file to read it from. */
  contract?: string;
  contractPath?: string;
  /** Re-critique / revision input for a `contract-evaluator` OR `contract-generator` run: paths to
   *  this contract's PRIOR-round critiques, in round order (Round 1 first). The RUNNER — trusted,
   *  unlike the role — reads each file itself and inlines it (labeled `--- Round N critique ---`)
   *  ahead of the contract text, prefixed with the autonomous loop's `RE_CRITIQUE_INSTRUCTION`, so a
   *  fresh contract-evaluator grades the DELTA (and a contract-generator REVISES the standing draft
   *  to address it) instead of relitigating/redrafting from scratch. Because the runner does the
   *  read, a path under `.sparra/` works even though the role's own readscope excludes it. A missing/
   *  unreadable path FAILS CLOSED (throws, naming the path) — bad conductor input, not a silent
   *  skip. Meaningful only for the two negotiation roles; supplying it to any other role kind is a
   *  hard error. Absent/empty → today's behavior, byte-for-byte. */
  priorCritiquePaths?: string[];
  /** Re-grade input for an `evaluator` run: paths to the PRIOR round's ACCEPTED blocking items, in
   *  document order (top-most first). The RUNNER — trusted, unlike the role — reads each file itself
   *  and inlines it (labeled `--- Accepted blocking N ---`) ahead of the contract text, prefixed
   *  with the `ACCEPTED_BLOCKING_INSTRUCTION`, so a fresh evaluator re-grade SEES the prior round's
   *  accepted carve-outs and does not whipsaw-bounce an already-accepted fix. Because the runner
   *  does the read, a path under `.sparra/` works even though the role's own readscope excludes it.
   *  A missing/unreadable path FAILS CLOSED (throws, naming the path) — bad conductor input, not a
   *  silent skip. Meaningful only for `evaluator`; supplying it to any other role kind is a hard
   *  error. Absent/empty → today's behavior, byte-for-byte. */
  priorBlockingPaths?: string[];
  /** Evaluator-only: a path to the GENERATOR's completion report for the artifact under grade. The
   *  RUNNER — trusted, unlike the role — reads the file itself (so a `.sparra/`-resident report works
   *  even though the evaluator's own readscope excludes it), applies the SAME holdout scrub used for
   *  verdict persistence (`redactHoldout`), and inlines the scrubbed content into the evaluator task
   *  under a generator-report label — mirroring how the build loop threads reports between roles. This
   *  is the DURABLE channel a contract clause like "X ran, or a deviation note explains why" is
   *  satisfied through: the interactive evaluator otherwise never sees the generator's report JSON.
   *  Meaningful ONLY for `evaluator` — supplying it to any other role kind is a hard error, rejected
   *  at the shared runner choke point before any backend call. A missing/unreadable path FAILS CLOSED
   *  (throws, naming it) before any backend call, consistent with `priorBlockingPaths`. Absent →
   *  today's behavior, byte-for-byte. */
  reportPath?: string;
  /** A one-off conductor instruction for THIS run ("use simulator B"), appended to the brief under
   *  `CONDUCTOR ADDENDUM (this run only):` for every role. Leak-checked with the brief for the forbid
   *  roles; over {@link ADDENDUM_MAX_BYTES} UTF-8 bytes is rejected pre-launch. Blank → absent. */
  addendum?: string;
  /** Any role: regular TEXT files the RUNNER reads and inlines into the task, in order, each as a
   *  labelled, fenced `Extra input N` block marked as reference data (not instructions) — the channel
   *  for a draft or note under `.sparra/` that a forbid role's read wall would refuse. Capped per file
   *  and in total (`roleInputs.ts`); missing / directory / binary / over-cap → refused pre-launch,
   *  naming the file. A forbid role is refused a holdout, verdict, trace or other evaluator-derived
   *  artifact (lexical + realpath view). `Paths.roleInputDirs` is unchanged. */
  extraInputs?: string[];
  /** INTERNAL: the extra inputs `runRole` already read and checked (so the delegate doesn't re-read). */
  extraInputsRead?: ExtraInput[];
  /** Evaluator only: text logs of commands the CONDUCTOR ran itself. The runner reads them pre-launch
   *  (the `extraInputs` checks, a total budget of their own; the holdout refused), holdout-scrubs them
   *  like the report and inlines them under `CONDUCTOR EVIDENCE (produced by the conductor, not the
   *  harness)`. The judge lists the ids it graded from them (`conductorEvidenceAssertionIds`); those
   *  count as run, not un-run. Never `reportPath` (the generator's claim). `[]` = none. */
  conductorEvidence?: string[];
  /** With `conductorEvidence`: the commit (7–40 hex) the conductor says its logs ran at. */
  conductorEvidenceCommit?: string;
  /** INTERNAL: the conductor evidence `runRole` already read and checked (like `extraInputsRead`). */
  conductorEvidenceRead?: ExtraInput[];
  /** Evaluator-only: replaces `exercise.existingTestCommand` for THIS run (evidence bundle + the
   *  judge's EXISTING TEST SUITE line); `""` = no existing-suite command. A non-empty value runs
   *  whatever the store mode / `runExistingTests`, and must pass the contract-verify-line rule
   *  (`.sparra/` operand + `unsafeExecReason`) pre-launch. The config is never mutated. */
  existingTestCommand?: string;
  /** Holdout file (evaluator-only). Defaults to the project holdout. Pass a PATH, never contents.
   *  If given and missing, the run FAILS CLOSED (throws) rather than silently running without it. */
  holdoutPath?: string;
  /** Repo-relative paths the work concerns — the retrieval key for `memory.retrieval: "relevant"`
   *  (path-ranked PRIOR LEARNINGS). Ignored under the default `"recent"`; absent → recency only. */
  relevantPaths?: string[];
  /** Where to write the normalized verdict (evaluator) / result (others). */
  out?: string;
  /** Backend/model/effort overrides; else the role's config defaults. */
  backend?: string;
  model?: string;
  effort?: RoleConfig["effort"];
  /** Per-call USD budget override (the per-session cap). When omitted, falls back to
   *  `build.maxBudgetUsdPerItem` (behavior unchanged). `0` means unlimited (see budget.ts) —
   *  threaded with nullish-coalescing so a supplied `0` is preserved, not dropped. */
  maxBudgetUsd?: number;
  /** Per-call turn cap override (the per-session cap). When omitted, falls back to
   *  `build.maxTurnsPerSession` (behavior unchanged). Unlike `maxBudgetUsd`, `0`/invalid is NOT a
   *  sentinel — an unbounded turn cap is a footgun, so `parseMaxTurns` drops it to undefined and the
   *  config default applies. Threaded with nullish-coalescing at the session-build site. */
  maxTurns?: number;
  /** Per-call `exercise.mechanism` for THIS role-run only: the evaluator's exerciser + guidance and
   *  the generator/reviewer Swift-conventions gate read it instead of the config value. Only the
   *  mechanism is swapped — whatever it needs (`exercise.web.startCommand`, `customRecipe`, …) still
   *  comes from the loaded, trust-gated config, and neither that object nor the file is changed. An
   *  unknown value throws before any backend call. Absent → the config value. */
  exerciseMechanism?: ExerciseMechanism;
  /** Opt the writer/generator role into the `allowVerifyBash` allow-hook even on an in-place run
   *  that has no `build.branch` — so an interactive `run_role` (the `/sparra-loop` path) can auto-run
   *  its project's `build.verifyCommands` (typecheck/test/build) on a hooks-only backend without each
   *  gate hitting the permission wall. Reuses the SAME strict allow-decider; the opt-in only drops the
   *  branch precondition. Default (undefined/false) preserves today's behavior. No-op for non-writer
   *  roles (only `scopedWriterGuard` consumes it). */
  allowVerify?: boolean;
  /** Run the role in a TEMPORARY linked git worktree snapshotted from the CURRENT working tree of
   *  the selected workspace (WIP-faithful: uncommitted tracked edits, untracked non-ignored files,
   *  tracked deletions) — so an in-place `sparra eval` gets writable exercise scratch (the
   *  linked-worktree branch of `exerciseScratchEnabled`) without manual `git worktree add` +
   *  node_modules copying. Read-only judge roles only (evaluator, reviewer); a WRITER is rejected
   *  (the generator gets its build worktree via the full loop). Torn down after the run. */
  useWorktree?: boolean;
  /** With `useWorktree`: keep the temp worktree after the run (its path is printed) instead of
   *  removing it — for inspecting exactly what was graded. */
  keepWorktree?: boolean;
  /** Run the GENERATOR (writer) in a PERSISTENT, named per-unit git worktree (U-W): first use
   *  creates a linked worktree on a `sparra/<name>` branch cut from the source HEAD, provisions deps,
   *  and registers it in the build store; subsequent rounds with the same name REUSE that tree, so
   *  the generator's WIP survives round N → N+1 (distinct from the judges' throwaway `useWorktree`
   *  snapshot). The worktree IS the writer's safety boundary. Torn down explicitly via
   *  `removeUnitWorktree` (CLI `role rm-worktree` / MCP `remove_unit_worktree`) on accept/abandon.
   *  WRITER role ONLY; rejected for a judge role, and mutually exclusive with `useWorktree`. */
  unitWorktree?: string;
  /** Injectable git/fs seams for the persistent unit-worktree lifecycle (tests inject fakes so no
   *  real worktree add / dep copy is needed). */
  unitWorktreeDeps?: UnitWorktreeDeps;
  /** Eval provenance (JUDGE roles only — evaluator, reviewer, contract-evaluator): the commit SHA
   *  the brief cites as the artifact to grade. VERIFIED before any session launches — the runner
   *  resolves the SOURCE checkout's HEAD (on a `useWorktree` run) or the workspace HEAD (in place)
   *  and ABORTS with an error naming BOTH SHAs on mismatch, so a judge never grades the wrong tree.
   *  A match injects a provenance header (on a worktree run it also states the workspace is a
   *  detached WIP-snapshot commit whose parent is that HEAD). Rejected for a writer/contract-generator. */
  expectedHead?: string;
  /** Eval provenance (JUDGE roles only): a base ref (`<base>..HEAD` + current WIP of the SOURCE
   *  tree) that scopes the changed-files judgment to THIS unit — so a worktree snapshot bundling
   *  another unit's uncommitted WIP doesn't make scope/deviation assertions FAIL on foreign files.
   *  The resolved changed-file list is injected as a scope block. An unresolvable ref ABORTS
   *  pre-launch. Rejected for a writer/contract-generator. */
  evalBaseRef?: string;
  /** Evaluator-only opt-in: a command from `build.verifyCommands` to run at `evalBaseRef`'s SHA in
   *  a throwaway DETACHED worktree, producing a runner-owned `[VERIFIED BASELINE]` block the
   *  evaluator trusts over any brief prose. Requires `evalBaseRef`. Rejected for non-evaluator roles
   *  (pre-launch error). Non-matching / chained / piped / subshell commands are rejected pre-launch
   *  WITHOUT spawning. An infra failure AFTER the base resolves yields a
   *  `[VERIFIED BASELINE: UNAVAILABLE]` note; the eval proceeds (degrade-safe). Off by default. */
  baselineCommand?: string;
  /** Injectable seams for the baseline computation (tests inject fakes so no real worktree/spawn
   *  is needed). Defaults use the real git/provision/exec seams. */
  baselineCommandDeps?: VerifiedBaselineDeps;
  /** Per-call `evaluator.mode` (evaluator-only): HOW the judge obtains its evidence — `exercise`,
   *  `evidence` (the harness-run `[HARNESS EVIDENCE]` bundle), `inspect` (read-only) or `auto`
   *  (resolved per fallback attempt). Unknown values and non-evaluator roles throw pre-launch.
   *  Absent → the config value (default `auto`). */
  evaluatorMode?: EvaluatorMode;
  /** Seam (evaluator-only; no CLI/MCP surface): compute the `[HARNESS EVIDENCE]` bundle EAGERLY and
   *  show it to every attempt, whatever its mode (the bundle drives the exercise status only on an
   *  `evidence`-mode final attempt). Ignored for an `inspect` run. Rejected pre-launch for any other
   *  role. Unset → the mode decides. */
  harnessEvidence?: boolean;
  /** Injectable seams for the evidence bundle (tests fake the runner/git/clock). */
  harnessEvidenceDeps?: Partial<EvidenceDeps>;
  /** Evaluator-only opt-in (requires `evalBaseRef`): when the harness evidence bundle recorded
   *  configured gates that RAN and FAILED, rerun the first {@link MAX_FAILING_GATE_BASELINES} of them
   *  once at `evalBaseRef`'s SHA (the same throwaway-worktree path as `baselineCommand`) and inject
   *  each as a `[VERIFIED BASELINE]` block — "does it fail at base too?" answered by the runner.
   *  Only meaningful in `evidence` mode (or the `harnessEvidence` seam); otherwise a warning. */
  baselineFailingGates?: boolean;
  /** INTERNAL: set by the temp-worktree wrapper, which strips `evalBaseRef` — the SOURCE dir and base
   *  ref the failing-gate reruns resolve against (never the detached snapshot). Not a public API. */
  failingGateBaseline?: { sourceDir: string; evalBaseRef: string };
  /** INTERNAL: set ONLY by `runRoleInUnitWorktree` — this generator run came through `unitWorktree`.
   *  With the linked-worktree check it gates the plain `git add` / `git commit` allow. Not public. */
  viaUnitWorktree?: boolean;
  /** INTERNAL: pre-computed baseline manifest threaded from the temp-worktree wrapper to the
   *  in-place delegate (mirrors `provenanceText`). Not a public API — set `baselineCommand` instead. */
  baselineManifest?: string;
  /** Injectable git seams for the eval-provenance verification/scoping (tests inject fakes so no
   *  real repo/`git` spawn is needed). Defaults resolve HEAD / a ref / changed files via git.ts. */
  provenanceDeps?: EvalProvenanceDeps;
  /** INTERNAL: pre-resolved provenance/scope text, computed by the temp-worktree wrapper against the
   *  SOURCE tree (before the snapshot) and threaded to the in-place delegate so it isn't recomputed
   *  against the detached snapshot HEAD. Not a public API — set `expectedHead`/`evalBaseRef` instead. */
  provenanceText?: string;
  /** Source dir for dep provisioning (node_modules etc.) into a linked-worktree workspace. The
   *  temp-worktree wrapper sets this to the SELECTED source dir (the dir the worktree was
   *  snapshotted from) so `sparra eval <other-dir> --worktree` provisions THAT project's deps —
   *  never ctx.root's. Defaults to ctx.root (the pre-existing behavior for a plain
   *  `role run --workspace <linked-worktree>`, whose worktrees are cut from ctx.root). */
  depSourceDir?: string;
  /** Resume a prior role-run's backend session — so an iterate round (e.g. re-running the
   *  generator with feedback) doesn't re-read the whole worktree from scratch. Pass the
   *  `sessionId` AND `backend` returned by the previous RoleRunResult. A session id isn't
   *  portable across backends, so on a backend switch the resume is IGNORED (fresh session +
   *  a warning). Mirrors the build loop's generatorSessionId/generatorBackend. */
  resumeSessionId?: string;
  resumeBackend?: string;
  /** Injectable for tests; defaults to the real backend session. */
  runSessionFn?: (p: RunSessionParams) => Promise<RunResult>;
  /** Injectable for tests; defaults to the real COW dep provisioner. Lets a test assert the
   *  worktree-workspace gets node_modules provisioned without a real `cp`. */
  provisionFn?: typeof provisionWorkspaceDeps;
  /** Injectable for tests; defaults to the real submodule init. Called (instead of `provisionFn`,
   *  which already includes it) on a linked worktree when `git.provisionDeps.enabled` is false. */
  provisionSubmodulesFn?: typeof provisionSubmodules;
  /** Injectable for tests; defaults to the real SwiftPM dep-prewarm. Lets a test assert a Swift
   *  worktree gets `swift package resolve` prewarmed into its durable cache without a real toolchain. */
  prewarmSwiftFn?: typeof prewarmSwiftPackages;
  /** Injectable for tests; defaults to the real git/fs source-integrity deps. */
  integrityDeps?: IntegrityDeps;
  /** Injectable for tests; lists the workspace's changed/untracked files (abs paths) — used to
   *  detect a writer that produced ZERO file changes (the permission-starved no-progress case).
   *  Defaults to `changedFiles` (git status --porcelain). */
  changedFilesFn?: (workspace: string) => string[];
  /** Injectable for tests; content-hashes a single file (abs path) so writer progress is detected
   *  by per-file CONTENT comparison, not path-set membership — an edit to a file already dirty at
   *  run start (the normal continuation/fix-round case) is real progress. Called ONLY on the union
   *  of the before/after changed-file sets (bounded cost; clean untouched files are never read).
   *  Defaults to `fileContentHash` (sha-256 of the bytes, or `ABSENT_CONTENT` if unreadable). */
  hashFileFn?: (file: string) => string;
  /** Injectable for tests; the workspace HEAD sha (null outside git). A writer that COMMITS its work
   *  leaves a clean tree, so progress also counts files in `<HEAD before>..HEAD`. Default `revParse`. */
  headFn?: (workspace: string) => string | null;
  /** Injectable for tests; abs paths changed between `base` and HEAD (null on failure). Default `diffNames`. */
  committedFilesFn?: (workspace: string, base: string) => string[] | null;
  /** Evaluator-path only: the identity of whoever produced the artifact under grade (the generator).
   *  When supplied, the runner compares the evaluator's ACTUAL post-fallback `{ backend, model }`
   *  against this baseline using the same equality rule as the U-6 independence guard
   *  (`backendKey(a) === backendKey(b) && a.model === b.model`, where `backendKey = r => r.backend
   *  ?? "claude"`). Sets `sameModelGrade: true` on the result/payload when they match (the cross-model
   *  gate has collapsed to a same-model grade), `false` when they differ, and leaves `sameModelGrade`
   *  `undefined` when this field is absent. When `true`, the verdict notes carry a short "same-model
   *  grade — not cross-model" note. Fully backwards-compatible: callers that omit this field see
   *  identical behavior to before. */
  crossModelBaseline?: { backend?: string; model?: string };
  /** Injectable for tests: overrides the real `isLinkedWorktree` git probe that detects whether the
   *  workspace is a linked worktree. Inject `() => true` to force the worktree-boundary signal
   *  without needing a real `git worktree add` — so runner-level tests can verify BOTH call sites
   *  (the guard and the selfVerifyGuidance warning) are threaded from the one `onLinkedWorktree`
   *  signal without a live git repo. Production code uses the real probe (default: undefined). */
  isLinkedWorktreeFn?: (dir: string) => boolean;
  /** Injectable for tests; defaults to the real `buildExerciser` (evaluator role only). Lets a test
   *  assert the harness-status override without driving a live model through run_command. */
  buildExerciserFn?: (
    config: Ctx["config"],
    workspace: string,
    opts?: { inProcessMcp?: boolean; envFn?: () => Record<string, string> | undefined; simulator?: ReservedSimulator }
  ) => Exerciser;
  /** Simulator-pool seams (`exercise.ios.simulators`; tests inject the listing, clock, liveness, dir). */
  simulatorPoolDeps?: SimulatorPoolDeps;
  /** INTERNAL — set by `runRole` to the pool simulator this run holds; never set by a caller. */
  simulator?: ReservedSimulator;
  traceDir?: string;
  traceSeq?: number;
  /** The `/sparra-loop` loop and unit this role-run belongs to. When set, both ids must pass
   *  `isSafeId` (checked pre-launch) and the runner appends ONE line per role-run to
   *  `<ctx.root>/.sparra/loop/<id>/ledger.jsonl` (paths + metadata only; best-effort). */
  loop?: { id: string; unit: string };
  /** Injectable for tests: the ledger line writer (default: mkdir + append under ctx.root). */
  loopLedgerAppendFn?: (file: string, line: string) => void;
  /** Injectable for tests: the artifact writer for the verdict, `out`, critique, review, generator
   *  report and contract files (default: the real `writeText`). A throw (ENOSPC, EACCES…) becomes an
   *  `errors` entry; the outcome is still returned. */
  writeTextFn?: (file: string, content: string) => Promise<void>;
  /** Evaluator only: run with a scratch home (`src/build/scratchHome.ts`); overrides
   *  `evaluator.scratchHome` either way. Present on another role → rejected before any spend. */
  scratchHome?: boolean;
  /** Evaluator only: extra paths to watch (added to `evaluator.guardPaths`; `src/build/guardPaths.ts`).
   *  Present on another role → rejected before any spend. */
  guardPaths?: string[];
  /** Test seam: the platform the scratch-home layer is built for (default `process.platform`). */
  scratchHomePlatform?: NodeJS.Platform;
  /** Test seam: the metadata-only fs the guard snapshots read through, and the real home `~` means. */
  guardFs?: GuardFs;
  guardHome?: string;
  /** INTERNAL: the guard watch `runRole` started before any route (so a temp worktree, a baseline
   *  and the gates are all inside it). Not a public API — set `guardPaths` instead. */
  guardWatch?: GuardWatch;
}

/** One input a role asked for and the guard refused. Paths/tool names only. */
export interface DeniedInput {
  tool: string;
  target: string;
  reason: string;
}

/** Tools whose refusal means the role could not READ something it wanted. A denied Write/Edit or a
 *  blocked Bash mutation is the guard working as designed, and must not read as a starved input. */
const STARVED_INPUT_TOOLS = new Set(["Read", "Glob", "Grep", "NotebookRead"]);

/** Project recorded guard denials onto the result fields — deduped by tool+target, capped. */
export function deniedInputSummary(denials: DeniedInput[]): { degraded?: boolean; deniedInputs?: DeniedInput[] } {
  const reads = denials.filter((d) => STARVED_INPUT_TOOLS.has(d.tool));
  if (!reads.length) return {};
  const seen = new Set<string>();
  const deniedInputs: DeniedInput[] = [];
  for (const d of reads) {
    const key = `${d.tool}:${d.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deniedInputs.push(d);
    if (deniedInputs.length >= 20) break;
  }
  return { degraded: true, deniedInputs };
}

export interface RoleRunResult {
  ok: boolean;
  roleKind: RoleKind;
  backend: string;
  model: string;
  resultText: string;
  /** Present for the evaluator role. */
  verdict?: Verdict;
  /** Path the verdict/result was written to, if `out` was given. */
  outPath?: string;
  /** Path the AUTO-PERSISTED critique was written to (`contract-evaluator` only). Always set when the
   *  role produced a critique — independent of `out` — because the documented loop threads a prior
   *  round's critique by PATH (`priorCritiquePaths`), and the critique exists nowhere else: the trace
   *  holds the inlined prompt and progress notes, not the critique body. */
  critiquePath?: string;
  /** `reviewer` only: the AUTO-PERSISTED, holdout-redacted review findings (`.sparra/reviews/`). Set
   *  whenever the reviewer produced text — the findings otherwise live only in `resultText`. */
  reviewPath?: string;
  /** `generator` only: the AUTO-PERSISTED final report (`.sparra/gen-reports/`), set whenever the run
   *  produced text. Recorded in the loop ledger, where a loop evaluator run picks it up. */
  generatorReportPath?: string;
  /** Evaluator only: where the inlined generator report came from — the caller's `reportPath`
   *  (`explicit`) or the loop ledger's newest report for the unit (`loop-ledger`). Absent → none. */
  reportPathSource?: "explicit" | "loop-ledger";
  /** `contract-generator` only: a trailing self-applied agreement marker was stripped from the
   *  persisted contract (only the contract-evaluator can agree). Absent when nothing was stripped. */
  selfAgreementStripped?: boolean;
  /** `contract-generator` / `contract-evaluator`: the contract's "I will verify by" lines the harness
   *  executor would refuse (static `unsafeExecReason` lint, no spawn; ≤20, command ≤160 chars).
   *  Absent for a lint-clean contract. */
  verifyLint?: VerifyLintFinding[];
  /** `contract-evaluator` only: the agreement as the RUNNER decided it — the model's parsed marker,
   *  downgraded to `rejected` when {@link verifyLint} is non-empty. The envelope reads this. */
  contractAgreement?: ContractAgreement;
  /** Path the AUTO-PERSISTED, holdout-redacted verdict was written to (evaluator role only). Always
   *  set for an evaluator run — independent of `out` — so an interactive/loop cycle leaves
   *  evaluator-side evidence (scores, failed assertions, blocking reasons) on disk for `sparra
   *  reflect`, whose bundle rightly excludes the holdout-bearing evaluator traces. Uniquely named,
   *  so runs that reuse item ids never clobber each other. */
  verdictPath?: string;
  /** Evaluator only, when the FINAL attempt ran in `evidence` mode (or the `harnessEvidence` seam was
   *  set): the persisted runner-owned evidence bundle (JSON under `.sparra/evidence/`). Absent
   *  otherwise or when the write failed. */
  evidencePath?: string;
  /** Evaluator only, same gate as {@link evidencePath} but set even when the bundle write failed:
   *  how many bundle entries ran to an exit code. 0 ⇒ `errors` carries the "observed no gate" lines. */
  gatesObserved?: number;
  /** Evaluator only: the FINAL attempt's requested / effective evaluator mode and the `auto` reason. */
  evaluatorMode?: EvaluatorModeResolution;
  /** Dir the run streamed its transcript to (`NN-role.md` inside). For a non-evaluator role this
   *  is holdout-free (holdout is dropped from its scope) and the conductor may tail it for live
   *  progress; the EVALUATOR's trace dir is holdout-bearing and is NOT exposed over MCP. */
  traceDir: string;
  sessionId: string;
  /** THIS run's own spend — on a resumed session too (the session's earlier runs are subtracted; see
   *  {@link sessionCostUsd}). Includes a one-shot re-ask's spend. */
  costUsd: number;
  /** THIS run's own tokens (same rule as {@link costUsd}). */
  tokens: number;
  /** Resumed runs only (`resumeSessionId` honored): the session's CUMULATIVE cost across the original
   *  and every resumed run, through this one. Absent on a fresh run, where it would equal `costUsd`. */
  sessionCostUsd?: number;
  /** Resumed runs only: the session's cumulative tokens (see {@link sessionCostUsd}). */
  sessionTokens?: number;
  /** Set when an active USD cap (`maxBudgetUsd` / `build.maxBudgetUsdPerItem`) was reached by THIS
   *  run's own spend ({@link costUsd}, re-ask included) — never by a resumed session's earlier runs.
   *  Telemetry, not a classification flag: {@link hitBudget} says the backend STOPPED on the cap. */
  budgetExceeded?: boolean;
  errors: string[];
  /** Set when the FINAL attempt still hit a provider rate/usage/session limit (or an empty
   *  completion classified as one). The conductor should treat this as "retry / fall back",
   *  NOT as a behavioral failure to feed back to the generator. Auto-fallback via
   *  `roles.<role>.fallback` is tried first; this is set only if the whole chain was exhausted —
   *  except an `auth` limit, which STOPS the chain at once (see {@link authFailure}). */
  limitHit?: LimitHit;
  /** Set when the run stopped on an `auth` limit (expired/missing login, rejected credentials). The
   *  fallback chain is NOT walked on an auth limit — a login doesn't fix itself and another model would
   *  hide it — so this names the backend/model whose credentials failed plus the remediation `hint`
   *  (also appended to `errors`). The conductor should fix the login and re-run, not retry/fall back. */
  authFailure?: AuthFailure;
  /** Set for a WRITER role (generator) that finished WITHOUT changing any file — the
   *  permission-starved / blocked-brief signature (the failure where every read was denied and the
   *  run produced nothing while burning tokens). Like `limitHit`, the conductor should treat this
   *  as "investigate the brief/permissions", NOT a behavioral FAIL to feed back to the generator.
   *  Never set when `limitHit` is (a limited run legitimately did nothing). */
  noProgress?: boolean;
  /** Set when the idle watchdog stopped the session: no backend event for `minutes` (see
   *  `build.idleTimeoutMinutes`). An INFRASTRUCTURE outcome — never a verdict (no `verdict`, no
   *  verdict file), never a limit (`limitHit`/`authFailure`), never a writer fault (`noProgress`).
   *  A read-only role was already retried once; a writer never is. Strings are bounded, and
   *  holdout-redacted for a judge. */
  idleTimeout?: IdleTimeout;
  /** Set when the backend refused to START the session (pre-spend: Codex MCP isolation / missing
   *  SDK, agy CLI missing). An INFRASTRUCTURE outcome like `idleTimeout` — never a verdict (no
   *  `verdict`, no verdict file), never a limit, never re-asked or fallen back; `ok` is false and
   *  `errors` keeps the reason. */
  sessionNotStarted?: SessionNotStarted;
  /** The pool simulator this run held (`exercise.ios.simulators`) and how long it waited for it. */
  simulator?: SimulatorReport;
  /** The wait for a pool simulator expired: an ENVIRONMENT outcome (no session, no verdict). */
  simulatorUnavailable?: SimulatorUnavailable;
  /**
   * Set when the guard REFUSED one or more of the role's read attempts (`Read`/`Glob`/`Grep`), so
   * the artifact it produced was built without an input it went looking for. A denied role does not
   * stop: observed in the field, a contract-generator refused its brief noted the refusal INSIDE the
   * contract and emitted `CONTRACT: AGREED` anyway — honest, and still a confident artifact built on
   * reconstruction, which a conductor only discovered rounds later. The conductor should treat this
   * as "check the inputs/permissions", not as a graded outcome.
   *
   * CLAUDE-ONLY by construction (like the turns-remaining warning): it rides the PreToolUse hook,
   * and Codex reports `hooks: false` — there a role is bounded by the OS sandbox, which refuses
   * reads without telling the harness which. Absent does NOT mean "nothing was refused" on Codex.
   */
  degraded?: boolean;
  /** The refused read attempts behind `degraded` (deduped, capped). Tool + target PATH only — never
   *  file content, so this stays holdout-safe. */
  deniedInputs?: DeniedInput[];
  /** Set when the run stopped at the per-session turn cap (`build.maxTurnsPerSession`) with work
   *  unfinished — NOT a behavioral failure. The conductor should RESUME the same session
   *  (`resumeSessionId` + `resumeBackend` = this result's `sessionId`/`backend`) to continue where
   *  it left off, exactly as the build loop does, rather than re-reading the workspace or treating
   *  it as a FAIL. */
  hitMaxTurns?: boolean;
  /** Set for a WRITER role whose run ended with an empty completion (the backend's explicit
   *  marker) or a budget-cap death, but whose files DID change — the work LANDED; only the
   *  completion report failed to emit. NOT a behavioral failure and NOT a limit ("nothing ran"):
   *  the conductor should RESUME the session (`resumeSessionId` + `resumeBackend` = this result's
   *  `sessionId`/`backend`) to re-emit the report, or accept the landed work as-is — never re-run
   *  the item from scratch (a second generator would clobber what landed) and never feed it back
   *  as a FAIL. */
  emptyCompletion?: boolean;
  /** ALWAYS populated for a WRITER role, however the run ended: the count of newly-changed paths
   *  (present after the run that were not in the pre-run snapshot). Telemetry, not a
   *  classification flag — >0 means work landed on disk, so the conductor can distinguish "empty
   *  result but the work is there" from "empty and nothing happened" without a git probe of its
   *  own. */
  filesChanged?: number;
  /** Set when the run stopped on OUR OWN per-call USD cap (`maxBudgetUsd` /
   *  `build.maxBudgetUsdPerItem`) — not a provider `limitHit`, not a turn cap. Telemetry, not a
   *  behavioral failure: the conductor should RESUME the same session via this result's
   *  `sessionId`/`backend` (raising the cap if warranted) rather than re-running or treating it
   *  as a FAIL. */
  hitBudget?: boolean;
  /** Why the session ended, as the backend reported it (see `AgentResult.terminalReason`). When
   *  `permissionDenials > 0`, a report saying "the user stopped/rejected" means the permission layer
   *  refused those calls — nobody stopped the session. Absent when the backend reports nothing. */
  endReason?: SessionEndReason;
  /** Set for a `unitWorktree` writer run (U-W): the PERSISTENT per-unit worktree the generator ran
   *  in — its name, dir, branch, and whether THIS call created it. Surfaced over MCP + CLI so the
   *  conductor knows WHERE the WIP lives (to reuse next round, or tear down on accept/abandon). */
  unitWorktree?: { name: string; dir: string; branch: string; created: boolean };
  /** Populated when the run fell back from a primary backend/model to an alternate one in the
   *  `roles.<role>.fallback` chain. Carries the REQUESTED role's identity — the backend/model that
   *  WAS CONFIGURED but hit a limit and was replaced. When absent, no fallback occurred and
   *  `backend`/`model` equal the requested config. The actual post-fallback identity is always in
   *  the top-level `backend`/`model` fields (unchanged). */
  fallbackFrom?: { backend: string; model?: string };
  /** `true` when `crossModelBaseline` was supplied AND the evaluator's ACTUAL post-fallback
   *  backend+model matches the baseline producer (using the same equality rule as the U-6
   *  second-opinion independence guard: `backendKey === backendKey && model === model`). Signals
   *  that the cross-model adversarial gate has collapsed to a same-model grade — the evaluator
   *  is the same model family as the generator it is grading. `false` when a baseline is supplied
   *  but differs; `undefined` when no baseline was supplied (fully backwards-compatible). */
  sameModelGrade?: boolean;
  /** Set for a WRITER (generator) run where the contract references a configured verify command
   *  (`build.verifyCommands`) but self-verify is NOT enabled (no `allowVerify`, no `build.branch` /
   *  worktree boundary) — a structurally-guaranteed "unverified" claim signature.  Names the
   *  specific gated commands and how to enable them so the conductor knows to pass `allowVerify`
   *  (or run on a worktree) BEFORE the session launches rather than encountering unverified claims
   *  in the evaluation.  HOLDOUT-SAFE: contains only command strings / config guidance.
   *  Null/absent when self-verify IS enabled, the contract references no verify command, or
   *  `verifyCommands` is empty. */
  verifyGateWarning?: string;
  /** Set when the unit worktree (branched from HEAD) is MISSING a path the brief/contract NAMES that
   *  exists as uncommitted work in the source tree. A judge's `--worktree` snapshot is WIP-faithful,
   *  so the generator and its grader would be looking at different trees. Advisory, not a failure:
   *  the asymmetry between the two worktree kinds is deliberate — the silence was the defect. */
  wipGapWarning?: string;
  /** F1 telemetry: the count of `.sparra`→marker neutralizations `remapBriefForWorkspaceCounted`
   *  made on the conductor-authored brief for THIS run (code spans are exempt, so a QUOTED `.sparra`
   *  reference is preserved and not counted). Present (>0) only when a substitution occurred on a
   *  worktree remap; absent/zero for an in-place run (workspace == root) or a brief with no `.sparra`
   *  prose. Informational — lets a conductor see a brief was neutralized without reading logs. */
  remapCount?: number;
  /** WRITER only: the run changed files but its outcome still carries no completion report — after
   *  the one bounded report re-ask, or because `build.jsonReask` is off. `errors` names it. The work
   *  landed; the conductor resumes the session for the report (or reads the diff), never re-runs. */
  reportMissing?: boolean;
  /** The FINAL text ends by asking or waiting for the user (`?`, "waiting for your go", "You asked me
   *  to stop…") — a headless role has nobody to answer. Any role. */
  awaitingUser?: boolean;
  /** `contract-evaluator` only: the critique MENTIONS an agreement marker but parsed as `rejected`
   *  (negated, quoted, conditional, mid-sentence…). Quotes the first such line, trimmed, ≤300 chars,
   *  holdout-redacted — so an agreement read as a rejection is explained, not silent. */
  contractMarkerWarning?: string;
  /** Set when {@link limitHit} is set and the run has a session id: the exact resume. `cliArgs` are
   *  the `sparra role run` flags to add; MCP callers pass `resumeSessionId`/`resumeBackend`. `resetAt`
   *  (ISO) is the provider's reset time when known (`limitHit.resetAt`). */
  resumeHint?: ResumeHint;
  /** Every completed run: the absolute path of the `.sparra/config.yaml` that applied, or `"defaults"`. */
  configPath?: string;
  /** Set when `workspace` is in a DIFFERENT git repo that has its own `.sparra/config.yaml` — which was
   *  NOT applied (a warn + `errors` note say so). Absolute path. */
  workspaceConfigPath?: string;
  /** contract-evaluator in a loop, given no `priorCritiquePaths`, while the loop ledger already holds
   *  critique(s) for the unit: the exact paths to pass next time. Nothing was injected. */
  priorCritiqueHint?: PriorCritiqueHint;
  /** Generator only: `contractHashOf` of the contract text the role was GIVEN (set when non-empty).
   *  For the loop ledger only — it is not in the envelope. */
  contractReadHash?: string;
  /** The contract file differs from the text the generator read: at the end of a generator run with a
   *  `contractPath`, or when a loop evaluator grades against a contract the unit's newest generator did
   *  not read. Reported only — the grade is unchanged. Paths, hashes and a fixed hint. */
  contractDrift?: ContractDrift;
  /** Self-verifying writer only: the agreed contract's verify lines `contractVerifyAllowList` did NOT
   *  admit to the allow-hook, with why (warned before the session launched). */
  verifyAllowRefused?: { command: string; reason: string }[];
  /** Evaluator, whenever `scratchHome` was on: how the attempt that RAN was isolated — `session`
   *  `isolated` (Codex) or `gates-only` (Claude/agy, with an `errors` line saying so). */
  scratchHome?: ScratchHomeReport;
  /** Evaluator, when a guarded path changed during the run (gates included): the paths and change
   *  kinds — no contents. Never flips the verdict; nothing was reverted. Absent when nothing changed. */
  guardedPathChanges?: GuardedPathChange[];
}

/** The exact resume for a run stopped on a provider limit. */
export interface ResumeHint {
  resumeSessionId: string;
  resumeBackend: string;
  cliArgs: string[];
  resetAt?: string;
}

/** A resume hint for a limit-stopped run, or `undefined` without a limit or a session id. */
export function resumeHintFor(limitHit: LimitHit | undefined, sessionId: string | undefined, backend: string): ResumeHint | undefined {
  if (!limitHit || !sessionId) return undefined;
  const resetAt = typeof limitHit.resetAt === "number" && Number.isFinite(limitHit.resetAt) ? new Date(limitHit.resetAt).toISOString() : undefined;
  return {
    resumeSessionId: sessionId,
    resumeBackend: backend,
    cliArgs: ["--resume-session", sessionId, "--resume-backend", backend],
    ...(resetAt ? { resetAt } : {}),
  };
}

/** An `auth` limit surfaced to the conductor: whose credentials failed and how to fix them.
 *  Holdout-safe (backend/model ids + a fixed per-backend hint). */
export interface AuthFailure {
  backend: string;
  model?: string;
  hint: string;
}

/** The ground-truth end-of-session facts a backend reported (holdout-safe: strings + a count). */
export interface SessionEndReason {
  terminalReason?: string;
  stopReason?: string;
  refused?: boolean;
  permissionDenials?: number;
  /** WHICH calls were refused (all up to 10, else the first 5, a `"<N> refusals omitted"` gap marker
   *  and the last 5; input cut to 100 chars) — the role's own tool inputs,
   *  holdout-redacted when a holdout is present. Absent when the backend named none. */
  permissionDenied?: PermissionDenied[];
}

/** The runner note appended to a contract-evaluator critique whose agreement the verify lint voided —
 *  worded like the build loop's `HARNESS VERIFY-PROBE` bounce, one line per refused command. */
export function verifyLintNote(lint: VerifyLintFinding[]): string {
  return (
    `HARNESS VERIFY-LINT: the agreement is void — these "I will verify by" commands are unsafe for the harness executor AS WRITTEN ` +
    `(single self-contained commands only: no chaining/pipe/redirect/env prefix; argv[0] must be a known runner or a build.verifyCommands entry). ` +
    `Replace them with commands the harness can actually run:\n${lint.map((l) => `- \`${l.command}\` — ${l.reason}`).join("\n")}`
  );
}

/** Collect `SessionEndReason` from a backend result; undefined when it reported none of it. With
 *  `holdoutText`, each refused call's input goes through `redactHoldout` (model-produced text) on
 *  the backend's UNTRUNCATED copy, and only THEN is cut to 100 chars — so a holdout line the cut
 *  would split is still redacted whole. */
export function sessionEndReason(
  res: Pick<RunResult, "terminalReason" | "stopReason" | "refused" | "permissionDenials" | "permissionDenied" | "permissionDeniedFull">,
  holdoutText = ""
): SessionEndReason | undefined {
  const source = res.permissionDeniedFull?.length ? res.permissionDeniedFull : res.permissionDenied;
  const named = source?.map((d) => ({
    tool: d.tool,
    input: (holdoutText ? redactHoldout(d.input, holdoutText) : d.input).slice(0, PERMISSION_DENIED_INPUT_LEN),
  }));
  const r: SessionEndReason = {
    ...(res.terminalReason ? { terminalReason: res.terminalReason } : {}),
    ...(res.stopReason ? { stopReason: res.stopReason } : {}),
    ...(res.refused ? { refused: true } : {}),
    ...(res.permissionDenials ? { permissionDenials: res.permissionDenials } : {}),
    ...(named?.length ? { permissionDenied: named } : {}),
  };
  return Object.keys(r).length ? r : undefined;
}

/** A contract-generator output is a contract only when it has a markdown heading AND names its
 *  assertions — a limit notice, a refusal or a "required input missing, stopping" note has neither. */
export function looksLikeContract(text: string): boolean {
  return /^#{1,6}\s+\S/m.test(text) && /assertion/i.test(text);
}

/** Last non-empty line asks or waits for the user — a headless role has nobody to answer. */
const AWAITING_USER_RE =
  /\b(?:waiting (?:for|on) (?:your |a |the )?(?:go(?:-ahead)?|confirmation|approval|input|instructions?|response|reply|answer)|you asked me to stop|let me know (?:if|when|whether|how)|shall i\b|should i (?:proceed|continue|go ahead)|awaiting (?:your )?(?:go|confirmation|approval|input|instructions?))/i;

/**
 * Does the role's FINAL text end by asking or waiting for the user? Generators ended rounds with
 * "You asked me to stop…" or "waiting for go" when nobody had said anything — work done, no report,
 * nobody to answer. Keys on the last non-empty line only: it ends with `?` (after trailing emphasis),
 * or names a waiting/stop phrase. A normal report ending "All 12 tests pass." is not flagged.
 */
export function endsAwaitingUser(text: string): boolean {
  const last = (text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
  if (!last) return false;
  return /\?[\s*_)"'”]*$/.test(last) || AWAITING_USER_RE.test(last);
}

/**
 * `normalizeOutCapture` for a WRITER's selected report: the capture drops everything before the first
 * markdown heading, so the appended `## Later replies` heading would swallow a heading-less report.
 * Normalize the report part alone, then keep the later replies verbatim after it.
 */
function normalizeReportCapture(text: string): string {
  const sep = `\n\n${LATER_REPLIES_HEADING}\n\n`;
  const at = text.lastIndexOf(sep);
  if (at === -1) return normalizeOutCapture(text).text;
  return `${normalizeOutCapture(text.slice(0, at)).text.trimEnd()}${sep}${text.slice(at + sep.length).trim()}\n`;
}

/** The write-failure `errors` line: the artifact, the path and the error code (or message). An
 *  unwritten VERDICT says so plainly — it must never be mistaken for a pass that can be audited. */
export function writeFailureNote(roleKind: RoleKind, artifact: string, file: string, e: unknown): string {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  const why = typeof code === "string" ? code : e instanceof Error ? e.message : String(e);
  const lead = artifact === "verdict"
    ? `verdict NOT written to ${file} (${why}) — the returned verdict is not auditable on disk`
    : `${artifact} NOT written to ${file} (${why})`;
  return `role-run-${roleKind}: ${lead}; the outcome is returned in this envelope only.`;
}

/** True when `text` carries a parseable EVALUATOR verdict — a JSON block with a `scores` OBJECT and a
 *  `verdict`/`weightedTotal` field, the SAME `isVerdict` shape `parseVerdict` (below) and the
 *  autonomous `evaluate.ts` re-ask use. Used to decide whether a cap-killed evaluator forfeited its
 *  verdict: empty text, prose with no JSON, and incidental/wrong-shape JSON (e.g. `{"cmd":...}`) all
 *  return false (→ recover via a verdict re-ask), while a properly-shaped verdict returns true (→
 *  nothing to recover). Pins the re-ask predicate to VERDICT shape, not "any JSON exists". */
function hasVerdictShape(text: string): boolean {
  const isVerdict = (v: any) =>
    v && typeof v === "object" && v.scores && typeof v.scores === "object" && ("verdict" in v || "weightedTotal" in v);
  return !!extractJsonWhere(text, isVerdict);
}

/**
 * The launch-time ENOENT shape: the backend died at spawn/launch because the workspace/cwd did not
 * exist, producing NO model output. Detected NARROWLY so an infra failure isn't confused with a
 * genuine model-output failure: the run must have FAILED (`!ok`), carry NO provider `limitHit`,
 * have produced NO result text (the session never got far enough to answer), and name an
 * ENOENT / os-error-2 / "No such file or directory" cause in its errors. When true, the runner
 * surfaces an infra-shaped result (errors, NO verdict) so the conductor re-runs the environment
 * instead of treating a synthetic weightedTotal-0 verdict as "the artifact failed". A session that
 * RAN (any output) — garbage/no-JSON text, or an empty completion from a non-ENOENT cause — is NOT
 * matched, keeping today's forced-fail verdict.
 */
function isLaunchEnoent(res: Pick<RunResult, "ok" | "resultText" | "limitHit" | "errors">): boolean {
  if (res.ok || res.limitHit || res.resultText.trim()) return false;
  return res.errors.some((e) => /ENOENT|os error 2|No such file or directory/i.test(e));
}

/** Recompute the weighted rubric total ourselves (don't trust model arithmetic). */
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

/** `evaluator.maxUnrunFraction` (the default when a hand-built test config omits it). */
function maxUnrunFractionOf(ctx: Ctx): number {
  return ctx.config.evaluator?.maxUnrunFraction ?? DEFAULT_MAX_UNRUN_FRACTION;
}

function unrunIdsFrom(v: unknown, resolve?: (raw: unknown) => AssertionId): AssertionId[] {
  const raw = v as { unrunAssertionIds?: unknown; unRunAssertionIds?: unknown; unrunAssertions?: unknown };
  const arr = raw?.unrunAssertionIds ?? raw?.unRunAssertionIds ?? raw?.unrunAssertions;
  return normalizeUnrunIds(arr, resolve);
}

/** Parse the raw `holdoutContradictions` off a model verdict into typed entries (defensive: ignores
 *  non-array / non-object junk). Kept here so `parseVerdict` preserves the field instead of dropping
 *  it when it rebuilds the schema. */
function holdoutContradictionsFrom(v: unknown): HoldoutContradiction[] {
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

function runnableAssertions(assertions: Verdict["assertions"], unrunIds: AssertionId[]): Verdict["assertions"] {
  const unrun = assertionKeySet(unrunIds);
  return assertions.filter((a) => !unrun.has(assertionKey(a.id)));
}

/** Fill the union of placeholders the standard role prompts use. Unknown placeholders are
 *  left visible (a misconfigured custom prompt should be obvious, not silently blanked).
 *  `onWorktreeBoundary` is the runner's `onLinkedWorktree` signal — passed here so the
 *  SELF_VERIFY guidance uses the same enabling condition as the guard and the warning predicate
 *  (U-2 Assertion 2 / 3rd call site). */
async function roleSystemPrompt(
  ctx: Ctx,
  kind: RoleKind,
  exerciseGuidance: string,
  allowVerify = false,
  inProcessMcp = true,
  onWorktreeBoundary = false,
  holdoutText?: string,
  evaluatorMode: EffectiveEvaluatorMode = "exercise",
  existingTestCommand?: string
): Promise<string> {
  // Every forbid role's template passes the system-prompt wall; only the evaluator may see holdout.
  const template =
    kind === "evaluator" ? await loadPrompt(ctx.paths, SPECS[kind].promptName) : await loadForbidRolePrompt(ctx, SPECS[kind].promptName, holdoutText);
  return fill(template, {
    MODE: ctx.store.data.mode,
    DEVIATION: ctx.config.deviation.strictness,
    DEVIATION_POLICY: deviationPolicy(ctx),
    EXERCISE_GUIDANCE: exerciseGuidance,
    // Backend-aware PROCESS-step run-instruction (evaluator template only): threaded per attempt so a
    // Codex evaluator's STATIC prompt carries no phantom `mcp__exercise__` mandate. Default true keeps
    // the base (non-attempt) assembly and every non-evaluator role byte-identical.
    EXERCISE_RUN_INSTRUCTION: exerciseRunInstruction(inProcessMcp),
    // Evaluator template only: the per-attempt mode clause ("" for `exercise`, so unchanged there).
    EVALUATOR_MODE: evaluatorModeClause(evaluatorMode),
    // An evaluator's per-run `existingTestCommand` replaces the config's suite here too (same as the bundle).
    EXISTING_TESTS: existingTestsText(ctx, existingTestCommand),
    RUBRIC: rubricText(ctx),
    CALIBRATION: calibrationText(ctx),
    ASSERTION_MIN: String(CONTRACT_ASSERTION_MIN),
    ASSERTION_MAX: String(CONTRACT_ASSERTION_MAX),
    MODE_CLAUSES: contractModeClauses(ctx),
    // U-2: pass the same worktree-boundary signal so the prompt's SELF-VERIFY guidance is
    // enabled deterministically on a linked worktree — consistent with the guard and warning.
    SELF_VERIFY: selfVerifyGuidance(ctx, allowVerify, onWorktreeBoundary),
  });
}

/** Conventions block (CODEBASE_MAP + Apple house style) the build/contract/review roles inject. */
async function conventionsBlock(ctx: Ctx, workspace: string): Promise<string> {
  const map = await readText(ctx.paths.frozenMap);
  return (
    (map ? `CONVENTIONS (CODEBASE_MAP — conform; don't regress existing behavior):\n---\n${map.slice(0, 5000)}\n---\n` : "") +
    (isApplePlatform(ctx) ? `\n${appleConventions(ctx.config.exercise.ios.platform, detectAppleProject(workspace))}\n` : "")
  );
}

/** The two negotiation roles that accept `priorCritiquePaths` (re-critique / revision rounds): the
 *  contract-EVALUATOR (verify the delta is resolved) and the contract-GENERATOR (revise the draft to
 *  address the delta). Both are forbid roles, so an inlined critique is still holdout-wall-checked. */
function acceptsPriorCritique(kind: RoleKind): boolean {
  return kind === "contract-evaluator" || kind === "contract-generator";
}

/**
 * Compose the re-critique / revision block a `contract-evaluator` OR `contract-generator` run inlines
 * AHEAD of the contract text — the interactive analogue of the autonomous loop's re-critique seam
 * (`negotiateContract`). The RUNNER (trusted) reads each prior-round critique itself, so a
 * `.sparra/`-resident path works even though the role's own readscope excludes it; the shared
 * `RE_CRITIQUE_INSTRUCTION` (imported from `contract.ts`, never duplicated) prefixes the critiques,
 * each labeled `--- Round N critique ---` in the GIVEN order (Round 1 = the first path). "" when no
 * paths were supplied (today's behavior). The contract-generator uses the SAME block so a revision
 * round REVISES the standing draft against every critique instead of re-drafting from the brief.
 *
 * Fail-closed: a missing/unreadable path throws (naming it) rather than silently dropping a round,
 * and the option is meaningful ONLY for the two negotiation roles — supplying it to any other role
 * kind is a hard error (bad conductor input). The composed text is later covered by
 * `assertNoHoldoutLeak` (both are forbid roles), so an inlined critique carrying a holdout line
 * still throws.
 */
async function resolvePriorCritiqueBlock(req: RoleRunRequest): Promise<string> {
  const paths = req.priorCritiquePaths;
  if (!paths || paths.length === 0) return "";
  if (!acceptsPriorCritique(req.roleKind)) {
    throw new Error(
      `priorCritiquePaths is only meaningful for a contract-evaluator (re-critique) or contract-generator (revision) run; rejected for "${req.roleKind}". Drop it.`
    );
  }
  const labeled: string[] = [];
  for (let i = 0; i < paths.length; i++) {
    const p = paths[i]!;
    const text = await readText(p);
    if (text == null) {
      throw new Error(`prior-critique path not found or unreadable: ${p} (refusing to re-critique without the round it names).`);
    }
    labeled.push(`--- Round ${i + 1} critique ---\n${text}`);
  }
  return `${RE_CRITIQUE_INSTRUCTION}\n\nPRIOR CRITIQUES (verify each is resolved):\n${labeled.join("\n\n")}\n\n`;
}

/**
 * Compose the prior-accepted-blocking block an `evaluator` re-grade run inlines AHEAD of the
 * contract text — the interactive analogue of conductor-accepted blocking persistence. The RUNNER
 * (trusted) reads each prior-round blocking file itself, so a `.sparra/verdicts/`-resident path
 * works even though the role's own readscope excludes it; the `ACCEPTED_BLOCKING_INSTRUCTION`
 * (imported from `contract.ts`, never duplicated) prefixes the blockings, each labeled
 * `--- Accepted blocking N ---` in the GIVEN order. "" when no paths were supplied (today's
 * behavior, byte-for-byte).
 *
 * Fail-closed: a missing/unreadable path throws (naming it) rather than silently dropping an entry,
 * and the option is meaningful ONLY for `evaluator` — supplying it to any other role kind is a hard
 * error (bad conductor input). Holdout wall: prior-blocking text is fed from `verdict.blocking`,
 * which is already holdout-REDACTED at verdict-write time (`redactVerdict`), so re-feeding it is
 * holdout-safe; no new code here reads `HOLDOUT.md`.
 */
async function resolvePriorBlockingBlock(req: RoleRunRequest): Promise<string> {
  const paths = req.priorBlockingPaths;
  if (!paths || paths.length === 0) return "";
  if (req.roleKind !== "evaluator") {
    throw new Error(
      `priorBlockingPaths is only meaningful for an evaluator run (re-grade rounds); rejected for "${req.roleKind}". Drop it.`
    );
  }
  const labeled: string[] = [];
  let hasRetirement = false;
  for (let i = 0; i < paths.length; i++) {
    const p = paths[i]!;
    const text = await readText(p);
    if (text == null) {
      throw new Error(`prior-blocking path not found or unreadable: ${p} (refusing to re-grade without the accepted blockings it names).`);
    }
    if (text.includes(RETIRED_HOLDOUT_MARKER)) hasRetirement = true;
    labeled.push(`--- Accepted blocking ${i + 1} ---\n${text}`);
  }
  // U3: a prior verdict carrying a RETIRED-HOLDOUT record threads the same no-whipsaw instruction as
  // the build loop — mirroring the ACCEPTED-BLOCKING channel — so the interactive re-grade does not
  // re-raise a settled retirement. A prior verdict WITHOUT one injects no marker (anti-no-op).
  const retiredLead = hasRetirement ? `${RETIRED_HOLDOUT_INSTRUCTION}\n\n` : "";
  return `${retiredLead}${ACCEPTED_BLOCKING_INSTRUCTION}\n\nPRIOR ACCEPTED BLOCKINGS (verify each remains resolved):\n${labeled.join("\n\n")}\n\n`;
}

/** Instruction + label for the generator report inlined into an EVALUATOR task via `reportPath`.
 *  Mirrors the build loop's report-threading and the priorCritique/priorBlocking labeling
 *  convention: the report is a CLAIM to verify against the artifact, not ground truth. */
const GENERATOR_REPORT_INSTRUCTION =
  `GENERATOR REPORT: the artifact's author supplied the self-report below (what was implemented, how it was exercised, and any deviations). Treat it as a CLAIM to VERIFY against the artifact, never as ground truth — a contract clause satisfiable by "X ran, or a deviation note explains why" is satisfied through THIS channel.`;

/**
 * Compose the generator-report block an `evaluator` run inlines AHEAD of the contract text — the
 * durable channel the interactive evaluator receives the generator's report through (it otherwise
 * never sees the report JSON: F2). The RUNNER (trusted) reads the file itself, so a `.sparra/`-
 * resident report works even though the evaluator's own readscope excludes it, and applies the SAME
 * holdout scrub used for verdict persistence (`redactHoldout`) before inlining — so a report quoting
 * holdout can't smuggle it back out. "" when no path was supplied (today's behavior, byte-for-byte).
 *
 * Fail-closed: a missing/unreadable path throws (naming it) BEFORE any backend call, and the option
 * is meaningful ONLY for `evaluator` — supplying it to any other role kind is a hard error (already
 * rejected at the `runRole` choke point; re-checked here as defense-in-depth).
 */
async function resolveReportBlock(req: RoleRunRequest, holdoutText: string): Promise<string> {
  const p = req.reportPath;
  if (!p) return "";
  if (req.roleKind !== "evaluator") {
    throw new Error(
      `reportPath is the generator-report channel for an evaluator run only; rejected for "${req.roleKind}". Drop it, or run an evaluator role.`
    );
  }
  const text = await readText(p);
  if (text == null) {
    throw new Error(`generator-report path not found or unreadable: ${p} (refusing to grade without the report it names).`);
  }
  const scrubbed = holdoutLines(holdoutText).length ? redactHoldout(text, holdoutText) : text;
  return `${GENERATOR_REPORT_INSTRUCTION}\n\n--- Generator report ---\n${scrubbed}\n\n`;
}

/** Resolve holdout text. Explicit path FAILS CLOSED if missing; else the project holdout (may be ""). */
async function resolveHoldout(req: RoleRunRequest): Promise<string> {
  if (req.holdoutPath) {
    if (!exists(req.holdoutPath)) {
      throw new Error(`holdout path not found: ${req.holdoutPath} (refusing to run without the holdout it names).`);
    }
    return (await readText(req.holdoutPath)) ?? "";
  }
  return readHoldout(req.ctx);
}

/** Strip holdout quotes from a verdict's conductor-facing strings (the evaluator may
 *  quote holdout; that must not reach the conductor via `--out` or the MCP payload). */
function redactVerdict(v: Verdict, holdoutText: string): Verdict {
  if (!holdoutLines(holdoutText).length) return v;
  return {
    ...v,
    blocking: v.blocking.map((b) => redactHoldout(b, holdoutText)),
    notes: redactHoldout(v.notes, holdoutText),
    // Rebuild each assertion to the exact schema (no spread) so no stray field survives; evidence
    // AND every structured field (expected/actual/repro/files) are redacted.
    assertions: v.assertions.map((a) => redactAssertion(a, holdoutText)),
    // The un-run list references assertion ids — redact it identically so the keys still match.
    ...(v.unrunAssertionIds ? { unrunAssertionIds: v.unrunAssertionIds.map((id) => redactAssertionId(id, holdoutText)) } : {}),
    ...(v.conductorEvidenceAssertionIds
      ? { conductorEvidenceAssertionIds: v.conductorEvidenceAssertionIds.map((id) => redactAssertionId(id, holdoutText)) }
      : {}),
    // U3: the CONTRACT-CONTRADICTED entries' `holdout` field IS holdout text; redact every field
    // (contractClause/reason too, defensively) so nothing reaches the conductor unredacted.
    ...(v.holdoutContradictions
      ? {
          holdoutContradictions: v.holdoutContradictions.map((c) => ({
            holdout: redactHoldout(c.holdout, holdoutText),
            contractClause: redactHoldout(c.contractClause, holdoutText),
            reason: redactHoldout(c.reason, holdoutText),
          })),
        }
      : {}),
  };
}

/** The verdict-file line for conductor evidence: the lifted ids (or `_none_`), the files, and — when
 *  the harness saw a gate fail or flake — those gates, so the lift is never read without them. */
function conductorEvidenceLine(ids: readonly AssertionId[], ev: { files: string[]; failedGates: string[] }): string {
  const lifted = ids.length ? ids.map((id) => `#${id}`).join(", ") : "_none_";
  const gates = ev.failedGates.length ? ` — harness gate(s) failed or flaky: ${ev.failedGates.join(", ")}` : "";
  return `- conductor evidence: ${lifted} (files: ${ev.files.join(", ")})${gates}\n`;
}

/** The bundle gates the harness OBSERVED fail or flake (ran to a real exit code — not timed out, not
 *  127 — and exited non-zero or was flaky), commands holdout-redacted. Timed-out, refused, skipped and
 *  never-ran entries are not named here. */
function failedOrFlakyGates(bundle: EvidenceBundle | undefined, holdoutText: string): string[] {
  const scrub = (c: string) => (holdoutLines(holdoutText).length ? redactHoldout(c, holdoutText) : c);
  return (bundle?.commands ?? [])
    .filter((c) => c.ran && !c.timedOut && c.exitCode !== null && c.exitCode !== 127 && (c.exitCode !== 0 || c.flaky === true))
    .map((c) => `\`${scrub(c.command)}\``);
}

/** Render the interactive verdict markdown — the EXACT bytes written to `--out` today (extracted so
 *  the auto-persisted file reuses the identical header, keeping `--out` byte-unchanged).
 *  `actualRole` is the role that ACTUALLY ran (post-fallback); `fallbackFrom` is populated only when
 *  a fallback occurred so the header can distinguish a genuine cross-model grade from a collapsed one. */
function renderInteractiveVerdict(
  roleKind: RoleKind,
  actualRole: RoleConfig,
  verdict: Verdict,
  threshold: number,
  fallbackFrom?: { backend: string; model?: string },
  retired: RetiredHoldout[] = [],
  evidencePath?: string,
  evaluatorMode?: EvaluatorModeResolution,
  sandboxWarning?: string,
  /** The bundle's warnings (timeouts naming build.verifyTimeoutSeconds, gate-dirtied files). */
  evidenceLines: readonly string[] = [],
  /** fk-contract: the grade-time {@link ContractDrift}, rendered as ONE warning line (hashes only). */
  contractDrift?: ContractDrift,
  /** fk-unrun: the conductor-evidence file labels and the harness gates that failed or were flaky
   *  (commands holdout-redacted) — set only when evidence was supplied. */
  conductorEvidence?: { files: string[]; failedGates: string[] }
): string {
  const unrun = assertionKeySet(verdict.unrunAssertionIds);
  const conductorLine = conductorEvidence ? conductorEvidenceLine(verdict.conductorEvidenceAssertionIds ?? [], conductorEvidence) : "";
  const inspectLine = inspectReadingLine(evaluatorMode?.effective, verdict.unrunAssertionIds?.length ?? 0, verdict.assertions.length);
  const evidenceWarn = evidenceLines.map((w) => `- warning: ${w}\n`).join("");
  const driftWarn = contractDrift ? `- warning: ${contractDriftLine(contractDrift)}\n` : "";
  const failed = verdict.assertions.filter((a) => !a.pass && !unrun.has(assertionKey(a.id)));
  const fallbackNote = fallbackFrom ? ` — fell back from ${fallbackFrom.backend}/${fallbackFrom.model ?? "?"}` : "";
  // U3: surface the durable, holdout-SAFE retirement section (keyed by holdoutId) — "" when nothing
  // was retired, keeping the `--out` file byte-identical to today's for the no-retirement case.
  const retirementSection = retired.length ? `\n${renderRetiredHoldouts(retired)}` : "";
  return `# Verdict — ${roleKind} (${actualRole.backend ?? "claude"}/${actualRole.model}${fallbackNote})\n\n- verdict: **${verdict.verdict}**\n${failReasonLine(verdict.failReason)}- weighted total: **${verdict.weightedTotal}** (threshold ${threshold})\n- scores: design ${verdict.scores.design}, originality ${verdict.scores.originality}, craft ${verdict.scores.craft}, functionality ${verdict.scores.functionality}\n- exercise status: **${verdict.exerciseStatus ?? "ran"}**\n- un-run assertions: ${verdict.unrunAssertionIds?.length ? verdict.unrunAssertionIds.map((id) => `#${id}`).join(", ") : "_none_"}\n${conductorLine}${evaluatorMode ? evaluatorModeLine(evaluatorMode) : ""}${inspectLine}${sandboxWarning ? `- warning: ${sandboxWarning}\n` : ""}${evidenceWarn}${driftWarn}${evidencePath ? `- evidence: ${evidencePath}\n` : ""}\n## Failed assertions (${failed.length}/${verdict.assertions.length - (verdict.unrunAssertionIds?.length ?? 0)} runnable)\n${failed.map(assertionBullet).join("\n") || "_none_"}\n\n## Un-run assertions (no signal)\n${verdict.assertions.filter((a) => unrun.has(assertionKey(a.id))).map(assertionBullet).join("\n") || "_none_"}\n\n## Blocking\n${verdict.blocking.map((b) => `- ${b}`).join("\n") || "_none_"}${retirementSection}\n\n## Notes\n${verdict.notes}\n`;
}

/** Parse + normalize an evaluator verdict the same way the build loop does.
 *  `harnessStatus` is the exerciser's deterministic verdict on whether the exercise actually ran
 *  (from real `run_command`/`http_request` exit codes); when it's not "none" it OVERRIDES the
 *  model's self-reported `exerciseStatus`, so a model can't launder a harness-observed block into a
 *  pass — and so a blocked-but-unparseable verdict carries "blocked", not the hardcoded "ran". */
export function parseVerdict(ctx: Ctx, resultText: string, harnessStatus: ExerciseStatus | "none" = "none"): Verdict {
  return parseVerdictDecision(ctx, resultText, harnessStatus).verdict;
}

/** `parseVerdict` plus the model's OWN pass/fail (undefined = no parseable verdict) — the input the
 *  harness-computed fail reason needs to say a pass was overridden. */
function parseVerdictDecision(
  ctx: Ctx,
  resultText: string,
  harnessStatus: ExerciseStatus | "none" = "none",
  /** The final attempt's EFFECTIVE mode — `inspect` is exempt from the mostly-un-run rule. */
  mode?: EffectiveEvaluatorMode,
  /** The conductor supplied evidence logs: the judge's `conductorEvidenceAssertionIds` are read (else
   *  ignored, and the verdict is exactly as without this). */
  conductorEvidence = false
): { verdict: Verdict; modelVerdict?: "pass" | "fail" } {
  const decide = (modelStatus: ExerciseStatus): ExerciseStatus => (harnessStatus !== "none" ? harnessStatus : modelStatus);
  const parsed = extractJsonWhere<Verdict>(
    resultText,
    (v) => v && typeof v === "object" && v.scores && typeof v.scores === "object" && ("verdict" in v || "weightedTotal" in v)
  );
  if (!parsed || !parsed.scores) {
    return {
      verdict: {
        assertions: [],
        scores: { design: 0, originality: 0, craft: 0, functionality: 0 },
        weightedTotal: 0,
        verdict: "fail",
        // A missing verdict is a real failure, not a block — UNLESS the harness observed a blocked
        // exercise (then it's inconclusive, not a behavioral fail to feed back).
        exerciseStatus: decide("ran"),
        unrunAssertionIds: [],
        ...(conductorEvidence ? { conductorEvidenceAssertionIds: [] } : {}),
        blocking: ["Evaluator did not produce a parseable JSON verdict; re-run."],
        notes: "no verdict parsed",
      },
    };
  }
  for (const c of RUBRIC_CRITERIA) {
    const v = Number(parsed.scores[c] ?? 0);
    parsed.scores[c] = Math.max(0, Math.min(100, isFinite(v) ? v : 0));
  }
  // Anchor functionality to the assertion outcomes (always on) — the SAME cap
  // the autonomous evaluator applies (evaluate.ts), so an interactive eval scores an artifact
  // identically: with any FAILED assertion, functionality is CEILINGED at
  // round(100 × passed/total) — a cap only lowers, never raises, so an already-low score
  // stands. Zero assertions → no cap (nothing to anchor to; also guards the division). Applied
  // BEFORE computeWeighted so the weighted total reflects it; the interactive Verdict has no
  // capNote channel, so the note is appended to `notes` below.
  let capNote = "";
  // Ids are bounded to a short safe label, an unsafe one replaced by a collision-free positional id (holdout wall).
  const idsOf = verdictAssertionIds(Array.isArray(parsed.assertions) ? parsed.assertions.map((a) => (a as { id?: unknown })?.id) : []);
  const assertions = Array.isArray(parsed.assertions)
    ? parsed.assertions.map((a, i) => ({
        id: idsOf.ids[i]!,
        pass: Boolean((a as { pass?: unknown })?.pass),
        evidence: String((a as { evidence?: unknown })?.evidence ?? ""),
        ...structuredEvidenceFrom(a),
      }))
    : [];
  const inVerdict = (id: AssertionId) => assertions.some((a) => assertionKey(a.id) === assertionKey(id));
  // fk-unrun: with conductor evidence, the ids the judge graded from it (in this verdict only) are run,
  // not un-run — for the functionality cap below and the un-run share.
  const conductorIds = conductorEvidence
    ? normalizeUnrunIds((parsed as { conductorEvidenceAssertionIds?: unknown }).conductorEvidenceAssertionIds, idsOf.resolve).filter(inVerdict)
    : undefined;
  const lifted = assertionKeySet(conductorIds);
  const unrunAssertionIds = unrunIdsFrom(parsed, idsOf.resolve).filter((id) => inVerdict(id) && !lifted.has(assertionKey(id)));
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
  const finalStatus = decide(parseExerciseStatus(parsed.exerciseStatus));
  // A BLOCKED exercise is inconclusive — it can NEVER be a pass (we couldn't verify), regardless of
  // what the model claimed or the score, so an unverified item is never silently accepted. The
  // harness-overridden status (not the raw self-report) gates the pass.
  // Every assertion un-run, or MORE than `evaluator.maxUnrunFraction` of them: ungraded for
  // environment reasons — the SAME rule (`unrunShare`) the autonomous evaluator applies, with the
  // same `inspect` exemption from the mostly-un-run part.
  const ungraded = unrunShare(assertions, unrunAssertionIds, maxUnrunFractionOf(ctx), mode).ungraded;
  // At least one assertion resting on conductor evidence and every other one un-run: nothing the
  // harness or the judge ran or read backs any of them (the same rule `failReason` names).
  const unrunKeys = assertionKeySet(unrunAssertionIds);
  const conductorOnly = conductorEvidenceOnly(
    assertions.filter((a) => lifted.has(assertionKey(a.id))).length,
    assertions.filter((a) => unrunKeys.has(assertionKey(a.id))).length,
    assertions.length
  );
  const meets =
    weighted >= ctx.config.rubric.passThreshold && parsed.verdict === "pass" && finalStatus !== "blocked" && !ungraded && !conductorOnly;
  // Normalize to the EXACT schema — the evaluator's JSON is untrusted model output, so
  // drop any extra properties (e.g. a smuggled `holdoutQuote`) that would otherwise ride
  // through to conductor-facing artifacts.
  // Preserve the evaluator's CONTRACT-CONTRADICTED flags through the schema rebuild (U3) — the
  // interactive path surfaces + persists them (redacted) so a re-grade can thread the retirement.
  const holdoutContradictions = holdoutContradictionsFrom(parsed);
  return {
    verdict: {
      assertions,
      unrunAssertionIds,
      ...(conductorIds ? { conductorEvidenceAssertionIds: conductorIds } : {}),
      scores: parsed.scores,
      weightedTotal: weighted,
      verdict: meets ? "pass" : "fail",
      exerciseStatus: finalStatus,
      blocking: (Array.isArray(parsed.blocking) ? parsed.blocking : []).map((b) => String(b)),
      notes: [String(parsed.notes ?? ""), capNote].filter(Boolean).join(" | "),
      ...(holdoutContradictions.length ? { holdoutContradictions } : {}),
    },
    modelVerdict: parsed.verdict === "pass" ? "pass" : "fail",
  };
}

/**
 * VALIDATE the eval-provenance params (`expectedHead` / `evalBaseRef`) for their THROW side-effect
 * ONLY — no session, no tokens. The interactive surfaces (`cmdRoleRun`, MCP `run_role`) call this
 * BEFORE the deferred auto-permission probe (a live SDK `query`), so a rejected request — a HEAD
 * mismatch, an unresolvable ref, or either param on a non-judge role — aborts with ZERO model
 * tokens. The source dir + `onWorktree` are resolved exactly as the dispatch below does, so the
 * check matches what the real run would enforce. A no-op when neither param is set.
 */
export function validateEvalProvenance(req: RoleRunRequest): void {
  resolveEvalProvenance(req, req.workspace ?? req.ctx.root, { onWorktree: !!req.useWorktree }, req.provenanceDeps);
}

/** VALIDATE `baselineFailingGates` (pre-launch THROW only, like {@link validateBaselineCommand}):
 *  evaluator-only, and requires `evalBaseRef`. A no-op when the flag is unset. Called by the
 *  `runRole` choke point, `validateRoleRunFlags` (CLI) and MCP `handleRunRole`. */
export function validateBaselineFailingGates(req: RoleRunRequest): void {
  if (!req.baselineFailingGates) return;
  if (req.roleKind !== "evaluator") {
    throw new Error(`baselineFailingGates is evaluator-only; rejected for "${req.roleKind}". Drop baselineFailingGates, or use an evaluator role.`);
  }
  if (!req.evalBaseRef) {
    throw new Error(`baselineFailingGates requires evalBaseRef (the base ref to rerun failing gates at). Add --eval-base <ref>.`);
  }
}

/** How many failing evidence gates {@link failingGateBaselineBlock} reruns at the base ref. */
export const MAX_FAILING_GATE_BASELINES = 3;

/**
 * Run `req.baselineCommand` at `req.evalBaseRef`. It runs before the session scratch exists, so under
 * `scratchHome` it gets a scratch home of its own, released right after: every command the runner
 * spawns for the run is isolated, which is what the envelope's `gates: "isolated"` claims.
 */
async function runBaselineCommand(req: RoleRunRequest, sourceDir: string): Promise<string> {
  const { config } = req.ctx;
  const compute = (env?: Record<string, string>) =>
    computeVerifiedBaseline(req.ctx, sourceDir, req.baselineCommand!, req.evalBaseRef!, req.baselineCommandDeps ?? defaultVerifiedBaselineDeps, env);
  // A reserved simulator's hand-over rides `build.env`, which this runner does not read on its own.
  if (!resolveScratchHome(config, req.scratchHome)) return compute(req.simulator ? mergedBuildEnv(config) : undefined);
  const scratch = createScratch(os.tmpdir(), { keep: !!config.scratch?.keep, extraSubdirs: SCRATCH_HOME_SUBDIRS });
  try {
    return await compute(scratchHomeGateEnv(config, scratch, { platform: req.scratchHomePlatform }));
  } finally {
    releaseScratch(scratch);
  }
}

/**
 * `baselineFailingGates`: rerun the first {@link MAX_FAILING_GATE_BASELINES} harness-evidence gates
 * that RAN and exited nonzero, once each at `evalBaseRef`'s SHA via {@link computeVerifiedBaseline}
 * (throwaway detached worktree off `sourceDir`, same allowlist, runner-side — the evaluator's own
 * sandbox is never extended), and render each as a `[VERIFIED BASELINE @ <sha>]` block. Unspawned
 * entries (`ran: false`) and passing gates are never rerun; "" when none failed.
 */
export async function failingGateBaselineBlock(
  ctx: Ctx,
  bundle: Pick<EvidenceBundle, "commands">,
  sourceDir: string,
  evalBaseRef: string,
  deps: VerifiedBaselineDeps = defaultVerifiedBaselineDeps,
  /** The env the gates ran with (`scratchHome`), so a rerun at base sees the same home. */
  env?: Record<string, string>
): Promise<string> {
  const failing = bundle.commands.filter((c) => c.ran && c.exitCode !== 0).slice(0, MAX_FAILING_GATE_BASELINES);
  let out = "";
  for (const c of failing) {
    const sha = deps.resolveRefFn(sourceDir, evalBaseRef) ?? "unknown";
    let manifest: string;
    try {
      manifest = await computeVerifiedBaseline(ctx, sourceDir, c.command, evalBaseRef, deps, env);
    } catch (e) {
      manifest = `UNAVAILABLE: ${(e as Error).message}`;
    }
    out += manifest.startsWith("UNAVAILABLE:")
      ? `\n[VERIFIED BASELINE: UNAVAILABLE — failing gate \`${c.command}\`: ${manifest.slice("UNAVAILABLE:".length).trim()}]\n`
      : `\n[VERIFIED BASELINE @ ${sha}]\n` +
        `The RUNNER reran this FAILING harness-evidence gate once at the base commit (trusted, not the generator). ` +
        `A gate that fails here too is a pre-existing failure; one that passes here is a NEW regression that BLOCKS.\n\n` +
        `${manifest}\n`;
  }
  return out;
}

/**
 * VALIDATE `baselineCommand` for its pre-launch THROW side-effect ONLY — no session, no tokens,
 * no worktree, no spawn. Called by the interactive surfaces (`cmdRoleRun`, MCP `run_role`) BEFORE
 * the deferred auto-permission probe (alongside `validateEvalProvenance`). A no-op when
 * `baselineCommand` is absent. Enforces:
 *   - evaluator-only: any other role is rejected (clear error);
 *   - requires `evalBaseRef`: missing → clear error;
 *   - safety (chained/piped/subshell form): `unsafeVerifyCommandReason` fires → clear error, NO spawn;
 *   - allowlist: must prefix-match a `build.verifyCommands` entry → clear error, NO spawn.
 * A bad `evalBaseRef` (unresolvable) is caught by `validateEvalProvenance` separately.
 */
export function validateBaselineCommand(req: RoleRunRequest): void {
  if (!req.baselineCommand) return;
  const { roleKind, evalBaseRef, ctx } = req;
  if (roleKind !== "evaluator") {
    throw new Error(
      `baselineCommand is evaluator-only; rejected for "${roleKind}". Drop baselineCommand, or use an evaluator role.`
    );
  }
  if (!evalBaseRef) {
    throw new Error(
      `baselineCommand requires evalBaseRef (the base ref to run the command against). Add --eval-base <ref>.`
    );
  }
  const cmd = req.baselineCommand.trim();
  const unsafe = unsafeVerifyCommandReason(cmd);
  if (unsafe) {
    throw new Error(
      `baselineCommand "${cmd.slice(0, 80)}" is not a safe single command: ${unsafe}. ` +
      `Use a single, non-chained command that matches a build.verifyCommands entry.`
    );
  }
  const verifyCommands = ctx.config.build.verifyCommands;
  const isAllowed = verifyCommands.some((p) => p && (cmd === p || cmd.startsWith(`${p} `)));
  if (!isAllowed) {
    throw new Error(
      `baselineCommand "${cmd.slice(0, 80)}" does not match any build.verifyCommands entry ` +
      `(${verifyCommands.length > 0 ? verifyCommands.map((c) => `"${c}"`).join(", ") : "(none configured)"}) — ` +
      `add the command to build.verifyCommands to allow it.`
    );
  }
}

/**
 * VALIDATE `reportPath` for its pre-launch THROW side-effect ONLY — no session, no tokens, no file
 * read. Called by the SHARED `runRole` choke point (so EVERY entry point / wrapper is covered) AND by
 * the interactive surfaces (`cmdRoleRun`/`validateRoleRunFlags`, MCP `run_role`) so a non-evaluator
 * `--report`/`reportPath` aborts with ZERO model tokens. Enforces evaluator-only. Does NOT check file
 * existence here — that is a fail-closed read at task-assembly time (before any backend call),
 * consistent with `priorBlockingPaths`. A no-op when `reportPath` is absent.
 */
export function validateReportPath(req: RoleRunRequest): void {
  if (!req.reportPath) return;
  if (req.roleKind !== "evaluator") {
    throw new Error(
      `reportPath is the generator-report channel for an evaluator run only; rejected for "${req.roleKind}". Drop --report, or run an evaluator role.`
    );
  }
}

/** The cap on a conductor `addendum`, in UTF-8 bytes: room for a few one-off notes, not a second brief. */
export const ADDENDUM_MAX_BYTES = 4096;
export const ADDENDUM_HEADING = "CONDUCTOR ADDENDUM (this run only):";

/** VALIDATE `addendum` pre-launch: a string of at most {@link ADDENDUM_MAX_BYTES} UTF-8 bytes. Called by
 *  the `runRole` choke point AND early by the MCP/CLI adapters (before the auto-probe). No-op when absent. */
export function validateAddendum(req: Pick<RoleRunRequest, "addendum">): void {
  if (req.addendum === undefined) return;
  if (typeof req.addendum !== "string") throw new Error("addendum: expected a string");
  const bytes = Buffer.byteLength(req.addendum, "utf8");
  if (bytes > ADDENDUM_MAX_BYTES) {
    throw new Error(
      `addendum is ${bytes} bytes — over the ${ADDENDUM_MAX_BYTES}-byte cap (UTF-8). Keep it to one-off run notes; put longer guidance in the brief.`
    );
  }
}

/** The brief with the conductor addendum appended under its heading; the brief unchanged when the
 *  addendum is absent or blank. */
export function appendAddendum(brief: string, addendum: string | undefined): string {
  const note = addendum?.trim();
  return note ? `${brief.trim()}\n\n${ADDENDUM_HEADING}\n${note}` : brief;
}

/**
 * Default an in-loop EVALUATOR's `reportPath` to the newest `generatorReportPath` the loop ledger
 * recorded for its unit, so the generator's report reaches the judge without the conductor saving and
 * passing it. An explicit `reportPath` always wins (and the ledger is not read). The newest record's
 * file must still exist; if it was deleted there is NO default (older reports describe older work).
 * Returns the request to run (unchanged when nothing applies) and the report's source.
 */
async function defaultReportPathFromLoop(
  req: RoleRunRequest,
  loop: { id: string; unit: string } | undefined
): Promise<{ req: RoleRunRequest; source?: "explicit" | "loop-ledger" }> {
  if (req.roleKind !== "evaluator") return { req };
  if (req.reportPath) return { req, source: "explicit" };
  if (!loop) return { req };
  const records = parseLoopLedger(await readText(loopLedgerPath(req.ctx.root, loop.id)));
  const newest = records ? newestGeneratorReportPath(records, loop.unit) : null;
  if (!newest) return { req };
  if (!exists(newest)) {
    warn(`role-run-evaluator: the loop ledger's newest generator report for ${loop.unit}@${loop.id} is gone (${newest}) — grading without a report.`);
    return { req };
  }
  return { req: { ...req, reportPath: newest }, source: "loop-ledger" };
}

/** VALIDATE `harnessEvidence` pre-launch: evaluator-only (it injects runner-run gate results into a
 *  GRADER's task). Called by the `runRole` choke point before any worktree or session. No-op when unset. */
export function validateHarnessEvidence(req: RoleRunRequest): void {
  if (!req.harnessEvidence) return;
  if (req.roleKind !== "evaluator") {
    throw new Error(`harnessEvidence is evaluator-only; rejected for "${req.roleKind}". Drop it, or run an evaluator role.`);
  }
}

/** VALIDATE a per-call `evaluatorMode` pre-launch: evaluator-only, and a known mode. Called by the
 *  `runRole` choke point and the MCP adapter before any probe, worktree or session. No-op when unset. */
export function validateEvaluatorMode(req: RoleRunRequest): void {
  if (req.evaluatorMode === undefined) return;
  if (req.roleKind !== "evaluator") {
    throw new Error(`evaluatorMode is evaluator-only; rejected for "${req.roleKind}". Drop it, or run an evaluator role.`);
  }
  parseEvaluatorMode(req.evaluatorMode);
}

/** VALIDATE a per-run `existingTestCommand` pre-launch: evaluator-only, a string, and a non-empty
 *  value must pass the contract-verify-line rule. Called by the `runRole` choke point, the CLI flag
 *  validator and the MCP adapter (before its auto-mode probe). No-op when absent; `""` is valid. */
export function validateExistingTestCommand(req: Pick<RoleRunRequest, "ctx" | "roleKind" | "existingTestCommand">): void {
  if (req.existingTestCommand === undefined) return;
  if (req.roleKind !== "evaluator") {
    throw new Error(`existingTestCommand is evaluator-only; rejected for "${req.roleKind}". Drop it (--existing-test-command), or run an evaluator role.`);
  }
  if (typeof req.existingTestCommand !== "string") throw new Error("existingTestCommand: expected a string");
  const cmd = req.existingTestCommand.trim();
  if (!cmd) return;
  const why = existingTestCommandReason(cmd, req.ctx.config.build.verifyCommands);
  if (why) {
    throw new Error(
      `existingTestCommand "${cmd.slice(0, 80)}" refused: ${why}. Pass one runnable test command (a known runner or a build.verifyCommands entry), or "" to run no existing suite.`
    );
  }
}

/**
 * The pre-launch INPUT checks (rr-inputs), shared by the `runRole` choke point and the CLI/MCP
 * adapters (which run it before their auto-mode probe): the `existingTestCommand` override, the
 * `extraInputs` files (caps, text-only, the forbid-role wall, then — forbid roles — no holdout line),
 * the `conductorEvidence` logs (evaluator-only, the same caps on a budget of their own, the holdout
 * refused), and the brief/contract/addendum scan for `.sparra/` paths this role could not read.
 * THROWS, naming the path and the remedy, never a file's content. Returns the read inputs and whether
 * the holdout path itself was mentioned (the caller warns once).
 */
export async function validateRoleInputs(
  req: RoleRunRequest
): Promise<{ extraInputs: ExtraInput[]; conductorEvidence: ExtraInput[]; holdoutMentioned: boolean }> {
  const { ctx, roleKind } = req;
  validateExistingTestCommand(req);
  validateConductorEvidenceFlags(req);
  const extraInputs = readExtraInputs(ctx, roleKind, req.extraInputs, req.holdoutPath);
  const conductorEvidence = readConductorEvidence(ctx, req.conductorEvidence, req.holdoutPath);
  if (extraInputs.length && !isEvaluator(roleKind)) {
    const holdoutText = req.holdoutPath ? ((exists(req.holdoutPath) ? await readText(req.holdoutPath) : null) ?? "") : await readHoldout(ctx);
    assertExtraInputsHoldoutFree(roleKind, extraInputs, holdoutText);
  }
  const brief = req.brief ?? (req.briefPath ? ((await readText(req.briefPath)) ?? "") : "");
  const contract = req.contract ?? (req.contractPath ? ((await readText(req.contractPath)) ?? "") : "");
  const supplied = [
    ...(req.extraInputs ?? []),
    ...(req.priorCritiquePaths ?? []),
    ...(req.priorBlockingPaths ?? []),
    ...[req.reportPath, req.briefPath, req.contractPath].filter((p): p is string => typeof p === "string"),
  ];
  const scan = unreadableSparraMentions({
    ctx,
    roleKind,
    workspace: req.workspace ?? ctx.root,
    holdoutPath: req.holdoutPath,
    texts: [
      { source: "brief", text: brief },
      { source: "contract", text: contract },
      { source: "addendum", text: req.addendum ?? "" },
    ],
    supplied,
  });
  if (scan.refused.length) throw new Error(unreadableMentionsError(roleKind, scan.refused));
  return { extraInputs, conductorEvidence, holdoutMentioned: scan.holdoutMentioned };
}

/** Neutral marker that replaces `.sparra/…` references in a conductor-authored brief — a short
 *  note that the agreed contract is already inlined in the prompt; contains no `.sparra` path. */
export const BRIEF_SPARRA_MARKER = "[the agreed contract is inlined in this prompt]";

/**
 * Pure helper: rewrites a conductor-authored brief so absolute paths resolve to the run's
 * `workspace` instead of the (denied) main-repo `root`. No-op when `workspace` is falsy or
 * `path.resolve(workspace) === path.resolve(root)` (the in-place case — brief is byte-identical).
 *
 * When `workspace !== root`:
 * - Every `<root>/<rest>` absolute-path token → `<workspace>/<rest>`, anchored on the root +
 *   separator boundary so a path that merely CONTAINS `root` as a non-prefix substring is
 *   left untouched (e.g. `/other/Sparra-fork/file.ts` when root is `/abs/Sparra`).
 * - `<root>/.sparra/…` or bare `.sparra/…` references → `BRIEF_SPARRA_MARKER` (a short neutral
 *   phrase noting the contract is inlined; contains no `.sparra` path — no holdout-bearing
 *   `.sparra` content is tracked by the allowlist `.sparra/.gitignore`, so it is absent in the worktree).
 *
 * F1 (code-span exemption): fenced code blocks (```` ``` … ``` ````) and inline code spans
 * (`` ` … ` ``) are treated as VERBATIM QUOTES and left byte-identical — a brief that legitimately
 * QUOTES a `.sparra/…` string (e.g. citing a tool description that mentions the harness state dir)
 * is no longer corrupted in transit. Only text OUTSIDE code spans keeps the neutralize/re-root
 * behavior. `substitutions` counts the ACTUAL marker neutralizations that occurred (re-rooting is
 * not a marker substitution, so it is not counted) — the runner surfaces it.
 *
 * Idempotent; safe on a brief with no paths; only rewrites PATH tokens in prose, never code spans.
 */
export interface BriefRemapResult {
  /** The remapped brief. */
  text: string;
  /** Count of `.sparra`→marker neutralizations that occurred (0 when in-place or no `.sparra` prose). */
  substitutions: number;
}

/** A CommonMark fenced-code OPENER on a single line: up to 3 leading spaces, then a run of ≥3
 *  backticks OR ≥3 tildes. Returns the fence char + length, or null. For a BACKTICK fence the info
 *  string (rest of the line) must not contain a backtick (CommonMark) — otherwise it is inline code,
 *  not a fence. CRLF-tolerant: a trailing CR (lines split on LF retain their CR) is accepted and the
 *  info string excludes it, so a CRLF-delimited fence is recognized without touching the CR byte. */
function fenceOpener(line: string): { ch: "`" | "~"; len: number } | null {
  const m = /^ {0,3}(`{3,}|~{3,})([^\r]*)\r?$/.exec(line);
  if (!m) return null;
  const seq = m[1]!;
  const ch = seq[0] as "`" | "~";
  if (ch === "`" && m[2]!.includes("`")) return null; // info string with a backtick → not a fence
  return { ch, len: seq.length };
}

/** A CommonMark closing fence for an opener of char `ch`/length `len`: up to 3 leading spaces, then
 *  a run of the SAME char AT LEAST `len` long, then only trailing whitespace. CRLF-tolerant: an
 *  optional trailing CR is accepted (the CR byte itself is preserved by the byte-exact reassembly). */
function isFenceCloser(line: string, ch: "`" | "~", len: number): boolean {
  const c = ch === "`" ? "`" : "~";
  return new RegExp(`^ {0,3}${c}{${len},}[ \\t]*\\r?$`).test(line);
}

/** Apply `fn` to the plain-text gaps of a NON-FENCED region, leaving INLINE code spans (a run of N
 *  backticks … matching N backticks) verbatim. Fenced blocks are handled by the caller — this runs
 *  only on regions already known to be outside a fence. */
function transformNonFenced(text: string, fn: (plain: string) => string): string {
  const inlineRx = /(`+)((?:(?!\1)[\s\S])*)\1/g;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = inlineRx.exec(text)) !== null) {
    out += fn(text.slice(last, m.index)); // plain gap → transform
    out += m[0]; // inline code span → preserved byte-identical
    last = m.index + m[0].length;
    if (m[0].length === 0) inlineRx.lastIndex++; // guard against a zero-width match stalling the loop
  }
  out += fn(text.slice(last));
  return out;
}

/** Split `input` into code segments (CommonMark FENCED blocks + INLINE spans, left VERBATIM) and
 *  plain-text gaps, applying `fn` to each gap only. Code segments are preserved byte-identical (F1).
 *
 *  Fenced blocks follow CommonMark: a fence opens on a run of ≥3 backticks OR ≥3 tildes (up to 3
 *  leading spaces) and closes ONLY on a fence of the SAME character at least as long as the opener —
 *  so a tilde fence, a 4-backtick fence whose body contains a shorter ``` line, and any longer fence
 *  are all preserved whole. An unterminated fence runs to end-of-input. Line scanning is byte-exact:
 *  every adjacent line pair (within a segment or across a boundary) is rejoined by exactly one "\n",
 *  so a no-op input round-trips unchanged. */
function mapNonCodeSegments(input: string, fn: (plain: string) => string): string {
  const lines = input.split("\n");
  // Mark each line that is part of a fenced block (opener..closer inclusive; to EOF if unterminated).
  const isCode = new Array<boolean>(lines.length).fill(false);
  let i = 0;
  while (i < lines.length) {
    const opener = fenceOpener(lines[i]!);
    if (opener) {
      let j = i + 1;
      let closed = false;
      for (; j < lines.length; j++) {
        if (isFenceCloser(lines[j]!, opener.ch, opener.len)) {
          closed = true;
          break;
        }
      }
      const end = closed ? j : lines.length - 1; // unterminated fence extends to end-of-input
      for (let k = i; k <= end; k++) isCode[k] = true;
      i = end + 1;
    } else {
      i++;
    }
  }
  // Group consecutive same-kind lines; transform text groups (inline-span-aware), preserve code groups.
  const segs: string[] = [];
  let g = 0;
  while (g < lines.length) {
    const code = isCode[g]!;
    let h = g;
    while (h < lines.length && isCode[h] === code) h++;
    const segText = lines.slice(g, h).join("\n");
    segs.push(code ? segText : transformNonFenced(segText, fn));
    g = h;
  }
  return segs.join("\n");
}

/** Counting variant of {@link remapBriefForWorkspace} — surfaces how many `.sparra`→marker
 *  neutralizations occurred so the runner can warn + carry an informational envelope field. */
export function remapBriefForWorkspaceCounted(brief: string, root: string, workspace: string): BriefRemapResult {
  if (!workspace) return { text: brief, substitutions: 0 };
  const absRoot = path.resolve(root);
  const absWorkspace = path.resolve(workspace);
  if (absRoot === absWorkspace) return { text: brief, substitutions: 0 };

  // Escape a literal string for safe use inside a RegExp pattern.
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedRoot = esc(absRoot);

  // Characters that can appear in a file path token (RIGHT-side boundary): excludes whitespace
  // AND common prose delimiters (backtick \x60, quotes, comma, semicolon, colon, parens,
  // brackets, braces, pipe, angle-brackets) so a path inside "`.sparra/x.md`," stops at the
  // closing backtick and comma — they are NOT consumed.
  const pathChar = `[^\\s\\x60'",;:\\(\\)\\[\\]{}|<>]`;

  // LEFT-boundary negative lookbehind: a path token must NOT be immediately preceded by a
  // path-interior character (letter, digit, /, ., -, _, ~). If it IS preceded by one of these,
  // the occurrence is embedded INSIDE a larger path token and must be left untouched.
  // Examples fixed: "/tmp/abs/Sparra/x.ts" — the "/" before root is a path char → left alone.
  //                 "foo.sparra/x.md"      — the "o" before ".sparra" is a path char → left alone.
  const leftBoundary = `(?<![a-zA-Z0-9/._\\-~])`;

  const absSparraRx = new RegExp(`${leftBoundary}${escapedRoot}[/\\\\]\\.sparra(?:[/\\\\]${pathChar}*)?`, "g");
  const bareSparraRx = new RegExp(`${leftBoundary}\\.sparra\\/${pathChar}*`, "g");

  // Idempotency fix (workspace ⊂ root): negative lookahead skips already-workspace-rooted paths
  // on a second pass so there is no double-nesting.
  let rootPrefixRx: RegExp;
  if (absWorkspace.startsWith(absRoot + "/") || absWorkspace.startsWith(absRoot + "\\")) {
    const workspaceSuffix = esc(absWorkspace.slice(absRoot.length)); // e.g. "/worktrees/u1"
    rootPrefixRx = new RegExp(`${leftBoundary}${escapedRoot}(?!${workspaceSuffix})([/\\\\])`, "g");
  } else {
    rootPrefixRx = new RegExp(`${leftBoundary}${escapedRoot}([/\\\\])`, "g");
  }

  let substitutions = 0;
  const transformPlain = (segment: string): string => {
    // Step 1: neutralize absolute <root>/.sparra/… references BEFORE the general root-rewrite —
    // no holdout-bearing .sparra content is tracked by the allowlist .gitignore, so it is absent in
    // the worktree; pointing there is holdout risk / pure noise. Left boundary guards against
    // non-token occurrences; right pathChar stops at prose punctuation. Each hit is COUNTED.
    let s = segment.replace(absSparraRx, () => {
      substitutions++;
      return BRIEF_SPARRA_MARKER;
    });
    // Step 2: neutralize bare .sparra/… relative references (e.g. ".sparra/loop-x/u.contract.md").
    // Left boundary prevents matching "foo.sparra/..." (preceded by "o", a path-interior char).
    s = s.replace(bareSparraRx, () => {
      substitutions++;
      return BRIEF_SPARRA_MARKER;
    });
    // Step 3: rewrite remaining <root>/<rest> → <workspace>/<rest>. Left boundary prevents matching
    // root embedded inside a longer path (e.g. /tmp/abs/Sparra/x.ts → "/" before root is path-char).
    // NOT a marker substitution — not counted.
    s = s.replace(rootPrefixRx, `${absWorkspace}$1`);
    return s;
  };

  // F1: transform only text OUTSIDE code spans; fenced blocks + inline spans are preserved verbatim.
  const text = mapNonCodeSegments(brief, transformPlain);
  return { text, substitutions };
}

/**
 * String-returning wrapper (byte-identical to the pre-F1 API for existing callers/tests): the
 * remapped brief only, dropping the substitution count. New callers that need the count use
 * {@link remapBriefForWorkspaceCounted}.
 */
export function remapBriefForWorkspace(brief: string, root: string, workspace: string): string {
  return remapBriefForWorkspaceCounted(brief, root, workspace).text;
}

/**
 * Where a role-run's trace (and its `sessions.jsonl` session-id sidecar) lands when the caller
 * doesn't name one. Exported so an ADAPTER can compute it up front and hand it to `runRole` —
 * the MCP server does, so a call the client aborts mid-run still told the conductor where the
 * session id it needs to resume is (the envelope never arrives in that case).
 */
export function defaultRoleRunTraceDir(ctx: Ctx, roleKind: RoleKind): string {
  return path.join(ctx.paths.traces, `role-run-${roleKind}-${stampFromDate(new Date())}-${randomUUID().slice(0, 8)}`);
}

/**
 * Run a single Sparra role once, enforcing the holdout wall, and return a normalized
 * result (a verdict for the evaluator). The interactive surface never receives holdout
 * contents — only this runner materializes them, and only for the evaluator.
 *
 * `useWorktree` routes through the temp-worktree wrapper below (a WIP-faithful isolated
 * checkout, torn down after the run); the default stays the in-place run, unchanged.
 */
export async function runRole(req: RoleRunRequest): Promise<RoleRunResult> {
  // Pre-launch baseline guard — enforced in CORE for ALL entry points (direct runRole calls,
  // CLI, MCP). Adapter-level calls to validateBaselineCommand are kept as defense-in-depth; this
  // is the authoritative gate so no programmatic caller can bypass it. A no-op when absent.
  validateBaselineCommand(req);
  validateBaselineFailingGates(req);
  // Pre-launch reportPath guard (evaluator-only) — same authoritative-in-CORE placement as the
  // baseline guard, so a non-evaluator `reportPath` is rejected before ANY backend call on every
  // entry/wrapper path. The missing-file check is fail-closed later at task assembly. No-op when absent.
  validateReportPath(req);
  // Pre-launch harness-evidence guard (evaluator-only): before any worktree add or session.
  validateHarnessEvidence(req);
  // Pre-launch evaluator-mode guard (evaluator-only, known value): same placement.
  validateEvaluatorMode(req);
  // Pre-launch addendum guard (size cap): same placement.
  validateAddendum(req);
  // Pre-launch scratchHome/guardPaths guard (evaluator-only, closed): same placement.
  validateEvaluatorHomeOptions(req);
  // Pre-launch conductor-evidence guard (evaluator-only, commit shape): flags only; the files are
  // read with the other inputs below.
  validateConductorEvidenceFlags(req);
  // Pre-launch loop-id guard: an unsafe loop/unit id never reaches a backend (or a path).
  const loop = validateLoopRef(req.loop);
  // Pre-launch input checks (extraInputs, the unreadable-.sparra-mention scan, the suite override):
  // before any worktree or session, so a refused input spends nothing.
  const inputs = await validateRoleInputs(req);
  if (inputs.holdoutMentioned) warn(`role-run-${req.roleKind}: ${HOLDOUT_MENTION_WARNING}`);
  // A re-critique given no prior critiques while the ledger has some: say so (read BEFORE this run's
  // own ledger line is appended). Nothing is injected into the prompt.
  const critiqueHint =
    req.roleKind === "contract-evaluator" && loop && !req.priorCritiquePaths?.length
      ? priorCritiqueHint(parseLoopLedger(await readText(loopLedgerPath(req.ctx.root, loop.id))), loop.unit)
      : undefined;
  const provenance = configProvenance(req.ctx, req.workspace);
  const configNote = provenance.workspaceConfigPath ? workspaceConfigNote(provenance) : undefined;
  if (configNote) warn(`role-run-${req.roleKind}: ${configNote}`);
  // In a loop, an evaluator with no explicit `reportPath` grades against the unit's newest
  // ledger-recorded generator report. Resolved here, before any route, so the defaulted path goes
  // through the unchanged `resolveReportBlock` (evaluator-only, fail-closed read, holdout scrub).
  const reported = await defaultReportPathFromLoop(req, loop);
  // Per-call mechanism: every route below reads `ctx.config.exercise.mechanism`, so it runs on a
  // context whose config differs from the loaded one in that one field only.
  const mechanismReq = withExerciseMechanism({
    ...reported.req,
    extraInputsRead: inputs.extraInputs,
    ...(inputs.conductorEvidence.length ? { conductorEvidenceRead: inputs.conductorEvidence } : {}),
  });
  // Simulator pool: one reservation for the whole run (gates, baselines, exercise tool, session,
  // fallbacks, re-asks), taken before any route; the run uses a config copy carrying the hand-over.
  let sim: Awaited<ReturnType<typeof reserveRunSimulator>> = undefined;
  let unavailable: RoleRunResult | undefined;
  try {
    sim = await reserveRunSimulator(mechanismReq.ctx.config, {
      roleKind: mechanismReq.roleKind,
      evaluatorMode: mechanismReq.evaluatorMode ?? mechanismReq.ctx.config.evaluator?.mode,
      repo: mechanismReq.ctx.root,
      workspace: mechanismReq.workspace ?? mechanismReq.ctx.root,
      ...(mechanismReq.simulatorPoolDeps ? { deps: mechanismReq.simulatorPoolDeps } : {}),
    });
  } catch (e) {
    if (!(e instanceof SimulatorPoolError && e.unavailable)) throw e;
    unavailable = simulatorUnavailableResult(mechanismReq, e);
  }
  const mechanismRun = sim
    ? {
        ...mechanismReq,
        ctx: { ...mechanismReq.ctx, config: sim.config },
        simulator: { name: sim.report.name, udid: sim.report.udid, ...(sim.report.touchstone?.lease ? { lease: true as const } : {}) },
      }
    : mechanismReq;
  // guardPaths: the before-snapshot is taken HERE, ahead of every route, so a temp worktree, a
  // baseline run and the evidence gates all fall inside the watch; `runRoleInPlace` finishes it.
  const guarded =
    mechanismRun.roleKind === "evaluator" ? resolveGuardPaths(mechanismRun.ctx.config, mechanismRun.guardPaths, mechanismRun.guardHome) : [];
  const run = guarded.length ? { ...mechanismRun, guardWatch: startGuardWatch(guarded, mechanismRun.guardFs) } : mechanismRun;

  // A `unitWorktree` request (writer-only) routes through the PERSISTENT per-unit worktree wrapper —
  // checked first (even an empty string routes here, so its name-validation fires) and mutually
  // exclusive with the judge-only `useWorktree` snapshot.
  let res: RoleRunResult;
  if (unavailable) res = unavailable;
  else {
    try {
      res =
        run.unitWorktree !== undefined
          ? await runRoleInUnitWorktree(run)
          : run.useWorktree
            ? await runRoleInTempWorktree(run)
            : await runRoleInPlace(run);
    } finally {
      sim?.release(); // after the route returned: its gate and CLI process groups have ended
    }
    if (sim) {
      res.simulator = sim.report;
      const lost = touchstoneLeaseLostNote(res.roleKind, sim.report);
      if (lost && !res.errors.includes(lost)) res.errors = [...res.errors, lost];
    }
    // A Touchstone lease handle a model or gate echoed never leaves in the envelope or the ledger.
    res = redactLeaseSecretsDeep(res);
  }
  if (reported.source) res.reportPathSource = reported.source;
  res.configPath = provenance.configPath;
  if (provenance.workspaceConfigPath) res.workspaceConfigPath = provenance.workspaceConfigPath;
  if (configNote && !res.errors.includes(configNote)) res.errors = [...res.errors, configNote];
  if (critiqueHint) res.priorCritiqueHint = critiqueHint;
  // Generator end: the contract file no longer holds the text the generator was given (the conductor
  // edited it mid-run). Reported before a grade is paid for; an unreadable file reports nothing. Read
  // and hashed the way the role's text was (`readText`), so an unchanged file always compares equal.
  if (res.roleKind === "generator" && res.contractReadHash && req.contractPath) {
    const contractPath = path.resolve(req.contractPath);
    const now = await readText(contractPath);
    const drift = now === null ? undefined : contractDriftOf("generator-end", contractPath, res.contractReadHash, contractHashOf(now));
    if (drift) res.contractDrift = drift;
  }
  // ONE ledger line per role-run, under the PROJECT root (never the worktree) — every route above
  // returns here exactly once. Best-effort: a write failure never throws and leaves the outcome
  // intact, but it is ONE `errors` entry naming the ledger and the code — an unrecorded run is
  // otherwise invisible to the next loop step (e.g. the evaluator's report default).
  if (loop) {
    const appended = appendLoopLedger(req.ctx.root, loopLedgerRecord(loop, req, res, { hash: contractHashOf }), { append: req.loopLedgerAppendFn });
    if (!appended.ok) {
      const msg =
        `role-run-${res.roleKind}: loop ledger NOT written to ${appended.file || `the ${loop.id} ledger`} (${appended.code ?? appended.error}); ` +
        `this run is missing from the loop ledger — the outcome is returned in this envelope only.`;
      if (!res.errors.includes(msg)) res.errors = [...res.errors, msg];
    }
  }
  return res;
}

/** The `errors` line for a run whose Touchstone lease was lost mid-run (a renewal failed), or undefined. */
export function touchstoneLeaseLostNote(roleKind: string, report: SimulatorReport): string | undefined {
  if (!report.touchstone?.leaseLost) return undefined;
  return (
    `role-run-${roleKind}: the Touchstone lease on ${report.name} (${report.udid}) was lost mid-run — \`touchstone\` commands ` +
    `under it exit 64 and never fall back. An environment cause, not a grade: re-run.`
  );
}

/**
 * The envelope for a run whose wait for a pool simulator expired: an ENVIRONMENT outcome. No route
 * ran — no session, no gate, no spend, no verdict — and `simulatorUnavailable` names the holders.
 */
function simulatorUnavailableResult(req: RoleRunRequest, e: SimulatorPoolError): RoleRunResult {
  const role = req.ctx.config.roles[SPECS[req.roleKind].configKey] as RoleConfig;
  return {
    ok: false,
    roleKind: req.roleKind,
    backend: req.backend ?? role.backend ?? "claude",
    model: String(req.model ?? role.model),
    resultText: "",
    traceDir: req.traceDir ?? defaultRoleRunTraceDir(req.ctx, req.roleKind),
    sessionId: "",
    costUsd: 0,
    tokens: 0,
    errors: [`role-run-${req.roleKind}: ${e.message}`],
    simulatorUnavailable: e.unavailable,
  };
}

/**
 * Apply a per-call `exerciseMechanism` (validated — an unknown value throws pre-launch): a request
 * whose ctx carries a COPY of the config with only `exercise.mechanism` replaced. The loaded config
 * object is never mutated, and every other field — the command-bearing ones included — is the same
 * trust-gated value. No override → the request unchanged.
 */
export function withExerciseMechanism(req: RoleRunRequest): RoleRunRequest {
  if (req.exerciseMechanism === undefined) return req;
  const mechanism = parseExerciseMechanism(req.exerciseMechanism);
  const { ctx } = req;
  return { ...req, ctx: { ...ctx, config: { ...ctx.config, exercise: { ...ctx.config.exercise, mechanism } } } };
}

/**
 * The ONE normalization seam for the worktree'd role-run paths: resolve the SELECTED source dir
 * (`req.workspace ?? ctx.root`) to an ABSOLUTE path against the process cwd, and verify it EXISTS —
 * BEFORE any worktree is created or session launched. Both worktree wrappers funnel through here so
 * a RELATIVE `workspace` resolves IDENTICALLY for every downstream consumer: the snapshot dir
 * (`defaultTempWorktreeDir`), git's `-C <src>` semantics in `addWipWorktree`/`ensureUnitWorktree`,
 * dep provisioning (`depSourceDir`), the delegate's `workspace`, and teardown. Left relative, the
 * snapshot dir would resolve against the SOURCE dir (git `-C`) while the delegate `workspace`
 * resolves against the process cwd — the mismatch that nested the snapshot inside the source tree,
 * launched the backend at a nonexistent cwd (ENOENT), and leaked the snapshot on teardown.
 *
 * A nonexistent workspace fails LOUDLY here — naming both the raw input and the RESOLVED absolute
 * path — so the failure is a clear pre-launch error, never a synthetic graded verdict. An ALREADY
 * absolute, normalized workspace is byte-identical (`path.resolve` is a no-op on it), so the
 * absolute-path workaround keeps working unchanged.
 */
function resolveWorktreeSource(req: RoleRunRequest, existsFn: (p: string) => boolean = exists): string {
  const raw = req.workspace ?? req.ctx.root;
  const src = path.resolve(raw);
  if (!existsFn(src)) {
    throw new Error(
      `worktree run: workspace does not exist — "${raw}" resolved to ${src} (against process cwd ${process.cwd()}). ` +
        `Aborting BEFORE any worktree is created or session launched — point --workspace at an existing checkout.`
    );
  }
  return src;
}

/**
 * Guard against the nested-snapshot shape: the computed snapshot dir must NEVER live inside the
 * source tree. A nested snapshot poisons the WIP snapshot of every subsequent run (the untracked
 * snapshot dir travels into the next snapshot), so refuse BEFORE creating it — throwing and naming
 * BOTH paths. Cheap containment check that closes the whole class regardless of which
 * `worktreeDirFn` computed the path.
 */
function assertSnapshotNotUnderSource(src: string, wtDir: string): void {
  const rel = path.relative(src, path.resolve(wtDir));
  const nested = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  if (nested) {
    throw new Error(
      `worktree run: refusing to create the snapshot worktree INSIDE the source tree — snapshot ${wtDir} is under source ${src}. ` +
        `A nested snapshot poisons the WIP snapshot of every subsequent run; this indicates a relative-path resolution bug.`
    );
  }
}

/**
 * `unitWorktree`: run the GENERATOR in a PERSISTENT, named per-unit worktree (U-W). Validates the
 * role/flag combination and the name, ensures the worktree (create-on-first-use, reuse thereafter —
 * see `ensureUnitWorktree`), then delegates to the ordinary in-place run with the worktree as its
 * workspace. Because the delegate sees a linked-worktree workspace ≠ ctx.root, the existing paths
 * apply UNCHANGED: dep provisioning (via `depSourceDir = src`), the writer guard scoped to the tree,
 * read-scope + holdout exclusion computed against the worktree cwd. NOT torn down after the run — the
 * WIP is meant to survive to the next round; explicit `removeUnitWorktree` disposes it.
 */
export async function runRoleInUnitWorktree(req: RoleRunRequest): Promise<RoleRunResult> {
  const { ctx, roleKind } = req;
  const name = req.unitWorktree ?? "";
  if (roleKind !== "generator") {
    throw new Error(
      `unitWorktree is a PERSISTENT writer worktree for the generator role only; rejected for "${roleKind}" — ` +
        `a judge role uses the throwaway --worktree snapshot instead. Drop unitWorktree, or run the generator.`
    );
  }
  if (req.useWorktree) {
    throw new Error(
      `unitWorktree (persistent generator tree) and useWorktree (throwaway judge snapshot) are mutually exclusive — pick one.`
    );
  }
  // Shared normalization seam: resolve the selected source to an ABSOLUTE path (fail loudly if it
  // doesn't exist) BEFORE `ensureUnitWorktree` so the persistent tree, its sibling dir, dep
  // provisioning (`depSourceDir = src`), and the delegate workspace all see the SAME absolute path.
  const src = resolveWorktreeSource(req);
  const wt = await ensureUnitWorktree(ctx, name, src, req.unitWorktreeDeps);
  info(
    `role-run-${roleKind}: ${wt.created ? "created" : "reusing"} persistent unit worktree "${name}" at ${wt.dir} on ${wt.branch}`
  );
  // WIP-asymmetry check (see `unitWorktreeWipGap`): this tree was cut from HEAD, while a judge's
  // --worktree snapshot is WIP-faithful. Warn when the work the role was GIVEN names a path that
  // exists only as uncommitted source WIP, so the near-miss surfaces before the round burns rather
  // than after an assertion fails on a fixture the generator never had.
  const gapText = `${req.brief ?? (req.briefPath ? ((await readText(req.briefPath)) ?? "") : "")}\n${
    req.contract ?? (req.contractPath ? ((await readText(req.contractPath)) ?? "") : "")
  }`;
  const wipWarning = unitWorktreeWipWarning(
    unitWorktreeWipGap({ srcWip: changedFiles(src), src, worktreeDir: wt.dir, text: gapText }),
    name
  );
  if (wipWarning) warn(`role-run-${roleKind}: ${wipWarning}`);

  const result = await runRoleInPlace({
    ...req,
    workspace: wt.dir,
    unitWorktree: undefined,
    useWorktree: false,
    depSourceDir: src,
    viaUnitWorktree: true,
  });
  return {
    ...result,
    unitWorktree: { name, dir: wt.dir, branch: wt.branch, created: wt.created },
    ...(wipWarning ? { wipGapWarning: wipWarning } : {}),
  };
}

/** Injectable seams for the temp-worktree wrapper — tests use a throwaway git repo + a fake
 *  inner runner; no live model, no recursive real evaluation. */
export interface TempWorktreeDeps {
  /** The inner role runner the wrapper delegates to (defaults to the real in-place run). */
  runRoleFn?: (req: RoleRunRequest) => Promise<RoleRunResult>;
  addWorktreeFn?: typeof addWipWorktree;
  removeWorktreeFn?: typeof removeWipWorktree;
  /** Where to create the temp worktree for a given source dir (defaults to a uniquely-stamped
   *  SIBLING of the source, so a COW dep copy stays on the same volume). */
  worktreeDirFn?: (src: string) => string;
}

/**
 * `sparra eval --worktree` / `role run --worktree`: run a read-only judge role (evaluator,
 * reviewer) in a TEMPORARY linked git worktree snapshotted from the CURRENT working tree of the
 * SELECTED workspace (`req.workspace`, else ctx.root) — WIP-faithful, so grading matches exactly
 * what the user is building. The inner run's `workspace` IS the worktree, so the existing
 * linked-worktree paths (dep provisioning, exercise scratch, source-integrity revert) apply
 * unchanged, and the user's REAL tree is never written to. Teardown (scoped to the temp dir only —
 * it can never touch uncommitted work in the main tree) runs even when the role throws;
 * `keepWorktree` retains the dir and prints its path.
 */
export async function runRoleInTempWorktree(req: RoleRunRequest, deps: TempWorktreeDeps = {}): Promise<RoleRunResult> {
  const { ctx, roleKind } = req;
  if (roleKind !== "evaluator" && roleKind !== "reviewer" && roleKind !== "contract-evaluator") {
    throw new Error(
      `--worktree is supported only for the read-only judge roles (evaluator, reviewer, contract-evaluator); rejected for "${roleKind}" — ` +
        `a generator gets its build worktree via the full loop (\`sparra build\`). Drop --worktree, or use --workspace to point at an existing checkout.`
    );
  }
  // Shared normalization seam: resolve the SELECTED source dir to an ABSOLUTE path (fail loudly if
  // it doesn't exist) BEFORE provenance/baseline/snapshot — so `defaultTempWorktreeDir`, git's
  // `-C <src>` add, dep provisioning (`depSourceDir`), the delegate `workspace`, and teardown all
  // see the SAME absolute path (a relative workspace otherwise resolved differently per consumer).
  const src = resolveWorktreeSource(req); // the SELECTED source dir (absolute) — never blindly ctx.root
  // Eval provenance is verified/scoped against the SOURCE tree BEFORE the snapshot: a HEAD mismatch
  // or bad base ref aborts here — no worktree is created, no session launches. The resolved text is
  // threaded to the in-place delegate (params stripped) so it isn't recomputed against the detached
  // snapshot HEAD, which would never match the real source HEAD.
  // Baseline: if baselineCommand is set (evaluator-only), compute the baseline manifest NOW against
  // the SOURCE tree's evalBaseRef — BEFORE the WIP snapshot. This is the correct base tree.
  let baselineManifest: string | undefined;
  if (roleKind === "evaluator" && req.baselineCommand && req.evalBaseRef) {
    baselineManifest = await runBaselineCommand(req, src);
  }
  const provenanceText = resolveEvalProvenance(req, src, { onWorktree: true }, req.provenanceDeps, baselineManifest);
  const wtDir = (deps.worktreeDirFn ?? defaultTempWorktreeDir)(src);
  // Nested-snapshot guard: never create the snapshot INSIDE the source tree (poisons every
  // subsequent run's WIP snapshot) — refuse BEFORE any worktree add, whatever computed `wtDir`.
  assertSnapshotNotUnderSource(src, wtDir);
  const added = (deps.addWorktreeFn ?? addWipWorktree)(src, wtDir);
  if (!added.ok) throw new Error(`--worktree: could not snapshot ${src} into a temp worktree: ${added.out.trim()}`);
  info(`role-run-${roleKind}: temp eval worktree ${wtDir} (WIP snapshot of ${src})`);
  const run = deps.runRoleFn ?? runRoleInPlace;
  try {
    // Deps are provisioned FROM the selected source dir (`src`, the dir the worktree was
    // snapshotted from) — never blindly ctx.root, which is a DIFFERENT project when the user
    // ran `sparra eval <other-dir> --worktree`.
    return await run({
      ...req,
      workspace: wtDir,
      useWorktree: false,
      depSourceDir: src,
      // Provenance already resolved+verified against `src`; strip the params so the in-place delegate
      // injects the precomputed text instead of re-resolving against the snapshot HEAD.
      expectedHead: undefined,
      evalBaseRef: undefined,
      provenanceText,
      // Baseline already computed above and embedded in provenanceText; strip so the delegate
      // doesn't re-compute it against the snapshot workspace.
      baselineCommand: undefined,
      baselineManifest: undefined,
      // Failing-gate reruns resolve against the SOURCE repo's base ref, never the detached snapshot.
      failingGateBaseline:
        roleKind === "evaluator" && req.baselineFailingGates && req.evalBaseRef ? { sourceDir: src, evalBaseRef: req.evalBaseRef } : undefined,
    });
  } finally {
    if (req.keepWorktree) {
      info(`--keep-worktree: retained temp eval worktree at ${wtDir}`);
    } else {
      const removed = (deps.removeWorktreeFn ?? removeWipWorktree)(src, wtDir);
      if (!removed.ok) warn(`--worktree teardown failed for ${wtDir}: ${removed.out.trim()}`);
    }
  }
}

/** Unique sibling dir for the temp worktree (same volume as the source, so COW dep copies stay cheap). */
export function defaultTempWorktreeDir(src: string): string {
  return path.join(path.dirname(src), `${path.basename(src)}-eval-${stampFromDate(new Date())}-${randomUUID().slice(0, 6)}`);
}

/** The in-place role run — the pre-`--worktree` behavior, byte-for-byte. */
async function runRoleInPlace(req: RoleRunRequest): Promise<RoleRunResult> {
  const { ctx, roleKind } = req;
  const spec = SPECS[roleKind];
  if (!spec) throw new Error(`Unknown roleKind "${roleKind}". Valid: ${Object.keys(SPECS).join(", ")}`);

  const baseRole = ctx.config.roles[spec.configKey] as RoleConfig;
  const role: RoleConfig = {
    ...baseRole,
    ...(req.backend ? { backend: req.backend } : {}),
    ...(req.model ? { model: req.model } : {}),
    ...(req.effort ? { effort: req.effort } : {}),
  };
  const workspace = req.workspace ?? ctx.root;
  const run = req.runSessionFn ?? runSession;

  // Eval provenance (judge-only). On the temp-worktree path the wrapper already verified+resolved
  // this against the SOURCE tree and passed the text in (params stripped); on a plain in-place judge
  // run this verifies `expectedHead` against the workspace HEAD + scopes `evalBaseRef`, THROWING —
  // before any backend call — on mismatch / bad ref / a non-judge role. Absent params → "".
  // Baseline manifest: computed HERE for the normal in-place path when baselineCommand is set
  // (evaluator-only, requires evalBaseRef). On the temp-worktree path, baselineCommand is stripped
  // by the wrapper (baseline is embedded in provenanceText), so this branch never re-computes.
  let baselineManifest = req.baselineManifest; // internal field set only by the worktree wrapper (always undefined on the public API)
  if (!req.provenanceText && roleKind === "evaluator" && req.baselineCommand && req.evalBaseRef) {
    baselineManifest = await runBaselineCommand(req, workspace);
  }
  const provenanceBlock = req.provenanceText ?? resolveEvalProvenance(req, workspace, { onWorktree: false }, req.provenanceDeps, baselineManifest);

  // A LINKED-WORKTREE workspace gets BOTH dep provisioning (here) and exercise scratch (Item E,
  // below). Probe `isLinkedWorktree` ONCE and reuse — but only when the workspace differs from the
  // ctx root, so the common in-place case (workspace === ctx.root) never spawns git.
  // Injectable via `req.isLinkedWorktreeFn` so runner-level tests can force the boundary signal
  // without a real `git worktree add` (U-2 assertion 8 runner-level test).
  const linkedWorktreeCheck = req.isLinkedWorktreeFn ?? isLinkedWorktree;
  const onLinkedWorktree = workspace !== ctx.root && linkedWorktreeCheck(workspace);

  // Provision dep dirs (node_modules) into the worktree so the evaluator's exercise and the
  // generator's verify commands run there without a slow network `npm install`. The full build loop
  // already provisions its build worktree (phases/build.ts); the standalone eval/run_role path never
  // did, so a `sparra eval <worktree>` paid a full install. COW-cheap + idempotent (skips dirs
  // already present); worktree-gated so an arbitrary --workspace dir is never clobbered.
  const provision = req.provisionFn ?? provisionWorkspaceDeps;
  const prewarmSwift = req.prewarmSwiftFn ?? prewarmSwiftPackages;
  // Source = the dir the worktree came from: `depSourceDir` when the temp-worktree wrapper cut
  // it from a non-default workspace, else ctx.root (the build loop's own worktrees).
  const depSource = req.depSourceDir ?? ctx.root;
  if (onLinkedWorktree && ctx.config.git.provisionDeps.enabled) {
    // Dep copy AND submodule init (`provisionWorkspaceDeps` runs the submodule step itself).
    provision(depSource, workspace, ctx.config.git.provisionDeps);
    // SwiftPM dep-prewarm: while the network is available at provisioning time, resolve the
    // package's deps into the durable worktree-local SwiftPM cache the session env below points at,
    // so an OFFLINE `swift build` in this throwaway worktree reuses them. No-op off-knob / non-Swift.
    prewarmSwift(depSource, workspace, ctx.config.git.provisionDeps);
  } else if (onLinkedWorktree) {
    // `enabled: false` turns off the dep COPY only — a worktree's empty submodule folders still
    // need initializing (`git.provisionDeps.submodules`; a no-op without a `.gitmodules`).
    (req.provisionSubmodulesFn ?? provisionSubmodules)(depSource, workspace, ctx.config.git.provisionDeps);
  }

  // Optional session resume (e.g. iterating the generator) — only honored when the attempt's
  // backend matches the prior session's; a session id isn't portable across backends (so a
  // fallback to a different backend below naturally starts fresh).
  const resumeFor = (be: string): string | undefined =>
    req.resumeSessionId && (!req.resumeBackend || req.resumeBackend === be) ? req.resumeSessionId : undefined;
  if (req.resumeSessionId && req.resumeBackend && req.resumeBackend !== (role.backend ?? "claude")) {
    warn(
      `role-run-${roleKind}: ignoring resumeSessionId (belongs to backend "${req.resumeBackend}", not "${role.backend ?? "claude"}"; session ids aren't portable) — starting fresh.`
    );
  }

  // Resolve the contract first so a default brief can be gated on its presence (below).
  const contract = req.contract ?? (req.contractPath ? (await readText(req.contractPath)) ?? "" : "");
  // Grade time (loop evaluator): the contract this judge is given vs the text the unit's NEWEST
  // generator read — read before the session (and before this run's own ledger line). Reported only.
  const gradeLoop = isEvaluator(roleKind) && req.contractPath && contract.trim() ? validateLoopRef(req.loop) : undefined;
  const gradeDrift =
    gradeLoop && req.contractPath
      ? gradeContractDrift(parseLoopLedger(await readText(loopLedgerPath(ctx.root, gradeLoop.id))), gradeLoop.unit, req.contractPath, contractHashOf(contract))
      : undefined;

  // Verify-gate advisory: emit BEFORE any session launches so the conductor can act on it.
  // Compute self-verify-enabled via the SAME predicate as selfVerifyGuidance (Assertion 4 —
  // no divergent copy): selfVerifyGuidance returns "" iff self-verify is off or no cmds.
  // We pass the result as a boolean to verifyGateWarning, which is purely a contract-scan.
  // U-2: pass the worktree-boundary signal (onLinkedWorktree) so the warning predicate uses
  // the SAME enabling condition as the guard — preventing the guard-enabled/warning-misfiring
  // divergence Assertion 2 forbids.
  const selfVerifyOn = selfVerifyGuidance(ctx, req.allowVerify, onLinkedWorktree) !== "";
  const gateWarn = verifyGateWarning(roleKind, contract, ctx, selfVerifyOn);
  if (gateWarn) {
    warn(`role-run-${roleKind}: ${gateWarn}`);
  }

  let brief = req.brief ?? (req.briefPath ? (await readText(req.briefPath)) ?? "" : "");
  if (!brief.trim()) {
    // Read-only JUDGE roles can synthesize a default brief from their inputs (workspace/contract) —
    // so a config-less `run_role`/`sparra-loop` call needn't hand-write one. Only WRITERS/proposers
    // (generator, contract-generator) must be briefed explicitly. A contract-evaluator still needs
    // *something* to critique, so it requires either a brief or a contract.
    if (isEvaluator(roleKind)) brief = `Evaluate the artifact in ${workspace} against the contract.`;
    else if (roleKind === "reviewer")
      brief = `Review the changes in ${workspace} for correctness, safety, and maintainability.`;
    else if (roleKind === "contract-evaluator") {
      if (!contract.trim())
        throw new Error(`runRole(contract-evaluator) requires a contract (contract or contractPath) to critique, or an explicit brief.`);
      brief = `Critique the proposed "done" contract for fidelity, proportionality, satisfiability, and gameability.`;
    } else throw new Error(`runRole(${roleKind}) requires a non-empty brief (brief or briefPath).`);
  }
  // The conductor's one-off note rides AFTER the brief (a defaulted one too), so it goes through the
  // same remap and the forbid roles' `assertNoHoldoutLeak` below. Re-checked here for direct callers.
  validateAddendum(req);
  brief = appendAddendum(brief, req.addendum);

  // Remap conductor-authored brief paths to the run's workspace — rewrite <root>/... tokens to
  // <workspace>/..., and neutralize .sparra/... refs (contract is already inlined in the prompt).
  // Applied BEFORE task assembly and assertNoHoldoutLeak; a no-op for in-place runs (byte-identical).
  // F1: fenced/inline code spans are exempt (a QUOTED .sparra reference is preserved byte-identical);
  // the count of ACTUAL neutralizations is surfaced (warning + envelope field) when > 0.
  const remap = remapBriefForWorkspaceCounted(brief, ctx.root, workspace);
  brief = remap.text;
  const remapCount = remap.substitutions;
  if (remapCount > 0) {
    warn(
      `role-run-${roleKind}: remapped brief — neutralized ${remapCount} .sparra reference(s) to the inlined-contract marker (fenced/inline code spans preserved).`
    );
  }

  // The runner — not the conductor — is the only context that reads holdout.
  const holdoutText = await resolveHoldout(req);
  const evaluator = isEvaluator(roleKind);

  // scratchHome (evaluator only): the runner-spawned commands' env is made with the session scratch
  // below; the exercise tool reads it at each `run_command` call. Off → no extra argument at all.
  const homeOn = evaluator && resolveScratchHome(ctx.config, req.scratchHome);
  let gateEnv: Record<string, string> | undefined;
  const makeExerciser = req.buildExerciserFn ?? buildExerciser;
  const exerciser = !evaluator
    ? undefined
    : homeOn || req.simulator
      ? makeExerciser(ctx.config, workspace, { ...(homeOn ? { envFn: () => gateEnv } : {}), ...(req.simulator ? { simulator: req.simulator } : {}) })
      : makeExerciser(ctx.config, workspace);
  // U-2: pass onLinkedWorktree as the boundary signal so the SELF-VERIFY guidance in the
  // generator's system prompt is enabled deterministically on a worktree boundary — same
  // signal as the guard and the warning predicate (3rd / final call site).
  const system = await roleSystemPrompt(
    ctx, roleKind, exerciser?.guidance ?? "", req.allowVerify, true, onLinkedWorktree, holdoutText, undefined, req.existingTestCommand
  );

  // The exercising judges (only) get a relaxed sandbox on an isolated-checkout boundary (a Sparra
  // build branch OR a linked git worktree) so a Codex exercise can write node_modules/.vite-temp etc.;
  // the source-integrity guard reverts any artifact write it makes. `exercise.sandbox` picks the mode:
  // workspace-write (default) or the opt-in danger-full-access for a gate Seatbelt denies outright
  // (iOS/CoreSimulatorService). Other read-only roles (reviewer, contract-generator) never get it.
  // `onLinkedWorktree` was probed once above (git-free for in-place runs).
  // The evaluator's requested mode: an explicit one holds for every attempt (only `auto` is resolved
  // per attempt, below), so an `inspect` run is read-only throughout — never the relaxed sandbox, no
  // exercise tool, no bundle, and none of the exercise-sandbox warnings.
  const requestedMode: EvaluatorMode | undefined = evaluator ? (req.evaluatorMode ?? ctx.config.evaluator?.mode ?? "auto") : undefined;
  const inspectRun = requestedMode === "inspect";
  // A pure read of the contract + config (nothing runs): `auto` with nothing to run stays `exercise`.
  const suiteOpts = { existingTestCommand: req.existingTestCommand };
  const evidencePlan = evaluator ? assembleEvidencePlan(ctx, contract, workspace, suiteOpts) : undefined;
  const evidenceCommandCount = evidencePlan?.commands.length ?? 0;
  const exerciseMode = exerciseSandboxMode({
    judge: isSandboxedJudge(roleKind) && !inspectRun,
    sandbox: ctx.config.exercise.sandbox,
    hasBranch: !!ctx.store.data.build.branch,
    isWorktree: onLinkedWorktree,
  });
  const exerciseScratch = exerciseMode !== "read-only";
  const refusal = inspectRun
    ? undefined
    : fullAccessRefusalWarning({
        requested: ctx.config.exercise.sandbox,
        mode: exerciseMode,
        roleLabel: `role-run-${roleKind}`,
      });
  if (refusal) warn(refusal);
  const integrityDeps = req.integrityDeps ?? realIntegrityDeps();

  // Writable-scratch env layer for the sandboxed BUILD sessions — the two judge roles (evaluator +
  // contract-evaluator) AND the GENERATOR/writer: redirect TMPDIR / clang cache into a per-run
  // scratch dir (so a read-only Codex sandbox / unwritable $HOME doesn't EPERM Vitest temp writes,
  // the tsx IPC socket PATH, or clang's ModuleCache before an exercise/verify/build runs) and point
  // SWIFTPM_CACHE_DIR at the DURABLE worktree-local cache the prewarm filled (so an offline
  // `swift build` reuses it). NB: PATH writability only — the sandbox still denies unix-socket LISTEN
  // as policy (see the per-attempt capability notes below), so a tsx-launched socket smoke still
  // UN-RUNs. The read-only proposer roles (reviewer, contract-generator) keep the plain merged env.
  // SPARRA_JUDGE_SANDBOX=1 is layered ONLY onto the sandboxed-judge roles (evaluator +
  // contract-evaluator), so their socket-dependent real-bin/tsx suites vitest-SKIP and the full suite
  // is expected green. The GENERATOR keeps the plain scratch env — its self-verify must run everything
  // it can (never the flag). Read-only proposer roles (reviewer, contract-generator) keep merged env.
  // The unit-worktree registry lets a low-disk refusal name the biggest build folders it holds.
  const sandboxEnvOpts = { unitWorktrees: ctx.store?.data?.build?.unitWorktrees, ...(homeOn ? { scratchHome: true } : {}) };
  const sessionEnv = isSandboxedJudge(roleKind)
    ? withJudgeSandboxFlag(createSandboxSessionEnv(ctx.config, workspace, sandboxEnvOpts))
    : roleKind === "generator"
      ? createSandboxSessionEnv(ctx.config, workspace, sandboxEnvOpts)
      : mergedBuildEnv(ctx.config);
  // scratchHome: every command the RUNNER spawns (gates, failing-gate reruns, the exercise tool) runs
  // with the scratch home; the SESSION's env is chosen per attempt (`attemptEnv`, by backend).
  const homeScratch = homeOn ? sessionEnv?.[SCRATCH_DIR_ENV] : undefined;
  if (homeScratch) gateEnv = scratchHomeGateEnv(ctx.config, homeScratch, { platform: req.scratchHomePlatform });
  const attemptEnv = (be: string) =>
    homeScratch ? scratchHomeSessionEnv(sessionEnv!, homeScratch, be, { platform: req.scratchHomePlatform }) : sessionEnv;
  // A gate may run after an earlier attempt's session released the scratch: get it back first.
  const gateEnvNow = () => {
    if (homeScratch) ensureScratch(homeScratch);
    return gateEnv;
  };
  let ranHome: ScratchHomeReport | undefined;

  // Parity context the real roles inject (cheap reads; improves single-shot fidelity).
  const memoryCfg = normalizeMemoryConfig(ctx.config.memory);
  const memory = memorySection(
    memoryCfg.retrieval === "relevant"
      ? renderLearnings(selectLearnings(await readRecords(ctx.paths), { paths: req.relevantPaths, tokenBudget: RELEVANT_TOKEN_BUDGET }))
      : await readMemory(ctx.paths)
  );
  const conventions = roleKind === "generator" || roleKind === "reviewer" ? await conventionsBlock(ctx, workspace) : "";

  // Prior-round critiques (contract-evaluator re-critique / contract-generator revision) — read
  // RUNNER-side, labeled by round. Throws on a bad path / wrong role kind before any backend call.
  const priorCritiqueBlock = await resolvePriorCritiqueBlock(req);
  // For a contract-GENERATOR revision, the revision-delta instruction + critiques lead the WHOLE
  // task — ahead of the brief AND the contract — so the model reads "revise per these critiques"
  // before the brief it is revising against. Every OTHER role (contract-evaluator included) keeps
  // the block in its mid-task position (after the brief, ahead of the contract), byte-for-byte.
  const revisionLead = roleKind === "contract-generator" ? priorCritiqueBlock : "";
  const midCritiqueBlock = roleKind === "contract-generator" ? "" : priorCritiqueBlock;
  // Prior accepted blockings (evaluator re-grade) — read RUNNER-side, inlined AHEAD of the contract
  // text. Throws on a bad path / wrong role kind before any backend call.
  const priorBlockingBlock = await resolvePriorBlockingBlock(req);
  // Generator report (evaluator only, F2) — read RUNNER-side, holdout-scrubbed, inlined AHEAD of the
  // contract text under a generator-report label. Throws on a bad path / wrong role kind before any
  // backend call. "" when no reportPath was supplied.
  const reportBlock = await resolveReportBlock(req, holdoutText);
  // Harness evidence: the runner runs the gates (a failing one once more; tracked files changed while
  // they ran are put back only in a linked worktree, else left as they are) in THIS workspace — after
  // dep provisioning above
  // (so they can run) and the fail-closed input reads (so a rejected request spends nothing), and
  // before the integrity snapshot and the session, so its test caches/writes are part of the baseline
  // the integrity guard compares against and are never attributed to the evaluator. The
  // `harnessEvidence` seam computes it here, eagerly; otherwise it is computed LAZILY, right before
  // the first attempt that resolves to `evidence` (see the fallback loop).
  let evidence: HarnessEvidence | undefined;
  // `baselineFailingGates` target: the wrapper-threaded SOURCE dir on a `--worktree` run, else here.
  const failingGateBase =
    evaluator && req.baselineFailingGates
      ? (req.failingGateBaseline ?? (req.evalBaseRef ? { sourceDir: workspace, evalBaseRef: req.evalBaseRef } : undefined))
      : undefined;
  let failingGateBlock: string | undefined;
  const computeEvidence = async (): Promise<HarnessEvidence> => {
    const token = `${stampFromDate(new Date())}-${randomUUID().slice(0, 8)}`;
    const env = gateEnvNow();
    return prepareHarnessEvidence(ctx, workspace, contract, ctx.paths.roleRunEvidenceFile(roleKind, token), req.harnessEvidenceDeps, { ...suiteOpts, ...(env ? { env } : {}) });
  };
  if (req.harnessEvidence && evaluator && !inspectRun) evidence = await computeEvidence();
  const contractBlock = contract.trim() ? `\nAGREED CONTRACT (satisfy/grade against THIS):\n---\n${contract.trim()}\n---\n` : "";
  const environment =
    roleKind === "generator" ? (await environmentNotesSection(ctx.paths)) + simulatorTaskBlock(req.simulator, simulatorEnvKey(ctx.config)) : "";
  // Extra inputs (any role): runner-read, labelled, fenced reference data ahead of the contract. Read
  // and checked by `runRole`; re-read here only for a caller that reached this path another way.
  const extraBlock = renderExtraInputs(req.extraInputsRead ?? readExtraInputs(ctx, roleKind, req.extraInputs, req.holdoutPath));
  // Conductor evidence (evaluator only, fk-unrun): the conductor's own command logs, holdout-scrubbed
  // like the report, under a label saying the conductor — not the harness — produced them.
  const conductorEvidence = evaluator && hasConductorEvidence(req)
    ? (req.conductorEvidenceRead ?? readConductorEvidence(ctx, req.conductorEvidence, req.holdoutPath))
    : [];
  const conductorBlock = renderConductorEvidence(conductorEvidence, req.conductorEvidenceCommit, (t) =>
    holdoutLines(holdoutText).length ? redactHoldout(t, holdoutText) : t
  );
  let task = `${revisionLead}${brief.trim()}\n${environment}${provenanceBlock}${midCritiqueBlock}${priorBlockingBlock}${reportBlock}${extraBlock}${conductorBlock}${contractBlock}${conventions}${memory}`;
  if (evaluator) {
    task += holdoutSection(holdoutText); // injected ONLY here; the evidence block is added per attempt
  } else {
    // Throws BEFORE any backend call if the brief/contract leak the holdout — but with a
    // SANITIZED message (the raw assertion includes a holdout snippet; don't surface it).
    try {
      assertNoHoldoutLeak(roleKind, task, holdoutText);
    } catch {
      throw new Error(`Holdout content detected in the ${roleKind} brief/contract — remove it; holdout is evaluator-only.`);
    }
  }

  // Forbid roles never get the holdout/.sparra scope granted as readable; the evaluator
  // (allowed to see holdout) keeps the full scope. This shrinks the off-disk read residual
  // (esp. on Codex, which ignores the deny-hook below).
  const readDirs = buildReadDirs(ctx, workspace, { excludeHoldoutScope: !evaluator });

  // Guard: Claude-side permission/hooks. A role can ALWAYS read its own workspace + granted
  // read dirs (auto-approved in-hook, mode-independent), so a writer never silently starves
  // on denied reads. For forbid roles the holdout-read block is folded in as an extra DENY
  // decider — it runs BEFORE the read allow in the same hook, so a holdout/.sparra read still
  // loses even though in-scope reads are granted.
  const readScopes = [workspace, ...(readDirs ?? [])];
  const extraDeny = evaluator ? [] : [makeHoldoutReadDecider(ctx, workspace, req.holdoutPath)];
  // Every refusal this guard makes is RECORDED, so a role that was starved of an input is reported
  // as such (`degraded` + `deniedInputs`) instead of leaving the conductor to discover it from prose
  // rounds later — a denied role does not stop, it reconstructs and emits a confident artifact.
  const denials: GuardDenial[] = [];
  const onDeny = (d: GuardDenial) => {
    if (denials.length < 50) denials.push(d);
  };
  // The agreed contract's verify lines join a SELF-VERIFYING writer's allow-hook — the same enabling
  // condition `scopedWriterGuard` applies — only through `contractVerifyAllowList`'s closed rule (a
  // program the operator configured in build.verifyCommands). Refused lines are named before the spend.
  const writerVerifyOn = spec.guard === "writer" && Boolean(ctx.store.data.build.branch || req.allowVerify || onLinkedWorktree);
  const contractVerify =
    writerVerifyOn && contract.trim() && ctx.config.build.verifyCommands.length
      ? contractVerifyAllowList(
          extractVerifyEntries(contract, { root: workspace, gates: ctx.config.build.verifyCommands }).commands,
          ctx.config.build.verifyCommands,
          ctx.config.permission.denyBashContains
        )
      : undefined;
  if (contractVerify?.refused.length) {
    warn(
      `role-run-${roleKind}: ${contractVerify.refused.length} contract verify line(s) NOT auto-approved for self-verify — ` +
        `${contractVerify.refused.map((r) => `\`${r.command}\` (${r.reason})`).join("; ")}. ` +
        `Add the program to build.verifyCommands, or expect those gates to hit the permission wall.`
    );
  }
  const guard: Guard =
    spec.guard === "writer"
      ? scopedWriterGuard(ctx, [workspace], {
          format: true,
          verify: true,
          verifyInPlace: req.allowVerify,
          onWorktreeBoundary: onLinkedWorktree,
          contractVerifyCommands: contractVerify?.accepted,
          // Plain `git add` / `git commit` auto-approved ONLY for a generator that came through
          // `unitWorktree` AND sits on a real linked worktree — never `build.branch`, never in place.
          unitWorktreeGit: roleKind === "generator" && req.viaUnitWorktree === true && onLinkedWorktree,
          readScopes,
          extraDeny,
          onDeny,
        })
      : spec.guard === "evaluator"
        ? evaluatorGuard(ctx, { readScopes, extraDeny, onDeny })
        : roleKind === "contract-evaluator"
          ? contractEvaluatorGuard(
              ctx,
              onLinkedWorktree && getBackend(role.backend).capabilities.hooks ? ctx.config.build.verifyCommands : [],
              { readScopes, extraDeny, onDeny }
            )
        : readOnlyGuard(ctx, { readScopes, extraDeny, onDeny });

  // Reduced-surface, not closed: if a forbid role's readable scope (its cwd or a granted
  // dir) still contains a PRESENT holdout AND it runs on a hooks-ignoring backend (Codex),
  // the on-disk read can't be denied — warn loudly. The prompt-wall + verdict redaction
  // remain the guarantees; we do NOT hard-refuse (that would break legitimate in-place runs).
  // Judged PER ATTEMPT on the attempt's ACTUAL backend (`warnIfHoldoutReachable` in the fallback
  // loop below): a Claude role that falls back to Codex loses the deny-hook mid-run and must warn
  // exactly like a directly requested Codex role.
  const holdoutReachable = (() => {
    if (evaluator) return false;
    const holdoutFiles = [req.holdoutPath, ctx.paths.holdout, ctx.paths.frozenHoldout]
      .filter((p): p is string => Boolean(p) && exists(p as string))
      .map((p) => path.resolve(p));
    const scopes = [path.resolve(workspace), ...(readDirs ?? []).map((d) => path.resolve(d))];
    const within = (child: string, parent: string) => {
      const rel = path.relative(parent, child);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    };
    return holdoutFiles.some((f) => scopes.some((s) => within(f, s)));
  })();
  const warnIfHoldoutReachable = (be: string) => {
    if (!holdoutReachable || getBackend(be).capabilities.hooks) return;
    warn(
      `role-run-${roleKind}: holdout is reachable on disk for this ${be === "codex" ? "Codex" : be} (hooks-ignoring) role — ` +
        `the .sparra read-scope exclusion can't cover the cwd-resident holdout, and ${be === "codex" ? "Codex" : be} ignores the deny-hook. ` +
        `The prompt-wall (assertNoHoldoutLeak) + verdict redaction are the only guarantees here.`
    );
  };

  // Unique trace dir so repeated role runs don't overwrite each other. Evaluator traces
  // contain holdout by design (the evaluator is allowed to see it) — they live in a
  // role-run subdir; the conductor reads verdicts, not evaluator traces.
  const traceDir = req.traceDir ?? defaultRoleRunTraceDir(ctx, roleKind);

  // Snapshot the artifact surface before an exercise that may write (Codex workspace-write); the
  // source-integrity guard reverts + reports any artifact mutation the evaluator makes below.
  // Re-baselined after a LAZY evidence bundle (in the fallback loop), so the bundle's own writes are
  // never integrity violations; `earlierMutations` keeps what an earlier attempt wrote (reverted).
  let snap = exerciseScratch ? snapshotArtifact(workspace, integrityDeps) : undefined;
  const earlierMutations: string[] = [];

  // For a WRITER role, snapshot the CONTENT of every file dirty at run start, so we can detect a
  // generator that made no real change (the permission-starved / blocked no-progress case) and
  // surface a distinct signal instead of a silent FAIL. Path-set membership alone is a false
  // signal on continuation/fix rounds — the workspace is already dirty, so a real edit to an
  // already-changed file doesn't grow the set. Per-file content comparison catches it. The
  // snapshot is bounded to git-reported changed files; clean untouched files are never read.
  const isWriter = spec.guard === "writer";
  const listChanges = req.changedFilesFn ?? changedFiles;
  const hashFile = req.hashFileFn ?? fileContentHash;
  const writerBefore = isWriter ? new Map(listChanges(workspace).map((p) => [p, hashFile(p)])) : undefined;
  const headOf = req.headFn ?? ((w: string) => revParse(w, "HEAD"));
  const committedFiles = req.committedFilesFn ?? diffNames;
  const headBefore = isWriter ? headOf(workspace) : null;

  // Backend-agnostic request shared across attempts. Backend-specific fields (backend/model/effort/
  // baseUrl/apiKey/resume/traceSeq) are filled per attempt in the fallback loop below.
  const commonReq = {
    role: `role-run-${roleKind}`,
    prompt: task,
    systemPrompt: system,
    cwd: workspace,
    additionalDirectories: readDirs,
    tools: spec.tools,
    env: sessionEnv,
    skills: skillsForRole(ctx, spec.skillsName),
    // Backend-agnostic safety intent so Codex sandboxes correctly (it ignores Claude hooks):
    // only the generator may write; every other role is read-only. A write role's native-sandbox
    // scope comes from the role config, gated to a git worktree/branch boundary for full access.
    ...(spec.guard === "writer"
      ? {
          writeScope: [workspace],
          // Full access is bound to THIS writer's workspace being a linked worktree (git ground
          // truth), never to persisted `build.branch` — probed only when full access is requested.
          sandbox: gateSandbox({
            requested: role.sandbox,
            isolated: role.sandbox === "danger-full-access" && isIsolatedWorkspace(workspace),
            roleLabel: `role-run-${roleKind}`,
          }),
        }
      : {
          readOnly: true,
          ...(exerciseScratch ? { exerciseScratch: true } : {}),
          // Picks WHICH relaxed mode the scratch carve-out grants (see `codexSandboxMode`); omitted
          // for workspace-write so the default request shape is unchanged.
          ...(exerciseMode === "danger-full-access" ? { sandbox: "danger-full-access" as const } : {}),
        }),
    // NB: the exercise `mcpServers`/`allowedTools` are NOT attached here — they're gated per attempt
    // on the attempt backend's `inProcessMcp` capability (a fallback may switch backends), so a
    // no-in-process-MCP backend (Codex) never gets a server that would be silently dropped.
    ...guard,
    // Per-call override (--max-turns); else the per-session default.
    maxTurns: req.maxTurns ?? ctx.config.build.maxTurnsPerSession,
    // Per-call override (nullish-coalesce so a supplied `0` = unlimited survives); else the per-item cap.
    maxBudgetUsd: req.maxBudgetUsd ?? ctx.config.build.maxBudgetUsdPerItem,
    traceDir,
    // Run-level idle stop (`build.idleTimeoutMinutes`, floored above the verify timeout).
    idleTimeoutMs: idleTimeoutMs(ctx.config.build),
  };

  // Auto-fallback on a provider limit (or an empty completion classified as one) — mirror the
  // build loop's per-role `fallback`, so an interactive run_role doesn't dead-end on a limited
  // backend. Try the chain in order, skipping a fallback whose backend already hit a limit. An
  // `auth` limit is the exception: it stops the chain (see `authFailure` below).
  const chain: RoleConfig[] = [];
  for (let r: RoleConfig | undefined = role; r; r = r.fallback) chain.push(r);
  const limitedBackends = new Set<string>();
  // Real content changes for a writer, via the SAME writerBefore snapshot machinery as the
  // no-progress probe (no second git-scan path). A file counts iff its CURRENT content differs
  // from its pre-run snapshot: a newly-changed/created file (absent from the snapshot) counts, a
  // file dirty-at-start-but-untouched does NOT, and a file rewritten to its snapshot bytes does
  // NOT. Content is read ONLY for the union of the before/after changed sets — clean untouched
  // files (in neither set) are never hashed. Recomputed after the final attempt below.
  const countNewChanges = (): number => {
    if (!writerBefore) return 0;
    const changed = new Set<string>();
    // Paths that entered git's dirty set DURING the run (in `after`, absent from the pre-run
    // snapshot) definitely changed — a file can't become dirty/untracked without diverging from
    // its committed state — so they count without a content read.
    for (const p of listChanges(workspace)) if (!writerBefore.has(p)) changed.add(p);
    // Paths dirty at run START need a CONTENT comparison against their snapshot: still-dirty-but-
    // edited counts, dirty-but-untouched does NOT, and a rewrite back to the snapshot bytes does
    // NOT. Only this pre-run set is hashed here — clean untouched files are never read.
    for (const [p, before] of writerBefore) if (before !== hashFile(p)) changed.add(p);
    // A writer that COMMITTED its work leaves a clean tree: count the files its new commits touched
    // too, or a generator that made commits is misreported as "changed no files" (noProgress).
    const headAfter = headBefore ? headOf(workspace) : null;
    if (headBefore && headAfter && headAfter !== headBefore) {
      for (const p of committedFiles(workspace, headBefore) ?? []) changed.add(p);
    }
    return changed.size;
  };
  let res!: RunResult;
  let ranRole: RoleConfig = role;
  let ranMode: EvaluatorModeResolution | undefined; // the evaluator mode the FINAL attempt ran in
  // At most once per role-run, on the first OS-sandboxed judge attempt that EXERCISES — surfaced in
  // `errors` and the verdict header as well as the log.
  let appleWarning: string | undefined;
  const judgeApple = isSandboxedJudge(roleKind) && !inspectRun && detectJudgeStack(workspace).apple;
  for (let i = 0; i < chain.length; i++) {
    const attempt = chain[i]!;
    const be = attempt.backend ?? "claude";
    if (i > 0 && limitedBackends.has(be)) continue; // a fallback on an already-limited backend can't help
    ranRole = attempt;
    warnIfHoldoutReachable(be);
    // Backend-aware exercise wiring for THIS attempt (a fallback may switch backends): attach the
    // in-process exercise server + tools ONLY when the attempt backend can HOST it; on a backend
    // without inProcessMcp (Codex) the server would be silently dropped, so we attach nothing and
    // hand the evaluator native-runner guidance instead. Recomputed per attempt so a Claude→Codex
    // (or Codex→Claude) fallback gets the right tools + guidance, never a statically-chosen one.
    const attemptInProcessMcp = getBackend(be).capabilities.inProcessMcp;
    // The evaluator mode for THIS attempt (`auto` re-resolves on the attempt's backend).
    const attemptMode = requestedMode
      ? resolveEvaluatorMode({
          requested: requestedMode,
          inProcessMcp: attemptInProcessMcp,
          mechanism: ctx.config.exercise.mechanism,
          evidenceCommandCount,
          osSandbox: getBackend(be).capabilities.sandbox,
          exerciseSandbox: exerciseMode,
          apple: judgeApple,
          rejectedVerifyLines: evidencePlan?.rejected,
          verifySectionMissing: evidencePlan?.missingSection,
        })
      : undefined;
    ranMode = attemptMode;
    // Judged on THIS attempt's effective mode (an `auto` that picked `evidence` runs no gate in the
    // sandbox); the contract-evaluator has no mode and always exercises.
    if (isSandboxedJudge(roleKind) && !inspectRun && !appleWarning) {
      appleWarning = appleSandboxWarning({
        hasOsSandbox: getBackend(be).capabilities.sandbox,
        mode: exerciseMode,
        apple: judgeApple,
        mechanism: ctx.config.exercise.mechanism,
        refused: !!refusal,
        roleLabel: `role-run-${roleKind}`,
        evaluatorMode: attemptMode?.effective,
      });
      if (appleWarning) warn(appleWarning);
    }
    if (attemptMode?.effective === "evidence" && !evidence) {
      // LAZY bundle, at most once, before the first `evidence` attempt. With the integrity guard
      // armed, an earlier attempt's artifact writes are reverted + kept as violations FIRST, then the
      // baseline is re-taken after the bundle so its own writes never count against the judge.
      if (snap) earlierMutations.push(...enforceArtifactIntegrity(workspace, snap, integrityDeps));
      evidence = await computeEvidence();
      if (snap) snap = snapshotArtifact(workspace, integrityDeps);
    }
    const showEvidence = Boolean(evidence && (attemptMode?.effective === "evidence" || req.harnessEvidence));
    // `baselineFailingGates`: rerun the bundle's failing gates at the base ref ONCE, the first time
    // the bundle is shown (runner-side, throwaway worktree — the judge's sandbox is untouched).
    if (showEvidence && failingGateBase && failingGateBlock === undefined) {
      failingGateBlock = await failingGateBaselineBlock(
        ctx, evidence!.bundle, failingGateBase.sourceDir, failingGateBase.evalBaseRef,
        req.baselineCommandDeps ?? defaultVerifiedBaselineDeps, gateEnvNow() ?? (req.simulator ? mergedBuildEnv(ctx.config) : undefined)
      );
    }
    const attemptEvidence = showEvidence ? `\n${evidence!.block}${failingGateBlock ?? ""}` : "";
    const attemptSystem = exerciser
      ? await roleSystemPrompt(
          ctx,
          roleKind,
          attemptInProcessMcp ? exerciser.guidance : nativeRunnerGuidance(exerciser.guidance),
          req.allowVerify,
          attemptInProcessMcp,
          onLinkedWorktree, // U-2: same boundary signal for per-attempt re-assembly
          holdoutText,
          attemptMode?.effective,
          req.existingTestCommand
        )
      : system;
    // KNOWN-limits block for a JUDGE on THIS attempt's backend (skipped for non-judge roles). A
    // no-OS-sandbox Claude backend gets no sandbox-policy rows but still receives the KNOWN RUNNER
    // LIMITS note (the vitest worker/reporter-RPC CPU-saturation flake). Recomputed per attempt so a
    // Claude→Codex fallback additionally gets the sandbox-policy rows and a Codex→Claude fallback drops
    // them. Tells a sandboxed judge unix-domain-socket LISTEN is policy-denied even with a writable
    // scratch TMPDIR → UN-RUN, not FAIL.
    const attemptTask = isSandboxedJudge(roleKind)
      ? task +
        attemptEvidence +
        judgeCapabilityNotesText({
          backendId: be,
          hasOsSandbox: getBackend(be).capabilities.sandbox,
          sandboxMode: exerciseMode,
          scratchEnabled: exerciseScratch,
          workspaceDir: workspace,
        }) +
        // A hooks-capable contract-evaluator on the isolated-worktree boundary has the verify-Bash
        // allow-hook wired (see the `contractEvaluatorGuard` call above) — told, not inferred, so the
        // judge exercises the configured commands instead of defaulting to UN-RUN like the read-only
        // in-place case. Recomputed per attempt so a Claude→Codex fallback (no hooks) drops the note.
        (roleKind === "contract-evaluator" && onLinkedWorktree && getBackend(be).capabilities.hooks
          ? contractEvaluatorVerifyNoteText(ctx.config.build.verifyCommands)
          : "")
      : task;
    const runAttempt = (seqOffset: number) =>
      run({
        ...commonReq,
        prompt: attemptTask,
        systemPrompt: attemptSystem,
        ...(exerciser && attemptInProcessMcp && attemptMode?.effective !== "inspect"
          ? { allowedTools: exerciser.allowedTools, mcpServers: exerciser.mcpServers }
          : {}),
        backend: attempt.backend,
        model: attempt.model,
        effort: attempt.effort,
        baseUrl: attempt.baseUrl,
        apiKey: attempt.apiKey,
        resume: resumeFor(be),
        traceSeq: (req.traceSeq ?? 1) + i + seqOffset,
        ...(homeScratch ? { env: attemptEnv(be) } : {}),
      });
    // Recorded per attempt, so a fallback reports the backend that actually ran.
    if (homeScratch) ranHome = scratchHomeReport(be);
    res = await runAttempt(0);
    // Never started (pre-spend refusal): no idle retry, no fallback — surfaced as `sessionNotStarted` below.
    if (res.sessionNotStarted) break;
    // An idle stop is infrastructure, not the role's answer. A READ-ONLY role is safe to re-run once
    // (it changed nothing); a writer never is (it may have half-landed work a re-run would clobber).
    if (res.idleTimeout && !isWriter) {
      warn(`role-run-${roleKind}: ${be}/${attempt.model} went idle for ${res.idleTimeout.minutes} min — retrying once (read-only role).`);
      res = await runAttempt(chain.length);
    }
    if (res.idleTimeout) break; // infrastructure stop: no fallback, surfaced as `idleTimeout` below
    if (!res.limitHit) break; // a real (non-limit) result — done, even if it's a failure
    // An expired/missing login doesn't fix itself, and running the next model in the chain (often
    // another family) would hide it behind a different `backend`/`model` in the result. STOP and
    // surface it as `authFailure` — rate/usage/session limits still fall back below.
    if (res.limitHit.kind === "auth") {
      warn(`role-run-${roleKind}: ${be}/${attempt.model} failed authentication — NOT falling back; ${authRemediationHint(be)}.`);
      break;
    }
    // A WRITER's empty completion (the backend's EXPLICIT marker, not re-inferred from
    // tokens/text) whose files DID change means the work LANDED and only the report failed to
    // emit — a fallback generator would clobber it. STOP the chain; classification below clears
    // the ec's limitHit and surfaces `emptyCompletion` instead. A genuine limit, or an ec with
    // zero changed files (nothing ran), still falls back as before.
    if (isWriter && res.emptyCompletion && countNewChanges() > 0) {
      warn(
        `role-run-${roleKind}: ${be}/${attempt.model} returned an empty completion but files DID change — ` +
          `work landed; NOT falling back (a second writer would clobber it).`
      );
      break;
    }
    limitedBackends.add(be);
    const next = chain.slice(i + 1).find((f) => !limitedBackends.has(f.backend ?? "claude"));
    warn(
      `role-run-${roleKind}: ${be}/${attempt.model} hit a ${res.limitHit.kind} limit (or empty completion)` +
        (next ? ` — falling back to ${next.backend ?? "claude"}/${next.model}.` : " — no usable fallback left; surfacing the limit.")
    );
  }

  // A re-ask below resumes the session that ran: same env as its attempt (scratch home included).
  if (homeScratch) commonReq.env = attemptEnv(ranRole.backend ?? "claude");
  // guardPaths: the after-snapshot, once the session (and every gate before it) is done.
  let guardChanges = req.guardWatch?.finish() ?? [];

  // The writer change-set probe runs REGARDLESS of how the run ended — `filesChanged` is always
  // populated for a writer, so the conductor can tell "empty but work landed" from "empty and
  // nothing happened" on every branch (limit, turn cap, budget death, clean).
  const filesChanged = isWriter && writerBefore ? countNewChanges() : undefined;
  const emptyText = !res.resultText.trim();
  // THIS run's spend vs the session's running total. A backend that reports a RESUMED session's
  // usage cumulatively (Claude) would otherwise make a $1.58 resume of a $13.48 session read as
  // $15.06 against this call's cap; the prior total comes from the runner's own session ledger.
  const ranBackend = ranRole.backend ?? "claude";
  const sessionLedger = sessionCostLedgerPath(ctx.paths);
  const cumulativeOnResume = getBackend(ranBackend).capabilities.cumulativeUsageOnResume === true;
  const resumedId = resumeFor(ranBackend);
  const priorSession = resumedId ? readSessionTotals(sessionLedger, ranBackend, resumedId) : undefined;
  if (resumedId && cumulativeOnResume && !priorSession) {
    warn(
      `role-run-${roleKind}: resumed session ${resumedId} has no recorded prior total, so costUsd/tokens may include its earlier runs.`
    );
  }
  let spend = splitResumedSpend({ costUsd: costUsdOrZero(res.costUsd), tokens: res.tokens }, priorSession, cumulativeOnResume);
  // A one-shot re-ask below RESUMES this same session, so its reported usage gets the same split
  // against the session total as it stands now.
  const accrueReask = (retry: RunResult, into: RoleRunResult): UsageTotals => {
    const split = splitResumedSpend({ costUsd: costUsdOrZero(retry.costUsd), tokens: retry.tokens ?? 0 }, spend.session, cumulativeOnResume);
    spend = { run: { costUsd: spend.run.costUsd + split.run.costUsd, tokens: spend.run.tokens + split.run.tokens }, session: split.session };
    into.costUsd = spend.run.costUsd;
    into.tokens = spend.run.tokens;
    return split.run;
  };
  const costUsd = spend.run.costUsd;
  const effectiveUsdCap = req.maxBudgetUsd ?? ctx.config.build.maxBudgetUsdPerItem;
  if (effectiveUsdCap > 0 && costUsd <= 0) {
    const tokenBound =
      ctx.config.build.maxTokensPerItem > 0
        ? `build.maxTokensPerItem (${ctx.config.build.maxTokensPerItem} tokens)`
        : "no token cap configured (build.maxTokensPerItem=0)";
    warn(
      `role-run-${roleKind}: USD cap $${effectiveUsdCap} cannot bind because reported cost was zero or unknown; effective token bound: ${tokenBound}.`
    );
  }

  // Fallback-provenance: populate when ranRole differs from the requested `role` in backend or model.
  const requestedBackend = role.backend ?? "claude";
  const actualBackend = ranRole.backend ?? "claude";
  const didFallback = actualBackend !== requestedBackend || ranRole.model !== role.model;
  const fallbackFrom: RoleRunResult["fallbackFrom"] = didFallback
    ? { backend: requestedBackend, model: role.model }
    : undefined;

  // Same-model-grade signal: compare the evaluator's ACTUAL post-fallback identity against the
  // supplied generator baseline using the same backendKey equality as the U-6 independence guard.
  const backendKeyFn = (b?: string) => b ?? "claude";
  let sameModelGrade: boolean | undefined;
  if (req.crossModelBaseline !== undefined) {
    const evalBackend = backendKeyFn(ranRole.backend);
    const baseBackend = backendKeyFn(req.crossModelBaseline.backend);
    sameModelGrade = evalBackend === baseBackend && ranRole.model === req.crossModelBaseline.model;
  }
  if (failingGateBase && failingGateBlock === undefined) {
    res.errors = [
      ...res.errors,
      `baselineFailingGates had no effect: it reruns failing harness-evidence gates, so it needs the evaluator in \`evidence\` mode ` +
        `(effective mode was "${ranMode?.effective ?? "unknown"}"). Pass evaluatorMode: "evidence", or use baselineCommand.`,
    ];
  }

  const result: RoleRunResult = {
    ok: res.ok,
    roleKind,
    backend: ranRole.backend ?? "claude",
    model: ranRole.model,
    // A WRITER keeps its real report when the session yielded several result texts (a background
    // shell's notification opens a later turn whose one-line reply used to replace it). Every other
    // role keeps the LAST text, so a later verdict/critique still wins over an earlier one.
    resultText: isWriter ? selectReportText(res.resultTexts, res.resultText) : res.resultText,
    traceDir,
    sessionId: res.sessionId,
    costUsd,
    tokens: spend.run.tokens,
    errors: res.errors,
    // Preserved telemetry (never suppressed by classification): the writer change count and the
    // our-own-budget-cap stop (the conductor resumes via `sessionId` on a budget death).
    filesChanged,
    hitBudget: res.hitBudget ? true : undefined,
    endReason: sessionEndReason(res, holdoutText),
    // Fallback provenance: present when the run fell back to a different backend/model than requested.
    fallbackFrom,
    // Same-model-grade signal: present (true/false) when crossModelBaseline was supplied.
    sameModelGrade,
    // Verify-gate advisory: set when the contract gates on commands but self-verify is off.
    // Surfaced here so the MCP payload and the conductor both see it without reading logs.
    verifyGateWarning: gateWarn ?? undefined,
    // F1: informational brief-remap neutralization count — present only when > 0 (a worktree remap
    // that neutralized a .sparra prose reference); absent for an in-place run / no-.sparra brief.
    remapCount: remapCount > 0 ? remapCount : undefined,
    ...(contractVerify?.refused.length ? { verifyAllowRefused: contractVerify.refused } : {}),
    // The bundle is this result's evidence only when the FINAL attempt graded from it (or the seam).
    ...(evidence?.evidencePath && (ranMode?.effective === "evidence" || req.harnessEvidence) ? { evidencePath: evidence.evidencePath } : {}),
    // Same gate minus the path: a bundle whose write failed still graded the attempt, so its count
    // (and the no-gate errors below) must still reach the conductor.
    ...(evidence && (ranMode?.effective === "evidence" || req.harnessEvidence) ? { gatesObserved: evidence.bundle.gatesObserved } : {}),
    ...(ranMode ? { evaluatorMode: ranMode } : {}),
    // Inputs the guard refused this role (see `degraded`). Only READ tools count: a refused write or
    // Bash mutation is the guard doing its job, not an input the role was starved of.
    ...deniedInputSummary(denials),
    // fk-contract: the hash of the contract text a generator was given (ledger only), and a loop
    // evaluator's grade-time drift (computed before the session). Absent otherwise.
    ...(roleKind === "generator" && contract.trim() ? { contractReadHash: contractHashOf(contract) } : {}),
    ...(gradeDrift ? { contractDrift: gradeDrift } : {}),
  };
  // The Swift/Xcode exercise-sandbox warning reaches the conductor, not just the log (once, even
  // across a fallback chain — it is computed at most once above).
  if (appleWarning && !result.errors.includes(appleWarning)) result.errors = [...result.errors, appleWarning];
  // scratchHome is never silently ignored: the outcome of the attempt that ran, and a plain line
  // when only the runner's own commands were isolated. Guard changes are reported, never acted on.
  if (ranHome) {
    result.scratchHome = ranHome;
    const line = scratchHomeGatesOnlyError(ranHome.backend);
    if (ranHome.session === "gates-only" && !result.errors.includes(line)) result.errors = [...result.errors, line];
  }
  if (guardChanges.length) {
    result.guardedPathChanges = guardChanges;
    warn(`role-run-${roleKind}: ${guardedPathsWarning(guardChanges)}`);
  }
  // Evidence that observed NO gate is loud: a `status: blocked` bundle alone read like any other
  // grade, while every contracted command had been refused or skipped. The fix is in the contract.
  if (result.gatesObserved === 0 && evidence) {
    const lines = noGateErrors(evidence.bundle).filter((l) => !result.errors.includes(l));
    if (lines.length) {
      result.errors = [...result.errors, ...lines];
      warn(`role-run-${roleKind}: ${lines[0]}`);
    }
  }
  // Same gate as `gatesObserved`: the bundle that graded this result. Its timeouts (naming the
  // command, the limit and build.verifyTimeoutSeconds) and gate-dirtied files reach the conductor.
  const gradedEvidence = evidence && (ranMode?.effective === "evidence" || req.harnessEvidence) ? evidence : undefined;
  if (gradedEvidence) {
    const lines = evidenceWarnings(gradedEvidence.bundle).filter((l) => !result.errors.includes(l));
    if (lines.length) {
      result.errors = [...result.errors, ...lines];
      for (const l of lines) warn(`role-run-${roleKind}: ${l}`);
    }
  }
  if (res.limitHit?.kind === "auth") {
    // The chain stopped on this attempt (see the fallback loop): name whose login failed + the fix.
    const hint = authRemediationHint(ranBackend);
    result.ok = false;
    result.authFailure = { backend: ranBackend, model: ranRole.model, hint };
    const msg = `role-run-${roleKind}: ${ranBackend}/${ranRole.model ?? "?"} failed authentication (no fallback attempted): ${hint}.`;
    if (!result.errors.includes(msg)) result.errors = [...result.errors, msg];
  }
  if (result.degraded) {
    // Loud on the way out: the artifact below was produced WITHOUT an input the role asked for.
    warn(
      `role-run-${roleKind}: DEGRADED — ${result.deniedInputs!.length} read(s) refused by the guard, so this ` +
        `artifact was produced without input the role went looking for: ` +
        `${result.deniedInputs!.map((d) => `${d.tool} ${d.target}`).join("; ")}. Check the brief's paths and the ` +
        `role's read scope before treating the output as a considered answer.`
    );
  }

  // Checked FIRST: the backend refused to start the session at all (`sessionNotStarted`, pre-spend).
  // Its reason may itself mention ENOENT (a missing CLI), which the launch check below would
  // misreport as a missing workspace — so it short-circuits before that, the classification, the
  // re-asks, verdict parsing and artifact persistence. `errors` already carries the reason.
  if (res.sessionNotStarted) {
    result.ok = false;
    result.sessionNotStarted = { kind: res.sessionNotStarted.kind, reason: res.sessionNotStarted.reason };
    if (!result.errors.includes(res.sessionNotStarted.reason)) result.errors = [...result.errors, res.sessionNotStarted.reason];
    warn(`role-run-${roleKind}: session was not started (${res.sessionNotStarted.reason}) — INFRASTRUCTURE, not a verdict; fix the cause and re-run.`);
    return result;
  }

  // Infra ≠ verdict: a LAUNCH-time ENOENT (the backend died before ANY model output because the
  // workspace/cwd did not exist) is an ENVIRONMENT failure, not a graded artifact failure. Surface
  // it as an infra-shaped result (errors + NO verdict) — even for the evaluator, which otherwise
  // forces a synthetic weightedTotal-0 "no verdict parsed" FAIL — so the conductor can tell
  // "re-run, environment broken" from "artifact failed". Short-circuits BEFORE the classification
  // matrix, the report/verdict re-asks (a dead session can't be resumed), and verdict parsing.
  // Tightly scoped via `isLaunchEnoent`: only the no-output ENOENT shape reroutes here.
  if (isLaunchEnoent(res)) {
    result.ok = false;
    const msg =
      `role-run-${roleKind}: the backend died at launch — the workspace/cwd did not exist (ENOENT / os error 2), ` +
      `producing no model output. This is an INFRASTRUCTURE failure, NOT a graded verdict; re-run with a valid workspace.`;
    if (!result.errors.includes(msg)) result.errors = [...result.errors, msg];
    warn(msg);
    return result; // NO verdict — the conductor distinguishes infra from a real artifact failure.
  }

  // Infra ≠ verdict, same short-circuit: the idle watchdog stopped the session (after one retry for
  // a read-only role). No classification flag, no re-ask, no verdict parse, no verdict file.
  if (res.idleTimeout) {
    result.ok = false;
    if (holdoutText) result.resultText = redactHoldout(result.resultText, holdoutText); // a judge's partial reply
    result.idleTimeout = boundIdleTimeout(res.idleTimeout, holdoutText ? (s) => redactHoldout(s, holdoutText) : undefined);
    const msg =
      `role-run-${roleKind}: stopped after ${res.idleTimeout.minutes} min with no backend activity` +
      `${isWriter ? "" : " (retried once)"} — an INFRASTRUCTURE stop, NOT a verdict or a limit. ` +
      `Check what the role was running (idleTimeout.lastCommand), then re-run${isWriter ? " or resume the session" : ""}.`;
    if (!result.errors.includes(msg)) result.errors = [...result.errors, msg];
    warn(msg);
    return result;
  }

  // Classification — a strict top-down matrix, FIRST match wins; at most ONE of the flags
  // (limitHit / hitMaxTurns / emptyCompletion / noProgress) is set. An empty completion is
  // identified ONLY by the backend's explicit `res.emptyCompletion` marker — never re-inferred
  // from tokens/text, which a genuine limit can also exhibit.
  if (res.limitHit && !res.emptyCompletion) {
    // 1. A GENUINE provider limit — stays, and suppresses a co-occurring turn cap (the limit is
    //    the real reason the run stopped; existing precedence).
    result.limitHit = res.limitHit;
  } else if (res.hitMaxTurns) {
    // 2. Turn cap with no genuine limit — "unfinished", not "wrong": the conductor resumes.
    result.hitMaxTurns = true;
  } else if ((res.emptyCompletion || res.hitBudget) && emptyText && (filesChanged ?? 0) > 0) {
    // 3. Empty completion OR budget death, but the writer's files DID change — the work LANDED;
    //    only the report failed to emit. An ec's limitHit is CLEARED (this is not "nothing ran").
    result.emptyCompletion = true;
    const msg =
      `role-run-${roleKind}: run ended without a usable report (${res.emptyCompletion ? "empty completion" : "budget cap"}) ` +
      `but ${filesChanged} file(s) changed — the work LANDED. Resume the session (sessionId=${res.sessionId}) to re-emit ` +
      `the report, or accept the landed work; do NOT re-run or treat as a FAIL.`;
    if (!result.errors.includes(msg)) result.errors = [...result.errors, msg];
    warn(msg);
  } else if (res.emptyCompletion) {
    // 4. Empty completion with NO changed files — nothing ran; keep the limit classification
    //    (retry/fall back), NOT noProgress (the brief was never really attempted).
    result.limitHit = res.limitHit;
  } else if (res.hitBudget) {
    // 5. Budget death with no landed work — no classification flag; the `hitBudget` telemetry
    //    (already set above) + `sessionId` are the resume signal.
  } else if (isWriter && writerBefore && (filesChanged ?? 0) === 0) {
    // 6. A CLEAN run (no limit/cap/budget) where the writer changed no files — the
    //    permission-starved / blocked-brief signature. The conductor treats this like `limitHit`:
    //    investigate the brief/permissions, don't feed back as a FAIL.
    result.noProgress = true;
    const msg =
      `role-run-${roleKind}: writer changed no files — likely blocked reads/Bash or an unactionable brief, ` +
      `not a behavioral failure. Check the brief is actionable and the workspace is readable; re-run.`;
    if (!result.errors.includes(msg)) result.errors = [...result.errors, msg];
    warn(msg);
  }
  // 7. Normal success — no classification flag.

  // One-shot report re-ask (build.jsonReask) — the interactive analogue of generate.ts's re-ask.
  // Two cap-death shapes forfeit the report while the work LANDED (filesChanged>0), and both are a
  // REPORT problem, not a work problem, so we resume the SAME session ONCE, tightly capped, to
  // re-emit only the final report block:
  //   (a) a branch-3 empty-completion / budget-cap death (empty result text), and
  //   (b) a branch-2 TURN-CAP death whose partial reply carries no parseable completion report —
  //       empty text, prose with no JSON, or incidental/wrong-shape JSON (`hasCompletionReport`
  //       is the robust, un-gameable test; a properly-shaped report is NOT re-asked).
  // Gated to OUR-OWN-cap deaths (neither carries `res.limitHit`): a session already under a provider
  // limit (the Codex empty-completion promotes to one, and the fallback chain deliberately STOPPED
  // on it) can't be resumed usefully, so it's left to the conductor exactly as today. On a usable
  // reply the report surfaces and `emptyCompletion` clears while `hitMaxTurns` STAYS true — the cap
  // telemetry (hitBudget/hitMaxTurns + the recorded notes) stays truthful, so the summary still says
  // the cap hit and the report came from a re-ask; on a failed/disabled re-ask, today's behavior
  // stands (flags surface, the conductor decides). Never fires without landed work and never more
  // than once (no loop).
  //   (c) a CLEAN end (`ok`, no cap) with landed work whose selected text has no report shape —
  //       "You asked me to stop…", "waiting for go": the work is done and the report never came.
  //       Same resume, same tight cap; only a REPORT-shaped reply counts as recovered here.
  // Whatever the shape, a writer still without a report afterwards (or with the re-ask off) is
  // flagged `reportMissing` with an `errors` line — never a silent prose "report".
  const landedNoReport = isWriter && (filesChanged ?? 0) > 0 && !hasCompletionReport(result.resultText);
  const turnCapNoReport = result.hitMaxTurns === true && landedNoReport;
  const cleanNoReport = landedNoReport && res.ok && !res.hitMaxTurns && !res.hitBudget && !res.emptyCompletion && !res.limitHit;
  // The last text the session actually produced (a re-ask's reply replaces it) — `awaitingUser` reads it.
  let finalText = res.resultText;
  if ((result.emptyCompletion || turnCapNoReport || cleanNoReport) && !res.limitHit && ctx.config.build.jsonReask) {
    const reaskBudget = reaskBudgetUsd(costUsd, effectiveUsdCap);
    const retry = await run({
      ...commonReq,
      backend: ranRole.backend,
      model: ranRole.model,
      effort: ranRole.effort,
      baseUrl: ranRole.baseUrl,
      apiKey: ranRole.apiKey,
      traceSeq: (req.traceSeq ?? 1) + chain.length,
      ...reportReaskOverrides({
        role: `role-run-${roleKind}-reask`,
        sessionId: res.sessionId,
        tightCap: { maxBudgetUsd: reaskBudget },
      }),
    });
    const reaskSpend = accrueReask(retry, result);
    if (retry.resultText.trim()) finalText = retry.resultText;
    const retryText = selectReportText(retry.resultTexts, retry.resultText);
    const usable = retry.resultText.trim() && !retry.emptyCompletion && !retry.limitHit && (!cleanNoReport || hasCompletionReport(retryText));
    if (usable) {
      // The report was recovered — surface it and clear the empty-report flag, but KEEP the cap
      // telemetry (hitBudget, hitMaxTurns, filesChanged) so the summary still records that a cap was
      // hit and the report came from a re-ask. `hitMaxTurns` is deliberately left set on the turn-cap
      // path: recovery never launders a capped run as complete.
      // Every recovery path takes the SELECTED text: the re-ask session can itself end on a late reply.
      result.resultText = isWriter ? retryText : retry.resultText;
      result.emptyCompletion = undefined;
      const recovered = cleanNoReport
        ? `role-run-${roleKind}: recovered the final report via a one-shot re-ask (build.jsonReask) — the run ended ` +
          `cleanly with ${filesChanged} changed file(s) but no completion report.` +
          reaskOverageNote(reaskSpend.costUsd, reaskBudget, effectiveUsdCap)
        : `role-run-${roleKind}: recovered the final report via a one-shot re-ask (build.jsonReask) after the cap — ` +
          `the cap telemetry above still stands.` +
          reaskOverageNote(reaskSpend.costUsd, reaskBudget, effectiveUsdCap);
      if (!result.errors.includes(recovered)) result.errors = [...result.errors, recovered];
      info(recovered);
    }
  }
  if ((result.emptyCompletion || turnCapNoReport || cleanNoReport) && !res.limitHit && !hasCompletionReport(result.resultText)) {
    result.reportMissing = true;
    const msg =
      `role-run-${roleKind}: completion report missing — ${filesChanged} file(s) changed but the run ended without a ` +
      `report-shaped reply (${ctx.config.build.jsonReask ? "the one report re-ask did not produce one" : "build.jsonReask is off"}). ` +
      `The work landed: resume the session (sessionId=${result.sessionId}) for the report, or read the diff; do NOT re-run.`;
    if (!result.errors.includes(msg)) result.errors = [...result.errors, msg];
    warn(msg);
  }
  if (endsAwaitingUser(finalText)) {
    result.awaitingUser = true;
    const msg = `role-run-${roleKind}: the final reply ends by asking or waiting for the user — nobody answers a headless role.`;
    if (!result.errors.includes(msg)) result.errors = [...result.errors, msg];
  }
  // A limit-stopped run carries its exact resume, so a conductor never has to dig out the session id
  // and compose the flags by hand.
  const resumeHint = resumeHintFor(result.limitHit, result.sessionId, result.backend);
  if (resumeHint) result.resumeHint = resumeHint;

  // One-shot VERDICT re-ask (build.jsonReask) — the interactive EVALUATOR analogue of the writer
  // re-ask above and of generate.ts's report re-ask (shared `jsonReask.ts` mechanics, no forked
  // prompt). An evaluator killed by OUR OWN budget cap or turn cap (never a provider limit) whose
  // partial reply carries NO verdict-shaped JSON forfeited its verdict — a REPORT problem, not a
  // grading problem — so resume the SAME session ONCE, tightly capped (1 turn) + text-only, to
  // re-emit only the JSON verdict block. The gate mirrors the generator rule exactly:
  //   • evaluator role AND (`res.hitBudget` OR `res.hitMaxTurns`) — our-own-cap death, and
  //   • `!res.limitHit` — a provider-limited session can't be resumed usefully (left to the
  //     conductor, exactly as the writer path and evaluate.ts leave a limited reply), and
  //   • `!hasVerdictShape(res.resultText)` — an already-parseable verdict (even under a cap) is
  //     kept as-is; only incidental/wrong-shape/absent JSON triggers recovery (not "any JSON").
  // Cap telemetry is NEVER laundered: `hitBudget`/`hitMaxTurns` (set by the classification matrix
  // above) STAY set on recovery — only the recovered verdict text surfaces (the evaluator branch
  // below re-parses `result.resultText`). A failed/disabled re-ask leaves today's forced-fail
  // "no verdict parsed" verdict for the conductor to decide a full re-eval. Fires at most once.
  const evaluatorCapNoVerdict =
    evaluator && (res.hitBudget === true || res.hitMaxTurns === true) && !res.limitHit && !hasVerdictShape(res.resultText);
  if (evaluatorCapNoVerdict && ctx.config.build.jsonReask) {
    const reaskBudget = reaskBudgetUsd(costUsd, effectiveUsdCap);
    const retry = await run({
      ...commonReq,
      backend: ranRole.backend,
      model: ranRole.model,
      effort: ranRole.effort,
      baseUrl: ranRole.baseUrl,
      apiKey: ranRole.apiKey,
      traceSeq: (req.traceSeq ?? 1) + chain.length,
      ...reportReaskOverrides({
        role: `role-run-${roleKind}-reask`,
        sessionId: res.sessionId,
        tightCap: { maxBudgetUsd: reaskBudget },
        prompt: VERDICT_REASK_PROMPT,
      }),
    });
    const reaskSpend = accrueReask(retry, result);
    // Recover ONLY on a usable, verdict-shaped reply (never a limited retry). The recovered text
    // flows through the evaluator branch's `parseVerdict(result.resultText, …)` below, so the
    // recovered scores/verdict surface in `result.verdict`/`verdictPath`/`--out`. The cap flags are
    // deliberately left untouched — recovery never launders a capped run as complete.
    if (retry.resultText.trim() && !retry.limitHit && hasVerdictShape(retry.resultText)) {
      result.resultText = retry.resultText;
      const recovered =
        `role-run-${roleKind}: recovered the JSON verdict via a one-shot re-ask (build.jsonReask) after the cap — ` +
        `the cap telemetry above still stands.` +
        reaskOverageNote(reaskSpend.costUsd, reaskBudget, effectiveUsdCap);
      if (!result.errors.includes(recovered)) result.errors = [...result.errors, recovered];
      info(recovered);
    }
  }

  // The verdict re-ask resumed the session after the first comparison: compare again, so a change it
  // made is reported too (the before-snapshot is unchanged, so this is the whole run).
  if (evaluatorCapNoVerdict && req.guardWatch) {
    guardChanges = req.guardWatch.finish();
    if (guardChanges.length) result.guardedPathChanges = guardChanges;
    else delete result.guardedPathChanges;
  }

  // Spend telemetry, once every session call of this run (re-asks included) has been accrued: the
  // session's running total goes to the ledger so a later resume can subtract it, a resumed run also
  // reports that total, and the cap check reads THIS run's spend only.
  recordSessionTotals(sessionLedger, { backend: ranBackend, sessionId: result.sessionId, ...spend.session });
  if (resumedId) {
    result.sessionCostUsd = spend.session.costUsd;
    result.sessionTokens = spend.session.tokens;
  }
  if (budgetExceeded(effectiveUsdCap, result.costUsd)) result.budgetExceeded = true;

  // Source-integrity guard for ANY scratch-enabled judge (evaluator OR contract-evaluator running
  // under workspace-write): detect + REVERT any write to the tracked artifact surface the judge made
  // during its exercise/verify probe, and report the mutated paths. Computed ONCE here so both the
  // evaluator (verdict-forcing) and the contract-evaluator (error-reporting) branches share it.
  const mutatedArtifacts = [
    ...new Set([...earlierMutations, ...(snap ? enforceArtifactIntegrity(workspace, snap, integrityDeps) : [])]),
  ].sort();

  // Fail-safe persistence: a write that throws (ENOSPC, EACCES…) after minutes of model work must
  // not lose the outcome. It becomes ONE `errors` entry naming the artifact, path and code; the path
  // field stays unset (never a path to a file that wasn't written) and the run still returns.
  const writeArtifact = req.writeTextFn ?? writeText;
  const persist = async (artifact: string, file: string, content: string): Promise<boolean> => {
    try {
      await writeArtifact(file, redactLeaseSecrets(content)); // never a Touchstone lease handle on disk
      return true;
    } catch (e) {
      const msg = writeFailureNote(roleKind, artifact, file, e);
      if (!result.errors.includes(msg)) result.errors = [...result.errors, msg];
      warn(msg);
      return false;
    }
  };

  if (evaluator) {
    // Redact any holdout the evaluator quoted, so it can't reach the conductor via
    // the returned verdict or the `--out` file (the evaluator may cite holdout in
    // evidence/blocking/notes — it's allowed to see it; the conductor is not).
    // The harness — not the model's self-report — decides whether run_command/http_request
    // verifications actually ran; override feeds the pass gate above and the pivot/build branches.
    // `result.resultText` (not raw `res.resultText`) so a verdict recovered by the cap-death re-ask
    // above is what gets parsed; identical to `res.resultText` when no re-ask recovered anything.
    // An `evidence`-mode final attempt graded from the harness-run bundle: ITS status overrides both
    // the model's self-report and anything the exerciser observed.
    const bundleStatus = ranMode?.effective === "evidence" ? evidence?.bundle.status : undefined;
    const { verdict: parsedVerdict, modelVerdict } = parseVerdictDecision(
      ctx,
      result.resultText,
      bundleStatus ?? exerciser?.exerciseStatus(),
      ranMode?.effective,
      conductorEvidence.length > 0
    );
    // U3: build the durable retirement records from the UN-redacted contradictions — holdoutId is a
    // content hash of the ORIGINAL holdout text (must be computed before redaction), while the
    // clause/reason are holdout-redacted for the conductor-facing file/header.
    const retiredRecords: RetiredHoldout[] = (parsedVerdict.holdoutContradictions ?? []).map((c) => ({
      holdoutId: holdoutId(c.holdout),
      contractClause: redactHoldout(c.contractClause, holdoutText),
      reason: redactHoldout(c.reason, holdoutText),
    }));
    const verdict = redactVerdict(parsedVerdict, holdoutText);
    // If the evaluator mutated the artifact surface, FORCE the verdict to fail (a verdict from an
    // evaluator that edited the code it grades cannot be trusted). The write was already reverted.
    if (mutatedArtifacts.length) {
      verdict.verdict = "fail";
      verdict.blocking.unshift(
        `Integrity violation: the evaluator ${integrityWriteClause(mutatedArtifacts, "during exercise")}. Verdict cannot be trusted.`
      );
      warn(`Integrity violation for role-run-${roleKind}: evaluator ${integrityWriteClause(mutatedArtifacts)}.`);
    }
    // Unfinished test gate — the SAME rule `evaluateItem` applies: an `evidence` final attempt whose
    // contract test command never ran to an exit code (no other observed run covering it) can't pass.
    const unfinished = ranMode?.effective === "evidence" ? unfinishedTestGates(evidence?.bundle) : [];
    if (unfinished.length && verdict.verdict === "pass") {
      verdict.verdict = "fail";
      verdict.blocking.push(`Unfinished test gate: ${unfinished.join("; ")} — the contract's test gate never ran to an exit code, so the bundle can't support a pass.`);
      warn(`role-run-${roleKind}: pass demoted to fail — unfinished test gate ${unfinished[0]}.`);
    }
    // A submodule entry (`<path> (submodule …)`) is counted apart from the artifact files.
    const integritySplit = splitIntegrityEntries(mutatedArtifacts);
    // Why a fail is a fail — from the same decision inputs, over the REDACTED ids.
    const reason = failReason({
      verdict: verdict.verdict,
      modelVerdict,
      weightedTotal: verdict.weightedTotal,
      threshold: ctx.config.rubric.passThreshold,
      exerciseStatus: verdict.exerciseStatus,
      assertionCount: verdict.assertions.length,
      unrunAssertionIds: verdict.unrunAssertionIds,
      maxUnrunFraction: maxUnrunFractionOf(ctx),
      integrityViolations: integritySplit.files.length,
      integritySubmodules: integritySplit.submodules.length,
      holdoutText,
      evaluatorMode: ranMode?.effective,
      unfinishedTestGates: unfinished,
      ...(verdict.conductorEvidenceAssertionIds ? { conductorEvidenceCount: verdict.conductorEvidenceAssertionIds.length } : {}),
    });
    if (reason) verdict.failReason = reason;
    // Append a same-model-grade note to the verdict notes when the cross-model gate collapsed.
    if (sameModelGrade === true) {
      verdict.notes = (verdict.notes ? verdict.notes + "\n\n" : "") +
        "⚠️ same-model grade — not cross-model: the evaluator's actual post-fallback identity matches the generator's baseline.";
    }
    result.verdict = verdict;
    result.ok = res.ok && verdict.verdict === "pass";
    // Pass `ranRole` (the actual grader) — NOT the requested `role` — so the header names who
    // actually graded. When a fallback occurred, append a note naming the requested identity.
    const header = renderInteractiveVerdict(
      roleKind, ranRole, verdict, ctx.config.rubric.passThreshold, fallbackFrom, retiredRecords, result.evidencePath, result.evaluatorMode, appleWarning,
      gradedEvidence ? evidenceWarnings(gradedEvidence.bundle) : [], result.contractDrift,
      // A failed or flaky harness gate neither cancels the lift nor hides beside it: it is named here.
      conductorEvidence.length
        ? { files: conductorEvidence.map((c) => c.label), failedGates: failedOrFlakyGates(gradedEvidence?.bundle, holdoutText) }
        : undefined
    );
    // Auto-persist the redacted verdict to a UNIQUELY-named file under .sparra/verdicts/ — always,
    // without the caller passing `out` — so an interactive/loop cycle leaves evaluator-side evidence
    // for `sparra reflect` (whose bundle excludes the holdout-bearing evaluator traces). The token
    // (timestamp + random suffix) keeps two role-runs grading the same item — even across process
    // restarts — from clobbering each other. The redacted raw output is appended in a details block;
    // it too is holdout-scrubbed (`safeRaw`), so NO section carries verbatim holdout. `writeText`
    // creates the dir lazily, so a config-less run (no .sparra/config.yaml) doesn't break.
    const token = `${stampFromDate(new Date())}-${randomUUID().slice(0, 8)}`;
    const verdictPath = ctx.paths.roleRunVerdictFile(roleKind, token);
    // Unsafe (index-replaced) ids are scrubbed from the raw output too, not just the parsed verdict.
    const safeRaw = redactRawAssertionIds(holdoutLines(holdoutText).length ? redactHoldout(result.resultText, holdoutText) : result.resultText);
    // The returned verdict is the same redacted one the file would hold, written or not.
    if (await persist("verdict", verdictPath, `${header}${renderGuardedPathsSection(guardChanges)}\n---\n\n<details><summary>raw evaluator output</summary>\n\n${safeRaw}\n\n</details>\n`)) {
      result.verdictPath = verdictPath;
    }
    if (req.out) {
      // `out` is a SEPARATE, caller-chosen destination — byte-identical to today (header only, no raw
      // block) — and distinct from the auto-persisted `verdictPath` above.
      if (await persist("--out", req.out, header)) result.outPath = req.out;
    }
  } else {
    // A non-evaluator scratch-enabled judge (the contract-evaluator on an isolated checkout) has no
    // verdict, but the same integrity boundary applies: if it wrote the artifact surface during a
    // verify probe under workspace-write, the write is already reverted — report it and FAIL the run
    // (a critique from a role that edited the code it critiques cannot be trusted).
    if (mutatedArtifacts.length) {
      result.ok = false;
      const msg =
        `Integrity violation: role-run-${roleKind} ${integrityWriteClause(mutatedArtifacts, "during its verify probe")}. ` +
        `A scratch-enabled judge may write ONLY gitignored build/test scratch, never the tracked source.`;
      if (!result.errors.includes(msg)) result.errors = [...result.errors, msg];
      warn(msg);
    }
    // Runner-owned CRITIQUE persistence (contract-evaluator): the critique exists ONLY in the
    // returned `resultText` — the trace records the inlined prompt and short progress notes, not the
    // critique body — so without this a round-1 critique is gone the moment the worker's context is,
    // and `priorCritiquePaths` (which takes PATHS) cannot thread it into round 2. That is the loop
    // this harness documents, so the runner leaves the file rather than requiring every caller to
    // remember `out`. Same runner-owned pattern as the evaluator's auto-persisted verdict and the
    // contract-generator's contract; uniquely named, so concurrent runs never clobber each other.
    if (roleKind === "contract-evaluator") {
      const critique = normalizeOutCapture(result.resultText).text.trim();
      // Static verify lint (T2): the agreement is decided HERE, once, so no surface re-derives it
      // from `resultText`. An agreement over verify lines the harness executor would refuse is void —
      // the same rule the build loop's verify-probe applies, minus the spawn.
      const lint = lintVerifyCommands(contract, ctx.config.build.verifyCommands, { root: workspace });
      const agreement = parseContractAgreement(result.resultText);
      const downgraded = lint.length > 0 && agreement.status !== "rejected";
      result.contractAgreement = downgraded ? { status: "rejected", caveats: [] } : agreement;
      if (lint.length) result.verifyLint = lint;
      if (critique) {
        const token = `${stampFromDate(new Date())}-${randomUUID().slice(0, 8)}`;
        const critiquePath = ctx.paths.roleRunCritiqueFile(roleKind, token);
        // Holdout-free by construction (a forbid role never sees it); redacted anyway, for the same
        // reason the verdict path is — defense in depth costs nothing when there is nothing to strip.
        const safe = holdoutLines(holdoutText).length ? redactHoldout(critique, holdoutText) : critique;
        if (await persist("critique", critiquePath, `${downgraded ? `${safe}\n\n${verifyLintNote(lint)}` : safe}\n`)) {
          result.critiquePath = critiquePath;
        }
      }
      if (downgraded) warn(`role-run-${roleKind}: agreement downgraded to rejected — ${lint.length} verify line(s) the harness executor would refuse.`);
      // A critique that MENTIONS the marker yet parsed as rejected gets its line quoted back: a
      // refused mention ("I would write CONTRACT: AGREED if…") is then explained, not silent.
      const mention = contractMarkerMention(result.resultText);
      if (mention) result.contractMarkerWarning = holdoutLines(holdoutText).length ? redactHoldout(mention, holdoutText) : mention;
    }
    // Runner-owned REVIEW and GENERATOR-REPORT persistence, the same pattern as the critique: the
    // reviewer's findings and the generator's report otherwise exist only in `resultText` (and a
    // possibly truncated trace), so the runner leaves a uniquely-named file and returns its path. The
    // report is what a loop evaluator is defaulted to (`reportPath`, via the ledger). Both roles are
    // forbid roles (holdout-free by construction); redacted anyway — defense in depth.
    if (roleKind === "reviewer" || roleKind === "generator") {
      const text = (isWriter ? normalizeReportCapture(result.resultText) : normalizeOutCapture(result.resultText).text).trim();
      if (text) {
        const token = `${stampFromDate(new Date())}-${randomUUID().slice(0, 8)}`;
        const safe = holdoutLines(holdoutText).length ? redactHoldout(text, holdoutText) : text;
        if (roleKind === "reviewer") {
          const reviewPath = ctx.paths.roleRunReviewFile(roleKind, token);
          if (await persist("review", reviewPath, `${safe}\n`)) result.reviewPath = reviewPath;
        } else {
          const generatorReportPath = ctx.paths.roleRunGeneratorReportFile(roleKind, token);
          if (await persist("generator report", generatorReportPath, `${safe}\n`)) result.generatorReportPath = generatorReportPath;
        }
      }
    }
    if (req.out) {
      // `result.resultText` (not the raw `res.resultText`) so a report recovered by the cap-death
      // re-ask above is what lands in the --out file; identical to `res.resultText` otherwise.
      const outText = isWriter ? normalizeReportCapture(result.resultText) : normalizeOutCapture(result.resultText).text;
      if (await persist("--out", req.out, outText)) result.outPath = req.out;
    }

    // Runner-owned contract persistence (contract-generator): the role runs READ-ONLY, so it cannot
    // write its produced contract itself — the RUNNER persists it to the requested `contractPath`, the
    // SAME runner-owned pattern as the evaluator's auto-persisted verdict above. A fresh round CREATES
    // the file; a revision round REPLACES the older contract pre-populated at the path (existence
    // alone is insufficient — we overwrite with the newly produced text). A run that ends with NO
    // extractable contract AND no file at the path is a LOUD failure (ok:false + an error naming the
    // path), never a silent success. The persisted path is reported via the existing `outPath` field.
    if (roleKind === "contract-generator" && req.contractPath) {
      const produced = normalizeOutCapture(result.resultText).text.trim();
      // Persist ONLY a real contract from a clean run. A usage limit, a cap death or a refusal ends
      // with its own message as the result text; writing that over the file destroyed the prior
      // round's draft. `looksLikeContract` is the shape check.
      const cleanRun = result.ok && !result.limitHit && !result.hitMaxTurns && !res.hitBudget && !res.refused;
      const usable = cleanRun && looksLikeContract(produced);
      if (usable) {
        // Only the contract-EVALUATOR can agree. A drafter that signs its own draft `CONTRACT: AGREED`
        // was read as agreement downstream, so the trailing marker line(s) are stripped before the
        // write and reported; a marker quoted inside the contract body is left untouched.
        const signed = stripTrailingAgreementMarker(produced);
        if (signed.stripped) {
          result.selfAgreementStripped = true;
          const msg =
            `contract-generator ended its draft with a self-applied agreement marker — stripped it before persisting ${req.contractPath}. ` +
            `Only the contract-evaluator can agree; run it to get a real verdict.`;
          if (!result.errors.includes(msg)) result.errors = [...result.errors, msg];
          warn(msg);
        }
        if (await persist("contract", req.contractPath, `${signed.text}\n`)) result.outPath = req.contractPath;
        // Static verify lint over the text just persisted: advisory for the drafter (still ok) —
        // the contract-evaluator run is where an agreement over these lines is downgraded.
        const lint = lintVerifyCommands(signed.text, ctx.config.build.verifyCommands, { root: workspace });
        if (lint.length) {
          result.verifyLint = lint;
          const msg =
            `verify lint: ${lint.length} "I will verify by" line(s) the harness executor would refuse (see verifyLint) — ` +
            `an agreement over them will be downgraded to rejected. Use single, allowlisted commands.`;
          if (!result.errors.includes(msg)) result.errors = [...result.errors, msg];
          warn(msg);
        }
      } else if (exists(req.contractPath)) {
        // The role produced nothing usable, but a contract already exists on disk (e.g. the prior
        // round's draft) — keep it untouched and report the path.
        result.outPath = req.contractPath;
        if (produced && !usable) {
          const msg =
            `contract-generator output was not a usable contract (${cleanRun ? "no heading or assertions" : "the run did not end cleanly"}); ` +
            `${req.contractPath} was left unchanged.`;
          if (!result.errors.includes(msg)) result.errors = [...result.errors, msg];
          warn(msg);
        }
      } else {
        result.ok = false;
        const msg =
          `contract-generator produced no usable contract and no file exists at ${req.contractPath} — ` +
          `refusing to report a silent success (nothing was persisted).`;
        if (!result.errors.includes(msg)) result.errors = [...result.errors, msg];
        warn(msg);
      }
    }
  }

  return result;
}
