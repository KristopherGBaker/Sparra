import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cmdBuild, type BuildDeps } from "../src/phases/build.ts";
import { runRole } from "../src/build/roleRun.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig, type SparraConfig } from "../src/config.ts";
import {
  appendLearning,
  memorySection,
  readMemory,
  readRecords,
  renderLearnings,
  selectLearnings,
  TECHNIQUE_MARKER,
  type MemoryRecord,
} from "../src/memory.ts";
import type { Ctx } from "../src/context.ts";
import type { WorkItem, Verdict } from "../src/build/types.ts";
import type { GenerateOutput } from "../src/build/generate.ts";
import type { EvalOutput } from "../src/build/evaluate.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

// U9 structured memory through the REAL build loop / role runner with injected fakes: no SDK, no git,
// no live model calls, no real-CLI spawn (so test/helpers/judgeEnv.ts is not needed).

function makeVerdict(pass: boolean, scores: Partial<Verdict["scores"]> = {}, blocking?: string[]): Verdict {
  return {
    assertions: [],
    scores: { design: 80, originality: 80, craft: 80, functionality: 80, ...scores },
    weightedTotal: pass ? 90 : 30,
    verdict: pass ? "pass" : "fail",
    blocking: blocking ?? (pass ? [] : ["something is wrong"]),
    notes: "n",
  };
}
const genOut = (over: Partial<GenerateOutput> = {}): GenerateOutput => ({
  report: "",
  deviations: [],
  sessionId: "g",
  hitMaxTurns: false,
  hitBudget: false,
  costUsd: 0.001,
  tokens: 100,
  ...over,
});
const evalOut = (pass: boolean, over: Partial<EvalOutput> = {}): EvalOutput => ({
  verdict: makeVerdict(pass),
  raw: "",
  sessionId: "e",
  costUsd: 0.001,
  tokens: 100,
  ...over,
});

const dirs: string[] = [];
async function makeCtx(over: { build?: Partial<SparraConfig["build"]>; memory?: Partial<SparraConfig["memory"]> } = {}): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-buildmem-"));
  dirs.push(dir);
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  fs.writeFileSync(paths.frozenPlan, "# Plan\nBuild some things.\n");
  const store = StateStore.create(paths, "greenfield");
  store.data.phase = "frozen";
  const config = defaultConfig();
  config.build = { ...config.build, ...over.build };
  if (over.memory) config.memory = { ...config.memory, ...over.memory };
  config.pivot = { ...config.pivot, resetWorkspace: false };
  return { ctx: { root: dir, paths, config, store }, dir };
}
function baseDeps(): Partial<BuildDeps> {
  return {
    ensureAutoProbed: async () => {},
    negotiateContract: async () => ({ text: "contract", agreed: true, tracesUsed: 0 }),
    recordDeviations: async () => ({ changelog: 0, proposals: 0 }),
    reconcilePlan: async () => {},
  };
}

const RELEVANT = "pivot.ts reset needs the ownership gate before any destructive op";
/** One OLD learning on src/build/pivot.ts buried under 45 NEWER unrelated ones. */
async function seedMemory(paths: Paths): Promise<void> {
  await appendLearning(paths, { item: "item-old", kind: "failed", detail: RELEVANT, at: "2026-01-01T00:00:00Z", paths: ["src/build/pivot.ts"] });
  for (let i = 0; i < 45; i++) {
    await appendLearning(paths, { item: `item-f${i}`, kind: "note", detail: `unrelated filler learning ${i}`, at: `2026-02-${String((i % 28) + 1).padStart(2, "0")}T00:00:00Z`, paths: ["lib/other.ts"] });
  }
}

/** Capture the priorLearnings each role receives for the FIRST item. */
function capturingDeps(item: WorkItem) {
  const seen: { contract?: string; gen?: string; eval?: string } = {};
  const deps: Partial<BuildDeps> = {
    ...baseDeps(),
    decompose: async () => [item],
    negotiateContract: async (_c, _i, _t, _s, prior) => {
      seen.contract ??= prior;
      return { text: "contract", agreed: true, tracesUsed: 0 };
    },
    generateItem: async (args) => {
      seen.gen ??= args.priorLearnings;
      return genOut();
    },
    evaluateItem: async (args) => {
      seen.eval ??= args.priorLearnings;
      return evalOut(true);
    },
  };
  return { seen, deps };
}

const withPaths: WorkItem = { id: "item-001", title: "t", summary: "", dependsOn: [], rationale: "", relevantPaths: ["src/build/pivot.ts"] };
const noPaths: WorkItem = { id: "item-001", title: "t", summary: "", dependsOn: [], rationale: "" };

