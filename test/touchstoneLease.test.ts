import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  reserveRunSimulator,
  reservedSimulatorText,
  resetSimulatorPoolForTests,
  simulatorEnvLayer,
  simulatorTaskBlock,
  SimulatorPoolError,
  type RunSimulator,
  type SimulatorPoolDeps,
} from "../src/build/simulatorPool.ts";
import {
  createLeaseStreamRedactor,
  findTouchstone,
  LEASE_REDACTED,
  prepareTouchstone,
  redactLeaseSecrets,
  redactLeaseSecretsDeep,
  registerLeaseSecret,
  resetTouchstoneForTests,
  TOUCHSTONE_APP_BINARY,
  TOUCHSTONE_DISCOVERY_ENV,
  touchstoneFailureCode,
  touchstoneLeaseText,
  touchstoneVersionUsable,
  parseTouchstoneVersion,
  type TouchstoneCallResult,
  type TouchstoneDeps,
} from "../src/build/touchstoneLease.ts";
import { defaultConfig, type SparraConfig } from "../src/config.ts";

/**
 * Touchstone leases on a pool reservation (src/build/touchstoneLease.ts). Every test injects the
 * runners (or `discover`) — no test ever runs the real `touchstone` or `simctl`.
 */

const A = "AAAAAAAA-0000-4000-8000-000000000001";
const B = "BBBBBBBB-0000-4000-8000-000000000002";
const C = "CCCCCCCC-0000-4000-8000-000000000003";
const NAMES: Record<string, string> = { [A]: "Sim A", [B]: "Sim B", [C]: "Sim C" };
const FAKE_BIN = "/nonexistent/fake/touchstone";
const NO_FALLBACK = "/nonexistent/Touchstone.app/Contents/Helpers/touchstone";

const ok = (o: unknown): TouchstoneCallResult => ({ code: 0, stdout: JSON.stringify(o), stderr: "" });
const VERSION = { code: 0, stdout: "touchstone 2026.52.9\n", stderr: "" };

/** Every argv any fake in this file was handed (the A5 never-flags check runs over all of them). */
const allArgv: string[][] = [];

type Script = (argv: string[]) => TouchstoneCallResult | Promise<TouchstoneCallResult>;

function fake(script: Script = (() => undefined) as unknown as Script, over: Partial<TouchstoneDeps> = {}) {
  const calls: Array<{ argv: string[]; env: NodeJS.ProcessEnv; timeoutMs: number; sync: boolean }> = [];
  const warns: string[] = [];
  const logs: string[] = [];
  let discovered = 0;
  const base: Script = (argv) => {
    if (argv[0] === "--version") return VERSION;
    if (argv[0] === "boot") return ok({ device: argv[1], bootedByTsd: true, alreadyBooted: false, info: {} });
    if (argv[0] === "hold") return ok({ leaseId: "L-1", session: "s1", epoch: 1, expiresAt: "later" });
    return ok({});
  };
  const answer = async (argv: string[]) => (await script(argv)) ?? base(argv);
  const deps: TouchstoneDeps = {
    discover: () => (discovered++, FAKE_BIN),
    run: async (_bin, argv, o) => {
      calls.push({ argv: [...argv], env: o.env, timeoutMs: o.timeoutMs, sync: false });
      allArgv.push([...argv]);
      const r = await answer([...argv]);
      return r ?? base([...argv]);
    },
    runSync: (_bin, argv, o) => {
      calls.push({ argv: [...argv], env: o.env, timeoutMs: o.timeoutMs, sync: true });
      allArgv.push([...argv]);
      return { code: 0, stdout: "{}", stderr: "" };
    },
    warn: (m) => warns.push(m),
    log: (m) => logs.push(m),
    env: { PATH: "/nonexistent" },
    ...over,
  };
  return {
    calls,
    warns,
    logs,
    deps,
    discovered: () => discovered,
    argvs: (verb?: string) => calls.filter((c) => !verb || c.argv[0] === verb).map((c) => c.argv),
    /** Replies: an explicit reply or `undefined` to fall back to the default happy path. */
  };
}

/** Default happy-path replies merged under a partial script (return undefined to use the default). */
const script = (f: (argv: string[]) => TouchstoneCallResult | undefined | Promise<TouchstoneCallResult | undefined>): Script =>
  f as unknown as Script;

function listing(states: Record<string, string>) {
  const devices = Object.entries(states).map(([udid, state]) => ({ name: NAMES[udid]!, udid, isAvailable: true, state }));
  const calls: string[][] = [];
  return { calls, fn: (argv: readonly string[]) => (calls.push([...argv]), { code: 0, stdout: JSON.stringify({ devices: { "iOS-26": devices } }) }) };
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-tslease-"));
  resetSimulatorPoolForTests();
  resetTouchstoneForTests();
});
afterEach(() => {
  vi.useRealTimers();
  resetSimulatorPoolForTests();
  resetTouchstoneForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});
