import fs from "node:fs";
import path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import type { ReservationHooks, ReserveOutcome, ReservedSimulator, SimulatorHolder } from "./simulatorPool.ts";
import { info, warn as warnLog } from "../util/log.ts";

/**
 * Touchstone leases on top of a simulator-pool reservation (`exercise.ios.touchstone`, default
 * `auto`). Touchstone is a separate macOS tool whose daemon `tsd` drives simulators; it knows nothing
 * of Sparra's reservation files, so another agent could drive the same simulator. When Touchstone is
 * installed and new enough, a reservation (src/build/simulatorPool.ts, `ReservationHooks`) also:
 *
 *   - boots a shut-down simulator THROUGH Touchstone (`touchstone boot <UDID> --json`, plus
 *     `--project <workspace>` when the workspace has a `touchstone.project`, so its slim setting
 *     applies). A simulator the listing reports `Booted` is left as it is. Sparra never reboots,
 *     shuts down, erases or reconfigures a simulator;
 *   - holds an exclusive lease for the reservation's whole life (`hold` → `renew` every
 *     {@link TOUCHSTONE_RENEW_MS} on an unref'd timer → a bounded sync `release` just before the
 *     reservation file is removed, on the normal, exit and signal paths);
 *   - hands the handle over in `TOUCHSTONE_LEASE` (the same places as `SIMULATOR`).
 *
 * `device_busy` (another Touchstone client holds it) gives the reservation back and counts the
 * simulator as held, with a per-UDID cooldown so the bounded wait does not hammer `tsd`. Any other
 * failure warns once and the run goes on with the reservation alone. A renewal that fails mid-run
 * marks the lease lost (reported; never re-acquired under a new handle — children hold the old one).
 *
 * The handle is a bearer secret: every handle this process ever held is in one registry, and
 * {@link redactLeaseSecrets} scrubs it at every place Sparra writes (logs, traces, evidence, exercise
 * output, verdicts, reports, envelopes). Every CLI call goes through an injectable runner (argv
 * arrays, no shell, a finite timeout); tests never run the real `touchstone`.
 */

/** The `exercise.ios.touchstone` values. */
export const TOUCHSTONE_SETTINGS = ["auto", "off"] as const;
export type TouchstoneSetting = (typeof TOUCHSTONE_SETTINGS)[number];
/** The lease hand-over variable (`touchstone run` reads it by itself). */
export const TOUCHSTONE_LEASE_ENV = "TOUCHSTONE_LEASE";
/** Set to `off` to disable the real PATH / app-bundle lookup (vitest's shared setup does). */
export const TOUCHSTONE_DISCOVERY_ENV = "SPARRA_TOUCHSTONE_DISCOVERY";
/** Where the app bundle keeps the CLI when it is not on PATH. */
export const TOUCHSTONE_APP_BINARY = "/Applications/Touchstone.app/Contents/Helpers/touchstone";
/** The oldest Touchstone this integration drives. */
export const TOUCHSTONE_MIN_VERSION = "2026.52.6";
/** How long a lease lasts after its last use (`hold --for`). */
export const TOUCHSTONE_LEASE_FOR = "10m";
/** Renewal period: well inside {@link TOUCHSTONE_LEASE_FOR}. */
export const TOUCHSTONE_RENEW_MS = 4 * 60_000;
/** How long a `device_busy` simulator is skipped before Touchstone is asked again. */
export const TOUCHSTONE_BUSY_COOLDOWN_MS = 30_000;
/** Bound on `--version`, `hold` and `renew`. */
export const TOUCHSTONE_CALL_TIMEOUT_MS = 30_000;
/** How long a `hold` Sparra stopped waiting for may still run, so a lease it takes late is released. */
export const TOUCHSTONE_LATE_HOLD_MS = 30_000;
/** Bound on `boot` (a cold simulator boot is slow). */
export const TOUCHSTONE_BOOT_TIMEOUT_MS = 180_000;
/** Bound on the sync `release` (it may run on a signal exit). */
export const TOUCHSTONE_RELEASE_TIMEOUT_MS = 5_000;
/** What the handle is replaced with wherever Sparra writes it. */
export const LEASE_REDACTED = "[TOUCHSTONE_LEASE redacted]";
/** The holder text a `device_busy` simulator is reported with. */
export const TOUCHSTONE_BUSY_HOLDER = "another Touchstone client (device_busy)";
const LEASE_ID_MAX = 512;
const CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

