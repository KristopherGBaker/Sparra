import path from "node:path";
import type { Ctx } from "../context.ts";
import type { WorkItem } from "./types.ts";
import type { Deviation } from "./generate.ts";
import { runSession, type RunSessionParams } from "../sdk/session.ts";
import { idleTimeoutMs } from "../config.ts";
import type { RunResult } from "../sdk/session.ts";
import { loadForbidRolePrompt } from "./holdout.ts";
import { warn } from "../util/log.ts";
import { readOnlyGuard } from "../sdk/guard.ts";
import { extractJsonWhere } from "../util/extract.ts";
import { changedFiles, workingDiff, commitPaths } from "../util/git.ts";
import { mergedBuildEnv } from "./env.ts";
import { readBytesSync } from "../util/io.ts";
import { contractTrailerSegment, stripSparraTrailers, type ReadContract } from "../lineage.ts";
import { partitionControlPaths, warnUncommittedControlFiles } from "../paths.ts";

/**
 * Commit an accepted item onto the Sparra branch. Two modes (config `git.agentCommits`):
 *  - "template" → one deterministic Conventional-Commit from the item's title/summary (no model).
 *  - "agent"    → the cheap `committer` role reads the diff and proposes one or more atomic
 *                 commits (split by logical change); the harness EXECUTES the plan (the model
 *                 never runs git) and appends a tracking trailer. Anything the plan misses is
 *                 swept into a final template commit, and any failure falls back to "template".
 * The committer is read-only and confined to the workspace — it never sees the holdout.
 *
 * Every commit ends with exactly ONE tracking trailer:
 *   `Sparra-Item: <id> · build <runId> · contract sha256:<12-hex>`
 * where `<12-hex>` is the short content hash of the contract the item was graded against
 * (`contractHashOf` in `src/lineage.ts`; `sparra trace` parses it back to detect a later contract edit).
 * An unreadable contract omits the segment — a hash is never invented.
 */

/** The item's tracking trailer, with the contract hash when `contractFile` is readable. */
export function buildTrailer(item: WorkItem, runId: string, contractFile?: string, readContract?: ReadContract): string {
  return `Sparra-Item: ${item.id} · build ${runId}${contractTrailerSegment(contractFile, readContract)}`;
}

/** A deterministic Conventional-Commit from the item metadata (no model). `contractFile` (optional)
 *  adds the contract-hash segment to the trailer. */
export function templateCommitMessage(
  item: WorkItem,
  deviations: Deviation[],
  runId: string,
  contractFile?: string,
  readContract?: ReadContract,
): string {
  const subject = `feat: ${item.title.charAt(0).toLowerCase()}${item.title.slice(1)}`.replace(/\.\s*$/, "");
  const inScope = deviations.filter((d) => d.scope !== "out-of-scope");
  const lines = [item.summary.trim(), ...(inScope.length ? ["", ...inScope.map((d) => `- ${d.summary}`)] : [])].filter(Boolean);
  return `${subject}\n\n${lines.join("\n")}\n\n${buildTrailer(item, runId, contractFile, readContract)}\n`;
}

/** Normalize an agent-authored message: drop any trailer line it already carries (an old hashless or
 *  forged one) and append the single enriched trailer. */
const withTrailer = (message: string, trailer: string): string => `${stripSparraTrailers(message)}\n\n${trailer}\n`;

/** Injectable git seam (real git by default; fakes in tests). */
export interface CommitGit {
  changedFiles: typeof changedFiles;
  workingDiff: typeof workingDiff;
  commitPaths: typeof commitPaths;
}
const realGit: CommitGit = { changedFiles, workingDiff, commitPaths };

export interface CommitItemArgs {
  item: WorkItem;
  deviations: Deviation[];
  runId: string;
  workspaceDir: string;
  traceDir: string;
  traceSeq: number;
  runSessionFn?: (p: RunSessionParams) => Promise<RunResult>;
  git?: Partial<CommitGit>;
  /** Reads the item's contract (`ctx.paths.contractFile(item.id)`) for the trailer's contract hash
   *  (default: real fs). Unreadable → the hash segment is omitted. */
  readContract?: ReadContract;
}

export interface CommitItemResult {
  ok: boolean;
  commits: number;
  /** Changed Sparra control files (`.sparra/config.yaml`, `prompts/**`, `calibration/**`, …) that a
   *  harness commit never includes — left in the workspace for the operator, with a warning. */
  uncommittedControlFiles?: string[];
}

