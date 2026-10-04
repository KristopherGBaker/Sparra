import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { loadCtxForRole, type Ctx } from "../src/context.ts";
import { runConduct, resumeConduct, type ConductDeps, type ConductOptions } from "../src/conduct/run.ts";
import { conductRunBranch, conductMergeWorktreeDir, realLandingGit } from "../src/conduct/merge.ts";
import { runStatePath } from "../src/conduct/runState.ts";
import type { UnitStateEntry } from "../src/conduct/types.ts";
import { defaultUnitWorktreeDir } from "../src/build/unitWorktree.ts";
import { addNamedWorktree, mergeOrRebaseInProgress } from "../src/util/git.ts";
import type { ParentSummary, RunRoleSpec } from "../conductors/core/index.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

/**
 * Conduct dependency STACKING against real git in throwaway temp repos (vitest "real-git" project):
 * a dependent's unit worktree is cut from its dependency's branch after the dependency's accepted WIP
 * is committed onto that branch (the one implicit commit), multi-dependency merges, a stacking
 * conflict → `blocked`, and `--merge` landing a stack dependency-first. Every model call is FAKED
 * (decomposer session fn + a runRole that creates/reuses the real unit worktree and writes WIP);
 * `git.agentCommits` is `template`, so no committer session runs. No real `sparra` bin is spawned.
 */
const GIT_IT = { timeout: 30_000 };
const noProbe = async (): Promise<void> => {};

function g(dir: string, args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" });
}

function makeRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-cstack-")));
  g(dir, ["init"]);
  g(dir, ["config", "user.email", "t@t"]);
  g(dir, ["config", "user.name", "t"]);
  fs.writeFileSync(path.join(dir, ".gitignore"), ".sparra/\n");
  fs.writeFileSync(path.join(dir, "base.txt"), "base\n");
  g(dir, ["add", "-A"]);
  g(dir, ["commit", "-m", "base"]);
  g(dir, ["branch", "-M", "main"]);
  return dir;
}

/** Remove the repo and every sibling worktree dir it spawned (`<repo>-unit-*`, `<repo>-merge-*`). */
function cleanup(repo: string): void {
  const parent = path.dirname(repo);
  const base = path.basename(repo);
  for (const name of fs.readdirSync(parent)) {
    if (name === base || name.startsWith(`${base}-`)) fs.rmSync(path.join(parent, name), { recursive: true, force: true });
  }
}

async function makeCtx(root: string): Promise<Ctx> {
  const ctx = await loadCtxForRole(root, { probeAuto: noProbe });
  ctx.config.git.agentCommits = "template";
  ctx.config.build.maxRoundsPerItem = 1;
  return ctx;
}

