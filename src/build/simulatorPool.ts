import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { SparraConfig } from "../config.ts";
import { addExitSignalCleanup, pidIsAlive, type ProcessLike } from "../util/scratch.ts";
import { installGroupExitCleanup } from "../util/procGroup.ts";
import { info } from "../util/log.ts";
import { sleep as defaultSleep } from "../util/sleep.ts";
import { prepareTouchstone, TOUCHSTONE_LEASE_ENV, touchstoneLeaseText, type TouchstoneDeps, type TouchstoneReport } from "./touchstoneLease.ts";

/**
 * The iOS simulator pool (`exercise.ios.simulators`): each generator/evaluator role-run that can
 * execute on a simulator reserves ONE pool simulator for its whole life, so parallel runs never share
 * a device. Installing a build ends a running copy of the same app, so two runs of one app on one
 * simulator kill each other's test hosts (the field report: three runs on "iPhone 17 Pro", Touchstone
 * answering `device_busy`, load average 557).
 *
 * The rules this module enforces:
 *   - Entries resolve through `xcrun simctl list devices available --json` — the ONLY simctl call.
 *     Sparra never makes, wipes, stops or removes a simulator, and boots one only through Touchstone
 *     (src/build/touchstoneLease.ts, when it is installed). A name must match exactly one
 *     available device, and the resolved device's name must be unique on this Mac: `xcodebuild
 *     -destination "platform=iOS Simulator,name=…"` matches names only (a UDID needs `id=`), so the
 *     handed-over `SIMULATOR` is always the name and a shared name would be ambiguous there.
 *   - Reservations are USER-LEVEL (one dir shared by every repo, worktree and Sparra process on the
 *     Mac), one file per UDID. A file is created atomically: written in full under a temp name, then
 *     hard-linked into place (`link` fails if the name exists), so no reader ever sees half a record.
 *   - A record carries pid + host + the process's start identity (defeats pid reuse) + a random
 *     token. A dead owner — or a live pid whose start identity differs — is taken over. Exactly one
 *     concurrent taker wins: to remove a stale record with token T a taker must first create the
 *     marker `<udid>.reap-<T>` (again an atomic link). Markers are never reused (tokens are random),
 *     so a slow taker that read T can never remove the successor's fresh record. A reaper that died
 *     mid-takeover is itself taken over through the marker for ITS token.
 *   - A symlink, another uid's file or an unparseable record is held by "unknown": reported as a
 *     holder, never deleted. Release deletes only a file whose token is ours.
 *   - Release runs after the run's process groups have ended: on the normal path after the run
 *     returns, on a signal through the ONE shared dispatcher (`addExitSignalCleanup`) behind the
 *     procGroup teardown (registered `first`), and on `exit`.
 *   - When every pool simulator is held the run WAITS (before any session, so no model spend and no
 *     idle watchdog), logs the holders, takes the first one freed, and gives up after
 *     {@link SIMULATOR_WAIT_MAX_MS} with an environment error naming the holders.
 */

/** Env override for the reservation dir (tests point it at a temp dir). */
export const SIMULATOR_RESERVATIONS_DIR_ENV = "SPARRA_SIMULATOR_RESERVATIONS_DIR";
/** The UDID hand-over variable (fixed name; the name variable is `exercise.ios.simulatorEnv`). */
export const SIMULATOR_UDID_ENV = "SIMULATOR_UDID";
/** Touchstone's device-wait knob, set for a reserved run unless the environment already sets it. */
export const TOUCHSTONE_WAIT_DEVICE_ENV = "TOUCHSTONE_WAIT_DEVICE";
export const TOUCHSTONE_WAIT_DEVICE_DEFAULT = "10m";
/** Default `exercise.ios.simulatorEnv`. */
export const DEFAULT_SIMULATOR_ENV = "SIMULATOR";
/** How long a run waits for a free pool simulator before failing as an environment problem. */
export const SIMULATOR_WAIT_MAX_MS = 30 * 60_000;
/** How often a waiting run re-checks the pool. */
export const SIMULATOR_POLL_MS = 2_000;
/** Stale temp/marker files older than this are swept from the reservation dir. */
const LITTER_MAX_AGE_MS = 24 * 3_600_000;
/** The one simctl argv this unit runs. */
export const SIMCTL_LIST_ARGV = ["xcrun", "simctl", "list", "devices", "available", "--json"] as const;
/** Pool entries and resolved names: letters, digits, space, `.`, `_`, `(`, `)`, `-`; no leading or
 *  trailing space. They reach a Makefile's shell, so quotes, `$`, backticks, `;`, `,` and newlines
 *  never pass. */
