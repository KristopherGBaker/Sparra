import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { SparraConfig } from "../config.ts";
import type { ProcessLike } from "../util/scratch.ts";
import { info, warn as defaultWarn } from "../util/log.ts";
import { sleep as defaultSleep } from "../util/sleep.ts";
import { stringProcessEnv } from "./env.ts";
import {
  installReservationReleaseOnExit,
  isStaleReservation,
  linkExclusive,
  prepareReservationDir,
  readReservation,
  releaseReservation,
  reservationFile,
  resolveReservation,
  tryReserveKey,
  type ReservationCoreDeps,
  type ReservationRead,
  type ResolvedReservation,
} from "./reservation.ts";

/**
 * The machine-wide gate slot (`build.serialGates`, off by default): while on, every gate the RUNNER
 * runs for a grade — an evidence-bundle command and its rerun, a verified-baseline run, a flakiness
 * rerun-gate pass — holds ONE user-level slot while that one command runs, so two grades on one Mac
 * never run their suites at the same time (the field report: one test in ~2,000 failing only while
 * another unit's suite ran). Commands a model runs in its own session are not covered.
 *
 * The rules this module enforces:
 *   - The slot is `slot.json` in a user-level dir (`SPARRA_GATE_SLOT_DIR`, else `$XDG_STATE_HOME` or
 *     `~/.local/state` + `/sparra/gate-slot`), taken and taken over through the exclusive-reservation
 *     core shared with the simulator pool (src/build/reservation.ts): atomic link-create, pid + host +
 *     start identity, single-winner `slot.reap-<token>` takeover of a dead owner, foreign files held
 *     by "unknown" and never deleted, token-checked release.
 *   - Per command, and fair: a waiter first files a ticket `wait-<seq>-<token>.json` (seq above every
 *     ticket already filed), and only the oldest LIVE ticket may take a free slot. A holder that
 *     releases and asks again queues behind whoever was already waiting, so two grades interleave
 *     command by command. Tickets of dead owners are removed; foreign ticket files are ignored.
 *   - The wait is async (polls every {@link GATE_SLOT_POLL_MS}), happens before the command starts (so
 *     it never eats the gate's timeout, and no model session is open), logs ONE line once it passes
 *     {@link GATE_SLOT_LONG_WAIT_LOG_MS}, and is bounded by {@link GATE_SLOT_WAIT_MAX_MS}: then the
 *     gate runs WITHOUT the slot and a warning names the holder — a stuck slot never fails a grade.
 *   - Nesting: the gated command's env carries `SPARRA_GATE_SLOT_HELD=1`; an acquire whose env has it
 *     returns at once and touches no file, so a gate that itself runs Sparra never waits on its parent.
 *   - This module never reserves a simulator, and its bound is shorter than the simulator wait, so a
 *     run holding a simulator while it waits here always gets to run its gate and release it.
 *   - Release runs after the command (and its process group) ended: on the normal path in `finally`,
 *     on a signal through the shared dispatcher behind the procGroup teardown, and on `exit`.
 */

/** Env override for the slot dir (tests point it at a temp dir). */
export const GATE_SLOT_DIR_ENV = "SPARRA_GATE_SLOT_DIR";
/** Set on every gated command's env: a nested Sparra never waits for the slot its parent holds. */
export const GATE_SLOT_HELD_ENV = "SPARRA_GATE_SLOT_HELD";
/** The longest a gate waits for the slot before it runs anyway (shorter than `SIMULATOR_WAIT_MAX_MS`). */
export const GATE_SLOT_WAIT_MAX_MS = 600_000;
/** A wait this long gets its one log line. */
export const GATE_SLOT_LONG_WAIT_LOG_MS = 30_000;
/** How often a waiting gate re-checks the slot. */
export const GATE_SLOT_POLL_MS = 1_000;

const SLOT_KEY = "slot";
const TICKET_RE = /^wait-(\d{16})-([0-9a-f-]{36})\.json$/;

