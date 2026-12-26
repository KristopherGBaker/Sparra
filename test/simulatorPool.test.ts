import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireSimulator,
  defaultReservationsDir,
  installSimulatorReleaseOnExit,
  listAvailableSimulators,
  reserveRunSimulator,
  resetSimulatorPoolForTests,
  resolvePool,
  SIMCTL_LIST_ARGV,
  SIMULATOR_RESERVATIONS_DIR_ENV,
  simulatorEnvLayer,
  SimulatorPoolError,
  simulatorPoolApplies,
  tryReserve,
  type SimctlResult,
  type SimulatorPoolDeps,
} from "../src/build/simulatorPool.ts";
import { installGroupExitCleanup } from "../src/util/procGroup.ts";
import type { ProcessLike } from "../src/util/scratch.ts";
import { configFromParsed, defaultConfig } from "../src/config.ts";
import { COMMAND_BEARING_FIELDS, commandBearingSubset, configTrustHash } from "../src/trust.ts";
import { iosGuidance } from "../src/sdk/exercise.ts";

export const U_PRO_A = "AAAAAAAA-0000-4000-8000-000000000001";
export const U_PRO_B = "BBBBBBBB-0000-4000-8000-000000000002";
export const U_16E = "CCCCCCCC-0000-4000-8000-000000000003";
const U_AIR_GONE = "DDDDDDDD-0000-4000-8000-000000000004";
const U_AIR = "EEEEEEEE-0000-4000-8000-000000000005";
const U_DOLLAR = "FFFFFFFF-0000-4000-8000-000000000006";
const U_SE = "ABCDEF00-0000-4000-8000-000000000007";

const LISTING = {
  devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [
      { name: "iPhone 17 Pro", udid: U_PRO_A, isAvailable: true, state: "Shutdown" },
      { name: "iPhone 16e", udid: U_16E, isAvailable: true, state: "Shutdown" },
      { name: "iPad Air", udid: U_AIR_GONE, isAvailable: false, state: "Shutdown" },
      { name: "Bad $name", udid: U_DOLLAR, isAvailable: true, state: "Shutdown" },
    ],
    "com.apple.CoreSimulator.SimRuntime.iOS-18-0": [
      { name: "iPhone 17 Pro", udid: U_PRO_B, isAvailable: true, state: "Shutdown" },
      { name: "iPad Air", udid: U_AIR, isAvailable: true, state: "Booted" },
      { name: "iPhone SE", udid: U_SE, isAvailable: true, state: "Shutdown" },
    ],
  },
};

function lister(result: SimctlResult = { code: 0, stdout: JSON.stringify(LISTING) }) {
  const calls: string[][] = [];
  return { calls, fn: (argv: readonly string[]) => (calls.push([...argv]), result) };
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-simpool-"));
  resetSimulatorPoolForTests();
});
afterEach(() => {
  resetSimulatorPoolForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A fake clock whose sleep advances it; `onSleep` runs after each advance. */
function clock(onSleep: (t: number) => void = () => {}) {
  const c = { t: 0 };
  return {
    c,
    now: () => c.t,
    sleep: async (ms: number) => {
      c.t += ms;
      onSleep(c.t);
    },
  };
}

function deps(over: SimulatorPoolDeps = {}): SimulatorPoolDeps {
  return { dir, host: "h", pid: 1000, startIdentity: () => "S", isAlive: () => true, log: () => {}, ...over };
}

function writeRecord(udid: string, rec: Record<string, unknown>): string {
  const file = path.join(dir, `${udid}.json`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ v: 1, udid, name: "x", host: "h", createdAt: "t", ...rec }) + "\n");
  return file;
}

const readToken = (file: string) => (JSON.parse(fs.readFileSync(file, "utf8")) as { token: string }).token;

