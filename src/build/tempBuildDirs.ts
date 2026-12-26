import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BUILD_DIR_NAMES, boundedSizeBytes, walker, type BuildDirStat } from "./buildDirs.ts";

/**
 * Read-only listing of the big build-output folders sitting in the TEMP DIRS (`os.tmpdir()` and
 * `/tmp`, each realpath'd, scanned once when both resolve to the same place).
 *
 * Why: a project's own script made 28 Xcode derived-data folders of 4.8 GB each under `/tmp` during a
 * loop and filled the disk mid-check, while gc pointed only at `sprj-*` scratch and the unit
 * worktrees' build folders. Nothing proves who made a temp folder, so these are LISTED ONLY, never
 * deleted (with or without `--yes`), and never described as Sparra's. Nothing here writes anything.
 *
 * What counts: a folder directly in a temp root, or one level below a folder there, that is
 * recognised by CONTENT — Xcode derived data (a `Build/` dir plus `ModuleCache.noindex/` or an
 * `info.plist` file) or SwiftPM (named `.build`, or a `workspace-state.json` file next to a
 * `checkouts/` or `repositories/` dir) — or by name ({@link BUILD_DIR_NAMES}). A matched folder is
 * not searched further. Only real directories (lstat, never a symlink — markers included) owned by
 * the current uid are considered, at both levels; `sprj-*` role scratch is skipped (gc lists it
 * separately). Folders under {@link TEMP_BUILD_DIR_MIN_BYTES} get no row.
 *
 * Search order: the direct entries of EVERY root first, then the second level, one folder from each
 * root in turn — so neither a crowded root nor one folder with thousands of children can hide a match
 * that sits directly in a root (or in another root). The direct matches are sized before the second
 * level is searched. Field cause: a shared 5,000-entry cap ran out in
 * `os.tmpdir()` (10,849 entries) and `/tmp`, holding 3 big build folders, was never searched.
 *
 * Bounds: the entry caps are PER ROOT and sized well above a real crowded temp dir, so the real bound
 * is the OWN wall-clock budget ({@link TEMP_BUILD_DIR_BUDGET_MS}) that search + size walks share,
 * separate from the unit-worktree listing's. Past any bound (time, an entry cap, the row cap) the
 * listing is `partial`.
 */

/** Smallest folder worth a row: 256 MB. Small temp build folders are normal and not what fills a
 *  disk; the incident's folders were 4.8 GB each. */
export const TEMP_BUILD_DIR_MIN_BYTES = 256 * 1024 * 1024;
/** Wall-clock budget for one whole temp listing (search + size walks), in ms. */
export const TEMP_BUILD_DIR_BUDGET_MS = 5_000;
/** Direct entries looked at in EACH root. A real `os.tmpdir()` held 10,849; this leaves headroom. */
export const TEMP_BUILD_DIR_ROOT_MAX_ENTRIES = 50_000;
/** Second-level entries looked at under EACH root, all its folders together (a real one held 32,000). */
export const TEMP_BUILD_DIR_NESTED_MAX_ENTRIES = 200_000;
/** Entries looked at inside ONE folder at the second level (a real one held 16,700), so a single huge
 *  folder can't use up its root's whole second-level cap. */
export const TEMP_BUILD_DIR_FOLDER_MAX_ENTRIES = 50_000;
/** Rows kept in a listing (biggest first) — the same cap as `BUILD_DIR_MAX_ROWS`. A literal, not a
 *  reference: `buildDirs.ts` imports this module, so its constants aren't ready at load time here. */
export const TEMP_BUILD_DIR_MAX_ROWS = 50;
/** Test guard / override for the default roots: `off` → no roots; otherwise a `path.delimiter`-separated
 *  list of roots used instead of `os.tmpdir()` + `/tmp`. The shared vitest setup sets it to `off`. */
export const TEMP_BUILD_DIRS_ROOTS_ENV = "SPARRA_TEMP_BUILD_DIRS_ROOTS";
/** Role scratch prefix: listed by gc's own `sprj-*` section, never here. */
const SCRATCH_PREFIX = "sprj-";