/** Who holds the slot (or the ticket ahead of ours): a record's pid + host, or an `unknown` reason. */
export interface GateSlotHolder {
  pid?: number;
  host?: string;
  unknown?: string;
}

/** What one acquire reports: the seconds waited, and on expiry who held the slot. */
export interface GateSlotResult {
  waitSeconds: number;
  /** The bound passed (or the slot dir was unusable): the gate ran WITHOUT the slot. */
  expired?: true;
  holder?: GateSlotHolder;
}

/** Injectable seams. Tests inject the clock, sleep, liveness, identity, pid and dir. */
export interface GateSlotDeps extends ReservationCoreDeps {
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  dir?: string;
  /** Where the nesting marker and the dir override are read (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** The one long-wait line (default `info`). */
  log?: (msg: string) => void;
  /** The expiry warning (default `warn`). */
  warn?: (msg: string) => void;
  maxWaitMs?: number;
  pollMs?: number;
  /** Called once, when this acquire first has to wait (tests sequence on it). */
  onWaiting?: (holder: GateSlotHolder | undefined) => void;
  /** The process the exit release hooks into (default `process`). */
  proc?: ProcessLike;
}

interface SlotRecord {
  v: 1;
  kind: "gate-slot" | "gate-wait";
  pid: number;
  host: string;
  startId?: string;
  token: string;
  createdAt: string;
}

// ── Config view + env ────────────────────────────────────────────────────────────────────────

/** Whether gates take the slot: only with `build.serialGates: true`. */
export function gateSlotApplies(config: Pick<SparraConfig, "build">): boolean {
  return config.build.serialGates === true;
}

/** The env a gate runs with. Off → `env` itself (unchanged). On → `env` (or, when it is undefined,
 *  the inherited `process.env` — never dropped) plus `SPARRA_GATE_SLOT_HELD=1`. */
export function gateSlotEnv(
  config: Pick<SparraConfig, "build">,
  env: Record<string, string> | undefined,
  src: NodeJS.ProcessEnv = process.env
): Record<string, string> | undefined {
  if (!gateSlotApplies(config)) return env;
  return { ...(env ?? stringProcessEnv(src)), [GATE_SLOT_HELD_ENV]: "1" };
}

/** The user-level slot dir: the env override, else `$XDG_STATE_HOME` or `~/.local/state`
 *  `/sparra/gate-slot`. Never inside a repo. */
export function defaultGateSlotDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const override = env[GATE_SLOT_DIR_ENV];
  if (override) return path.resolve(override);
  const state = env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : path.join(home, ".local", "state");
  return path.join(state, "sparra", "gate-slot");
}

/** One phrase per holder, for the log line, the warning and the bundle note (ids and numbers only). */
export function describeGateSlotHolder(h: GateSlotHolder | undefined): string {
  if (!h) return "unknown";
  if (h.unknown) return `unknown (${h.unknown})`;
  return `pid ${h.pid} on ${h.host}`;
}

/** The bundle note for an expired wait (`gate` names the entry, e.g. `gate 2 rerun`). */
export function gateSlotExpiredNote(gate: string, slot: GateSlotResult): string {
  return `serialGates: the gate slot was not free after ${slot.waitSeconds}s (held by ${describeGateSlotHolder(slot.holder)}) — ${gate} ran without it`;
}

// ── Held slots, tickets + release ────────────────────────────────────────────────────────────

interface Owned {
  file: string;
  token: string;
  r: ResolvedReservation;
  released: boolean;
}

/** Slots and tickets THIS process owns — the only ones the exit path ever removes. */
const owned = new Set<Owned>();
/** Waits in progress, ended by an exit signal. */
const activeWaits = new Set<AbortController>();
const exitInstalledOn = new WeakSet<object>();

function releaseOwned(o: Owned): boolean {
  if (o.released) return false;
  o.released = true;
  owned.delete(o);
  return releaseReservation(o.file, o.token, o.r);
}

