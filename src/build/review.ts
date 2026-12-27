import type { Ctx } from "../context.ts";
import { runSession } from "../sdk/session.ts";
import { idleTimeoutMs } from "../config.ts";
import type { RunResult, RunSessionParams } from "../sdk/session.ts";
import type { SessionNotStarted } from "../sdk/backend.ts";
import { readOnlyGuard } from "../sdk/guard.ts";
import { skillsForRole } from "../sdk/skills.ts";
import { extractJsonWhere } from "../util/extract.ts";
import { readText, writeText } from "../util/io.ts";
import { info, ok, warn } from "../util/log.ts";
import { buildReadDirs } from "./readscope.ts";
import { loadForbidRolePrompt, makeHoldoutReadDecider } from "./holdout.ts";
import { appleConventions, isApplePlatform } from "./swiftConventions.ts";
import { detectAppleProject } from "../detect.ts";
import { costUsdOrZero } from "./budget.ts";
import { mergedBuildEnv } from "./env.ts";
import type { WorkItem } from "./types.ts";

export interface Finding {
  severity: "blocking" | "advisory";
  file: string;
  line?: number;
  issue: string;
  why: string;
  fix?: string;
  /** Any finding: who can realistically hit it (`none` / `authenticated` / `local access` / `operator config`, or a short phrase). */
  precondition?: string;
}

export interface ReviewOutput {
  findings: Finding[];
  /** Findings that BLOCK acceptance, per config.review.blockOn (formatted one-liners). */
  blocking: string[];
  /** Non-blocking findings (formatted one-liners). */
  advisory: string[];
  raw: string;
  sessionId: string;
  costUsd: number;
  tokens: number;
  /** Set when the reviewer's session was never started (pre-spend backend refusal): NOT a clean
   *  review — no review file, and the build loop neither accepts nor fails the round. */
  sessionNotStarted?: SessionNotStarted;
}

/** Does this finding block acceptance under the configured policy? */
function enforced(f: Finding, blockOn: Ctx["config"]["review"]["blockOn"]): boolean {
  if (blockOn === "none") return false;
  if (blockOn === "all") return true;
  return f.severity === "blocking";
}

function oneLine(f: Finding): string {
  const loc = f.line ? `${f.file}:${f.line}` : f.file;
  const pre = f.precondition ? ` (precondition: ${f.precondition})` : "";
  return `${loc} — ${f.issue}${pre}${f.fix ? ` → ${f.fix}` : ""}`;
}

/** Keep `precondition` only as a trimmed non-empty string — older outputs and other backends omit or garble it. */
function normalizePrecondition(f: Finding): Finding {
  const { precondition, ...rest } = f;
  const p = typeof precondition === "string" ? precondition.trim() : "";
  return p ? { ...rest, precondition: p } : rest;
}

/**
 * The independent code-review gate. Runs AFTER an item passes the behavioral evaluator,
 * reading the diff/source for what the exerciser can't see — security, dead code,
 * structure, convention conformance. Read-only; a separate role (ideally a different
 * backend than the generator) for genuine second eyes. Opt-in via config.review.enabled.
 */