// ── Redaction registry ───────────────────────────────────────────────────────────────────────

/** Every lease handle this process ever held, longest first. */
let leaseSecrets: string[] = [];

/** Remember `handle` as a secret for the life of the process. */
export function registerLeaseSecret(handle: string): void {
  if (!handle || leaseSecrets.includes(handle)) return;
  leaseSecrets = [...leaseSecrets, handle].sort((a, b) => b.length - a.length);
}

/** `s` with every lease handle this process ever held replaced by {@link LEASE_REDACTED}. */
export function redactLeaseSecrets(s: string): string {
  if (leaseSecrets.length === 0 || typeof s !== "string" || s === "") return s;
  let out = s;
  for (const k of leaseSecrets) if (out.includes(k)) out = out.split(k).join(LEASE_REDACTED);
  return out;
}

/** A copy of `v` with {@link redactLeaseSecrets} applied to every string in plain objects/arrays.
 *  `v` itself when no handle was ever held. */
export function redactLeaseSecretsDeep<T>(v: T): T {
  if (leaseSecrets.length === 0) return v;
  const walk = (x: unknown): unknown => {
    if (typeof x === "string") return redactLeaseSecrets(x);
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === "object" && Object.getPrototypeOf(x) === Object.prototype) {
      return Object.fromEntries(Object.entries(x).map(([k, val]) => [k, walk(val)]));
    }
    return x;
  };
  return walk(v) as T;
}

/**
 * A redactor for a chunked stream: a handle split across two chunks is still replaced. It holds
 * back the last (longest handle − 1) characters until the next chunk or `flush`. With no handle
 * registered every chunk passes through unchanged.
 */
export function createLeaseStreamRedactor(): { push(chunk: string): string; flush(): string } {
  let pending = "";
  return {
    push(chunk: string): string {
      if (leaseSecrets.length === 0 && pending === "") return chunk;
      const red = redactLeaseSecrets(pending + chunk);
      const keep = Math.max(0, (leaseSecrets[0]?.length ?? 1) - 1);
      const cut = Math.max(0, red.length - keep);
      pending = red.slice(cut);
      return red.slice(0, cut);
    },
    flush(): string {
      const out = redactLeaseSecrets(pending);
      pending = "";
      return out;
    },
  };
}

// ── The prompt sentence ──────────────────────────────────────────────────────────────────────

/** The sentence a leased run's generator task and evaluator iOS guidance carry (names the variable,
 *  never the handle). */
export function touchstoneLeaseText(): string {
  return (
    `A Touchstone lease on it is in $${TOUCHSTONE_LEASE_ENV}: \`touchstone run\` reads it by itself; pass ` +
    `\`--lease "$${TOUCHSTONE_LEASE_ENV}"\` to every single touchstone command (\`tap\`, \`launch\`, …), ` +
    `and never print the variable's value.`
  );
}

// ── The CLI seam ─────────────────────────────────────────────────────────────────────────────

export interface TouchstoneCallResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Set when the process could not be spawned. */
  error?: string;
  timedOut?: boolean;
}

export interface TouchstoneCallOpts {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export type TouchstoneRunner = (bin: string, argv: readonly string[], opts: TouchstoneCallOpts) => Promise<TouchstoneCallResult>;
export type TouchstoneSyncRunner = (bin: string, argv: readonly string[], opts: TouchstoneCallOpts) => TouchstoneCallResult;

const defaultRunner: TouchstoneRunner = (bin, argv, opts) =>
  new Promise((resolve) => {
    execFile(
      bin,
      [...argv],
      { encoding: "utf8", env: opts.env, timeout: opts.timeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const e = err as { code?: unknown; killed?: boolean; signal?: unknown; message: string } | null;
        const out = { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
        if (e && typeof e.code === "string") resolve({ code: null, ...out, error: e.message });
        else if (e && e.killed) resolve({ code: null, ...out, timedOut: true });
        else resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, ...out });
      }
    );
  });