describe("build per-item memory read — memory.retrieval", () => {
  it("default 'recent': every role's injected priorLearnings is byte-identical to memorySection(readMemory())", async () => {
    const { ctx, dir } = await makeCtx({ build: { maxBudgetUsdPerItem: 0, maxRoundsPerItem: 1 } });
    expect(ctx.config.memory.retrieval).toBe("recent");
    await seedMemory(ctx.paths);
    const expected = await readMemory(ctx.paths);
    const { seen, deps } = capturingDeps(withPaths);
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    for (const got of [seen.contract, seen.gen, seen.eval]) {
      expect(got).toBe(expected);
      expect(memorySection(got!)).toBe(memorySection(expected));
    }
    // the old relevant learning was collapsed out of the recent view (the contrast below finds it)
    expect(expected).not.toContain(RELEVANT);
  });

  it("contrast 'relevant': path-ranked text from item.relevantPaths, different from the recent text", async () => {
    const { ctx, dir } = await makeCtx({ build: { maxBudgetUsdPerItem: 0, maxRoundsPerItem: 1 }, memory: { retrieval: "relevant", tokenBudget: 60 } });
    await seedMemory(ctx.paths);
    const recent = await readMemory(ctx.paths);
    const want = renderLearnings(selectLearnings(await readRecords(ctx.paths), { item: "item-001", paths: ["src/build/pivot.ts"], tokenBudget: 60 }));
    const { seen, deps } = capturingDeps(withPaths);
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    for (const got of [seen.contract, seen.gen, seen.eval]) {
      expect(got).toBe(want);
      expect(got).toContain(RELEVANT);
      expect(got).not.toBe(recent);
      expect(Math.ceil(got!.length / 4)).toBeLessThanOrEqual(60);
    }
  });

  it("'relevant' with NO relevantPaths: non-empty, most-recent selection within the budget", async () => {
    const { ctx, dir } = await makeCtx({ build: { maxBudgetUsdPerItem: 0, maxRoundsPerItem: 1 }, memory: { retrieval: "relevant", tokenBudget: 60 } });
    await seedMemory(ctx.paths);
    const recs = await readRecords(ctx.paths);
    const { seen, deps } = capturingDeps(noPaths);
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const got = seen.gen!;
    expect(got.length).toBeGreaterThan(0);
    expect(Math.ceil(got.length / 4)).toBeLessThanOrEqual(60);
    expect(got).not.toContain(RELEVANT);
    // exactly the newest records (by `at`, ties → later appended) that fit
    const newest = [...recs].reverse().sort((a, b) => (a.at! < b.at! ? 1 : a.at! > b.at! ? -1 : 0));
    const lines = got.split("\n");
    expect(lines.every((l) => newest.slice(0, lines.length).some((r) => l.endsWith(r.detail)))).toBe(true);
  });
});

