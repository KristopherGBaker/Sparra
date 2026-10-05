import type { Ctx } from "../context.ts";
import type { RefuteConfig, RoleConfig } from "../config.ts";
import { loadPrompt } from "../prompts.ts";
import { runSession } from "../sdk/session.ts";
import type { RunResult, RunSessionParams } from "../sdk/session.ts";
import { readOnlyGuard } from "../sdk/guard.ts";
import { skillsForRole } from "../sdk/skills.ts";
import { extractJsonWhere } from "../util/extract.ts";
import { info, warn } from "../util/log.ts";
import { assertionKey, assertionKeySet, normalizeAssertionId } from "./assertionId.ts";
import { costUsdOrZero } from "./budget.ts";
import { autoEnvBlockedKeys } from "./envBlockJudge.ts";
import { mergedBuildEnv } from "./env.ts";
import { assertNoHoldoutLeak, makeHoldoutReadDecider, readHoldout, redactHoldout } from "./holdout.ts";
import { buildReadDirs } from "./readscope.ts";
import { assertionBullet, redactAssertion } from "./structuredEvidence.ts";
import type { AssertionId, Verdict, WorkItem } from "./types.ts";

/**
 * Refute-the-fail (opt-in `build.refute`): before a failed round's verdict fires a GAN pivot or an
 * assertion escalation, ONE read-only session on a DIFFERENT model (`roles.refuter`) tries to show
 * each failing assertion is actually satisfied. A refuted id becomes no-signal for the pivot/
 * escalation streaks (`pivot.ts`) — the verdict, scores and generator feedback are never changed.
 *
 * Holdout-forbid role: holdout-bearing dirs are dropped from its read scope, the holdout deny-hook
 * is attached and the prompt passes `assertNoHoldoutLeak`. Untrusted output is validated fail-CLOSED
 * (an invalid entry leaves its id upheld); every session failure is fail-OPEN for the loop (no
 * refutations — the round proceeds exactly as without a refuter).
 */

/** Cap on a recorded refuter reason (verdict file + ledger stay one-line-ish). */
export const MAX_REASON_CHARS = 300;

export interface RefuteEntry {
  id: AssertionId;
  refuted: boolean;
  reason: string;
}

export interface RefuteOutput {
  /** One entry per assertion sent to the refuter (in send order); empty when no session ran. */
  entries: RefuteEntry[];
  /** Keys (`assertionKey`) of the refuted ids — the set `pivot.ts` treats as no-signal. */
  refuted: Set<string>;
  /** The refuter's identity (`backend/model`) for the record. */
  refuter: string;
  /** Why no refutation was produced (same model, session error, limit, budget…); absent when it ran. */
  skipped?: string;
  costUsd: number;
  tokens: number;
}

const identity = (r: RoleConfig) => `${r.backend ?? "claude"}/${r.model}`;

/** Same backend AND model — the independence check (mirrors the second-opinion gate). */
export function sameModel(a: RoleConfig, b: RoleConfig): boolean {
  return (a.backend ?? "claude") === (b.backend ?? "claude") && a.model === b.model;
}

/** The failed, RUN, non-env-blocked assertions a refutation covers, capped at `max`. */
export function refutableAssertions(verdict: Verdict, max: number): Verdict["assertions"] {
  const noSignal = assertionKeySet(verdict.unrunAssertionIds);
  for (const key of autoEnvBlockedKeys(verdict)) noSignal.add(key);
  return verdict.assertions.filter((a) => !a.pass && !noSignal.has(assertionKey(a.id))).slice(0, Math.max(0, max));
}

/**
 * Validate an untrusted refuter reply against the ids that were sent. Fail-closed: an unknown id, an
 * id that wasn't sent (passed, un-run, env-blocked or past the cap), a non-boolean `refuted` or
 * unparseable output leaves the id upheld. The first valid entry per id wins.
 */
export function parseRefutations(text: string, covered: Verdict["assertions"], holdoutText: string): RefuteEntry[] {
  const parsed = extractJsonWhere<{ refutations?: unknown }>(text, (v) => !!v && typeof v === "object" && Array.isArray(v.refutations));
  const byKey = new Map<string, { refuted: boolean; reason: string }>();
  for (const raw of (parsed?.refutations as unknown[] | undefined) ?? []) {
    if (!raw || typeof raw !== "object") continue;
    const e = raw as Record<string, unknown>;
    if (typeof e.id !== "number" && typeof e.id !== "string") continue;
    const key = assertionKey(normalizeAssertionId(e.id));
    if (byKey.has(key)) continue;
    if (typeof e.refuted !== "boolean") continue;
    const reason = typeof e.reason === "string" ? e.reason.trim() : "";
    byKey.set(key, { refuted: e.refuted, reason: redactHoldout(reason, holdoutText).slice(0, MAX_REASON_CHARS) });
  }
  // THE id filter: only ids that were sent (failed, run, not env-blocked, within the cap) can come
  // back refuted — an entry for any other id (unknown, passed, past the cap) is never looked up.
  return covered.map((a) => {
    const hit = byKey.get(assertionKey(a.id));
    return hit ? { id: a.id, ...hit } : { id: a.id, refuted: false, reason: "no valid refuter entry — upheld" };
  });
}

