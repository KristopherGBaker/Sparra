import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

/**
 * Lifecycle of the per-session `sprj-<8hex>` scratch roots (see `src/build/judgeScratch.ts` for what
 * the env layer points into them).
 *
 * Every sandboxed role session gets one, and its `TMPDIR` / clang module cache land there. A Swift
 * build inside a role writes 10–40 GB into it, and isolated `make verify` copies made under `$TMPDIR`
 * land there too. Nothing used to delete them: one long build left 1,850 of them in `$TMPDIR` and
 * filled the disk. The rules this module enforces:
 *
 *   - A scratch is OWNED by the process that created it: an owner file inside records its pid, host
 *     and creation time, so another process can tell a live run's folder from an orphan.
 *   - `runSession` (the one session choke point) re-creates the scratch before a session and deletes
 *     it in a `finally` after it, on success, failure, limit, cancel or throw. A retry that reuses the
 *     same request env gets the folder re-created.
 *   - On process exit and on SIGINT/SIGTERM/SIGHUP every scratch this process still holds is deleted
 *     synchronously. A `kill -9` leaves an orphan; the startup sweep and `sparra gc` remove it.
 *   - The sweep never touches a folder whose owner pid is alive, and never touches a folder without
 *     an owner file (one made by an older Sparra) until it has been idle for the age fallback.
 *   - The temp dir is SHARED, so a scratch-shaped name proves nothing: only a real directory (lstat,
 *     not a symlink) owned by the current uid, whose owner file (if any) is a regular file owned by
 *     the current uid, can ever be an orphan. Anything else is `foreign` — reported, never deleted.
 *     New scratch roots are created mode 0700.
 *   - `SPARRA_KEEP_SCRATCH=1` or `scratch.keep: true` keeps scratches for debugging (and disables the
 *     sweep's deletes for this process).
 *
 * Nothing in Sparra reads from a scratch after its session: traces, verdicts, reports and session
 * records are all written under `.sparra/`, never under `$TMPDIR`. So there is nothing to copy out.
 */

export const SCRATCH_PREFIX = "sprj-";
/** Exact shape of a scratch root's basename. Nothing that does not match is ever deleted. */
export const SCRATCH_NAME_RE = /^sprj-[0-9a-f]{8}$/;
/** The owner file written at the scratch root (outside the role's `TMPDIR` subdir). */
export const SCRATCH_OWNER_FILE = ".sparra-owner.json";
/** Env key naming the scratch root on a session request, so `runSession` can manage its lifetime. */
export const SCRATCH_DIR_ENV = "SPARRA_SCRATCH_DIR";
/** Env opt-out: keep every scratch this process creates, and delete nothing in the sweep. */
export const KEEP_SCRATCH_ENV = "SPARRA_KEEP_SCRATCH";
/** The sub-directories every scratch root carries (TMPDIR, clang cache, SwiftPM fallback). The clang
 *  cache sits INSIDE `tmp/`: Codex's `workspace-write` sandbox makes the session's `$TMPDIR` a
 *  writable root, so a sibling of it would EPERM (see docs/ios.md "Codex judge on Swift"). */
export const SCRATCH_SUBDIRS = ["tmp", "tmp/clang-module-cache", "swiftpm"] as const;
/** Age after which an owner-less (pre-owner-file) scratch counts as an orphan (formerly
 *  `scratch.orphanAgeHours`); `sparra gc --older-than` overrides it per call. */
export const DEFAULT_ORPHAN_AGE_HOURS = 6;

export interface ScratchOwner {
  pid: number;
  host: string;
  createdAt: string;
}

/** True when the env asks to keep scratch folders. */
export function keepScratchFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[KEEP_SCRATCH_ENV];
  return v === "1" || v === "true";
}

interface OwnedScratch {
  keep: boolean;
  /** False after a release deleted it; `ensureScratch` flips it back. */
  present: boolean;
  /** Sub-directories beyond `SCRATCH_SUBDIRS` this scratch carries (the scratch home, when asked
   *  for) — re-created with the rest by `ensureScratch`, so a retry gets them back too. */
  extraSubdirs: readonly string[];
}

