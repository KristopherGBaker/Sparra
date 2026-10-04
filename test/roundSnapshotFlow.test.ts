import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { cmdBuild, type BuildDeps } from "../src/phases/build.ts";
import { cmdStatus } from "../src/phases/status.ts";
import { renderStopReport, type StopReportInput } from "../src/stopReport.ts";
import { buildAttemptLedgerPath, readAttemptLedger, type AttemptLedgerRecord } from "../src/build/attemptLedger.ts";
import { snapshotRefName, type SnapshotInput } from "../src/build/snapshot.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig, type SparraConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { WorkItem, Verdict } from "../src/build/types.ts";
import type { GenerateOutput } from "../src/build/generate.ts";
import type { EvalOutput } from "../src/build/evaluate.ts";

// Build-flow tests: every seam injected (no model, no network, no real git for snapshot/restore/prune).

const T = 30_000;
const ITEM = "item-001";
const oneItem: WorkItem[] = [{ id: ITEM, title: "first", summary: "", dependsOn: [], rationale: "" }];

/** A failing verdict with exactly `failed` failed assertions (+ one passing), scores above the pivot threshold. */
function failV(failed: number, over: Partial<Verdict> = {}): Verdict {
  return {
    assertions: [
      { id: 100, pass: true, evidence: "ok" },
      ...Array.from({ length: failed }, (_, i) => ({ id: i + 1, pass: false, evidence: `fail ${i + 1}` })),
    ],
    scores: { design: 80, originality: 80, craft: 80, functionality: 80 },
    weightedTotal: 40,
    verdict: "fail",
    blocking: ["something is wrong"],
    notes: "n",
    ...over,
  };
}
const passV = (): Verdict => ({
  assertions: [{ id: 1, pass: true, evidence: "ok" }],
  scores: { design: 90, originality: 90, craft: 90, functionality: 90 },
  weightedTotal: 90,
  verdict: "pass",
  blocking: [],
  notes: "n",
});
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
const evalOut = (verdict: Verdict, over: Partial<EvalOutput> = {}): EvalOutput => ({ verdict, raw: "", sessionId: "e", costUsd: 0.001, tokens: 100, ...over });

async function makeCtx(
  buildOver: Partial<SparraConfig["build"]> = {},
  cfg: (c: SparraConfig) => void = () => {},
): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-ratchet-flow-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  fs.writeFileSync(paths.frozenPlan, "# Plan\nBuild.\n");
  const store = StateStore.create(paths, "greenfield");
  store.data.phase = "frozen";
  const config = defaultConfig();
  config.build = { ...config.build, maxBudgetUsdPerItem: 0, ...buildOver };
  cfg(config);
  return { ctx: { root: dir, paths, config, store }, dir };
}

/** Injected ratchet seams + the usual model/git-free build deps. */
function ratchetDeps(evals: Verdict[], over: Partial<BuildDeps> = {}) {
  const calls: string[] = [];
  let n = 0;
  const snapshotRound = vi.fn((input: SnapshotInput) => {
    calls.push(`snapshot r${input.round}`);
    return { ok: true as const, ref: snapshotRefName(input.runId, input.itemId, input.round), commit: "c0ffee" };
  });
  const restoreSnapshot = vi.fn((input: { ref: string }) => {
    calls.push(`restore ${input.ref}`);
    return { restored: true as const, tree: "t" };
  });
  const pruneSnapshotRefs = vi.fn((_dir: string, scope?: { runId: string; itemId: string }) => {
    calls.push(`prune ${scope?.runId}/${scope?.itemId}`);
    return { ok: true as const, deleted: [] };
  });
  const deps: Partial<BuildDeps> = {
    ensureAutoProbed: async () => {},
    negotiateContract: async () => ({ text: "contract", agreed: true, tracesUsed: 0 }),
    recordDeviations: async () => ({ changelog: 0, proposals: 0 }),
    reconcilePlan: async () => {},
    decompose: async () => oneItem,
    generateItem: async () => genOut(),
    evaluateItem: async () => evalOut(evals[Math.min(n++, evals.length - 1)]!),
    maybeResetWorkspace: vi.fn(() => ({ reset: true as const })),
    snapshotRound: snapshotRound as unknown as BuildDeps["snapshotRound"],
    restoreSnapshot: restoreSnapshot as unknown as BuildDeps["restoreSnapshot"],
    pruneSnapshotRefs: pruneSnapshotRefs as unknown as BuildDeps["pruneSnapshotRefs"],
    ...over,
  };
  return { deps, calls, snapshotRound, restoreSnapshot, pruneSnapshotRefs };
}