describe("build-loop writers attach paths + provenance (one helper for every site)", () => {
  const items: WorkItem[] = [
    { id: "item-p", title: "pass", summary: "", dependsOn: [], rationale: "", relevantPaths: ["src/a.ts", "src/dir"] },
    { id: "item-f", title: "fail", summary: "", dependsOn: [], rationale: "", relevantPaths: ["src/f.ts"] },
    { id: "item-b", title: "budget", summary: "", dependsOn: [], rationale: "", relevantPaths: ["src/b.ts"] },
    { id: "item-n", title: "no paths", summary: "", dependsOn: [], rationale: "" },
  ];

  it("passed / did-not-pass failed / pivot / budget_exceeded / technique note records carry paths, runId, round and the evaluated round's verdictPath", async () => {
    const { ctx, dir } = await makeCtx({ build: { maxBudgetUsdPerItem: 1, maxRoundsPerItem: 3, distillTechnique: true } });
    ctx.config.pivot = { ...ctx.config.pivot, N: 2 };
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => items,
      generateItem: async () => genOut({ report: "Fixed the race by adding a guard before the call." }),
      evaluateItem: async (args) => {
        if (args.item.id === "item-f") return evalOut(false, { verdict: makeVerdict(false, { craft: 10 }) });
        if (args.item.id === "item-b") return evalOut(false, { costUsd: 5 });
        return evalOut(true);
      },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const runId = ctx.store.data.build.runId!;
    const recs = await readRecords(ctx.paths);
    const rel = (item: string, round: number) => path.relative(ctx.root, ctx.paths.verdictFile(item, round, runId));
    const find = (item: string, pred: (r: MemoryRecord) => boolean) => {
      const r = recs.find((x) => x.item === item && pred(x));
      expect(r, `${item} record`).toBeDefined();
      return r!;
    };

    const passed = find("item-p", (r) => r.kind === "passed");
    expect(passed.paths).toEqual(["src/a.ts", "src/dir"]);
    expect(passed.provenance).toEqual({ runId, round: 1, verdictPath: rel("item-p", 1) });
    const techP = find("item-p", (r) => r.kind === "note" && r.detail.startsWith(TECHNIQUE_MARKER));
    expect(techP.paths).toEqual(["src/a.ts", "src/dir"]);
    expect(techP.provenance).toEqual({ runId, round: 1, verdictPath: rel("item-p", 1) });

    expect(ctx.store.data.build.items["item-f"]!.status).toBe("failed");
    const pivot = find("item-f", (r) => r.kind === "pivot");
    expect(pivot.paths).toEqual(["src/f.ts"]);
    expect(pivot.provenance).toEqual({ runId, round: 2, verdictPath: rel("item-f", 2) });
    const didNotPass = find("item-f", (r) => r.kind === "failed" && r.detail.startsWith("did not pass"));
    expect(didNotPass.paths).toEqual(["src/f.ts"]);
    expect(didNotPass.provenance).toEqual({ runId, round: 3, verdictPath: rel("item-f", 3) });
    const techF = find("item-f", (r) => r.kind === "note" && r.detail.startsWith(TECHNIQUE_MARKER));
    expect(techF.provenance).toEqual({ runId, round: 3, verdictPath: rel("item-f", 3) });

    expect(ctx.store.data.build.items["item-b"]!.status).toBe("budget_exceeded");
    const budget = find("item-b", (r) => r.kind === "budget_exceeded");
    expect(budget.paths).toEqual(["src/b.ts"]);
    expect(budget.provenance).toEqual({ runId, round: 1, verdictPath: rel("item-b", 1) });

    // An item without relevantPaths → records with NO paths (provenance still attached).
    const passedN = find("item-n", (r) => r.kind === "passed");
    expect(passedN.paths).toBeUndefined();
    expect(passedN.provenance?.runId).toBe(runId);

    // Every build record: provenance keys ⊆ {runId, round, verdictPath}; verdictPath repo-relative.
    for (const r of recs) {
      expect(Object.keys(r.provenance ?? {}).every((k) => ["runId", "round", "verdictPath"].includes(k))).toBe(true);
      if (r.provenance?.verdictPath) expect(path.isAbsolute(r.provenance.verdictPath)).toBe(false);
    }
    // memory.md still carries the unchanged line format for every learning
    const md = fs.readFileSync(ctx.paths.memory, "utf8");
    expect(md).toMatch(/item-f · FAILED: did not pass in 3 rounds/);
    expect(md).toMatch(/item-b · BUDGET_EXCEEDED: halted \(evaluate\)/);
  });

  it("a PRE-evaluation halt carries no verdictPath (that round was never evaluated)", async () => {
    const { ctx, dir } = await makeCtx({ build: { maxBudgetUsdPerItem: 1, maxRoundsPerItem: 3 } });
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [items[2]!],
      generateItem: async () => genOut({ costUsd: 5 }),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const runId = ctx.store.data.build.runId!;
    const budget = (await readRecords(ctx.paths)).find((r) => r.kind === "budget_exceeded")!;
    expect(budget.provenance).toEqual({ runId, round: 1 });
    expect(budget.paths).toEqual(["src/b.ts"]);
  });
});