/** Every scratch THIS process created. Only these are ever released or removed at exit. */
const owned = new Map<string, OwnedScratch>();

function writeOwner(dir: string): void {
  const owner: ScratchOwner = { pid: process.pid, host: os.hostname(), createdAt: new Date().toISOString() };
  fs.writeFileSync(path.join(dir, SCRATCH_OWNER_FILE), JSON.stringify(owner) + "\n");
}

function materialize(dir: string, extraSubdirs: readonly string[] = []): void {
  // The root is private to this user (0700, chmod'd so a permissive umask can't widen it): the temp
  // dir is shared, and the sweep only ever deletes dirs owned by the current uid.
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  for (const sub of [...SCRATCH_SUBDIRS, ...extraSubdirs]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  writeOwner(dir);
}

/**
 * Create a fresh scratch root under `baseDir`, owned and registered by this process.
 * Kept SHORT (`sprj-<8hex>`): tsx builds its Unix-domain IPC socket UNDER `TMPDIR`, and socket paths
 * cap at ~104 chars.
 */
export function createScratch(
  baseDir: string = os.tmpdir(),
  opts: { keep?: boolean; extraSubdirs?: readonly string[] } = {}
): string {
  const dir = path.join(baseDir, `${SCRATCH_PREFIX}${randomUUID().slice(0, 8)}`);
  const extraSubdirs = opts.extraSubdirs ?? [];
  materialize(dir, extraSubdirs);
  owned.set(dir, { keep: !!opts.keep || keepScratchFromEnv(), present: true, extraSubdirs });
  installScratchExitCleanup();
  return dir;
}

/** True when this process created `dir`. */
export function isOwnedScratch(dir: string | undefined): dir is string {
  return !!dir && owned.has(dir);
}

/** Re-create an owned scratch that a previous release deleted (a retry reusing the same env). */
export function ensureScratch(dir: string): void {
  const rec = owned.get(dir);
  if (!rec) return;
  if (!rec.present || !fs.existsSync(path.join(dir, SCRATCH_OWNER_FILE))) materialize(dir, rec.extraSubdirs);
  rec.present = true;
}

function removeDirSync(dir: string): boolean {
  // Belt and braces: never rm anything that is not a scratch-shaped name.
  if (!SCRATCH_NAME_RE.test(path.basename(dir))) return false;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Delete an owned scratch now (after its session ended). Returns true when it was deleted. A kept
 * scratch (`scratch.keep` / `SPARRA_KEEP_SCRATCH=1`) or one this process did not create is left alone.
 */
export function releaseScratch(dir: string): boolean {
  const rec = owned.get(dir);
  if (!rec || rec.keep || !rec.present) return false;
  rec.present = false;
  return removeDirSync(dir);
}

/** Synchronously delete every owned, present, non-kept scratch. Safe in an `exit` handler. */
export function cleanupOwnedScratchSync(): string[] {
  const removed: string[] = [];
  for (const [dir, rec] of owned) {
    if (rec.keep || !rec.present) continue;
    rec.present = false;
    if (removeDirSync(dir)) removed.push(dir);
  }
  return removed;
}

/** Test seam: forget every registration (does not touch disk). */
export function resetOwnedScratchForTests(): void {
  owned.clear();
}

/** The process-like surface the exit cleanup hooks into (injectable for tests). */
export interface ProcessLike {
  pid: number;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
  listenerCount(event: string): number;
  kill(pid: number, signal?: string): unknown;
}

export const EXIT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const installedOn = new WeakSet<object>();

/**
 * ONE handler per exit signal per process, shared by every Sparra cleanup (scratch deletion, the
 * process-group teardown in `procGroup.ts`). Why one: each cleanup used to re-raise only when it was
 * the SOLE listener, so two cooperating cleanups each saw the other and neither re-raised — the
 * process swallowed SIGTERM and lived on. With one dispatcher every registered cleanup runs (in
 * order; `first` puts one ahead, so gate processes die before the scratch they write into is
 * deleted), and the dispatcher re-raises exactly once when it is the only listener. An unrelated
 * component listening for the signal still decides for itself (no re-raise), as before.
 */
const signalCleanups = new WeakMap<object, Array<() => unknown>>();

export function addExitSignalCleanup(
  proc: ProcessLike,
  cleanup: () => unknown,
  opts: { first?: boolean } = {}
): void {
  let list = signalCleanups.get(proc);
  if (!list) {
    const fns: Array<() => unknown> = [];
    list = fns;
    signalCleanups.set(proc, fns);
    for (const sig of EXIT_SIGNALS) {
      const handler = () => {
        for (const fn of fns) {
          try {
            fn();
          } catch {
            // one failing cleanup must not stop the others, nor the re-raise
          }
        }
        if (proc.listenerCount(sig) === 1) {
          proc.removeListener(sig, handler);
          proc.kill(proc.pid, sig);
        }
      };
      proc.on(sig, handler);
    }
  }
  if (opts.first) list.unshift(cleanup);
  else list.push(cleanup);
}

/**
 * Hook the exit cleanup into `proc` once: on `exit` (normal exit, `process.exit`, uncaught crash),
 * and on SIGINT/SIGTERM/SIGHUP through the shared {@link addExitSignalCleanup} dispatcher, which
 * re-raises the signal when it is the ONLY listener so the process still dies with the signal's
 * default behavior; when another component handles the signal too, that component decides.
 */
export function installScratchExitCleanup(
  proc: ProcessLike = process as unknown as ProcessLike,
  cleanup: () => unknown = cleanupOwnedScratchSync
): void {
  if (installedOn.has(proc)) return;
  installedOn.add(proc);
  proc.on("exit", () => {
    cleanup();
  });
  addExitSignalCleanup(proc, cleanup);
}

// ── Orphan detection, the startup sweep, and `sparra gc` ────────────────────────────────────────

/** `foreign`: a scratch-shaped entry Sparra cannot prove this user owns (a symlink, another uid's
 *  dir, or a symlinked / other-uid owner file). Reported, never deleted by the sweep or `sparra gc`. */
export type ScratchState = "live" | "orphan" | "recent" | "foreign";

/** The slice of `fs.Stats` the ownership checks read (an injectable seam for tests). */
export interface ScratchStat {
  uid: number;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface ScratchEntry {
  dir: string;
  state: ScratchState;
  /** One line explaining the classification. */
  reason: string;
  owner?: ScratchOwner;
  /** Milliseconds since the folder was last touched (newest mtime of the root + its subdirs). */
  idleMs: number;
}

export interface ScratchScanOpts {
  baseDir?: string;
  /** Age fallback for owner-less folders. */
  orphanAgeHours?: number;
  now?: number;
  /** Liveness probe for an owner pid (default: `process.kill(pid, 0)`, EPERM counts as alive). */
  isAlive?: (pid: number) => boolean;
  host?: string;
  /** No-follow stat used by the ownership checks (default `fs.lstatSync`). */
  lstat?: (p: string) => ScratchStat;
  /** The current uid (default `process.getuid()`; absent on platforms without one ⇒ no uid check). */
  uid?: number;
}

/** Why `dir` is NOT provably this user's scratch (→ `foreign`), or `undefined` when it is: a real
 *  directory (not a symlink) owned by the current uid, whose owner file — if present — is a regular
 *  file owned by the current uid. A stat failure is foreign too (default-deny). */
function foreignReason(dir: string, opts: ScratchScanOpts): string | undefined {
  const lstat = opts.lstat ?? ((p: string) => fs.lstatSync(p));
  const uid = "uid" in opts ? opts.uid : process.getuid?.();
  let st: ScratchStat;
  try {
    st = lstat(dir);
  } catch {
    return "cannot be stat'ed — not provably ours";
  }
  if (st.isSymbolicLink()) return "is a symlink, not a directory";
  if (!st.isDirectory()) return "is not a directory";
  if (uid !== undefined && st.uid !== uid) return `owned by uid ${st.uid}, not this user (${uid})`;
  let ost: ScratchStat | undefined;
  try {
    ost = lstat(path.join(dir, SCRATCH_OWNER_FILE));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return "owner file cannot be stat'ed — not provably ours";
  }
  if (ost) {
    if (ost.isSymbolicLink()) return "owner file is a symlink";
    if (!ost.isFile()) return "owner file is not a regular file";
    if (uid !== undefined && ost.uid !== uid) return `owner file owned by uid ${ost.uid}, not this user (${uid})`;
  }
  return undefined;
}

export function pidIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readOwner(dir: string): ScratchOwner | undefined {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(dir, SCRATCH_OWNER_FILE), "utf8")) as Partial<ScratchOwner>;
    if (typeof o.pid === "number" && typeof o.host === "string") {
      return { pid: o.pid, host: o.host, createdAt: String(o.createdAt ?? "") };
    }
  } catch {
    // absent or unreadable → treated as owner-less
  }
  return undefined;
}