/** Synchronously remove every slot and ticket this process owns and end every wait. Safe on `exit`. */
export function releaseAllGateSlotsSync(): number {
  for (const c of activeWaits) c.abort();
  let n = 0;
  for (const o of [...owned]) if (releaseOwned(o)) n++;
  return n;
}

/** Test seam: forget every owned slot/ticket and wait (does not touch disk). */
export function resetGateSlotForTests(): void {
  owned.clear();
  activeWaits.clear();
}

function newRecord(kind: SlotRecord["kind"], r: ResolvedReservation): SlotRecord {
  return {
    v: 1,
    kind,
    pid: r.pid,
    host: r.host,
    ...(r.selfStart !== undefined ? { startId: r.selfStart } : {}),
    token: randomUUID(),
    createdAt: new Date().toISOString(),
  };
}

function holderOf(res: ReservationRead<SlotRecord>): GateSlotHolder | undefined {
  if (res.kind === "foreign") return { unknown: res.reason };
  if (res.kind === "missing") return undefined;
  return { pid: res.rec.pid, host: res.rec.host };
}

interface Ticket {
  seq: number;
  name: string;
  rec?: SlotRecord;
}

/** The live tickets, oldest first. A dead owner's ticket is removed (its name is unique to its
 *  token, so this can never remove a fresh one); a foreign file never counts and is never touched. */
function liveTickets(r: ResolvedReservation): Ticket[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(r.dir);
  } catch {
    return [];
  }
  const out: Ticket[] = [];
  for (const name of names) {
    const m = TICKET_RE.exec(name);
    if (!m) continue;
    const file = path.join(r.dir, name);
    const res = readReservation<SlotRecord>(file, r);
    if (res.kind !== "record" || `${res.rec.token}` !== m[2]) continue;
    if (isStaleReservation(res.rec, r)) {
      releaseReservation(file, res.rec.token, r); // token-checked; another waiter may remove it first
      continue;
    }
    out.push({ seq: Number(m[1]), name, rec: res.rec });
  }
  return out.sort((a, b) => a.seq - b.seq || (a.name < b.name ? -1 : 1));
}

/** File this acquire's ticket, numbered after every ticket already filed. */
function fileTicket(r: ResolvedReservation, now: number): Owned & { name: string; seq: number } {
  const filed = liveTickets(r);
  const seq = Math.max(0, Math.floor(now), ...filed.map((t) => t.seq + 1));
  const rec = newRecord("gate-wait", r);
  const name = `wait-${String(seq).padStart(16, "0")}-${rec.token}`;
  const file = reservationFile(r.dir, name);
  linkExclusive(r.dir, file, rec);
  const o = { file, token: rec.token, r, released: false, name: `${name}.json`, seq };
  owned.add(o);
  return o;
}

// ── Acquire (with the bounded wait) ──────────────────────────────────────────────────────────

/** A taken (or skipped) slot: what to report, and its release (idempotent; false when nothing to remove). */
export interface GateSlotLease {
  result: GateSlotResult;
  release(): boolean;
}

/**
 * Take the slot for one gate, waiting (async, bounded) while another gate holds it or an older
 * ticket is ahead. Returns at once with `waitSeconds: 0` — touching no file — when the env carries
 * `SPARRA_GATE_SLOT_HELD` (a nested Sparra). On expiry, or when the slot dir is unusable, warns and
 * returns `expired` with no slot held: the caller runs the gate anyway. Throws only when an exit
 * signal ends the wait.
 */
