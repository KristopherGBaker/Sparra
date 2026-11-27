import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { workspaceOwnershipRefusal, type OwnershipGateInput, type OwnershipDeps } from "./reset.ts";
import { NO_HOOKS_CONFIG } from "../util/git.ts";

/**
 * `src/build/snapshot.ts` — the build loop's BEST-ROUND RATCHET storage (docs/build-loop.md).
 *
 * After every evaluated round the full workspace state — tracked changes AND untracked non-ignored
 * files — is captured as a commit under the Sparra-owned hidden ref namespace
 * `refs/sparra/snapshots/<runId>/<itemId>/r<N>`, WITHOUT touching HEAD, the current branch, the
 * index, or the working tree: an ABSENT temp `GIT_INDEX_FILE` is initialised from HEAD
 * (`read-tree HEAD`), `add -A` folds in the worktree (gitignore respected), then `write-tree` +
 * `commit-tree` + `update-ref`. A snapshot failure returns `{ok:false}` — it never throws into the
 * loop and never fails the item.
 *
 * On a terminal non-pass the loop restores the best round's snapshot ({@link restoreSnapshot}):
 * the working tree + untracked files are made to match the snapshot tree exactly (files the
 * snapshot lacks are deleted, the rest written from the snapshot), while HEAD, the branch, the
 * index and IGNORED files stay untouched. Destructive, so it is gated by the SAME Sparra-ownership
 * checks as the pivot reset (`workspaceOwnershipRefusal` in build/reset.ts) — but NOT on
 * `git.autoCommit`, since restoring a full tree snapshot doesn't need HEAD == item start. The
 * restore re-verifies the resulting full tree against the snapshot and THROWS on any mismatch, so a
 * half-restored tree is never reported as restored.
 *
 * `exclude` paths (the holdout files) are never captured into a snapshot and never deleted or
 * written by a restore — evaluator-only content must not become readable via `git show <ref>:…`.
 *
 * Every git op runs as `git -C <dir>` through an injectable runner (the reset.ts/integrity.ts deps
 * pattern), and only refs under {@link SNAPSHOT_NAMESPACE} are ever written or deleted.
 */

/** The ONLY ref namespace this module ever writes or deletes under. */
export const SNAPSHOT_NAMESPACE = "refs/sparra/snapshots";

export interface GitRun {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export interface SnapshotDeps extends OwnershipDeps {
  /** Run `git -C <dir> …args` with optional extra env / stdin. Never throws. */
  git: (dir: string, args: string[], opts?: { env?: Record<string, string>; input?: string }) => GitRun;
}

/** Sanitize one ref path component (model-chosen item ids may hold spaces/slashes). Deterministic. */
function refComponent(raw: string): string {
  let s = raw.replace(/[^A-Za-z0-9._-]/g, "-").replace(/\.{2,}/g, "-").replace(/^[.-]+/, "");
  if (s.endsWith(".lock")) s = s.slice(0, -5) + "-lock";
  s = s.replace(/\.+$/, "");
  return s || "_";
}

/** `refs/sparra/snapshots/<runId>/<itemId>` — an item's snapshot ref prefix (no trailing slash). */
export function snapshotItemPrefix(runId: string, itemId: string): string {
  return `${SNAPSHOT_NAMESPACE}/${refComponent(runId)}/${refComponent(itemId)}`;
}

/** `refs/sparra/snapshots/<runId>/<itemId>/r<N>` — one round's snapshot ref. */
export function snapshotRefName(runId: string, itemId: string, round: number): string {
  return `${snapshotItemPrefix(runId, itemId)}/r${round}`;
}

const isNamespaced = (ref: string): boolean => ref.startsWith(`${SNAPSHOT_NAMESPACE}/`) && !ref.includes("..");

/** Repo-relative (POSIX) forms of the `exclude` paths that live inside `top`. */
function relExcludes(top: string, exclude: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const p of exclude ?? []) {
    const abs = path.resolve(p);
    let rel = path.relative(top, abs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      // Also try the realpath form (macOS /var ↔ /private/var).
      try {
        rel = path.relative(top, fs.realpathSync(abs));
      } catch {
        continue;
      }
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    }
    out.push(rel.split(path.sep).join("/"));
  }
  return out;
}

const isExcluded = (rel: string, excludes: readonly string[]): boolean =>
  excludes.some((e) => rel === e || rel.startsWith(`${e}/`));

/** Resolve the git toplevel of `dir` and require `dir` to BE it (a subdir build is unsupported). */
function requireToplevel(dir: string, deps: SnapshotDeps): string {
  const r = deps.git(dir, ["rev-parse", "--show-toplevel"]);
  if (!r.ok) throw new Error("workspace is not a git tree");
  const top = r.stdout.trim();
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  if (real(top) !== real(dir)) throw new Error(`workspace is not the git toplevel (${top})`);
  return top;
}

