import { autoProbeCtx, type Ctx } from "../context.ts";
import { parseEvaluatorMode, parseExerciseMechanism } from "../config.ts";
import { runRole, validateEvalProvenance, validateBaselineCommand, validateBaselineFailingGates, validateEvaluatorMode, validateReportPath, validateAddendum, validateExistingTestCommand, validateRoleInputs, type RoleKind, type RoleRunRequest, type RoleRunResult } from "../build/roleRun.ts";
import { validateConductorEvidenceFlags } from "../build/roleInputs.ts";
import { removeUnitWorktree } from "../build/unitWorktree.ts";
import { validateEvaluatorHomeOptions } from "../build/scratchHome.ts";
import { contractDriftLine, validateLoopRef } from "../loopLedger.ts";
import { buildRunRolePayload } from "../mcp/runRoleServer.ts";
import { buildPromptDriftNote } from "../prompts.ts";
import { banner, detail, err, info, ok, warn } from "../util/log.ts";

const VALID_KINDS: RoleKind[] = ["generator", "contract-generator", "contract-evaluator", "evaluator", "reviewer"];

/**
 * `sparra role run` — run a single Sparra role once on a chosen backend, with the
 * holdout wall enforced by the runner. The scriptable/headless form of the seam
 * (the MCP `run_role` tool is the interactive surface). Holdout is passed by PATH;
 * the runner is the only thing that reads it, and only for the evaluator.
 */
export async function cmdRoleRun(
  ctx: Ctx,
  flags: Record<string, string | boolean | string[]>,
  runRoleFn: typeof runRole = runRole,
  autoProbe: typeof autoProbeCtx = autoProbeCtx,
  payloadBuilder: typeof buildRunRolePayload = buildRunRolePayload
): Promise<void> {
  const json = flags.json === true;
  const jsonOut = process.stdout.write.bind(process.stdout);
  const normalOut = process.stdout.write;
  if (json) {
    // Preserve one parseable stdout object even when nested runner/backend code logs progress.
    process.stdout.write = ((chunk: unknown, enc?: unknown, cb?: unknown) =>
      (process.stderr.write as (...a: unknown[]) => boolean)(chunk, enc, cb)) as typeof process.stdout.write;
  }
  let res: RoleRunResult | undefined;
  let jsonPayload: ReturnType<typeof buildRunRolePayload> | undefined;
  try {
    res = await runRoleCommand(ctx, flags, runRoleFn, autoProbe);
    if (json && res) {
      // Same builder as the MCP handler (CODEBASE_MAP §7): the two `promptDrift` notes can't drift.
      const drift = await buildPromptDriftNote(ctx.paths);
      jsonPayload = payloadBuilder(res, ctx.config.rubric.passThreshold, drift);
    }
  } finally {
    if (json) process.stdout.write = normalOut;
  }
  if (jsonPayload) jsonOut(`${JSON.stringify(jsonPayload)}\n`);
}

/** The CLI's `session ended:` line: the backend's end reasons, the refused-call count, and each
 *  refused call named as `tool: input` (from `endReason.permissionDenied`). Pure, for tests. */
export function formatSessionEnded(e: NonNullable<RoleRunResult["endReason"]>): string {
  const refused = e.permissionDenied?.length ? ` [${e.permissionDenied.map((d) => `${d.tool}: ${d.input}`).join("; ")}]` : "";
  return `session ended: ${[
    e.terminalReason && `terminal_reason=${e.terminalReason}`,
    e.stopReason && `stop_reason=${e.stopReason}`,
    e.refused && "refused",
    e.permissionDenials &&
      `${e.permissionDenials} tool call(s) refused by the permission layer (a report saying "the user stopped/rejected" means these — nobody stopped the session)${refused}`,
  ]
    .filter(Boolean)
    .join(", ")}`;
}

