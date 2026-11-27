import type { Ctx } from "../context.ts";
import { banner, detail, info, ok, warn } from "../util/log.ts";
import { pruneMergedUnitWorktrees, type PruneUnitWorktreesResult, type RemoveUnitWorktreeDeps } from "../build/unitWorktree.ts";

/**
 * `sparra worktree prune --merged [--into <ref>] [--yes]` — the CLI face of
 * `pruneMergedUnitWorktrees`: list (dry-run) or remove every registered unit worktree that is clean
 * and merged. A unit worktree carries a full build (10–14 GB with `.build`), so run it after merging.
 */
export async function cmdWorktreePrune(
  ctx: Ctx,
  opts: { yes?: boolean; into?: string },
  deps: RemoveUnitWorktreeDeps = {}
): Promise<PruneUnitWorktreesResult> {
  banner("WORKTREE PRUNE");
  const r = await pruneMergedUnitWorktrees(ctx, opts, deps);
  if (!r.candidates.length && !r.kept.length && !r.failed.length) {
    info("No registered unit worktrees.");
    return r;
  }
  for (const k of r.kept) detail(`keep ${k.name}: ${k.reason}`);
  // Failures include registry records that fail the ownership check — reported (and exit nonzero)
  // in a dry run too, since they will never be pruned.
  const reportFailed = () => {
    for (const f of r.failed) warn(`could not remove ${f.name}: ${f.message}`);
    if (r.failed.length) process.exitCode = 1;
  };
  if (r.dryRun) {
    for (const n of r.candidates) detail(`would remove ${n}`);
    info(r.candidates.length ? `Dry run — ${r.candidates.length} merged unit worktree(s). Re-run with --yes to remove them.` : "Nothing merged to prune.");
    reportFailed();
    return r;
  }
  for (const n of r.removed) ok(`removed ${n}`);
  reportFailed();
  return r;
}
