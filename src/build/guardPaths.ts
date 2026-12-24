import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SparraConfig } from "../config.ts";

/**
 * `guardPaths` (evaluator only): a cheap before/after metadata comparison of named paths around an
 * evaluator run — the evidence gates included — so a judge writing somewhere it should not (the real
 * `~/.claude/skills`, say) is NOTICED even where `scratchHome` cannot reach (a Claude judge's own Bash,
 * an absolute path, a `getpwuid` lookup).
 *
 * Only metadata is read: existence, entry names, type, size, mtime, inode and a link's target string
 * (`lstat` / `readdir` / `readlink` — never `readFile`/`open`). Symlinks are recorded as links and
 * never followed, so a link to an outside dir only reports when the link itself changes. Depth and
 * entry count are bounded ({@link GUARD_MAX_DEPTH}, {@link GUARD_MAX_ENTRIES}); past them the snapshot
 * is marked `truncated` rather than walking on.
 *
 * A change is REPORTED (envelope `guardedPathChanges`, a `## Guarded paths changed` verdict section),
 * never acted on: it does not flip the verdict — another program may have made it — and nothing is
 * reverted or deleted. `~` / `~/…` expands to the runner's REAL home, also under `scratchHome`.
 *
 * Not command-bearing: it runs no command, only the reads above.
 */

/** Levels below a guarded dir the snapshot descends. */
export const GUARD_MAX_DEPTH = 4;
/** Entries recorded per guarded path before the snapshot is truncated. */
export const GUARD_MAX_ENTRIES = 2_000;
/** Changed sub-paths listed per guarded path in a report. */
export const GUARD_MAX_REPORTED_PATHS = 20;

export type GuardChangeKind = "created" | "removed" | "modified" | "entries-changed";

export interface GuardedPathChange {
  /** The guarded path (expanded). */
  path: string;
  change: GuardChangeKind;
  /** The changed paths under it (absolute; capped at {@link GUARD_MAX_REPORTED_PATHS}). */
  paths?: string[];
  /** Either snapshot hit a bound, so changes past it are not seen. */
  truncated?: boolean;
}

