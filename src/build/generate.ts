import type { Ctx } from "../context.ts";
import { fill, loadPrompt } from "../prompts.ts";
import { runSession } from "../sdk/session.ts";
import type { RunResult, RunSessionParams } from "../sdk/session.ts";
import type { LimitHit } from "../sdk/backend.ts";
import { scopedWriterGuard } from "../sdk/guard.ts";
import { skillsForRole } from "../sdk/skills.ts";
import { budgetExceeded, costUsdOrZero } from "./budget.ts";
import type { AssertionClaim } from "./claims.ts";
import { extractAllJson, extractJsonWhere } from "../util/extract.ts";
import { readText } from "../util/io.ts";
import { info, warn } from "../util/log.ts";
import { readMemory, memorySection } from "../memory.ts";
import { readHoldout, assertNoHoldoutLeak, makeHoldoutReadDecider } from "./holdout.ts";
import { appleConventions, isApplePlatform } from "./swiftConventions.ts";
import { deviationPolicy, selfVerifyGuidance } from "./modeText.ts";
import { selectMapContext } from "./mapContext.ts";
import { planReask, reaskCutShortLine, reportReaskOverrides, settleReask } from "./jsonReask.ts";
import { changedFiles } from "../util/git.ts";
import type { WorkItem } from "./types.ts";
import type { RoleConfig } from "../config.ts";
import { buildReadDirs } from "./readscope.ts";
import { gateSandbox } from "./sandbox.ts";
import { createSandboxSessionEnv } from "./judgeScratch.ts";
import { environmentNotesSection } from "../environment.ts";

export interface Deviation {
  summary: string;
  rationale: string;
  scope: "in-scope" | "out-of-scope";
}
export interface GenerateOutput {
  report: string;
  deviations: Deviation[];
  /** Per-assertion self-claims from the report JSON; diffed against the evaluator's verdict
   *  (build/claims.ts) to surface the generator's calibration gap. Absent when omitted. */
  assertionsClaimed?: AssertionClaim[];
  sessionId: string;
  hitMaxTurns: boolean;
  /** Set when the session died on OUR per-role USD budget cap (`error_max_budget_usd`). The SDK
   *  enforces the cap only at turn boundaries, so a high-effort turn can overshoot before it trips,
   *  killing the session mid-work with an admittedly-incomplete artifact. The autonomous round loop
   *  (phases/build.ts) treats this as "unfinished — resume or halt", NEVER as gradable work. Mirrors
   *  the interactive `roleRun.ts` classification matrix. AGGREGATED across every session call in this
   *  invocation (initial run + any report re-ask): true if ANY call hit budget, and NEVER laundered —
   *  it stays true even when a report parsed or a re-ask recovered one. */
  hitBudget: boolean;
  /** Set when the session failed on a provider rate/usage limit — the build loop waits + retries. */
  limitHit?: LimitHit;
  costUsd: number;
  tokens: number;
}

/**
 * Run the generator on one item against the agreed contract, building into
 * workspaceDir. `feedback` carries the evaluator's blocking notes when patching;
 * `resumeSessionId` continues a session that hit the turn cap.
 */