function argVal(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
function kindOf(args: string[]): string {
  const i = args.indexOf("--kind");
  return i >= 0 ? args[i + 1]! : args[0] === "eval" ? "evaluator" : "?";
}
function summary(o: Partial<ParentSummary>): ParentSummary {
  return { roleKind: "generator", backend: "stub", model: "stub-1", ok: true, errors: [], tokens: 0, costUsd: 0, ...o };
}
function decomposer(units: Array<{ id: string; dependsOn?: string[] }>): (p: RunSessionParams) => Promise<RunResult> {
  return async () => ({
    ok: true,
    subtype: "success",
    resultText:
      "```json\n" + JSON.stringify(units.map((u) => ({ title: `Build ${u.id}`, summary: "s", rationale: "r", dependsOn: [], ...u }))) + "\n```",
    sessionId: "d",
    costUsd: 0,
    tokens: 1,
    numTurns: 1,
    hitMaxTurns: false,
    hitBudget: false,
    errors: [],
    tracePath: "",
  });
}

/** What each unit's generator found in its worktree when it STARTED (before writing its own WIP). */
type StartSnapshot = Record<string, { files: string[]; preCreated: boolean }>;

/**
 * A fake runRole: the generator REUSES a pre-created (stacked) worktree or creates it from HEAD — what
 * the real subprocess does through the registry — snapshots the tree, then writes `wip[unit]` files as
 * uncommitted WIP. Contract roles agree; the evaluator passes cross-model.
 */
function fakeRunner(wip: Record<string, Record<string, string>>, seen: StartSnapshot, specs: RunRoleSpec[]): (spec: RunRoleSpec) => Promise<ParentSummary> {
  return async (spec: RunRoleSpec) => {
    specs.push(spec);
    const kind = kindOf(spec.args);
    const unit = spec.env?.SPARRA_CONDUCT_UNIT as string;
    if (kind === "contract-generator") {
      const out = argVal(spec.args, "--contract") ?? argVal(spec.args, "--out");
      if (out) fs.writeFileSync(out, "CONTRACT\n");
      return summary({ roleKind: "contract-generator", ...(out ? { outPath: out } : {}) });
    }
    if (kind === "contract-evaluator") return summary({ roleKind: "contract-evaluator", contractAgreed: true });
    if (kind === "generator") {
      const name = argVal(spec.args, "--unit-worktree")!;
      const wtDir = defaultUnitWorktreeDir(spec.cwd!, name);
      const branch = `sparra/${name}`;
      const preCreated = fs.existsSync(wtDir);
      if (!preCreated) addNamedWorktree(spec.cwd!, wtDir, branch);
      seen[unit] = { files: fs.readdirSync(wtDir).filter((f) => f !== ".git").sort(), preCreated };
      for (const [f, c] of Object.entries(wip[unit] ?? {})) fs.writeFileSync(path.join(wtDir, f), c);
      return summary({ roleKind: "generator", filesChanged: 1, unitWorktree: { name, dir: wtDir, branch, created: !preCreated } });
    }
    return summary({ roleKind: "evaluator", verdict: "pass", sameModelGrade: false, weightedTotal: 95 });
  };
}

const OPTS = (o: Partial<ConductOptions> = {}): ConductOptions => ({ prompt: "build", maxUnits: 4, concurrency: 2, dryRun: false, ...o });
const unit = (units: UnitStateEntry[], id: string): UnitStateEntry => units.find((u) => u.id === id)!;
/** Commit subjects+bodies on `branch` that are not on `main`. */
function commitsOnly(repo: string, branch: string): string[] {
  return g(repo, ["log", "--format=%B%x00", `main..${branch}`]).split("\0").map((s) => s.trim()).filter(Boolean);
}

describe("conduct stacking — a dependent starts on its dependency's accepted work (assertion 9)", () => {
  it("commits u1's WIP onto ITS branch only; u2's worktree holds a.txt at start; main untouched; an un-depended unit stays uncommitted", GIT_IT, async () => {
    const repo = makeRepo();
    try {
      const ctx = await makeCtx(repo);
      const mainBefore = g(repo, ["rev-parse", "main"]).trim();
      const seen: StartSnapshot = {};
      const specs: RunRoleSpec[] = [];
      const res = await runConduct(ctx, OPTS(), {
        runSessionFn: decomposer([{ id: "u1" }, { id: "u2", dependsOn: ["u1"] }, { id: "u3" }]),
        runRole: fakeRunner({ u1: { "a.txt": "A\n" }, u2: { "b.txt": "B\n" }, u3: { "c.txt": "C\n" } }, seen, specs),
      });
      const { runId, state } = res;
      expect(state.units.map((u) => u.outcome)).toEqual(["accepted", "accepted", "accepted"]);

      // u2 reused the stacked worktree, which already held u1's accepted file.
      expect(seen.u2!.preCreated).toBe(true);
      expect(seen.u2!.files).toContain("a.txt");
      expect(seen.u1!.files).not.toContain("a.txt");

      // Exactly one implicit commit on u1's OWN branch, carrying the conduct trailer.
      const u1Commits = commitsOnly(repo, `sparra/${runId}-u1`);
      expect(u1Commits.length).toBe(1);
      expect(u1Commits.filter((m) => m.includes("Sparra-Unit: u1")).length).toBe(1);
      expect(unit(state.units, "u1").committedSha).toMatch(/^[0-9a-f]{40}$/);
      expect(g(repo, ["rev-parse", `sparra/${runId}-u1`]).trim()).toBe(unit(state.units, "u1").committedSha);

      // No --commit: main never moved; u2 (no dependents) and u3 stay UNCOMMITTED on their branches.
      expect(g(repo, ["rev-parse", "main"]).trim()).toBe(mainBefore);
      for (const id of ["u2", "u3"]) {
        expect(g(repo, ["rev-parse", `sparra/${runId}-${id}`]).trim()).toBe(id === "u2" ? unit(state.units, "u1").committedSha : mainBefore);
        expect(unit(state.units, id).committedSha).toBeUndefined();
      }
      const u3Dir = defaultUnitWorktreeDir(repo, `${runId}-u3`);
      expect(g(u3Dir, ["status", "--porcelain"]).trim()).toContain("c.txt");
    } finally {
      cleanup(repo);
    }
  });
});

describe("conduct stacking — multiple dependencies (assertions 10–11)", () => {
  it("u3 depends on u1 + u2 (distinct files): its worktree holds both at start, and it runs", GIT_IT, async () => {
    const repo = makeRepo();
    try {
      const ctx = await makeCtx(repo);
      const seen: StartSnapshot = {};
      const specs: RunRoleSpec[] = [];
      const res = await runConduct(ctx, OPTS(), {
        runSessionFn: decomposer([{ id: "u1" }, { id: "u2" }, { id: "u3", dependsOn: ["u1", "u2"] }]),
        runRole: fakeRunner({ u1: { "a.txt": "A\n" }, u2: { "b.txt": "B\n" }, u3: { "c.txt": "C\n" } }, seen, specs),
      });
      expect(res.state.units.map((u) => u.outcome)).toEqual(["accepted", "accepted", "accepted"]);
      expect(seen.u3!.preCreated).toBe(true);
      expect(seen.u3!.files).toEqual(expect.arrayContaining(["a.txt", "b.txt"]));
      expect(specs.some((s) => s.env?.SPARRA_CONDUCT_UNIT === "u3" && kindOf(s.args) === "generator")).toBe(true);
    } finally {
      cleanup(repo);
    }
  });

  it("conflicting dependencies → u3 blocked by u2, never generated, no half-merged tree left", GIT_IT, async () => {
    const repo = makeRepo();
    try {
      const ctx = await makeCtx(repo);
      const mainBefore = g(repo, ["rev-parse", "main"]).trim();
      const seen: StartSnapshot = {};
      const specs: RunRoleSpec[] = [];
      const res = await runConduct(ctx, OPTS(), {
        runSessionFn: decomposer([{ id: "u1" }, { id: "u2" }, { id: "u3", dependsOn: ["u1", "u2"] }]),
        runRole: fakeRunner({ u1: { "same.txt": "one\n" }, u2: { "same.txt": "two\n" } }, seen, specs),
      });
      const { runId, state } = res;
      expect(unit(state.units, "u1").outcome).toBe("accepted");
      expect(unit(state.units, "u2").outcome).toBe("accepted");
      const u3 = unit(state.units, "u3");
      expect(u3.outcome).toBe("blocked");
      expect(u3.blockedBy).toContain("u2");
      expect(u3.blockedReason).toBe("merge conflict stacking u2 onto u1");
      expect(u3.error).toBeUndefined();
      expect(specs.some((s) => s.env?.SPARRA_CONDUCT_UNIT === "u3" && kindOf(s.args) === "generator")).toBe(false);
      const u3Dir = defaultUnitWorktreeDir(repo, `${runId}-u3`);
      expect(!fs.existsSync(u3Dir) || !mergeOrRebaseInProgress(u3Dir)).toBe(true);
      expect(fs.existsSync(u3Dir)).toBe(false);
      expect(g(repo, ["rev-parse", "main"]).trim()).toBe(mainBefore);
    } finally {
      cleanup(repo);
    }
  });
});

describe("conduct stacking — a failed implicit dependency commit never stacks from a stale tip", () => {
  const failures: Array<[string, NonNullable<ConductDeps["commitGit"]>, RegExp]> = [
    ["commitPaths reports ok:false", { commitPaths: () => ({ ok: false, out: "boom: index locked" }) }, /left uncommitted/],
    [
      "commitPaths throws",
      {
        commitPaths: () => {
          throw new Error("disk on fire");
        },
      },
      /commit threw: disk on fire/,
    ],
  ];
  for (const [label, commitGit, reasonRe] of failures) {
    it(`${label} → u2 blocked by u1, no stale-HEAD worktree/branch, never generated, recorded in run.json`, GIT_IT, async () => {
      const repo = makeRepo();
      try {
        const ctx = await makeCtx(repo);
        const mainBefore = g(repo, ["rev-parse", "main"]).trim();
        const seen: StartSnapshot = {};
        const specs: RunRoleSpec[] = [];
        const res = await runConduct(ctx, OPTS(), {
          runSessionFn: decomposer([{ id: "u1" }, { id: "u2", dependsOn: ["u1"] }]),
          runRole: fakeRunner({ u1: { "a.txt": "A\n" }, u2: { "b.txt": "B\n" } }, seen, specs),
          commitGit,
        });
        const { runId, state } = res;
        expect(unit(state.units, "u1").outcome).toBe("accepted");
        expect(unit(state.units, "u1").committedSha).toBeUndefined();
        const u2 = unit(state.units, "u2");
        expect(u2.outcome).toBe("blocked");
        expect(u2.blockedBy).toEqual(["u1"]);
        expect(u2.blockedReason).toMatch(/dependency u1/);
        expect(u2.blockedReason).toMatch(reasonRe);

        // Never cut from u1's stale tip, never generated.
        expect(specs.some((s) => s.env?.SPARRA_CONDUCT_UNIT === "u2" && kindOf(s.args) === "generator")).toBe(false);
        expect(seen.u2).toBeUndefined();
        expect(fs.existsSync(defaultUnitWorktreeDir(repo, `${runId}-u2`))).toBe(false);
        expect(g(repo, ["branch", "--list", `sparra/${runId}-u2`]).trim()).toBe("");
        // u1's WIP is still UNCOMMITTED in its own worktree, and nothing moved.
        expect(g(repo, ["rev-parse", `sparra/${runId}-u1`]).trim()).toBe(mainBefore);
        expect(g(defaultUnitWorktreeDir(repo, `${runId}-u1`), ["status", "--porcelain"])).toContain("a.txt");
        expect(g(repo, ["rev-parse", "main"]).trim()).toBe(mainBefore);

        // Durable in run.json.
        const persisted = JSON.parse(fs.readFileSync(runStatePath(res.runDir), "utf8")) as { units: UnitStateEntry[] };
        const p2 = unit(persisted.units, "u2");
        expect(p2.outcome).toBe("blocked");
        expect(p2.blockedBy).toEqual(["u1"]);
        expect(p2.blockedReason).toMatch(reasonRe);
      } finally {
        cleanup(repo);
      }
    });
  }
});

describe("conduct --merge lands a stack dependency-first (assertion 12)", () => {
  it("sparra/<runId> gets a.txt + b.txt, one commit per unit, u1 before u2, main unchanged", GIT_IT, async () => {
    const repo = makeRepo();
    try {
      const ctx = await makeCtx(repo);
      const mainBefore = g(repo, ["rev-parse", "main"]).trim();
      const seen: StartSnapshot = {};
      const specs: RunRoleSpec[] = [];
      const deps: ConductDeps = {
        runSessionFn: decomposer([{ id: "u1" }, { id: "u2", dependsOn: ["u1"] }]),
        runRole: fakeRunner({ u1: { "a.txt": "A\n" }, u2: { "b.txt": "B\n" } }, seen, specs),
        brain: null,
      };
      const res = await runConduct(ctx, OPTS({ merge: true, surface: "auto" }), deps);
      const { runId, state } = res;
      const runBranch = conductRunBranch(runId);
      expect(state.units.map((u) => u.outcome)).toEqual(["accepted", "accepted"]);
      expect(unit(state.units, "u1").mergedInto).toBe(runBranch);
      expect(unit(state.units, "u2").mergedInto).toBe(runBranch);

      const files = g(repo, ["ls-tree", "--name-only", runBranch]).split("\n");
      expect(files).toEqual(expect.arrayContaining(["a.txt", "b.txt"]));
      const msgs = commitsOnly(repo, runBranch);
      expect(msgs.filter((m) => m.includes("Sparra-Unit: u1")).length).toBe(1);
      expect(msgs.filter((m) => m.includes("Sparra-Unit: u2")).length).toBe(1);
      // `git log` lists newest first: u2's commit is above u1's.
      const iU1 = msgs.findIndex((m) => m.includes("Sparra-Unit: u1"));
      const iU2 = msgs.findIndex((m) => m.includes("Sparra-Unit: u2"));
      expect(iU2).toBeLessThan(iU1);
      expect(g(repo, ["rev-parse", "main"]).trim()).toBe(mainBefore);
      expect(fs.existsSync(conductMergeWorktreeDir(repo, runId))).toBe(true);
    } finally {
      cleanup(repo);
    }
  });

  it("lands the dependency first even when the decomposer listed the dependent first", GIT_IT, async () => {
    const repo = makeRepo();
    try {
      const ctx = await makeCtx(repo);
      const merged: string[] = [];
      const res = await runConduct(ctx, OPTS({ merge: true, surface: "auto" }), {
        runSessionFn: decomposer([{ id: "u2", dependsOn: ["u1"] }, { id: "u1" }]),
        runRole: fakeRunner({ u1: { "a.txt": "A\n" }, u2: { "b.txt": "B\n" } }, {}, []),
        landingGit: {
          mergeCheckedOut: (dir, source, o) => {
            merged.push(source);
            return realLandingGit.mergeCheckedOut(dir, source, o);
          },
        },
      });
      const { runId, state } = res;
      expect(state.units.map((u) => [u.id, u.outcome])).toEqual([["u2", "accepted"], ["u1", "accepted"]]);
      expect(merged.slice(0, 2)).toEqual([`sparra/${runId}-u1`, `sparra/${runId}-u2`]);
      const msgs = commitsOnly(repo, conductRunBranch(runId));
      expect(msgs.filter((m) => m.includes("Sparra-Unit: u1")).length).toBe(1);
      expect(msgs.filter((m) => m.includes("Sparra-Unit: u2")).length).toBe(1);
    } finally {
      cleanup(repo);
    }
  });
});

describe("conduct --resume stacks a formerly-blocked unit (assertion 13, real git)", () => {
  it("u1 errored → u2 blocked; on resume u1 accepts and u2 starts on a tree holding a.txt", GIT_IT, async () => {
    const repo = makeRepo();
    try {
      const ctx = await makeCtx(repo);
      const first = await runConduct(ctx, OPTS(), {
        runSessionFn: decomposer([{ id: "u1" }, { id: "u2", dependsOn: ["u1"] }]),
        runRole: async () => {
          throw new Error("transient outage");
        },
      });
      expect(first.state.units.map((u) => u.outcome)).toEqual(["error", "blocked"]);

      const seen: StartSnapshot = {};
      const res = await resumeConduct(ctx, first.runId, { surface: "auto" }, {
        runRole: fakeRunner({ u1: { "a.txt": "A\n" }, u2: { "b.txt": "B\n" } }, seen, []),
        brain: null,
        shadowJudge: null,
      });
      expect(res.status).toBe("resumed");
      if (res.status !== "resumed") return;
      expect(res.state.units.map((u) => u.outcome)).toEqual(["accepted", "accepted"]);
      expect(unit(res.state.units, "u2").blockedBy).toBeUndefined();
      expect(seen.u2!.preCreated).toBe(true);
      expect(seen.u2!.files).toContain("a.txt");
    } finally {
      cleanup(repo);
    }
  });
});