afterAll(() => {
  // A5: across every test in this file, no issued argv carries a forbidden flag or verb.
  const flat = allArgv.flat();
  for (const bad of ["--guard-mode", "--wait-device", "--observe", "shutdown", "erase", "reboot"]) expect(flat).not.toContain(bad);
  expect(allArgv.length).toBeGreaterThan(20);
});

function config(pool: string[], tweak: (c: SparraConfig) => void = () => {}): SparraConfig {
  const c = defaultConfig();
  c.exercise.ios.simulators = pool;
  tweak(c);
  return c;
}

function poolDeps(lister: ReturnType<typeof listing>, ts: TouchstoneDeps | undefined, over: SimulatorPoolDeps = {}): SimulatorPoolDeps {
  return {
    dir,
    host: "h",
    pid: 1000,
    startIdentity: () => "S",
    isAlive: () => true,
    log: () => {},
    listDevices: lister.fn,
    ...(ts ? { touchstone: ts } : {}),
    ...over,
  };
}

const fileOf = (udid: string) => path.join(dir, `${udid}.json`);

function holdBy(udid: string, pid = 4242) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(fileOf(udid), JSON.stringify({ v: 1, udid, name: NAMES[udid], pid, host: "h", token: "other", role: "evaluator", createdAt: "t" }));
}

/** A fake clock whose sleep advances it; `onSleep` runs after each advance. */
function clock(onSleep: (t: number) => void = () => {}) {
  const c = { t: 0 };
  return { c, now: () => c.t, sleep: async (ms: number) => void ((c.t += ms), onSleep(c.t)) };
}

async function reserve(cfg: SparraConfig, deps: SimulatorPoolDeps, workspace?: string): Promise<RunSimulator> {
  const r = await reserveRunSimulator(cfg, { roleKind: "generator", repo: "/repo", ...(workspace ? { workspace } : {}), deps });
  return r!;
}

// ── A1 ──────────────────────────────────────────────────────────────────────────────────────

describe("A1 — discovery + version", () => {
  const exe = (p: string) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "#!/bin/sh\n", { mode: 0o755 });
    return p;
  };

  it("a touchstone on PATH wins over the fallback; with no PATH hit the fallback is used", () => {
    const onPath = exe(path.join(dir, "bin", "touchstone"));
    const fallback = exe(path.join(dir, "app", "touchstone"));
    expect(findTouchstone({ env: { PATH: `relative/dir${path.delimiter}${path.join(dir, "bin")}` }, fallbackPath: fallback })).toBe(onPath);
    expect(findTouchstone({ env: { PATH: path.join(dir, "empty") }, fallbackPath: fallback })).toBe(fallback);
    expect(findTouchstone({ env: { PATH: path.join(dir, "empty") }, fallbackPath: NO_FALLBACK })).toBeUndefined();
    // a non-executable file named touchstone is not Touchstone
    fs.writeFileSync(path.join(dir, "plain-touchstone"), "x", { mode: 0o644 });
    expect(findTouchstone({ env: { PATH: "" }, fallbackPath: path.join(dir, "plain-touchstone") })).toBeUndefined();
    // the vitest guard: the real lookup is off unless a test injects its own env
    expect(process.env[TOUCHSTONE_DISCOVERY_ENV]).toBe("off");
    expect(findTouchstone({ env: { PATH: path.join(dir, "bin"), [TOUCHSTONE_DISCOVERY_ENV]: "off" }, fallbackPath: fallback })).toBeUndefined();
    expect(TOUCHSTONE_APP_BINARY).toBe("/Applications/Touchstone.app/Contents/Helpers/touchstone");
  });

  it("versions compare numerically: 2026.52.10 and 2027.1.0 are usable, 2026.52.5 is not", async () => {
    expect(touchstoneVersionUsable(parseTouchstoneVersion("touchstone 2026.52.10")!)).toBe(true);
    expect(touchstoneVersionUsable(parseTouchstoneVersion("touchstone 2027.1.0\n")!)).toBe(true);
    expect(touchstoneVersionUsable(parseTouchstoneVersion("touchstone 2026.52.6")!)).toBe(true);
    expect(touchstoneVersionUsable(parseTouchstoneVersion("touchstone 2026.52.5")!)).toBe(false);
    expect(parseTouchstoneVersion("something else 1.2.3")).toBeUndefined();
    for (const v of ["2026.52.10", "2027.1.0"]) {
      const f = fake((argv) => (argv[0] === "--version" ? { code: 0, stdout: `touchstone ${v}\n`, stderr: "" } : (undefined as never)));
      const s = await prepareTouchstone({ setting: "auto", listedState: new Map(), deps: f.deps });
      expect(s, v).toBeDefined();
      expect(f.logs, v).toEqual([]);
    }
  });

  it("2026.52.5 → unusable with exactly one log line naming the version and the minimum; missing → no line, no hold", async () => {
    const old = fake((argv) => (argv[0] === "--version" ? { code: 0, stdout: "touchstone 2026.52.5\n", stderr: "" } : (undefined as never)));
    const lister = listing({ [A]: "Shutdown" });
    const r = await reserve(config(["Sim A"]), poolDeps(lister, old.deps));
    expect(old.logs).toHaveLength(1);
    expect(old.logs[0]).toContain("2026.52.5");
    expect(old.logs[0]).toContain("2026.52.6");
    expect(old.argvs()).toEqual([["--version"]]);
    expect(r.report.touchstone).toBeUndefined();
    r.release();

    const missing = fake(undefined, { discover: undefined, env: { PATH: path.join(dir, "nothing") }, fallbackPath: NO_FALLBACK });
    const r2 = await reserve(config(["Sim A"]), poolDeps(lister, missing.deps));
    expect(missing.logs).toEqual([]);
    expect(missing.warns).toEqual([]);
    expect(missing.calls).toEqual([]);
    expect(r2.report).toEqual({ name: "Sim A", udid: A, waitSeconds: 0 });
    r2.release();
  });
});