async function runRoleCommand(
  ctx: Ctx,
  flags: Record<string, string | boolean | string[]>,
  runRoleFn: typeof runRole,
  autoProbe: typeof autoProbeCtx
): Promise<RoleRunResult | undefined> {
  banner("sparra role run");
  let req: RoleRunRequest;
  try {
    req = validateRoleRunFlags(ctx, flags);
  } catch (e) {
    err((e as Error).message);
    process.exitCode = 1;
    return;
  }
  const kind = req.roleKind;
  try {
    // Extra inputs + the unreadable-.sparra-mention scan read files, so they run here, before the probe.
    await validateRoleInputs(req);
  } catch (e) {
    err((e as Error).message);
    process.exitCode = 1;
    return;
  }
  await autoProbe(ctx);

  info(`role=${kind} backend=${req.backend ?? ctx.config.roles[specKey(kind)]?.backend ?? "claude"} workspace=${req.workspace ?? ctx.root}`);
  let res;
  try {
    res = await runRoleFn(req);
  } catch (e) {
    // A thrown error here is most often the holdout wall firing — that's a feature.
    err((e as Error).message);
    process.exitCode = 1;
    return;
  }

  if (res.verdict) {
    const v = res.verdict;
    (v.verdict === "pass" ? ok : warn)(`verdict: ${v.verdict} (${v.weightedTotal}/${ctx.config.rubric.passThreshold}); ${v.blocking.length} blocking`);
  }
  // The persistent per-unit generator worktree (U-W) — surface WHERE the WIP lives so the caller
  // can reuse it next round or tear it down (`role rm-worktree --name <n>`) on accept/abandon.
  if (res.unitWorktree)
    detail(
      `unit worktree "${res.unitWorktree.name}": ${res.unitWorktree.dir} (branch ${res.unitWorktree.branch}${res.unitWorktree.created ? ", created" : ", reused"})`
    );
  // The auto-persisted redacted verdict (evaluator) — surfaced separately from a caller `--out`.
  if (res.verdictPath) detail(`verdict persisted: ${res.verdictPath}`);
  if (res.outPath) detail(`wrote: ${res.outPath}`);
  if (res.critiquePath) detail(`critique persisted: ${res.critiquePath}`);
  if (res.reviewPath) detail(`review persisted: ${res.reviewPath}`);
  if (res.generatorReportPath) detail(`generator report persisted: ${res.generatorReportPath}`);
  if (res.reportPathSource) detail(`generator report source: ${res.reportPathSource}`);
  const lifted = res.verdict?.conductorEvidenceAssertionIds;
  if (lifted) detail(`conductor evidence: ${lifted.length ? lifted.map((id) => `#${id}`).join(", ") : "none"} graded from the conductor's logs`);
  if (res.configPath) detail(`config: ${res.configPath}`);
  if (res.workspaceConfigPath) warn(`workspace config NOT applied: ${res.workspaceConfigPath}`);
  if (res.priorCritiqueHint)
    detail(`priorCritiqueHint: ${res.priorCritiqueHint.note} ${res.priorCritiqueHint.priorCritiquePaths.map((p) => `--prior-critique ${p}`).join(" ")}`);
  if (res.contractDrift) warn(`contractDrift: ${contractDriftLine(res.contractDrift)}`);
  if (res.verifyAllowRefused?.length)
    warn(`verifyAllowRefused: ${res.verifyAllowRefused.map((r) => `\`${r.command}\` (${r.reason})`).join("; ")}`);
  if (res.scratchHome) detail(`scratchHome: session ${res.scratchHome.session}, gates ${res.scratchHome.gates} (${res.scratchHome.backend})`);
  if (res.guardedPathChanges?.length)
    warn(`guardedPathChanges: ${res.guardedPathChanges.map((c) => `${c.path} (${c.change})`).join(", ")} — reported only, nothing reverted`);
  if (res.errors.length) warn(`errors: ${res.errors.join("; ")}`);
  // Not-a-fail signals — the same names/meanings as the MCP payload, so a scripted conductor
  // reading CLI output gets the identical resume-or-accept guidance.
  if (res.filesChanged !== undefined) detail(`filesChanged: ${res.filesChanged}`);
  if (res.remapCount) detail(`remapCount: ${res.remapCount} (.sparra brief reference(s) neutralized; code spans preserved)`);
  if (res.emptyCompletion)
    warn(`emptyCompletion: true — work LANDED (${res.filesChanged ?? 0} file(s) changed) but the report failed to emit; resume sessionId=${res.sessionId} or accept the landed work — NOT a behavioral fail`);
  if (res.endReason) detail(formatSessionEnded(res.endReason));
  if (res.verifyLint?.length)
    warn(`verifyLint: ${res.verifyLint.length} verify line(s) the harness executor would refuse — ${res.verifyLint.map((l) => `\`${l.command}\``).join(", ")}`);
  if (res.authFailure)
    warn(`authFailure: ${res.authFailure.backend}/${res.authFailure.model ?? "?"} — ${res.authFailure.hint} (no fallback was attempted)`);
  if (res.hitBudget) warn(`hitBudget: true — stopped on the per-call budget cap; resume sessionId=${res.sessionId} (backend=${res.backend})`);
  if (res.budgetExceeded) warn(`budgetExceeded: true — this run's own spend reached the per-call budget cap`);
  (res.ok ? ok : warn)(
    `role-run ${res.ok ? "ok" : "not ok"} — ${res.tokens} tokens` +
      (res.costUsd ? `, $${res.costUsd.toFixed(3)}` : "") +
      (res.sessionCostUsd ? ` (resumed session total $${res.sessionCostUsd.toFixed(3)})` : "")
  );
  return res;
}

