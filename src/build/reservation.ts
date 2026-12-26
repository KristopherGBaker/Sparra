import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { addExitSignalCleanup, pidIsAlive, type ProcessLike } from "../util/scratch.ts";
import { installGroupExitCleanup } from "../util/procGroup.ts";

/**
 * The exclusive-reservation core shared by the simulator pool (src/build/simulatorPool.ts) and the
 * machine-wide gate slot (src/build/gateSlot.ts). One record file per key in a user-level dir:
 *   - A file is created atomically: written in full under a temp name (`.tmp-<uuid>`), then
 *     hard-linked into place as `<key>.json` (`link` fails if the name exists), so no reader ever
 *     sees half a record.
 *   - A record carries pid + host + the process's start identity (defeats pid reuse) + a random
 *     token. A dead owner — or a live pid whose start identity differs — is taken over. Exactly one
 *     concurrent taker wins: to remove a stale record with token T a taker must first create the
 *     marker `<key>.reap-<T>` (again an atomic link). Markers are never reused (tokens are random),
 *     so a slow taker that read T can never remove the successor's fresh record. A reaper that died
 *     mid-takeover is itself taken over through the marker for ITS token.
 *   - A symlink, another uid's file or an unparseable record is held by "unknown": reported, never
 *     deleted. Release deletes only a file whose token is ours.
 *   - Release on exit/signal goes through the ONE shared dispatcher (`addExitSignalCleanup`), behind
 *     the procGroup teardown (registered `first`), so gate groups end before their reservation goes.
 */

/** Stale temp/marker files older than this are swept from a reservation dir. */
const LITTER_MAX_AGE_MS = 24 * 3_600_000;

/** The slice of `fs.Stats` the ownership checks read. */
export interface ReservationStat {
  uid: number;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

/** Injectable seams of the core (liveness, identity, ownership). */
export interface ReservationCoreDeps {
  isAlive?: (pid: number) => boolean;
  /** A process's start identity (defeats pid reuse); undefined when it cannot be read. */
  startIdentity?: (pid: number) => string | undefined;
  host?: string;
  pid?: number;
  /** The current uid (default `process.getuid()`); a file owned by another uid is foreign. */
  uid?: number;
  lstat?: (p: string) => ReservationStat;
}

/** The core's seams, resolved against one reservation dir. */
export interface ResolvedReservation {
  dir: string;
  host: string;
  pid: number;
  uid?: number;
  isAlive: (pid: number) => boolean;
  startIdentity: (pid: number) => string | undefined;
  lstat: (p: string) => ReservationStat;
  selfStart: string | undefined;
}

/** The fields every record carries (the users add their own beside them). */
export interface ReservationRecordCore {
  pid: number;
  host: string;
  /** The owner process's start identity (absent when it could not be read). */
  startId?: string;
  token: string;
}

export type ReservationRead<R extends ReservationRecordCore> =
  | { kind: "missing" }
  | { kind: "foreign"; reason: string }
  | { kind: "record"; rec: R };

let ownStartId: string | undefined | null = null;

/** A process's start identity: `/proc/<pid>/stat` starttime on Linux, else `ps -o lstart=`. */
export function processStartIdentity(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[19]) return `linux:${fields[19]}`;
  } catch {
    // not Linux (or no procfs) — fall through to ps
  }
  const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000, env: { ...process.env, LC_ALL: "C" } });
  const out = (r.stdout ?? "").trim();
  return r.status === 0 && out ? `ps:${out}` : undefined;
}

/** Resolve the seams for `dir`. This process's own start identity is read once and cached, unless a
 *  pid or identity is injected. */
export function resolveReservation(deps: ReservationCoreDeps, dir: string): ResolvedReservation {
  const startIdentity = deps.startIdentity ?? processStartIdentity;
  const pid = deps.pid ?? process.pid;
  let selfStart: string | undefined;
  if (deps.startIdentity || deps.pid !== undefined) selfStart = startIdentity(pid);
  else {
    if (ownStartId === null) ownStartId = startIdentity(pid);
    selfStart = ownStartId;
  }
  return {
    dir,
    host: deps.host ?? os.hostname(),
    pid,
    uid: "uid" in deps ? deps.uid : process.getuid?.(),
    isAlive: deps.isAlive ?? pidIsAlive,
    startIdentity,
    lstat: deps.lstat ?? ((p: string) => fs.lstatSync(p)),
    selfStart,
  };
}

/** Test seam: forget the cached own start identity. */
export function resetReservationCoreForTests(): void {
  ownStartId = null;
}

export const reservationFile = (dir: string, key: string): string => path.join(dir, `${key}.json`);
export const reapMarkerFile = (dir: string, key: string, token: string): string => path.join(dir, `${key}.reap-${token}`);

/** Read the record at `file`: missing, foreign (with why — never ours to delete), or a record. */
export function readReservation<R extends ReservationRecordCore>(file: string, r: ResolvedReservation): ReservationRead<R> {
  let st: ReservationStat;
  try {
    st = r.lstat(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "foreign", reason: "cannot be stat'ed" };
  }
  if (st.isSymbolicLink()) return { kind: "foreign", reason: "the reservation file is a symlink" };
  if (!st.isFile()) return { kind: "foreign", reason: "the reservation file is not a regular file" };
  if (r.uid !== undefined && st.uid !== r.uid) return { kind: "foreign", reason: `the reservation file is owned by uid ${st.uid}` };
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "foreign", reason: "the reservation file cannot be read" };
  }
  try {
    const o = JSON.parse(raw) as Partial<R>;
    if (typeof o.pid === "number" && Number.isInteger(o.pid) && typeof o.host === "string" && typeof o.token === "string" && o.token) {
      return { kind: "record", rec: o as R };
    }
  } catch {
    // fall through
  }
  return { kind: "foreign", reason: "the reservation file is not a Sparra record" };
}

