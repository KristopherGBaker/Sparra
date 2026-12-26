import { describe, it, expect, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireGateSlot,
  defaultGateSlotDir,
  gateSlotApplies,
  gateSlotEnv,
  gateSlotExpiredNote,
  resetGateSlotForTests,
  withGateSlot,
  GATE_SLOT_DIR_ENV,
  GATE_SLOT_HELD_ENV,
  GATE_SLOT_LONG_WAIT_LOG_MS,
  GATE_SLOT_POLL_MS,
  GATE_SLOT_WAIT_MAX_MS,
  type GateSlotDeps,
} from "../src/build/gateSlot.ts";
import { acquireSimulator, resetSimulatorPoolForTests, SIMULATOR_WAIT_MAX_MS } from "../src/build/simulatorPool.ts";
import { defaultConfig } from "../src/config.ts";
import { stringProcessEnv } from "../src/build/env.ts";

/**
 * The machine-wide gate slot (src/build/gateSlot.ts) with injected clock, sleep, liveness and dir —
 * no real wait, no model, no subprocess. Real-process proofs live in gateSlotProcs.test.ts.
 */

const HOST = os.hostname();
const ME = 710_001;
const OTHER = 710_002;
const FOREIGN = 999_991;

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "sparra-gateslot-"));
const slotFile = (dir: string) => path.join(dir, "slot.json");
const on = () => {
  const c = defaultConfig();
  c.build.serialGates = true;
  return c;
};

/** A shared fake clock: `sleep` advances it, then yields so concurrent loops interleave. */
function fakeClock(onSleep?: (t: number) => void) {
  const clock = { t: 0, sleeps: 0 };
  return {
    clock,
    now: () => clock.t,
    sleep: async (ms: number) => {
      clock.t += ms;
      clock.sleeps++;
      onSleep?.(clock.t);
      await new Promise((r) => setImmediate(r));
    },
  };
}

function deps(dir: string, over: Partial<GateSlotDeps> = {}): GateSlotDeps {
  const c = fakeClock();
  return {
    dir,
    pid: ME,
    host: HOST,
    isAlive: (pid) => pid !== 4,
    startIdentity: () => "start-1",
    now: c.now,
    sleep: c.sleep,
    env: {},
    log: () => {},
    warn: () => {},
    ...over,
  };
}

function plantForeign(dir: string, pid = FOREIGN, token = "foreign-token"): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const body = JSON.stringify({ v: 1, kind: "gate-slot", pid, host: HOST, startId: "start-1", token, createdAt: "t" });
  fs.writeFileSync(slotFile(dir), body);
  return body;
}

beforeEach(() => resetGateSlotForTests());

describe("gate slot — constants, config view, env", () => {
  it("A5/A6: the bounds are the named values, and the slot bound is shorter than the simulator wait", () => {
    expect(GATE_SLOT_WAIT_MAX_MS).toBe(600_000);
    expect(GATE_SLOT_WAIT_MAX_MS).toBeLessThan(SIMULATOR_WAIT_MAX_MS);
    expect(GATE_SLOT_LONG_WAIT_LOG_MS).toBe(30_000);
    expect(GATE_SLOT_POLL_MS).toBe(1_000);
  });

  it("A1: off by default — withGateSlot runs the command and creates, reads and waits for nothing", async () => {
    const c = defaultConfig();
    expect(c.build.serialGates).toBe(false);
    expect(gateSlotApplies(c)).toBe(false);
    const envDir = process.env[GATE_SLOT_DIR_ENV]!;
    expect(envDir).toBeTruthy();
    const dir = path.join(tmpDir(), "never");
    let slept = 0;
    const r = await withGateSlot(c, async (s) => (expect(s).toBeUndefined(), 7), { ...deps(dir), sleep: async () => void slept++ });
    expect(r).toEqual({ value: 7 });
    expect(slept).toBe(0);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(envDir)).toBe(false);
  });

  it("A1/A10: gateSlotEnv — off returns the env itself; on adds the marker over the inherited env, never dropping it", () => {
    const env = { CI: "1" };
    expect(gateSlotEnv(defaultConfig(), env)).toBe(env);
    expect(gateSlotEnv(defaultConfig(), undefined)).toBeUndefined();
    process.env.SPARRA_GATESLOT_SENTINEL = "here";
    try {
      const inherited = gateSlotEnv(on(), undefined)!;
      expect(inherited[GATE_SLOT_HELD_ENV]).toBe("1");
      expect(inherited.PATH).toBe(process.env.PATH);
      expect(inherited.SPARRA_GATESLOT_SENTINEL).toBe("here");
      expect(inherited).toEqual({ ...stringProcessEnv(), [GATE_SLOT_HELD_ENV]: "1" });
      expect(gateSlotEnv(on(), { ...stringProcessEnv(), CI: "1" })).toMatchObject({ CI: "1", PATH: process.env.PATH, [GATE_SLOT_HELD_ENV]: "1" });
    } finally {
      delete process.env.SPARRA_GATESLOT_SENTINEL;
    }
  });

  it("the dir: the env override, else $XDG_STATE_HOME or ~/.local/state + /sparra/gate-slot", () => {
    expect(defaultGateSlotDir({ [GATE_SLOT_DIR_ENV]: "/x/slot" })).toBe("/x/slot");
    expect(defaultGateSlotDir({ XDG_STATE_HOME: "/state" }, "/home/u")).toBe(path.join("/state", "sparra", "gate-slot"));
    expect(defaultGateSlotDir({}, "/home/u")).toBe(path.join("/home/u", ".local", "state", "sparra", "gate-slot"));
    expect(defaultGateSlotDir({ XDG_STATE_HOME: "relative" }, "/home/u")).toBe(path.join("/home/u", ".local", "state", "sparra", "gate-slot"));
  });
});