// ── A2 / A3 ─────────────────────────────────────────────────────────────────────────────────

describe("A2/A3 — off, missing or old = sp-pool; an empty pool looks for nothing", () => {
  /** The pre-change (sp-pool) sentence, byte for byte. */
  const PRE = (name: string, udid: string) =>
    `RESERVED SIMULATOR: this run holds the simulator "${name}" (UDID ${udid}) — use no other simulator ` +
    `(another run may own it). It is in $SIMULATOR and $SIMULATOR_UDID for every command you run; ` +
    `boot it if needed (\`xcrun simctl boot ${udid}\`) and never shut down, erase or remove it.`;

  it("off / missing / 2026.52.5: env layer, text, task block, report and reservation record are sp-pool's", async () => {
    const modes: Array<[string, (c: SparraConfig) => void, () => ReturnType<typeof fake>]> = [
      ["off", (c) => (c.exercise.ios.touchstone = "off"), () => fake()],
      ["missing", () => {}, () => fake(undefined, { discover: () => undefined })],
      ["old", () => {}, () => fake((argv) => (argv[0] === "--version" ? { code: 0, stdout: "touchstone 2026.52.5", stderr: "" } : (undefined as never)))],
    ];
    for (const [mode, tweak, mk] of modes) {
      resetSimulatorPoolForTests();
      const f = mk();
      const cfg = config(["Sim A"], tweak);
      const r = await reserve(cfg, poolDeps(listing({ [A]: "Shutdown" }), f.deps, { env: {} }));
      const rec = JSON.parse(fs.readFileSync(fileOf(A), "utf8")) as Record<string, unknown>;
      expect(Object.keys(rec).sort(), mode).toEqual(["createdAt", "host", "name", "pid", "repo", "role", "startId", "token", "udid", "v"]);
      expect(r.report, mode).toEqual({ name: "Sim A", udid: A, waitSeconds: 0 });
      expect("touchstone" in r.report, mode).toBe(false);
      expect(r.config.build.env, mode).toEqual({ SIMULATOR: "Sim A", SIMULATOR_UDID: A, TOUCHSTONE_WAIT_DEVICE: "10m" });
      expect(simulatorEnvLayer(cfg, { name: "Sim A", udid: A }, {}), mode).toEqual({ SIMULATOR: "Sim A", SIMULATOR_UDID: A, TOUCHSTONE_WAIT_DEVICE: "10m" });
      expect(reservedSimulatorText({ name: "Sim A", udid: A }), mode).toBe(PRE("Sim A", A));
      expect(simulatorTaskBlock({ name: "Sim A", udid: A }), mode).toBe(`\n${PRE("Sim A", A)}\n`);
      if (mode === "off") {
        expect(f.calls, mode).toEqual([]);
        expect(f.discovered(), mode).toBe(0);
      }
      expect(f.argvs().filter((a) => a[0] !== "--version"), mode).toEqual([]);
      r.release();
      expect(fs.existsSync(fileOf(A)), mode).toBe(false);
    }
  });

  it("A3: an empty pool with touchstone auto calls neither discovery nor the runner", async () => {
    const f = fake();
    const lister = listing({ [A]: "Shutdown" });
    expect(await reserveRunSimulator(config([]), { roleKind: "generator", workspace: dir, deps: poolDeps(lister, f.deps) })).toBeUndefined();
    expect(f.discovered()).toBe(0);
    expect(f.calls).toHaveLength(0);
    expect(lister.calls).toHaveLength(0);
  });
});