export async function reviewItem(args: {
  ctx: Ctx;
  item: WorkItem;
  contractText: string;
  workspaceDir: string;
  round: number;
  traceDir: string;
  traceSeq: number;
  maxBudgetUsd?: number;
  runSessionFn?: (p: RunSessionParams) => Promise<RunResult>;
}): Promise<ReviewOutput> {
  const { ctx, item, contractText, workspaceDir, round } = args;
  const role = ctx.config.roles.reviewer;
  const run = args.runSessionFn ?? runSession;
  const system = await loadForbidRolePrompt(ctx, "reviewer");
  const map = await readText(ctx.paths.frozenMap);

  const conventions =
    (map ? `CONVENTIONS (CODEBASE_MAP — the change must conform to these):\n---\n${map.slice(0, 5000)}\n---\n` : "") +
    (isApplePlatform(ctx) ? `APPLE/SWIFT HOUSE CONVENTIONS the code should follow:\n---\n${appleConventions(ctx.config.exercise.ios.platform, detectAppleProject(workspaceDir))}\n---\n` : "");

  const task = `Code-review work item ${item.id}: ${item.title} (round ${round}).

The change is in: ${workspaceDir}
Review the diff (\`git diff\` if it's a repo) or the generated source there.

It already PASSED behavioral evaluation against this contract (context, not a re-test):
---
${contractText}
---
${conventions}Review for substance per your instructions and emit the JSON findings block. Clean code → empty findings.`;

  info(`Code-reviewing ${item.id} (round ${round}) with ${role.model}…`);
  const reviewReadDirs = buildReadDirs(ctx, workspaceDir, { excludeHoldoutScope: true });
  const res = await run({
    role: `reviewer-${item.id}-r${round}`,
    idleTimeoutMs: idleTimeoutMs(ctx.config.build),
    prompt: task,
    systemPrompt: system,
    backend: role.backend,
    model: role.model,
    effort: role.effort,
    cwd: workspaceDir,
    // Forbid role: drop holdout-bearing dirs from the read scope (NOT a raw [ctx.root], which
    // would expose .sparra/HOLDOUT.md when building on a worktree) and deny on-disk holdout reads.
    additionalDirectories: reviewReadDirs,
    tools: ["Read", "Glob", "Grep", "Bash"],
    env: mergedBuildEnv(ctx.config),
    skills: skillsForRole(ctx, "reviewer"),
    ...readOnlyGuard(ctx, {
      readScopes: [workspaceDir, ...(reviewReadDirs ?? [])],
      extraDeny: [makeHoldoutReadDecider(ctx, workspaceDir)],
    }),
    maxTurns: ctx.config.build.maxTurnsPerSession,
    maxBudgetUsd: args.maxBudgetUsd ?? ctx.config.build.maxBudgetUsdPerItem,
    traceDir: args.traceDir,
    traceSeq: args.traceSeq,
  });
  if (res.sessionNotStarted) {
    // Nobody reviewed anything: no review file (it would read as "findings: 0" — a clean review),
    // and the build loop gives the round back instead of accepting or failing it (and warns once).
    return {
      findings: [],
      blocking: [],
      advisory: [],
      raw: "",
      sessionId: res.sessionId,
      costUsd: costUsdOrZero(res.costUsd),
      tokens: res.tokens,
      sessionNotStarted: res.sessionNotStarted,
    };
  }

  const parsed = extractJsonWhere<{ findings?: Finding[] }>(
    res.resultText,
    (v) => v && typeof v === "object" && "findings" in v
  );
  const findings: Finding[] = Array.isArray(parsed?.findings)
    ? parsed!.findings.filter((f) => f && typeof f === "object" && f.issue).map(normalizePrecondition)
    : [];

  const blockOn = ctx.config.review.blockOn;
  const blocking = findings.filter((f) => enforced(f, blockOn)).map(oneLine);
  const advisory = findings.filter((f) => !enforced(f, blockOn)).map(oneLine);

  await writeText(
    ctx.paths.reviewFile(item.id, round),
    `# Code review — ${item.id} round ${round}\n\n- findings: **${findings.length}** (blocking: ${blocking.length}, advisory: ${advisory.length}); blockOn=${blockOn}\n\n## Blocking\n${blocking.map((b) => `- ${b}`).join("\n") || "_none_"}\n\n## Advisory\n${advisory.map((a) => `- ${a}`).join("\n") || "_none_"}\n\n---\n\n<details><summary>raw reviewer output</summary>\n\n${res.resultText}\n\n</details>\n`
  );

  if (blocking.length) warn(`${item.id} code review: ${blocking.length} blocking, ${advisory.length} advisory.`);
  else ok(`${item.id} code review clean${advisory.length ? ` (${advisory.length} advisory)` : ""}.`);

  return { findings, blocking, advisory, raw: res.resultText, sessionId: res.sessionId, costUsd: costUsdOrZero(res.costUsd), tokens: res.tokens };
}
