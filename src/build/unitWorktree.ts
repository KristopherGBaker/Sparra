import fs from "node:fs";
import path from "node:path";
import type { Ctx } from "../context.ts";
import { exists } from "../util/io.ts";
import {
  addExistingBranchWorktree,
  addNamedWorktree,
  branchExists,
  checkSubmodulesForRemoval,
  defaultBranch,
  deleteBranch,
  isBranchMerged,
  gitToplevel,
  isDirty,
  listWorktrees,
  pruneWorktrees,
  removeWorktree,
} from "../util/git.ts";

/**
 * Persistent per-unit WRITER worktrees (U-W, reflect finding U8).
 *
 * `useWorktree` (see roleRun.ts) is a JUDGE-only, THROWAWAY WIP snapshot: created and torn down
 * within one run, registered nowhere. A GENERATOR that iterates a unit across rounds wants the
 * opposite — a NAMED, durable tree whose WIP survives round N → N+1, provisioned once, torn down
 * explicitly on accept/abandon. This module owns that registry (persisted in the build store so
 * reuse survives a process restart) and the create/reuse/dispose lifecycle. The role-runner
 * (`runRoleInUnitWorktree`) wires a generator's `unitWorktree` request through here, then delegates
 * to the ordinary in-place run with the worktree as its workspace — so the existing linked-worktree
 * paths (dep provisioning, the writer guard scoped to the tree, holdout exclusion) all apply
 * unchanged, and the boundary is that tree.
 */

/** The `sparra/` branch prefix a unit worktree's branch is cut on — keeps every unit tree on a
 *  Sparra branch (never the user's main), matching the build loop's own branch convention. */
export const UNIT_WORKTREE_BRANCH_PREFIX = "sparra/";

/** The branch a unit worktree named `name` lives on. */
export function unitWorktreeBranch(name: string): string {
  return `${UNIT_WORKTREE_BRANCH_PREFIX}${name}`;
}

/**
 * Validate a `unitWorktree` name BEFORE any git/fs action. Returns a clear error message, or `null`
 * when the name is safe to turn into a `sparra/<name>` branch + a sibling dir. Rejects: empty /
 * whitespace-only, embedded whitespace, path separators (`/`, `\`), `..` (path traversal AND an
 * illegal git-ref token), absolute paths, a leading `-` (arg-injection into git), a leading/trailing
 * `.` (an illegal git-ref component), and any character outside `[A-Za-z0-9._-]` (which also covers
 * the git-ref-invalid `~^:?*[` and control chars). Deliberately an allowlist — default-deny.
 */
export function validateUnitWorktreeName(name: unknown): string | null {
  if (typeof name !== "string" || name.length === 0) return "name is empty";
  if (name.trim().length === 0) return "name is only whitespace";
  if (/\s/.test(name)) return "name contains whitespace";
  if (name.includes("/") || name.includes("\\")) return "name contains a path separator";
  if (name.includes("..")) return "name contains '..' (path traversal / invalid git ref)";
  if (path.isAbsolute(name)) return "name is an absolute path";
  if (name.startsWith("-")) return "name starts with '-' (would be read as a git flag)";
  if (name.startsWith(".") || name.endsWith(".")) return "name starts or ends with '.' (invalid git ref)";
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return "name has invalid characters (allowed: letters, digits, '.', '_', '-')";
  return null;
}

/** Deterministic sibling dir for a unit worktree (same volume as the source, so COW dep copies stay
 *  cheap). Name-based (no random token) so two DIFFERENT names get DIFFERENT dirs (distinct write
 *  boundaries) and the same name recomputes the same path. */
export function defaultUnitWorktreeDir(src: string, name: string): string {
  return path.join(path.dirname(src), `${path.basename(src)}-unit-${name}`);
}