/** The metadata slice read per entry. */
export interface GuardStat {
  size: number;
  mtimeMs: number;
  ino: number;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** The fs seam: metadata calls only (a test passes one whose `readFile`/`open` throw). */
export interface GuardFs {
  lstat(p: string): GuardStat;
  readdir(p: string): string[];
  readlink(p: string): string;
  readFile?: unknown;
  open?: unknown;
}

const realGuardFs: GuardFs = {
  lstat: (p) => fs.lstatSync(p),
  readdir: (p) => fs.readdirSync(p),
  readlink: (p) => fs.readlinkSync(p),
};

/** One guarded path's snapshot: relative path ("" = the path itself) → signature. */
export interface GuardSnapshot {
  path: string;
  exists: boolean;
  entries: Map<string, string>;
  truncated: boolean;
}

/** `~` / `~/x` → the real home; anything else resolved to an absolute path. */
export function expandGuardPath(p: string, realHome: string = os.homedir()): string {
  if (p === "~") return realHome;
  if (p.startsWith("~/")) return path.join(realHome, p.slice(2));
  return path.resolve(p);
}

/** The watched list: per-run paths added to `evaluator.guardPaths`, expanded and deduped. */
export function resolveGuardPaths(config: SparraConfig, perRun: string[] | undefined, realHome: string = os.homedir()): string[] {
  const all = [...(perRun ?? []), ...(config.evaluator?.guardPaths ?? [])].map((p) => expandGuardPath(p, realHome));
  return [...new Set(all)];
}

function signature(full: string, st: GuardStat, fsx: GuardFs, atDepthLimit: boolean): string {
  if (st.isSymbolicLink()) {
    let target = "?";
    try {
      target = fsx.readlink(full);
    } catch {
      // unreadable link target: the inode/mtime still tell a replacement apart
    }
    return `l:${st.ino}:${st.mtimeMs}:${target}`;
  }
  // A dir's own mtime only moves when its entries do, which the entry set already shows — except at
  // the depth limit, where it is the only signal left.
  if (st.isDirectory()) return atDepthLimit ? `d:${st.ino}:${st.mtimeMs}` : `d:${st.ino}`;
  return `f:${st.ino}:${st.size}:${st.mtimeMs}`;
}

/** Snapshot one path (bounded, no-follow, metadata only). Never throws. */
export function snapshotGuardPath(target: string, fsx: GuardFs = realGuardFs): GuardSnapshot {
  const snap: GuardSnapshot = { path: target, exists: false, entries: new Map(), truncated: false };
  let rootStat: GuardStat;
  try {
    rootStat = fsx.lstat(target);
  } catch {
    return snap;
  }
  snap.exists = true;
  snap.entries.set("", signature(target, rootStat, fsx, false));
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return snap;
  const queue: { rel: string; depth: number }[] = [{ rel: "", depth: 0 }];
  while (queue.length) {
    const { rel, depth } = queue.shift()!;
    let names: string[];
    try {
      names = fsx.readdir(path.join(target, rel));
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (snap.entries.size >= GUARD_MAX_ENTRIES) {
        snap.truncated = true;
        return snap;
      }
      const childRel = rel ? path.join(rel, name) : name;
      const full = path.join(target, childRel);
      let st: GuardStat;
      try {
        st = fsx.lstat(full);
      } catch {
        continue;
      }
      const atLimit = depth + 1 >= GUARD_MAX_DEPTH;
      snap.entries.set(childRel, signature(full, st, fsx, atLimit));
      if (st.isDirectory() && !st.isSymbolicLink()) {
        if (atLimit) snap.truncated = true;
        else queue.push({ rel: childRel, depth: depth + 1 });
      }
    }
  }
  return snap;
}

/** Compare two snapshots of the same path; `undefined` when nothing changed. */
export function diffGuardSnapshots(before: GuardSnapshot, after: GuardSnapshot): GuardedPathChange | undefined {
  const truncated = before.truncated || after.truncated ? { truncated: true as const } : {};
  if (!before.exists && !after.exists) return undefined;
  if (!before.exists) return { path: after.path, change: "created", ...truncated };
  if (!after.exists) return { path: before.path, change: "removed", ...truncated };
  const abs = (rel: string) => (rel ? path.join(before.path, rel) : before.path);
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];
  for (const [rel, sig] of after.entries) {
    const was = before.entries.get(rel);
    if (was === undefined) added.push(rel);
    else if (was !== sig) modified.push(rel);
  }
  for (const rel of before.entries.keys()) if (!after.entries.has(rel)) removed.push(rel);
  if (!added.length && !removed.length && !modified.length) return undefined;
  const change: GuardChangeKind = added.length || removed.length ? "entries-changed" : "modified";
  const paths = [...added, ...removed, ...modified].sort().slice(0, GUARD_MAX_REPORTED_PATHS).map(abs);
  return { path: before.path, change, paths, ...truncated };
}

/** A started watch: `finish()` takes the after-snapshot and returns what changed (empty = nothing). */
export interface GuardWatch {
  paths: string[];
  finish(): GuardedPathChange[];
}

/** Take the before-snapshots of `paths` now. */
export function startGuardWatch(paths: string[], fsx: GuardFs = realGuardFs): GuardWatch {
  const before = paths.map((p) => snapshotGuardPath(p, fsx));
  return {
    paths,
    finish: () =>
      before.flatMap((b) => {
        const d = diffGuardSnapshots(b, snapshotGuardPath(b.path, fsx));
        return d ? [d] : [];
      }),
  };
}

/** The verdict-file section for a non-empty change list (paths and change kinds only). */
export function renderGuardedPathsSection(changes: GuardedPathChange[]): string {
  if (!changes.length) return "";
  const rows = changes.map((c) => {
    const under = c.paths?.length ? `\n${c.paths.map((p) => `  - \`${p}\``).join("\n")}` : "";
    return `- \`${c.path}\` — ${c.change}${c.truncated ? " (snapshot truncated at its bounds)" : ""}${under}`;
  });
  return (
    `\n## Guarded paths changed\n` +
    `Changed during this evaluator run (evidence gates included). Reported only: the verdict is not changed by it ` +
    `(another program may have made the change) and nothing was reverted.\n${rows.join("\n")}\n`
  );
}

/** One log/errors line naming the changed guarded paths. */
export function guardedPathsWarning(changes: GuardedPathChange[]): string {
  return `guardPaths: ${changes.length} guarded path(s) changed during the evaluator run — ${changes
    .map((c) => `${c.path} (${c.change})`)
    .join(", ")}; reported only, nothing reverted.`;
}