describe("A1/A2 — config validation", () => {
  const load = (ios: Record<string, unknown>) => configFromParsed({ exercise: { ios } }, "cfg.yaml");

  it("defaults: simulators [] and simulatorEnv SIMULATOR", () => {
    expect(defaultConfig().exercise.ios.simulators).toEqual([]);
    expect(defaultConfig().exercise.ios.simulatorEnv).toBe("SIMULATOR");
    expect(configFromParsed({ build: { maxRoundsPerItem: 2 } }, "c").exercise.ios.simulators).toEqual([]);
  });

  it("rejects shell-bearing entries, naming the field", () => {
    for (const bad of ['iPhone "x"', "iPhone 'x'", "iPhone $X", "iPhone `x`", "iPhone 17 Pro; rm -rf ~", "a,b", "a\nb"]) {
      expect(() => load({ simulators: [bad] }), JSON.stringify(bad)).toThrow(/exercise\.ios\.simulators\[0\]/);
    }
  });

  it("rejects a non-list, null, non-strings, empty and padded entries; accepts parens/dashes and a UDID", () => {
    for (const bad of ["iPhone 16e", null, [42], [""], [" iPhone 16e"], ["iPhone 16e "]]) {
      expect(() => load({ simulators: bad }), JSON.stringify(bad)).toThrow(/exercise\.ios\.simulators/);
    }
    expect(load({ simulators: ["iPad Pro 13-inch (M4)", U_16E] }).exercise.ios.simulators).toEqual(["iPad Pro 13-inch (M4)", U_16E]);
  });

  it("simulatorEnv: denylisted, non-identifier, fixed-key and non-string names are rejected; MY_SIM is accepted", () => {
    expect(() => load({ simulatorEnv: "PATH" })).toThrow(/is a security-relevant variable/);
    expect(() => load({ simulatorEnv: "DYLD_X" })).toThrow(/has the reserved prefix DYLD_/);
    expect(() => load({ simulatorEnv: "SPARRA_SIM" })).toThrow(/has the reserved prefix SPARRA_/);
    for (const bad of ["MY-SIM", "SIMULATOR_UDID", "TOUCHSTONE_WAIT_DEVICE", "simulator_udid", "touchstone_wait_device", null, "", 5]) {
      expect(() => load({ simulatorEnv: bad }), JSON.stringify(bad)).toThrow(/exercise\.ios\.simulatorEnv/);
    }
    expect(load({ simulatorEnv: "MY_SIM" }).exercise.ios.simulatorEnv).toBe("MY_SIM");
  });
});

describe("A3 — trust", () => {
  it("simulatorEnv is command-bearing, simulators is not; unrelated hashes are unchanged", () => {
    expect(COMMAND_BEARING_FIELDS).toContain("exercise.ios.simulatorEnv");
    expect(COMMAND_BEARING_FIELDS).not.toContain("exercise.ios.simulators");
    expect(configTrustHash(commandBearingSubset({ exercise: { ios: { simulators: ["iPhone 16e"] } } }))).toBeNull();
    const base = { build: { verifyCommands: ["npm test"] } };
    const withPool = { build: { verifyCommands: ["npm test"] }, exercise: { ios: { simulators: ["iPhone 16e"] } } };
    expect(configTrustHash(commandBearingSubset(withPool))).toBe(configTrustHash(commandBearingSubset(base)));
    const withEnv = { ...base, exercise: { ios: { simulatorEnv: "MY_SIM" } } };
    expect(configTrustHash(commandBearingSubset(withEnv))).not.toBe(configTrustHash(commandBearingSubset(base)));
    expect(configTrustHash(commandBearingSubset({ exercise: { ios: { simulatorEnv: "MY_SIM" } } }))).toMatch(/^sha256:/);
  });
});