export const SIMULATOR_ENTRY_RE = /^[A-Za-z0-9._()-](?:[A-Za-z0-9 ._()-]*[A-Za-z0-9._()-])?$/;
const UDID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

/** A pool simulator this run holds. */
export interface ReservedSimulator {
  name: string;
  udid: string;
  /** A Touchstone lease is held on it (the handle itself rides only the env layer). */
  lease?: true;
}

/** A device from the simctl listing, with its state (`Booted`, `Shutdown`, …) for the boot decision. */
export interface ListedSimulator extends ReservedSimulator {
  state?: string;
}

/** What the envelope / loop ledger report for a reserved run. */
export interface SimulatorReport extends ReservedSimulator {
  waitSeconds: number;
  /** Present when Touchstone was used: lease held, booted by Touchstone, lease lost, problem code. */
  touchstone?: TouchstoneReport;
}

/** Who holds a pool simulator (an `unknown` reason when the file is not a record Sparra can read). */
export interface SimulatorHolder {
  name: string;
  udid: string;
  pid?: number;
  host?: string;
  role?: string;
  repo?: string;
  createdAt?: string;
  unknown?: string;
  /** Held outside Sparra's reservation files (e.g. another Touchstone client). */
  client?: string;
}

/** The wait expired: how long it waited and who held the pool. */
export interface SimulatorUnavailable {
  waitedSeconds: number;
  holders: SimulatorHolder[];
}

/** `config`: a bad pool entry; `simctl`: the listing failed; `unavailable`: the wait expired;
 *  `aborted`: the wait was cancelled (abort signal or an exit signal). Environment errors, never grades. */
export type SimulatorPoolErrorCode = "config" | "simctl" | "unavailable" | "aborted";

export class SimulatorPoolError extends Error {
  readonly code: SimulatorPoolErrorCode;
  readonly unavailable?: SimulatorUnavailable;
  constructor(code: SimulatorPoolErrorCode, message: string, unavailable?: SimulatorUnavailable) {
    super(message);
    this.name = "SimulatorPoolError";
    this.code = code;
    if (unavailable) this.unavailable = unavailable;
  }
}

export interface SimctlResult {
  code: number | null;
  stdout: string;
  stderr?: string;
  /** Set when the process could not be spawned at all. */
  error?: string;
}

export type SimctlLister = (argv: readonly string[]) => SimctlResult | Promise<SimctlResult>;

