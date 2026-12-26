import os from "node:os";
import type { SparraConfig } from "../config.ts";
import { banner, detail, info, ok, warn } from "../util/log.ts";
import {
  DEFAULT_ORPHAN_AGE_HOURS,
  dirSizeBytes,
  formatBytes,
  scanScratch,
  type ScratchEntry,
  type ScratchScanOpts,
} from "../util/scratch.ts";
import { listBuildDirs, type BuildDirDeps, type BuildDirRow, type UnitWorktreeRegistry } from "../build/buildDirs.ts";
import { listTempBuildDirs, type TempBuildDirDeps, type TempBuildDirRow } from "../build/tempBuildDirs.ts";
import fs from "node:fs";

export interface GcOpts {
  /** Delete the orphans. Without it, gc only lists (dry-run). */
  yes?: boolean;
  /** Override `DEFAULT_ORPHAN_AGE_HOURS` for owner-less folders. */
  olderThanHours?: number;
  json?: boolean;
  /** The project root (`--root`), named in the printed remove commands. */
  root?: string;
  /** This repo's unit-worktree registry (`state.json` `build.unitWorktrees`) — the source of the
   *  build-folder listing. Absent → no build folders are listed. */
  unitWorktrees?: UnitWorktreeRegistry;
}

export interface GcRow extends ScratchEntry {
  sizeBytes: number;
}

export interface GcResult {
  dryRun: boolean;
  rows: GcRow[];
  orphanBytes: number;
  removed: string[];
  failed: string[];
  /** Build-output folders inside this repo's registered unit worktrees, biggest first. LISTED ONLY —
   *  gc never deletes them, with or without `--yes`. */
  buildDirs: BuildDirRow[];
  /** The measuring budget ran out: some sizes are lower bounds / some folders unlisted. */
  buildDirsPartial: boolean;
  /** Per listed worktree, the command that removes it (`role rm-worktree`, WIP-safe). */
  removeCommands: { worktree: string; command: string }[];
  /** Big build-output folders in the temp dirs (`os.tmpdir()`, `/tmp`), biggest first. LISTED ONLY —
   *  not Sparra's to delete; gc never deletes them, with or without `--yes`. */
  tempBuildDirs: TempBuildDirRow[];
  /** The temp listing stopped at a bound (its own time budget, an entry cap or the row cap): some
   *  sizes are lower bounds / some folders unlisted. */
  tempBuildDirsPartial: boolean;
}

export interface GcDeps {
  scan?: (opts: ScratchScanOpts) => ScratchEntry[];
  sizeOf?: (dir: string) => number;
  remove?: (dir: string) => void;
  out?: (s: string) => void;
  /** Extra scan options (test seam: `baseDir`, the `lstat`/`uid` ownership seam). */
  scanOpts?: Partial<ScratchScanOpts>;
  /** Build-folder listing seams (clock, fs, ownership proof). */
  buildDirs?: BuildDirDeps;
  /** Temp-dir build-folder listing seams (roots, clock, fs, uid). */
  tempBuildDirs?: TempBuildDirDeps;
}

/**
 * `sparra gc [--yes] [--older-than <hours>] [--json]` — list every `sprj-*` role scratch folder in the
 * temp dir with its state (live / orphan / recent / foreign) and size, and with `--yes` delete the
 * orphans. A folder whose owner pid is running is never deleted; an owner-less (older-Sparra) folder
 * is an orphan only once idle for `--older-than` (default `DEFAULT_ORPHAN_AGE_HOURS`, 6); a `foreign`
 * entry (a symlink, another uid's dir, or a symlinked / other-uid owner file) is never deleted.
 * Dry-run by default.
 *
 * It also LISTS (never deletes) the big build-output folders inside this repo's registered unit
 * worktrees, biggest first, with the `sparra role rm-worktree …` command that would remove each
 * worktree — the space gc itself can't reclaim (`src/build/buildDirs.ts`; time-bounded, `partial`).
 * Then, under its own budget, it LISTS (never deletes) the big build folders in the temp dirs —
 * not Sparra's to delete, so no command is printed (`src/build/tempBuildDirs.ts`).
 */
