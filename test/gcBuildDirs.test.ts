import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { cmdGc, type GcResult } from "../src/phases/gc.ts";
import { cmdRoleRemoveWorktree } from "../src/phases/role.ts";
import { parse } from "../src/util/args.ts";
import { runCli } from "../src/cli.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import {
  BUILD_DIR_GIT_MAX_BUFFER,
  BUILD_DIR_NAMES,
  gitTrackedFiles,
  listBuildDirs,
  type BuildDirListing,
  type TrackedFilesBound,
} from "../src/build/buildDirs.ts";

// A real temp git repo with two registered unit worktrees (u1, u2) and every decoy the listing must
// ignore: an unregistered sibling, a `sparra build` run worktree, a registry entry git does not list,
// and a `build` symlink pointing at a big outside dir. Built once (real git work) and only read after.
let tmp: string;
let repo: string;
let registry: Record<string, { dir: string; branch: string; src: string }>;
const MB = 1024 * 1024;
const noScratch = { scan: () => [], sizeOf: () => 0 };

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    stdio: "ignore",
  });
}
function blob(file: string, bytes: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes));
}
const unitDir = (name: string) => path.join(tmp, `repo-unit-${name}`);
/** Run `fn` with the loggers on, returning its stdout text (ANSI colors stripped). */
function captureText(fn: () => unknown): string {
  let out = "";
  process.env.SPARRA_LOG_IN_TESTS = "1";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => {
    out += String(s);
    return true;
  });
  try {
    fn();
  } finally {
    spy.mockRestore();
    delete process.env.SPARRA_LOG_IN_TESTS;
  }
  return out.replace(/\x1b\[[0-9;]*m/g, "");
}
const quiet = <T>(fn: () => T): T => {
  const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    return fn();
  } finally {
    spy.mockRestore();
  }
};

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-gcbuild-")));
  repo = path.join(tmp, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q");
  fs.writeFileSync(path.join(repo, "README.md"), "x\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-q", "-m", "init");
  for (const u of ["u1", "u2"]) git(repo, "worktree", "add", "-q", "-b", `sparra/${u}`, unitDir(u));
  blob(path.join(unitDir("u1"), "node_modules", "pkg", "a.bin"), 3 * MB);
  blob(path.join(unitDir("u2"), ".build", "debug", "b.bin"), 1 * MB);
  blob(path.join(unitDir("u2"), "dist", "c.bin"), 10 * 1024);
  blob(path.join(tmp, "outside", "big.bin"), 8 * MB);
  fs.symlinkSync(path.join(tmp, "outside"), path.join(unitDir("u2"), "build"));
  // Decoys: an unregistered sibling, a run worktree outside the registry, an entry git doesn't list.
  blob(path.join(unitDir("ghost"), "target", "t.bin"), 6 * MB);
  git(repo, "worktree", "add", "-q", "-b", "sparra/20260101-run", path.join(tmp, "repo-run"));
  blob(path.join(tmp, "repo-run", "node_modules", "r.bin"), 5 * MB);
  blob(path.join(unitDir("u3"), "node_modules", "n.bin"), 4 * MB);
  registry = {
    u1: { dir: unitDir("u1"), branch: "sparra/u1", src: repo },
    u2: { dir: unitDir("u2"), branch: "sparra/u2", src: repo },
    u3: { dir: unitDir("u3"), branch: "sparra/u3", src: repo },
  };
  const store = StateStore.create(new Paths(repo), "greenfield");
  store.data.build.unitWorktrees = registry;
  await store.save();
}, 60_000);

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function listing(extra: Partial<Parameters<typeof cmdGc>[1]> = {}): GcResult {
  let out = "";
  const r = cmdGc(defaultConfig(), { json: true, unitWorktrees: registry, ...extra }, { ...noScratch, out: (s) => (out += s) });
  expect(JSON.parse(out).buildDirs).toEqual(r.buildDirs);
  return r;
}