function newestMtimeMs(dir: string): number {
  let newest = 0;
  for (const p of [dir, ...SCRATCH_SUBDIRS.map((s) => path.join(dir, s))]) {
    try {
      newest = Math.max(newest, fs.lstatSync(p).mtimeMs); // lstat: never follow a planted link
    } catch {
      // a missing subdir is fine
    }
  }
  return newest;
}

/** Classify one scratch folder. Pure apart from the reads it names. */
export function classifyScratch(dir: string, opts: ScratchScanOpts = {}): ScratchEntry {
  const now = opts.now ?? Date.now();
  const isAlive = opts.isAlive ?? pidIsAlive;
  const host = opts.host ?? os.hostname();
  const maxIdleMs = (opts.orphanAgeHours ?? DEFAULT_ORPHAN_AGE_HOURS) * 3_600_000;
  const idleMs = Math.max(0, now - newestMtimeMs(dir));
  if (owned.has(dir)) return { dir, state: "live", reason: "owned by this process", idleMs };
  // Ownership BEFORE the owner file is even read: a shared temp dir lets anyone plant a
  // `sprj-<8hex>` entry (or a symlink to their target), so only this user's real dirs can be orphans.
  const foreign = foreignReason(dir, opts);
  if (foreign) return { dir, state: "foreign", reason: foreign, idleMs };
  const owner = readOwner(dir);
  if (owner) {
    if (owner.host !== host) return { dir, state: "live", reason: `owned by pid ${owner.pid} on another host (${owner.host})`, owner, idleMs };
    if (isAlive(owner.pid)) return { dir, state: "live", reason: `owner pid ${owner.pid} is running`, owner, idleMs };
    return { dir, state: "orphan", reason: `owner pid ${owner.pid} is gone`, owner, idleMs };
  }
  const hours = (idleMs / 3_600_000).toFixed(1);
  return idleMs >= maxIdleMs
    ? { dir, state: "orphan", reason: `no owner file, idle ${hours}h (≥ ${opts.orphanAgeHours ?? DEFAULT_ORPHAN_AGE_HOURS}h)`, idleMs }
    : { dir, state: "recent", reason: `no owner file, idle only ${hours}h — kept`, idleMs };
}