/** The slice of `fs.Stats` the ownership checks read. */
export interface ReservationStat {
  uid: number;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

/** Injectable seams. Tests inject the listing, clock, liveness and dir; none ever runs real simctl. */
export interface SimulatorPoolDeps {
  listDevices?: SimctlLister;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  isAlive?: (pid: number) => boolean;
  /** A process's start identity (defeats pid reuse); undefined when it cannot be read. */
  startIdentity?: (pid: number) => string | undefined;
  dir?: string;
  env?: NodeJS.ProcessEnv;
  host?: string;
  pid?: number;
  /** The current uid (default `process.getuid()`); a reservation file owned by another uid is foreign. */
  uid?: number;
  lstat?: (p: string) => ReservationStat;
  log?: (msg: string) => void;
  signal?: AbortSignal;
  maxWaitMs?: number;
  pollMs?: number;
  /** The process the exit release hooks into (default `process`). */
  proc?: ProcessLike;
  /** Reservation hooks — see {@link ReservationHooks}; `reserveRunSimulator` sets Touchstone's. */
  hooks?: ReservationHooks;
  /** Touchstone seams (src/build/touchstoneLease.ts); `reserveRunSimulator` only. */
  touchstone?: TouchstoneDeps;
}

/** What `afterReserve` may answer: the simulator is busy elsewhere (give it back, report the
 *  holder, keep waiting), or a Touchstone lease is now held on it. */
export type ReserveOutcome = { busy: SimulatorHolder } | { lease: true };

/**
 * Hooks around a reservation (Touchstone leases, src/build/touchstoneLease.ts, use them). `skip`
 * runs before a reservation file is tried: a holder skips that simulator for this poll (a cooldown).
 * `afterReserve` runs once the simulator is ours (before the run starts); a `busy` answer releases
 * it again. `beforeRelease` runs synchronously just before the reservation file is removed (so it
 * also runs on the exit and signal paths).
 */
export interface ReservationHooks {
  skip?: (sim: ReservedSimulator) => SimulatorHolder | undefined;
  afterReserve?: (sim: ReservedSimulator) => void | ReserveOutcome | Promise<void | ReserveOutcome>;
  beforeRelease?: (sim: ReservedSimulator) => void;
}

// ── Config view ──────────────────────────────────────────────────────────────────────────────

/** The pool as configured (absent → empty). */
export function configuredPool(config: Pick<SparraConfig, "exercise">): string[] {
  return config.exercise.ios.simulators ?? [];
}

/** The configured name variable (default `SIMULATOR`). */
export function simulatorEnvKey(config: Pick<SparraConfig, "exercise">): string {
  return config.exercise.ios.simulatorEnv || DEFAULT_SIMULATOR_ENV;
}

/** The roles a reservation is taken for: the two that can execute on a simulator. */
const POOL_ROLES = new Set(["generator", "evaluator"]);

/**
 * Whether a role-run takes a reservation: a non-empty pool, not a macOS app, a generator or an
 * evaluator, and not an evaluator asked to `inspect` (it never executes). Everything else — contract
 * roles, reviewers, decomposer, reconciler, committer — never touches the pool.
 */
export function simulatorPoolApplies(
  config: Pick<SparraConfig, "exercise">,
  roleKind: string,
  evaluatorMode?: string
): boolean {
  if (configuredPool(config).length === 0) return false;
  if (config.exercise.ios.platform === "macos") return false;
  if (!POOL_ROLES.has(roleKind)) return false;
  if (roleKind === "evaluator" && evaluatorMode === "inspect") return false;
  return true;
}

// ── Resolution ───────────────────────────────────────────────────────────────────────────────

/** Why a pool entry (or a resolved simulator name) is unsafe to hand to a shell, or null. */
export function simulatorEntryProblem(v: unknown): string | null {
  if (typeof v !== "string") return "must be a string";
  if (v === "") return "must not be empty";
  if (!SIMULATOR_ENTRY_RE.test(v)) {
    return "may contain only letters, digits, spaces, '.', '_', '(', ')' and '-' (no leading/trailing space)";
  }
  return null;
}

/** Parse `simctl list devices available --json` into its available devices. Throws `simctl`. */
export function parseSimctlDevices(stdout: string): ListedSimulator[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new SimulatorPoolError("simctl", "simctl returned output that is not JSON (`xcrun simctl list devices available --json`)");
  }
  const runtimes = (parsed as { devices?: unknown } | null)?.devices;
  if (!runtimes || typeof runtimes !== "object" || Array.isArray(runtimes)) {
    throw new SimulatorPoolError("simctl", "simctl JSON has no `devices` map (`xcrun simctl list devices available --json`)");
  }
  const out: ListedSimulator[] = [];
  for (const list of Object.values(runtimes as Record<string, unknown>)) {
    if (!Array.isArray(list)) throw new SimulatorPoolError("simctl", "simctl JSON lists a runtime whose devices are not an array");
    for (const d of list) {
      const dev = d as { name?: unknown; udid?: unknown; isAvailable?: unknown; state?: unknown };
      if (typeof dev?.name !== "string" || typeof dev.udid !== "string") {
        throw new SimulatorPoolError("simctl", "simctl JSON lists a device without a string name and udid");
      }
      if (dev.isAvailable === false) continue;
      out.push({ name: dev.name, udid: dev.udid.toUpperCase(), ...(typeof dev.state === "string" ? { state: dev.state } : {}) });
    }
  }
  return out;
}