const defaultSyncRunner: TouchstoneSyncRunner = (bin, argv, opts) => {
  const r = spawnSync(bin, [...argv], {
    encoding: "utf8",
    env: opts.env,
    timeout: opts.timeoutMs,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 1024 * 1024,
  });
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return {
    code: r.status,
    stdout: String(r.stdout ?? ""),
    stderr: String(r.stderr ?? ""),
    ...(r.error && !timedOut ? { error: r.error.message } : {}),
    ...(timedOut ? { timedOut } : {}),
  };
};

/** The env every touchstone call gets: the runner's own env minus the lease and the device-wait knob,
 *  so a `hold` answers `device_busy` at once instead of waiting, and never reuses a stale handle. */
export function touchstoneCallEnv(src: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...src };
  delete env[TOUCHSTONE_LEASE_ENV];
  delete env.TOUCHSTONE_WAIT_DEVICE;
  return env;
}

// ── Discovery + version ──────────────────────────────────────────────────────────────────────

/** Injectable seams. Tests inject the runners, PATH (through `env`) and the fallback path. */
export interface TouchstoneDeps {
  run?: TouchstoneRunner;
  runSync?: TouchstoneSyncRunner;
  /** Replaces the PATH + app-bundle lookup (the binary, or undefined when missing). */
  discover?: () => string | undefined | Promise<string | undefined>;
  /** The runner's env: PATH for discovery, the base of every call's env (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** The app-bundle binary (default {@link TOUCHSTONE_APP_BINARY}). */
  fallbackPath?: string;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  now?: () => number;
  busyCooldownMs?: number;
  renewMs?: number;
  callTimeoutMs?: number;
  bootTimeoutMs?: number;
  releaseTimeoutMs?: number;
}

const isExecutableFile = (p: string): boolean => {
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** `touchstone` on PATH (absolute dirs only), else the app-bundle binary, else undefined. Off when
 *  `SPARRA_TOUCHSTONE_DISCOVERY=off`. */
export function findTouchstone(deps: Pick<TouchstoneDeps, "env" | "fallbackPath"> = {}): string | undefined {
  const env = deps.env ?? process.env;
  if (env[TOUCHSTONE_DISCOVERY_ENV] === "off") return undefined;
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const p = path.join(dir, "touchstone");
    if (isExecutableFile(p)) return p;
  }
  const fallback = deps.fallbackPath ?? TOUCHSTONE_APP_BINARY;
  return isExecutableFile(fallback) ? fallback : undefined;
}

/** `[year, week, n]` from `touchstone --version` output, or undefined. */
export function parseTouchstoneVersion(stdout: string): [number, number, number] | undefined {
  const m = /^\s*touchstone\s+(\d+)\.(\d+)\.(\d+)\b/m.exec(stdout);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/** Numeric (never lexical) compare: true when `v` ≥ {@link TOUCHSTONE_MIN_VERSION}. */
export function touchstoneVersionUsable(v: readonly number[]): boolean {
  const min = TOUCHSTONE_MIN_VERSION.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (v[i]! !== min[i]!) return v[i]! > min[i]!;
  }
  return true;
}

// ── Output parsing ───────────────────────────────────────────────────────────────────────────

/** The first JSON object in `text` (whole text, else the last `{…}` line), or undefined. */
function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const tryParse = (s: string): Record<string, unknown> | undefined => {
    try {
      const o = JSON.parse(s) as unknown;
      return o && typeof o === "object" && !Array.isArray(o) ? (o as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  };
  const t = text.trim();
  if (!t) return undefined;
  const whole = tryParse(t);
  if (whole) return whole;
  const lines = t.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("{"));
  for (let i = lines.length - 1; i >= 0; i--) {
    const o = tryParse(lines[i]!);
    if (o) return o;
  }
  return undefined;
}