const ledgerOf = (ctx: Ctx): AttemptLedgerRecord[] =>
  readAttemptLedger(buildAttemptLedgerPath(ctx.paths, ctx.store.data.build.runId!, ITEM));
const reportOf = (ctx: Ctx): string => fs.readFileSync(ctx.paths.stopReportFile(ctx.store.data.build.runId!, ITEM), "utf8");
const refFor = (ctx: Ctx, round: number) => `refs/sparra/snapshots/${ctx.store.data.build.runId}/${ITEM}/r${round}`;

/** Capture logger output (the phase logger is silenced under vitest unless SPARRA_LOG_IN_TESTS=1). */
async function captureLog<R>(fn: () => Promise<R> | R): Promise<{ result: R; out: string }> {
  process.env.SPARRA_LOG_IN_TESTS = "1";
  const chunks: string[] = [];
  const so = vi.spyOn(process.stdout, "write").mockImplementation((s) => (chunks.push(String(s)), true));
  const se = vi.spyOn(process.stderr, "write").mockImplementation((s) => (chunks.push(String(s)), true));
  try {
    const result = await fn();
    return { result, out: chunks.join("") };
  } finally {
    so.mockRestore();
    se.mockRestore();
    delete process.env.SPARRA_LOG_IN_TESTS;
  }
}

describe("rounds exhausted → restore the best round (assertion 4) + status --attempts (assertion 13)", () => {
  it("r1 fail(2), r2 fail(1), r3 fail(3) → failed, restored to r2; ledger refs; stop report; status", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 3 });
    try {
      const { deps, snapshotRound, restoreSnapshot } = ratchetDeps([failV(2), failV(1), failV(3)]);
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      const st = ctx.store.data.build.items[ITEM]!;
      expect(st.status).toBe("failed");
      expect(snapshotRound).toHaveBeenCalledTimes(3);
      expect(restoreSnapshot).toHaveBeenCalledTimes(1);
      expect(restoreSnapshot.mock.calls[0]![0]).toMatchObject({ ref: refFor(ctx, 2), workspaceDir: dir });
      expect(refFor(ctx, 2)).toBe(snapshotRefName(ctx.store.data.build.runId!, ITEM, 2));

      const led = ledgerOf(ctx);
      expect(led.map((r) => r.round)).toEqual([1, 2, 3]);
      for (const rec of led) expect(rec.snapshotRef).toBe(refFor(ctx, rec.round));
      const term = led[2]!;
      expect(term.decision).toBe("terminal-fail");
      expect(term.restore).toEqual({ kind: "restored", round: 2, ref: refFor(ctx, 2) });
      expect(reportOf(ctx)).toMatch(/^- \*\*Workspace holds:\*\* round 2\b/m);

      // status --attempts (assertion 13)
      const { out } = await captureLog(() => cmdStatus(ctx, { attempts: true }));
      for (const r of [1, 2, 3]) expect(out).toContain(`snap=${refFor(ctx, r)}`);
      const termLine = out.split("\n").find((l) => l.includes("terminal-fail"))!;
      expect(termLine).toContain("workspace→r2");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, T);
});