// ── A4 ──────────────────────────────────────────────────────────────────────────────────────

describe("A4 — boot through Touchstone", () => {
  it("Shutdown → `boot <UDID> --json` first; with touchstone.project → `--project <workspace>`; Booted → no boot", async () => {
    const f = fake();
    const r = await reserve(config(["Sim A"]), poolDeps(listing({ [A]: "Shutdown" }), f.deps), path.join(dir, "ws-none"));
    expect(f.argvs().filter((a) => a[0] !== "--version")[0]).toEqual(["boot", A, "--json"]);
    expect(f.argvs("hold")).toEqual([["hold", A, "--for", "10m", "--json"]]);
    r.release();

    const ws = path.join(dir, "ws");
    fs.mkdirSync(ws);
    fs.writeFileSync(path.join(ws, "touchstone.project"), "simulator.slim: standard\n");
    const f2 = fake();
    const r2 = await reserve(config(["Sim A"]), poolDeps(listing({ [A]: "Shutdown" }), f2.deps), ws);
    expect(f2.argvs("boot")).toEqual([["boot", A, "--json", "--project", ws]]);
    r2.release();

    const f3 = fake();
    const r3 = await reserve(config(["Sim A"]), poolDeps(listing({ [A]: "Booted" }), f3.deps), ws);
    expect(f3.argvs("boot")).toEqual([]);
    expect(r3.report.touchstone).toEqual({ lease: true, booted: false });
    r3.release();
  });

  it("the report's booted is the JSON's bootedByTsd", async () => {
    for (const bootedByTsd of [true, false]) {
      resetSimulatorPoolForTests();
      const f = fake(script((argv) => (argv[0] === "boot" ? ok({ device: A, bootedByTsd, alreadyBooted: !bootedByTsd }) : undefined)));
      const r = await reserve(config(["Sim A"]), poolDeps(listing({ [A]: "Shutdown" }), f.deps));
      expect(r.report.touchstone).toEqual({ lease: true, booted: bootedByTsd });
      r.release();
    }
  });

  it("boot device_busy is handled like hold device_busy: no hold argv, the reservation given back", async () => {
    const f = fake(script((argv) => (argv[0] === "boot" && argv[1] === A ? { code: 1, stdout: "", stderr: '{"error":{"code":"device_busy"}}' } : undefined)));
    const r = await reserve(config(["Sim A", "Sim B"]), poolDeps(listing({ [A]: "Shutdown", [B]: "Booted" }), f.deps));
    expect(r.report.udid).toBe(B);
    expect(f.argvs("hold")).toEqual([["hold", B, "--for", "10m", "--json"]]);
    expect(fs.existsSync(fileOf(A))).toBe(false);
    expect(f.warns).toEqual([]);
    r.release();
  });

  it("boot failures (exit 1, garbage, never settles, spawn error): reservation kept, no hold, one warn naming boot + code", async () => {
    const cases: Array<[string, Script]> = [
      ["exit_1", (argv) => (argv[0] === "boot" ? { code: 1, stdout: "", stderr: "boom" } : (undefined as never))],
      ["unparseable", (argv) => (argv[0] === "boot" ? { code: 0, stdout: "garbage <<<", stderr: "" } : (undefined as never))],
      ["timeout", (argv) => (argv[0] === "boot" ? new Promise<TouchstoneCallResult>(() => {}) : (undefined as never))],
      ["spawn_error", (argv) => (argv[0] === "boot" ? { code: null, stdout: "", stderr: "", error: "spawn EACCES" } : (undefined as never))],
    ];
    for (const [code, s] of cases) {
      resetSimulatorPoolForTests();
      const f = fake(s, { bootTimeoutMs: 40 });
      const t0 = Date.now();
      const r = await reserve(config(["Sim A"]), poolDeps(listing({ [A]: "Shutdown" }), f.deps));
      expect(Date.now() - t0, code).toBeLessThan(5_000);
      expect(fs.existsSync(fileOf(A)), code).toBe(true);
      expect(f.argvs("hold"), code).toEqual([]);
      expect(f.warns, code).toHaveLength(1);
      expect(f.warns[0], code).toContain("boot");
      expect(f.warns[0], code).toContain(code);
      expect(r.report.touchstone, code).toEqual({ lease: false, booted: false, problem: `boot:${code}` });
      expect(r.config.build.env, code).not.toHaveProperty("TOUCHSTONE_LEASE");
      r.release();
      expect(fs.existsSync(fileOf(A)), code).toBe(false);
    }
  });

  it("a hold that answers after Sparra gave up on it: the late lease is released and redacted, never handed over", async () => {
    let answerLate: (r: TouchstoneCallResult) => void = () => {};
    const f = fake((argv) => (argv[0] === "hold" ? new Promise<TouchstoneCallResult>((res) => (answerLate = res)) : (undefined as never)), { callTimeoutMs: 40 });
    const r = await reserve(config(["Sim A"]), poolDeps(listing({ [A]: "Booted" }), f.deps));
    expect(r.report.touchstone).toEqual({ lease: false, booted: false, problem: "timeout" });
    expect(f.calls.find((c) => c.argv[0] === "hold")!.timeoutMs).toBeGreaterThan(40); // the CLI outlives Sparra's own wait
    expect(f.argvs("release")).toEqual([]);
    answerLate(ok({ leaseId: "LATE-LEASE-9", session: "s", epoch: 1, expiresAt: "later" }));
    await vi.waitFor(() => expect(f.argvs("release")).toEqual([["release", "--lease", "LATE-LEASE-9"]]));
    expect(redactLeaseSecrets("x LATE-LEASE-9 y")).toBe(`x ${LEASE_REDACTED} y`);
    expect(r.config.build.env).not.toHaveProperty("TOUCHSTONE_LEASE");
    r.release();
    expect(f.argvs("release")).toHaveLength(1);
  });

  it("a late hold failure, and a hold that answers in time, release nothing extra", async () => {
    let answerLate: (r: TouchstoneCallResult) => void = () => {};
    const slow = fake((argv) => (argv[0] === "hold" ? new Promise<TouchstoneCallResult>((res) => (answerLate = res)) : (undefined as never)), { callTimeoutMs: 40 });
    const r1 = await reserve(config(["Sim A"]), poolDeps(listing({ [A]: "Booted" }), slow.deps));
    answerLate({ code: 1, stdout: JSON.stringify({ error: { code: "device_busy" } }), stderr: "" });
    await new Promise((res) => setTimeout(res, 20));
    expect(slow.argvs("release")).toEqual([]);
    r1.release();
    const quick = fake();
    const r2 = await reserve(config(["Sim A"]), poolDeps(listing({ [A]: "Booted" }), quick.deps));
    await new Promise((res) => setTimeout(res, 20));
    expect(quick.argvs("release")).toEqual([]);
    r2.release();
    expect(quick.argvs("release")).toHaveLength(1);
  });

  it("no simctl call beyond the one listing", async () => {
    const lister = listing({ [A]: "Shutdown" });
    const f = fake();
    const r = await reserve(config(["Sim A"]), poolDeps(lister, f.deps));
    r.release();
    expect(lister.calls).toEqual([["xcrun", "simctl", "list", "devices", "available", "--json"]]);
    expect(f.calls.every((c) => !c.argv.includes("simctl"))).toBe(true);
  });
});

