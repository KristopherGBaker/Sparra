import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { verifyUnitWorktreeRecord } from "./unitWorktree.ts";
import { scanScratch, type DiskHintScans, type ScratchScanOpts } from "../util/scratch.ts";

/**
 * Read-only listing of the big build-output folders inside THIS repo's registered unit worktrees.
 *
 * Why: a role was refused for low disk and told to run `sparra gc --yes`, which had 0 KB to reclaim,
 * while the loop's own unit worktrees held tens of GB of `node_modules` / `.build` / `DerivedData`.
 * gc deletes only orphaned role scratch, so it now also NAMES these folders (biggest first) and
 * prints the existing command that removes each worktree. Nothing here deletes or writes anything.
 *
 * Bounds: the search for build folders goes at most {@link BUILD_DIR_SEARCH_DEPTH} levels below a
 * worktree root and visits at most {@link BUILD_DIR_SEARCH_MAX_ENTRIES} entries; every size walk
 * shares one wall-clock budget ({@link BUILD_DIR_BUDGET_MS}). Past it the listing is marked
 * `partial` and the sizes measured so far are kept. Symlinks are never followed (lstat throughout).
 */

/** Folder names treated as build output. */
export const BUILD_DIR_NAMES: readonly string[] = ["node_modules", ".build", "DerivedData", "build", "dist", "target"];
/** How many levels below a worktree root are searched for build folders. */
export const BUILD_DIR_SEARCH_DEPTH = 3;
/** Entries the search (not the size walk) visits per worktree before giving up. */
export const BUILD_DIR_SEARCH_MAX_ENTRIES = 5_000;
/** Wall-clock budget for one whole listing (search + size walks), in ms. */
export const BUILD_DIR_BUDGET_MS = 5_000;
/** Rows kept in a listing (biggest first). */
export const BUILD_DIR_MAX_ROWS = 50;

export interface BuildDirRow {
  /** The unit worktree's registry name. */
  worktree: string;
  /** The worktree's checkout dir. */
  worktreeDir: string;
  /** Absolute path of the build folder. */
  dir: string;
  /** Path relative to the worktree (`node_modules`, `pkg/.build`). */
  rel: string;
  sizeBytes: number;
  /** The size walk ran out of budget: `sizeBytes` is a lower bound. */
  partial?: boolean;
}

export interface BuildDirListing {
  rows: BuildDirRow[];
  /** The budget ran out (or a bound was hit) before everything was measured. */
  partial: boolean;
  /** Per listed worktree, the command that removes it (gc never does). */
  removeCommands: { worktree: string; command: string }[];
}

