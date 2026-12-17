import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeSubmoduleFixture, isolatedGitEnv, type SubmoduleFixture } from "./helpers/submoduleFixture.ts";
import { addWipWorktree, addDetachedWorktreeAt } from "../src/util/git.ts";
import {
  provisionSubmodules,
  provisionWorkspaceDeps,
  type ProvisionDeps,
  type SubmoduleSummary,
} from "../src/util/provision.ts";
import { runRole, computeVerifiedBaseline, type VerifiedBaselineDeps } from "../src/build/roleRun.ts";
import { cmdBuild, type BuildDeps } from "../src/phases/build.ts";
import { cmdMeasure } from "../src/phases/measure.ts";
import type { GenerateOutput } from "../src/build/generate.ts";
import type { EvalOutput } from "../src/build/evaluate.ts";
import type { IntegrityDeps } from "../src/build/integrity.ts";
import type { MeasureDeps } from "../src/build/measure.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

// sm-provision — a linked worktree's submodules are EMPTY until provisioning initializes them.
// Real git runs on the shared submodule fixture (local `file://` upstream, isolated git env — no
// network, no global/system config); the `run` seam below runs EXACTLY the argv Sparra built under
// that env and adds no `protocol.file.allow` of its own, so a local clone that works here works
// because Sparra passed the flag. Fake-run tests cover argv shape and failure paths.

/** Real worktree adds + clones under full-suite load: headroom against spawn contention, not a retry. */
const GIT_IT = { timeout: 60_000 };

type Run = (argv: string[]) => { ok: boolean; out: string };

/** Sparra's argv under the isolated env, recording every spawn. `extraEnv` emulates operator config. */
function isoRun(log: string[][] = [], extraEnv: NodeJS.ProcessEnv = {}): Run {
  return (argv) => {
    log.push(argv);
    const [cmd, ...args] = argv;
    const r = spawnSync(cmd!, args, { env: { ...isolatedGitEnv(), ...extraEnv }, encoding: "utf8" });
    return { ok: r.status === 0, out: (r.stdout || "") + (r.stderr || "") };
  };
}

/** RAW `git submodule status` stdout — never trimmed: the leading flag char (` `/`-`/`+`) is the point. */
function rawStatus(dir: string): string {
  return spawnSync("git", ["-C", dir, "submodule", "status"], { env: isolatedGitEnv(), encoding: "utf8" }).stdout;
}

function headOf(dir: string): string {
  return spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { env: isolatedGitEnv(), encoding: "utf8" }).stdout.trim();
}

/** A fresh WIP-snapshot eval worktree of the fixture superproject (what `--worktree` creates). */
function wipWorktree(f: SubmoduleFixture, name: string): string {
  const wt = path.join(f.base, name);
  const r = addWipWorktree(f.superRepo, wt);
  if (!r.ok) throw new Error(`addWipWorktree failed: ${r.out}`);
  return wt;
}

/** A detached linked worktree at the superproject's HEAD (when the source's WIP must not travel). */
function headWorktree(f: SubmoduleFixture, name: string): string {
  const wt = path.join(f.base, name);
  const r = addDetachedWorktreeAt(f.superRepo, wt, "HEAD");
  if (!r.ok) throw new Error(`addDetachedWorktreeAt failed: ${r.out}`);
  return wt;
}

/** Commit a NEW upstream commit `v3` that the source checkout's module repo has never fetched, and
 *  pin the superproject at it (without moving the source checkout's submodule). Returns its sha. */
function pinUnfetchedCommit(f: SubmoduleFixture): string {
  fs.writeFileSync(path.join(f.subRepo, "lib.txt"), "v3\n");
  f.git(f.subRepo, ["commit", "-qam", "lib v3"]);
  const v3 = f.git(f.subRepo, ["rev-parse", "HEAD"]);
  f.git(f.superRepo, ["update-index", "--cacheinfo", `160000,${v3},${f.subPath}`]);
  f.git(f.superRepo, ["commit", "-qm", "pin v3"]);
  return v3;
}

/** Capture the logger's output (it is silenced under vitest; lift the gate while capturing). */
function captureLog() {
  const prior = process.env.SPARRA_LOG_IN_TESTS;
  process.env.SPARRA_LOG_IN_TESTS = "1";
  let buf = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    return true;
  });
  return {
    text: () => buf,
    restore: () => {
      spy.mockRestore();
      if (prior === undefined) delete process.env.SPARRA_LOG_IN_TESTS;
      else process.env.SPARRA_LOG_IN_TESTS = prior;
    },
  };
}

function withFixture(body: (f: SubmoduleFixture) => void | Promise<void>): () => Promise<void> {
  return async () => {
    const f = makeSubmoduleFixture();
    try {
      await body(f);
    } finally {
      f.cleanup();
    }
  };
}

const PROTO = "protocol.file.allow=always";
const isUpdate = (argv: string[]) => argv.includes("submodule") && argv.includes("update");