/** An error code in a Touchstone JSON envelope: top-level `code`, `error.code` or a string `error`. */
function envelopeCode(o: Record<string, unknown> | undefined): string | undefined {
  if (!o) return undefined;
  const err = o.error;
  const raw =
    typeof o.code === "string" ? o.code : err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : typeof err === "string"
        ? err
        : undefined;
  if (raw === undefined) return undefined;
  return CODE_RE.test(raw) ? raw : "error";
}

/** Why a call failed (`timeout`, `spawn_error`, the envelope code, `device_busy` from bare stderr,
 *  `exit_<n>`), or undefined for a clean exit 0 with no error code. */
export function touchstoneFailureCode(r: TouchstoneCallResult): string | undefined {
  if (r.timedOut) return "timeout";
  if (r.error !== undefined) return "spawn_error";
  const code = envelopeCode(parseJsonObject(r.stdout)) ?? envelopeCode(parseJsonObject(r.stderr));
  if (code) return code;
  if (/\bdevice_busy\b/.test(r.stderr)) return "device_busy";
  if (r.code !== 0) return r.code === null ? "killed" : `exit_${r.code}`;
  return undefined;
}

/** A usable lease handle: a non-empty string, ≤ 512 chars, no control characters, and not part of
 *  the redaction marker (so redaction can never re-emit it). */
export function validLeaseId(v: unknown): v is string {
  // eslint-disable-next-line no-control-regex
  return typeof v === "string" && v !== "" && v.length <= LEASE_ID_MAX && !/[\u0000-\u001f\u007f]/.test(v) && !LEASE_REDACTED.includes(v);
}

// ── One reservation's Touchstone session ─────────────────────────────────────────────────────

/** What the `simulator` result field reports (never the handle). */
export interface TouchstoneReport {
  lease: boolean;
  booted: boolean;
  leaseLost?: true;
  problem?: string;
}

/** The hooks a reservation runs, plus what the hand-over and the report read afterwards. */
export interface TouchstoneSession {
  hooks: ReservationHooks;
  /** The handle for `udid` while a lease is held (only the env layer reads it). */
  leaseFor(udid: string): string | undefined;
  /** The live report for `udid` (`leaseLost` is set on it when a renewal fails). */
  reportFor(udid: string): TouchstoneReport | undefined;
}

interface Active {
  udid: string;
  handle: string;
  timer?: ReturnType<typeof setInterval>;
  renewing: boolean;
}

/**
 * The Touchstone session for one reservation, or undefined when the setting is `off`, Touchstone is
 * missing (silently) or older than {@link TOUCHSTONE_MIN_VERSION} / unreadable (one log line).
 * `listedState` is the simctl listing's state per UDID (the boot decision; no extra simctl call).
 */
export async function prepareTouchstone(opts: {
  setting: TouchstoneSetting | undefined;
  workspace?: string;
  listedState: ReadonlyMap<string, string | undefined>;
  deps?: TouchstoneDeps;
}): Promise<TouchstoneSession | undefined> {
  if (opts.setting === "off") return undefined;
  const deps = opts.deps ?? {};
  const env = deps.env ?? process.env;
  const log = deps.log ?? info;
  const run = deps.run ?? defaultRunner;
  const callTimeoutMs = deps.callTimeoutMs ?? TOUCHSTONE_CALL_TIMEOUT_MS;
  const bin = deps.discover ? await deps.discover() : findTouchstone(deps);
  if (!bin) return undefined;
  const callEnv = touchstoneCallEnv(env);
  const call = (argv: readonly string[], timeoutMs: number) => boundedCall(run, bin, argv, { env: callEnv, timeoutMs });
  const ver = await call(["--version"], callTimeoutMs);
  const parsed = ver.code === 0 && !ver.timedOut && ver.error === undefined ? parseTouchstoneVersion(ver.stdout) : undefined;
  if (!parsed || !touchstoneVersionUsable(parsed)) {
    log(
      `touchstone: ${parsed ? `version ${parsed.join(".")}` : "an unreadable version"} at ${bin} is older than the minimum ` +
        `${TOUCHSTONE_MIN_VERSION} (or not Touchstone) — the simulator pool runs without Touchstone leases.`
    );
    return undefined;
  }
  return touchstoneSession(bin, callEnv, opts, deps);
}