describe("sparra gc — build folders in registered unit worktrees", () => {
  it("lists only proven registry worktrees, biggest first, never following the symlink", () => {
    const r = listing();
    expect(r.buildDirs.map((d) => `${d.worktree}/${d.rel}`)).toEqual(["u1/node_modules", "u2/.build", "u2/dist"]);
    expect(r.buildDirs[0]!.sizeBytes).toBe(3 * MB);
    expect(r.buildDirs[1]!.sizeBytes).toBe(1 * MB);
    expect(r.buildDirs[2]!.sizeBytes).toBe(10 * 1024);
    const all = JSON.stringify(r.buildDirs);
    for (const absent of ["ghost", "repo-run", "repo-unit-u3", "outside"]) expect(all).not.toContain(absent);
    expect(r.buildDirsPartial).toBe(false);
  });

  it("--yes deletes no build folder; the printed rm-worktree command reaches removeFn with the name", async () => {
    const before = ["u1/node_modules", "u2/.build", "u2/dist"].map((rel) => {
      const [wt, d] = rel.split("/");
      return { dir: path.join(unitDir(wt!), d!), entries: fs.readdirSync(path.join(unitDir(wt!), d!)) };
    });
    let r: GcResult;
    const text = captureText(() => (r = cmdGc(defaultConfig(), { yes: true, unitWorktrees: registry, root: repo }, noScratch)));
    for (const b of before) expect(fs.readdirSync(b.dir)).toEqual(b.entries);
    expect(r!.removed).toEqual([]);
    expect(text).toContain("u1");
    for (const name of ["u1", "u2"]) {
      const cmd = text.split("\n").find((l) => l.includes(`rm-worktree --name ${name}`))!;
      expect(cmd, text).toBeTruthy();
      const argv = cmd.slice(cmd.indexOf("sparra role rm-worktree")).trim().split(/\s+/).slice(1);
      const { positionals, flags } = parse(argv);
      expect(positionals).toEqual(["role", "rm-worktree"]);
      const removeFn = vi.fn(async () => ({ ok: true, message: "removed" }));
      const prevExit = process.exitCode;
      const ctx = { root: repo, paths: new Paths(repo), config: defaultConfig(), store: StateStore.create(new Paths(repo), "greenfield") } as Ctx;
      await quiet(() => cmdRoleRemoveWorktree(ctx, flags, removeFn));
      expect(removeFn).toHaveBeenCalledWith(ctx, name, { force: false });
      expect(process.exitCode ?? 0).toBe(prevExit ?? 0);
    }
  });

  it("runCli gc --json --root <fixture> returns the same buildDirs from state.json", async () => {
    let out = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => {
      out += String(s);
      return true;
    });
    try {
      await runCli(["gc", "--json", "--root", repo]);
    } finally {
      spy.mockRestore();
    }
    const parsed = JSON.parse(out.slice(out.indexOf("{")));
    expect(parsed.buildDirs).toEqual(listing().buildDirs);
  });

  it("an injected clock past the budget during the size walk marks the listing partial, without throwing", () => {
    let t = 0;
    // 1 ms per call: the search's few calls fit, the size walks do not.
    const r = cmdGc(defaultConfig(), { json: true, unitWorktrees: registry }, {
      ...noScratch,
      out: () => {},
      buildDirs: { now: () => t++, budgetMs: 12 },
    });
    expect(r.buildDirsPartial).toBe(true);
    t = 0;
    const text = captureText(() => cmdGc(defaultConfig(), { unitWorktrees: registry }, { ...noScratch, buildDirs: { now: () => t++, budgetMs: 12 } }));
    expect(text).toMatch(/PARTIAL/);
  });
});