/** The `lstat` slice the walks read. */
export interface BuildDirStat {
  size: number;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** Injectable seams — tests fake the clock (and may fake fs/the ownership proof). */
export interface BuildDirDeps {
  lstat?: (p: string) => BuildDirStat;
  readdir?: (p: string) => string[];
  now?: () => number;
  /** The ownership proof a registry record must pass (default `verifyUnitWorktreeRecord`). */
  verifyRecord?: (name: string, rec: { dir: string; branch: string; src: string }) => string | null;
  budgetMs?: number;
}

export type UnitWorktreeRegistry = Record<string, { dir: string; branch: string; src: string }> | undefined;

interface Walker {
  lstat: (p: string) => BuildDirStat;
  readdir: (p: string) => string[];
  expired: () => boolean;
}

function walker(deps: BuildDirDeps, deadline: number): Walker {
  const now = deps.now ?? Date.now;
  return {
    lstat: deps.lstat ?? ((p) => fs.lstatSync(p)),
    readdir: deps.readdir ?? ((p) => fs.readdirSync(p)),
    expired: () => now() > deadline,
  };
}

/** Apparent size of everything under `dir` (links counted at link size, never followed), stopping
 *  when the budget runs out. Never throws: an unreadable entry counts as 0. */
export function boundedSizeBytes(dir: string, w: Walker): { bytes: number; partial: boolean } {
  let bytes = 0;
  const stack = [dir];
  while (stack.length) {
    if (w.expired()) return { bytes, partial: true };
    const p = stack.pop()!;
    let st: BuildDirStat;
    try {
      st = w.lstat(p);
    } catch {
      continue;
    }
    if (st.isDirectory() && !st.isSymbolicLink()) {
      try {
        for (const k of w.readdir(p)) stack.push(path.join(p, k));
      } catch {
        // unreadable dir: counted as empty
      }
    } else bytes += st.size;
  }
  return { bytes, partial: false };
}

/** The build folders under one worktree (relative paths), not descending into one once found. */
function findBuildDirs(root: string, w: Walker): { rels: string[]; partial: boolean } {
  const rels: string[] = [];
  let visited = 0;
  const queue: { rel: string; depth: number }[] = [{ rel: "", depth: 0 }];
  while (queue.length) {
    if (w.expired()) return { rels, partial: true };
    const { rel, depth } = queue.shift()!;
    let names: string[];
    try {
      names = w.readdir(path.join(root, rel));
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (++visited > BUILD_DIR_SEARCH_MAX_ENTRIES) return { rels, partial: true };
      if (name === ".git") continue;
      const childRel = rel ? path.join(rel, name) : name;
      let st: BuildDirStat;
      try {
        st = w.lstat(path.join(root, childRel));
      } catch {
        continue;
      }
      // A symlink is never a build folder here and never descended into: its bytes live elsewhere.
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (BUILD_DIR_NAMES.includes(name)) rels.push(childRel);
      else if (depth + 1 < BUILD_DIR_SEARCH_DEPTH && !name.startsWith(".")) queue.push({ rel: childRel, depth: depth + 1 });
    }
  }
  return { rels, partial: false };
}

/** The command that removes unit worktree `name` (`role rm-worktree`, WIP-safe). */
export function removeWorktreeCommand(name: string, root?: string): string {
  const rootArg = root ? ` --root ${/[^\w@%+=:,./-]/.test(root) ? JSON.stringify(root) : root}` : "";
  return `sparra role rm-worktree --name ${name}${rootArg}`;
}

/**
 * List the build folders of every registered unit worktree that still proves out (the same
 * name + git re-derivation `remove_unit_worktree` requires); an entry git does not confirm is
 * skipped. Biggest first. Read-only and bounded (see the file header).
 */
export function listBuildDirs(registry: UnitWorktreeRegistry, opts: { root?: string; deps?: BuildDirDeps } = {}): BuildDirListing {
  const deps = opts.deps ?? {};
  const now = deps.now ?? Date.now;
  const w = walker(deps, now() + (deps.budgetMs ?? BUILD_DIR_BUDGET_MS));
  const verify = deps.verifyRecord ?? ((name, rec) => verifyUnitWorktreeRecord(name, rec));
  const rows: BuildDirRow[] = [];
  let partial = false;
  for (const [name, rec] of Object.entries(registry ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (w.expired()) {
      partial = true;
      break;
    }
    let problem: string | null;
    try {
      problem = verify(name, rec);
    } catch (e) {
      problem = (e as Error).message;
    }
    if (problem) continue;
    const found = findBuildDirs(rec.dir, w);
    partial ||= found.partial;
    for (const rel of found.rels) {
      const dir = path.join(rec.dir, rel);
      const size = boundedSizeBytes(dir, w);
      partial ||= size.partial;
      rows.push({ worktree: name, worktreeDir: rec.dir, dir, rel, sizeBytes: size.bytes, ...(size.partial ? { partial: true } : {}) });
    }
  }
  rows.sort((a, b) => b.sizeBytes - a.sizeBytes || a.dir.localeCompare(b.dir));
  const kept = rows.slice(0, BUILD_DIR_MAX_ROWS);
  if (rows.length > kept.length) partial = true;
  const names = [...new Set(kept.map((r) => r.worktree))];
  return { rows: kept, partial, removeCommands: names.map((n) => ({ worktree: n, command: removeWorktreeCommand(n, opts.root) })) };
}

/** Bytes `sparra gc --yes` would reclaim right now: the orphan scratch folders, measured with the
 *  same no-follow, time-bounded walk (a lower bound when the budget runs out). */
export function orphanScratchBytes(scanOpts: Partial<ScratchScanOpts> = {}, deps: BuildDirDeps = {}): number {
  const now = deps.now ?? Date.now;
  const w = walker(deps, now() + (deps.budgetMs ?? BUILD_DIR_BUDGET_MS));
  let total = 0;
  for (const e of scanScratch({ baseDir: os.tmpdir(), ...scanOpts })) {
    if (e.state !== "orphan") continue;
    total += boundedSizeBytes(e.dir, w).bytes;
    if (w.expired()) break;
  }
  return total;
}

/** The low-disk message scans for a repo's unit-worktree registry (see `checkDiskSpace`). */
export function diskHintScans(registry: UnitWorktreeRegistry, deps: BuildDirDeps = {}): DiskHintScans {
  return {
    buildDirs: () => listBuildDirs(registry, { deps }).rows,
    orphanBytes: () => orphanScratchBytes({}, deps),
  };
}