export async function refuteFailures(args: {
  ctx: Ctx;
  item: WorkItem;
  contractText: string;
  verdict: Verdict;
  workspaceDir: string;
  round: number;
  traceDir: string;
  traceSeq: number;
  /** The normalized `build.refute` block. */
  config: RefuteConfig;
  /** The role that ACTUALLY graded this round (incl. a limit fallback) — the independence check. */
  evaluatorRole: RoleConfig;
  /** What the item's budget has left (0 = uncapped); the session cap is the smaller one. */
  remainingBudgetUsd: number;
  runSessionFn?: (p: RunSessionParams) => Promise<RunResult>;
}): Promise<RefuteOutput> {
  const { ctx, item, verdict, workspaceDir, round, config } = args;
  const role = ctx.config.roles.refuter;
  const none = (skipped: string, costUsd = 0, tokens = 0): RefuteOutput => ({
    entries: [],
    refuted: new Set(),
    refuter: identity(role),
    skipped,
    costUsd,
    tokens,
  });

  if (sameModel(role, args.evaluatorRole)) {
    warn(`${item.id}: refutation skipped — roles.refuter (${identity(role)}) is the same model that graded round ${round}; a same-model refutation is never used.`);
    return none(`same model as the evaluator (${identity(args.evaluatorRole)})`);
  }
  const holdoutText = await readHoldout(ctx);
  const covered = refutableAssertions(verdict, config.maxAssertions).map((a) => redactAssertion(a, holdoutText));
  if (covered.length === 0) return none("no failed runnable assertion to refute");

  const task = `Refute-or-uphold the evaluator's FAILED assertions for work item ${item.id}: ${item.title} (round ${round}).

The artifact is in: ${workspaceDir}

AGREED CONTRACT:
---
${args.contractText}
---

FAILED ASSERTIONS (the evaluator's evidence):
${covered.map(assertionBullet).join("\n")}

Check each id above per your instructions and emit the JSON refutations block.`;
  assertNoHoldoutLeak("refuter", task, holdoutText);

  const run = args.runSessionFn ?? runSession;
  const readDirs = buildReadDirs(ctx, workspaceDir, { excludeHoldoutScope: true });
  // The tighter of the two active caps (0 = uncapped on either side, as the session layer reads it).
  const caps = [config.maxBudgetUsd, args.remainingBudgetUsd].filter((c) => c > 0);
  const sessionCap = caps.length ? Math.min(...caps) : 0;
  info(`Refuting ${covered.length} failed assertion(s) of ${item.id} (round ${round}) with ${role.model}…`);
  let res: RunResult;
  try {
    res = await run({
      role: `refuter-${item.id}-r${round}`,
      prompt: task,
      systemPrompt: await loadPrompt(ctx.paths, "refuter"),
      backend: role.backend,
      model: role.model,
      effort: role.effort,
      cwd: workspaceDir,
      // Forbid role: holdout-bearing dirs dropped from the read scope + the on-disk holdout deny-hook.
      additionalDirectories: readDirs,
      tools: ["Read", "Glob", "Grep", "Bash"],
      env: mergedBuildEnv(ctx.config),
      skills: skillsForRole(ctx, "refuter"),
      ...readOnlyGuard(ctx, {
        readScopes: [workspaceDir, ...(readDirs ?? [])],
        extraDeny: [makeHoldoutReadDecider(ctx, workspaceDir)],
      }),
      maxTurns: ctx.config.build.maxTurnsPerSession,
      maxBudgetUsd: sessionCap,
      traceDir: args.traceDir,
      traceSeq: args.traceSeq,
    });
  } catch (e) {
    warn(`${item.id}: refuter session failed (${(e as Error).message}) — no refutations; the round proceeds unchanged.`);
    return none("refuter session error");
  }
  const costUsd = costUsdOrZero(res.costUsd);
  const tokens = Number.isFinite(res.tokens) ? res.tokens : 0;
  const failure = res.limitHit ? "provider limit" : res.hitBudget ? "budget hit" : !res.ok ? `session ${res.subtype || "error"}` : undefined;
  if (failure) {
    warn(`${item.id}: refuter ${failure} — no refutations; the round proceeds unchanged.`);
    return none(`refuter ${failure}`, costUsd, tokens);
  }
  const entries = parseRefutations(res.resultText, covered, holdoutText);
  return {
    entries,
    refuted: assertionKeySet(entries.filter((e) => e.refuted).map((e) => e.id)),
    refuter: identity(role),
    costUsd,
    tokens,
  };
}

/**
 * The persisted-verdict markdown section for a refutation (the build loop appends it only when a
 * refutation was attempted, so a refute-off verdict is byte-identical). `outcome` names what the
 * refutation changed (e.g. "pivot averted"). Reasons are redacted again against `holdoutText`.
 * Starts with a blank line; ends with a newline.
 */
export function renderRefuteSection(out: RefuteOutput, outcome: string, holdoutText = ""): string {
  const head = `\n## Refutation (independent refuter — pivot/escalation streaks only; verdict unchanged)\n- refuter: ${out.refuter}; outcome: ${outcome}\n`;
  if (out.skipped) return `${head}- skipped: ${redactHoldout(out.skipped, holdoutText)}\n`;
  const lines = out.entries.map(
    (e) => `- #${e.id}: ${e.refuted ? "**refuted**" : "upheld"} — ${redactHoldout(e.reason, holdoutText) || "(no reason)"}`,
  );
  return `${head}${lines.join("\n")}\n`;
}
