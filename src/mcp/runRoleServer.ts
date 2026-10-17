import { Writable } from "node:stream";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadCtxForRole, autoProbeCtx, type Ctx } from "../context.ts";
import { runRole, defaultRoleRunTraceDir, validateEvalProvenance, validateBaselineCommand, validateReportPath, type RoleKind, type RoleRunRequest, type RoleRunResult } from "../build/roleRun.ts";
import { assertionKey, assertionKeySet } from "../build/assertionId.ts";
import { autoEnvBlockedIds } from "../build/envBlockJudge.ts";
import { startHeartbeat } from "./heartbeat.ts";
import { sessionsPath } from "../sdk/session.ts";
import { removeUnitWorktree } from "../build/unitWorktree.ts";
import { promptDrift, summarizePromptDrift } from "../prompts.ts";
import { resolveCallRoot, type CallRootDeps } from "./callRoot.ts";

export { resolveCallRoot, type CallRoot, type CallRootDeps } from "./callRoot.ts";

// The canonical runner↔conductor envelope now lives in `src/roleEnvelope.ts` (a neutral module both
// the MCP server and conductor hosts can import without pulling in the MCP server itself). Re-exported
// here for back-compat with existing importers (`phases/role.ts`, tests).
export type { RunRolePayload, PromptDriftNote } from "../roleEnvelope.ts";
import type { RunRolePayload, PromptDriftNote } from "../roleEnvelope.ts";
import { parseContractAgreement } from "../roleEnvelope.ts";
import { runnerVersion } from "../runnerVersion.ts";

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
  };
}

/**
 * Anchor every RELATIVE input/output path of a `run_role` call at `root` (the call root from
 * `resolveCallRoot`); absolute paths pass through unchanged, absent fields stay absent. Applied only
 * when the call supplies a `workspace` — `runRole` reads these paths as given, i.e. against the
 * SERVER process cwd, which is arbitrary for an MCP server (a relative `.sparra/contracts/x.md`
 * resolved against `/Applications/Pen.app` and came back "no contract found"). Pure + exported.
 */
export function anchorRunRolePaths(root: string, args: RunRoleToolArgs): RunRoleToolArgs {
  const one = (p: string | undefined) => (p === undefined ? undefined : path.resolve(root, p));
  const many = (ps: string[] | undefined) => ps?.map((p) => path.resolve(root, p));
  return {
    ...args,
    contractPath: one(args.contractPath),
    briefPath: one(args.briefPath),
    holdoutPath: one(args.holdoutPath),
    reportPath: one(args.reportPath),
    out: one(args.out),
    priorCritiquePaths: many(args.priorCritiquePaths),
    priorBlockingPaths: many(args.priorBlockingPaths),
  };
}