function must(r: GitRun, what: string): string {
  if (!r.ok) throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  return r.stdout;
}

/** Run `fn` with a fresh, ABSENT temp index path; the temp dir is always removed afterwards. */
function withTempIndex<T>(fn: (env: Record<string, string>) => T): T {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-snapidx-"));
  try {
    return fn({ GIT_INDEX_FILE: path.join(tmp, `index-${crypto.randomBytes(4).toString("hex")}`) });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * The full-tree oid of `dir`'s CURRENT state (tracked changes + untracked non-ignored files, minus
 * `excludes`) via an absent temp index initialised from HEAD — never touches the real index.
 */
function fullTreeOid(dir: string, excludes: readonly string[], deps: SnapshotDeps): string {
  return withTempIndex((env) => {
    const hasHead = deps.hasHead(dir);
    must(deps.git(dir, hasHead ? ["read-tree", "HEAD"] : ["read-tree", "--empty"], { env }), "git read-tree");
    must(deps.git(dir, ["add", "-A"], { env }), "git add -A (temp index)");
    for (const rel of excludes) {
      must(deps.git(dir, ["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", rel], { env }), "git rm --cached (exclude)");
    }
    return must(deps.git(dir, ["write-tree"], { env }), "git write-tree").trim();
  });
}

export interface SnapshotInput {
  workspaceDir: string;
  runId: string;
  itemId: string;
  round: number;
  /** Absolute paths never captured (the holdout files). */
  exclude?: readonly string[];
}

export type SnapshotResult = { ok: true; ref: string; commit: string } | { ok: false; reason: string };

/** Snapshot the workspace to `refs/sparra/snapshots/<run>/<item>/r<N>`. NEVER throws. */
export function snapshotRound(input: SnapshotInput, deps: SnapshotDeps = realSnapshotDeps()): SnapshotResult {
  try {
    const ws = input.workspaceDir;
    const top = requireToplevel(ws, deps);
    const excludes = relExcludes(top, input.exclude);
    const tree = fullTreeOid(ws, excludes, deps);
    const ref = snapshotRefName(input.runId, input.itemId, input.round);
    const parent = deps.hasHead(ws) ? ["-p", "HEAD"] : [];
    const commit = must(
      deps.git(ws, ["commit-tree", tree, ...parent, "-m", `sparra snapshot ${input.runId} ${input.itemId} r${input.round}`], {
        // A fixed identity: snapshot commits must not depend on (or fail for lack of) user config.
        env: {
          GIT_AUTHOR_NAME: "Sparra",
          GIT_AUTHOR_EMAIL: "sparra@localhost",
          GIT_COMMITTER_NAME: "Sparra",
          GIT_COMMITTER_EMAIL: "sparra@localhost",
        },
      }),
      "git commit-tree",
    ).trim();
    must(deps.git(ws, ["update-ref", ref, commit]), "git update-ref");
    return { ok: true, ref, commit };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}

export interface RestoreInput extends OwnershipGateInput {
  /** The snapshot ref to restore (must live under {@link SNAPSHOT_NAMESPACE}). */
  ref: string;
  /** Absolute paths never deleted or written by the restore (the holdout files). */
  exclude?: readonly string[];
}

export type RestoreResult = { restored: true; tree: string } | { restored: false; reason: string };

/**
 * Gate-check, then make the workspace's worktree + untracked files match `ref`'s tree (HEAD, branch,
 * index and ignored files untouched). Any gate false → `{restored:false, reason}` naming the gate,
 * nothing touched. A FAILING restore op THROWS (the caller surfaces it loudly and never claims a
 * restore) — including a post-restore verification mismatch.
 */
export function restoreSnapshot(input: RestoreInput, deps: SnapshotDeps = realSnapshotDeps()): RestoreResult {
  if (!isNamespaced(input.ref)) {
    return { restored: false, reason: `ref "${input.ref}" is outside the Sparra snapshot namespace (${SNAPSHOT_NAMESPACE}/)` };
  }
  const refusal = workspaceOwnershipRefusal(input, deps);
  if (refusal) return { restored: false, reason: refusal };
  const ws = input.workspaceDir!;
  let top: string;
  try {
    top = requireToplevel(ws, deps);
  } catch (e) {
    return { restored: false, reason: (e as Error).message };
  }

  const excludes = relExcludes(top, input.exclude);
  const target = must(deps.git(ws, ["rev-parse", "--verify", "--quiet", `${input.ref}^{tree}`]), `resolve ${input.ref}`).trim();
  const current = fullTreeOid(ws, excludes, deps);
  if (current === target) return { restored: true, tree: target };

  // What differs between the live full tree and the snapshot (-r: files only; no rename pairing).
  const diff = must(
    deps.git(ws, ["diff-tree", "-r", "-z", "--no-renames", "--name-status", current, target]),
    "git diff-tree",
  );
  const parts = diff.split("\0").filter((s, i, a) => !(s === "" && i === a.length - 1));
  const toDelete: string[] = [];
  const toWrite: string[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i]!;
    const rel = parts[i + 1]!;
    if (isExcluded(rel, excludes)) continue;
    if (status.startsWith("D")) toDelete.push(rel);
    else toWrite.push(rel);
  }

  // 1) Delete what the snapshot lacks, then prune directories that became empty (never above ws).
  const parents = new Set<string>();
  for (const rel of toDelete) {
    const abs = path.join(top, rel);
    fs.rmSync(abs, { force: true, recursive: true });
    for (let d = path.dirname(abs); d.startsWith(top + path.sep); d = path.dirname(d)) parents.add(d);
  }
  for (const d of [...parents].sort((a, b) => b.length - a.length)) {
    try {
      fs.rmdirSync(d); // only succeeds when empty — a dir holding ignored files survives
    } catch {
      // non-empty / already gone — fine
    }
  }

  // 2) Write the snapshot's added/modified/type-changed files from a temp index of its tree
  //    (`checkout-index` without `-u` never touches the real index).
  if (toWrite.length) {
    withTempIndex((env) => {
      must(deps.git(ws, ["read-tree", target], { env }), "git read-tree (snapshot)");
      must(deps.git(ws, ["checkout-index", "-f", "-z", "--stdin"], { env, input: toWrite.join("\0") }), "git checkout-index");
    });
  }

  // 3) Verify: the live full tree must now equal the snapshot — never report a half-restore.
  const after = fullTreeOid(ws, excludes, deps);
  if (after !== target) {
    throw new Error(`restore incomplete: workspace tree ${after.slice(0, 12)} ≠ snapshot tree ${target.slice(0, 12)}`);
  }
  return { restored: true, tree: target };
}

/** Optional scope for list/prune: one item's refs; omitted → the whole Sparra snapshot namespace. */
export interface SnapshotScope {
  runId: string;
  itemId: string;
}

function scopePrefix(scope?: SnapshotScope): string {
  return scope ? snapshotItemPrefix(scope.runId, scope.itemId) : SNAPSHOT_NAMESPACE;
}

/** Every snapshot ref in scope (`[]` when `dir` isn't a git repo). Only namespaced refs are returned. */
export function listSnapshotRefs(dir: string, scope?: SnapshotScope, deps: SnapshotDeps = realSnapshotDeps()): string[] {
  const prefix = scopePrefix(scope);
  const r = deps.git(dir, ["for-each-ref", "--format=%(refname)", prefix]);
  if (!r.ok) return [];
  return r.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter((ref) => ref.startsWith(`${prefix}/`) && isNamespaced(ref));
}

export type PruneResult = { ok: true; deleted: string[] } | { ok: false; reason: string; deleted: string[] };

/** Delete the snapshot refs in scope (an item's, or the whole namespace). Never touches any other ref. */
export function pruneSnapshotRefs(dir: string, scope?: SnapshotScope, deps: SnapshotDeps = realSnapshotDeps()): PruneResult {
  const refs = listSnapshotRefs(dir, scope, deps);
  if (!refs.length) return { ok: true, deleted: [] };
  const r = deps.git(dir, ["update-ref", "--stdin"], { input: refs.map((ref) => `delete ${ref}\n`).join("") });
  if (!r.ok) return { ok: false, reason: `git update-ref --stdin failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`, deleted: [] };
  return { ok: true, deleted: refs };
}

/** Env vars that would redirect `git -C <dir>` to another repo/index — never inherited. */
const GIT_REDIRECT_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR", "GIT_PREFIX"];

/** Wire the real git, every op scoped to `dir` via `-C` (never the process cwd). */
export function realSnapshotDeps(): SnapshotDeps {
  const git: SnapshotDeps["git"] = (dir, args, opts = {}) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of GIT_REDIRECT_ENV) delete env[k];
    Object.assign(env, opts.env ?? {});
    // Hookless: a snapshot's commit-tree/update-ref (reference-transaction) and the terminal restore
    // never run a repo hook as the operator.
    const r = spawnSync("git", [...NO_HOOKS_CONFIG, "-C", dir, ...args], {
      encoding: "utf8",
      env,
      input: opts.input,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { ok: r.status === 0, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + (r.error ? String(r.error) : "") };
  };
  return {
    git,
    isGitRepo: (dir) => git(dir, ["rev-parse", "--git-dir"]).ok,
    hasHead: (dir) => git(dir, ["rev-parse", "--verify", "--quiet", "HEAD"]).ok,
    currentBranch: (dir) => {
      const r = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
      return r.ok ? r.stdout.trim() : null;
    },
  };
}