// ── A5 / A6 ─────────────────────────────────────────────────────────────────────────────────

describe("A5/A6 — hold, renew, release; the call env", () => {
  it("hold → renew before 5 min, repeating → release while the file exists → no renew after", async () => {
    vi.useFakeTimers();
    let fileAtRelease: boolean | undefined;
    const f = fake();
    const sync = f.deps.runSync!;
    f.deps.runSync = (bin, argv, o) => {
      if (argv[0] === "release") fileAtRelease = fs.existsSync(fileOf(A));
      return sync(bin, argv, o);
    };
    const r = await reserve(config(["Sim A"]), poolDeps(listing({ [A]: "Booted" }), f.deps));
    expect(f.argvs("hold")).toEqual([["hold", A, "--for", "10m", "--json"]]);
    expect(r.config.build.env?.TOUCHSTONE_LEASE).toBe("L-1");
    expect(f.argvs("renew")).toEqual([]);
    await vi.advanceTimersByTimeAsync(4 * 60_000 + 1);
    expect(f.argvs("renew")).toEqual([["renew", "--lease", "L-1"]]);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(f.argvs("renew")).toHaveLength(2);
    r.release();
    expect(fileAtRelease).toBe(true);
    expect(f.argvs("release")).toEqual([["release", "--lease", "L-1"]]);
    expect(f.calls.find((c) => c.argv[0] === "release")!.sync).toBe(true);
    expect(fs.existsSync(fileOf(A))).toBe(false);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(f.argvs("renew")).toHaveLength(2);
    expect(r.report.touchstone).toEqual({ lease: true, booted: false });
  });

  it("A6: no touchstone call sees TOUCHSTONE_LEASE or TOUCHSTONE_WAIT_DEVICE; every call has a finite positive timeout", async () => {
    vi.useFakeTimers();
    const f = fake(undefined, { env: { PATH: "/nonexistent", TOUCHSTONE_WAIT_DEVICE: "5m", TOUCHSTONE_LEASE: "x", HOME: "/home/me" } });
    const r = await reserve(config(["Sim A"]), poolDeps(listing({ [A]: "Shutdown" }), f.deps));
    await vi.advanceTimersByTimeAsync(4 * 60_000 + 1);
    r.release();
    const verbs = f.calls.map((c) => c.argv[0]);
    for (const v of ["--version", "boot", "hold", "renew", "release"]) expect(verbs).toContain(v);
    for (const c of f.calls) {
      expect(c.env).not.toHaveProperty("TOUCHSTONE_WAIT_DEVICE");
      expect(c.env).not.toHaveProperty("TOUCHSTONE_LEASE");
      expect(c.env.HOME).toBe("/home/me");
      expect(Number.isFinite(c.timeoutMs) && c.timeoutMs > 0, c.argv[0]).toBe(true);
    }
    expect(f.calls.find((c) => c.argv[0] === "release")!.timeoutMs).toBeLessThanOrEqual(5_000);
  });
});