/** Injectable git/fs seams — tests use a throwaway repo + fakes; no live model, no real deps. */
export interface UnitWorktreeDeps {
  addWorktreeFn?: typeof addNamedWorktree;
  addExistingBranchWorktreeFn?: typeof addExistingBranchWorktree;
  pruneWorktreesFn?: typeof pruneWorktrees;
  branchExistsFn?: typeof branchExists;
  existsFn?: (p: string) => boolean;
  worktreeDirFn?: (src: string, name: string) => string;
  listWorktreesFn?: typeof listWorktrees;
  /** RESUME opt-in: VERIFY a registered reuse entry is still a live worktree on the expected branch
   *  before handing it back. A stale entry (dir removed, or checked out on another branch) is
   *  repaired/recreated under the same identity instead of returned as `created:false`. Default
   *  (false) keeps the fast registry-hit reuse the generator role relies on (no extra fs/git probe). */
  reverifyReuse?: boolean;
  /** The ref a FRESH unit branch is cut from (default `HEAD`). Conduct stacking passes a dependency's
   *  `sparra/<name>` branch so the dependent starts on a tree that holds its dependency's work. Ignored
   *  on a reuse, and on a repair that re-attaches a surviving branch. */
  baseRef?: string;
}

export interface EnsureUnitWorktreeResult {
  /** The worktree's cwd (where the generator runs). */
  dir: string;
  /** The `sparra/<name>` branch it lives on. */
  branch: string;
  /** The source checkout it was cut from (`req.workspace ?? ctx.root`). */
  src: string;
  /** True the FIRST time (created now); false on a reuse. */
  created: boolean;
}

/**
 * Ensure the persistent unit worktree `name` exists, creating it on first use and reusing the
 * registered one thereafter. Validates the name first (throws on any invalid name), REFUSES to
 * adopt a foreign dir/branch (a target dir or `sparra/<name>` branch that already exists but is NOT
 * in the registry throws), then on first use `git worktree add -b`s the tree and registers it in the
 * build store (persisted so reuse survives a restart). Dep provisioning is NOT done here — the
 * delegate (`runRoleInPlace`) provisions the linked worktree via the existing path. Never mutates
 * unrelated build state (branch/workspaceDir/etc.).
 *
 * SELF-HEAL: when the target dir already exists but `name` isn't in the registry (the registry
 * write is a full `state.json` read-modify-write, so concurrent `--unit-worktree` generators can
 * race and the last writer's save clobbers an earlier writer's entry — see the module doc), we
 * don't blindly refuse. We ask git ground truth (`listWorktreesFn`, default `listWorktrees`)
 * whether the dir is a LIVE linked worktree checked out on EXACTLY `sparra/<name>`. If so, the dir
 * is unambiguously ours — a registry entry a racing writer dropped, not foreign state — so we
 * ADOPT it: repair the registry entry, persist, and return `{ created: false }` instead of
 * throwing. Anything short of that exact match (a plain directory, or a worktree on some OTHER
 * branch) still throws — the refuse-to-adopt-foreign-state guard is narrowed, never removed.
 *
 * REVERIFY (opt-in via `deps.reverifyReuse`, used by `conduct --resume`): a REGISTERED reuse entry is
 * normally handed back on a cheap registry hit (the generator role reuses its tree across rounds with
 * no fs/git probe). But a resume may run long after the tree was created — the dir could have been
 * removed, or the branch re-checked-out elsewhere. With `reverifyReuse`, the registry hit is VERIFIED
 * against git ground truth (dir exists AND is a live worktree on exactly `sparra/<name>`); a stale
 * entry is dropped + pruned and the tree RECREATED under the same identity (re-attaching a surviving
 * branch if one is present, so committed WIP is preserved) rather than returned pointing at nothing.
 */
