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
import fs from "node:fs";

export interface GcOpts {
  /** Delete the orphans. Without it, gc only lists (dry-run). */
  yes?: boolean;
  /** Override `scratch.orphanAgeHours` for owner-less folders. */
  olderThanHours?: number;
  json?: boolean;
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
}

export interface GcDeps {
  scan?: (opts: ScratchScanOpts) => ScratchEntry[];
  sizeOf?: (dir: string) => number;
  remove?: (dir: string) => void;
  out?: (s: string) => void;
  /** Extra scan options (test seam: `baseDir`, the `lstat`/`uid` ownership seam). */
  scanOpts?: Partial<ScratchScanOpts>;
}

/**
 * `sparra gc [--yes] [--older-than <hours>] [--json]` — list every `sprj-*` role scratch folder in the
 * temp dir with its state (live / orphan / recent / foreign) and size, and with `--yes` delete the
 * orphans. A folder whose owner pid is running is never deleted; an owner-less (older-Sparra) folder
 * is an orphan only once idle for `--older-than` (default `scratch.orphanAgeHours`); a `foreign`
 * entry (a symlink, another uid's dir, or a symlinked / other-uid owner file) is never deleted.
 * Dry-run by default.
 */
export function cmdGc(config: SparraConfig | undefined, opts: GcOpts = {}, deps: GcDeps = {}): GcResult {
  const scan = deps.scan ?? scanScratch;
  const sizeOf = deps.sizeOf ?? dirSizeBytes;
  const remove = deps.remove ?? ((d: string) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 2 }));
  const orphanAgeHours = opts.olderThanHours ?? config?.scratch?.orphanAgeHours ?? DEFAULT_ORPHAN_AGE_HOURS;
  // A foreign entry is never sized (no walk of a tree this user can't prove it owns) or deleted.
  const rows: GcRow[] = scan({ baseDir: os.tmpdir(), ...deps.scanOpts, orphanAgeHours }).map((e) => ({
    ...e,
    sizeBytes: e.state === "foreign" ? 0 : sizeOf(e.dir),
  }));
  const orphanBytes = rows.filter((r) => r.state === "orphan").reduce((n, r) => n + r.sizeBytes, 0);
  const result: GcResult = { dryRun: !opts.yes, rows, orphanBytes, removed: [], failed: [] };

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
  if (!rows.length) {
    info("No role scratch folders (sprj-*) in the temp dir.");
    return result;
  }
  for (const r of rows) {
    const line = `${r.state.padEnd(7)}${formatBytes(r.sizeBytes).padStart(9)}  ${r.dir}  (${r.reason})`;
    if (r.state === "orphan") (opts.yes ? (result.removed.includes(r.dir) ? ok : warn) : detail)(line);
    else detail(line);
  }
  const orphans = rows.filter((r) => r.state === "orphan").length;
  if (!opts.yes) info(`Dry run — ${orphans} orphan(s), ${formatBytes(orphanBytes)} reclaimable. Re-run with --yes to delete them.`);
  else ok(`Deleted ${result.removed.length} orphan(s), ${formatBytes(orphanBytes)}${result.failed.length ? `; ${result.failed.length} could not be deleted` : ""}.`);
  return result;
}