export type TempBuildDirKind = "xcode-derived-data" | "swiftpm" | "name";

export interface TempBuildDirRow {
  /** Absolute path of the folder (under a realpath'd temp root). */
  dir: string;
  kind: TempBuildDirKind;
  sizeBytes: number;
  /** The folder's own lstat mtime. */
  mtimeMs: number;
  /** The size walk ran out of budget: `sizeBytes` is a lower bound. */
  partial?: boolean;
}

export interface TempBuildDirListing {
  rows: TempBuildDirRow[];
  /** The budget (or the entry cap / row cap) ran out before everything was measured. */
  partial: boolean;
}

/** The `lstat` slice the temp listing reads (ownership + mtime on top of the size walk's). */
export interface TempBuildDirStat extends BuildDirStat {
  uid: number;
  mtimeMs: number;
  isFile(): boolean;
}

/** Injectable seams — tests inject fake roots (never the real `/tmp`), fs, clock and uid. */
export interface TempBuildDirDeps {
  /** The temp roots to scan (realpath'd and de-duplicated here). Default {@link resolveTempRoots}. */
  roots?: string[];
  lstat?: (p: string) => TempBuildDirStat;
  readdir?: (p: string) => string[];
  realpath?: (p: string) => string;
  now?: () => number;
  budgetMs?: number;
  /** The current uid (default `process.getuid()`; absent on platforms without one ⇒ no uid check). */
  uid?: number;
}

/** The default temp roots: `os.tmpdir()` and `/tmp`, realpath'd, once each; a root that fails to
 *  resolve is skipped. {@link TEMP_BUILD_DIRS_ROOTS_ENV} turns it off (`off`) or replaces the list. */
export function resolveTempRoots(
  opts: { env?: NodeJS.ProcessEnv; tmpdir?: () => string; realpath?: (p: string) => string } = {}
): string[] {
  const env = opts.env ?? process.env;
  const override = env[TEMP_BUILD_DIRS_ROOTS_ENV];
  if (override === "off") return [];
  const candidates = override ? override.split(path.delimiter).filter(Boolean) : [(opts.tmpdir ?? os.tmpdir)(), "/tmp"];
  return uniqueRealpaths(candidates, opts.realpath ?? ((p) => fs.realpathSync(p)));
}

function uniqueRealpaths(roots: string[], realpath: (p: string) => string): string[] {
  const out: string[] = [];
  for (const r of roots) {
    let real: string;
    try {
      real = realpath(r);
    } catch {
      continue;
    }
    if (!out.includes(real)) out.push(real);
  }
  return out;
}

/** What `dir` is, from no-follow stats of its marker children only — or null when it is no build folder. */
function classify(dir: string, name: string, lstat: (p: string) => TempBuildDirStat): TempBuildDirKind | null {
  const is = (child: string, want: "dir" | "file"): boolean => {
    try {
      const st = lstat(path.join(dir, child));
      return !st.isSymbolicLink() && (want === "dir" ? st.isDirectory() : st.isFile());
    } catch {
      return false;
    }
  };
  if (is("Build", "dir") && (is("ModuleCache.noindex", "dir") || is("info.plist", "file"))) return "xcode-derived-data";
  if (name === ".build" || (is("workspace-state.json", "file") && (is("checkouts", "dir") || is("repositories", "dir")))) return "swiftpm";
  if (BUILD_DIR_NAMES.includes(name)) return "name";
  return null;
}

/**
 * List the big build folders in the temp roots, biggest first. Read-only and bounded (see the file
 * header); never throws for an unreadable entry.
 */