/** Every `sprj-<8hex>` directory OR symlink directly under `baseDir`, classified (never followed: a
 *  symlink is reported `foreign`). Other non-directory entries are skipped. */
export function scanScratch(opts: ScratchScanOpts = {}): ScratchEntry[] {
  const baseDir = opts.baseDir ?? os.tmpdir();
  const lstat = opts.lstat ?? ((p: string) => fs.lstatSync(p));
  let names: string[];
  try {
    names = fs.readdirSync(baseDir);
  } catch {
    return [];
  }
  const out: ScratchEntry[] = [];
  for (const name of names.sort()) {
    if (!SCRATCH_NAME_RE.test(name)) continue;
    const dir = path.join(baseDir, name);
    try {
      const st = lstat(dir);
      if (!st.isDirectory() && !st.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    out.push(classifyScratch(dir, opts));
  }
  return out;
}

/** Disk usage of a directory in bytes (`du -sk`, falling back to a walk). */
export function dirSizeBytes(dir: string): number {
  const r = spawnSync("du", ["-sk", dir], { encoding: "utf8" });
  const kb = r.status === 0 ? Number.parseInt(String(r.stdout).split(/\s/)[0] ?? "", 10) : Number.NaN;
  if (Number.isFinite(kb)) return kb * 1024;
  let total = 0;
  const walk = (p: string) => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      let kids: string[] = [];
      try {
        kids = fs.readdirSync(p);
      } catch {
        return;
      }
      for (const k of kids) walk(path.join(p, k));
    } else total += st.size;
  };
  walk(dir);
  return total;
}