export async function acquireGateSlot(deps: GateSlotDeps = {}): Promise<GateSlotLease> {
  const env = deps.env ?? process.env;
  if (env[GATE_SLOT_HELD_ENV]) return { result: { waitSeconds: 0 }, release: () => false };
  const now = deps.now ?? Date.now;
  const wait = deps.sleep ?? defaultSleep;
  const log = deps.log ?? info;
  const warn = deps.warn ?? defaultWarn;
  const maxWaitMs = deps.maxWaitMs ?? GATE_SLOT_WAIT_MAX_MS;
  const pollMs = deps.pollMs ?? GATE_SLOT_POLL_MS;
  const start = now();
  const r = resolveReservation(deps, deps.dir ?? defaultGateSlotDir(env));
  installReservationReleaseOnExit(deps.proc ?? (process as unknown as ProcessLike), releaseAllGateSlotsSync, exitInstalledOn);
  const runWithout = (holder: GateSlotHolder | undefined): GateSlotLease => {
    const result: GateSlotResult = { waitSeconds: Math.max(0, Math.round((now() - start) / 1000)), expired: true, ...(holder ? { holder } : {}) };
    warn(`gate slot (build.serialGates): not free after ${result.waitSeconds}s, held by ${describeGateSlotHolder(holder)} — running the gate without it`);
    return { result, release: () => false };
  };
  let ticket: Owned & { name: string; seq: number };
  try {
    prepareReservationDir(r, "gate slot dir", (msg) => new Error(msg));
    ticket = fileTicket(r, start);
  } catch (e) {
    return runWithout({ unknown: (e as Error).message });
  }
  const controller = new AbortController();
  activeWaits.add(controller);
  let waiting = false;
  let logged = false;
  try {
    for (;;) {
      if (controller.signal.aborted) throw new Error("the wait for the gate slot was cancelled");
      // The oldest live ticket filed before ours (the queue is sorted), if any: it goes first.
      const mine = ticket;
      const ahead = liveTickets(r).find((t) => t.name !== mine.name && (t.seq < mine.seq || (t.seq === mine.seq && t.name < mine.name)));
      let holder: GateSlotHolder | undefined;
      if (!ahead) {
        const got = tryReserveKey<SlotRecord>(SLOT_KEY, () => newRecord("gate-slot", r), r);
        if (got.ok) {
          const o: Owned = { file: got.file, token: got.token, r, released: false };
          owned.add(o);
          releaseOwned(ticket);
          return { result: { waitSeconds: Math.max(0, Math.round((now() - start) / 1000)) }, release: () => releaseOwned(o) };
        }
        holder = holderOf(got.read);
      } else {
        holder = ahead.rec ? { pid: ahead.rec.pid, host: ahead.rec.host } : undefined;
      }
      const waited = now() - start;
      if (waited >= maxWaitMs) {
        releaseOwned(ticket);
        return runWithout(holder);
      }
      if (!waiting) {
        waiting = true;
        deps.onWaiting?.(holder);
      }
      if (!logged && waited >= GATE_SLOT_LONG_WAIT_LOG_MS) {
        logged = true;
        log(
          `gate slot (build.serialGates): waiting ${Math.round(waited / 1000)}s for the machine-wide gate slot, held by ` +
            `${describeGateSlotHolder(holder)}${ahead ? " (queued ahead)" : ""} — up to ${Math.round(maxWaitMs / 60_000)} min, then the gate runs anyway`
        );
      }
      await wait(Math.max(1, Math.min(pollMs, maxWaitMs - waited)), controller.signal);
    }
  } catch (e) {
    releaseOwned(ticket);
    if (controller.signal.aborted) throw e;
    // The slot dir became unusable mid-wait (removed, full, unwritable): never the gate's failure.
    return runWithout({ unknown: (e as Error).message });
  } finally {
    activeWaits.delete(controller);
  }
}

/**
 * Run ONE gate under the slot: off (`build.serialGates` false) → `run(undefined)` and nothing is
 * created, read or waited for; on → acquire, run, release in `finally`. `run` gets the acquire's
 * result (start the command's clock and timeout inside it, so the wait is never counted).
 */
export async function withGateSlot<T>(
  config: Pick<SparraConfig, "build">,
  run: (slot: GateSlotResult | undefined) => Promise<T>,
  deps: GateSlotDeps = {}
): Promise<{ value: T; slot?: GateSlotResult }> {
  if (!gateSlotApplies(config)) return { value: await run(undefined) };
  const lease = await acquireGateSlot(deps);
  try {
    return { value: await run(lease.result), slot: lease.result };
  } finally {
    lease.release();
  }
}