describe("gate slot — acquire, release, takeover", () => {
  it("A2/A9: holds slot.json with a fresh token while the command runs; gone after a normal return and after a throw", async () => {
    const dir = tmpDir();
    const tokens: string[] = [];
    await withGateSlot(on(), async (s) => {
      expect(s).toEqual({ waitSeconds: 0 });
      const rec = JSON.parse(fs.readFileSync(slotFile(dir), "utf8"));
      expect(rec).toMatchObject({ v: 1, kind: "gate-slot", pid: ME, host: HOST, startId: "start-1" });
      tokens.push(rec.token);
    }, deps(dir));
    expect(fs.existsSync(slotFile(dir))).toBe(false);
    await expect(
      withGateSlot(on(), async () => {
        tokens.push(JSON.parse(fs.readFileSync(slotFile(dir), "utf8")).token);
        throw new Error("boom");
      }, deps(dir))
    ).rejects.toThrow("boom");
    expect(fs.existsSync(slotFile(dir))).toBe(false);
    expect(tokens[0]).not.toBe(tokens[1]);
    expect(fs.readdirSync(dir)).toEqual([]); // no ticket or temp litter either
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("release is token-checked: a slot file that changed hands is never removed", async () => {
    const dir = tmpDir();
    const lease = await acquireGateSlot(deps(dir));
    const body = plantForeign(dir); // someone replaced it (never happens with a live owner; proves the check)
    expect(lease.release()).toBe(false);
    expect(fs.readFileSync(slotFile(dir), "utf8")).toBe(body);
  });

  it("a dead owner's slot is taken over at once (pid gone), and so is a live pid with another start identity", async () => {
    const dir = tmpDir();
    plantForeign(dir, 4); // isAlive(4) === false
    const a = await acquireGateSlot(deps(dir));
    expect(a.result).toEqual({ waitSeconds: 0 });
    expect(JSON.parse(fs.readFileSync(slotFile(dir), "utf8")).pid).toBe(ME);
    a.release();
    plantForeign(dir, FOREIGN, "second-token"); // tokens are random: a reap marker is never reused
    const b = await acquireGateSlot(deps(dir, { startIdentity: (pid) => (pid === FOREIGN ? "start-2" : "start-1") }));
    expect(b.result).toEqual({ waitSeconds: 0 });
    expect(JSON.parse(fs.readFileSync(slotFile(dir), "utf8")).pid).toBe(ME);
    b.release();
    expect(fs.readdirSync(dir).filter((n) => n.endsWith(".json"))).toEqual([]);
  });

  it("A10: with the nesting marker in the env, acquire returns at once with waitSeconds 0 and leaves a held slot byte-identical", async () => {
    const dir = tmpDir();
    const body = plantForeign(dir);
    const before = fs.statSync(slotFile(dir));
    let slept = 0;
    const lease = await acquireGateSlot(deps(dir, { env: { [GATE_SLOT_HELD_ENV]: "1" }, sleep: async () => void slept++ }));
    expect(lease.result).toEqual({ waitSeconds: 0 });
    expect(slept).toBe(0);
    expect(lease.release()).toBe(false);
    expect(fs.readFileSync(slotFile(dir), "utf8")).toBe(body);
    expect(fs.statSync(slotFile(dir)).mtimeMs).toBe(before.mtimeMs);
    expect(fs.readdirSync(dir)).toEqual(["slot.json"]); // no ticket filed
    // …and with the marker no dir is even created.
    const fresh = path.join(tmpDir(), "absent");
    await acquireGateSlot(deps(fresh, { env: { [GATE_SLOT_HELD_ENV]: "1" } }));
    expect(fs.existsSync(fresh)).toBe(false);
  });
});

describe("gate slot — the bounded wait", () => {
  it("A5: a live foreign holder → after maxWaitMs the gate runs anyway, with one warning naming pid/host; the file stays", async () => {
    const dir = tmpDir();
    const body = plantForeign(dir);
    const warns: string[] = [];
    let ran = false;
    const r = await withGateSlot(on(), async (s) => {
      ran = true;
      expect(s?.expired).toBe(true);
      return 0;
    }, deps(dir, { maxWaitMs: 5_000, warn: (m) => warns.push(m) }));
    expect(ran).toBe(true);
    expect(r.slot).toEqual({ waitSeconds: 5, expired: true, holder: { pid: FOREIGN, host: HOST } });
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain(`pid ${FOREIGN} on ${HOST}`);
    expect(fs.readFileSync(slotFile(dir), "utf8")).toBe(body);
    expect(fs.readdirSync(dir)).toEqual(["slot.json"]); // our ticket is gone
    expect(gateSlotExpiredNote("gate 1", r.slot!)).toBe(`serialGates: the gate slot was not free after 5s (held by pid ${FOREIGN} on ${HOST}) — gate 1 ran without it`);
  });

  it("A5: a symlink or a garbage file holds the slot as 'unknown' — never deleted, the gate runs after the bound", async () => {
    for (const kind of ["symlink", "garbage"] as const) {
      const dir = tmpDir();
      const target = path.join(dir, "elsewhere");
      if (kind === "symlink") {
        fs.writeFileSync(target, "x");
        fs.symlinkSync(target, slotFile(dir));
      } else fs.writeFileSync(slotFile(dir), "not json");
      const r = await withGateSlot(on(), async () => 1, deps(dir, { maxWaitMs: 3_000 }));
      expect(r.value).toBe(1);
      expect(r.slot?.expired).toBe(true);
      expect(r.slot?.holder?.unknown).toMatch(kind === "symlink" ? /symlink/ : /not a Sparra record/);
      expect(gateSlotExpiredNote("gate 1", r.slot!)).toContain("held by unknown");
      expect(fs.lstatSync(slotFile(dir)).isSymbolicLink()).toBe(kind === "symlink");
      if (kind === "garbage") expect(fs.readFileSync(slotFile(dir), "utf8")).toBe("not json");
    }
  });

  it("an unusable slot dir (a symlink) never fails the gate: it runs at once with an 'unknown' holder", async () => {
    const real = tmpDir();
    const link = path.join(tmpDir(), "link");
    fs.symlinkSync(real, link);
    const warns: string[] = [];
    const r = await withGateSlot(on(), async () => "ran", deps(link, { warn: (m) => warns.push(m) }));
    expect(r.value).toBe("ran");
    expect(r.slot).toMatchObject({ waitSeconds: 0, expired: true });
    expect(r.slot?.holder?.unknown).toMatch(/not a real directory/);
    expect(warns).toHaveLength(1);
    expect(fs.readdirSync(real)).toEqual([]);
  });

  it("a slot dir removed mid-wait never fails the gate: it runs without the slot, with one warning", async () => {
    const dir = tmpDir();
    plantForeign(dir);
    const c = fakeClock((t) => {
      if (t >= 3 * GATE_SLOT_POLL_MS) fs.rmSync(dir, { recursive: true, force: true });
    });
    const warns: string[] = [];
    const r = await withGateSlot(on(), async () => "ran", deps(dir, { now: c.now, sleep: c.sleep, warn: (m) => warns.push(m) }));
    expect(r.value).toBe("ran");
    expect(r.slot).toMatchObject({ waitSeconds: 3, expired: true });
    expect(r.slot?.holder?.unknown).toMatch(/ENOENT/);
    expect(warns).toHaveLength(1);
  });

  it("A6: a wait spanning ≥5 polls past the long-wait mark logs exactly one waiting line", async () => {
    const dir = tmpDir();
    plantForeign(dir);
    const polls = GATE_SLOT_LONG_WAIT_LOG_MS / GATE_SLOT_POLL_MS + 10; // 10 polls past the mark
    const c = fakeClock((t) => {
      if (t >= polls * GATE_SLOT_POLL_MS) fs.rmSync(slotFile(dir), { force: true }); // the holder releases
    });
    const logs: string[] = [];
    const r = await withGateSlot(on(), async () => 0, deps(dir, { now: c.now, sleep: c.sleep, log: (m) => logs.push(m) }));
    expect(c.clock.sleeps).toBeGreaterThanOrEqual(GATE_SLOT_LONG_WAIT_LOG_MS / GATE_SLOT_POLL_MS + 5);
    expect(r.slot).toEqual({ waitSeconds: polls });
    expect(logs.filter((l) => /waiting/.test(l))).toHaveLength(1);
    expect(logs[0]).toContain(`pid ${FOREIGN} on ${HOST}`);
    expect(logs[0]).toContain("10 min");
  });

  it("A4: the wait is reported in whole seconds and onWaiting fires once per acquire", async () => {
    const dir = tmpDir();
    plantForeign(dir);
    const c = fakeClock((t) => {
      if (t >= 7_000) fs.rmSync(slotFile(dir), { force: true });
    });
    const seen: unknown[] = [];
    const r = await withGateSlot(on(), async () => 0, deps(dir, { now: c.now, sleep: c.sleep, onWaiting: (h) => seen.push(h) }));
    expect(r.slot).toEqual({ waitSeconds: 7 });
    expect(seen).toEqual([{ pid: FOREIGN, host: HOST }]);
  });
});

describe("gate slot — fairness", () => {
  it("A3: a releasing holder that asks again queues behind the gate already waiting", async () => {
    const dir = tmpDir();
    const order: string[] = [];
    let bWaiting!: () => void;
    const bIsWaiting = new Promise<void>((r) => (bWaiting = r));
    const real = { now: Date.now, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 2))) };
    const a = deps(dir, { ...real, pid: ME, pollMs: 2 });
    const b = deps(dir, { ...real, pid: OTHER, pollMs: 2, onWaiting: () => bWaiting() });
    const A = (async () => {
      await withGateSlot(on(), async () => {
        order.push("A0");
        await bIsWaiting;
      }, a);
      await withGateSlot(on(), async () => void order.push("A1"), a);
    })();
    const B = withGateSlot(on(), async () => void order.push("B0"), b);
    await Promise.all([A, B]);
    expect(order).toEqual(["A0", "B0", "A1"]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("a dead waiter's ticket is removed and never blocks the queue; a foreign ticket-shaped file is ignored and kept", async () => {
    const dir = tmpDir();
    fs.mkdirSync(dir, { recursive: true });
    const deadTicket = `wait-0000000000000000-${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.json`;
    fs.writeFileSync(path.join(dir, deadTicket), JSON.stringify({ v: 1, kind: "gate-wait", pid: 4, host: HOST, token: `${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`, createdAt: "t" }));
    const foreignTicket = `wait-0000000000000000-${"1".repeat(8)}-0000-4000-8000-${"1".repeat(12)}.json`;
    fs.writeFileSync(path.join(dir, foreignTicket), "garbage");
    let slept = 0;
    const r = await withGateSlot(on(), async () => 0, deps(dir, { sleep: async () => void slept++ }));
    expect(r.slot).toEqual({ waitSeconds: 0 });
    expect(slept).toBe(0);
    expect(fs.readdirSync(dir)).toEqual([foreignTicket]);
  });
});

describe("gate slot — no deadlock with simulator reservations (A11)", () => {
  it("run A holds a simulator and waits for the slot; the slot holder's nested child waits for A's simulator — A's gate runs by the bound, then the child gets it", async () => {
    resetSimulatorPoolForTests();
    const slotDir = tmpDir();
    const simDir = tmpDir();
    plantForeign(slotDir, OTHER); // the slot holder H: live, its nested child is the second waiter below
    const c = fakeClock();
    const sim = { name: "iPhone 16e", udid: "CCCCCCCC-0000-4000-8000-000000000003" };
    const simDeps = (pid: number) => ({ dir: simDir, pid, host: HOST, isAlive: () => true, startIdentity: () => "start-1", now: c.now, sleep: c.sleep, log: () => {} });

    const simA = await acquireSimulator([sim], { role: "evaluator" }, simDeps(ME));
    const start = c.now();
    let gateRanAt = -1;
    const runA = (async () => {
      await withGateSlot(on(), async () => {
        gateRanAt = c.now();
      }, deps(slotDir, { now: c.now, sleep: c.sleep }));
      simA.release();
    })();
    // H's nested child (its own process) wants the same simulator while H still holds the slot.
    const child = acquireSimulator([sim], { role: "generator" }, simDeps(OTHER + 1));
    await runA;
    const got = await child;
    expect(gateRanAt).toBeGreaterThanOrEqual(0);
    expect(gateRanAt - start).toBeLessThanOrEqual(GATE_SLOT_WAIT_MAX_MS + GATE_SLOT_POLL_MS);
    expect(got.udid).toBe(sim.udid);
    expect(got.waitSeconds * 1000).toBeLessThan(SIMULATOR_WAIT_MAX_MS);
    got.release();
    // Nothing in the gate slot ever reserves a simulator.
    const src = fs.readFileSync(new URL("../src/build/gateSlot.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/simulatorPool|acquireSimulator|reserveRunSimulator/);
  });
});