export async function commitItem(ctx: Ctx, args: CommitItemArgs): Promise<CommitItemResult> {
  const { item, workspaceDir } = args;
  const gi: CommitGit = { ...realGit, ...args.git };
  // Never include the holdout in the diff, the plan, or any commit — even if it's a changed
  // tracked file in the workspace (branch/inplace strategy). It's evaluator-only machinery.
  const holdoutRel = [ctx.paths.holdout, ctx.paths.frozenHoldout]
    .map((p) => path.relative(workspaceDir, p))
    .filter((p) => p && !p.startsWith(".."));
  // Sparra's control files (`.sparra/config.yaml`, `prompts/`, `calibration/`, …) are excluded the
  // same way: a generator's edit to them is reported and left uncommitted — the operator decides.
  const { commit: changed, control } = partitionControlPaths(
    gi
      .changedFiles(workspaceDir)
      .map((p) => path.relative(workspaceDir, p))
      .filter((f) => !holdoutRel.includes(f))
  );
  if (control.length) warnUncommittedControlFiles(`item ${item.id}`, workspaceDir, control);
  const res: CommitItemResult = changed.length ? await commitItemPaths(ctx, args, gi, changed, holdoutRel) : { ok: false, commits: 0 };
  return control.length ? { ...res, uncommittedControlFiles: control } : res;
}

/** `commitItem`'s commit step over the already-filtered (no holdout, no control file) `changed` set. */
async function commitItemPaths(
  ctx: Ctx,
  args: CommitItemArgs,
  gi: CommitGit,
  changed: string[],
  holdoutRel: string[]
): Promise<CommitItemResult> {
  const { item, deviations, runId, workspaceDir, traceDir, traceSeq } = args;
  const run = args.runSessionFn ?? runSession;
  // Hash the graded contract ONCE so every commit of this item carries the same trailer.
  const contractFile = ctx.paths.contractFile(item.id);
  const contractBytes = (args.readContract ?? readBytesSync)(contractFile);
  const readOnce: ReadContract = () => contractBytes;
  const template = (): string => templateCommitMessage(item, deviations, runId, contractFile, readOnce);
  const trailer = buildTrailer(item, runId, contractFile, readOnce);

  // Single commit of all (non-holdout) changes from the item metadata — template mode + fallback.
  const commitAllChanged = (): { ok: boolean; commits: number } => {
    const cr = gi.commitPaths(workspaceDir, changed, template());
    return { ok: cr.ok, commits: cr.ok ? 1 : 0 };
  };

  if (ctx.config.git.agentCommits !== "agent") return commitAllChanged();

  // Ask the committer for a plan (read-only, confined to the workspace — no holdout, no git writes).
  let plan: { commits?: { message?: unknown; files?: unknown }[] } | null = null;
  try {
    const role = ctx.config.roles.committer;
    const task =
      `Item ${item.id}: ${item.title}\n${item.summary ? `Summary: ${item.summary}\n` : ""}` +
      `Changed files (${changed.length}):\n${changed.map((f) => `- ${f}`).join("\n")}\n\nDIFF:\n${gi.workingDiff(workspaceDir, 12000, holdoutRel)}\n\nProduce the commit plan now.`;
    const res = await run({
      role: "committer",
      idleTimeoutMs: idleTimeoutMs(ctx.config.build),
      systemPrompt: await loadForbidRolePrompt(ctx, "committer"),
      prompt: task,
      backend: role.backend,
      model: role.model,
      effort: role.effort,
      baseUrl: role.baseUrl,
      apiKey: role.apiKey,
      cwd: workspaceDir,
      env: mergedBuildEnv(ctx.config),
      // No tools: the diff is supplied inline, so the committer can't read anything off disk
      // (closes any .sparra/holdout read vector even when the workspace IS the repo root).
      tools: [],
      readOnly: true,
      ...readOnlyGuard(ctx),
      maxTurns: ctx.config.build.maxTurnsPerSession,
      maxBudgetUsd: ctx.config.build.maxBudgetUsdPerItem,
      traceDir,
      traceSeq,
    });
    plan = extractJsonWhere(res.resultText, (v) => v && Array.isArray((v as { commits?: unknown }).commits));
  } catch (e) {
    // Surfaced, not swallowed: a holdout-bearing committer prompt is refused here (sanitized message).
    warn(`committer: ${(e as Error).message} — falling back to a single template commit.`);
    plan = null;
  }

  const groups = (plan?.commits ?? []).filter(
    (c): c is { message: string; files: string[] } =>
      !!c && typeof c.message === "string" && Array.isArray(c.files) && (c.files as unknown[]).every((f) => typeof f === "string")
  );
  if (!groups.length) return commitAllChanged();

  // Execute the plan deterministically — only files that actually changed, each once.
  const changedSet = new Set(changed);
  const committed = new Set<string>();
  let n = 0;
  for (const g of groups) {
    const files = g.files.filter((f) => changedSet.has(f) && !committed.has(f));
    if (!files.length) continue;
    const cr = gi.commitPaths(workspaceDir, files, withTrailer(g.message, trailer));
    if (cr.ok) {
      n++;
      files.forEach((f) => committed.add(f));
    }
  }

  // Sweep anything the plan missed or failed to commit into a final template commit (lose nothing).
  const leftover = changed.filter((f) => !committed.has(f));
  if (leftover.length) {
    const cr = gi.commitPaths(workspaceDir, leftover, template());
    if (cr.ok) n++;
  }
  return { ok: n > 0, commits: n };
}
