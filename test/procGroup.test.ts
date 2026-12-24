import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import {
  endAllGroupsSync,
  endGroup,
  groupSpawnOptions,
  installGroupExitCleanup,
  isRegisteredGroup,
  ownPgid,
  refuseGroupReason,
  registerGroup,
  registeredGroups,
  resetGroupsForTests,
  signalGroup,
  spawnGroup,
  type KillFn,
} from "../src/util/procGroup.ts";
import { installScratchExitCleanup, type ProcessLike } from "../src/util/scratch.ts";
import { describeRealBin } from "./helpers/judgeEnv.ts";

const posix = process.platform !== "win32";
const describePosix = posix ? describe : describe.skip;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitDead(pid: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !alive(pid);
}

afterEach(() => {
  resetGroupsForTests();
  vi.useRealTimers();
});

describe("procGroup guards — never signal a group Sparra did not create", () => {
  it("refuses 0, 1, -5, NaN, our own pid and an unregistered pid without calling kill", () => {
    const kill = vi.fn<KillFn>();
    for (const bad of [0, 1, -5, Number.NaN, process.pid]) {
      expect(refuseGroupReason(bad), String(bad)).not.toBeNull();
      expect(registerGroup(bad, { kill }), String(bad)).toBe(false);
      expect(signalGroup(bad, "SIGTERM", { kill }), String(bad)).toBe(false);
    }
    expect(signalGroup(424242, "SIGTERM", { kill })).toBe(false); // positive but never registered
    expect(kill).not.toHaveBeenCalled();
    expect(registeredGroups()).toEqual([]);
  });

  it("refuses our own process GROUP, which is not our pid when a shell or wrapper leads it", () => {
    const kill = vi.fn<KillFn>();
    const deps = { kill, selfPid: 500, selfPgid: 424240 };
    expect(refuseGroupReason(424240, 500, 424240)).toBe("our own process group");
    expect(registerGroup(424240, deps)).toBe(false);
    // Even a pgid registered before it was known to be ours is refused at signal time.
    expect(registerGroup(424240, { kill, selfPgid: null })).toBe(true);
    expect(signalGroup(424240, "SIGKILL", deps)).toBe(false);
    expect(kill).not.toHaveBeenCalled();
    // Lookup unavailable: the other refusals still hold, a plausible child group is still accepted.
    expect(refuseGroupReason(424241, 500, null)).toBeNull();
  });

  it.skipIf(!posix || spawnSync("ps", ["-p", String(process.pid)]).status !== 0)("the real lookup finds our own group and refuses it", () => {
    const own = ownPgid();
    expect(own).toBeGreaterThan(1);
    expect(() => process.kill(-own!, 0)).not.toThrow(); // a live group (signal 0 delivers nothing)
    expect(registerGroup(own!)).toBe(false);
  });

  it("a registered pgid is signalled as -pgid", () => {
    const kill = vi.fn<KillFn>();
    expect(registerGroup(424242, { kill })).toBe(true);
    expect(signalGroup(424242, "SIGTERM", { kill })).toBe(true);
    expect(kill).toHaveBeenCalledWith(-424242, "SIGTERM");
  });

  it("an ESRCH from kill reads as 'not delivered', never a throw", () => {
    const kill: KillFn = () => {
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    };
    registerGroup(424243);
    expect(signalGroup(424243, 0, { kill })).toBe(false);
  });

  it("group spawn options are detached on POSIX only", () => {
    expect(groupSpawnOptions({ cwd: "/x" }, "darwin")).toEqual({ cwd: "/x", detached: true });
    expect(groupSpawnOptions({ cwd: "/x" }, "linux")).toEqual({ cwd: "/x", detached: true });
    expect(groupSpawnOptions({ cwd: "/x" }, "win32")).toEqual({ cwd: "/x" });
  });

  it("spawnGroup registers the child's pid as its group (and never on win32)", () => {
    const fake = vi.fn(() => Object.assign(new EventEmitter(), { pid: 515151 })) as unknown as typeof spawn;
    spawnGroup(fake, "x", [], {}, { platform: "darwin" });
    expect(isRegisteredGroup(515151)).toBe(true);
    resetGroupsForTests();
    spawnGroup(fake, "x", [], {}, { platform: "win32" });
    expect(isRegisteredGroup(515151)).toBe(false);
  });
});