/** Race a runner call against the module's own (unref'd) timer: never hangs past `timeoutMs`. With
 *  `late`, the call itself may run `late.graceMs` longer, and an answer that arrives after the timer
 *  goes to `late.onResult` instead of being lost. */
async function boundedCall(
  run: TouchstoneRunner,
  bin: string,
  argv: readonly string[],
  opts: TouchstoneCallOpts,
  late?: { graceMs: number; onResult: (r: TouchstoneCallResult) => void }
): Promise<TouchstoneCallResult> {
  let gaveUp = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<TouchstoneCallResult>((resolve) => {
    timer = setTimeout(() => {
      gaveUp = true;
      resolve({ code: null, stdout: "", stderr: "", timedOut: true });
    }, opts.timeoutMs);
    (timer as { unref?: () => void }).unref?.();
  });
  const ran = Promise.resolve()
    .then(() => run(bin, argv, late ? { ...opts, timeoutMs: opts.timeoutMs + late.graceMs } : opts))
    .catch((e: unknown): TouchstoneCallResult => ({ code: null, stdout: "", stderr: "", error: (e as Error)?.message ?? String(e) }));
  if (late) void ran.then((r) => (gaveUp ? late.onResult(r) : undefined));
  try {
    return await Promise.race([ran, expired]);
  } finally {
    clearTimeout(timer);
  }
}

