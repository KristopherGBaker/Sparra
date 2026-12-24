import { spawnSync, type ChildProcess, type SpawnOptions, type spawn as nodeSpawn } from "node:child_process";
import { addExitSignalCleanup, type ProcessLike } from "./scratch.ts";
import { warn } from "./log.ts";

/**
 * Process groups for everything Sparra starts that may itself start more processes (verify gates,
 * the agy CLI, the Claude Code CLI).
 *
 * Why groups: killing only the direct child leaves its descendants running. A `make test` whose
 * recipe started a 14 s grandchild returned 14 s after a 2 s timeout, because the grandchild held
 * the stdout pipe open and the executor waited for `close`; in the field a 300 s gate took 1,219 s.
 * A child spawned as a group LEADER (`detached: true` on POSIX → `setsid`) gives every descendant
 * that does not start its own session the same pgid, so one `kill(-pgid, sig)` reaches all of them,
 * atomically, without walking ancestry. A parent-pid process-table walk is racy (a child forks between the
 * listing and the kill, or a pid is reused) and is deliberately not used anywhere.
 *
 * Safety: only a pgid this process REGISTERED (one it spawned as a leader) is ever signalled, and
 * the guard refuses 0, 1, negatives, non-integers, our own pid and our own process GROUP (started
 * from a shell, Sparra belongs to a group led by some other pid, and signalling it would hit Sparra and
 * its siblings). Node exposes no `getpgid`, so our group is read once from the process table for our
 * own pid only; where that lookup is unavailable, registration still covers it, since a pgid we
 * created is a fresh child's pid, never an existing group's.
 *
 * Limits: a descendant that calls `setsid`/`setpgid` itself (some test runners, simulators, daemons)
 * leaves the group and is not reached. That is documented per backend in `docs/backends.md`; nothing
 * here ever kills by process name.
 */

export type KillFn = (pid: number, signal: NodeJS.Signals | 0) => void;

/** Injectable seams: `kill` (default `process.kill`), the platform, our own pid and pgid. Timers are the
 *  global ones so vitest fake timers drive the grace period. */
export interface ProcGroupDeps {
  kill?: KillFn;
  platform?: NodeJS.Platform;
  selfPid?: number;
  selfPgid?: number | null;
}

/** SIGTERM → SIGKILL grace for a gate group: long enough for a test runner to flush and remove its
 *  temp files, short enough that a timeout still returns promptly. */
export const GROUP_GRACE_MS = 2_000;
/** How often `endGroup` checks whether the group has already emptied during the grace. */
const POLL_MS = 100;
/** Parent-death grace: a signal handler must finish synchronously, so the wait is a short sync poll. */
const EXIT_GRACE_MS = 250;

const registry = new Set<number>();

const defaultKill: KillFn = (pid, signal) => {
  process.kill(pid, signal);
};

/** True when process groups are available (every platform but Windows). */
export function supportsGroups(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32";
}

let cachedOwnPgid: number | null | undefined;

/** Our own process group id, looked up once (it never changes: Sparra never regroups itself). Null
 *  when it can't be read (Windows, or a sandbox that denies the lookup). */
export function ownPgid(): number | null {
  if (cachedOwnPgid === undefined) {
    cachedOwnPgid = null;
    if (supportsGroups()) {
      const r = spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8", timeout: 2_000 });
      const n = Number((r.stdout ?? "").trim());
      if (r.status === 0 && Number.isInteger(n) && n > 1) cachedOwnPgid = n;
    }
  }
  return cachedOwnPgid;
}

/** Why `pgid` must not be signalled, or null when it is a plausible child group. */
export function refuseGroupReason(pgid: unknown, selfPid: number = process.pid, selfPgid: number | null = ownPgid()): string | null {
  if (typeof pgid !== "number" || !Number.isInteger(pgid)) return "not an integer pid";
  if (pgid <= 1) return `pgid ${pgid} would signal our own group or every process`;
  if (pgid === selfPid) return "our own pid";
  if (pgid === selfPgid) return "our own process group";
  return null;
}

/** Record a group this process created. Refuses (returns false) anything the guard refuses. */
export function registerGroup(pgid: number | undefined, deps: ProcGroupDeps = {}): boolean {
  if (refuseGroupReason(pgid, deps.selfPid, deps.selfPgid)) return false;
  registry.add(pgid as number);
  installGroupExitCleanup();
  return true;
}

export function unregisterGroup(pgid: number | undefined): void {
  if (typeof pgid === "number") registry.delete(pgid);
}

export function isRegisteredGroup(pgid: number | undefined): boolean {
  return typeof pgid === "number" && registry.has(pgid);
}

/** The live registry (a copy), for diagnostics and tests. */
export function registeredGroups(): number[] {
  return [...registry];
}

/** Test seam: forget every registration (signals nothing). */
export function resetGroupsForTests(): void {
  registry.clear();
}

/**
 * Send `signal` to the whole group `-pgid`. The single place a group is signalled: refuses (no
 * `kill` call) a pgid the guard rejects or that this process never registered. Returns true when the
 * signal was delivered; false when refused or the group is already gone (ESRCH).
 */