/**
 * `sparra role rm-worktree --name <n> [--force]` — WIP-safe teardown of a persistent per-unit
 * generator worktree (U-W). Refuses a dirty tree / unmerged branch unless `--force`; an unknown
 * name lists the known ones. Delegates to `removeUnitWorktree` (the same logic the MCP tool uses).
 */
export async function cmdRoleRemoveWorktree(
  ctx: Ctx,
  flags: Record<string, string | boolean | string[]>,
  removeFn: typeof removeUnitWorktree = removeUnitWorktree
): Promise<void> {
  banner("sparra role rm-worktree");
  const name = typeof flags.name === "string" ? (flags.name as string) : "";
  if (!name) {
    err("provide the worktree name: --name <name>");
    process.exitCode = 1;
    return;
  }
  const res = await removeFn(ctx, name, { force: flags.force === true });
  if (res.ok) ok(res.message);
  else {
    warn(res.message);
    process.exitCode = 1;
  }
}

/**
 * The PURE pre-model validation prefix of a `role run` invocation — the ONE source of truth shared by
 * `cmdRoleRun` (the real CLI path) and the test-only argv-acceptance seam (`test/helpers/argvAcceptance`).
 * Given already-parsed `flags`, it enforces exactly what `cmdRoleRun` enforces BEFORE any live SDK
 * probe / model call: a valid `--kind`, the brief-required-unless-evaluator rule, then
 * `validateEvalProvenance` + `validateBaselineCommand` on the mapped request. THROWS on the first
 * violation (message identical to the CLI's surfaced error); returns the `RoleRunRequest` on success.
 * No session, no tokens, no subprocess, no FS writes — only the same reads the validators already do.
 */
export function validateRoleRunFlags(
  ctx: Ctx,
  flags: Record<string, string | boolean | string[]>
): RoleRunRequest {
  const kind = String(flags.kind ?? flags.role ?? "") as RoleKind;
  if (!VALID_KINDS.includes(kind)) {
    throw new Error(`--kind must be one of: ${VALID_KINDS.join(", ")}`);
  }
  const briefText = typeof flags["brief-text"] === "string" ? (flags["brief-text"] as string) : undefined;
  const briefPath = typeof flags.brief === "string" ? (flags.brief as string) : undefined;
  // The evaluator can grade a WIP tree with a default brief; other roles need one.
  if (!briefText && !briefPath && kind !== "evaluator") {
    throw new Error('provide a brief: --brief <file> or --brief-text "…"');
  }
  const req = roleRequestFromFlags(ctx, kind, flags, { briefText, briefPath });
  // `--prior-critique` is meaningful ONLY for the two negotiation roles — the contract-evaluator
  // (re-critique) and the contract-generator (revision). Reject it PRE-LAUNCH for any other role so
  // the mistake surfaces at the parser/validator seam (and the argv-acceptance test), mirroring the
  // runtime guard in roleRun.ts's `resolvePriorCritiqueBlock`.
  if (req.priorCritiquePaths?.length && kind !== "contract-evaluator" && kind !== "contract-generator") {
    throw new Error(
      `--prior-critique is only meaningful for a contract-evaluator (re-critique) or contract-generator (revision) run; rejected for "${kind}". Drop it.`
    );
  }
  // Validate eval-provenance params (and baselineCommand/reportPath) BEFORE the deferred
  // auto-permission probe (a live SDK query): a bad `--expected-head`/`--eval-base`/
  // `--baseline-command`, or a `--report` on a non-evaluator role, must abort with ZERO model tokens.
  validateEvalProvenance(req);
  validateBaselineCommand(req);
  validateBaselineFailingGates(req);
  validateReportPath(req);
  validateEvaluatorMode(req);
  validateLoopRef(req.loop);
  validateAddendum(req);
  validateEvaluatorHomeOptions(req, { cli: true });
  // `--existing-test-command` is evaluator-only (the `eval` alias included), and its value must pass
  // the contract-verify-line rule. `""` is a real override (run no existing suite).
  validateExistingTestCommand(req);
  // `--conductor-evidence` is evaluator-only and `--conductor-evidence-commit` needs it and a sha
  // (flags only; the files are read by `validateRoleInputs`, before the probe).
  validateConductorEvidenceFlags(req);
  return req;
}