export function listTempBuildDirs(deps: TempBuildDirDeps = {}): TempBuildDirListing {
  const now = deps.now ?? Date.now;
  const lstat = deps.lstat ?? ((p: string) => fs.lstatSync(p));
  const w = walker({ lstat, readdir: deps.readdir, now }, now() + (deps.budgetMs ?? TEMP_BUILD_DIR_BUDGET_MS));
  const uid = "uid" in deps ? deps.uid : process.getuid?.();
  const roots = deps.roots ? uniqueRealpaths(deps.roots, deps.realpath ?? ((p) => fs.realpathSync(p))) : resolveTempRoots({ realpath: deps.realpath });
  /** A real directory (not a symlink) this user owns — its stat — or null. */
  const ownDir = (p: string): TempBuildDirStat | null => {
    try {
      const st = lstat(p);
      return !st.isSymbolicLink() && st.isDirectory() && (uid === undefined || st.uid === uid) ? st : null;
    } catch {
      return null;
    }
  };
  const list = (p: string): string[] => {
    try {
      return w.readdir(p).sort();
    } catch {
      return [];
    }
  };

  const found: { dir: string; kind: TempBuildDirKind; mtimeMs: number }[] = [];
  const rows: TempBuildDirRow[] = [];
  let partial = false;
  let measured = 0;
  /** Size every match found so far that isn't sized yet. */
  const measure = (): void => {
    for (; measured < found.length; measured++) {
      if (w.expired()) {
        partial = true;
        return;
      }
      const f = found[measured]!;
      const size = boundedSizeBytes(f.dir, w);
      partial ||= size.partial;
      // A walk cut short below the floor proves nothing either way: no row (the listing is partial).
      if (size.bytes < TEMP_BUILD_DIR_MIN_BYTES) continue;
      rows.push({ dir: f.dir, kind: f.kind, sizeBytes: size.bytes, mtimeMs: f.mtimeMs, ...(size.partial ? { partial: true } : {}) });
    }
  };
  /** Record `dir` when it is an own real directory that matches; true when it is one to descend into. */
  const visit = (dir: string, name: string): boolean => {
    const st = ownDir(dir);
    if (!st) return false;
    const kind = classify(dir, name, lstat);
    if (kind) found.push({ dir, kind, mtimeMs: st.mtimeMs });
    return !kind;
  };

  // Pass 1: the direct entries of every root, each root under its own cap.
  const toDescend: { folders: string[]; nested: number }[] = [];
  search: for (const root of roots) {
    const folders: string[] = [];
    toDescend.push({ folders, nested: 0 });
    const names = list(root);
    if (names.length > TEMP_BUILD_DIR_ROOT_MAX_ENTRIES) partial = true;
    for (const name of names.slice(0, TEMP_BUILD_DIR_ROOT_MAX_ENTRIES)) {
      if (w.expired()) {
        partial = true;
        break search;
      }
      if (name.startsWith(SCRATCH_PREFIX)) continue;
      const dir = path.join(root, name);
      if (visit(dir, name)) folders.push(dir);
    }
  }
  // The direct matches are sized before the second level is searched, so a long second level
  // can't leave them without a row.
  measure();

  // Pass 2: one level below, taking one folder from each root in turn.
  const longest = toDescend.reduce((n, r) => Math.max(n, r.folders.length), 0);
  nested: for (let i = 0; i < longest; i++) {
    for (const r of toDescend) {
      const dir = r.folders[i];
      if (dir === undefined) continue;
      if (w.expired()) {
        partial = true;
        break nested;
      }
      if (r.nested >= TEMP_BUILD_DIR_NESTED_MAX_ENTRIES) {
        partial = true;
        continue;
      }
      const children = list(dir);
      const take = Math.min(children.length, TEMP_BUILD_DIR_FOLDER_MAX_ENTRIES, TEMP_BUILD_DIR_NESTED_MAX_ENTRIES - r.nested);
      if (take < children.length) partial = true;
      r.nested += take;
      for (const child of children.slice(0, take)) {
        if (w.expired()) {
          partial = true;
          break nested;
        }
        visit(path.join(dir, child), child);
      }
    }
  }

  measure();
  rows.sort((a, b) => b.sizeBytes - a.sizeBytes || a.dir.localeCompare(b.dir));
  const kept = rows.slice(0, TEMP_BUILD_DIR_MAX_ROWS);
  if (rows.length > kept.length) partial = true;
  return { rows: kept, partial };
}