/** A tool-callback result (the MCP `CallToolResult` subset these handlers produce). */
export type ToolText = {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

/** Injectable seams of the `run_role` handler (defaults = the real ctx load / probe / runner). */
export interface RunRoleHandlerDeps {
  loadCtx?: (root: string) => Promise<Ctx>;
  autoProbe?: (ctx: Ctx) => Promise<void>;
  runRole?: (req: RoleRunRequest) => Promise<RoleRunResult>;
  promptDriftNote?: (ctx: Ctx) => Promise<PromptDriftNote | null>;
  callRootDeps?: CallRootDeps;
  /** Heartbeat sink (the MCP `extra`); absent in tests → no heartbeat. */
  extra?: { sendNotification?: unknown; _meta?: { progressToken?: string | number } };
}

const defaultPromptDriftNote = async (ctx: Ctx): Promise<PromptDriftNote | null> => {
  // Surface a newer-default (`stale`) / conflicting prompt to the /sparra-loop conductor, so a fresh
  // loop learns an adoptable default exists. Holdout-safe: role names + the note line ONLY (never a
  // prompt body, never holdout), and only when actionable.
  const summary = summarizePromptDrift(await promptDrift(ctx.paths));
  return summary.actionable && summary.line ? { stale: summary.stale, conflict: summary.conflict, note: summary.line } : null;
};

/**
 * The `run_role` tool callback, factored out of the server so a test can drive it with injected deps.
 * `serverRoot` is the server's launch root; a supplied `workspace` re-anchors the call's ctx and its
 * relative paths at the workspace's project root (`resolveCallRoot`), validated BEFORE ctx load, the
 * auto-permission probe, and any session.
 */
export async function handleRunRole(serverRoot: string, args: RunRoleToolArgs, deps: RunRoleHandlerDeps = {}): Promise<ToolText> {
  // Keep-alive: a verify-heavy role can spend half an hour inside one Bash call, and an MCP
  // client aborts a tool call that sends nothing for its idle window (observed: 1800s). Beat for
  // the life of the call so the guard kills a genuinely wedged run, not a working one.
  let stopHeartbeat = () => {};
  try {
    const call = resolveCallRoot(serverRoot, args.workspace, deps.callRootDeps);
    const callArgs = args.workspace ? anchorRunRolePaths(call.root, { ...args, workspace: call.workspace }) : args;
    // Defer the auto-permission probe (a live SDK query) so a request that fails
    // eval-provenance validation (bad expectedHead/evalBaseRef) aborts with ZERO model tokens;
    // probe (idempotent) only after validation, preserving probe-then-run for valid requests.
    const ctx = await (deps.loadCtx ?? ((r: string) => loadCtxForRole(r, { deferAutoProbe: true })))(call.root);
    const req = toRunRoleRequest(ctx, callArgs);
    validateEvalProvenance(req);
    validateBaselineCommand(req);
    validateReportPath(req);
    // Pin the trace dir HERE (rather than letting runRole default it) so the heartbeat can name
    // the session-id sidecar up front: on an abort the envelope never arrives, and that file is
    // the only thing standing between "resume" and "re-run from scratch". Withheld for the
    // evaluator, whose trace is holdout-bearing by design.
    req.traceDir = req.traceDir ?? defaultRoleRunTraceDir(ctx, req.roleKind);
    const extra = deps.extra;
    if (extra?.sendNotification) {
      stopHeartbeat = startHeartbeat({
        progressToken: extra._meta?.progressToken,
        sendNotification: extra.sendNotification as Parameters<typeof startHeartbeat>[0]["sendNotification"],
        label: `run_role ${req.roleKind}`,
        detail: req.roleKind === "evaluator" ? undefined : `resume id in ${sessionsPath(req.traceDir)}`,
      });
    }
    await (deps.autoProbe ?? ((c: Ctx) => autoProbeCtx(c)))(ctx);
    const r = await (deps.runRole ?? runRole)(req);
    const drift = await (deps.promptDriftNote ?? defaultPromptDriftNote)(ctx);
    // Never return holdout: evaluator → verdict summary only; others → result text. The
    // holdout-safe field split (incl. evaluator omitting `traceDir`) lives in buildRunRolePayload.
    const payload = buildRunRolePayload(r, ctx.config.rubric.passThreshold, drift);
    return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
  } catch (e) {
    // Holdout-leak and other failures surface as a (sanitized) tool error.
    return { content: [{ type: "text" as const, text: `run_role failed: ${(e as Error).message}` }], isError: true };
  } finally {
    stopHeartbeat();
  }
}

/** Injectable seams of the `remove_unit_worktree` handler. */
export interface RemoveUnitWorktreeHandlerDeps {
  loadCtx?: (root: string) => Promise<Ctx>;
  remove?: typeof removeUnitWorktree;
  callRootDeps?: CallRootDeps;
}

/**
 * The `remove_unit_worktree` tool callback (factored for tests). A supplied `workspace` selects the
 * repo whose registry/unit worktrees are disposed — same `resolveCallRoot` rules and rejection as
 * `run_role`, checked before ctx load (which runs the auto-permission probe) and before any removal.
 */
export async function handleRemoveUnitWorktree(
  serverRoot: string,
  args: { name: string; force?: boolean; workspace?: string },
  deps: RemoveUnitWorktreeHandlerDeps = {}
): Promise<ToolText> {
  try {
    const { root } = resolveCallRoot(serverRoot, args.workspace, deps.callRootDeps);
    const ctx = await (deps.loadCtx ?? ((r: string) => loadCtxForRole(r)))(root);
    const r = await (deps.remove ?? removeUnitWorktree)(ctx, args.name, { force: args.force });
    return { content: [{ type: "text" as const, text: JSON.stringify(r, null, 2) }], isError: !r.ok };
  } catch (e) {
    return { content: [{ type: "text" as const, text: `remove_unit_worktree failed: ${(e as Error).message}` }], isError: true };
  }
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
  // don't add noise to every call. Role names + the note line only; never a body, never holdout.
  const driftField = drift ? { promptDrift: drift } : {};
  // Which Sparra CODE answered. A long-lived MCP server keeps the modules it imported at launch, so
  // "is this run stale?" was previously unanswerable from the envelope (see `runnerVersion`).
  const versionField = { runnerVersion: runnerVersion() };
  return r.verdict
    ? {
        ...driftField,
        ...versionField,
        roleKind: r.roleKind,
        backend: r.backend,
        model: r.model,
        sessionId: r.sessionId,
        ok: r.ok,
        verdict: r.verdict.verdict,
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
        // Jev-judged environment-blocked ids (opt-in `evaluator.envBlockJudge`, auto band): present only
        // when there are some, so a judge-off envelope is byte-identical. Ids only — holdout-safe.
        ...(autoEnvBlockedIds(r.verdict).length ? { envBlockedAssertionIds: autoEnvBlockedIds(r.verdict) } : {}),
        // The auto-persisted redacted verdict (always written for the evaluator) — surfaced so the
        // conductor/reflect can find it. Distinct from the caller-chosen `outPath`. Holdout-safe:
        // a PATH under .sparra/verdicts/, never verdict/holdout contents.
        verdictPath: r.verdictPath,
        outPath: r.outPath,
        tokens: r.tokens,
        costUsd: r.costUsd,
        limitHit: r.limitHit, // present → provider limit/unavailability: retry/fall back, NOT a real fail
        hitMaxTurns: r.hitMaxTurns, // present → hit the turn cap unfinished: RESUME the session, NOT a fail
        hitBudget: r.hitBudget, // present → stopped on OUR budget cap: RESUME via sessionId, NOT a fail
        reaskCutShort: r.reaskCutShort, // present → the post-cap verdict re-ask recovered NOTHING (errors say why): the forced-fail verdict is not a grade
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
        errors: r.errors,
      }
    : {
        ...driftField,
        ...versionField,
        roleKind: r.roleKind,
        backend: r.backend,
        model: r.model,
        sessionId: r.sessionId,
        ok: r.ok,
        resultText: r.resultText,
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
            }))(parseContractAgreement(r.resultText))
          : {}),
        // Holdout-free for these roles (holdout is dropped from their scope) — the conductor
        // may tail `<traceDir>/NN-*.md` for live progress. NOT included in the evaluator
        // (verdict) branch above, whose trace is holdout-bearing.
        traceDir: r.traceDir,
        outPath: r.outPath,
        // contract-evaluator: the runner-persisted critique. Hand this back as `priorCritiquePaths`
        // on the next round — the critique lives nowhere else once the worker's context is gone.
        critiquePath: r.critiquePath,
        tokens: r.tokens,
        costUsd: r.costUsd,
        limitHit: r.limitHit, // present → provider limit/unavailability: retry/fall back, NOT a real fail
        hitMaxTurns: r.hitMaxTurns, // present → hit the turn cap unfinished: RESUME the session, NOT a fail
        noProgress: r.noProgress, // writer changed no files → blocked reads/brief, NOT a behavioral fail
        emptyCompletion: r.emptyCompletion, // writer's report failed to emit but files changed → work LANDED: resume/accept, NOT a fail
        filesChanged: r.filesChanged, // writer telemetry: newly-changed path count (>0 → work landed)
        hitBudget: r.hitBudget, // present → stopped on OUR budget cap: RESUME via sessionId, NOT a fail
        reaskCutShort: r.reaskCutShort, // present → the post-cap report re-ask recovered NOTHING (errors say why): resume/accept, NOT a fail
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
 * `--root` (else the server's cwd) is only the DEFAULT project: a call that supplies `workspace` is
 * anchored at that workspace's project root instead (`resolveCallRoot`), since the cwd an MCP host
 * launches the server in is arbitrary.
 */

const RUN_ROLE_DESC =
  "Run ONE Sparra role once on a chosen backend (claude/codex/…), with the holdout wall enforced " +
  "server-side. Roles: generator (writes), evaluator (grades + exercises, read-only), " +
  "contract-generator/contract-evaluator (negotiate 'done', read-only), reviewer (code review, read-only). " +
  "Pass the holdout by PATH only — its contents are never returned, and only the evaluator ever sees them. " +
  "For the evaluator the result is the normalized verdict; the conductor reads verdicts, not holdout.";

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

  const server = new McpServer({ name: "sparra-run", version: "0.1.0" });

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
          "evaluator ONLY: path to the generator's completion report for the artifact under grade. The runner reads it itself (so a .sparra/ path works despite the evaluator's readscope), applies the SAME holdout scrub used for verdict persistence, and inlines the scrubbed content into the evaluator task under a generator-report label — the durable channel a 'X ran, or a deviation note explains why' clause is satisfied through (the interactive evaluator otherwise never sees the report JSON). Contents are NEVER returned. Supplying it to a non-evaluator role is rejected before any backend call; a missing path fails the run before any backend call."
        ),
      workspace: z
        .string()
        .optional()
        .describe(
          "Working dir / artifact dir (default: the server's --root/cwd). When supplied it ANCHORS the call: config and every .sparra/ write (critiques, verdicts, traces, worktrees) use the workspace's project root — its git toplevel, the MAIN repo for a linked worktree, or the dir itself outside git — and relative contractPath/briefPath/holdoutPath/reportPath/out/priorCritiquePaths/priorBlockingPaths resolve against that root, never the server's cwd. A relative workspace resolves against the server root; a missing path or a non-directory fails before any model call."
        ),
      holdoutPath: z.string().optional().describe("Holdout file PATH (evaluator-only). Contents are never returned."),
      backend: z.string().optional().describe("Backend override: claude | codex | … (default: the role's config)."),
      model: z.string().optional().describe("Model override."),
      effort: z
        .enum(["low", "medium", "high", "xhigh", "max"])
        .optional()
        .describe("Reasoning-effort override (default: the role's config). Raise (e.g. xhigh) for a tougher adversarial pass."),
      out: z.string().optional().describe("Where to write the verdict/result on disk."),
      maxBudgetUsd: z
        .number()
        .optional()
        .describe("Per-call USD budget override for THIS run; overrides build.maxBudgetUsdPerItem. 0 = unlimited. Omit to use the config default. A post-cap report/verdict re-ask runs OUTSIDE this cap, bounded by build.reaskBudgetUsd (default 4; structurally output-capped on Claude, one unmetered turn on Codex; 0 = the cap is absolute, no re-ask) — size for cap + min(reaskBudgetUsd, cap); a re-ask that recovers nothing sets reaskCutShort."),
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
      baselineCommand: z
        .string()
        .optional()
        .describe(
          "Evaluator-only opt-in (requires evalBaseRef): a command from build.verifyCommands to run at the base ref SHA in a throwaway detached worktree. The runner (not the generator) produces a [VERIFIED BASELINE] block the evaluator trusts over any brief prose — a generator that broke tests cannot launder them by claiming pre-existence. Chained/piped/subshell forms and non-allowlisted commands are rejected pre-launch without spawning. An infra failure after the base resolves yields a [VERIFIED BASELINE: UNAVAILABLE] note; the eval proceeds. Off by default."
        ),
    },
    (args, extra) => handleRunRole(root, args, { extra })
  );

  server.tool(
    "remove_unit_worktree",
    "Tear down a PERSISTENT per-unit generator worktree created via run_role's `unitWorktree` (on accept/abandon). " +
      "By DEFAULT refuses a dirty tree (uncommitted WIP) and an unmerged branch — pass `force: true` to override each. " +
      "An unknown name lists the known ones. Removes the worktree, deletes its `sparra/<name>` branch, and drops the registry entry.",
    {
      name: z.string().describe("The unitWorktree name to dispose of."),
      force: z.boolean().optional().describe("Override the dirty-tree and unmerged-branch refusals (force-remove + `branch -D`)."),
      workspace: z
        .string()
        .optional()
        .describe(
          "The repo (or any dir inside it / a linked worktree of it) whose unit worktree to dispose — anchors the call at that project root exactly as run_role's `workspace` does (default: the server's --root/cwd). A missing path or a non-directory fails before anything is loaded or removed."
        ),
    },
    (args) => handleRemoveUnitWorktree(root, args)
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