const defaultLister: SimctlLister = (argv) =>
  new Promise((resolve) => {
    execFile(argv[0]!, argv.slice(1), { encoding: "utf8", timeout: 60_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      // A string `code` (ENOENT, EACCES) means it never ran; a number is the exit status.
      const e = err as { code?: unknown; message: string } | null;
      if (e && typeof e.code === "string") resolve({ code: null, stdout: "", stderr: String(stderr ?? ""), error: e.message });
      else resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });

/** Run the one simctl listing and parse it. Throws `simctl` on a spawn error, nonzero exit or bad JSON. */
export async function listAvailableSimulators(deps: Pick<SimulatorPoolDeps, "listDevices"> = {}): Promise<ListedSimulator[]> {
  let r: SimctlResult;
  try {
    r = await (deps.listDevices ?? defaultLister)(SIMCTL_LIST_ARGV);
  } catch (e) {
    throw new SimulatorPoolError("simctl", `could not run \`xcrun simctl list devices available --json\`: ${(e as Error).message}`);
  }
  if (r.error) throw new SimulatorPoolError("simctl", `could not run \`xcrun simctl list devices available --json\`: ${r.error}`);
  if (r.code !== 0) {
    const tail = (r.stderr ?? "").trim().split("\n").slice(-3).join(" ").slice(0, 300);
    throw new SimulatorPoolError("simctl", `\`xcrun simctl list devices available --json\` exited ${r.code}${tail ? `: ${tail}` : ""}`);
  }
  return parseSimctlDevices(r.stdout);
}

const describeDevices = (devs: ReservedSimulator[]): string =>
  devs.length ? devs.map((d) => `${d.name} (UDID ${d.udid})`).join(", ") : "(none)";

/**
 * Resolve the configured entries against the available devices. Refuses (throws `config`) a
 * missing entry (listing what is available), an ambiguous name (listing each candidate's UDID), a
 * simulator whose name another available simulator shares, a name outside the entry charset, and two
 * entries that land on the same simulator.
 */
export function resolvePool(entries: readonly string[], devices: readonly ReservedSimulator[]): ReservedSimulator[] {
  const out: ReservedSimulator[] = [];
  const seen = new Map<string, string>();
  for (const entry of entries) {
    const problem = simulatorEntryProblem(entry);
    if (problem) throw new SimulatorPoolError("config", `exercise.ios.simulators entry ${JSON.stringify(entry)} ${problem}`);
    let dev: ReservedSimulator | undefined;
    if (UDID_RE.test(entry)) {
      dev = devices.find((d) => d.udid === entry.toUpperCase());
    } else {
      const named = devices.filter((d) => d.name === entry);
      if (named.length > 1) {
        throw new SimulatorPoolError(
          "config",
          `exercise.ios.simulators: "${entry}" matches ${named.length} available simulators (${named.map((d) => d.udid).join(", ")}). ` +
            `Give each a unique name (\`xcrun simctl rename <udid> <new name>\`, run it yourself) and list the new name.`
        );
      }
      dev = named[0];
    }
    if (!dev) {
      throw new SimulatorPoolError(
        "config",
        `exercise.ios.simulators: "${entry}" matches no available simulator on this Mac. Available: ${describeDevices([...devices])}.`
      );
    }
    const twins = devices.filter((d) => d.name === dev!.name && d.udid !== dev!.udid);
    if (twins.length) {
      throw new SimulatorPoolError(
        "config",
        `exercise.ios.simulators: "${entry}" is "${dev.name}" (${dev.udid}), but ${twins.map((t) => t.udid).join(", ")} share that name. ` +
          `xcodebuild's \`name=\` destination matches names only, so pool simulators need unique names: ` +
          `rename one (\`xcrun simctl rename <udid> <new name>\`, run it yourself).`
      );
    }
    const nameProblem = simulatorEntryProblem(dev.name);
    if (nameProblem) {
      throw new SimulatorPoolError("config", `exercise.ios.simulators: "${entry}" resolves to a simulator whose name ${nameProblem}; rename it.`);
    }
    const prior = seen.get(dev.udid);
    if (prior !== undefined) {
      throw new SimulatorPoolError(
        "config",
        `exercise.ios.simulators: "${entry}" and "${prior}" are the same simulator (${dev.udid}) — list each simulator once.`
      );
    }
    seen.set(dev.udid, entry);
    out.push({ name: dev.name, udid: dev.udid });
  }
  return out;
}

// ── Reservation dir + records ────────────────────────────────────────────────────────────────

/** The user-level reservation dir: the env override, else `$XDG_STATE_HOME` or `~/.local/state`
 *  `/sparra/simulators`. Never inside a repo. */
export function defaultReservationsDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const override = env[SIMULATOR_RESERVATIONS_DIR_ENV];
  if (override) return path.resolve(override);
  const state = env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : path.join(home, ".local", "state");
  return path.join(state, "sparra", "simulators");
}

interface ReservationRecord {
  v: 1;
  udid: string;
  name: string;
  pid: number;
  host: string;
  /** The owner process's start identity (absent when it could not be read). */
  startId?: string;
  token: string;
  repo?: string;
  role?: string;
  createdAt: string;
}

type ReadResult = { kind: "missing" } | { kind: "foreign"; reason: string } | { kind: "record"; rec: ReservationRecord };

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

interface Resolved {
  dir: string;
  host: string;
  pid: number;
  uid?: number;
  isAlive: (pid: number) => boolean;
  startIdentity: (pid: number) => string | undefined;
  lstat: (p: string) => ReservationStat;
  selfStart: string | undefined;
}

function resolveDeps(deps: SimulatorPoolDeps): Resolved {
  const startIdentity = deps.startIdentity ?? processStartIdentity;
  const pid = deps.pid ?? process.pid;
  let selfStart: string | undefined;
  if (deps.startIdentity || deps.pid !== undefined) selfStart = startIdentity(pid);
  else {
    if (ownStartId === null) ownStartId = startIdentity(pid);
    selfStart = ownStartId;
  }
  return {
    dir: deps.dir ?? defaultReservationsDir(deps.env),
    host: deps.host ?? os.hostname(),
    pid,
    uid: "uid" in deps ? deps.uid : process.getuid?.(),
    isAlive: deps.isAlive ?? pidIsAlive,
    startIdentity,
    lstat: deps.lstat ?? ((p: string) => fs.lstatSync(p)),
    selfStart,
  };
}

const recordFile = (dir: string, udid: string): string => path.join(dir, `${udid}.json`);
const markerFile = (dir: string, udid: string, token: string): string => path.join(dir, `${udid}.reap-${token}`);

function readRecord(file: string, r: Resolved): ReadResult {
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
    const o = JSON.parse(raw) as Partial<ReservationRecord>;
    if (typeof o.pid === "number" && Number.isInteger(o.pid) && typeof o.host === "string" && typeof o.token === "string" && o.token) {
      return { kind: "record", rec: o as ReservationRecord };
    }
  } catch {
    // fall through
  }
  return { kind: "foreign", reason: "the reservation file is not a Sparra record" };
}