// ── A7 ──────────────────────────────────────────────────────────────────────────────────────

describe("A7 — device_busy", () => {
  const BUSY: TouchstoneCallResult = { code: 1, stdout: '{"error":{"code":"device_busy"}}', stderr: "" };

  it("each envelope form is recognised as busy", () => {
    expect(touchstoneFailureCode({ code: 1, stdout: '{"error":{"code":"device_busy"}}', stderr: "" })).toBe("device_busy");
    expect(touchstoneFailureCode({ code: 1, stdout: '{"code":"device_busy"}', stderr: "" })).toBe("device_busy");
    expect(touchstoneFailureCode({ code: 1, stdout: '{"error":"device_busy"}', stderr: "" })).toBe("device_busy");
    expect(touchstoneFailureCode({ code: 1, stdout: "", stderr: '{"error":{"code":"device_busy"}}' })).toBe("device_busy");
    expect(touchstoneFailureCode({ code: 1, stdout: "", stderr: "error: device_busy — held by another client" })).toBe("device_busy");
    expect(touchstoneFailureCode({ code: 1, stdout: '{"error":{"code":"approval_required"}}', stderr: "" })).toBe("approval_required");
    expect(touchstoneFailureCode({ code: 0, stdout: '{"leaseId":"x"}', stderr: "" })).toBeUndefined();
  });

  it("[A busy, B free] → B, with A's file absent; a plain failure on A does not skip A", async () => {
    const f = fake(script((argv) => (argv[0] === "hold" && argv[1] === A ? BUSY : undefined)));
    const r = await reserve(config(["Sim A", "Sim B"]), poolDeps(listing({ [A]: "Booted", [B]: "Booted" }), f.deps));
    expect(r.report.udid).toBe(B);
    expect(fs.existsSync(fileOf(A))).toBe(false);
    expect(r.report.touchstone).toEqual({ lease: true, booted: false });
    r.release();

    const plain = fake(script((argv) => (argv[0] === "hold" && argv[1] === A ? { code: 1, stdout: '{"error":{"code":"daemon_error"}}', stderr: "" } : undefined)));
    const r2 = await reserve(config(["Sim A", "Sim B"]), poolDeps(listing({ [A]: "Booted", [B]: "Booted" }), plain.deps));
    expect(r2.report.udid).toBe(A);
    expect(r2.report.touchstone).toEqual({ lease: false, booted: false, problem: "daemon_error" });
    expect(plain.argvs("hold")).toEqual([["hold", A, "--for", "10m", "--json"]]);
    r2.release();
  });

  it("[A busy] keeps waiting and reserves A once a later hold (after the cooldown) succeeds", async () => {
    let holds = 0;
    const ck = clock();
    const f = fake(script((argv) => (argv[0] === "hold" ? (++holds < 3 ? BUSY : undefined) : undefined)), { now: ck.now });
    const r = await reserve(config(["Sim A"]), poolDeps(listing({ [A]: "Booted" }), f.deps, { now: ck.now, sleep: ck.sleep, maxWaitMs: 10 * 60_000 }));
    expect(r.report.udid).toBe(A);
    expect(holds).toBe(3);
    expect(r.report.waitSeconds).toBe(60); // two 30 s cooldowns
    expect(r.report.touchstone).toEqual({ lease: true, booted: false });
    r.release();
  });

  it("all busy until maxWaitMs → `unavailable`, the holder text naming Touchstone", async () => {
    const ck = clock();
    const f = fake(script((argv) => (argv[0] === "hold" ? BUSY : undefined)), { now: ck.now });
    const e = await reserve(config(["Sim A"]), poolDeps(listing({ [A]: "Booted" }), f.deps, { now: ck.now, sleep: ck.sleep, maxWaitMs: 10_000 })).catch(
      (x: unknown) => x as SimulatorPoolError
    );
    expect(e).toBeInstanceOf(SimulatorPoolError);
    expect((e as SimulatorPoolError).code).toBe("unavailable");
    expect((e as SimulatorPoolError).message).toContain("held by another Touchstone client (device_busy)");
    expect((e as SimulatorPoolError).unavailable!.holders[0]).toMatchObject({ udid: A, client: "another Touchstone client (device_busy)" });
    expect(fs.existsSync(fileOf(A))).toBe(false);
  });

  it("cooldown: busy A (Booted) and B (Shutdown) are probed ≤ 3 times in 60 s, B booted once, no file made in cooldown", async () => {
    const ck = clock();
    const fileSeen: Array<{ udid: string; t: number; exists: boolean }> = [];
    const f = fake(
      script((argv) => {
        if (argv[0] === "boot" || argv[0] === "hold") {
          fileSeen.push({ udid: argv[1]!, t: ck.c.t, exists: fs.existsSync(fileOf(argv[1]!)) });
          return BUSY;
        }
        return undefined;
      }),
      { now: ck.now, busyCooldownMs: 30_000 }
    );
    holdBy(C);
    const e = await reserve(
      config(["Sim A", "Sim B", "Sim C"]),
      poolDeps(listing({ [A]: "Booted", [B]: "Shutdown", [C]: "Booted" }), f.deps, { now: ck.now, sleep: ck.sleep, pollMs: 2_000, maxWaitMs: 60_000 })
    ).catch((x: unknown) => x as SimulatorPoolError);
    expect((e as SimulatorPoolError).code).toBe("unavailable");
    const holdsFor = (u: string) => f.argvs("hold").filter((a) => a[1] === u).length;
    expect(holdsFor(A)).toBeLessThanOrEqual(3);
    expect(holdsFor(B)).toBeLessThanOrEqual(3);
    expect(holdsFor(A)).toBeGreaterThan(0);
    expect(f.argvs("boot").filter((a) => a[1] === B)).toHaveLength(1);
    expect(f.argvs("boot").filter((a) => a[1] === A)).toHaveLength(0);
    expect(f.argvs("hold").filter((a) => a[1] === C)).toHaveLength(0);
    // every boot/hold ran on a reservation made outside a cooldown window (t = 0, 30, 60 s)
    for (const s of fileSeen) {
      expect(s.exists, `${s.udid} at ${s.t}`).toBe(true);
      expect(s.t % 30_000, `${s.udid} at ${s.t}`).toBe(0);
    }
    expect(fs.existsSync(fileOf(A)) || fs.existsSync(fileOf(B))).toBe(false);
  });

  it("cooldown: a Sparra-held C is still polled every pollMs — freed at 4 s, reserved by 6 s", async () => {
    holdBy(C);
    const ck = clock((t) => {
      if (t >= 4_000 && fs.existsSync(fileOf(C))) fs.unlinkSync(fileOf(C));
    });
    const f = fake(script((argv) => (argv[0] === "hold" && argv[1] !== C ? BUSY : undefined)), { now: ck.now, busyCooldownMs: 30_000 });
    const r = await reserve(
      config(["Sim A", "Sim B", "Sim C"]),
      poolDeps(listing({ [A]: "Booted", [B]: "Booted", [C]: "Booted" }), f.deps, { now: ck.now, sleep: ck.sleep, pollMs: 2_000, maxWaitMs: 60_000 })
    );
    expect(r.report.udid).toBe(C);
    expect(r.report.waitSeconds).toBeLessThanOrEqual(6);
    expect(f.argvs("hold").filter((a) => a[1] === A)).toHaveLength(1);
    r.release();
  });
});