describe("holdout safety — the distilled-technique writer (distillTechnique → redactHoldout → helper)", () => {
  const HOLDOUT_LINE = "The sentinel token QZX-77 must appear in the output stream";
  const one: WorkItem[] = [{ id: "item-001", title: "t", summary: "", dependsOn: [], rationale: "", relevantPaths: ["src/x.ts"] }];

  async function run(withHoldout: boolean) {
    const { ctx, dir } = await makeCtx({ build: { maxBudgetUsdPerItem: 0, maxRoundsPerItem: 1, distillTechnique: true } });
    if (withHoldout) fs.writeFileSync(ctx.paths.holdout, `# Holdout\n- ${HOLDOUT_LINE}\n`);
    // Durable round history (a resumed run) whose VERDICT-derived failure text carries the holdout line.
    ctx.store.data.build.runId = "build-holdout";
    ctx.store.data.build.workspaceDir = dir;
    ctx.store.data.build.items["item-001"] = {
      status: "pending",
      round: 0,
      pivots: 0,
      criterionFailStreak: {},
      attempts: [{ round: 1, approach: "", failure: `${HOLDOUT_LINE}. Fix by adding a guard before the call.` }],
    };
    await ctx.store.save();
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut({ report: "" }),
      evaluateItem: async () => evalOut(false),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    return {
      md: fs.readFileSync(ctx.paths.memory, "utf8"),
      jl: fs.readFileSync(ctx.paths.memoryRecords, "utf8"),
      recs: await readRecords(ctx.paths),
    };
  }

  const checkMetadata = (recs: MemoryRecord[]) => {
    for (const r of recs) {
      expect(Object.keys(r.provenance ?? {}).every((k) => ["runId", "round", "unitId", "verdictPath"].includes(k))).toBe(true);
      const meta = JSON.stringify({ paths: r.paths, tags: r.tags, provenance: r.provenance, supersedes: r.supersedes });
      expect(meta).not.toContain("sentinel");
      expect(meta).not.toContain("guard");
      for (const v of Object.values(r.provenance ?? {})) expect(["string", "number"]).toContain(typeof v);
    }
  };

  it("a planted holdout line reaches neither memory.md nor memory.jsonl (any field)", async () => {
    const { md, jl, recs } = await run(true);
    const tech = recs.find((r) => r.detail.startsWith(TECHNIQUE_MARKER));
    expect(tech).toBeDefined();
    expect(tech!.detail).toContain("[redacted: holdout]");
    expect(md).not.toContain(HOLDOUT_LINE);
    expect(jl).not.toContain(HOLDOUT_LINE);
    expect(jl).not.toContain("QZX-77");
    checkMetadata(recs);
  });

  it("contrast without a holdout file: the same text DOES reach the record's detail", async () => {
    const { jl, recs } = await run(false);
    const tech = recs.find((r) => r.detail.startsWith(TECHNIQUE_MARKER));
    expect(tech!.detail).toContain(HOLDOUT_LINE);
    expect(jl).toContain(HOLDOUT_LINE);
    checkMetadata(recs);
  });
});

describe("roleRun memory read — memory.retrieval", () => {
  function recorder() {
    const calls: RunSessionParams[] = [];
    const fn = async (p: RunSessionParams): Promise<RunResult> => {
      calls.push(p);
      return { ok: true, subtype: "success", resultText: "done", sessionId: "r", costUsd: 0, tokens: 7, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "" };
    };
    return { calls, fn };
  }

  it("default 'recent': the role-run memory section is byte-identical to memorySection(readMemory())", async () => {
    const { ctx } = await makeCtx();
    await seedMemory(ctx.paths);
    const rec = recorder();
    await runRole({ ctx, roleKind: "generator", brief: "Build it.", relevantPaths: ["src/build/pivot.ts"], runSessionFn: rec.fn });
    const section = memorySection(await readMemory(ctx.paths));
    expect(section.length).toBeGreaterThan(0);
    expect(rec.calls[0]!.prompt).toContain(section);
    expect(rec.calls[0]!.prompt).not.toContain(RELEVANT);
  });

  it("contrast 'relevant': RoleRunRequest.relevantPaths drives a different, path-ranked section", async () => {
    const { ctx } = await makeCtx({ memory: { retrieval: "relevant", tokenBudget: 60 } });
    await seedMemory(ctx.paths);
    const rec = recorder();
    await runRole({ ctx, roleKind: "generator", brief: "Build it.", relevantPaths: ["src/build/pivot.ts"], runSessionFn: rec.fn });
    const want = memorySection(renderLearnings(selectLearnings(await readRecords(ctx.paths), { paths: ["src/build/pivot.ts"], tokenBudget: 60 })));
    expect(rec.calls[0]!.prompt).toContain(want);
    expect(rec.calls[0]!.prompt).toContain(RELEVANT);
    expect(rec.calls[0]!.prompt).not.toContain(memorySection(await readMemory(ctx.paths)));
  });

  it("'relevant' without relevantPaths: a non-empty most-recent section within the budget", async () => {
    const { ctx } = await makeCtx({ memory: { retrieval: "relevant", tokenBudget: 60 } });
    await seedMemory(ctx.paths);
    const rec = recorder();
    await runRole({ ctx, roleKind: "generator", brief: "Build it.", runSessionFn: rec.fn });
    const text = renderLearnings(selectLearnings(await readRecords(ctx.paths), { tokenBudget: 60 }));
    expect(text.length).toBeGreaterThan(0);
    expect(Math.ceil(text.length / 4)).toBeLessThanOrEqual(60);
    expect(rec.calls[0]!.prompt).toContain(memorySection(text));
    expect(rec.calls[0]!.prompt).not.toContain(RELEVANT);
  });
});

process.on("exit", () => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