/** True when the record's owner is provably gone: same host and the pid is dead, or the pid is live
 *  but belongs to a different process (start identity mismatch). Another host is never judged. */
export function isStaleReservation(rec: ReservationRecordCore, r: ResolvedReservation): boolean {
  if (rec.host !== r.host) return false;
  if (rec.pid === r.pid) return rec.startId !== undefined && r.selfStart !== undefined && rec.startId !== r.selfStart;
  if (!r.isAlive(rec.pid)) return true;
  if (rec.startId === undefined) return false;
  const now = r.startIdentity(rec.pid);
  return now !== undefined && now !== rec.startId;
}

/** Write `rec` in full under a temp name, then hard-link it to `file`. False when `file` exists. */
export function linkExclusive(dir: string, file: string, rec: object): boolean {
  const tmp = path.join(dir, `.tmp-${randomUUID()}`);
  fs.writeFileSync(tmp, `${JSON.stringify(rec)}\n`, { flag: "wx", mode: 0o600 });
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // already gone
    }
  }
}

/**
 * Remove the stale record `stale` from `<key>.json` — only as the ONE taker that wins the marker
 * chain `reap-<stale token>` → `reap-<dead reaper's token>` → … Returns `removed` (we removed it),
 * `gone` (we won, but the file had already changed — retry the acquire), or `lost` (a live taker is on it).
 */
function reap<R extends ReservationRecordCore>(key: string, stale: R, make: () => R, r: ResolvedReservation): "removed" | "gone" | "lost" {
  const file = reservationFile(r.dir, key);
  let gen = stale.token;
  for (let depth = 0; depth < 8; depth++) {
    const marker = reapMarkerFile(r.dir, key, gen);
    if (linkExclusive(r.dir, marker, make())) {
      const cur = readReservation<R>(file, r);
      if (cur.kind === "record" && cur.rec.token === stale.token) {
        fs.unlinkSync(file);
        return "removed";
      }
      return "gone";
    }
    const m = readReservation<R>(marker, r);
    if (m.kind !== "record" || !isStaleReservation(m.rec, r)) return "lost";
    gen = m.rec.token;
  }
  return "lost";
}

/** Try to take `<key>.json` once (taking over a provably dead owner). Never waits. `make` builds a
 *  fresh record (new token) for each attempt and each reap marker. On a miss, `read` is what holds it. */
export function tryReserveKey<R extends ReservationRecordCore>(
  key: string,
  make: () => R,
  r: ResolvedReservation
): { ok: true; token: string; file: string } | { ok: false; read: ReservationRead<R> } {
  const file = reservationFile(r.dir, key);
  let last: ReservationRead<R> = { kind: "missing" };
  for (let attempt = 0; attempt < 4; attempt++) {
    const rec = make();
    if (linkExclusive(r.dir, file, rec)) return { ok: true, token: rec.token, file };
    last = readReservation<R>(file, r);
    if (last.kind === "missing") continue;
    if (last.kind === "foreign" || !isStaleReservation(last.rec, r)) return { ok: false, read: last };
    if (reap(key, last.rec, make, r) === "lost") return { ok: false, read: last };
  }
  return { ok: false, read: last };
}

/** Delete `file` only while it still carries `token`. True when it was removed. */
export function releaseReservation(file: string, token: string, r: ResolvedReservation): boolean {
  const cur = readReservation(file, r);
  if (cur.kind !== "record" || cur.rec.token !== token) return false;
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/** Make (0700) and check the reservation dir (`label` names it in the error `fail` builds), and sweep
 *  day-old temp/marker litter it owns. */
export function prepareReservationDir(r: ResolvedReservation, label: string, fail: (msg: string) => Error): void {
  fs.mkdirSync(r.dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(r.dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw fail(`${label} ${r.dir} is not a real directory`);
  }
  if (r.uid !== undefined && st.uid !== r.uid) {
    throw fail(`${label} ${r.dir} is owned by uid ${st.uid}, not this user`);
  }
  let names: string[] = [];
  try {
    names = fs.readdirSync(r.dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - LITTER_MAX_AGE_MS;
  for (const n of names) {
    if (!n.startsWith(".tmp-") && !n.includes(".reap-")) continue;
    const p = path.join(r.dir, n);
    try {
      const s = fs.lstatSync(p);
      if (s.isFile() && (r.uid === undefined || s.uid === r.uid) && s.mtimeMs < cutoff) fs.unlinkSync(p);
    } catch {
      // raced with another sweeper
    }
  }
}

/**
 * Hook `release` into `proc` once per `installed` set: the procGroup teardown is installed first (it
 * is `first` on the shared dispatcher and its `exit` listener is registered ahead of ours), so a
 * run's gate and CLI groups end before the reservation they ran under is released.
 */
export function installReservationReleaseOnExit(proc: ProcessLike, release: () => unknown, installed: WeakSet<object>): void {
  if (installed.has(proc)) return;
  installed.add(proc);
  installGroupExitCleanup(proc);
  proc.on("exit", () => {
    release();
  });
  addExitSignalCleanup(proc, release);
}