/** `--extra-input <path>` (repeatable) → `extraInputs`, given order; absent → undefined. A bare
 *  `--extra-input` (no value) THROWS — a silently dropped input is the failure this flag exists for. */
export function extraInputsFromFlag(flag: string | boolean | string[] | undefined): string[] | undefined {
  if (flag === undefined) return undefined;
  const values = Array.isArray(flag) ? flag : [flag];
  if (values.some((v) => typeof v !== "string" || !v)) throw new Error("--extra-input needs a file path: --extra-input <path> (repeatable)");
  return values as string[];
}

/** `--conductor-evidence <log>` (repeatable) → `conductorEvidence`, given order; absent → undefined. A
 *  bare `--conductor-evidence` THROWS — a dropped log would silently leave its assertions un-run. */
export function conductorEvidenceFromFlag(flag: string | boolean | string[] | undefined): string[] | undefined {
  if (flag === undefined) return undefined;
  const values = Array.isArray(flag) ? flag : [flag];
  if (values.some((v) => typeof v !== "string" || !v)) {
    throw new Error("--conductor-evidence needs a log file path: --conductor-evidence <file> (repeatable, evaluator only)");
  }
  return values as string[];
}

/** `--conductor-evidence-commit <sha>` → the commit; a bare or repeated flag THROWS (its shape is
 *  `validateConductorEvidenceFlags`'s). */
export function conductorEvidenceCommitFromFlag(flag: string | boolean | string[] | undefined): string | undefined {
  if (flag === undefined) return undefined;
  if (typeof flag !== "string" || !flag) {
    throw new Error("--conductor-evidence-commit needs one value: --conductor-evidence-commit <sha>");
  }
  return flag;
}

/** `--existing-test-command <cmd>` → the override; `""` is kept. A bare flag (no value) THROWS. */
export function existingTestCommandFromFlag(flag: string | boolean | string[] | undefined): string | undefined {
  if (flag === undefined) return undefined;
  if (typeof flag !== "string") {
    throw new Error('--existing-test-command needs one value: --existing-test-command "<cmd>" (or "" to run no existing suite)');
  }
  return flag;
}

/** `--loop <id> --loop-unit <id>` → `loop: { id, unit }`, or undefined when neither is given. THROWS
 *  when only one is given or either is not a string (a bare flag); id safety is `validateLoopRef`'s. */
export function loopFromFlags(flags: Record<string, string | boolean | string[]>): RoleRunRequest["loop"] {
  const id = flags.loop;
  const unit = flags["loop-unit"];
  if (id === undefined && unit === undefined) return undefined;
  if (typeof id !== "string" || typeof unit !== "string") {
    throw new Error("--loop <loop-id> and --loop-unit <unit-id> go together, each with one value");
  }
  return { id, unit };
}

