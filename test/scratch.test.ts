import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import {
  checkDiskSpace,
  classifyScratch,
  cleanupOwnedScratchSync,
  createScratch,
  installScratchExitCleanup,
  isOwnedScratch,
  releaseScratch,
  scanScratch,
  startupScratchSweep,
  sweepOrphanScratch,
  SCRATCH_DIR_ENV,
  SCRATCH_OWNER_FILE,
  SCRATCH_SUBDIRS,
  type ProcessLike,
} from "../src/util/scratch.ts";
import { allowScratchRm } from "../src/sdk/scoping.ts";
import { runSession, registerBackend, type AgentRequest, type AgentResult } from "../src/sdk/session.ts";
import { createSandboxSessionEnv } from "../src/build/judgeScratch.ts";
import { defaultConfig } from "../src/config.ts";
import { cmdGc } from "../src/phases/gc.ts";
import { pruneMergedUnitWorktrees } from "../src/build/unitWorktree.ts";
import { itRealBin } from "./helpers/judgeEnv.ts";

let base: string;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-scratchtest-"));
});
afterEach(() => {
  delete process.env.SPARRA_KEEP_SCRATCH;
  fs.rmSync(base, { recursive: true, force: true });
});

const OK: AgentResult = { ok: true, resultText: "done", sessionId: "s", costUsd: 0, usage: {}, numTurns: 1 } as unknown as AgentResult;

function req(env: Record<string, string>, over: Partial<AgentRequest> = {}): AgentRequest {
  return { role: "generator", prompt: "p", systemPrompt: "s", model: "m", cwd: base, traceSeq: 1, env, ...over } as AgentRequest;
}

/** A backend that records whether the scratch existed while it ran, then does `then`. */
function scratchBackend(id: string, then: "ok" | "throw", seen: boolean[]) {
  registerBackend({
    id,
    capabilities: { resume: false, streaming: false, outputSchema: false, mcp: false, inProcessMcp: false, hooks: true, sandbox: false, skills: false, cost: "usd" },
    async runTask(r: AgentRequest): Promise<AgentResult> {
      seen.push(fs.existsSync(path.join(r.env![SCRATCH_DIR_ENV]!, "tmp")));
      if (then === "throw") throw new Error("usage limit reached");
      return OK;
    },
  } as never);
}