export interface SweepResult {
  removed: string[];
  failed: string[];
}

/**
 * Delete every ORPHAN scratch under `baseDir`. Live, recent and foreign entries are never touched. Async so a
 * long-lived server does not block on a 40 GB delete; errors are collected, never thrown.
 */
export async function sweepOrphanScratch(opts: ScratchScanOpts = {}): Promise<SweepResult> {
  const result: SweepResult = { removed: [], failed: [] };
  if (keepScratchFromEnv()) return result;
  for (const e of scanScratch(opts)) {
    if (e.state !== "orphan") continue;
    try {
      await fs.promises.rm(e.dir, { recursive: true, force: true, maxRetries: 2 });
      result.removed.push(e.dir);
    } catch {
      result.failed.push(e.dir);
    }
  }
  return result;
}

/** Human-readable byte count (GB/MB/KB). */
export function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

// ── Disk-space preflight ───────────────────────────────────────────────────────────────────────

export interface DiskCheck {
  /** Lowest free space across the checked paths, in bytes. */
  freeBytes: number;
  /** The path whose volume had the least free space. */
  path: string;
  level: "ok" | "warn" | "refuse";
  message?: string;
}

export function freeBytesAt(p: string): number | undefined {
  try {
    const s = fs.statfsSync(p);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return undefined;
  }
}

/** One large build-output folder inside a registered unit worktree, as a disk message names it (the
 *  full listing is `src/build/buildDirs.ts`; only the fields the message needs live here). */
export interface DiskHintBuildDir {
  /** The unit worktree's registry name. */
  worktree: string;
  /** The folder's path relative to that worktree (`node_modules`, `pkg/.build`). */
  rel: string;
  sizeBytes: number;
}

/** One big build folder in a temp dir, as a disk message names it (the full listing is
 *  `src/build/tempBuildDirs.ts`). Not Sparra's: nothing proves who made it. */
export interface DiskHintTempBuildDir {
  dir: string;
  sizeBytes: number;
}

/** What a low-disk message can point at. Measured ONLY when the check is not `ok`, so a healthy
 *  launch measures nothing. Absent → no folder is named and gc is not mentioned. */
export interface DiskHintScans {
  /** The biggest build folders in this repo's unit worktrees, biggest first. */
  buildDirs?: () => DiskHintBuildDir[];
  /** Bytes `sparra gc --yes` would reclaim (orphaned role scratch). */
  orphanBytes?: () => number;
  /** The big build folders in the temp dirs (bounded by the temp listing's own budget); only the
   *  biggest is named. */
  tempBuildDirs?: () => DiskHintTempBuildDir[];
}

/** How many build folders a low-disk message names. */
export const DISK_HINT_MAX_BUILD_DIRS = 3;

/**
 * The "what to free" part of a low-disk message. Why: the old text always suggested
 * `sparra gc --yes`, which once had 0 KB to reclaim while the loop's own unit worktrees held tens of
 * GB of build output. So gc is named only when it has something to delete, and the biggest build
 * folders are named with the command that removes their worktree. The biggest temp-dir build folder
 * is named too, as not Sparra's to delete (no command). A scan that throws names nothing.
 */