export function signalGroup(pgid: number, signal: NodeJS.Signals | 0, deps: ProcGroupDeps = {}): boolean {
  if (refuseGroupReason(pgid, deps.selfPid, deps.selfPgid)) return false;
  if (!registry.has(pgid)) return false;
  try {
    (deps.kill ?? defaultKill)(-pgid, signal);
    return true;
  } catch {
    return false; // ESRCH: every member has exited; EPERM: not ours to signal
  }
}

/** True while the registered group still has at least one member. */
export function groupAlive(pgid: number, deps: ProcGroupDeps = {}): boolean {
  return signalGroup(pgid, 0, deps);
}

/**
 * End a registered group: SIGTERM, up to `graceMs` for it to empty, then SIGKILL; the pgid is
 * unregistered afterwards. Resolves once the SIGKILL (if needed) has been sent — callers must not
 * wait on a pipe `close` a descendant could hold. Safe on an unknown or already-ended pgid.
 */
export async function endGroup(pgid: number, opts: ProcGroupDeps & { graceMs?: number } = {}): Promise<void> {
  if (!isRegisteredGroup(pgid)) return;
  if (!signalGroup(pgid, "SIGTERM", opts)) {
    unregisterGroup(pgid);
    return;
  }
  const grace = opts.graceMs ?? GROUP_GRACE_MS;
  const deadline = Date.now() + grace;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, Math.min(POLL_MS, Math.max(1, deadline - Date.now()))));
    if (!groupAlive(pgid, opts)) {
      unregisterGroup(pgid);
      return;
    }
  }
  signalGroup(pgid, "SIGKILL", opts);
  unregisterGroup(pgid);
}

/** Spawn options for a group leader: `detached: true` on POSIX (the child calls `setsid`). Windows
 *  has no process groups and `detached` there means a new console, so it is left alone. */
export function groupSpawnOptions<T extends SpawnOptions>(opts: T, platform: NodeJS.Platform = process.platform): T {
  return supportsGroups(platform) ? { ...opts, detached: true } : opts;
}

/**
 * Spawn `command` as a registered group leader. Same signature as `child_process.spawn` plus the
 * injectable spawner; the child is NOT `unref`'d, so the caller still waits for it as usual.
 */
export function spawnGroup(
  spawnFn: typeof nodeSpawn,
  command: string,
  args: readonly string[],
  opts: SpawnOptions,
  deps: ProcGroupDeps = {}
): ChildProcess {
  const platform = deps.platform ?? process.platform;
  const child = spawnFn(command, args, groupSpawnOptions(opts, platform));
  if (supportsGroups(platform)) registerGroup(child.pid, deps);
  return child;
}

/**
 * End `child`'s group (when it leads a registered one), else fall back to killing the child alone.
 * Fire-and-forget for abort/teardown paths that cannot await.
 */
export function endChildGroup(child: Pick<ChildProcess, "pid" | "kill">, opts: ProcGroupDeps & { graceMs?: number } = {}): void {
  const pid = child.pid;
  if (typeof pid === "number" && isRegisteredGroup(pid)) {
    void endGroup(pid, opts);
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // already gone
  }
}

/**
 * Synchronous teardown of every registered group, for the exit/signal path where nothing async
 * runs again: SIGTERM all, a short sync poll, SIGKILL the rest. The sleep is injectable for tests.
 */
export function endAllGroupsSync(
  deps: ProcGroupDeps & { graceMs?: number; sleepSync?: (ms: number) => void } = {}
): number[] {
  const groups = [...registry];
  if (groups.length === 0) return [];
  const live = groups.filter((g) => signalGroup(g, "SIGTERM", deps));
  const sleepSync = deps.sleepSync ?? defaultSleepSync;
  const grace = deps.graceMs ?? EXIT_GRACE_MS;
  for (let waited = 0; waited < grace && live.some((g) => groupAlive(g, deps)); waited += 25) sleepSync(25);
  for (const g of live) signalGroup(g, "SIGKILL", deps);
  for (const g of groups) registry.delete(g);
  return groups;
}

function defaultSleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const cleanupInstalledOn = new WeakSet<object>();

/**
 * Parent death: when Sparra itself gets SIGTERM/SIGINT/SIGHUP (or exits), end every live gate
 * group. Gates run as their own group leaders, so a terminal Ctrl-C or a `kill` of Sparra no longer
 * reaches them on its own. Registered FIRST on the shared exit-signal dispatcher in `scratch.ts`, so
 * gates stop before their scratch is deleted and the signal is still re-raised exactly once.
 */
export function installGroupExitCleanup(
  proc: ProcessLike = process as unknown as ProcessLike,
  cleanup: () => unknown = () => {
    const ended = endAllGroupsSync();
    if (ended.length) warn(`ended ${ended.length} process group(s) Sparra started: ${ended.join(", ")}`);
  }
): void {
  if (cleanupInstalledOn.has(proc)) return;
  cleanupInstalledOn.add(proc);
  proc.on("exit", () => {
    cleanup();
  });
  addExitSignalCleanup(proc, cleanup, { first: true });
}