// rr-fix: a matched folder that holds a tracked file is SOURCE (this repo's own `src/build`), never
// build output. Its own repo: `src` (tracked src/build/x.ts, untracked node_modules, dist and
// src/build/node_modules, tracked dist-src/y.ts) and `all6` (an untracked folder per BUILD_DIR_NAMES).
describe("sparra gc — tracked source folders named like build output", () => {
  let base: string;
  let reg: Record<string, { dir: string; branch: string; src: string }>;
  const wt = (name: string) => path.join(base, `repo-unit-${name}`);

  beforeAll(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-gcsrc-")));
    const main = path.join(base, "repo");
    fs.mkdirSync(main);
    git(main, "init", "-q");
    fs.mkdirSync(path.join(main, "src", "build"), { recursive: true });
    fs.mkdirSync(path.join(main, "dist-src"));
    fs.writeFileSync(path.join(main, "src", "build", "x.ts"), "export {};\n");
    fs.writeFileSync(path.join(main, "dist-src", "y.ts"), "export {};\n");
    git(main, "add", ".");
    git(main, "commit", "-q", "-m", "init");
    for (const u of ["src", "all6"]) git(main, "worktree", "add", "-q", "-b", `sparra/${u}`, wt(u));
    blob(path.join(wt("src"), "node_modules", "a.bin"), 2048);
    blob(path.join(wt("src"), "dist", "b.bin"), 1024);
    blob(path.join(wt("src"), "src", "build", "node_modules", "c.bin"), 4096);
    for (const name of BUILD_DIR_NAMES) blob(path.join(wt("all6"), name, "o.bin"), 512);
    reg = Object.fromEntries(["src", "all6"].map((u) => [u, { dir: wt(u), branch: `sparra/${u}`, src: main }]));
  }, 60_000);

  afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

  const relsOf = (l: BuildDirListing, name: string) => l.rows.filter((r) => r.worktree === name).map((r) => r.rel).sort();

  it("A15: a tracked src/build is skipped and not searched; untracked node_modules and dist are listed (dist-src is no prefix match)", () => {
    expect(relsOf(listBuildDirs({ src: reg.src! }), "src")).toEqual(["dist", "node_modules"]);
    // Through cmdGc too.
    const r = cmdGc(defaultConfig(), { json: true, unitWorktrees: { src: reg.src! } }, { ...noScratch, out: () => {} });
    expect(r.buildDirs.map((d) => d.rel).sort()).toEqual(["dist", "node_modules"]);
  });

  it("A16: one tracked-files call per worktree; with no tracked file inside, all six names are listed", () => {
    const calls: string[] = [];
    const l = listBuildDirs(reg, { deps: { trackedFiles: (dir) => (calls.push(dir), []) } });
    expect(calls.sort()).toEqual([wt("all6"), wt("src")].sort());
    // The seam is the only source of truth: told nothing is tracked, even the real src/build is listed.
    expect(relsOf(l, "all6")).toEqual([...BUILD_DIR_NAMES, "src/build"].sort());
    // Contrast: the real git call says src/build is tracked source.
    expect(relsOf(listBuildDirs({ all6: reg.all6! }), "all6")).toEqual([...BUILD_DIR_NAMES].sort());
  });

  it("A16: when git can't answer, build/dist/target are skipped and node_modules/.build/DerivedData kept", () => {
    const calls: string[] = [];
    const l = listBuildDirs(reg, {
      deps: {
        trackedFiles: (dir) => {
          calls.push(dir);
          throw new Error("git failed");
        },
      },
    });
    expect(calls).toHaveLength(2);
    expect(relsOf(l, "all6")).toEqual([".build", "DerivedData", "node_modules"]);
    expect(relsOf(l, "src")).toEqual(["node_modules"]);
  });

  it("A16: the git call is bounded by the remaining budget and a capped buffer; hitting the bound is a failure", () => {
    const bounds: TrackedFilesBound[] = [];
    listBuildDirs({ all6: reg.all6! }, { deps: { budgetMs: 4_000, trackedFiles: (dir, b) => (bounds.push(b), gitTrackedFiles(dir, b)) } });
    expect(bounds).toHaveLength(1);
    expect(bounds[0]!.timeoutMs).toBeGreaterThan(0);
    expect(bounds[0]!.timeoutMs).toBeLessThanOrEqual(4_000);
    expect(bounds[0]!.maxBuffer).toBe(BUILD_DIR_GIT_MAX_BUFFER);
    // The real call over its output cap throws, and the listing treats that as git failing.
    expect(() => gitTrackedFiles(wt("src"), { timeoutMs: 10_000, maxBuffer: 1 })).toThrow();
    const capped = listBuildDirs({ all6: reg.all6! }, { deps: { trackedFiles: (dir, b) => gitTrackedFiles(dir, { ...b, maxBuffer: 1 }) } });
    expect(relsOf(capped, "all6")).toEqual([".build", "DerivedData", "node_modules"]);
    expect(gitTrackedFiles(wt("src"), { timeoutMs: 10_000, maxBuffer: BUILD_DIR_GIT_MAX_BUFFER }).sort()).toEqual(["dist-src/y.ts", "src/build/x.ts"]);
  });
});