/**
 * The `sparra eval [dir] …` → `role run --kind evaluator …` alias mapping — the ONE source of truth
 * used by BOTH `src/cli.ts` (the real bin) and the argv-acceptance seam, so the alias never forks.
 * Given the parsed `positionals` + `flags`, returns the flags with `kind: "evaluator"` and (unless a
 * `--workspace` was already given) the first positional arg (`positionals[1]`, the `[dir]`) mapped to
 * `workspace`. Does not mutate its input.
 */
export function evalAliasFlags(
  positionals: string[],
  flags: Record<string, string | boolean | string[]>
): Record<string, string | boolean | string[]> {
  const evalFlags: Record<string, string | boolean | string[]> = { ...flags, kind: "evaluator" };
  if (typeof evalFlags.workspace !== "string" && positionals[1]) evalFlags.workspace = positionals[1];
  return evalFlags;
}

/**
 * Map parsed CLI flags onto a `RoleRunRequest` — a small PURE helper (no model call, no IO) so the
 * CLI-surface→request plumbing is unit-testable. `brief`/`briefPath` are resolved by the caller
 * (it also validates them); everything else is read off `flags` here.
 */
export function roleRequestFromFlags(
  ctx: Ctx,
  kind: RoleKind,
  flags: Record<string, string | boolean | string[]>,
  brief: { briefText?: string; briefPath?: string }
): RoleRunRequest {
  const loop = loopFromFlags(flags);
  const extraInputs = extraInputsFromFlag(flags["extra-input"]);
  const existingTestCommand = existingTestCommandFromFlag(flags["existing-test-command"]);
  const conductorEvidence = conductorEvidenceFromFlag(flags["conductor-evidence"]);
  const conductorEvidenceCommit = conductorEvidenceCommitFromFlag(flags["conductor-evidence-commit"]);
  return {
    ctx,
    roleKind: kind,
    workspace: typeof flags.workspace === "string" ? (flags.workspace as string) : undefined,
    brief: brief.briefText,
    briefPath: brief.briefPath,
    contractPath: typeof flags.contract === "string" ? (flags.contract as string) : undefined,
    // `--prior-critique <path>` (repeatable) → prior-round critique files for a contract-evaluator
    // re-critique OR a contract-generator revision. The parser collapses a single occurrence to a
    // string and repeats to an array, so normalize both to a string[] (a bare `--prior-critique`
    // with no value is dropped).
    priorCritiquePaths: priorCritiquePathsFromFlag(flags["prior-critique"]),
    // `--prior-blocking <path>` (repeatable) → prior round's accepted blocking files for an
    // evaluator re-grade. Same normalization as --prior-critique.
    priorBlockingPaths: priorCritiquePathsFromFlag(flags["prior-blocking"]),
    // `--report <path>` (evaluator only) → the generator's report file; the runner reads, holdout-
    // scrubs, and inlines it under a generator-report label. A string only; a bare/absent flag is dropped.
    reportPath: typeof flags.report === "string" ? (flags.report as string) : undefined,
    // `--addendum <text>` → a one-off conductor note appended to the brief (any role). A string only.
    ...(typeof flags.addendum === "string" ? { addendum: flags.addendum as string } : {}),
    holdoutPath: typeof flags.holdout === "string" ? (flags.holdout as string) : undefined,
    out: typeof flags.out === "string" ? (flags.out as string) : undefined,
    backend: typeof flags.backend === "string" ? (flags.backend as string) : undefined,
    model: typeof flags.model === "string" ? (flags.model as string) : undefined,
    effort: parseEffort(flags.effort),
    maxBudgetUsd: parseBudget(flags.budget),
    maxTurns: parseMaxTurns(flags["max-turns"]),
    // `--verify` (a bare boolean flag) opts the GENERATOR into in-place self-verify of
    // build.verifyCommands. Parsed as a real boolean (`=== true`), never a stray "true" string;
    // a no-op on the `eval` alias (the evaluator isn't a writer, so verifyInPlace is unused).
    allowVerify: flags.verify === true ? true : undefined,
    // `--worktree` (bare boolean) runs a read-only judge role (evaluator/reviewer/contract-evaluator) in a TEMPORARY
    // linked worktree snapshotted from the selected workspace's WIP, so the exercise gets writable
    // scratch; `--keep-worktree` retains it for inspection. Same strict boolean parse as --verify.
    useWorktree: flags.worktree === true ? true : undefined,
    keepWorktree: flags["keep-worktree"] === true ? true : undefined,
    // `--unit-worktree <name>` runs the GENERATOR in a PERSISTENT, named per-unit worktree reused
    // across rounds (its WIP survives). A string only; a bare/absent flag contributes nothing.
    unitWorktree: typeof flags["unit-worktree"] === "string" ? (flags["unit-worktree"] as string) : undefined,
    // Eval provenance (judge roles only): `--expected-head <sha>` is verified against the tree's HEAD
    // before launch (mismatch aborts naming both SHAs); `--eval-base <ref>` scopes the changed-files
    // judgment to this unit (`<ref>..HEAD` + WIP). Both are strings; anything else is dropped.
    expectedHead: typeof flags["expected-head"] === "string" ? (flags["expected-head"] as string) : undefined,
    evalBaseRef: typeof flags["eval-base"] === "string" ? (flags["eval-base"] as string) : undefined,
    // `--baseline-command <cmd>` (evaluator-only, requires --eval-base): run the allowlisted command
    // at the base ref in a throwaway worktree, injecting a runner-owned [VERIFIED BASELINE] block.
    baselineCommand: typeof flags["baseline-command"] === "string" ? (flags["baseline-command"] as string) : undefined,
    // `--baseline-failing-gates` (evaluator-only, requires --eval-base): rerun failing evidence gates at base.
    baselineFailingGates: flags["baseline-failing-gates"] === true ? true : undefined,
    resumeSessionId: typeof flags["resume-session"] === "string" ? (flags["resume-session"] as string) : undefined,
    resumeBackend: typeof flags["resume-backend"] === "string" ? (flags["resume-backend"] as string) : undefined,
    // Cross-model gate (judge roles): `--baseline-backend`/`--baseline-model` carry the GENERATOR's
    // identity so the runner sets `sameModelGrade` when the evaluator's post-fallback identity
    // collapses onto it. Absent → no baseline (unchanged behavior). A headless conductor (`sparra
    // conduct`) threads these onto its evaluator specs to keep the cross-model gate effective.
    crossModelBaseline: crossModelBaselineFromFlags(flags),
    // `--loop <id> --loop-unit <id>`: append this role-run to `.sparra/loop/<id>/ledger.jsonl`.
    ...(loop ? { loop } : {}),
    // `--exercise-mechanism <m>`: this run's `exercise.mechanism` (an unknown or bare value throws).
    ...(flags["exercise-mechanism"] !== undefined
      ? { exerciseMechanism: parseExerciseMechanism(flags["exercise-mechanism"], "--exercise-mechanism") }
      : {}),
    // `--evaluator-mode <m>` (evaluator only): this run's `evaluator.mode` (an unknown or bare value throws).
    ...(flags["evaluator-mode"] !== undefined
      ? { evaluatorMode: parseEvaluatorMode(flags["evaluator-mode"], "--evaluator-mode") }
      : {}),
    // `--extra-input <path>` (repeatable, any role): text files the runner inlines as reference data.
    ...(extraInputs ? { extraInputs } : {}),
    // `--existing-test-command <cmd>` (evaluator only): this run's existing-suite command; "" = none.
    ...(existingTestCommand !== undefined ? { existingTestCommand } : {}),
    // `--conductor-evidence <log>` (repeatable, evaluator only) + `--conductor-evidence-commit <sha>`:
    // the conductor's own command logs, inlined for the judge — not `--report` (the generator's claim).
    ...(conductorEvidence ? { conductorEvidence } : {}),
    ...(conductorEvidenceCommit !== undefined ? { conductorEvidenceCommit } : {}),
    // `--scratch-home` (bare, evaluator only): turn scratchHome ON for this run. The CLI can only turn
    // it on; `scratchHome: false` over a config `true` is an MCP/API-only override.
    ...scratchHomeFromFlag(flags["scratch-home"]),
    // `--guard-path <p>` (repeatable, evaluator only): extra paths watched, added to evaluator.guardPaths.
    ...guardPathsFromFlag(flags["guard-path"]),
  };
}