/** True when the record's owner is provably gone: same host and the pid is dead, or the pid is live
 *  but belongs to a different process (start identity mismatch). Another host is never judged. */
function isStale(rec: ReservationRecord, r: Resolved): boolean {
  if (rec.host !== r.host) return false;
  if (rec.pid === r.pid) return rec.startId !== undefined && r.selfStart !== undefined && rec.startId !== r.selfStart;
  if (!r.isAlive(rec.pid)) return true;
  if (rec.startId === undefined) return false;
  const now = r.startIdentity(rec.pid);
  return now !== undefined && now !== rec.startId;
}

/** Write `rec` in full under a temp name, then hard-link it to `file`. False when `file` exists. */
function linkExclusive(dir: string, file: string, rec: object): boolean {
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

function newRecord(sim: ReservedSimulator, meta: ReservationMeta, r: Resolved): ReservationRecord {
  return {
    v: 1,
    udid: sim.udid,
    name: sim.name,
    pid: r.pid,
    host: r.host,
    ...(r.selfStart !== undefined ? { startId: r.selfStart } : {}),
    token: randomUUID(),
    ...(meta.repo ? { repo: meta.repo } : {}),
    ...(meta.role ? { role: meta.role } : {}),
    createdAt: new Date().toISOString(),
  };
}

/**
 * Remove the stale record `stale` from `<udid>.json` — only as the ONE taker that wins the marker
 * chain `reap-<stale token>` → `reap-<dead reaper's token>` → … Returns `removed` (we removed it),
 * `gone` (we won, but the file had already changed — retry the acquire), or `lost` (a live taker is on it).
 */
function reap(sim: ReservedSimulator, stale: ReservationRecord, meta: ReservationMeta, r: Resolved): "removed" | "gone" | "lost" {
  const file = recordFile(r.dir, sim.udid);
  let gen = stale.token;
  for (let depth = 0; depth < 8; depth++) {
    const marker = markerFile(r.dir, sim.udid, gen);
    if (linkExclusive(r.dir, marker, newRecord(sim, meta, r))) {
      const cur = readRecord(file, r);
      if (cur.kind === "record" && cur.rec.token === stale.token) {
        fs.unlinkSync(file);
        return "removed";
      }
      return "gone";
    }
    const m = readRecord(marker, r);
    if (m.kind !== "record" || !isStale(m.rec, r)) return "lost";
    gen = m.rec.token;
  }
  return "lost";
}

export interface ReservationMeta {
  role?: string;
  repo?: string;
}

function holderOf(sim: ReservedSimulator, res: ReadResult): SimulatorHolder {
  if (res.kind === "foreign") return { name: sim.name, udid: sim.udid, unknown: res.reason };
  if (res.kind === "missing") return { name: sim.name, udid: sim.udid, unknown: "changed hands while checking" };
  const { pid, host, role, repo, createdAt } = res.rec;
  return {
    name: sim.name,
    udid: sim.udid,
    pid,
    host,
    ...(typeof role === "string" ? { role } : {}),
    ...(typeof repo === "string" ? { repo } : {}),
    ...(typeof createdAt === "string" ? { createdAt } : {}),
  };
}

/** One line per holder, for logs and the expiry error. */
export function describeHolder(h: SimulatorHolder): string {
  if (h.client) return `${h.name} (${h.udid}) held by ${h.client}`;
  if (h.unknown) return `${h.name} (${h.udid}) held by unknown — ${h.unknown}`;
  const what = [h.role, h.repo].filter(Boolean).join(", ");
  return `${h.name} (${h.udid}) held by pid ${h.pid} on ${h.host}${what ? ` (${what})` : ""}`;
}

/** Try to reserve `sim` once. Never waits. */
export function tryReserve(
  sim: ReservedSimulator,
  meta: ReservationMeta,
  deps: SimulatorPoolDeps = {}
): { ok: true; token: string; file: string } | { ok: false; holder: SimulatorHolder } {
  const r = resolveDeps(deps);
  return tryReserveResolved(sim, meta, r);
}

function tryReserveResolved(
  sim: ReservedSimulator,
  meta: ReservationMeta,
  r: Resolved
): { ok: true; token: string; file: string } | { ok: false; holder: SimulatorHolder } {
  const file = recordFile(r.dir, sim.udid);
  let last: ReadResult = { kind: "missing" };
  for (let attempt = 0; attempt < 4; attempt++) {
    const rec = newRecord(sim, meta, r);
    if (linkExclusive(r.dir, file, rec)) return { ok: true, token: rec.token, file };
    last = readRecord(file, r);
    if (last.kind === "missing") continue;
    if (last.kind === "foreign" || !isStale(last.rec, r)) return { ok: false, holder: holderOf(sim, last) };
    if (reap(sim, last.rec, meta, r) === "lost") return { ok: false, holder: holderOf(sim, last) };
  }
  return { ok: false, holder: holderOf(sim, last) };
}

/** Make (0700) and check the reservation dir, and sweep day-old temp/marker litter it owns. */
function prepareDir(r: Resolved): void {
  fs.mkdirSync(r.dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(r.dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new SimulatorPoolError("config", `simulator reservation dir ${r.dir} is not a real directory`);
  }
  if (r.uid !== undefined && st.uid !== r.uid) {
    throw new SimulatorPoolError("config", `simulator reservation dir ${r.dir} is owned by uid ${st.uid}, not this user`);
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

// ── Held reservations + release ──────────────────────────────────────────────────────────────

export interface SimulatorReservation extends SimulatorReport {
  /** Release now (idempotent). Deletes the file only while it still carries our token. */
  release(): boolean;
}

interface Held {
  sim: ReservedSimulator;
  file: string;
  token: string;
  r: Resolved;
  hooks?: ReservationHooks;
  released: boolean;
}

/** Every reservation THIS process holds — the only ones the exit path ever releases. */
const held = new Set<Held>();
/** Waits in progress, ended by an exit signal. */
const activeWaits = new Set<AbortController>();

function releaseHeld(h: Held): boolean {
  if (h.released) return false;
  h.released = true;
  held.delete(h);
  try {
    h.hooks?.beforeRelease?.(h.sim);
  } catch {
    // a lease hook must never keep the reservation
  }
  const cur = readRecord(h.file, h.r);
  if (cur.kind !== "record" || cur.rec.token !== h.token) return false;
  try {
    fs.unlinkSync(h.file);
    return true;
  } catch {
    return false;
  }
}

/** Synchronously release every reservation this process holds and end every wait. Safe on `exit`. */
export function releaseAllSimulatorsSync(): number {
  for (const c of activeWaits) c.abort();
  let n = 0;
  for (const h of [...held]) if (releaseHeld(h)) n++;
  return n;
}

const exitInstalledOn = new WeakSet<object>();

/**
 * Hook the release into `proc` once: the procGroup teardown is installed first (it is `first` on the
 * shared dispatcher and its `exit` listener is registered ahead of ours), so a run's gate and CLI
 * groups end before the reservation they ran under is released.
 */
export function installSimulatorReleaseOnExit(
  proc: ProcessLike = process as unknown as ProcessLike,
  release: () => unknown = releaseAllSimulatorsSync
): void {
  if (exitInstalledOn.has(proc)) return;
  exitInstalledOn.add(proc);
  installGroupExitCleanup(proc);
  proc.on("exit", () => {
    release();
  });
  addExitSignalCleanup(proc, release);
}

/** Test seam: forget every held reservation and wait (does not touch disk). */
export function resetSimulatorPoolForTests(): void {
  held.clear();
  activeWaits.clear();
  ownStartId = null;
}

// ── Acquire (with the bounded wait) ──────────────────────────────────────────────────────────

/**
 * Reserve the first free simulator of `pool`, waiting while all are held. Logs the holders whenever
 * they change, takes the first one freed, and throws `unavailable` (naming the holders) after
 * `maxWaitMs`, or `aborted` when `signal` aborts or an exit signal arrives.
 */
export async function acquireSimulator(
  pool: readonly ReservedSimulator[],
  meta: ReservationMeta,
  deps: SimulatorPoolDeps = {}
): Promise<SimulatorReservation> {
  if (pool.length === 0) throw new SimulatorPoolError("config", "exercise.ios.simulators is empty");
  const r = resolveDeps(deps);
  const now = deps.now ?? Date.now;
  const wait = deps.sleep ?? defaultSleep;
  const log = deps.log ?? info;
  const maxWaitMs = deps.maxWaitMs ?? SIMULATOR_WAIT_MAX_MS;
  const pollMs = deps.pollMs ?? SIMULATOR_POLL_MS;
  installSimulatorReleaseOnExit(deps.proc);
  prepareDir(r);
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  deps.signal?.addEventListener("abort", onAbort, { once: true });
  if (deps.signal?.aborted) controller.abort();
  activeWaits.add(controller);
  const start = now();
  let logged = "";
  try {
    for (;;) {
      if (controller.signal.aborted) throw new SimulatorPoolError("aborted", "the wait for a pool simulator was cancelled");
      const holders: SimulatorHolder[] = [];
      for (const sim of pool) {
        const skipped = deps.hooks?.skip?.(sim);
        if (skipped) {
          holders.push(skipped);
          continue;
        }
        const got = tryReserveResolved(sim, meta, r);
        if (got.ok) {
          const h: Held = { sim, file: got.file, token: got.token, r, ...(deps.hooks ? { hooks: deps.hooks } : {}), released: false };
          held.add(h);
          const waitSeconds = Math.max(0, Math.round((now() - start) / 1000));
          let outcome: void | ReserveOutcome;
          try {
            outcome = await deps.hooks?.afterReserve?.(sim);
          } catch (e) {
            releaseHeld(h);
            throw e;
          }
          if (h.released) {
            // an exit signal released it while the hook ran: end what the hook just took, too
            try {
              deps.hooks?.beforeRelease?.(sim);
            } catch {
              // best effort
            }
            throw new SimulatorPoolError("aborted", "the wait for a pool simulator was cancelled");
          }
          if (outcome && "busy" in outcome) {
            releaseHeld(h); // held elsewhere (another Touchstone client): give it back, keep waiting
            holders.push(outcome.busy);
            continue;
          }
          if (logged) log(`simulator pool: reserved ${sim.name} (${sim.udid}) after ${waitSeconds}s`);
          const lease = outcome && "lease" in outcome ? { lease: true as const } : {};
          return { name: sim.name, udid: sim.udid, ...lease, waitSeconds, release: () => releaseHeld(h) };
        }
        holders.push(got.holder);
      }
      const waited = now() - start;
      if (waited >= maxWaitMs) {
        const waitedSeconds = Math.round(waited / 1000);
        throw new SimulatorPoolError(
          "unavailable",
          `no pool simulator came free within ${Math.round(maxWaitMs / 60_000)} min (an environment problem, not a grade): ` +
            holders.map(describeHolder).join("; "),
          { waitedSeconds, holders }
        );
      }
      const desc = holders.map(describeHolder).join("; ");
      if (desc !== logged) {
        log(`simulator pool: all ${pool.length} simulator(s) are held — waiting up to ${Math.round(maxWaitMs / 60_000)} min: ${desc}`);
        logged = desc;
      }
      await wait(Math.max(1, Math.min(pollMs, maxWaitMs - waited)), controller.signal);
    }
  } finally {
    activeWaits.delete(controller);
    deps.signal?.removeEventListener("abort", onAbort);
  }
}

// ── The hand-over: env, config copy, prompt text ─────────────────────────────────────────────

/** The env a reserved run hands to its session, gates and exercise tool. `TOUCHSTONE_WAIT_DEVICE`
 *  is added only when neither the process env nor `build.env` sets it; `TOUCHSTONE_LEASE` only
 *  when a Touchstone lease is held (`lease` is its handle). */
export function simulatorEnvLayer(
  config: Pick<SparraConfig, "exercise" | "build">,
  sim: ReservedSimulator,
  src: NodeJS.ProcessEnv = process.env,
  lease?: string
): Record<string, string> {
  const out: Record<string, string> = { [simulatorEnvKey(config)]: sim.name, [SIMULATOR_UDID_ENV]: sim.udid };
  if (src[TOUCHSTONE_WAIT_DEVICE_ENV] === undefined && config.build.env?.[TOUCHSTONE_WAIT_DEVICE_ENV] === undefined) {
    out[TOUCHSTONE_WAIT_DEVICE_ENV] = TOUCHSTONE_WAIT_DEVICE_DEFAULT;
  }
  if (lease) out[TOUCHSTONE_LEASE_ENV] = lease;
  return out;
}

/** A COPY of `config` for a reserved run: the env layer over `build.env` (it wins) and
 *  `exercise.ios.simulator` = the reserved name. The loaded config is never mutated. */
export function withReservedSimulator(
  config: SparraConfig,
  sim: ReservedSimulator,
  src: NodeJS.ProcessEnv = process.env,
  lease?: string
): SparraConfig {
  const layer = simulatorEnvLayer(config, sim, src, lease);
  return {
    ...config,
    build: { ...config.build, env: { ...(config.build.env ?? {}), ...layer } },
    exercise: { ...config.exercise, ios: { ...config.exercise.ios, simulator: sim.name } },
  };
}

/** The one sentence naming the reserved simulator (evaluator guidance + generator task). */
export function reservedSimulatorText(sim: ReservedSimulator, envKey: string = DEFAULT_SIMULATOR_ENV): string {
  return (
    `RESERVED SIMULATOR: this run holds the simulator "${sim.name}" (UDID ${sim.udid}) — use no other simulator ` +
    `(another run may own it). It is in $${envKey} and $${SIMULATOR_UDID_ENV} for every command you run; ` +
    `boot it if needed (\`xcrun simctl boot ${sim.udid}\`) and never shut down, erase or remove it.` +
    (sim.lease ? ` ${touchstoneLeaseText()}` : "")
  );
}

/** The generator task block for a reserved run ("" when none). */
export function simulatorTaskBlock(sim: ReservedSimulator | undefined, envKey: string = DEFAULT_SIMULATOR_ENV): string {
  return sim ? `\n${reservedSimulatorText(sim, envKey)}\n` : "";
}

// ── One reservation for one role-run ─────────────────────────────────────────────────────────

/** A role-run's reservation: what to report, the config copy the run uses, and its release. */
export interface RunSimulator {
  report: SimulatorReport;
  config: SparraConfig;
  release(): boolean;
}

/**
 * Reserve a pool simulator for one role-run, or `undefined` when the pool does not apply (empty
 * pool, macOS, a role that never executes on a simulator, an `inspect` evaluator) — in which case
 * nothing is listed, created or read, and nothing looks for Touchstone. Unless
 * `exercise.ios.touchstone` is `off`, a usable Touchstone adds its hooks (src/build/touchstoneLease.ts);
 * `workspace` is the run's workspace (its `touchstone.project` picks the slim setting). Throws a
 * {@link SimulatorPoolError}.
 */
export async function reserveRunSimulator(
  config: SparraConfig,
  opts: { roleKind: string; evaluatorMode?: string; repo?: string; workspace?: string; deps?: SimulatorPoolDeps }
): Promise<RunSimulator | undefined> {
  if (!simulatorPoolApplies(config, opts.roleKind, opts.evaluatorMode)) return undefined;
  const deps = opts.deps ?? {};
  const devices = await listAvailableSimulators(deps);
  const pool = resolvePool(configuredPool(config), devices);
  const ts = deps.hooks
    ? undefined
    : await prepareTouchstone({
        setting: config.exercise.ios.touchstone,
        ...(opts.workspace ?? opts.repo ? { workspace: opts.workspace ?? opts.repo } : {}),
        listedState: new Map(devices.map((d) => [d.udid, d.state])),
        deps: { now: deps.now, log: deps.log, ...deps.touchstone },
      });
  const res = await acquireSimulator(pool, { role: opts.roleKind, ...(opts.repo ? { repo: opts.repo } : {}) }, ts ? { ...deps, hooks: ts.hooks } : deps);
  const sim = { name: res.name, udid: res.udid };
  const lease = res.lease ? ts?.leaseFor(res.udid) : undefined;
  const touchstone = ts?.reportFor(res.udid);
  return {
    report: { ...sim, waitSeconds: res.waitSeconds, ...(touchstone ? { touchstone } : {}) },
    config: withReservedSimulator(config, sim, deps.env ?? process.env, lease),
    release: res.release,
  };
}