describe("endGroup escalation — SIGTERM, grace, SIGKILL (fake clock + kill)", () => {
  it("SIGTERMs -pgid, waits the grace, then SIGKILLs and unregisters", async () => {
    vi.useFakeTimers();
    const kill = vi.fn<KillFn>(); // never throws → the group stays "alive" through the grace
    registerGroup(777001, { kill });
    const done = endGroup(777001, { kill, graceMs: 2_000 });
    expect(kill.mock.calls[0]).toEqual([-777001, "SIGTERM"]);
    await vi.advanceTimersByTimeAsync(1_900);
    expect(kill.mock.calls.some((c) => c[1] === "SIGKILL")).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await done;
    const sigs = kill.mock.calls.map((c) => c[1]).filter((s) => s !== 0);
    expect(sigs).toEqual(["SIGTERM", "SIGKILL"]);
    expect(kill.mock.calls.every((c) => c[0] === -777001)).toBe(true);
    expect(isRegisteredGroup(777001)).toBe(false);
  });

  it("a group that empties during the grace is not SIGKILLed", async () => {
    vi.useFakeTimers();
    let gone = false;
    const kill = vi.fn<KillFn>((_pid, sig) => {
      if (sig === 0 && gone) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      if (sig === "SIGTERM") gone = true;
    });
    registerGroup(777002, { kill });
    const done = endGroup(777002, { kill, graceMs: 2_000 });
    await vi.advanceTimersByTimeAsync(2_100);
    await done;
    expect(kill.mock.calls.some((c) => c[1] === "SIGKILL")).toBe(false);
    expect(isRegisteredGroup(777002)).toBe(false);
  });

  it("endAllGroupsSync ends every registered group and empties the registry", () => {
    const kill = vi.fn<KillFn>();
    registerGroup(777003, { kill });
    registerGroup(777004, { kill });
    const ended = endAllGroupsSync({ kill, graceMs: 50, sleepSync: () => {} });
    expect(ended.sort()).toEqual([777003, 777004]);
    expect(kill).toHaveBeenCalledWith(-777003, "SIGTERM");
    expect(kill).toHaveBeenCalledWith(-777004, "SIGKILL");
    expect(registeredGroups()).toEqual([]);
  });
});

describe("parent death — group teardown and scratch cleanup share one signal dispatcher", () => {
  function fakeProc() {
    const ee = new EventEmitter();
    const kills: string[] = [];
    const proc = Object.assign(ee, { pid: 4242, kill: (_pid: number, sig?: string) => kills.push(String(sig)) }) as unknown as ProcessLike;
    return { proc, ee, kills };
  }

  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    it(`${sig}: both cleanups run (groups first) and the signal is re-raised exactly once`, () => {
      const { proc, ee, kills } = fakeProc();
      const order: string[] = [];
      installScratchExitCleanup(proc, () => order.push("scratch"));
      installGroupExitCleanup(proc, () => order.push("groups"));
      expect(ee.listenerCount(sig)).toBe(1); // ONE handler, not one per cleanup
      ee.emit(sig);
      expect(order).toEqual(["groups", "scratch"]);
      expect(kills).toEqual([sig]);
    });
  }

  it("an unrelated listener still suppresses the re-raise (both cleanups still run)", () => {
    const { proc, ee, kills } = fakeProc();
    let ran = 0;
    ee.on("SIGTERM", () => {});
    installGroupExitCleanup(proc, () => ran++);
    installScratchExitCleanup(proc, () => ran++);
    ee.emit("SIGTERM");
    expect(ran).toBe(2);
    expect(kills).toEqual([]);
  });

  it("a throwing cleanup does not stop the other or the re-raise", () => {
    const { proc, ee, kills } = fakeProc();
    let scratch = 0;
    installGroupExitCleanup(proc, () => {
      throw new Error("boom");
    });
    installScratchExitCleanup(proc, () => scratch++);
    ee.emit("SIGHUP");
    expect(scratch).toBe(1);
    expect(kills).toEqual(["SIGHUP"]);
  });
});