export async function generateItem(args: {
  ctx: Ctx;
  item: WorkItem;
  contractText: string;
  workspaceDir: string;
  traceDir: string;
  traceSeq: number;
  feedback?: string;
  resumeSessionId?: string;
  fresh?: boolean; // GAN restart: start a new session ignoring prior context
  /** Rendered "PRIOR ATTEMPTS" ledger section (build/attempts.ts) — injected into the task
   *  ONLY on a fresh (pivot) restart, so the new approach can't repeat a failed one. Built
   *  solely from redacted Verdict fields + the generator's own reports (no holdout path). */
  priorAttempts?: string;
  /** Prior learnings to inject (the build loop's per-item read: recent memory.md text, or
   *  path-ranked memory.jsonl records under `memory.retrieval: "relevant"`). When omitted, falls
   *  back to reading memory.md. */
  priorLearnings?: string;
  /** Per-session USD budget (remaining item budget). Defaults to the per-item cap. */
  maxBudgetUsd?: number;
  /** Generator role to use; defaults to `roles.generator`. The build loop passes
   * `roles.generatorLocal` for items tagged `gen: "local"` (hybrid builds). */
  role?: RoleConfig;
  /** Injectable for tests; defaults to the real SDK session. */
  runSessionFn?: (p: RunSessionParams) => Promise<RunResult>;
  /** Injectable for tests; defaults to git `changedFiles`. Used only to confirm a turn-capped
   *  run LANDED work before the tightCap report re-ask fires. */
  changedFilesFn?: (root: string) => string[];
}): Promise<GenerateOutput> {
  const { ctx, item, contractText, workspaceDir } = args;
  const role = args.role ?? ctx.config.roles.generator;
  const run = args.runSessionFn ?? runSession;
  const listChanges = args.changedFilesFn ?? changedFiles;
  const system = fill(await loadPrompt(ctx.paths, "generator"), {
    MODE: ctx.store.data.mode,
    DEVIATION: ctx.config.deviation.strictness,
    DEVIATION_POLICY: deviationPolicy(ctx),
    SELF_VERIFY: selfVerifyGuidance(ctx),
  });
  const map = await readText(ctx.paths.frozenMap);
  const memory = memorySection(args.priorLearnings ?? (await readMemory(ctx.paths)));
  const conventions = isApplePlatform(ctx) ? `\n${appleConventions(ctx.config.exercise.ios.platform)}\n` : "";
  const environment = await environmentNotesSection(ctx.paths);

  const task = `Implement work item ${item.id}: ${item.title}

Build into: ${workspaceDir}
${environment}

AGREED CONTRACT (your spec — satisfy every assertion):
---
${contractText}
---
${map ? `CODEBASE_MAP (conform to these conventions; do not regress existing behavior):\n---\n${selectMapContext(map, item.relevantPaths, 5000)}\n---\n` : ""}${conventions}${memory}${args.feedback ? `\nThe adversarial evaluator REJECTED the previous attempt. Fix exactly these blocking issues:\n${args.feedback}\n` : ""}${args.fresh ? `\nThis item is being RESTARTED FROM SCRATCH after repeated failures on the same criterion. Take a genuinely different approach; do not just patch the old one.\n${args.priorAttempts ? `\n${args.priorAttempts}\n` : ""}` : ""}`;

  // Isolation wall: the builder must never see the evaluator's holdout checks — not in its prompt
  // (assertNoHoldoutLeak) NOR off disk. The read-scope drops any holdout-bearing dir and the
  // deny-hook blocks a Read/Bash of the holdout/.sparra, matching the interactive role-runner.
  assertNoHoldoutLeak("generator", task, await readHoldout(ctx));
  const genReadDirs = buildReadDirs(ctx, workspaceDir, { excludeHoldoutScope: true });

  info(`Generating ${item.id} with ${role.model}${args.fresh ? " (fresh restart)" : args.resumeSessionId ? " (resumed)" : ""}…`);
  const baseReq: RunSessionParams = {
    role: `generator-${item.id}`,
    prompt: task,
    systemPrompt: system,
    backend: role.backend,
    model: role.model,
    effort: role.effort,
    baseUrl: role.baseUrl,
    apiKey: role.apiKey,
    cwd: workspaceDir,
    additionalDirectories: genReadDirs,
    tools: ["Read", "Glob", "Grep", "Edit", "Write", "Bash"],
    // Writable-scratch session env: redirect TMPDIR / clang cache into a fresh per-run scratch and
    // SWIFTPM_CACHE_DIR at the DURABLE worktree-local cache the provisioning prewarm filled — so the
    // generator's own `swift build`/`swift test` verify gates run AS SHIPPED (offline, unwritable
    // $HOME) instead of forcing a `--disable-sandbox` workaround. User `build.env` still overrides.
    env: createSandboxSessionEnv(ctx.config, workspaceDir),
    skills: skillsForRole(ctx, "generator"),
    // Native-sandbox intent (Codex honors it; Claude ignores it). danger-full-access is
    // gated to a git worktree/branch boundary — the only safety wall on an autonomous run.
    sandbox: gateSandbox({
      requested: role.sandbox,
      hasBranch: !!ctx.store.data.build.branch,
      roleLabel: `generator-${item.id}`,
    }),
    ...scopedWriterGuard(ctx, [workspaceDir], {
      format: true,
      verify: true,
      readScopes: [workspaceDir, ...(genReadDirs ?? [])],
      extraDeny: [makeHoldoutReadDecider(ctx, workspaceDir)],
      // Turns-remaining warning (Claude-only): nudge the generator to emit its report JSON before
      // the cap so it doesn't forfeit the round dying with landed work but no report.
      reportWarning: { maxTurns: ctx.config.build.maxTurnsPerSession },
    }),
    // scopedWriterGuard's onAssistantText (above) drives the warning's per-turn counter; preserve
    // the generator's console activity echo, which onAssistantText presence would otherwise silence.
    echoActivity: true,
    resume: args.fresh ? undefined : args.resumeSessionId,
    maxTurns: ctx.config.build.maxTurnsPerSession,
    maxBudgetUsd: args.maxBudgetUsd ?? ctx.config.build.maxBudgetUsdPerItem,
    traceDir: args.traceDir,
    traceSeq: args.traceSeq,
  };
  const res = await run(baseReq);
  let costUsd = costUsdOrZero(res.costUsd);
  let tokens = res.tokens;
  // Budget-death telemetry, AGGREGATED across the initial run + any re-ask below (`||=`) and never
  // laundered: once ANY session call died on the per-role USD cap this stays true even when a report
  // parsed / the re-ask recovered one. The round loop uses it to short-circuit before the evaluator.
  let hitBudget = res.hitBudget;

  type Report = { report?: string; deviations?: Deviation[]; assertionsClaimed?: AssertionClaim[] };
  const isReport = (v: any) => v && typeof v === "object" && ("report" in v || "deviations" in v);
  let parsed = extractJsonWhere<Report>(res.resultText, isReport);

  // JSON re-ask (build.jsonReask): resume the SAME session ONCE to re-emit only the report block.
  // Never on a provider-limit reply (the round loop's fallback chain owns those) and skipped when
  // this session already exhausted the item budget. Two shapes, one re-ask:
  //   (a) a TURN-CAP death (`hitMaxTurns`) with landed work but no parseable report — empty text,
  //       prose, OR incidental/wrong-shape JSON. The work landed, only the report was forfeited at
  //       60/60, so recover it — but with `tightCap`: the resumed turn is ONE text-only turn and
  //       can't keep building past the cap it just hit. Gated on landed work (nothing wrote → no
  //       report to recover, and a naked resume of a capped-but-empty session is pointless).
  //   (b) a clean-ended reply with NO parseable JSON at all — re-ask WITHOUT tightCap (the run ended
  //       normally, so re-entering a turn is fine). A wrong-shape block on a clean end still goes to
  //       today's degraded fallback ("re-emit the JSON block" can't fix a block already emitted).
  const itemBudget = args.maxBudgetUsd ?? ctx.config.build.maxBudgetUsdPerItem;
  const noJson = extractAllJson(res.resultText).length === 0;
  const turnCapNoReport = res.hitMaxTurns && !parsed && listChanges(workspaceDir).length > 0;
  const doReask = !parsed && (res.hitMaxTurns ? turnCapNoReport : noJson);
  // The TURN-CAP re-ask (shape a) runs outside the cap, so `planReask` bounds it before any resumed
  // session: `off` (build.reaskBudgetUsd: 0) skips it silently, `skip` (spend can't be bounded) logs
  // it as CUT SHORT, `run` carries the hard spend guard. The clean-end re-ask (b) is unchanged.
  const wantReask = doReask && !res.limitHit && ctx.config.build.jsonReask && !budgetExceeded(itemBudget, costUsd);
  const plan =
    wantReask && res.hitMaxTurns
      ? planReask({
          observedCostUsd: costUsd,
          runCapUsd: itemBudget,
          reaskCapUsd: ctx.config.build.reaskBudgetUsd,
          backend: role.backend,
          profile: res.spendProfile,
        })
      : undefined;
  if (plan?.kind === "skip") warn(reaskCutShortLine(`Generator for ${item.id}`, "report", plan.reason));
  if (wantReask && (!res.hitMaxTurns || plan?.kind === "run")) {
    warn(`Generator for ${item.id} returned no parseable report JSON — re-asking once for the JSON block.`);
    const retry = await run({
      ...baseReq,
      ...reportReaskOverrides({
        role: `generator-${item.id}-reask`,
        sessionId: res.sessionId,
        ...(plan?.kind === "run" ? { tightCap: plan.tightCap } : {}),
      }),
    });
    // The re-ask's OWN spend — never a resumed session's carried-over total (see `reaskSpentUsd`).
    const settled = settleReask(retry, costUsd);
    costUsd += settled.spentUsd;
    tokens += retry.tokens;
    hitBudget ||= retry.hitBudget; // a re-ask that ALSO dies on budget still surfaces the death
    parsed = settled.cutShort && plan ? null : extractJsonWhere<Report>(retry.resultText, isReport);
    if (plan && !parsed) {
      warn(reaskCutShortLine(`Generator for ${item.id}`, "report", settled.cutShort ?? "the re-ask returned no usable report"));
    }
  }

  const p = parsed ?? {};
  const deviations = Array.isArray(p.deviations) ? p.deviations : [];
  return {
    report: p.report ?? res.resultText.slice(0, 500),
    deviations,
    assertionsClaimed: Array.isArray(p.assertionsClaimed) ? p.assertionsClaimed : undefined,
    sessionId: res.sessionId,
    hitMaxTurns: res.hitMaxTurns,
    hitBudget,
    limitHit: res.limitHit,
    costUsd,
    tokens,
  };
}
