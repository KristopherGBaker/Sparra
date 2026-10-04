import path from "node:path";

import type { Ctx } from "../context.ts";
import type { RunResult, RunSessionParams } from "../sdk/session.ts";
import { abortMerge, branchExists, mergeCheckedOut } from "../util/git.ts";
import { exists } from "../util/io.ts";
import { detail, info, warn } from "../util/log.ts";
import { defaultUnitWorktreeDir, ensureUnitWorktree, removeUnitWorktree } from "../build/unitWorktree.ts";
import { commitUnit, type CommitUnitResult, type ConductCommitGit } from "./commit.ts";
import type { UnitStateEntry } from "./types.ts";

/**
 * `src/conduct/stack.ts` — stack a dependent unit's worktree on its dependencies' ACCEPTED work.
 *
 * Accepted unit work is normally uncommitted WIP in the unit's own worktree. Before a dependent
 * starts, each accepted dependency's WIP is committed onto the dependency's OWN `sparra/<runId>-<id>`
 * branch (the existing `commitUnit` path: template/agent per `git.agentCommits`, `Sparra-Unit:`
 * trailer) — the ONE documented exception to "nothing is committed without `--commit`", never the
 * default branch nor the run's merge target. The dependent's unit worktree `<runId>-<unitId>` is then
 * cut from the FIRST dependency's branch and the remaining dependency branches are merged into the
 * dependent's fresh branch. A merge conflict aborts the merge and force-removes the fresh worktree +
 * branch (never a half-merged tree), and reports the dependent blocked by the conflicting dependency.
 * The generator role-run later reuses the pre-created worktree through the registry.
 */

/** Injectable git seam for stacking (real git by default; fakes in tests). */
export interface StackGit {
  branchExists: typeof branchExists;
  mergeCheckedOut: typeof mergeCheckedOut;
  abortMerge: typeof abortMerge;
}

const realStackGit: StackGit = { branchExists, mergeCheckedOut, abortMerge };

export interface StackDeps {
  git?: Partial<StackGit>;
  /** The commit path's git seam (shared with `--commit`). */
  commitGit?: Partial<ConductCommitGit>;
  /** Committer session runner (agent-commit mode). */
  committerSessionFn?: (p: RunSessionParams) => Promise<RunResult>;
  ensureUnitWorktreeFn?: typeof ensureUnitWorktree;
  removeUnitWorktreeFn?: typeof removeUnitWorktree;
  existsFn?: (p: string) => boolean;
}

export interface StackArgs {
  runId: string;
  runDir: string;
  /** The dependent unit. */
  unitId: string;
  /** The dependent's dependency entries, in `dependsOn` order (all `accepted`). */
  deps: UnitStateEntry[];
  /** Absolute holdout path(s) excluded from every commit. */
  holdoutPaths?: string[];
}

export type StackResult =
  | { ok: true; stacked: boolean; dir?: string; note: string }
  | { ok: false; blockedBy: string[]; reason: string };

/** A failed implicit dependency commit blocks the dependent (never stacked from a stale tip). */
function commitFailure(args: StackArgs, dep: UnitStateEntry, why: string): StackResult {
  const reason = `implicit commit of dependency ${dep.id}'s accepted WIP failed (${why}) — cannot stack ${args.unitId} on it`;
  warn(`conduct: ${reason}.`);
  return { ok: false, blockedBy: [dep.id], reason };
}

/**
 * Commit each accepted dependency's WIP onto its own branch (setting `entry.committedSha`; the caller
 * persists), then cut/reuse the dependent's worktree on top of the dependencies' branches. No
 * dependency with a branch → nothing to stack (the generator creates its tree from HEAD as usual).
 * A dependent whose worktree dir already exists (a resume) is reused as-is — it was stacked before.
 */