describePosix("procGroup — real processes (POSIX)", () => {
  it("endGroup reaches a grandchild the direct child left behind", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-real-"));
    const pidFile = path.join(dir, "gc.pid");
    // The child backgrounds a sleeping grandchild, records its pid, and stays in the foreground.
    const child = spawnGroup(spawn, "/bin/sh", ["-c", `sleep 30 & echo $! > "${pidFile}"; wait`], { stdio: "ignore" });
    const pgid = child.pid!;
    for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 20));
    const gc = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(alive(gc)).toBe(true);
    await endGroup(pgid, { graceMs: 1_000 });
    expect(await waitDead(gc, 2_000)).toBe(true);
    expect(isRegisteredGroup(pgid)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 15_000);
});

describeRealBin("parent death — a real Sparra-like process killed by a signal (POSIX, tsx)", () => {
  const procGroupMod = path.resolve("src/util/procGroup.ts");
  const scratchMod = path.resolve("src/util/scratch.ts");

  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    it.skipIf(!posix)(`${sig}: the process dies by it, its gate grandchild dies, its scratch is deleted`, async () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "pg-death-"));
      const script = path.join(base, "child.ts");
      fs.writeFileSync(
        script,
        [
          `import { spawn } from "node:child_process";`,
          `import fs from "node:fs";`,
          `import { spawnGroup } from ${JSON.stringify(procGroupMod)};`,
          `import { createScratch } from ${JSON.stringify(scratchMod)};`,
          `const d = createScratch(${JSON.stringify(base)});`,
          `const pidFile = d + "/gc.pid";`,
          `spawnGroup(spawn, "/bin/sh", ["-c", 'sleep 30 & echo $! > "' + pidFile + '"; wait'], { stdio: "ignore" });`,
          `const t = setInterval(() => { if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim()) { clearInterval(t); process.stdout.write(d + " " + fs.readFileSync(pidFile, "utf8").trim() + "\\n"); } }, 20);`,
          `setInterval(() => {}, 1000);`,
        ].join("\n")
      );
      const child = spawn(process.execPath, ["--import", "tsx", script], { stdio: ["ignore", "pipe", "inherit"] });
      let gc = 0;
      try {
        const line = await new Promise<string>((resolve, reject) => {
          let buf = "";
          const t = setTimeout(() => reject(new Error("child never reported")), 15_000);
          child.stdout!.on("data", (b: Buffer) => {
            buf += b.toString();
            if (buf.includes("\n")) {
              clearTimeout(t);
              resolve(buf.trim());
            }
          });
        });
        const [scratchDir, gcPid] = line.split(" ");
        gc = Number(gcPid);
        expect(fs.existsSync(scratchDir!)).toBe(true);
        expect(alive(gc)).toBe(true);
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
          child.on("exit", (code, signal) => r({ code, signal }))
        );
        child.kill(sig);
        const { code, signal } = await exited;
        const n = os.constants.signals[sig];
        // Under tsx the preflight's hidden handler turns the re-raise into exit(128+n).
        expect(signal === sig || code === 128 + n).toBe(true);
        expect(await waitDead(gc, 2_000)).toBe(true);
        expect(fs.existsSync(scratchDir!)).toBe(false);
      } finally {
        if (gc && alive(gc)) process.kill(gc, "SIGKILL");
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        fs.rmSync(base, { recursive: true, force: true });
      }
    }, 30_000);
  }
});