/** `--scratch-home` → `{ scratchHome: true }`; it takes no value (a swallowed value THROWS, so
 *  `--scratch-home false` never reads as on). */
function scratchHomeFromFlag(flag: string | boolean | string[] | undefined): Pick<RoleRunRequest, "scratchHome"> {
  if (flag === undefined) return {};
  if (flag !== true) throw new Error(`--scratch-home takes no value (got ${JSON.stringify(flag)}); to turn it off, omit the flag`);
  return { scratchHome: true };
}

/** `--guard-path <p>` (repeatable) → `{ guardPaths }`; a bare `--guard-path` THROWS. */
function guardPathsFromFlag(flag: string | boolean | string[] | undefined): Pick<RoleRunRequest, "guardPaths"> {
  if (flag === undefined) return {};
  const paths = Array.isArray(flag) ? flag : [flag];
  if (paths.some((p) => typeof p !== "string" || !p.trim())) throw new Error("--guard-path takes a path: --guard-path <path> (repeatable)");
  return { guardPaths: paths as string[] };
}

/** Build a `crossModelBaseline` from `--baseline-backend`/`--baseline-model`, or undefined when
 *  neither is supplied (fully backwards-compatible). */
function crossModelBaselineFromFlags(
  flags: Record<string, string | boolean | string[]>
): { backend?: string; model?: string } | undefined {
  const backend = typeof flags["baseline-backend"] === "string" ? (flags["baseline-backend"] as string) : undefined;
  const model = typeof flags["baseline-model"] === "string" ? (flags["baseline-model"] as string) : undefined;
  if (backend === undefined && model === undefined) return undefined;
  return { ...(backend !== undefined ? { backend } : {}), ...(model !== undefined ? { model } : {}) };
}