describe("A4 — resolution", () => {
  it("resolves a unique name; refuses an ambiguous name, a shared-name UDID and a missing name; one argv only", async () => {
    const l = lister();
    const devices = await listAvailableSimulators({ listDevices: l.fn });
    expect(l.calls).toEqual([["xcrun", "simctl", "list", "devices", "available", "--json"]]);
    expect([...SIMCTL_LIST_ARGV]).toEqual(l.calls[0]);
    expect(resolvePool(["iPhone 16e"], devices)).toEqual([{ name: "iPhone 16e", udid: U_16E }]);
    expect(resolvePool([U_16E.toLowerCase()], devices)).toEqual([{ name: "iPhone 16e", udid: U_16E }]);
    const amb = (() => {
      try {
        resolvePool(["iPhone 17 Pro"], devices);
      } catch (e) {
        return e as SimulatorPoolError;
      }
    })()!;
    expect(amb.code).toBe("config");
    expect(amb.message).toContain(U_PRO_A);
    expect(amb.message).toContain(U_PRO_B);
    for (const u of [U_PRO_A, U_PRO_B]) expect(() => resolvePool([u], devices)).toThrow(/unique names[\s\S]*rename/);
    expect(() => resolvePool(["iPhone 99"], devices)).toThrow(new RegExp(`matches no available simulator[\\s\\S]*${U_16E}`));
  });

  it("(a) simctl failures are typed errors naming simctl, and nothing is reserved", async () => {
    const cfg = poolConfig(["iPhone 16e"]);
    for (const r of [{ code: 1, stdout: "", stderr: "boom" }, { code: null, stdout: "", error: "spawn xcrun ENOENT" }, { code: 0, stdout: "{not json" }, { code: 0, stdout: "{}" }]) {
      const e = await reserveRunSimulator(cfg, { roleKind: "generator", deps: deps({ listDevices: lister(r).fn }) }).catch((x: unknown) => x as SimulatorPoolError);
      expect(e).toBeInstanceOf(SimulatorPoolError);
      expect((e as SimulatorPoolError).code).toBe("simctl");
      expect((e as SimulatorPoolError).message).toMatch(/simctl/);
    }
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("(b) an unavailable device is not resolvable and makes no name ambiguous", async () => {
    const devices = await listAvailableSimulators({ listDevices: lister().fn });
    expect(() => resolvePool([U_AIR_GONE], devices)).toThrow(/matches no available simulator/);
    expect(resolvePool(["iPad Air"], devices)).toEqual([{ name: "iPad Air", udid: U_AIR }]);
  });

  it("(c) two entries for one simulator are refused as a duplicate; (d) an unsafe listed name is refused", async () => {
    const devices = await listAvailableSimulators({ listDevices: lister().fn });
    expect(() => resolvePool(["iPhone 16e", U_16E], devices)).toThrow(/same simulator/);
    expect(() => resolvePool(["iPhone 16e", "iPhone 16e"], devices)).toThrow(/same simulator/);
    expect(() => resolvePool([U_DOLLAR], devices)).toThrow(/may contain only/);
  });
});

function poolConfig(simulators: string[], over: (c: ReturnType<typeof defaultConfig>) => void = () => {}) {
  const c = defaultConfig();
  c.exercise.ios.simulators = simulators;
  over(c);
  return c;
}

describe("exemptions + env layer", () => {
  it("applies only to generator/evaluator on a non-empty iOS pool, never to an inspect evaluator", () => {
    const c = poolConfig(["iPhone 16e"]);
    expect(simulatorPoolApplies(c, "generator")).toBe(true);
    expect(simulatorPoolApplies(c, "evaluator", "auto")).toBe(true);
    for (const r of ["contract-generator", "contract-evaluator", "reviewer", "decomposer", "reconciler", "committer"]) expect(simulatorPoolApplies(c, r)).toBe(false);
    expect(simulatorPoolApplies(c, "evaluator", "inspect")).toBe(false);
    expect(simulatorPoolApplies(poolConfig(["iPhone 16e"], (x) => (x.exercise.ios.platform = "macos")), "generator")).toBe(false);
    expect(simulatorPoolApplies(poolConfig([]), "generator")).toBe(false);
  });

  it("an exempt run never lists, and never touches the dir", async () => {
    const l = lister();
    const missing = path.join(dir, "never");
    for (const [cfg, role, mode] of [
      [poolConfig(["iPhone 16e"]), "reviewer", undefined],
      [poolConfig(["iPhone 16e"]), "evaluator", "inspect"],
      [poolConfig(["iPhone 16e"], (x) => (x.exercise.ios.platform = "macos")), "generator", undefined],
      [poolConfig([]), "generator", undefined],
    ] as const) {
      expect(await reserveRunSimulator(cfg, { roleKind: role, evaluatorMode: mode, deps: deps({ dir: missing, listDevices: l.fn }) })).toBeUndefined();
    }
    expect(l.calls).toHaveLength(0);
    expect(fs.existsSync(missing)).toBe(false);
  });

  it("the layer: name + UDID, TOUCHSTONE_WAIT_DEVICE unless preset, custom name variable", () => {
    const sim = { name: "iPhone 16e", udid: U_16E };
    expect(simulatorEnvLayer(poolConfig(["x"]), sim, {})).toEqual({ SIMULATOR: "iPhone 16e", SIMULATOR_UDID: U_16E, TOUCHSTONE_WAIT_DEVICE: "10m" });
    expect(simulatorEnvLayer(poolConfig(["x"]), sim, { TOUCHSTONE_WAIT_DEVICE: "3m" })).not.toHaveProperty("TOUCHSTONE_WAIT_DEVICE");
    expect(simulatorEnvLayer(poolConfig(["x"], (c) => (c.build.env = { TOUCHSTONE_WAIT_DEVICE: "3m" })), sim, {})).not.toHaveProperty("TOUCHSTONE_WAIT_DEVICE");
    expect(simulatorEnvLayer(poolConfig(["x"], (c) => (c.exercise.ios.simulatorEnv = "MY_SIM")), sim, {})).toMatchObject({ MY_SIM: "iPhone 16e" });
  });
});

describe("A15 — iosGuidance names the reserved simulator", () => {
  const sim = { name: "iPhone 16e", udid: U_16E };
  it("both branches carry name + UDID + 'use no other' and drop the pick-a-simulator line", () => {
    const withCli = poolConfig(["iPhone 16e"]);
    const raw = poolConfig(["iPhone 16e"], (c) => (c.exercise.ios.cli = ""));
    for (const c of [withCli, raw]) {
      const g = iosGuidance(c, undefined, () => true, sim);
      expect(g).toContain("iPhone 16e");
      expect(g).toContain(U_16E);
      expect(g).toContain("use no other");
      expect(g).not.toContain("pick an available iPhone simulator");
      expect(g).not.toContain("(pick an available simulator)");
    }
  });
  it("no reservation: identical to a static config without a pool", () => {
    for (const cli of ["xcodebuildmcp", ""]) {
      const a = defaultConfig();
      a.exercise.ios.cli = cli;
      a.exercise.ios.simulator = "iPhone 15";
      const b = { ...a, exercise: { ...a.exercise, ios: { cli, scheme: "", simulator: "iPhone 15", platform: "ios" as const } } };
      expect(iosGuidance(a, undefined, () => true)).toBe(iosGuidance(b, undefined, () => true));
      expect(iosGuidance(a, undefined, () => true)).not.toContain("use no other");
    }
  });
});

describe("A7 — pid reuse", () => {
  const sim = { name: "iPhone 16e", udid: U_16E };
  it("a live pid with a different start identity is taken over; a matching one is not", async () => {
    const file = writeRecord(U_16E, { pid: 2000, startId: "OLD", token: "t-old" });
    const got = tryReserve(sim, {}, deps({ startIdentity: (p) => (p === 2000 ? "NEW" : "S") }));
    expect(got.ok).toBe(true);
    expect(readToken(file)).not.toBe("t-old");

    fs.unlinkSync(file);
    writeRecord(U_16E, { pid: 2000, startId: "OLD", token: "t-old" });
    const ck = clock();
    const e = await acquireSimulator([sim], {}, deps({ startIdentity: (p) => (p === 2000 ? "OLD" : "S"), now: ck.now, sleep: ck.sleep, maxWaitMs: 10_000 })).catch(
      (x: unknown) => x as SimulatorPoolError
    );
    expect((e as SimulatorPoolError).code).toBe("unavailable");
    expect(readToken(file)).toBe("t-old");
  });
});

describe("A8 — never delete what we don't own", () => {
  const sim = { name: "iPhone 16e", udid: U_16E };
  it("A releasing after B took over leaves B's file", async () => {
    const a = await acquireSimulator([sim], {}, deps({ pid: 1000 }));
    const file = path.join(dir, `${U_16E}.json`);
    const b = tryReserve(sim, {}, deps({ pid: 3000, isAlive: (p) => p !== 1000 }));
    expect(b.ok).toBe(true);
    const bToken = (b as { token: string }).token;
    expect(a.release()).toBe(false);
    expect(readToken(file)).toBe(bToken);
  });

  it("a symlink, an unparseable file and another uid's file are held by unknown and never deleted", async () => {
    const file = path.join(dir, `${U_16E}.json`);
    const target = path.join(dir, "elsewhere");
    fs.writeFileSync(target, "x");
    const cases: Array<[() => void, SimulatorPoolDeps, RegExp]> = [
      [() => fs.symlinkSync(target, file), {}, /symlink/],
      [() => fs.writeFileSync(file, "garbage"), {}, /not a Sparra record/],
      [
        () => writeRecord(U_16E, { pid: 4, token: "t" }),
        { isAlive: () => false, lstat: (p) => { const s = fs.lstatSync(p); return p.endsWith(".json") ? { uid: 4242, isFile: () => s.isFile(), isSymbolicLink: () => s.isSymbolicLink() } : s; } },
        /uid 4242/,
      ],
    ];
    for (const [make, over, why] of cases) {
      make();
      const e = await acquireSimulator([sim], {}, deps({ maxWaitMs: 0, isAlive: () => false, ...over })).catch((x: unknown) => x as SimulatorPoolError);
      expect((e as SimulatorPoolError).unavailable!.holders[0]!.unknown).toMatch(why);
      expect(fs.lstatSync(file)).toBeTruthy();
      fs.unlinkSync(file);
    }
  });
});

describe("A9 — release ordering on the shared dispatcher", () => {
  it("the procGroup cleanup runs before the reservation release, on a signal and on exit", () => {
    const listeners = new Map<string, Array<(...a: unknown[]) => void>>();
    const fake: ProcessLike = {
      pid: 1,
      on: (ev, fn) => listeners.set(ev, [...(listeners.get(ev) ?? []), fn]),
      removeListener: () => undefined,
      listenerCount: () => 2,
      kill: () => undefined,
    };
    const order: string[] = [];
    installGroupExitCleanup(fake, () => order.push("groups"));
    installSimulatorReleaseOnExit(fake, () => order.push("release"));
    for (const fn of listeners.get("SIGTERM") ?? []) fn();
    expect(order).toEqual(["groups", "release"]);
    order.length = 0;
    for (const fn of listeners.get("exit") ?? []) fn();
    expect(order).toEqual(["groups", "release"]);
  });
});

describe("A10 — the wait", () => {
  const A = { name: "iPhone 16e", udid: U_16E };
  const B = { name: "iPad Air", udid: U_AIR };
  it("takes the first one freed, logs both holders, and reports the injected wait", async () => {
    writeRecord(U_16E, { pid: 2001, token: "a", role: "evaluator", repo: "/r1" });
    const fileB = writeRecord(U_AIR, { pid: 2002, token: "b", role: "generator", repo: "/r2" });
    const logs: string[] = [];
    const ck = clock((t) => t >= 6000 && fs.existsSync(fileB) && fs.unlinkSync(fileB));
    const got = await acquireSimulator([A, B], { role: "generator" }, deps({ now: ck.now, sleep: ck.sleep, log: (m) => logs.push(m), startIdentity: () => undefined }));
    expect(got.udid).toBe(U_AIR);
    expect(got.waitSeconds).toBe(6);
    expect(logs.join("\n")).toContain("pid 2001");
    expect(logs.join("\n")).toContain("pid 2002");
    got.release();
    expect(fs.existsSync(fileB)).toBe(false);
  });

  it("an aborted signal ends the wait with no reservation", async () => {
    writeRecord(U_16E, { pid: 2001, token: "a" });
    const ac = new AbortController();
    const e = await acquireSimulator([A], {}, deps({ signal: ac.signal, sleep: async () => ac.abort() })).catch((x: unknown) => x as SimulatorPoolError);
    expect((e as SimulatorPoolError).code).toBe("aborted");
    expect(fs.readdirSync(dir).filter((n) => n.endsWith(".json"))).toEqual([`${U_16E}.json`]);
    expect(readToken(path.join(dir, `${U_16E}.json`))).toBe("a");
  });

  it("expiry names the holders", async () => {
    writeRecord(U_16E, { pid: 2001, token: "a" });
    const ck = clock();
    const e = await acquireSimulator([A], {}, deps({ now: ck.now, sleep: ck.sleep, maxWaitMs: 60_000 })).catch((x: unknown) => x as SimulatorPoolError);
    expect((e as SimulatorPoolError).code).toBe("unavailable");
    expect((e as SimulatorPoolError).unavailable).toMatchObject({ waitedSeconds: 60, holders: [{ udid: U_16E, pid: 2001 }] });
    expect((e as SimulatorPoolError).message).toContain("pid 2001");
  });
});

describe("A20 — the reservation dir", () => {
  it("vitest points it at a temp dir; the default is the override, else under $HOME", () => {
    expect(process.env[SIMULATOR_RESERVATIONS_DIR_ENV]).toBeTruthy();
    expect(process.env[SIMULATOR_RESERVATIONS_DIR_ENV]!.startsWith(os.tmpdir()) || process.env[SIMULATOR_RESERVATIONS_DIR_ENV]!.includes("sparra-trust-test-")).toBe(true);
    expect(defaultReservationsDir({ [SIMULATOR_RESERVATIONS_DIR_ENV]: "/x/y" }, "/home/u")).toBe("/x/y");
    const d = defaultReservationsDir({}, "/home/u");
    expect(d.startsWith("/home/u/")).toBe(true);
    expect(d.startsWith(process.cwd())).toBe(false);
  });
});
