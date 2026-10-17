import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** A git runner `(cwd, args) → { ok, out }` (stdout only). Injectable so the resolution is unit-testable. */
export type CallRootGit = (cwd: string, args: string[]) => { ok: boolean; out: string };

export interface CallRootDeps {
  git?: CallRootGit;
  /** `"dir" | "file"` for an existing path, `undefined` when nothing exists there. */
  kind?: (p: string) => "dir" | "file" | undefined;
  /** Canonicalize a path (symlinks resolved); falls back to `path.resolve` when it can't. */
  realpath?: (p: string) => string;
}

export interface CallRoot {
  /** The project root this call's `Ctx` (config + every `.sparra/` path) is loaded from. */
  root: string;
  /** The ABSOLUTE artifact workspace handed to `runRole` (`undefined` when none was supplied). */
  workspace?: string;
}

const defaultGit: CallRootGit = (cwd, args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { ok: r.status === 0, out: r.stdout || "" };
};

const defaultKind = (p: string): "dir" | "file" | undefined => {
  try {
    return fs.statSync(p).isDirectory() ? "dir" : "file";
  } catch {
    return undefined;
  }
};

const defaultRealpath = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

const isWithin = (child: string, parent: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/**
 * Resolve the project root for ONE MCP tool call from the server's launch root and the call's
 * `workspace`. The MCP server's own root (`--root`, else its process cwd) is ARBITRARY — Claude Code
 * launched from `/Applications/Pen.app` gave the server that cwd, so a call naming a real repo as
 * `workspace` resolved its contract against Pen.app and tried to `mkdir /Applications/Pen.app/.sparra`.
 * A `workspace` therefore owns the call's project context:
 *
 * - no `workspace` → `{ root: serverRoot }` (the pre-existing behavior, untouched);
 * - a relative `workspace` resolves against `serverRoot` (then follows the rules below);
 * - a `workspace` that does not exist / is not a directory THROWS, naming the resolved absolute path
 *   (the caller runs this before loading ctx, probing, or any session — zero model spend);
 * - inside a git repo → the root is the repo's `git rev-parse --show-toplevel` (a SUBDIRECTORY
 *   workspace stays the role's workspace; the repo becomes the root);
 * - a LINKED git worktree (incl. a subdir of one) → the root is the MAIN repo's toplevel, the parent
 *   of `--git-common-dir` — that repo owns `.sparra/config.yaml` and the unit worktrees, exactly as
 *   the CLI's `cd <main> && sparra role run --workspace <linked>` anchors it (a bare-repo common dir
 *   has no main checkout, so the worktree's own toplevel is used instead);
 * - not in any git repo → the root is the workspace dir itself.
 *
 * The root keeps the caller's spelling of the path where it is an ancestor of the workspace (git
 * reports realpaths — `/private/var/…` for `/var/…` on macOS — and a spelling mismatch would make an
 * in-place run look like a cross-tree one downstream, where `workspace !== ctx.root` is compared).
 */
export function resolveCallRoot(serverRoot: string, workspace?: string, deps: CallRootDeps = {}): CallRoot {
  if (!workspace) return { root: serverRoot, workspace };
  const git = deps.git ?? defaultGit;
  const kind = deps.kind ?? defaultKind;
  const realpath = deps.realpath ?? defaultRealpath;

  const abs = path.resolve(serverRoot, workspace);
  const k = kind(abs);
  if (k === undefined) throw new Error(`workspace does not exist: "${workspace}" resolved to ${abs}.`);
  if (k !== "dir") throw new Error(`workspace is not a directory: "${workspace}" resolved to ${abs}.`);

  const top = git(abs, ["rev-parse", "--show-toplevel"]);
  const toplevel = top.ok ? top.out.trim() : "";
  if (!toplevel) return { root: abs, workspace: abs };

  // Query from the toplevel so git's (possibly relative) answers are relative to a known dir.
  let projectRoot = toplevel;
  const dirs = git(toplevel, ["rev-parse", "--git-dir", "--git-common-dir"]);
  const [gitDir, commonDir] = dirs.ok ? dirs.out.split("\n").map((l) => l.trim()) : [];
  if (gitDir && commonDir) {
    const absGitDir = path.resolve(toplevel, gitDir);
    const absCommon = path.resolve(toplevel, commonDir);
    if (absGitDir !== absCommon && path.basename(absCommon) === ".git") projectRoot = path.dirname(absCommon);
  }

  // Re-spell the root in the caller's form when it is an ancestor-or-self of the workspace.
  const realAbs = realpath(abs);
  const realRoot = realpath(projectRoot);
  const root = isWithin(realAbs, realRoot) ? path.resolve(abs, path.relative(realAbs, realRoot)) : projectRoot;
  return { root, workspace: abs };
}