// ── A8 ──────────────────────────────────────────────────────────────────────────────────────

describe("A8 — other hold failures run with the reservation alone", () => {
  const cases: Array<[string, Script]> = [
    ["approval_required", (argv) => (argv[0] === "hold" ? { code: 1, stdout: '{"error":{"code":"approval_required"}}', stderr: "" } : (undefined as never))],
    ["exit_1", (argv) => (argv[0] === "hold" ? { code: 1, stdout: "%%garbage%%", stderr: "" } : (undefined as never))],
    ["unparseable", (argv) => (argv[0] === "hold" ? ok({ session: "s" }) : (undefined as never))],
    ["unparseable", (argv) => (argv[0] === "hold" ? ok({ leaseId: "L\nnext" }) : (undefined as never))],
    ["spawn_error", (argv) => (argv[0] === "hold" ? { code: null, stdout: "", stderr: "", error: "spawn ENOENT" } : (undefined as never))],
    ["timeout", (argv) => (argv[0] === "hold" ? new Promise<TouchstoneCallResult>(() => {}) : (undefined as never))],
  ];
  for (const [i, [code, s]] of cases.entries()) {
    it(`case ${i + 1}: ${code}`, async () => {
      const f = fake(s, { callTimeoutMs: 60 });
      const t0 = Date.now();
      const r = await reserve(config(["Sim A"]), poolDeps(listing({ [A]: "Booted" }), f.deps));
      expect(Date.now() - t0).toBeLessThan(5_000);
      expect(fs.existsSync(fileOf(A))).toBe(true);
      expect(r.config.build.env).not.toHaveProperty("TOUCHSTONE_LEASE");
      expect(r.report.touchstone).toEqual({ lease: false, booted: false, problem: code });
      expect(f.warns).toHaveLength(1);
      expect(f.warns[0]).toContain(code);
      expect(reservedSimulatorText({ name: "Sim A", udid: A })).not.toContain("TOUCHSTONE_LEASE");
      r.release();
      expect(f.argvs("release")).toEqual([]);
    });
  }
});