describe("provisionSubmodules — real git, offline first", () => {
  it("(#1) initializes the submodule from the source checkout's module repo with the upstream GONE", GIT_IT, withFixture((f) => {
    fs.rmSync(f.subRepo, { recursive: true, force: true }); // upstream unreachable: only a local source can work
    const wt = wipWorktree(f, "wt");
    expect(rawStatus(wt).startsWith("-")).toBe(true); // the defect: git worktree add leaves it empty
    const log: string[][] = [];
    const s = provisionSubmodules(f.superRepo, wt, { submodules: true }, { run: isoRun(log) });
    expect(s).toEqual({ initialized: [{ path: "vendor/Lib", source: "local" }], alreadyInitialized: [], failed: [] });
    expect(rawStatus(wt).startsWith(` ${f.pinned} vendor/Lib`)).toBe(true);
    expect(fs.readFileSync(path.join(wt, "vendor/Lib/lib.txt"), "utf8")).toBe("v1\n");
    // (#6, real argv) the file transport is only ever allowed for the local module repo, single path.
    const allowed = log.filter((a) => a.includes(PROTO));
    expect(allowed).toHaveLength(1);
    expect(allowed[0]!.some((a) => a.startsWith("submodule.vendor/Lib.url=") && a.includes(path.join(f.superRepo, ".git", "modules")))).toBe(true);
    expect(allowed[0]!.join(" ")).not.toContain(`file://${f.subRepo}`);
    expect(allowed[0]).not.toContain("--recursive");
    // The new submodule's origin points back at the real upstream, not at the source's module repo.
    expect(f.git(path.join(wt, "vendor/Lib"), ["config", "--get", "remote.origin.url"])).toBe(`file://${f.subRepo}`);
  }));

  it("(#2) checks out the PINNED commit, never the upstream tip", GIT_IT, withFixture((f) => {
    f.git(f.subRepo, ["reset", "-q", "--hard", f.other]); // upstream main's tip is now `other`
    f.git(path.join(f.superRepo, f.subPath), ["fetch", "-q", "origin"]); // the source module repo knows it too
    expect(f.git(f.superRepo, ["ls-tree", "HEAD", f.subPath])).toContain(f.pinned); // gitlink unchanged
    const wt = wipWorktree(f, "wt");
    const s = provisionSubmodules(f.superRepo, wt, { submodules: true }, { run: isoRun() });
    expect(s.initialized).toEqual([{ path: "vendor/Lib", source: "local" }]);
    expect(headOf(path.join(wt, "vendor/Lib"))).toBe(f.pinned);
    expect(headOf(path.join(wt, "vendor/Lib"))).not.toBe(f.other);
    expect(fs.readFileSync(path.join(wt, "vendor/Lib/lib.txt"), "utf8")).toBe("v1\n");
  }));

  it("(#2b) a pin reachable only from the source module repo's REMOTE-tracking refs still resolves offline", GIT_IT, withFixture((f) => {
    // `other` lives only on upstream `next`: in the source checkout's module repo it's refs/remotes/origin/next.
    const srcSub = path.join(f.superRepo, f.subPath);
    f.git(srcSub, ["checkout", "-q", f.other]);
    f.git(f.superRepo, ["add", f.subPath]);
    f.git(f.superRepo, ["commit", "-qm", "pin other"]);
    fs.rmSync(f.subRepo, { recursive: true, force: true });
    const wt = wipWorktree(f, "wt");
    const s = provisionSubmodules(f.superRepo, wt, { submodules: true }, { run: isoRun() });
    expect(s.failed).toEqual([]);
    expect(s.initialized).toEqual([{ path: "vendor/Lib", source: "local" }]);
    expect(headOf(path.join(wt, "vendor/Lib"))).toBe(f.other);
  }));

  it("(#3) an EMPTY submodule folder counts as unprovisioned: `-` becomes ` `", GIT_IT, withFixture((f) => {
    const wt = wipWorktree(f, "wt");
    expect(fs.existsSync(path.join(wt, "vendor/Lib"))).toBe(true);
    expect(fs.readdirSync(path.join(wt, "vendor/Lib"))).toEqual([]); // exists, but empty
    expect(rawStatus(wt).startsWith(`-${f.pinned} vendor/Lib`)).toBe(true);
    provisionSubmodules(f.superRepo, wt, { submodules: true }, { run: isoRun() });
    expect(rawStatus(wt).startsWith(` ${f.pinned} vendor/Lib`)).toBe(true);
  }));

  it("(#4) idempotent: a second provision of the same worktree spawns no clone/update", GIT_IT, withFixture((f) => {
    const wt = wipWorktree(f, "wt");
    provisionSubmodules(f.superRepo, wt, { submodules: true }, { run: isoRun() });
    const log: string[][] = [];
    const s = provisionSubmodules(f.superRepo, wt, { submodules: true }, { run: isoRun(log) });
    expect(log.length).toBeGreaterThan(0); // it did look (status)…
    expect(log.some((a) => a.includes("clone") || a.includes("update"))).toBe(false); // …but cloned nothing
    expect(s.initialized).toEqual([]);
    expect(s.alreadyInitialized).toContain("vendor/Lib");
    expect(s.failed).toEqual([]);
  }));

  it("(#5a) pinned commit missing locally → normal fetch with the OPERATOR's protocol config, recorded as network", GIT_IT, withFixture((f) => {
    const v3 = pinUnfetchedCommit(f);
    const wt = headWorktree(f, "wt");
    const log: string[][] = [];
    // Emulate operator config allowing file:// (Sparra itself adds nothing for a .gitmodules URL).
    const operator = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always" };
    const s = provisionSubmodules(f.superRepo, wt, { submodules: true }, { run: isoRun(log, operator) });
    expect(s.initialized).toEqual([{ path: "vendor/Lib", source: "network" }]);
    expect(s.failed).toEqual([]);
    expect(headOf(path.join(wt, "vendor/Lib"))).toBe(v3);
    expect(fs.readFileSync(path.join(wt, "vendor/Lib/lib.txt"), "utf8")).toBe("v3\n");
    expect(log.some((a) => a.includes(PROTO))).toBe(false);
  }));

  it("(#5b) the same fallback under a plain env: git refuses the file:// URL → failed, not thrown", GIT_IT, withFixture((f) => {
    pinUnfetchedCommit(f);
    const wt = headWorktree(f, "wt");
    let s: SubmoduleSummary | undefined;
    expect(() => {
      s = provisionSubmodules(f.superRepo, wt, { submodules: true }, { run: isoRun() });
    }).not.toThrow();
    expect(s!.failed).toEqual(["vendor/Lib"]);
    expect(s!.initialized).toEqual([]);
    expect(rawStatus(wt).startsWith("-")).toBe(true);
  }));

  /** Rewrite + commit `.gitmodules` as submodule NAME `alias` (≠ its path) with the given `update`. */
  function aliasGitmodules(f: SubmoduleFixture, update: string): void {
    fs.writeFileSync(
      path.join(f.superRepo, ".gitmodules"),
      `[submodule "alias"]\n\tpath = ${f.subPath}\n\turl = file://${f.subRepo}\n\tupdate = ${update}\n`
    );
    f.git(f.superRepo, ["add", ".gitmodules"]);
    f.git(f.superRepo, ["commit", "-qm", `rename submodule, update = ${update}`]);
  }

  it("(#7) `update = !command` in .gitmodules never runs: PWNED absent, warned, recorded failed, no throw", GIT_IT, withFixture((f) => {
    const pwned = path.join(f.base, "PWNED");
    aliasGitmodules(f, `!touch ${pwned}`);
    fs.rmSync(f.subRepo, { recursive: true, force: true });
    const wt = wipWorktree(f, "wt");
    const log: string[][] = [];
    const cap = captureLog();
    let s: SubmoduleSummary;
    try {
      s = provisionSubmodules(f.superRepo, wt, { submodules: true }, { run: isoRun(log) });
    } finally {
      cap.restore();
    }
    expect(fs.existsSync(pwned)).toBe(false);
    // git itself (≥ 2.24) refuses to read a .gitmodules carrying a command `update` — every
    // `git submodule` subcommand dies on it — so the submodule can't be checked out by ANY git; the
    // contract's "checked out at pinned" half of #7 is proven on a non-command strategy below.
    expect(s!.failed).toEqual(["vendor/Lib"]);
    expect(s!.initialized).toEqual([]);
    expect(cap.text()).toMatch(/invalid value for 'submodule\.alias\.update'/);
    expect(log.some(isUpdate)).toBe(false);
  }));

  it("a hostile submodule NAME (`x.update=!touch …`) never reaches a `-c` key: PWNED absent, no throw (real git)", GIT_IT, withFixture((f) => {
    const pwned = path.join(f.base, "PWNED");
    fs.writeFileSync(
      path.join(f.superRepo, ".gitmodules"),
      `[submodule "x.update=!touch ${pwned};"]\n\tpath = ${f.subPath}\n\turl = file://${f.subRepo}\n`
    );
    f.git(f.superRepo, ["add", ".gitmodules"]);
    f.git(f.superRepo, ["commit", "-qm", "hostile name"]);
    const wt = wipWorktree(f, "wt");
    const log: string[][] = [];
    const s = provisionSubmodules(f.superRepo, wt, { submodules: true }, { run: isoRun(log) });
    expect(fs.existsSync(pwned)).toBe(false);
    expect(s.initialized).toEqual([]);
    expect(s.failed).toEqual(["vendor/Lib"]);
    expect(log.some((a) => a.some((x) => x.startsWith("submodule.") && x.includes("touch")))).toBe(false);
  }));

  it("(#7) a .gitmodules update strategy is overridden by the NAME-keyed forced checkout; the local mapping is NAME-keyed too", GIT_IT, withFixture((f) => {
    aliasGitmodules(f, "none"); // honored, this would leave the folder empty
    fs.rmSync(f.subRepo, { recursive: true, force: true }); // only a correctly-keyed LOCAL mapping can succeed
    const wt = wipWorktree(f, "wt");
    const log: string[][] = [];
    const s = provisionSubmodules(f.superRepo, wt, { submodules: true }, { run: isoRun(log) });
    expect(s.initialized).toEqual([{ path: "vendor/Lib", source: "local" }]);
    expect(s.failed).toEqual([]);
    expect(headOf(path.join(wt, "vendor/Lib"))).toBe(f.pinned);
    expect(rawStatus(wt).startsWith(` ${f.pinned} vendor/Lib`)).toBe(true);
    const upd = log.filter(isUpdate);
    expect(upd.length).toBeGreaterThan(0);
    for (const a of upd) expect(a).toContain("submodule.alias.update=checkout");
    expect(log.filter((a) => a.includes(PROTO)).every((a) => a.some((x) => x.startsWith("submodule.alias.url=")))).toBe(true);
    // init recorded the url only — never the `.gitmodules` strategy — in the shared config.
    expect(fs.readFileSync(path.join(f.superRepo, ".git/config"), "utf8")).not.toMatch(/update\s*=/);
  }));

  it("(#8) writes no insteadOf/protocol keys to the shared config and leaves the source module repo alone", GIT_IT, withFixture((f) => {
    const srcSub = path.join(f.superRepo, f.subPath);
    const headBefore = headOf(srcSub);
    const porcelain = () => spawnSync("git", ["-C", srcSub, "status", "--porcelain"], { env: isolatedGitEnv(), encoding: "utf8" }).stdout;
    const statusBefore = porcelain();
    const srcModuleConfig = path.join(f.superRepo, ".git/modules", f.subPath, "config");
    const moduleConfigBefore = fs.readFileSync(srcModuleConfig, "utf8");
    fs.rmSync(f.subRepo, { recursive: true, force: true });
    const wt = wipWorktree(f, "wt");
    const s = provisionSubmodules(f.superRepo, wt, { submodules: true }, { run: isoRun() });
    expect(s.initialized).toHaveLength(1);
    const shared = fs.readFileSync(path.join(f.superRepo, ".git/config"), "utf8");
    expect(shared).not.toMatch(/insteadof/i);
    expect(shared).not.toMatch(/protocol/i);
    expect(headOf(srcSub)).toBe(headBefore);
    expect(porcelain()).toBe(statusBefore);
    expect(fs.readFileSync(srcModuleConfig, "utf8")).toBe(moduleConfigBefore);
  }));

  it("(#9a) upstream gone AND the source module repo lacks the pin → warns, records failed, never throws", GIT_IT, withFixture((f) => {
    pinUnfetchedCommit(f);
    fs.rmSync(f.subRepo, { recursive: true, force: true });
    const wt = headWorktree(f, "wt");
    const cap = captureLog();
    let s: SubmoduleSummary;
    try {
      s = provisionSubmodules(f.superRepo, wt, { submodules: true }, { run: isoRun() });
    } finally {
      cap.restore();
    }
    expect(s!.failed).toEqual(["vendor/Lib"]);
    expect(s!.initialized).toEqual([]);
    expect(cap.text()).toMatch(/provision: submodule vendor\/Lib failed to initialize \(non-fatal\)/);
  }));

  it("(#9b) upstream gone AND no source module repo at all → failed, not thrown", GIT_IT, withFixture((f) => {
    fs.rmSync(f.subRepo, { recursive: true, force: true });
    const wt = headWorktree(f, "wt");
    // The source checkout's module repo disappears (folder + absorbed git dir).
    fs.rmSync(path.join(f.superRepo, f.subPath), { recursive: true, force: true });
    fs.rmSync(path.join(f.superRepo, ".git/modules"), { recursive: true, force: true });
    const s = provisionSubmodules(f.superRepo, wt, { submodules: true }, { run: isoRun() });
    expect(s.failed).toEqual(["vendor/Lib"]);
    expect(s.initialized).toEqual([]);
  }));

  it("(#10) submodules:false → no spawn, skipped:disabled, the submodule stays `-`", GIT_IT, withFixture((f) => {
    const wt = wipWorktree(f, "wt");
    const log: string[][] = [];
    const s = provisionSubmodules(f.superRepo, wt, { submodules: false }, { run: isoRun(log) });
    expect(log).toHaveLength(0);
    expect(s).toEqual({ initialized: [], alreadyInitialized: [], failed: [], skipped: "disabled" });
    expect(rawStatus(wt).startsWith("-")).toBe(true);
  }));

  it("(#12) in place (workspaceDir === root) → no spawn, skipped:in-place", GIT_IT, withFixture((f) => {
    const log: string[][] = [];
    const s = provisionSubmodules(f.superRepo, f.superRepo, { submodules: true }, { run: isoRun(log) });
    expect(log).toHaveLength(0);
    expect(s.skipped).toBe("in-place");
  }));

  it("(#20) nested submodules are initialized recursively, each from its local module repo", GIT_IT, withFixture((f) => {
    // A new upstream `inner`, added as submodule `inner` inside the sub's upstream.
    const innerRepo = path.join(f.base, "inner");
    fs.mkdirSync(innerRepo);
    f.git(innerRepo, ["init", "-q"]);
    fs.writeFileSync(path.join(innerRepo, "inner.txt"), "inner\n");
    f.git(innerRepo, ["add", "."]);
    f.git(innerRepo, ["commit", "-qm", "inner"]);
    f.git(f.subRepo, ["submodule", "add", "-q", `file://${innerRepo}`, "inner"]);
    f.git(f.subRepo, ["commit", "-qm", "add inner"]);
    const subWithInner = f.git(f.subRepo, ["rev-parse", "HEAD"]);
    // Move the source checkout's vendor/Lib there, with `inner` initialized, and pin it.
    const srcSub = path.join(f.superRepo, f.subPath);
    f.git(srcSub, ["fetch", "-q", "origin"]);
    f.git(srcSub, ["checkout", "-q", subWithInner]);
    f.git(srcSub, ["submodule", "update", "--init", "-q"]);
    f.git(f.superRepo, ["add", f.subPath]);
    f.git(f.superRepo, ["commit", "-qm", "pin sub with inner"]);
    fs.rmSync(f.subRepo, { recursive: true, force: true });
    fs.rmSync(innerRepo, { recursive: true, force: true });

    const wt = wipWorktree(f, "wt");
    const s = provisionSubmodules(f.superRepo, wt, { submodules: true }, { run: isoRun() });
    expect(s.failed).toEqual([]);
    expect(s.initialized).toContainEqual({ path: "vendor/Lib", source: "local" });
    expect(s.initialized).toContainEqual({ path: "vendor/Lib/inner", source: "local" });
    expect(fs.existsSync(path.join(wt, "vendor/Lib/lib.txt"))).toBe(true);
    expect(fs.readFileSync(path.join(wt, "vendor/Lib/inner/inner.txt"), "utf8")).toBe("inner\n");
    // Idempotent at depth too.
    const again = provisionSubmodules(f.superRepo, wt, { submodules: true }, { run: isoRun() });
    expect(again.initialized).toEqual([]);
    expect(again.alreadyInitialized).toEqual(["vendor/Lib", "vendor/Lib/inner"]);
  }));
});