export async function stackDependencies(ctx: Ctx, args: StackArgs, sd: StackDeps = {}): Promise<StackResult> {
  const gi: StackGit = { ...realStackGit, ...sd.git };
  const existsFn = sd.existsFn ?? exists;
  const ensureWt = sd.ensureUnitWorktreeFn ?? ensureUnitWorktree;
  const removeWt = sd.removeUnitWorktreeFn ?? removeUnitWorktree;

  // 1. The implicit dependency commit — onto the dependency's OWN unit branch only.
  for (const dep of args.deps) {
    const depDir = dep.worktree ? defaultUnitWorktreeDir(ctx.root, dep.worktree) : undefined;
    if (!depDir || !existsFn(depDir)) continue;
    let res: CommitUnitResult;
    try {
      res = await commitUnit(ctx, {
        unit: { id: dep.id, title: dep.title, ...(dep.score !== undefined ? { score: dep.score } : {}) },
        runId: args.runId,
        worktreeDir: depDir,
        ...(args.holdoutPaths ? { holdoutPaths: args.holdoutPaths } : {}),
        agentCommits: ctx.config.git.agentCommits,
        traceDir: path.join(args.runDir, dep.id),
        ...(sd.committerSessionFn ? { runSessionFn: sd.committerSessionFn } : {}),
        ...(sd.commitGit ? { git: sd.commitGit } : {}),
      });
    } catch (e) {
      return commitFailure(args, dep, `commit threw: ${e instanceof Error ? e.message : String(e)}`);
    }
    // Accepted WIP the commit left behind (failed commit, or a partial plan) must NEVER be silently
    // dropped — the dependent would be cut from the dependency's stale tip.
    if (res.uncommitted?.length) {
      return commitFailure(args, dep, `${res.commits} commit(s) created, ${res.uncommitted.length} changed file(s) left uncommitted`);
    }
    if (res.ok && res.sha && /^[0-9a-f]{40}$/.test(res.sha)) {
      dep.committedSha = res.sha;
      info(`conduct: committed dependency ${dep.id}'s accepted WIP onto ${dep.branch ?? "its unit branch"} (${res.sha.slice(0, 8)}) to stack ${args.unitId} on it.`);
    }
  }

  // 2. The refs to stack from: each dependency's unit branch (or, once landed and torn down, the
  // branch it was merged into). A dependency with neither has no work on any branch to stack.
  const refs: { id: string; ref: string }[] = [];
  for (const dep of args.deps) {
    const ref = [dep.branch, dep.mergedInto].find((b): b is string => !!b && gi.branchExists(ctx.root, b));
    if (ref) refs.push({ id: dep.id, ref });
    else detail(`conduct: dependency ${dep.id} of ${args.unitId} has no branch to stack from — skipped.`);
  }
  if (refs.length === 0) return { ok: true, stacked: false, note: "no dependency branch to stack from" };

  const name = `${args.runId}-${args.unitId}`;
  const dir = defaultUnitWorktreeDir(ctx.root, name);
  if (existsFn(dir)) {
    const wt = await ensureWt(ctx, name, ctx.root, { reverifyReuse: true });
    return { ok: true, stacked: false, dir: wt.dir, note: `reused existing worktree ${name}` };
  }

  // 3. Cut the dependent's fresh branch from the first dependency, merge the rest in.
  const base = refs[0]!;
  const wt = await ensureWt(ctx, name, ctx.root, { baseRef: base.ref });
  const teardown = async (): Promise<void> => {
    const torn = await removeWt(ctx, name, { force: true });
    if (!torn.ok) warn(`conduct: tearing down the half-stacked worktree ${name} had warnings: ${torn.message}`);
  };
  for (const other of refs.slice(1)) {
    const message = `stack: merge ${other.id} into ${args.unitId}'s base (conduct ${args.runId})`;
    let merged: { ok: boolean };
    try {
      merged = gi.mergeCheckedOut(wt.dir, other.ref, { noFf: true, message });
    } catch (e) {
      gi.abortMerge(wt.dir);
      await teardown();
      throw e;
    }
    if (merged.ok) continue;
    gi.abortMerge(wt.dir);
    await teardown();
    return { ok: false, blockedBy: [other.id], reason: `merge conflict stacking ${other.id} onto ${base.id}` };
  }
  info(`conduct: stacked ${args.unitId} on ${refs.map((r) => r.id).join(" + ")} (worktree ${name}).`);
  return { ok: true, stacked: true, dir: wt.dir, note: `stacked on ${refs.map((r) => r.id).join(", ")}` };
}