// ── A9 (module level) / A10 ─────────────────────────────────────────────────────────────────

describe("A9/A10 — the hand-over and a lost lease", () => {
  it("the env layer carries TOUCHSTONE_LEASE beside SIMULATOR only with a lease; the text says how to use it", async () => {
    const f = fake();
    const r = await reserve(config(["Sim A"]), poolDeps(listing({ [A]: "Booted" }), f.deps, { env: {} }));
    expect(r.config.build.env).toEqual({ SIMULATOR: "Sim A", SIMULATOR_UDID: A, TOUCHSTONE_WAIT_DEVICE: "10m", TOUCHSTONE_LEASE: "L-1" });
    expect(r.config.exercise.ios.simulator).toBe("Sim A");
    const text = reservedSimulatorText({ name: "Sim A", udid: A, lease: true });
    expect(text).toContain('--lease "$TOUCHSTONE_LEASE"');
    expect(text).toContain("`touchstone run` reads it");
    expect(text).not.toContain("L-1");
    expect(touchstoneLeaseText()).not.toContain("L-1");
    expect(simulatorTaskBlock({ name: "Sim A", udid: A, lease: true })).toContain(touchstoneLeaseText());
    r.release();
  });

  it("a renewal that exits 1 marks the lease lost; no second hold; the run's env keeps the original handle", async () => {
    vi.useFakeTimers();
    const f = fake(script((argv) => (argv[0] === "renew" ? { code: 1, stdout: "", stderr: "lease ended" } : undefined)));
    const r = await reserve(config(["Sim A"]), poolDeps(listing({ [A]: "Booted" }), f.deps));
    await vi.advanceTimersByTimeAsync(4 * 60_000 + 1);
    expect(r.report.touchstone).toEqual({ lease: true, booted: false, leaseLost: true });
    expect(f.warns).toHaveLength(1);
    expect(f.warns[0]).toMatch(/lost mid-run[\s\S]*exit 64[\s\S]*environment/);
    expect(f.warns[0]).not.toContain("L-1");
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(f.argvs("renew")).toHaveLength(1);
    expect(f.argvs("hold")).toHaveLength(1);
    expect(r.config.build.env?.TOUCHSTONE_LEASE).toBe("L-1");
    r.release();
  });
});

// ── Redaction primitives ────────────────────────────────────────────────────────────────────

describe("redaction registry", () => {
  const S = "tslease-SENTINEL-7f3a";

  it("redacts every handle ever held, deep and streamed; a no-lease process is untouched", () => {
    const obj = { a: `x ${S} y`, b: [S, 1, { c: S }], d: null };
    expect(redactLeaseSecrets(`x ${S}`)).toBe(`x ${S}`);
    expect(redactLeaseSecretsDeep(obj)).toBe(obj);
    registerLeaseSecret(S);
    expect(redactLeaseSecrets(`x ${S} ${S}`)).toBe(`x ${LEASE_REDACTED} ${LEASE_REDACTED}`);
    expect(JSON.stringify(redactLeaseSecretsDeep(obj))).not.toContain(S);
    expect(obj.a).toContain(S); // a copy, never mutated
    for (let cut = 1; cut < S.length; cut++) {
      const red = createLeaseStreamRedactor();
      const out = red.push(`head ${S.slice(0, cut)}`) + red.push(`${S.slice(cut)} tail`) + red.flush();
      expect(out, `cut ${cut}`).toBe(`head ${LEASE_REDACTED} tail`);
    }
  });
});