describe("post-evaluation budget halt → restore the best round (assertion 5)", () => {
  it("halt after r3's evaluation → budget_exceeded, restored to r2, budget-halt record carries it", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 6, maxBudgetUsdPerItem: 2.5 });
    try {
      const { deps, restoreSnapshot } = ratchetDeps([failV(2), failV(1), failV(3)]);
      deps.evaluateItem = (() => {
        let n = 0;
        const vs = [failV(2), failV(1), failV(3)];
        return async () => evalOut(vs[n++]!, { costUsd: 1 });
      })();
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      const st = ctx.store.data.build.items[ITEM]!;
      expect(st.status).toBe("budget_exceeded");
      expect(st.round).toBe(3);
      expect(restoreSnapshot).toHaveBeenCalledTimes(1);
      expect(restoreSnapshot.mock.calls[0]![0]).toMatchObject({ ref: refFor(ctx, 2) });
      const halt = ledgerOf(ctx).find((r) => r.decision === "budget-halt")!;
      expect(halt.round).toBe(3);
      expect(halt.restore).toMatchObject({ kind: "restored", round: 2 });
      expect(halt.snapshotRef).toBe(refFor(ctx, 3));
      expect(reportOf(ctx)).toMatch(/^- \*\*Workspace holds:\*\* round 2\b/m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, T);
});

describe("best == last → no restore, truthfully stated (assertion 6)", () => {
  it("r1 fail(3), r2 fail(1) → no restoreSnapshot call; restore none round 2", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 2 });
    try {
      const { deps, restoreSnapshot } = ratchetDeps([failV(3), failV(1)]);
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      expect(ctx.store.data.build.items[ITEM]!.status).toBe("failed");
      expect(restoreSnapshot).not.toHaveBeenCalled();
      const term = ledgerOf(ctx).at(-1)!;
      expect(term.restore).toEqual({ kind: "none", round: 2 });
      expect(reportOf(ctx)).toMatch(/^- \*\*Workspace holds:\*\* round 2\b/m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, T);
});

describe("pivot lineage stays eligible (assertion 7)", () => {
  it("r1 fail(1) → pivot → r2 fail(3) → r3 fail(2): reset still called at the pivot AND restore targets r1", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 3 }, (c) => {
      c.pivot = { ...c.pivot, N: 1, threshold: 50 };
    });
    try {
      const low = { design: 10, originality: 10, craft: 10, functionality: 10 };
      const { deps, restoreSnapshot } = ratchetDeps([failV(1, { scores: low }), failV(3), failV(2)]);
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      expect(deps.maybeResetWorkspace).toHaveBeenCalledTimes(1); // unchanged pivot behavior
      const led = ledgerOf(ctx);
      expect(led[0]!.decision).toBe("pivot");
      expect(led[1]!.kind).toBe("pivot");
      expect(restoreSnapshot).toHaveBeenCalledTimes(1);
      expect(restoreSnapshot.mock.calls[0]![0]).toMatchObject({ ref: refFor(ctx, 1) });
      expect(led.at(-1)!.restore).toMatchObject({ kind: "restored", round: 1 });
      expect(reportOf(ctx)).toMatch(/Workspace holds:\*\* round 1\b/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, T);
});