/**
 * Paths the brief/contract NAMES that exist in the source tree's WIP but are ABSENT from the unit
 * worktree — the silent asymmetry between the two worktree kinds, made visible.
 *
 * A unit worktree is a NEW BRANCH CUT FROM HEAD (`addNamedWorktree`), so uncommitted and untracked
 * files do not travel into it. A judge's `--worktree` snapshot is WIP-FAITHFUL (`addWipWorktree`
 * commits a throwaway snapshot). Both are deliberate — a durable branch should not inherit stray
 * WIP, and a judge must grade what you are actually building — but nothing connected the two, so a
 * contract could pin a fixture that the judge would see and the generator simply does not have. In
 * the field that was a captured API-response fixture, still untracked: the generator would have run
 * a long way before failing that assertion, or invented a substitute.
 *
 * Deliberately NARROW, because a warning nobody reads is worse than none: only paths the brief or
 * contract actually names, matched on the repo-relative path (never a bare basename, which would
 * fire on every `README.md`). Pure — the caller supplies the WIP list and the existence probe.
 */
export function unitWorktreeWipGap(args: {
  /** Absolute WIP paths in the SOURCE tree (`changedFiles(src)`: modified + untracked). */
  srcWip: string[];
  src: string;
  worktreeDir: string;
  /** The brief + contract the role will work from. */
  text: string;
  existsFn?: (p: string) => boolean;
}): string[] {
  const text = args.text ?? "";
  if (!text.trim()) return [];
  const existsFn = args.existsFn ?? exists;
  const gap: string[] = [];
  for (const abs of args.srcWip) {
    const rel = path.relative(args.src, abs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    if (!text.includes(rel)) continue; // not named in the work the role was given
    if (existsFn(path.join(args.worktreeDir, rel))) continue; // it made it into the tree after all
    gap.push(rel);
    if (gap.length >= 10) break;
  }
  return gap;
}

/** The one-line warning for a non-empty {@link unitWorktreeWipGap}; `undefined` when there is none. */
export function unitWorktreeWipWarning(gap: string[], name: string): string | undefined {
  if (!gap.length) return undefined;
  return (
    `unit worktree "${name}" was branched from HEAD, so ${gap.length} path(s) your brief/contract NAMES ` +
    `exist only as uncommitted work in the source tree and are MISSING here: ${gap.join(", ")}. ` +
    `A judge's --worktree snapshot WOULD see them, so the generator and its grader disagree about the ` +
    `tree. Commit them in the source (or drop them from the contract) before the round.`
  );
}

export async function ensureUnitWorktree(
  ctx: Ctx,
  name: string,
  src: string,
  deps: UnitWorktreeDeps = {}
): Promise<EnsureUnitWorktreeResult> {
  const err = validateUnitWorktreeName(name);
  if (err) throw new Error(`invalid unitWorktree name ${JSON.stringify(name)}: ${err}.`);

  const branch = unitWorktreeBranch(name);
  const existsFn = deps.existsFn ?? exists;
  const branchExistsFn = deps.branchExistsFn ?? branchExists;
  const addWorktreeFn = deps.addWorktreeFn ?? addNamedWorktree;
  const addExistingBranchWorktreeFn = deps.addExistingBranchWorktreeFn ?? addExistingBranchWorktree;
  const pruneWorktreesFn = deps.pruneWorktreesFn ?? pruneWorktrees;
  const listWorktreesFn = deps.listWorktreesFn ?? listWorktrees;
  const wtDir = (deps.worktreeDirFn ?? defaultUnitWorktreeDir)(src, name);

  /** True when `dir` is a LIVE linked worktree of `from` checked out on EXACTLY our `branch`. */
  const isLiveOnBranch = (dir: string, from: string): boolean =>
    existsFn(dir) &&
    listWorktreesFn(from).some((w) => path.resolve(w.path) === path.resolve(dir) && w.branch === branch);

  const registry = ctx.store.data.build.unitWorktrees ?? {};
  const existing = registry[name];
  let repairing = false;
  if (existing) {
    if (!deps.reverifyReuse) {
      // Fast registry-hit reuse: same dir, same branch — the generator's prior WIP is still there.
      // (No fs/git probe — the generator role relies on this cheap path across rounds.)
      return { dir: existing.dir, branch: existing.branch, src: existing.src, created: false };
    }
    // RESUME reuse: VERIFY the registered tree is still live on the expected branch before reusing.
    if (existing.branch === branch && isLiveOnBranch(existing.dir, existing.src ?? src)) {
      return { dir: existing.dir, branch: existing.branch, src: existing.src, created: false };
    }
    // Stale entry (dir removed, or now on another branch): drop it, prune git's dangling registration,
    // and fall through to recreate under the SAME name/branch (reusing a surviving branch if present).
    repairing = true;
    const dropped = { ...registry };
    delete dropped[name];
    ctx.store.data.build.unitWorktrees = dropped;
    pruneWorktreesFn(existing.src ?? src);
  }

  const currentRegistry = ctx.store.data.build.unitWorktrees ?? {};

  // No adopting foreign state: a pre-existing dir not in OUR registry is someone else's — UNLESS
  // git ground truth confirms it's a live worktree on EXACTLY our branch, in which case it's OUR
  // own tree whose registry entry a racing writer dropped (see the doc comment above). Self-heal by
  // adopting: repair + persist the entry, return created:false. Anything less exact (no worktree at
  // that path, or a worktree on some other branch) falls through to the original refusal.
  if (existsFn(wtDir)) {
    if (isLiveOnBranch(wtDir, src)) {
      ctx.store.data.build.unitWorktrees = { ...currentRegistry, [name]: { dir: wtDir, branch, src } };
      await ctx.store.save();
      return { dir: wtDir, branch, src, created: false };
    }
    throw new Error(
      `unitWorktree ${JSON.stringify(name)}: target path already exists and is not a registered unit worktree: ${wtDir}. ` +
        `Refusing to adopt it — remove it, or pick another name.`
    );
  }
  // A surviving `sparra/<name>` branch is foreign on a FRESH create (refuse), but on a REPAIR it's our
  // own — the worktree dir vanished while the branch (with committed WIP) lived; re-attach a tree to it.
  const branchLives = branchExistsFn(src, branch);
  let added: { ok: boolean; out: string };
  if (branchLives && !repairing) {
    throw new Error(
      `unitWorktree ${JSON.stringify(name)}: branch ${branch} already exists and is not a registered unit worktree. ` +
        `Refusing to adopt it — delete it, or pick another name.`
    );
  }
  added = branchLives
    ? addExistingBranchWorktreeFn(src, wtDir, branch)
    : deps.baseRef
      ? addWorktreeFn(src, wtDir, branch, deps.baseRef)
      : addWorktreeFn(src, wtDir, branch);
  if (!added.ok) {
    throw new Error(`unitWorktree ${JSON.stringify(name)}: could not create the worktree at ${wtDir} on ${branch}: ${added.out.trim()}`);
  }
  ctx.store.data.build.unitWorktrees = { ...currentRegistry, [name]: { dir: wtDir, branch, src } };
  await ctx.store.save();
  return { dir: wtDir, branch, src, created: true };
}

/** Where a unit branch counts as merged: `into` when given, else the default branch + the source
 *  checkout's HEAD (deduped, empty entries dropped). */
function mergeTargets(src: string, into: string | undefined, defaultBranchFn: typeof defaultBranch): string[] {
  if (into) return [into];
  return [...new Set([defaultBranchFn(src), "HEAD"].filter(Boolean))];
}

/** Injectable git seams for disposal — tests inject fakes so no real repo is required. */
export interface RemoveUnitWorktreeDeps {
  isDirtyFn?: typeof isDirty;
  defaultBranchFn?: typeof defaultBranch;
  isBranchMergedFn?: typeof isBranchMerged;
  removeWorktreeFn?: typeof removeWorktree;
  deleteBranchFn?: typeof deleteBranch;
  /** Git ground truth for the ownership check (default `listWorktrees`). */
  listWorktreesFn?: typeof listWorktrees;
  /** Path canonicalizer for the ownership check (default `fs.realpathSync`). */
  realpathFn?: (p: string) => string;
  /** A checkout's git top level, or null when it isn't in a repo (default `gitToplevel`). */
  gitToplevelFn?: (dir: string) => string | null;
  /** Existence probe for the stale-registration case (default `exists`). */
  existsFn?: (p: string) => boolean;
  /** The submodule safety check run before a non-force removal (default `checkSubmodulesForRemoval`). */
  checkSubmodulesFn?: typeof checkSubmodulesForRemoval;
}

/** The refusal message when a unit worktree's submodules would lose work on removal. */
function submoduleRefusal(name: string, dir: string, problems: string[]): string {
  return (
    `unit worktree ${JSON.stringify(name)} (${dir}) has submodule work that removal would lose: ${problems.join("; ")}. ` +
    `Refusing to remove. Commit or discard the work inside the submodule and check it out at its pinned commit ` +
    `(\`git submodule update --recursive\`), or pass force.`
  );
}

/** Realpath `p`; a missing leaf resolves through its parent (a vanished tree dir still compares). */
function canonical(p: string, realpathFn: (p: string) => string): string {
  try {
    return realpathFn(p);
  } catch {
    try {
      return path.join(realpathFn(path.dirname(p)), path.basename(p));
    } catch {
      return path.resolve(p);
    }
  }
}

/**
 * The OWNERSHIP check run before any unit-worktree removal. `state.json`'s registry is persisted,
 * hand-editable data, so a record is never trusted as a deletion target: the creation invariants are
 * re-derived from the NAME and from git ground truth. Returns `null` when every one holds, else the
 * reason to refuse (nothing is touched):
 *   - the name is a valid unit-worktree name;
 *   - `branch` is exactly the name-derived `sparra/<name>`;
 *   - `src` realpaths to the top level of a real git repository (`git rev-parse --show-toplevel`) —
 *     `ctx.root` or a run_role `workspace` override, whichever `ensureUnitWorktree` was given;
 *   - `dir` realpaths to the name-derived sibling dir `defaultUnitWorktreeDir(src, name)`;
 *   - `git -C <src> worktree list` lists that dir as a LINKED worktree (not the main one), checked
 *     out on exactly that branch.
 */
export function verifyUnitWorktreeRecord(
  name: string,
  rec: { dir?: unknown; branch?: unknown; src?: unknown } | undefined,
  deps: OwnershipDeps = {}
): string | null {
  return checkUnitWorktreeRecord(name, rec, deps).problem;
}

type OwnershipDeps = Pick<RemoveUnitWorktreeDeps, "listWorktreesFn" | "realpathFn" | "gitToplevelFn">;

/** {@link verifyUnitWorktreeRecord}, also telling whether ONLY the git-listing check failed
 *  (`gitOnly`) — every name-derived invariant held, but git lists no worktree at that dir. */
function checkUnitWorktreeRecord(
  name: string,
  rec: { dir?: unknown; branch?: unknown; src?: unknown } | undefined,
  deps: OwnershipDeps
): { problem: string | null; gitOnly: boolean } {
  const problem = (p: string | null, gitOnly = false) => ({ problem: p, gitOnly });
  const realpathFn = deps.realpathFn ?? ((p: string) => fs.realpathSync(p));
  const listWorktreesFn = deps.listWorktreesFn ?? listWorktrees;
  const gitToplevelFn = deps.gitToplevelFn ?? gitToplevel;
  const nameErr = validateUnitWorktreeName(name);
  if (nameErr) return problem(`the registry name is invalid (${nameErr})`);
  if (!rec || typeof rec.dir !== "string" || typeof rec.branch !== "string" || typeof rec.src !== "string") {
    return problem("the registry record is malformed");
  }
  const branch = unitWorktreeBranch(name);
  if (rec.branch !== branch) return problem(`its branch ${JSON.stringify(rec.branch)} is not the name-derived ${branch}`);
  // `src` may be any checkout `ensureUnitWorktree` accepted (`ctx.root`, or a run_role `workspace`
  // override) — so it is proven from git, not compared to ctx.root: it must be a real repo's top level.
  const srcReal = canonical(rec.src, realpathFn);
  const top = gitToplevelFn(rec.src);
  if (!top || canonical(top, realpathFn) !== srcReal) return problem(`its src ${rec.src} is not the top level of a git repository`);
  const expectedDir = canonical(defaultUnitWorktreeDir(srcReal, name), realpathFn);
  if (canonical(rec.dir, realpathFn) !== expectedDir) return problem(`its dir ${rec.dir} is not the name-derived ${expectedDir}`);
  const all = listWorktreesFn(rec.src);
  const idx = all.findIndex((w) => canonical(w.path, realpathFn) === expectedDir);
  // The first `git worktree list` entry is the MAIN worktree — never a unit tree.
  if (idx < 0) return problem(`git does not list ${rec.dir} as a linked worktree of ${rec.src}`, true);
  if (idx === 0) return problem(`${rec.dir} is the main worktree of ${rec.src}, not a linked unit worktree`);
  const listed = all[idx]!;
  if (listed.branch !== branch) return problem(`git has ${rec.dir} checked out on ${listed.branch ?? "a detached HEAD"}, not ${branch}`);
  return problem(null);
}

/** A record whose name-derived invariants all hold but whose tree is GONE (no dir, and git lists no
 *  worktree there — e.g. an interrupted teardown already pruned). Its registration can be dropped
 *  safely, touching nothing in git; the branch is left (its ownership can't be proven from a tree). */
function isStaleRegistration(
  check: { problem: string | null; gitOnly: boolean },
  rec: { dir: string },
  existsFn: (p: string) => boolean
): boolean {
  return check.problem !== null && check.gitOnly && !existsFn(rec.dir);
}

/** The refusal message for a record that fails {@link verifyUnitWorktreeRecord}. */
function ownershipRefusal(name: string, why: string): string {
  return (
    `refusing to remove unit worktree ${JSON.stringify(name)}: the state.json registry record does not match what ` +
    `Sparra created — ${why}. Nothing was removed. Inspect it with \`git worktree list\`, and remove it by hand if it is yours.`
  );
}

export interface RemoveUnitWorktreeResult {
  ok: boolean;
  message: string;
  removedDir?: string;
  removedBranch?: string;
}

/**
 * WIP-safe teardown of the unit worktree `name`: removes the worktree, deletes its branch, and drops
 * the registry entry. By DEFAULT it REFUSES a dirty tree (uncommitted changes) and an unmerged
 * branch (git's own `-d` safety), each overridable ONLY by `force`. An unknown name is a clear error
 * listing the known names (nothing is removed, the registry is untouched). A record that fails the
 * ownership check ({@link verifyUnitWorktreeRecord}) is refused the same way — even with `force`,
 * which overrides only the dirty/unmerged safeties, never ownership. On `force` the worktree
 * is force-removed and the branch `-D`-deleted.
 *
 * SUBMODULES: git refuses to remove a worktree with an initialized submodule unless `--force`d, so
 * the non-force path first runs {@link checkSubmodulesForRemoval}. Any problem (a submodule dirty,
 * off its pinned commit, uninitialized next to an initialized one, conflicted, or a git error) is
 * refused, naming the submodule and the reason. Only when every check passes (submodules, dirty
 * tree, merged branch) is a tree with initialized submodules removed with `--force`; without
 * submodules the removal is exactly as before.
 *
 * If git fails to remove the tree, the registry entry and the branch are KEPT (the tree is still
 * there) and git's output is returned. Once the tree is gone the entry is dropped, even if the branch
 * delete then fails (that is reported with `ok: false`).
 */
export async function removeUnitWorktree(
  ctx: Ctx,
  name: string,
  opts: { force?: boolean; into?: string } = {},
  deps: RemoveUnitWorktreeDeps = {}
): Promise<RemoveUnitWorktreeResult> {
  const registry = ctx.store.data.build.unitWorktrees ?? {};
  const rec = registry[name];
  if (!rec) {
    const known = Object.keys(registry);
    return {
      ok: false,
      message: `unknown unit worktree ${JSON.stringify(name)}. Known: ${known.length ? known.join(", ") : "(none)"}.`,
    };
  }

  // Ownership first, before ANY git probe or removal: a tampered record is refused untouched (and its
  // registration kept, so the human sees it).
  const check = checkUnitWorktreeRecord(name, rec, deps);
  if (check.problem) {
    if (isStaleRegistration(check, rec, deps.existsFn ?? exists)) {
      const next = { ...registry };
      delete next[name];
      ctx.store.data.build.unitWorktrees = next;
      await ctx.store.save();
      return {
        ok: true,
        message:
          `unit worktree ${JSON.stringify(name)} is already gone (${rec.dir} absent, not listed by git); dropped its ` +
          `registration only. Branch ${rec.branch} was left untouched — delete it by hand if it is yours.`,
      };
    }
    return { ok: false, message: ownershipRefusal(name, check.problem) };
  }

  const force = !!opts.force;
  const isDirtyFn = deps.isDirtyFn ?? isDirty;
  const defaultBranchFn = deps.defaultBranchFn ?? defaultBranch;
  const isBranchMergedFn = deps.isBranchMergedFn ?? isBranchMerged;
  const removeWorktreeFn = deps.removeWorktreeFn ?? removeWorktree;
  const deleteBranchFn = deps.deleteBranchFn ?? deleteBranch;

  // Submodules first: they decide whether the removal needs `--force`, which is only earned when no
  // submodule holds work (see checkSubmodulesForRemoval). Skipped under user force (today's semantics).
  const subs = force ? null : (deps.checkSubmodulesFn ?? checkSubmodulesForRemoval)(rec.dir);
  if (subs && subs.problems.length) {
    return { ok: false, message: submoduleRefusal(name, rec.dir, subs.problems) };
  }
  // Refuse a dirty tree unless forced — never silently discard uncommitted WIP.
  if (!force && isDirtyFn(rec.dir)) {
    return {
      ok: false,
      message: `unit worktree ${JSON.stringify(name)} has uncommitted changes (${rec.dir}); refusing to remove. Commit/stash the work, or pass force.`,
    };
  }
  // Refuse an unmerged branch unless forced (the `git branch -d` safety) — never lose unmerged commits.
  // "Merged" = the branch tip is an ancestor of one of the targets: the default branch, or the HEAD of
  // the checkout the unit was cut from (an integration branch the conductor merges units into — the
  // default branch alone refused every such unit). Either way no commit of the unit is lost.
  const targets = mergeTargets(rec.src, opts.into, defaultBranchFn);
  if (!force && !targets.some((t) => isBranchMergedFn(rec.src, rec.branch, t))) {
    return {
      ok: false,
      message:
        `unit worktree ${JSON.stringify(name)} branch ${rec.branch} is not merged into ${targets.join(" or ") || "the default branch"}; ` +
        `refusing to remove. Merge it first, pass into=<branch> naming where it was merged, or pass force.`,
    };
  }

  // `--force` for user force, or for initialized submodules once every check above has passed (git
  // refuses those trees otherwise). One call, never retried with force on a different refusal.
  const rmWt = removeWorktreeFn(rec.src, rec.dir, force || !!subs?.hasInitialized);
  if (!rmWt.ok) {
    // The tree is still there: keep its registration and its branch so the human (or a retry) sees it.
    return {
      ok: false,
      message:
        `could not remove unit worktree ${JSON.stringify(name)} (${rec.dir}): ${rmWt.out.trim() || "git worktree remove failed"}. ` +
        `Its registration and branch ${rec.branch} were kept — fix the cause and retry.`,
    };
  }
  const delBr = deleteBranchFn(rec.src, rec.branch, force);
  // The tree is gone, so drop the registration even if the branch delete failed — a lingering entry
  // for a removed tree is worse than a best-effort git failure the message surfaces.
  const next = { ...registry };
  delete next[name];
  ctx.store.data.build.unitWorktrees = next;
  await ctx.store.save();

  return {
    ok: delBr.ok,
    message: delBr.ok
      ? `removed unit worktree ${JSON.stringify(name)} (${rec.dir}) and its branch ${rec.branch}.`
      : `removed unit worktree ${JSON.stringify(name)} (${rec.dir}) and dropped its registration, but could not delete branch ${rec.branch}: ${delBr.out.trim()}.`,
    removedDir: rec.dir,
    removedBranch: rec.branch,
  };
}

export interface PruneUnitWorktreesResult {
  dryRun: boolean;
  /** Registered unit worktrees that are clean and merged — removed with `yes`. */
  candidates: string[];
  /** Kept, with why (submodule work / dirty / unmerged). */
  kept: Array<{ name: string; reason: string }>;
  removed: string[];
  failed: Array<{ name: string; message: string }>;
}

/**
 * `sparra worktree prune --merged [--into <ref>] [--yes]` — remove every registered unit worktree
 * whose tree is clean and whose branch is merged (see `removeUnitWorktree`). Dry-run by default.
 * Never forces on the user's behalf: a dirty tree, an unmerged branch, or a submodule that fails
 * {@link checkSubmodulesForRemoval} is always kept (with the reason, dry run included), and a record
 * that fails the ownership check is reported in `failed` without being touched. A clean, merged tree
 * with initialized submodules is removed the way `removeUnitWorktree` removes it.
 */
export async function pruneMergedUnitWorktrees(
  ctx: Ctx,
  opts: { yes?: boolean; into?: string } = {},
  deps: RemoveUnitWorktreeDeps = {}
): Promise<PruneUnitWorktreesResult> {
  const registry = ctx.store.data.build.unitWorktrees ?? {};
  const isDirtyFn = deps.isDirtyFn ?? isDirty;
  const defaultBranchFn = deps.defaultBranchFn ?? defaultBranch;
  const isBranchMergedFn = deps.isBranchMergedFn ?? isBranchMerged;
  const checkSubmodulesFn = deps.checkSubmodulesFn ?? checkSubmodulesForRemoval;
  const res: PruneUnitWorktreesResult = { dryRun: !opts.yes, candidates: [], kept: [], removed: [], failed: [] };
  for (const [name, rec] of Object.entries(registry)) {
    // A record that fails the ownership check is never a candidate; it is reported as failed (the
    // CLI exits nonzero), dry-run or not, and nothing of it is touched.
    const check = checkUnitWorktreeRecord(name, rec, deps);
    if (check.problem) {
      if (isStaleRegistration(check, rec, deps.existsFn ?? exists)) {
        res.kept.push({ name, reason: `its tree is already gone — drop the registration with \`sparra role rm-worktree --name ${name}\`` });
      } else {
        res.failed.push({ name, message: ownershipRefusal(name, check.problem) });
      }
      continue;
    }
    // The same submodule check removeUnitWorktree runs, so a dry run already shows why it is kept.
    const subs = checkSubmodulesFn(rec.dir);
    if (subs.problems.length) {
      res.kept.push({ name, reason: subs.problems.join("; ") });
      continue;
    }
    if (isDirtyFn(rec.dir)) {
      res.kept.push({ name, reason: `uncommitted changes in ${rec.dir}` });
      continue;
    }
    const targets = mergeTargets(rec.src, opts.into, defaultBranchFn);
    if (!targets.some((t) => isBranchMergedFn(rec.src, rec.branch, t))) {
      res.kept.push({ name, reason: `${rec.branch} not merged into ${targets.join(" or ")}` });
      continue;
    }
    res.candidates.push(name);
  }
  if (!opts.yes) return res;
  for (const name of res.candidates) {
    const r = await removeUnitWorktree(ctx, name, { into: opts.into }, deps);
    if (r.ok) res.removed.push(name);
    else res.failed.push({ name, message: r.message });
  }
  return res;
}