/** Normalize the repeatable `--prior-critique` flag into a `priorCritiquePaths` array (given order
 *  preserved), or undefined when absent. The generic CLI parser yields a bare string for one
 *  occurrence and a string[] for several; a value-less `--prior-critique` (parsed as boolean `true`)
 *  contributes no path. */
function priorCritiquePathsFromFlag(flag: string | boolean | string[] | undefined): string[] | undefined {
  const paths = (Array.isArray(flag) ? flag : [flag]).filter((v): v is string => typeof v === "string");
  return paths.length ? paths : undefined;
}

/** Parse a `--budget <usd>` flag into a per-call USD cap, or undefined (use the config default).
 *  `0` is preserved (it means unlimited per budget.ts); a non-numeric value is ignored. */
function parseBudget(flag: string | boolean | string[] | undefined): number | undefined {
  if (typeof flag !== "string") return undefined;
  const n = Number(flag);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** Parse a `--max-turns <n>` flag into a per-call turn cap, or undefined (use the config default).
 *  DIVERGES from `parseBudget`: only a POSITIVE INTEGER (n >= 1) is accepted — `0`, negative,
 *  fractional, and non-numeric input all fall back to `build.maxTurnsPerSession` rather than being
 *  preserved as a sentinel, because an unbounded turn cap (budget's `0 = unlimited`) is a footgun
 *  here: a runaway session with no turn ceiling has no natural stopping point. */
export function parseMaxTurns(flag: string | boolean | string[] | undefined): number | undefined {
  if (typeof flag !== "string") return undefined;
  const n = Number(flag);
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
/** Parse a `--effort` flag into a valid RoleConfig effort, or undefined (use the role's config). */
function parseEffort(flag: string | boolean | string[] | undefined): RoleRunRequest["effort"] {
  if (typeof flag !== "string") return undefined;
  return (EFFORTS as readonly string[]).includes(flag) ? (flag as RoleRunRequest["effort"]) : undefined;
}

/** Map a roleKind to its config key (for the info line). */
function specKey(kind: RoleKind): "generator" | "contractGenerator" | "contractEvaluator" | "evaluator" | "reviewer" {
  switch (kind) {
    case "contract-generator":
      return "contractGenerator";
    case "contract-evaluator":
      return "contractEvaluator";
    case "generator":
      return "generator";
    case "evaluator":
      return "evaluator";
    case "reviewer":
      return "reviewer";
  }
}