describe("failures never crash or lie (assertion 9)", () => {
  it("snapshotRound throwing / ok:false → round continues, ledger snapshotRef null, a warn is emitted", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 3 });
    try {
      let k = 0;
      const { deps } = ratchetDeps([failV(2), failV(1), failV(3)], {
        snapshotRound: ((input: SnapshotInput) => {
          k++;
          if (k === 1) throw new Error("boom-throw");
          if (k === 2) return { ok: false as const, reason: "boom-okfalse" };
          return { ok: true as const, ref: snapshotRefName(input.runId, input.itemId, input.round), commit: "c" };
        }) as BuildDeps["snapshotRound"],
      });
      const { out } = await captureLog(() => cmdBuild(ctx, { workspaceOverride: dir }, deps));
      expect(ctx.store.data.build.items[ITEM]!.status).toBe("failed");
      const led = ledgerOf(ctx);
      expect(led.map((r) => r.snapshotRef)).toEqual([null, null, refFor(ctx, 3)]);
      expect(out).toMatch(/round 1 workspace snapshot failed.*boom-throw/);
      expect(out).toMatch(/round 2 workspace snapshot failed.*boom-okfalse/);
      // r2 was best but has no snapshot; r3 (the tree's round) is the best ELIGIBLE → no restore.
      expect(led.at(-1)!.restore).toEqual({ kind: "none", round: 3 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, T);

  it("restoreSnapshot throwing → cmdBuild resolves, status unchanged, restore failed + stop report says so", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 3 });
    try {
      const { deps } = ratchetDeps([failV(2), failV(1), failV(3)], {
        restoreSnapshot: (() => {
          throw new Error("disk on fire");
        }) as BuildDeps["restoreSnapshot"],
      });
      const { out } = await captureLog(() => cmdBuild(ctx, { workspaceOverride: dir }, deps));
      expect(ctx.store.data.build.items[ITEM]!.status).toBe("failed");
      const term = ledgerOf(ctx).at(-1)!;
      expect(term.restore).toMatchObject({ kind: "failed", round: 2 });
      expect(term.restore && "reason" in term.restore ? term.restore.reason : "").toContain("disk on fire");
      const rep = reportOf(ctx);
      expect(rep).toMatch(/^- \*\*Workspace holds:\*\* round 3 \(.*restore failed/m);
      expect(rep).not.toMatch(/Workspace holds:\*\* round 2/);
      expect(out).toMatch(/restore of best round r2 FAILED/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, T);

  it("a gate refusal → no restore, reason recorded; workspace still holds the last round", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 2 });
    try {
      const { deps } = ratchetDeps([failV(1), failV(3)], {
        restoreSnapshot: (() => ({ restored: false as const, reason: "no recorded Sparra branch (in-place run)" })) as BuildDeps["restoreSnapshot"],
      });
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      const term = ledgerOf(ctx).at(-1)!;
      expect(term.restore).toEqual({ kind: "refused", round: 1, reason: "no recorded Sparra branch (in-place run)" });
      expect(reportOf(ctx)).toMatch(/Workspace holds:\*\* round 2 \(.*restore refused: no recorded Sparra branch/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, T);
});

describe("knob off (assertion 10)", () => {
  it("build.roundSnapshots:false → no snapshot/restore calls, no snapshotRef, workspace = last round", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 3, roundSnapshots: false });
    try {
      const { deps, snapshotRound, restoreSnapshot } = ratchetDeps([failV(2), failV(1), failV(3)]);
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      expect(snapshotRound).not.toHaveBeenCalled();
      expect(restoreSnapshot).not.toHaveBeenCalled();
      for (const rec of ledgerOf(ctx)) {
        expect(rec.snapshotRef ?? null).toBeNull();
        expect(rec.restore).toBeUndefined();
      }
      expect(reportOf(ctx)).toMatch(/^- \*\*Workspace holds:\*\* round 3\b/m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, T);

  it("defaults to ON", () => {
    expect(defaultConfig().build.roundSnapshots).toBe(true);
  });
});

describe("prune only on an ACTUAL commit (assertion 11 flow)", () => {
  async function passRun(opts: { autoCommit: boolean; commits: number }) {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 3 }, (c) => {
      c.git = { ...c.git, autoCommit: opts.autoCommit };
    });
    ctx.store.data.build.branch = "sparra/x";
    const r = ratchetDeps([passV()]);
    r.deps.commitItem = vi.fn(async () => {
      r.calls.push("commit");
      return { ok: opts.commits > 0, commits: opts.commits };
    });
    await cmdBuild(ctx, { workspaceOverride: dir }, r.deps);
    return { ctx, dir, ...r };
  }

  it("(a) autoCommit on + commits:1 → prune(run,item) exactly after commitItem resolves", async () => {
    const { ctx, dir, calls, pruneSnapshotRefs } = await passRun({ autoCommit: true, commits: 1 });
    try {
      expect(ctx.store.data.build.items[ITEM]!.status).toBe("passed");
      expect(pruneSnapshotRefs).toHaveBeenCalledTimes(1);
      expect(pruneSnapshotRefs.mock.calls[0]![1]).toEqual({ runId: ctx.store.data.build.runId, itemId: ITEM });
      expect(calls).toEqual(["snapshot r1", "commit", `prune ${ctx.store.data.build.runId}/${ITEM}`]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, T);

  it("(b) autoCommit OFF → no prune; acceptance still completes", async () => {
    const { ctx, dir, pruneSnapshotRefs, deps } = await passRun({ autoCommit: false, commits: 1 });
    try {
      const st = ctx.store.data.build.items[ITEM]!;
      expect(st.status).toBe("passed");
      expect(st.acceptance?.committed).toBe(true);
      expect(deps.commitItem).not.toHaveBeenCalled();
      expect(pruneSnapshotRefs).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, T);

  it("(c) autoCommit on but commitItem returns commits:0 → no prune", async () => {
    const { ctx, dir, pruneSnapshotRefs, deps } = await passRun({ autoCommit: true, commits: 0 });
    try {
      expect(ctx.store.data.build.items[ITEM]!.status).toBe("passed");
      expect(deps.commitItem).toHaveBeenCalledTimes(1);
      expect(pruneSnapshotRefs).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, T);
});

describe("pre-evaluation budget halt (assertion 19)", () => {
  /** Generation #`haltAt` costs past the cap → haltOnBudget("generate") before evaluation. */
  function genHaltingAt(haltAt: number) {
    let g = 0;
    return async () => genOut({ costUsd: ++g === haltAt ? 10 : 0.001 });
  }

  it("(a) r1 fail(1), r2 fail(2), r3 generate-phase halt → restored to r1", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 6, maxBudgetUsdPerItem: 5 });
    try {
      const { deps, restoreSnapshot, snapshotRound } = ratchetDeps([failV(1), failV(2)], { generateItem: genHaltingAt(3) });
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      const st = ctx.store.data.build.items[ITEM]!;
      expect(st.status).toBe("budget_exceeded");
      expect(st.round).toBe(3);
      expect(snapshotRound).toHaveBeenCalledTimes(2);
      expect(restoreSnapshot).toHaveBeenCalledTimes(1);
      expect(restoreSnapshot.mock.calls[0]![0]).toMatchObject({ ref: refFor(ctx, 1) });
      const halt = ledgerOf(ctx).at(-1)!;
      expect(halt.decision).toBe("budget-halt");
      expect(halt.round).toBe(3);
      expect(halt.snapshotRef).toBeNull(); // the unevaluated round has no snapshot
      expect(halt.restore).toEqual({ kind: "restored", round: 1, ref: refFor(ctx, 1) });
      expect(reportOf(ctx)).toMatch(/^- \*\*Workspace holds:\*\* round 1\b/m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, T);

  it("(b) r1 fail(1), r2 generate-phase halt → restore r1 EVEN THOUGH it is the last evaluated round", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 6, maxBudgetUsdPerItem: 5 });
    try {
      const { deps, restoreSnapshot } = ratchetDeps([failV(1)], { generateItem: genHaltingAt(2) });
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      expect(ctx.store.data.build.items[ITEM]!.status).toBe("budget_exceeded");
      expect(restoreSnapshot).toHaveBeenCalledTimes(1);
      expect(restoreSnapshot.mock.calls[0]![0]).toMatchObject({ ref: refFor(ctx, 1) });
      expect(ledgerOf(ctx).at(-1)!.restore).toMatchObject({ kind: "restored", round: 1 });
      expect(reportOf(ctx)).toMatch(/^- \*\*Workspace holds:\*\* round 1\b/m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, T);

  it("(c) no evaluated round (halt in r1 generate) → no snapshot/restore, none/null, never a fabricated round", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 6, maxBudgetUsdPerItem: 5 });
    try {
      const { deps, restoreSnapshot, snapshotRound } = ratchetDeps([failV(1)], { generateItem: genHaltingAt(1) });
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      expect(ctx.store.data.build.items[ITEM]!.status).toBe("budget_exceeded");
      expect(snapshotRound).not.toHaveBeenCalled();
      expect(restoreSnapshot).not.toHaveBeenCalled();
      const halt = ledgerOf(ctx).at(-1)!;
      expect(halt.snapshotRef).toBeNull();
      expect(halt.restore).toMatchObject({ kind: "none", round: null });
      expect(halt.restore && "reason" in halt.restore ? halt.restore.reason : "").toMatch(/no evaluated round/);
      const rep = reportOf(ctx);
      expect(rep).toMatch(/Workspace holds:\*\* round 1 \(unevaluated/);
      expect(rep).not.toContain("refs/sparra/snapshots");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, T);
});

describe("pre-round halt on an already-recorded round (terminal record survives the per-round dedupe)", () => {
  it("r1 pivot, r2 pivot, then budget trips at the NEXT pre-round check → ONE terminal record with the restore; status shows it", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 6, maxBudgetUsdPerItem: 5 }, (c) => {
      c.pivot = { ...c.pivot, N: 1, threshold: 50 };
    });
    try {
      const low = { design: 10, originality: 10, craft: 10, functionality: 10 };
      const { deps, restoreSnapshot } = ratchetDeps([failV(1, { scores: low }), failV(3, { scores: low })], {
        // Cost lands only AFTER r2's evaluation + its `pivot` ledger record, so the halt is the loop-top "pre-round" one.
        appendLearning: async (_paths, entry) => {
          if (entry.kind === "pivot" && entry.detail.includes("pivot #2")) ctx.store.data.build.items[ITEM]!.costUsd = 99;
        },
      });
      const { out: logged } = await captureLog(() => cmdBuild(ctx, { workspaceOverride: dir }, deps));
      expect(logged).toContain("pre-round");
      const st = ctx.store.data.build.items[ITEM]!;
      expect(st.status).toBe("budget_exceeded");
      expect(st.round).toBe(2);

      const led = ledgerOf(ctx);
      expect(led.filter((r) => r.round === 2).map((r) => r.decision)).toEqual(["pivot", "budget-halt"]);
      const terminal = led.filter((r) => r.restore !== undefined);
      expect(terminal).toHaveLength(1);
      expect(terminal[0]!.decision).toBe("budget-halt");
      expect(terminal[0]!.restore).toEqual({ kind: "restored", round: 1, ref: refFor(ctx, 1) });
      expect(restoreSnapshot).toHaveBeenCalledTimes(1);

      const { out } = await captureLog(() => cmdStatus(ctx, { attempts: true }));
      const haltLine = out.split("\n").find((l) => l.includes("budget-halt"))!;
      expect(haltLine).toContain("workspace→r1");
      expect(haltLine).toContain(refFor(ctx, 1));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, T);
});

describe("stop report rendering (assertion 14, pure)", () => {
  const base: StopReportInput = {
    scope: "build",
    id: "u1",
    outcome: "failed",
    reason: "r",
    bestScore: 70,
    bestRound: 2,
    workspaceRound: 2,
    rounds: 3,
    pivots: 0,
    costUsd: 1,
    tokensUsed: 10,
    artifact: { committed: false, uncommitted: "unknown" },
    blocking: [],
    failedAssertions: [],
    verdictPath: false,
    nextAction: "x",
  };
  it("renders the workspace round line (number, note, unknown)", () => {
    expect(renderStopReport(base)).toMatch(/^- \*\*Workspace holds:\*\* round 2$/m);
    expect(renderStopReport({ ...base, workspaceNote: "restored from refs/sparra/snapshots/r/u1/r2" })).toMatch(
      /^- \*\*Workspace holds:\*\* round 2 \(restored from refs\/sparra\/snapshots\/r\/u1\/r2\)$/m,
    );
    expect(renderStopReport({ ...base, workspaceRound: "unknown" })).toMatch(/^- \*\*Workspace holds:\*\* round unknown$/m);
  });
});