function diskHint(scans: DiskHintScans): string {
  const attempt = <T>(fn: (() => T) | undefined, fallback: T): T => {
    try {
      return fn ? fn() : fallback;
    } catch {
      return fallback;
    }
  };
  const parts: string[] = [];
  const orphan = attempt(scans.orphanBytes, 0);
  if (orphan > 0) parts.push(`\`sparra gc --yes\` would reclaim ${formatBytes(orphan)} of orphaned role scratch.`);
  const dirs = attempt(scans.buildDirs, []).slice(0, DISK_HINT_MAX_BUILD_DIRS);
  if (dirs.length) {
    const named = dirs.map((d) => `${formatBytes(d.sizeBytes)} ${d.worktree}/${d.rel}`).join(", ");
    const commands = [...new Set(dirs.map((d) => d.worktree))].map((n) => `\`sparra role rm-worktree --name ${n}\``);
    parts.push(
      `Largest build folders in this repo's unit worktrees: ${named}. Remove a finished worktree with ` +
        `${commands.join(" or ")} (\`sparra gc\` lists them all).`
    );
  }
  const biggestTemp = attempt(scans.tempBuildDirs, []).reduce<DiskHintTempBuildDir | undefined>(
    (best, d) => (!best || d.sizeBytes > best.sizeBytes ? d : best),
    undefined
  );
  if (biggestTemp) {
    parts.push(
      `Biggest build folder in the temp dir: ${formatBytes(biggestTemp.sizeBytes)} ${biggestTemp.dir} — not Sparra's to delete; ` +
        `check what made it before removing it (\`sparra gc\` lists them all).`
    );
  }
  parts.push("Merged unit worktrees: `sparra worktree prune --merged --yes`.");
  return parts.join(" ");
}

/**
 * Check free space on the volumes of `paths` against a warn threshold and a hard floor (both GB;
 * 0 disables that check). An unreadable volume is skipped, never a refusal. `scans` feed the
 * message's hint and run only for a `warn`/`refuse` result.
 */
export function checkDiskSpace(
  paths: string[],
  limits: { warnFreeGb: number; minFreeGb: number },
  freeFn: (p: string) => number | undefined = freeBytesAt,
  scans: DiskHintScans = {}
): DiskCheck {
  let worst: { freeBytes: number; path: string } | undefined;
  for (const p of paths) {
    const free = freeFn(p);
    if (free === undefined) continue;
    if (!worst || free < worst.freeBytes) worst = { freeBytes: free, path: p };
  }
  if (!worst) return { freeBytes: Number.POSITIVE_INFINITY, path: "", level: "ok" };
  const gb = worst.freeBytes / 1024 ** 3;
  const free = `${gb.toFixed(1)} GB free on the volume holding ${worst.path}`;
  if (limits.minFreeGb > 0 && gb < limits.minFreeGb) {
    return {
      ...worst,
      level: "refuse",
      message: `Refusing to launch the role: only ${free}, below disk.minFreeGb (${limits.minFreeGb} GB). A Swift build inside a role can write 10–40 GB. ${diskHint(scans)}`,
    };
  }
  if (limits.warnFreeGb > 0 && gb < limits.warnFreeGb) {
    return { ...worst, level: "warn", message: `Low disk space: ${free}, below disk.warnFreeGb (${limits.warnFreeGb} GB). ${diskHint(scans)}` };
  }
  return { ...worst, level: "ok" };
}

/**
 * Fire-and-forget orphan sweep at process start (CLI role-launching commands, sparra-run-mcp).
 * Off under vitest (a test run must never delete the developer's real temp folders) unless
 * `SPARRA_SCRATCH_SWEEP_IN_TESTS=1`, and off when `scratch.keep` (or `SPARRA_KEEP_SCRATCH=1`) is on.
 * Returns the in-flight promise (tests await it; production callers do not).
 */
export function startupScratchSweep(
  cfg: { keep?: boolean } | undefined,
  opts: ScratchScanOpts & { log?: (msg: string) => void; env?: NodeJS.ProcessEnv } = {}
): Promise<SweepResult> | undefined {
  const env = opts.env ?? process.env;
  if (env.VITEST && env.SPARRA_SCRATCH_SWEEP_IN_TESTS !== "1") return undefined;
  if (cfg?.keep || keepScratchFromEnv(env)) return undefined;
  const p = sweepOrphanScratch(opts).then((r) => {
    if (r.removed.length) opts.log?.(`removed ${r.removed.length} orphaned role scratch folder(s) under ${opts.baseDir ?? os.tmpdir()}`);
    return r;
  });
  p.catch(() => {});
  return p;
}