export function cmdGc(config: SparraConfig | undefined, opts: GcOpts = {}, deps: GcDeps = {}): GcResult {
  const scan = deps.scan ?? scanScratch;
  const sizeOf = deps.sizeOf ?? dirSizeBytes;
  const remove = deps.remove ?? ((d: string) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 2 }));
  const orphanAgeHours = opts.olderThanHours ?? DEFAULT_ORPHAN_AGE_HOURS;
  // A foreign entry is never sized (no walk of a tree this user can't prove it owns) or deleted.
  const rows: GcRow[] = scan({ baseDir: os.tmpdir(), ...deps.scanOpts, orphanAgeHours }).map((e) => ({
    ...e,
    sizeBytes: e.state === "foreign" ? 0 : sizeOf(e.dir),
  }));
  const orphanBytes = rows.filter((r) => r.state === "orphan").reduce((n, r) => n + r.sizeBytes, 0);
  const listing = listBuildDirs(opts.unitWorktrees, { root: opts.root, deps: deps.buildDirs });
  // After the worktree listing, on its own budget: it can never eat into that one's.
  const temp = listTempBuildDirs(deps.tempBuildDirs);
  const result: GcResult = {
    dryRun: !opts.yes,
    rows,
    orphanBytes,
    removed: [],
    failed: [],
    buildDirs: listing.rows,
    buildDirsPartial: listing.partial,
    removeCommands: listing.removeCommands,
    tempBuildDirs: temp.rows,
    tempBuildDirsPartial: temp.partial,
  };

  if (opts.yes) {
    for (const r of rows) {
      if (r.state !== "orphan") continue;
      try {
        remove(r.dir);
        result.removed.push(r.dir);
      } catch {
        result.failed.push(r.dir);
      }
    }
  }

  if (opts.json) {
    (deps.out ?? ((s) => process.stdout.write(s)))(JSON.stringify(result, null, 2) + "\n");
    return result;
  }
  banner("GC");
  if (!rows.length) info("No role scratch folders (sprj-*) in the temp dir.");
  for (const r of rows) {
    const line = `${r.state.padEnd(7)}${formatBytes(r.sizeBytes).padStart(9)}  ${r.dir}  (${r.reason})`;
    if (r.state === "orphan") (opts.yes ? (result.removed.includes(r.dir) ? ok : warn) : detail)(line);
    else detail(line);
  }
  const orphans = rows.filter((r) => r.state === "orphan").length;
  if (rows.length) {
    if (!opts.yes) info(`Dry run — ${orphans} orphan(s), ${formatBytes(orphanBytes)} reclaimable. Re-run with --yes to delete them.`);
    else ok(`Deleted ${result.removed.length} orphan(s), ${formatBytes(orphanBytes)}${result.failed.length ? `; ${result.failed.length} could not be deleted` : ""}.`);
  }
  printBuildDirs(result);
  printTempBuildDirs(result);
  return result;
}

/** The text form of the temp-dir build-folder listing: no command, and no claim about who made them. */
function printTempBuildDirs(result: GcResult): void {
  if (!result.tempBuildDirs.length && !result.tempBuildDirsPartial) return;
  info(
    `Big build folders in the temp dir (biggest first; listed only). These are not Sparra's to delete — ` +
      `check what made each one before removing it` +
      // True whichever bound stopped it (time, an entry cap or the row cap), so no cause is named.
      (result.tempBuildDirsPartial ? " — PARTIAL: the search stopped at one of its bounds, so some folders may be missing and sizes may be lower bounds" : "") +
      (result.tempBuildDirs.length ? ":" : ".")
  );
  for (const d of result.tempBuildDirs) {
    const modified = new Date(d.mtimeMs).toISOString().replace(/:\d\d\.\d+Z$/, "Z");
    detail(`${formatBytes(d.sizeBytes).padStart(9)}  modified ${modified}  ${d.dir}  (${d.kind})${d.partial ? "  (partial)" : ""}`);
  }
}

/** The text form of the build-folder listing (gc never deletes these). */
function printBuildDirs(result: GcResult): void {
  if (!result.buildDirs.length && !result.buildDirsPartial) return;
  info(
    `Build folders in this repo's unit worktrees (biggest first; listed only — gc never deletes them)` +
      (result.buildDirsPartial ? " — PARTIAL: the measuring time budget ran out, sizes are lower bounds:" : ":")
  );
  for (const d of result.buildDirs) detail(`${formatBytes(d.sizeBytes).padStart(9)}  ${d.worktree}  ${d.dir}${d.partial ? "  (partial)" : ""}`);
  for (const c of result.removeCommands) detail(`remove worktree ${c.worktree}: ${c.command}`);
}