function touchstoneSession(
  bin: string,
  callEnv: NodeJS.ProcessEnv,
  opts: { workspace?: string; listedState: ReadonlyMap<string, string | undefined> },
  deps: TouchstoneDeps
): TouchstoneSession {
  const run = deps.run ?? defaultRunner;
  const runSync = deps.runSync ?? defaultSyncRunner;
  const warn = deps.warn ?? warnLog;
  const now = deps.now ?? Date.now;
  const cooldownMs = deps.busyCooldownMs ?? TOUCHSTONE_BUSY_COOLDOWN_MS;
  const renewMs = deps.renewMs ?? TOUCHSTONE_RENEW_MS;
  const callTimeoutMs = deps.callTimeoutMs ?? TOUCHSTONE_CALL_TIMEOUT_MS;
  const bootTimeoutMs = deps.bootTimeoutMs ?? TOUCHSTONE_BOOT_TIMEOUT_MS;
  const releaseTimeoutMs = Math.min(deps.releaseTimeoutMs ?? TOUCHSTONE_RELEASE_TIMEOUT_MS, TOUCHSTONE_RELEASE_TIMEOUT_MS);
  const call = (argv: readonly string[], timeoutMs: number) => boundedCall(run, bin, argv, { env: callEnv, timeoutMs });
  const workspace = opts.workspace ? path.resolve(opts.workspace) : undefined;
  const project = workspace && fs.existsSync(path.join(workspace, "touchstone.project")) ? ["--project", workspace] : [];

  const busyUntil = new Map<string, number>();
  const bootSent = new Set<string>();
  const bootedByTsd = new Map<string, boolean>();
  const reports = new Map<string, TouchstoneReport>();
  let active: Active | undefined;
  let warned = false;
  const warnOnce = (msg: string) => {
    if (warned) return;
    warned = true;
    warn(msg);
  };
  const holder = (sim: ReservedSimulator): SimulatorHolder => ({ name: sim.name, udid: sim.udid, client: TOUCHSTONE_BUSY_HOLDER });
  const busy = (sim: ReservedSimulator): ReserveOutcome => {
    busyUntil.set(sim.udid, now() + cooldownMs);
    return { busy: holder(sim) };
  };

  const renew = async (a: Active, sim: ReservedSimulator): Promise<void> => {
    if (a.renewing || active !== a) return;
    a.renewing = true;
    try {
      const r = await call(["renew", "--lease", a.handle], callTimeoutMs);
      if (active !== a) return;
      if (r.code !== 0 || r.timedOut || r.error !== undefined) {
        if (a.timer) clearInterval(a.timer);
        a.timer = undefined;
        const rep = reports.get(a.udid);
        if (rep) rep.leaseLost = true;
        warn(
          `touchstone: the lease on ${sim.name} (${sim.udid}) was lost mid-run (renew: ${touchstoneFailureCode(r) ?? `exit_${r.code}`}) — ` +
            `touchstone commands under it exit 64. An environment cause, not a grade: re-run.`
        );
      }
    } finally {
      a.renewing = false;
    }
  };

  // A `hold` that answers after Sparra gave up on it took a lease nobody would renew or release: it
  // would block other Touchstone clients, and this run's own gates, until it idles out. Give it back.
  const releaseLateLease = (r: TouchstoneCallResult): void => {
    const leaseId = touchstoneFailureCode(r) ? undefined : parseJsonObject(r.stdout)?.leaseId;
    if (!validLeaseId(leaseId)) return;
    registerLeaseSecret(leaseId);
    void call(["release", "--lease", leaseId], releaseTimeoutMs);
  };

  const hooks: ReservationHooks = {
    skip: (sim) => {
      const until = busyUntil.get(sim.udid);
      return until !== undefined && now() < until ? holder(sim) : undefined;
    },
    afterReserve: async (sim) => {
      const listedBooted = opts.listedState.get(sim.udid) === "Booted";
      if (!listedBooted && !bootSent.has(sim.udid)) {
        bootSent.add(sim.udid);
        const r = await call(["boot", sim.udid, "--json", ...project], bootTimeoutMs);
        const answer = parseJsonObject(r.stdout);
        const code = touchstoneFailureCode(r) ?? (answer ? undefined : "unparseable");
        if (code === "device_busy") return busy(sim);
        if (code) {
          reports.set(sim.udid, { lease: false, booted: false, problem: `boot:${code}` });
          warnOnce(
            `touchstone: boot of ${sim.name} (${sim.udid}) failed (boot: ${code}) — running with the pool reservation alone, no Touchstone lease.`
          );
          return undefined;
        }
        bootedByTsd.set(sim.udid, answer?.bootedByTsd === true);
      }
      const booted = bootedByTsd.get(sim.udid) ?? false;
      const r = await boundedCall(
        run, bin, ["hold", sim.udid, "--for", TOUCHSTONE_LEASE_FOR, "--json"], { env: callEnv, timeoutMs: callTimeoutMs },
        { graceMs: TOUCHSTONE_LATE_HOLD_MS, onResult: releaseLateLease }
      );
      const failed = touchstoneFailureCode(r);
      if (failed === "device_busy") return busy(sim);
      const leaseId = failed ? undefined : parseJsonObject(r.stdout)?.leaseId;
      if (!validLeaseId(leaseId)) {
        const code = failed ?? "unparseable";
        reports.set(sim.udid, { lease: false, booted, problem: code });
        warnOnce(
          `touchstone: could not hold a lease on ${sim.name} (${sim.udid}) (hold: ${code}) — running with the pool reservation alone. ` +
            `Sparra never waits for an approval; approve Touchstone for this client, or set exercise.ios.touchstone: off.`
        );
        return undefined;
      }
      registerLeaseSecret(leaseId);
      reports.set(sim.udid, { lease: true, booted });
      const a: Active = { udid: sim.udid, handle: leaseId, renewing: false };
      active = a;
      a.timer = setInterval(() => void renew(a, sim), renewMs);
      (a.timer as { unref?: () => void }).unref?.();
      return { lease: true };
    },
    beforeRelease: (sim) => {
      const a = active;
      if (!a || a.udid !== sim.udid) return;
      active = undefined;
      if (a.timer) clearInterval(a.timer);
      try {
        runSync(bin, ["release", "--lease", a.handle], { env: callEnv, timeoutMs: releaseTimeoutMs });
      } catch {
        // best effort: an unreleased lease ends by itself 10 minutes after its last use
      }
    },
  };

  return {
    hooks,
    leaseFor: (udid) => (active?.udid === udid ? active.handle : undefined),
    reportFor: (udid) => reports.get(udid),
  };
}

/** Test seam: forget every registered handle. */
export function resetTouchstoneForTests(): void {
  leaseSecrets = [];
}