describe("scratch lifecycle — created, owned, deleted when the session ends", () => {
  it("createScratch writes the subdirs and an owner file naming this pid", () => {
    const dir = createScratch(base);
    expect(path.basename(dir)).toMatch(/^sprj-[0-9a-f]{8}$/);
    for (const s of SCRATCH_SUBDIRS) expect(fs.existsSync(path.join(dir, s))).toBe(true);
    const owner = JSON.parse(fs.readFileSync(path.join(dir, SCRATCH_OWNER_FILE), "utf8"));
    expect(owner.pid).toBe(process.pid);
    expect(isOwnedScratch(dir)).toBe(true);
    expect(releaseScratch(dir)).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("runSession deletes the scratch after a normal exit", async () => {
    const seen: boolean[] = [];
    scratchBackend("fake-scratch-ok", "ok", seen);
    const dir = createScratch(base);
    await runSession(req({ [SCRATCH_DIR_ENV]: dir, TMPDIR: path.join(dir, "tmp") }, { backend: "fake-scratch-ok" }));
    expect(seen).toEqual([true]);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("runSession deletes the scratch when the session throws, and a retry gets it back", async () => {
    const seen: boolean[] = [];
    scratchBackend("fake-scratch-throw", "throw", seen);
    const dir = createScratch(base);
    const r = req({ [SCRATCH_DIR_ENV]: dir }, { backend: "fake-scratch-throw" });
    await expect(runSession(r)).rejects.toThrow(/usage limit/);
    expect(fs.existsSync(dir)).toBe(false);
    await expect(runSession(r)).rejects.toThrow(/usage limit/); // retry reusing the same env
    expect(seen).toEqual([true, true]); // the folder was re-created for the retry
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("never deletes a scratch this process did not create (one inherited from a parent Sparra)", async () => {
    const seen: boolean[] = [];
    scratchBackend("fake-scratch-foreign", "ok", seen);
    const foreign = path.join(base, "sprj-0000abcd");
    fs.mkdirSync(path.join(foreign, "tmp"), { recursive: true });
    await runSession(req({ [SCRATCH_DIR_ENV]: foreign }, { backend: "fake-scratch-foreign" }));
    expect(fs.existsSync(foreign)).toBe(true);
  });

  it("keep flag: scratch.keep and SPARRA_KEEP_SCRATCH=1 both keep the folder", async () => {
    const kept = createScratch(base, { keep: true });
    expect(releaseScratch(kept)).toBe(false);
    expect(fs.existsSync(kept)).toBe(true);
    process.env.SPARRA_KEEP_SCRATCH = "1";
    const keptEnv = createScratch(base);
    expect(releaseScratch(keptEnv)).toBe(false);
    expect(cleanupOwnedScratchSync()).not.toContain(keptEnv);
    expect(fs.existsSync(keptEnv)).toBe(true);
    // and the sweep deletes nothing while keep is on
    expect((await sweepOrphanScratch({ baseDir: base, isAlive: () => false })).removed).toEqual([]);
  });

  it("createSandboxSessionEnv names the scratch on the env and honors scratch.keep", () => {
    const cfg = defaultConfig();
    cfg.disk = { warnFreeGb: 0, minFreeGb: 0 };
    const env = createSandboxSessionEnv(cfg, base);
    const dir = env[SCRATCH_DIR_ENV]!;
    expect(env.TMPDIR).toBe(path.join(dir, "tmp"));
    expect(isOwnedScratch(dir)).toBe(true);
    expect(releaseScratch(dir)).toBe(true);
    cfg.scratch.keep = true;
    const keptDir = createSandboxSessionEnv(cfg, base)[SCRATCH_DIR_ENV]!;
    expect(releaseScratch(keptDir)).toBe(false);
    fs.rmSync(keptDir, { recursive: true, force: true });
  });
});

describe("scratch exit cleanup — SIGTERM / SIGINT / exit", () => {
  function fakeProc() {
    const ee = new EventEmitter();
    const kills: string[] = [];
    const proc = Object.assign(ee, { pid: 4242, kill: (_pid: number, sig?: string) => kills.push(String(sig)) }) as unknown as ProcessLike;
    return { proc, ee, kills };
  }

  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    it(`${sig}: cleans up, then re-raises when it is the only listener`, () => {
      const { proc, ee, kills } = fakeProc();
      let cleaned = 0;
      installScratchExitCleanup(proc, () => cleaned++);
      ee.emit(sig);
      expect(cleaned).toBe(1);
      expect(kills).toEqual([sig]); // default signal behavior preserved
    });
  }

  it("does not re-raise when another component also handles the signal", () => {
    const { proc, ee, kills } = fakeProc();
    let cleaned = 0;
    ee.on("SIGTERM", () => {});
    installScratchExitCleanup(proc, () => cleaned++);
    ee.emit("SIGTERM");
    expect(cleaned).toBe(1);
    expect(kills).toEqual([]);
  });

  it("exit event runs the cleanup; installing twice registers once", () => {
    const { proc, ee } = fakeProc();
    let cleaned = 0;
    installScratchExitCleanup(proc, () => cleaned++);
    installScratchExitCleanup(proc, () => cleaned++);
    ee.emit("exit");
    expect(cleaned).toBe(1);
  });

  itRealBin("a real process killed with SIGTERM deletes its scratch", async () => {
    const script = path.join(base, "child.ts");
    const mod = path.resolve("src/util/scratch.ts");
    fs.writeFileSync(
      script,
      `import { createScratch } from ${JSON.stringify(mod)};\nconst d = createScratch(${JSON.stringify(base)});\nprocess.stdout.write(d + "\\n");\nsetInterval(() => {}, 1000);\n`
    );
    const child = spawn(process.execPath, ["--import", "tsx", script], { stdio: ["ignore", "pipe", "inherit"] });
    const dir = await new Promise<string>((resolve) => child.stdout.once("data", (b) => resolve(String(b).trim())));
    expect(fs.existsSync(dir)).toBe(true);
    const exited = new Promise((r) => child.once("exit", r));
    child.kill("SIGTERM");
    await exited;
    expect(fs.existsSync(dir)).toBe(false);
  }, 30_000);
});

describe("orphan detection — never touches a live run's folder", () => {
  function plant(name: string, owner?: { pid: number; host?: string }, ageHours = 0): string {
    const dir = path.join(base, name);
    fs.mkdirSync(path.join(dir, "tmp"), { recursive: true });
    if (owner) fs.writeFileSync(path.join(dir, SCRATCH_OWNER_FILE), JSON.stringify({ pid: owner.pid, host: owner.host ?? os.hostname(), createdAt: "x" }));
    const t = new Date(Date.now() - ageHours * 3_600_000);
    for (const p of [path.join(dir, "tmp"), dir]) fs.utimesSync(p, t, t);
    return dir;
  }

  it("classifies live (pid alive), orphan (pid gone), recent and stale owner-less folders", () => {
    const live = plant("sprj-0000000a", { pid: 111 }, 100);
    const dead = plant("sprj-0000000b", { pid: 222 });
    const recent = plant("sprj-0000000c", undefined, 1);
    const stale = plant("sprj-0000000d", undefined, 10);
    const otherHost = plant("sprj-0000000e", { pid: 222, host: "elsewhere" });
    plant("sprj-not-a-scratch"); // wrong shape: ignored
    const isAlive = (pid: number) => pid === 111;
    const states = Object.fromEntries(scanScratch({ baseDir: base, isAlive, orphanAgeHours: 6 }).map((e) => [e.dir, e.state]));
    expect(states).toEqual({ [live]: "live", [dead]: "orphan", [recent]: "recent", [stale]: "orphan", [otherHost]: "live" });
  });

  it("a folder owned by this process is live even with no pid probe", () => {
    const mine = createScratch(base);
    expect(classifyScratch(mine, { isAlive: () => false }).state).toBe("live");
    releaseScratch(mine);
  });

  it("the sweep deletes orphans only — the live folder survives", async () => {
    const live = plant("sprj-0000001a", { pid: 111 }, 100);
    const dead = plant("sprj-0000001b", { pid: 222 });
    const r = await sweepOrphanScratch({ baseDir: base, isAlive: (p) => p === 111 });
    expect(r.removed).toEqual([dead]);
    expect(fs.existsSync(live)).toBe(true);
  });

  it("the startup sweep is off under vitest unless opted in", async () => {
    const dead = plant("sprj-0000002b", { pid: 222 });
    expect(startupScratchSweep({ sweepOnStart: true }, { baseDir: base, isAlive: () => false })).toBeUndefined();
    expect(fs.existsSync(dead)).toBe(true);
    const env = { ...process.env, SPARRA_SCRATCH_SWEEP_IN_TESTS: "1" };
    expect(startupScratchSweep({ sweepOnStart: false }, { baseDir: base, env, isAlive: () => false })).toBeUndefined();
    const r = await startupScratchSweep({ sweepOnStart: true }, { baseDir: base, env, isAlive: () => false });
    expect(r!.removed).toEqual([dead]);
  });
});

describe("sec-c: ownership — a planted sprj-* entry in the shared tmp is foreign, never deleted", () => {
  const OTHER_UID = 4242;
  function plantDead(name: string): string {
    const dir = path.join(base, name);
    fs.mkdirSync(path.join(dir, "tmp"), { recursive: true });
    fs.writeFileSync(path.join(dir, SCRATCH_OWNER_FILE), JSON.stringify({ pid: 999_999, host: os.hostname(), createdAt: "x" }));
    return dir;
  }
  /** Real lstat, with the uid of the named paths rewritten (the injectable stat/uid seam). */
  function lstatWithUids(foreignUid: Set<string>) {
    return (p: string) => {
      const st = fs.lstatSync(p);
      return {
        uid: foreignUid.has(p) ? OTHER_UID : st.uid,
        isDirectory: () => st.isDirectory(),
        isFile: () => st.isFile(),
        isSymbolicLink: () => st.isSymbolicLink(),
      };
    };
  }

  function fixture() {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-scratch-victim-"));
    fs.writeFileSync(path.join(outside, "keep.txt"), "victim\n");
    const otherUidDir = plantDead("sprj-f0000001");
    const linkedOwner = plantDead("sprj-f0000002");
    fs.rmSync(path.join(linkedOwner, SCRATCH_OWNER_FILE));
    const ownerTarget = path.join(outside, "owner.json");
    fs.writeFileSync(ownerTarget, JSON.stringify({ pid: 999_999, host: os.hostname(), createdAt: "x" }));
    fs.symlinkSync(ownerTarget, path.join(linkedOwner, SCRATCH_OWNER_FILE));
    const otherUidOwner = plantDead("sprj-f0000003");
    const linkDir = path.join(base, "sprj-f0000004");
    fs.symlinkSync(outside, linkDir);
    const ownOrphan = plantDead("sprj-f0000005");
    const live = plantDead("sprj-f0000006");
    fs.writeFileSync(path.join(live, SCRATCH_OWNER_FILE), JSON.stringify({ pid: process.pid, host: os.hostname(), createdAt: "x" }));
    const opts = {
      baseDir: base,
      uid: process.getuid?.() ?? 0,
      lstat: lstatWithUids(new Set([otherUidDir, path.join(otherUidOwner, SCRATCH_OWNER_FILE)])),
    };
    return { outside, otherUidDir, linkedOwner, otherUidOwner, linkDir, ownOrphan, live, opts };
  }

  it("scanScratch classifies other-uid dir / symlinked owner file / other-uid owner file / symlinked dir as foreign", () => {
    const f = fixture();
    try {
      const byDir = Object.fromEntries(scanScratch(f.opts).map((e) => [e.dir, e]));
      expect(byDir[f.otherUidDir]!.state).toBe("foreign");
      expect(byDir[f.otherUidDir]!.reason).toMatch(/uid 4242/);
      expect(byDir[f.linkedOwner]!.state).toBe("foreign");
      expect(byDir[f.linkedOwner]!.reason).toMatch(/owner file is a symlink/);
      expect(byDir[f.otherUidOwner]!.state).toBe("foreign");
      expect(byDir[f.otherUidOwner]!.reason).toMatch(/owner file owned by uid 4242/);
      expect(byDir[f.linkDir]!.state).toBe("foreign");
      expect(byDir[f.linkDir]!.reason).toMatch(/symlink/);
      expect(byDir[f.ownOrphan]!.state).toBe("orphan");
      expect(byDir[f.live]!.state).toBe("live");
    } finally {
      fs.rmSync(f.outside, { recursive: true, force: true });
    }
  });

  it("sweepOrphanScratch deletes only the real own-uid orphan; foreign entries and their targets survive", async () => {
    const f = fixture();
    try {
      const r = await sweepOrphanScratch(f.opts);
      expect(r.removed).toEqual([f.ownOrphan]);
      for (const d of [f.otherUidDir, f.linkedOwner, f.otherUidOwner, f.live]) expect(fs.existsSync(d)).toBe(true);
      expect(fs.lstatSync(f.linkDir).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(f.outside, "keep.txt"), "utf8")).toBe("victim\n");
      expect(fs.existsSync(path.join(f.outside, "owner.json"))).toBe(true);
    } finally {
      fs.rmSync(f.outside, { recursive: true, force: true });
    }
  });

  it("cmdGc --yes over a real temp base deletes only the own-uid orphan and reports foreign rows", () => {
    const f = fixture();
    try {
      const r = cmdGc(defaultConfig(), { yes: true, json: true }, { scanOpts: f.opts, out: () => {} });
      expect(r.removed).toEqual([f.ownOrphan]);
      const states = Object.fromEntries(r.rows.map((x) => [x.dir, x.state]));
      expect(states[f.otherUidDir]).toBe("foreign");
      expect(states[f.linkedOwner]).toBe("foreign");
      expect(states[f.otherUidOwner]).toBe("foreign");
      expect(states[f.linkDir]).toBe("foreign");
      expect(states[f.live]).toBe("live");
      for (const d of [f.otherUidDir, f.linkedOwner, f.otherUidOwner, f.live]) expect(fs.existsSync(d)).toBe(true);
      expect(fs.lstatSync(f.linkDir).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(f.outside, "keep.txt"), "utf8")).toBe("victim\n");
    } finally {
      fs.rmSync(f.outside, { recursive: true, force: true });
    }
  });

  it("without the seam, a real own-uid orphan is still an orphan (the default uid/lstat path)", () => {
    const dead = plantDead("sprj-f0000007");
    expect(classifyScratch(dead, { isAlive: () => false }).state).toBe("orphan");
  });

  it("createScratch makes the root mode 0700, even under a permissive umask", () => {
    const prior = process.umask(0o000);
    try {
      const dir = createScratch(base);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      releaseScratch(dir);
    } finally {
      process.umask(prior);
    }
  });
});

describe("sparra gc", () => {
  const rows = [
    { dir: "/t/sprj-aaaaaaaa", state: "orphan" as const, reason: "owner pid 9 is gone", idleMs: 0 },
    { dir: "/t/sprj-bbbbbbbb", state: "live" as const, reason: "owner pid 1 is running", idleMs: 0 },
  ];
  const sizes: Record<string, number> = { "/t/sprj-aaaaaaaa": 20 * 1024 ** 3, "/t/sprj-bbbbbbbb": 5 * 1024 ** 3 };

  it("dry-run lists sizes and states, deletes nothing", () => {
    const removed: string[] = [];
    let out = "";
    const r = cmdGc(defaultConfig(), { json: true }, { scan: () => rows, sizeOf: (d) => sizes[d]!, remove: (d) => removed.push(d), out: (s) => (out += s) });
    expect(r.dryRun).toBe(true);
    expect(removed).toEqual([]);
    expect(r.orphanBytes).toBe(20 * 1024 ** 3);
    const parsed = JSON.parse(out);
    expect(parsed.rows.map((x: { state: string; sizeBytes: number }) => [x.state, x.sizeBytes])).toEqual([
      ["orphan", 20 * 1024 ** 3],
      ["live", 5 * 1024 ** 3],
    ]);
  });

  it("--yes deletes only the orphans", () => {
    const removed: string[] = [];
    const r = cmdGc(defaultConfig(), { yes: true, json: true }, { scan: () => rows, sizeOf: (d) => sizes[d]!, remove: (d) => removed.push(d), out: () => {} });
    expect(removed).toEqual(["/t/sprj-aaaaaaaa"]);
    expect(r.removed).toEqual(["/t/sprj-aaaaaaaa"]);
  });

  it("--older-than overrides the owner-less age fallback", () => {
    let seen: number | undefined;
    cmdGc(defaultConfig(), { olderThanHours: 3, json: true }, { scan: (o) => ((seen = o.orphanAgeHours), []), out: () => {} });
    expect(seen).toBe(3);
  });
});

describe("allowScratchRm — roles may delete inside their own scratch TMPDIR", () => {
  const tmp = "/var/folders/T/sprj-12345678/tmp";
  const allow = (command: string, envTmp: string | undefined = tmp) => allowScratchRm("Bash", { command }, tmp, envTmp);

  it("approves rm of a $TMPDIR copy in every quoting form, and absolute paths under it", () => {
    for (const c of [
      'rm -rf "$TMPDIR"/m10-verify.*',
      "rm -rf $TMPDIR/m10-verify.abc",
      'rm -rf "$TMPDIR/copy"',
      "rm -r -f ${TMPDIR}/a/b",
      `rm -rf ${tmp}/m10-verify.XYZ`,
    ])
      expect(allow(c), c).not.toBeNull();
  });

  it("refuses anything outside, chained, traversing, the whole root, or when TMPDIR is not the scratch", () => {
    for (const c of [
      "rm -rf /Users/me/project",
      "rm -rf $TMPDIR/../../etc",
      "rm -rf $TMPDIR/*",
      "rm -rf $TMPDIR/x; rm -rf ~",
      "rm -rf $TMPDIR/x && echo",
      "rm -rf $(pwd)",
      "rm -rf",
      "rm --no-preserve-root -rf $TMPDIR/x",
      "rmdir $TMPDIR/x",
    ])
      expect(allow(c), c).toBeNull();
    expect(allow("rm -rf $TMPDIR/x", "/tmp/other")).toBeNull();
    expect(allowScratchRm("Write", { command: "rm -rf $TMPDIR/x" }, tmp, tmp)).toBeNull();
  });

  it("sec-a: refuses `.`/`..` segments and any dot-prefixed glob segment (bash 3.2 `.*` matches `..`)", () => {
    for (const c of [
      "rm -rf $TMPDIR/.*/.*/*-*",
      'rm -rf "$TMPDIR"/.*',
      "rm -rf $TMPDIR/.*",
      "rm -rf ${TMPDIR}/x/.*",
      'rm -rf "$TMPDIR/.*/x"',
      "rm -rf $TMPDIR/.?/x",
      "rm -rf $TMPDIR/.[a-z]*/x",
      "rm -rf $TMPDIR/.[ab]/x",
      "rm -rf $TMPDIR/a/../b",
      "rm -rf $TMPDIR/./x",
      "rm -rf $TMPDIR/a/.",
      "rm -rf $TMPDIR/ok $TMPDIR/.*/x", // one bad operand rejects the whole command
      `rm -rf ${tmp}/.*/x`,
      `rm -rf ${tmp}/a/../b`, // path.relative would normalize this away — the RAW segments are checked
      `rm -rf ${tmp}/./x`,
    ])
      expect(allow(c), c).toBeNull();
  });

  it("sec-a: ordinary forms (incl. a non-glob dotfile and a mid-name `.`) stay approved", () => {
    for (const c of [
      'rm -rf "$TMPDIR"/m10-verify.*',
      "rm -rf $TMPDIR/copy",
      "rm -r -f ${TMPDIR}/a/b",
      `rm -rf ${tmp}/copy`,
      "rm -rf $TMPDIR/.cache",
      "rm -rf $TMPDIR/a/b.*",
      "rm -rf $TMPDIR/copy/",
    ])
      expect(allow(c), c).not.toBeNull();
  });
});

describe("disk-space preflight", () => {
  const GB = 1024 ** 3;
  it("ok / warn / refuse against the thresholds, using the lowest volume", () => {
    const free = (m: Record<string, number>) => (p: string) => m[p];
    expect(checkDiskSpace(["/a"], { warnFreeGb: 50, minFreeGb: 10 }, free({ "/a": 200 * GB })).level).toBe("ok");
    expect(checkDiskSpace(["/a", "/b"], { warnFreeGb: 50, minFreeGb: 10 }, free({ "/a": 200 * GB, "/b": 30 * GB })).level).toBe("warn");
    const refuse = checkDiskSpace(["/a"], { warnFreeGb: 50, minFreeGb: 10 }, free({ "/a": 5 * GB }));
    expect(refuse.level).toBe("refuse");
    expect(refuse.message).toMatch(/Refusing to launch.*sparra gc/);
    expect(checkDiskSpace(["/a"], { warnFreeGb: 0, minFreeGb: 0 }, free({ "/a": 1 })).level).toBe("ok");
    expect(checkDiskSpace(["/a"], { warnFreeGb: 50, minFreeGb: 10 }, () => undefined).level).toBe("ok");
  });

  it("createSandboxSessionEnv refuses below the floor, before making any scratch", () => {
    const cfg = defaultConfig();
    cfg.disk = { warnFreeGb: 0, minFreeGb: 1e9 };
    const prevTmp = process.env.TMPDIR;
    process.env.TMPDIR = base; // os.tmpdir() reads it: scratch would land in this test's own dir
    try {
      expect(() => createSandboxSessionEnv(cfg, base)).toThrow(/Refusing to launch the role/);
      expect(scanScratch({ baseDir: base })).toEqual([]);
    } finally {
      if (prevTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmp;
    }
  });
});

describe("worktree prune --merged", () => {
  // sec-c: these records used to be arbitrary paths with no ctx.root — prune trusted them as deletion
  // targets. They are now name-derived records under a root, with git ground truth (listWorktreesFn)
  // and an identity realpath injected, so they pass the ownership check like a real registry would.
  function ctxWith(root: string, units: Record<string, { dir: string; branch: string; src: string }>) {
    return { root, store: { data: { build: { unitWorktrees: units } }, save: async () => {} } } as never;
  }
  const rec = (root: string, name: string) => ({ dir: `${root}-unit-${name}`, branch: `sparra/${name}`, src: root });
  const gitTruth = (root: string, names: string[]) => ({
    realpathFn: (p: string) => p,
    gitToplevelFn: (p: string) => p,
    listWorktreesFn: () => [{ path: root, branch: "main" }, ...names.map((n) => ({ path: `${root}-unit-${n}`, branch: `sparra/${n}` }))],
  });

  it("dry-run lists clean merged units and keeps dirty/unmerged ones; --yes removes only the candidates", async () => {
    const units = { merged: rec("/w/int", "merged"), dirty: rec("/w/int", "dirty"), open: rec("/w/int", "open") };
    const removedDirs: string[] = [];
    const deps = {
      ...gitTruth("/w/int", ["merged", "dirty", "open"]),
      isDirtyFn: (d: string) => d === "/w/int-unit-dirty",
      defaultBranchFn: () => "main",
      // merged into the integration checkout's HEAD, not into main
      isBranchMergedFn: (_s: string, b: string, t: string) => b === "sparra/merged" && t === "HEAD",
      removeWorktreeFn: (_s: string, d: string) => (removedDirs.push(d), { ok: true, out: "" }),
      deleteBranchFn: () => ({ ok: true, out: "" }),
    } as never;
    const ctx = ctxWith("/w/int", { ...units });
    const dry = await pruneMergedUnitWorktrees(ctx, {}, deps);
    expect(dry.candidates).toEqual(["merged"]);
    expect(dry.kept.map((k) => k.name).sort()).toEqual(["dirty", "open"]);
    expect(removedDirs).toEqual([]);
    const done = await pruneMergedUnitWorktrees(ctx, { yes: true }, deps);
    expect(done.removed).toEqual(["merged"]);
    expect(removedDirs).toEqual(["/w/int-unit-merged"]);
  });

  it("--into names the merge target explicitly", async () => {
    const targets: string[] = [];
    const deps = {
      ...gitTruth("/w", ["u"]),
      isDirtyFn: () => false,
      defaultBranchFn: () => "main",
      isBranchMergedFn: (_s: string, _b: string, t: string) => (targets.push(t), false),
    } as never;
    await pruneMergedUnitWorktrees(ctxWith("/w", { u: rec("/w", "u") }), { into: "integration" }, deps);
    expect(targets).toEqual(["integration"]);
  });

  it("a record that fails the ownership check is reported failed and never probed or removed (dry-run too)", async () => {
    const probed: string[] = [];
    const deps = {
      ...gitTruth("/w", ["u"]),
      isDirtyFn: (d: string) => (probed.push(d), false),
      defaultBranchFn: () => "main",
      isBranchMergedFn: () => true,
      removeWorktreeFn: (_s: string, d: string) => (probed.push(`rm ${d}`), { ok: true, out: "" }),
      deleteBranchFn: (_s: string, b: string) => (probed.push(`del ${b}`), { ok: true, out: "" }),
    } as never;
    const ctx = ctxWith("/w", { u: { ...rec("/w", "u"), branch: "victim-merged" } });
    for (const yes of [false, true]) {
      const r = await pruneMergedUnitWorktrees(ctx, { yes }, deps);
      expect(r.candidates).toEqual([]);
      expect(r.failed.map((f) => f.name)).toEqual(["u"]);
      expect(r.failed[0]!.message).toMatch(/refusing to remove unit worktree "u".*not the name-derived sparra\/u/);
    }
    expect(probed).toEqual([]);
  });
});