describe("provisionSubmodules — the REAL default runner (no `run` seam), contract verify step 5", () => {
  it("OK1 offline init · OK2 idempotent · OK3 enabled:false still inits and no-.gitmodules keeps the old shape", GIT_IT, () => {
    // Exactly the demo's environment: only global/system config switched off, default git runner.
    const prior = { g: process.env.GIT_CONFIG_GLOBAL, n: process.env.GIT_CONFIG_NOSYSTEM };
    process.env.GIT_CONFIG_GLOBAL = os.devNull;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    const f = makeSubmoduleFixture();
    try {
      fs.rmSync(f.subRepo, { recursive: true, force: true });
      const wt = path.join(f.base, "wt");
      expect(addWipWorktree(f.superRepo, wt).ok).toBe(true);
      const s1 = provisionSubmodules(f.superRepo, wt, { submodules: true });
      expect(rawStatus(wt).startsWith(" " + f.pinned + " vendor/Lib")).toBe(true);
      expect(fs.readFileSync(path.join(wt, "vendor/Lib/lib.txt"), "utf8")).toBe("v1\n");
      expect(s1.initialized).toEqual([{ path: "vendor/Lib", source: "local" }]); // OK1
      const s2 = provisionSubmodules(f.superRepo, wt, { submodules: true });
      expect(s2.initialized).toEqual([]);
      expect(s2.alreadyInitialized).toContain("vendor/Lib");
      expect(s2.failed).toEqual([]); // OK2
      const wt2 = path.join(f.base, "wt2");
      expect(addWipWorktree(f.superRepo, wt2).ok).toBe(true);
      const p = provisionWorkspaceDeps(f.superRepo, wt2, { enabled: false, dirs: ["node_modules"], submodules: true });
      const a = fs.mkdtempSync(path.join(os.tmpdir(), "nogm-a-"));
      const b = fs.mkdtempSync(path.join(os.tmpdir(), "nogm-b-"));
      const q = provisionWorkspaceDeps(a, b, { enabled: true, dirs: ["node_modules"], submodules: true });
      fs.rmSync(a, { recursive: true, force: true });
      fs.rmSync(b, { recursive: true, force: true });
      expect(p.copied).toEqual([]);
      expect(p.submodules?.initialized?.[0]?.source).toBe("local");
      expect(fs.existsSync(path.join(wt2, "vendor/Lib/lib.txt"))).toBe(true);
      expect("submodules" in q).toBe(false); // OK3
    } finally {
      f.cleanup();
      if (prior.g === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prior.g;
      if (prior.n === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = prior.n;
    }
  });
});

describe("provisionSubmodules — no .gitmodules", () => {
  it("(#11) spawns nothing and returns skipped:no-gitmodules; provisionWorkspaceDeps keeps its old shape", () => {
    const a = fs.mkdtempSync(path.join(os.tmpdir(), "nogm-src-"));
    const b = fs.mkdtempSync(path.join(os.tmpdir(), "nogm-wt-"));
    try {
      const log: string[][] = [];
      const s = provisionSubmodules(a, b, { submodules: true }, { run: isoRun(log) });
      expect(log).toHaveLength(0);
      expect(s.skipped).toBe("no-gitmodules");
      fs.mkdirSync(path.join(a, "node_modules"));
      const summary = provisionWorkspaceDeps(a, b, { enabled: true, dirs: ["node_modules"], submodules: true }, { run: isoRun(log) });
      expect(summary.copied).toEqual(["node_modules"]);
      expect(log.some((argv) => argv[0] === "git")).toBe(false);
      expect("submodules" in summary).toBe(false);
      expect(Object.keys(summary).sort()).toEqual(["copied", "failed", "pruned", "skipped", "unprovisioned"]);
    } finally {
      fs.rmSync(a, { recursive: true, force: true });
      fs.rmSync(b, { recursive: true, force: true });
    }
  });

  it("(#11) a real git linked worktree without .gitmodules: still no git spawn", () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nogm-repo-")));
    try {
      const g = (args: string[]) => spawnSync("git", args, { cwd: repo, env: isolatedGitEnv(), encoding: "utf8" });
      g(["init", "-q"]);
      g(["commit", "--allow-empty", "-qm", "x"]);
      const wt = path.join(repo, "..", path.basename(repo) + "-wt");
      g(["worktree", "add", "-q", "--detach", wt]);
      const log: string[][] = [];
      const summary = provisionWorkspaceDeps(repo, wt, { enabled: false, dirs: ["node_modules"], submodules: true }, { run: isoRun(log) });
      expect(log).toHaveLength(0);
      expect("submodules" in summary).toBe(false);
      fs.rmSync(wt, { recursive: true, force: true });
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

// ── Fake-run tests: argv shape + failure paths, no git at all ─────────────────────────────────────
describe("provisionSubmodules — fake run", () => {
  const ROOT = "/src/proj";
  const WT = "/src/proj-wt";
  const SHA = "a".repeat(40);
  const LOCAL = "/src/proj/.git/modules/libname";
  const URL = "https://example.com/lib.git";

  /** Answers the submodule step's git calls; `update` decides the clone's fate. */
  function fakeRun(opts: { local: boolean; hasCommit?: boolean; update?: "ok" | "fail" | "throw" }) {
    const log: string[][] = [];
    const run: Run = (argv) => {
      log.push(argv);
      const has = (s: string) => argv.includes(s);
      if (has("rev-parse") && has("HEAD")) return { ok: true, out: `${SHA}\n` }; // checked out at the pin
      if (has("status")) return { ok: true, out: `-${SHA} vendor/Lib\n` };
      if (has("--get-regexp")) return { ok: true, out: "submodule.libname.path vendor/Lib\n" };
      if (has("--show-toplevel")) return opts.local ? { ok: true, out: `${path.join(ROOT, "vendor/Lib")}\n${LOCAL}\n` } : { ok: false, out: "not a repo" };
      if (has("--git-common-dir")) return { ok: true, out: `${ROOT}/.git\n` };
      if (has("--absolute-git-dir")) return { ok: false, out: "no such dir" };
      if (has("cat-file")) return { ok: opts.hasCommit ?? true, out: "" };
      if (has("update")) {
        if (opts.update === "throw") throw new Error("spawn exploded");
        return opts.update === "fail" ? { ok: false, out: "fatal: clone failed" } : { ok: true, out: "" };
      }
      if (has("--get") && has("remote.origin.url")) return { ok: true, out: `${URL}\n` };
      return { ok: true, out: "" };
    };
    const deps: ProvisionDeps = { run, gitmodulesExists: (d) => d === WT };
    return { log, deps };
  }

  it("(#6) protocol.file.allow only ever rides with the Sparra-derived local repo: never the URL, never --recursive", () => {
    const { log, deps } = fakeRun({ local: true });
    const s = provisionSubmodules(ROOT, WT, { submodules: true }, deps);
    expect(s.initialized).toEqual([{ path: "vendor/Lib", source: "local" }]);
    const allowed = log.filter((a) => a.includes(PROTO));
    expect(allowed).toHaveLength(1);
    for (const a of allowed) {
      expect(a).toContain(`submodule.libname.url=${LOCAL}`); // keyed by NAME, pointed at the local repo
      expect(a.join(" ")).not.toContain(URL);
      expect(a.join(" ")).not.toMatch(/insteadOf/i);
      expect(a).not.toContain("--recursive");
      expect(a.slice(-2)).toEqual(["--", "vendor/Lib"]); // single path
    }
    for (const a of log.filter(isUpdate)) expect(a).toContain("submodule.libname.update=checkout");
  });

  it("(#5) the network fallback argv carries no protocol.file.allow and still forces update=checkout", () => {
    const { log, deps } = fakeRun({ local: true, hasCommit: false });
    const s = provisionSubmodules(ROOT, WT, { submodules: true }, deps);
    expect(s.initialized).toEqual([{ path: "vendor/Lib", source: "network" }]);
    const upd = log.filter(isUpdate);
    expect(upd).toHaveLength(1);
    expect(upd[0]).not.toContain(PROTO);
    expect(upd[0]).toContain("submodule.libname.update=checkout");
    expect(upd[0]).not.toContain("--recursive");
    expect(log.some((a) => a.includes(PROTO))).toBe(false);
  });

  it("(#9) a run that returns ok:false → warn, failed, initialized excludes it, no throw", () => {
    const { deps } = fakeRun({ local: true, update: "fail" });
    const cap = captureLog();
    let s: SubmoduleSummary;
    try {
      s = provisionSubmodules(ROOT, WT, { submodules: true }, deps);
    } finally {
      cap.restore();
    }
    expect(s!.failed).toEqual(["vendor/Lib"]);
    expect(s!.initialized).toEqual([]);
    expect(cap.text()).toMatch(/provision: submodule vendor\/Lib failed to initialize \(non-fatal\).*clone failed/);
  });

  it("(#9) a run that THROWS → warn, failed, no throw", () => {
    const { deps } = fakeRun({ local: false, update: "throw" });
    const cap = captureLog();
    let s: SubmoduleSummary;
    try {
      expect(() => (s = provisionSubmodules(ROOT, WT, { submodules: true }, deps))).not.toThrow();
    } finally {
      cap.restore();
    }
    expect(s!.failed).toEqual(["vendor/Lib"]);
    expect(s!.initialized).toEqual([]);
    expect(cap.text()).toMatch(/spawn exploded/);
  });

  it("a submodule NAME carrying `=` (could re-key the `-c` override) is refused: no update spawned, failed, warned", () => {
    const log: string[][] = [];
    const run: Run = (argv) => {
      log.push(argv);
      if (argv.includes("status")) return { ok: true, out: `-${SHA} vendor/Lib\n` };
      if (argv.includes("--get-regexp")) return { ok: true, out: "submodule.x.update=!touch /tmp/pwned;.path vendor/Lib\n" };
      return { ok: true, out: "" };
    };
    const cap = captureLog();
    let s: SubmoduleSummary;
    try {
      s = provisionSubmodules(ROOT, WT, { submodules: true }, { run, gitmodulesExists: (d) => d === WT });
    } finally {
      cap.restore();
    }
    expect(s!.failed).toEqual(["vendor/Lib"]);
    expect(s!.initialized).toEqual([]);
    expect(log.some((a) => a.includes("init") || a.includes("update") || a.some((x) => x.includes("pwned")))).toBe(false);
    expect(cap.text()).toMatch(/unsupported name/);
  });

  it("a submodule NAME with a `..` segment (would escape .git/modules) is refused before any lookup", () => {
    const log: string[][] = [];
    const run: Run = (argv) => {
      log.push(argv);
      if (argv.includes("status")) return { ok: true, out: `-${SHA} vendor/Lib\n` };
      if (argv.includes("--get-regexp")) return { ok: true, out: "submodule.../../elsewhere.path vendor/Lib\n" };
      return { ok: true, out: "" };
    };
    const s = provisionSubmodules(ROOT, WT, { submodules: true }, { run, gitmodulesExists: (d) => d === WT });
    expect(s.failed).toEqual(["vendor/Lib"]);
    expect(log).toHaveLength(2); // status + the name lookup only
  });

  it("a failing `submodule status` is non-fatal too", () => {
    const deps: ProvisionDeps = { run: () => ({ ok: false, out: "fatal: boom" }), gitmodulesExists: () => true };
    const s = provisionSubmodules(ROOT, WT, { submodules: true }, deps);
    expect(s.failed.length).toBe(1);
    expect(s.initialized).toEqual([]);
  });

  it("an EMPTY source folder (rev-parse resolves to the superproject) is not taken as the module repo", () => {
    const log: string[][] = [];
    const run: Run = (argv) => {
      log.push(argv);
      if (argv.includes("rev-parse") && argv.includes("HEAD")) return { ok: true, out: `${SHA}\n` };
      if (argv.includes("status")) return { ok: true, out: `-${SHA} vendor/Lib\n` };
      if (argv.includes("--show-toplevel")) return { ok: true, out: `${ROOT}\n${ROOT}/.git\n` }; // the SUPERPROJECT
      if (argv.includes("--absolute-git-dir")) return { ok: false, out: "" };
      if (argv.includes("--git-common-dir")) return { ok: true, out: `${ROOT}/.git\n` };
      return { ok: true, out: "" };
    };
    const s = provisionSubmodules(ROOT, WT, { submodules: true }, { run, gitmodulesExists: (d) => d === WT });
    expect(log.some((a) => a.includes("cat-file") && a.includes(`${ROOT}/.git`))).toBe(false);
    expect(s.initialized).toEqual([{ path: "vendor/Lib", source: "network" }]);
  });

  it("(#21) provisionWorkspaceDeps sets summary.submodules only when .gitmodules exists, enabled or not", () => {
    const { deps } = fakeRun({ local: true });
    const on = provisionWorkspaceDeps(ROOT, WT, { enabled: true, dirs: [], submodules: true }, { ...deps, exists: () => false, nodeScanFs: { listDirs: () => [], readFile: () => null, exists: () => false } });
    expect(on.submodules?.initialized).toEqual([{ path: "vendor/Lib", source: "local" }]);
    const off = provisionWorkspaceDeps(ROOT, WT, { enabled: false, dirs: ["node_modules"], submodules: true }, { ...fakeRun({ local: true }).deps, exists: () => true });
    expect(off.copied).toEqual([]);
    expect(off.submodules?.initialized).toEqual([{ path: "vendor/Lib", source: "local" }]);
    const disabled = provisionWorkspaceDeps(ROOT, WT, { enabled: false, dirs: [], submodules: false }, fakeRun({ local: true }).deps);
    expect(disabled.submodules?.skipped).toBe("disabled");
    const undef = provisionWorkspaceDeps(ROOT, WT, { enabled: false, dirs: [] }, fakeRun({ local: true }).deps);
    expect(undef.submodules?.initialized).toHaveLength(1); // absent knob ⇒ on
  });
});

describe("provisionWorkspaceDeps — summary.submodules on real worktrees (#21)", () => {
  it("enabled:true → init recorded; enabled:false → no copy, still initialized; submodules:false → disabled", GIT_IT, withFixture((f) => {
    fs.mkdirSync(path.join(f.superRepo, "node_modules"));
    fs.writeFileSync(path.join(f.superRepo, "node_modules", "x.js"), "x\n");
    fs.writeFileSync(path.join(f.superRepo, ".gitignore"), "node_modules/\n");

    const w1 = wipWorktree(f, "w1");
    const s1 = provisionWorkspaceDeps(f.superRepo, w1, { enabled: true, dirs: ["node_modules"], submodules: true }, { run: isoRun() });
    expect(s1.copied).toEqual(["node_modules"]);
    expect(s1.submodules?.initialized).toEqual([{ path: "vendor/Lib", source: "local" }]);

    const w2 = wipWorktree(f, "w2");
    const s2 = provisionWorkspaceDeps(f.superRepo, w2, { enabled: false, dirs: ["node_modules"], submodules: true }, { run: isoRun() });
    expect(s2.copied).toEqual([]);
    expect(fs.existsSync(path.join(w2, "node_modules"))).toBe(false);
    expect(s2.submodules?.initialized).toEqual([{ path: "vendor/Lib", source: "local" }]);
    expect(fs.existsSync(path.join(w2, "vendor/Lib/lib.txt"))).toBe(true);

    const w3 = wipWorktree(f, "w3");
    const s3 = provisionWorkspaceDeps(f.superRepo, w3, { enabled: true, dirs: ["node_modules"], submodules: false }, { run: isoRun() });
    expect(s3.submodules?.skipped).toBe("disabled");
    expect(rawStatus(w3).startsWith("-")).toBe(true);
  }));
});

// ── Call sites ──────────────────────────────────────────────────────────────────────────────────
const EVAL_JSON =
  '```json\n{"assertions":[{"id":1,"pass":true,"evidence":"ok"}],' +
  '"scores":{"design":90,"originality":80,"craft":90,"functionality":90},"verdict":"pass","blocking":[],"notes":"good"}\n```';

/** A fake session recording each request — and whether the submodule was populated when it ran. */
function recorder() {
  const calls: Array<RunSessionParams & { libSeen: boolean }> = [];
  const fn = async (p: RunSessionParams): Promise<RunResult> => {
    calls.push({ ...p, libSeen: !!p.cwd && fs.existsSync(path.join(p.cwd, "vendor/Lib/lib.txt")) });
    return {
      ok: true,
      subtype: "success",
      resultText: p.role.includes("evaluator") ? EVAL_JSON : "done",
      sessionId: "r",
      costUsd: 0,
      tokens: 7,
      numTurns: 1,
      hitMaxTurns: false,
      hitBudget: false,
      errors: [],
      tracePath: "",
    };
  };
  return { calls, fn };
}

const cleanIntegrityDeps: IntegrityDeps = {
  listArtifactFiles: () => [],
  readFile: () => null,
  writeFile: () => {},
  removeFile: () => {},
};

async function makeCtx(root?: string): Promise<{ ctx: Ctx; dir: string }> {
  const dir = root ?? fs.mkdtempSync(path.join(os.tmpdir(), "sparra-smprov-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  const store = StateStore.create(paths, "greenfield");
  fs.writeFileSync(paths.holdout, "# Holdout\n\n- a hidden criterion\n");
  return { ctx: { root: dir, paths, config: defaultConfig(), store }, dir };
}

const emptySummary = () => ({ copied: [], skipped: [], failed: [], pruned: [], unprovisioned: [] });
const realProvision: typeof provisionWorkspaceDeps = (root, ws, cfg) => provisionWorkspaceDeps(root, ws, cfg, { run: isoRun() });

describe("runRole — submodules on the eval/unit worktree paths (#14, #15)", () => {
  it("(#14) enabled=false on a linked worktree → provisionSubmodulesFn(depSource, workspace, cfg) once; provisionFn not called", GIT_IT, withFixture(async (f) => {
    const { ctx, dir } = await makeCtx();
    try {
      ctx.config.git.provisionDeps.enabled = false;
      const wt = headWorktree(f, "wt");
      const provisionFn = vi.fn(emptySummary);
      const provisionSubmodulesFn = vi.fn(() => ({ initialized: [], alreadyInitialized: [], failed: [] }));
      await runRole({ ctx, roleKind: "evaluator", brief: "grade", workspace: wt, runSessionFn: recorder().fn, provisionFn, provisionSubmodulesFn, integrityDeps: cleanIntegrityDeps });
      expect(provisionFn).not.toHaveBeenCalled();
      expect(provisionSubmodulesFn).toHaveBeenCalledTimes(1);
      expect(provisionSubmodulesFn).toHaveBeenCalledWith(ctx.root, wt, ctx.config.git.provisionDeps);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  it("(#14) enabled=true → provisionFn once with submodules===true; provisionSubmodulesFn NOT called (no double init)", GIT_IT, withFixture(async (f) => {
    const { ctx, dir } = await makeCtx();
    try {
      const wt = headWorktree(f, "wt");
      const provisionFn = vi.fn(emptySummary);
      const provisionSubmodulesFn = vi.fn(() => ({ initialized: [], alreadyInitialized: [], failed: [] }));
      await runRole({ ctx, roleKind: "evaluator", brief: "grade", workspace: wt, runSessionFn: recorder().fn, provisionFn, provisionSubmodulesFn, integrityDeps: cleanIntegrityDeps });
      expect(provisionFn).toHaveBeenCalledTimes(1);
      const cfg = (provisionFn.mock.calls[0] as unknown as [string, string, { submodules: boolean }])[2];
      expect(cfg.submodules).toBe(true);
      expect(provisionSubmodulesFn).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  it("(#15) in place → neither seam is called", GIT_IT, async () => {
    const { ctx, dir } = await makeCtx();
    try {
      const provisionFn = vi.fn(emptySummary);
      const provisionSubmodulesFn = vi.fn(() => ({ initialized: [], alreadyInitialized: [], failed: [] }));
      await runRole({ ctx, roleKind: "evaluator", brief: "grade", runSessionFn: recorder().fn, provisionFn, provisionSubmodulesFn });
      expect(provisionFn).not.toHaveBeenCalled();
      expect(provisionSubmodulesFn).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(#15) useWorktree: the WIP eval worktree is provisioned with a POPULATED submodule before the judge runs (real git)", GIT_IT, withFixture(async (f) => {
    const { ctx, dir } = await makeCtx(); // ctx.root ≠ the graded project: the source is f.superRepo
    try {
      fs.rmSync(f.subRepo, { recursive: true, force: true }); // offline
      const rec = recorder();
      const provisionFn = vi.fn(realProvision);
      // Clean integrity seam: flagging a populated submodule as an exercise "write" is unit sm-integrity's defect.
      const res = await runRole({ ctx, roleKind: "evaluator", brief: "grade", workspace: f.superRepo, useWorktree: true, runSessionFn: rec.fn, provisionFn, integrityDeps: cleanIntegrityDeps });
      expect(res.ok).toBe(true);
      const call = rec.calls[0]!;
      expect(path.resolve(call.cwd!)).not.toBe(path.resolve(f.superRepo));
      expect(provisionFn).toHaveBeenCalledWith(f.superRepo, call.cwd, ctx.config.git.provisionDeps);
      expect(call.libSeen).toBe(true);
      const summary = provisionFn.mock.results[0]!.value as ReturnType<typeof provisionWorkspaceDeps>;
      expect(summary.submodules?.initialized).toEqual([{ path: "vendor/Lib", source: "local" }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  it("(#15) unitWorktree: the persistent generator tree is provisioned with a POPULATED submodule (real git)", GIT_IT, withFixture(async (f) => {
    const { ctx } = await makeCtx(f.superRepo);
    fs.writeFileSync(path.join(f.superRepo, ".gitignore"), ".sparra/\n");
    f.git(f.superRepo, ["add", ".gitignore"]);
    f.git(f.superRepo, ["commit", "-qm", "ignore .sparra"]);
    fs.rmSync(f.subRepo, { recursive: true, force: true }); // offline
    const rec = recorder();
    const provisionFn = vi.fn(realProvision);
    await runRole({ ctx, roleKind: "generator", brief: "build", unitWorktree: "u1", runSessionFn: rec.fn, provisionFn });
    const call = rec.calls[0]!;
    expect(path.resolve(call.cwd!)).not.toBe(path.resolve(f.superRepo));
    expect(provisionFn).toHaveBeenCalledWith(f.superRepo, call.cwd, ctx.config.git.provisionDeps);
    expect(call.libSeen).toBe(true);
    const rec2 = ctx.store.data.build.unitWorktrees?.u1;
    if (rec2) spawnSync("git", ["-C", f.superRepo, "worktree", "remove", "--force", rec2.dir], { env: isolatedGitEnv() });
    if (rec2) fs.rmSync(rec2.dir, { recursive: true, force: true });
  }));
});

describe("build / baseline / measure call sites (#16)", () => {
  it("build: provisionWorkspaceDeps once with (root, workspaceDir, cfg) carrying submodules===true even when enabled=false", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-smbuild-"));
    try {
      const paths = new Paths(dir);
      await paths.ensureScaffold();
      fs.writeFileSync(paths.frozenPlan, "# Plan\nBuild some things.\n");
      const store = StateStore.create(paths, "greenfield");
      store.data.phase = "frozen";
      const config = defaultConfig();
      config.build = { ...config.build, maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 };
      config.git.provisionDeps.enabled = false;
      const ctx: Ctx = { root: dir, paths, config, store };
      const wt = dir + "-wt";
      const calls: Array<{ root: string; ws: string; cfg: { enabled: boolean; submodules?: boolean } }> = [];
      const genOut = (): GenerateOutput => ({ report: "", deviations: [], sessionId: "g", hitMaxTurns: false, hitBudget: false, costUsd: 0.001, tokens: 100 });
      const evalOut = (): EvalOutput => ({
        verdict: { assertions: [], scores: { design: 80, originality: 80, craft: 80, functionality: 80 }, weightedTotal: 90, verdict: "pass", blocking: [], notes: "n" },
        raw: "",
        sessionId: "e",
        costUsd: 0.001,
        tokens: 100,
      });
      const deps: Partial<BuildDeps> = {
        ensureAutoProbed: async () => {},
        negotiateContract: async () => ({ text: "contract", agreed: true, tracesUsed: 0 }),
        recordDeviations: async () => ({ changelog: 0, proposals: 0 }),
        reconcilePlan: async () => {},
        prepareWorkspace: () => ({ dir: wt, branch: "sparra/test", note: "t" }),
        provisionWorkspaceDeps: (root, ws, cfg) => {
          calls.push({ root, ws, cfg });
          return emptySummary();
        },
        prewarmSwiftPackages: () => ({ ran: false, ok: false, skipped: "not-a-swift-package" }),
        decompose: async () => [{ id: "item-001", title: "first", summary: "", dependsOn: [], rationale: "" }],
        generateItem: async () => genOut(),
        evaluateItem: async () => evalOut(),
      };
      await cmdBuild(ctx, {}, deps);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.root).toBe(ctx.root);
      expect(calls[0]!.ws).toBe(wt);
      expect(calls[0]!.cfg.enabled).toBe(false);
      expect(calls[0]!.cfg.submodules).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("baseline: the verified-baseline worktree has a POPULATED submodule when the command runs (real git)", GIT_IT, withFixture(async (f) => {
    const { ctx, dir } = await makeCtx();
    try {
      fs.rmSync(f.subRepo, { recursive: true, force: true }); // offline
      let libSeen: boolean | undefined;
      let cwdSeen = "";
      const deps: VerifiedBaselineDeps = {
        resolveRefFn: (d, ref) => spawnSync("git", ["-C", d, "rev-parse", ref], { env: isolatedGitEnv(), encoding: "utf8" }).stdout.trim() || null,
        addDetachedWorktreeFn: addDetachedWorktreeAt,
        provisionFn: realProvision,
        runCommandFn: async (_cmd, cwd) => {
          cwdSeen = cwd;
          libSeen = fs.existsSync(path.join(cwd, "vendor/Lib/lib.txt"));
          return { exitCode: 0, combined: "ok" };
        },
        removeWorktreeFn: () => ({ ok: true, out: "" }), // teardown is sm-remove's concern
        worktreeDirFn: () => path.join(f.base, "baseline-wt"),
      };
      const manifest = await computeVerifiedBaseline(ctx, f.superRepo, "npm test", "HEAD", deps);
      expect(manifest).not.toMatch(/^UNAVAILABLE/);
      expect(cwdSeen).toBe(path.join(f.base, "baseline-wt"));
      expect(libSeen).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  describe("measure --worktree", () => {
    const makeMeasureCtx = (enabled: boolean): Ctx => {
      const paths = new Paths("/proj");
      const config = defaultConfig();
      config.measure = { ...config.measure, enabled: true, command: "npm run qa:metrics" };
      config.git.provisionDeps.enabled = enabled;
      return { root: "/proj", paths, config, store: StateStore.create(paths, "greenfield") };
    };
    const measureDeps = (): MeasureDeps => {
      const store: Record<string, string> = {};
      return {
        exec: async (_ws, command) => ({ ran: true, command, exitCode: 0, stdout: `{"metrics": {"p50_ms": 1}}`, stderr: "", timedOut: false }),
        readFile: async (file) => store[file] ?? null,
        writeFile: async (file, c) => {
          store[file] = c;
        },
      };
    };
    const seams = () => ({
      provisionFn: vi.fn(emptySummary),
      provisionSubmodulesFn: vi.fn(() => ({ initialized: [], alreadyInitialized: [], failed: [] })),
      addWorktreeFn: vi.fn(() => ({ ok: true, out: "" })),
      removeWorktreeFn: vi.fn(() => ({ ok: true, out: "" })),
      isLinkedWorktreeFn: vi.fn(() => true),
      worktreeDirFn: () => "/proj-measure-wt",
    });
    /** cmdMeasure prints its rendered report straight to stdout — keep the test output clean. */
    const quietMeasure = async (...args: Parameters<typeof cmdMeasure>) => {
      const cap = captureLog();
      try {
        return await cmdMeasure(...args);
      } finally {
        cap.restore();
      }
    };

    it("enabled=true → provisionFn (submodules included), provisionSubmodulesFn not called", async () => {
      const ctx = makeMeasureCtx(true);
      const s = seams();
      await quietMeasure(ctx, { worktree: true }, { ...s, measureDeps: measureDeps() });
      expect(s.provisionFn).toHaveBeenCalledTimes(1);
      expect(s.provisionFn).toHaveBeenCalledWith("/proj", "/proj-measure-wt", ctx.config.git.provisionDeps);
      expect(s.provisionSubmodulesFn).not.toHaveBeenCalled();
    });

    it("enabled=false → provisionSubmodulesFn(src, wtDir, cfg), provisionFn not called", async () => {
      const ctx = makeMeasureCtx(false);
      const s = seams();
      await quietMeasure(ctx, { worktree: true }, { ...s, measureDeps: measureDeps() });
      expect(s.provisionFn).not.toHaveBeenCalled();
      expect(s.provisionSubmodulesFn).toHaveBeenCalledTimes(1);
      expect(s.provisionSubmodulesFn).toHaveBeenCalledWith("/proj", "/proj-measure-wt", ctx.config.git.provisionDeps);
    });

    it("not a linked worktree → neither seam", async () => {
      const ctx = makeMeasureCtx(false);
      const s = { ...seams(), isLinkedWorktreeFn: vi.fn(() => false) };
      await quietMeasure(ctx, { worktree: true }, { ...s, measureDeps: measureDeps() });
      expect(s.provisionFn).not.toHaveBeenCalled();
      expect(s.provisionSubmodulesFn).not.toHaveBeenCalled();
    });
  });
});
