import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cmdBuild, type BuildDeps } from "../src/phases/build.ts";
import { generateItem } from "../src/build/generate.ts";
import { evaluateItem } from "../src/build/evaluate.ts";
import { readAttemptLedger, buildAttemptLedgerPath } from "../src/build/attemptLedger.ts";
import { accrueResumedSegment, readSessionTotals, reportsCumulativeOnResume, sessionCostLedgerPath } from "../src/build/sessionCost.ts";
import { runSpendUsd } from "../src/build/budget.ts";
import type { IntegrityDeps } from "../src/build/integrity.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig, type SparraConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { WorkItem } from "../src/build/types.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

/**
 * The autonomous build loop's session resumes count only the resumed segment's own spend. A Claude
 * resume reports the session's CUMULATIVE cost/tokens (`cumulativeUsageOnResume: true`), a Codex one
 * reports the turn's own — both must total the same per-run spend.
 */

type Backend = "claude" | "codex";
const ITEM: WorkItem = { id: "item-001", title: "only", summary: "", dependsOn: [], rationale: "" };
const REPORT = '```json\n{"report":"did it","deviations":[]}\n```';
const PASS_JSON =
  '```json\n{"assertions":[{"id":1,"pass":true,"evidence":"ok"}],' +
  '"scores":{"design":90,"originality":90,"craft":90,"functionality":90},"verdict":"pass","blocking":[],"notes":"n"}\n```';
const cleanIntegrityDeps: IntegrityDeps = { listArtifactFiles: () => [], readFile: () => null, writeFile: () => {}, removeFile: () => {} };

async function makeCtx(backend: Backend, buildOver: Partial<SparraConfig["build"]> = {}): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-resumed-spend-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  fs.writeFileSync(paths.frozenPlan, "# Plan\nBuild a thing.\n");
  const store = StateStore.create(paths, "greenfield");
  store.data.phase = "frozen";
  const config = defaultConfig();
  config.build = { ...config.build, ...buildOver };
  config.exercise.mechanism = "custom"; // keep the evaluator off the observed-run gate
  config.roles.generator = { ...config.roles.generator, backend };
  config.roles.evaluator = { ...config.roles.evaluator, backend };
  return { ctx: { root: dir, paths, config, store }, dir };
}

/** A fake session: the i-th call returns segs[i] (text + reported cost/tokens), same session id. */
function session(segs: { text: string; costUsd: number; tokens: number }[], sessionId = "sess-1") {
  const calls: RunSessionParams[] = [];
  const fn = async (p: RunSessionParams): Promise<RunResult> => {
    const s = segs[Math.min(calls.length, segs.length - 1)]!;
    calls.push(p);
    return {
      ok: true, subtype: "success", resultText: s.text, sessionId,
      costUsd: s.costUsd, tokens: s.tokens, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
    };
  };
  return { calls, fn };
}

/** The same scenario on both backends: the first segment is $3.00 / 100k; the re-ask's own spend is
 *  $0.40 / 10k, which Claude reports cumulatively ($3.40 / 110k) and Codex per-turn. */
const reaskSegments = (backend: Backend, firstText: string, reaskText: string) => [
  { text: firstText, costUsd: 3, tokens: 100_000 },
  backend === "claude" ? { text: reaskText, costUsd: 3.4, tokens: 110_000 } : { text: reaskText, costUsd: 0.4, tokens: 10_000 },
];

const cleanup = (dir: string) => fs.rmSync(dir, { recursive: true, force: true });

describe("capability lookup + segment accrual", () => {
  it("Claude reports cumulatively on resume, Codex per-turn; an unknown backend passes figures through", () => {
    expect(reportsCumulativeOnResume("claude")).toBe(true);
    expect(reportsCumulativeOnResume(undefined)).toBe(true); // the default backend
    expect(reportsCumulativeOnResume("codex")).toBe(false);
    expect(reportsCumulativeOnResume("no-such-backend")).toBe(false);
  });

  it("accrueResumedSegment adds only the segment's own spend (cumulative) or the whole figure (per-turn)", () => {
    const first = { run: { costUsd: 3, tokens: 100_000 }, session: { costUsd: 3, tokens: 100_000 } };
    expect(accrueResumedSegment(first, { costUsd: 3.4, tokens: 110_000 }, true)).toEqual({
      run: { costUsd: 3.4, tokens: 110_000 },
      session: { costUsd: 3.4, tokens: 110_000 },
    });
    expect(accrueResumedSegment(first, { costUsd: 0.4, tokens: 10_000 }, false)).toEqual({
      run: { costUsd: 3.4, tokens: 110_000 },
      session: { costUsd: 3.4, tokens: 110_000 },
    });
  });
});

describe("generateItem — the report re-ask counts only its own segment", () => {
  for (const backend of ["claude", "codex"] as const) {
    it(`${backend}: $3.00/100k + re-ask → $3.40/110k for the invocation (not $6.40/210k)`, async () => {
      const { ctx, dir } = await makeCtx(backend);
      const rec = session(reaskSegments(backend, "no report json here", REPORT));
      const out = await generateItem({ ctx, item: ITEM, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1, maxBudgetUsd: 5, runSessionFn: rec.fn });
      expect(rec.calls).toHaveLength(2);
      expect(rec.calls[1]!.resume).toBe("sess-1"); // the re-ask resumed the same session
      expect(out.report).toBe("did it");
      expect(out.costUsd).toBeCloseTo(3.4, 9);
      expect(out.tokens).toBe(110_000);
      // The session's running total is recorded for a later round's resume.
      expect(readSessionTotals(sessionCostLedgerPath(ctx.paths), backend, "sess-1")).toEqual({ costUsd: 3.4, tokens: 110_000 });
      cleanup(dir);
    });
  }
});

describe("generateItem — a cross-round resume (resumeSessionId) counts only this round's segment", () => {
  for (const backend of ["claude", "codex"] as const) {
    it(`${backend}: round 1 $3.00/100k, resumed round 2 own spend $0.40/10k → round 2 reports $0.40/10k`, async () => {
      const { ctx, dir } = await makeCtx(backend);
      const r1 = session([{ text: REPORT, costUsd: 3, tokens: 100_000 }]);
      const g1 = await generateItem({ ctx, item: ITEM, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1, runSessionFn: r1.fn });
      expect(g1.costUsd).toBe(3);
      const r2 = session([backend === "claude" ? { text: REPORT, costUsd: 3.4, tokens: 110_000 } : { text: REPORT, costUsd: 0.4, tokens: 10_000 }]);
      const g2 = await generateItem({
        ctx, item: ITEM, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 2, resumeSessionId: "sess-1", runSessionFn: r2.fn,
      });
      expect(r2.calls[0]!.resume).toBe("sess-1");
      expect(g2.costUsd).toBeCloseTo(0.4, 9);
      expect(g2.tokens).toBe(10_000);
      expect(g1.costUsd + g2.costUsd).toBeCloseTo(3.4, 9);
      expect(readSessionTotals(sessionCostLedgerPath(ctx.paths), backend, "sess-1")).toEqual({ costUsd: 3.4, tokens: 110_000 });
      cleanup(dir);
    });
  }

  it("a fresh restart never subtracts: the ledger is not consulted without a resume", async () => {
    const { ctx, dir } = await makeCtx("claude");
    await generateItem({ ctx, item: ITEM, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1, runSessionFn: session([{ text: REPORT, costUsd: 3, tokens: 100_000 }]).fn });
    const r = session([{ text: REPORT, costUsd: 3.4, tokens: 110_000 }]);
    const out = await generateItem({
      ctx, item: ITEM, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 2, resumeSessionId: "sess-1", fresh: true, runSessionFn: r.fn,
    });
    expect(r.calls[0]!.resume).toBeUndefined();
    expect(out.costUsd).toBe(3.4); // a new session's figure is its own
    cleanup(dir);
  });
});

describe("evaluateItem — the verdict re-ask counts only its own segment", () => {
  for (const backend of ["claude", "codex"] as const) {
    it(`${backend}: $3.00/100k + re-ask → $3.40/110k (not $6.40/210k)`, async () => {
      const { ctx, dir } = await makeCtx(backend);
      const rec = session(reaskSegments(backend, "no verdict json here", PASS_JSON));
      const out = await evaluateItem({
        ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1, maxBudgetUsd: 5,
        traceDir: path.join(dir, "trace"), traceSeq: 1, runSessionFn: rec.fn, integrityDeps: cleanIntegrityDeps,
      });
      expect(rec.calls).toHaveLength(2);
      expect(rec.calls[1]!.resume).toBe("sess-1");
      expect(out.verdict.verdict).toBe("pass");
      expect(out.costUsd).toBeCloseTo(3.4, 9);
      expect(out.tokens).toBe(110_000);
      cleanup(dir);
    });
  }
});

describe("cmdBuild — item + run accounting use the per-run figure", () => {
  const baseDeps = (): Partial<BuildDeps> => ({
    ensureAutoProbed: async () => {},
    decompose: async () => [ITEM],
    negotiateContract: async () => ({ text: "contract", agreed: true, tracesUsed: 0 }),
    recordDeviations: async () => ({ changelog: 0, proposals: 0 }),
    reconcilePlan: async () => {},
  });
  const freeSession = (text: string) => session([{ text, costUsd: 0, tokens: 0 }], "free");
  const ledgerCost = (ctx: Ctx) =>
    readAttemptLedger(buildAttemptLedgerPath(ctx.paths, ctx.store.data.build.runId!, "item-001")).map((r) => r.cost);

  for (const backend of ["claude", "codex"] as const) {
    it(`${backend}: generator re-ask → item $3.40/110k, ledger round cost $3.40, per-item $5 and per-run $5 caps not tripped`, async () => {
      const { ctx, dir } = await makeCtx(backend, { maxBudgetUsdPerItem: 5, maxBudgetUsdPerRun: 5, maxRoundsPerItem: 1 });
      const gen = session(reaskSegments(backend, "no report json here", REPORT));
      const ev = freeSession(PASS_JSON);
      const res = await cmdBuild(ctx, { workspaceOverride: dir }, {
        ...baseDeps(),
        generateItem: (args) => generateItem({ ...args, runSessionFn: gen.fn }),
        evaluateItem: (args) => evaluateItem({ ...args, runSessionFn: ev.fn, integrityDeps: cleanIntegrityDeps }),
      });
      const st = ctx.store.data.build.items["item-001"]!;
      expect(gen.calls).toHaveLength(2);
      expect(st.costUsd).toBeCloseTo(3.4, 9);
      expect(st.tokensUsed).toBe(110_000);
      expect(st.status).toBe("passed"); // $6.40 would have tripped both $5 caps
      expect(res.budgetExceeded).toBe(0);
      expect(res.runCap).toBeUndefined();
      expect(runSpendUsd(Object.values(ctx.store.data.build.items))).toBeCloseTo(3.4, 9); // what the run-cap check sums
      expect(ledgerCost(ctx).at(-1)).toBeCloseTo(3.4, 9);
      cleanup(dir);
    });

    it(`${backend}: evaluator re-ask → item $3.40/110k, ledger round cost $3.40, per-item $5 and per-run $5 caps not tripped`, async () => {
      const { ctx, dir } = await makeCtx(backend, { maxBudgetUsdPerItem: 5, maxBudgetUsdPerRun: 5, maxRoundsPerItem: 1 });
      const gen = freeSession(REPORT);
      const ev = session(reaskSegments(backend, "no verdict json here", PASS_JSON));
      const res = await cmdBuild(ctx, { workspaceOverride: dir }, {
        ...baseDeps(),
        generateItem: (args) => generateItem({ ...args, runSessionFn: gen.fn }),
        evaluateItem: (args) => evaluateItem({ ...args, runSessionFn: ev.fn, integrityDeps: cleanIntegrityDeps }),
      });
      const st = ctx.store.data.build.items["item-001"]!;
      expect(ev.calls).toHaveLength(2);
      expect(st.costUsd).toBeCloseTo(3.4, 9);
      expect(st.tokensUsed).toBe(110_000);
      expect(st.status).toBe("passed");
      expect(res.budgetExceeded).toBe(0);
      expect(res.runCap).toBeUndefined();
      expect(ledgerCost(ctx).at(-1)).toBeCloseTo(3.4, 9);
      cleanup(dir);
    });

    it(`${backend}: a patch round resuming the generator session adds only that round's spend`, async () => {
      const { ctx, dir } = await makeCtx(backend, { maxBudgetUsdPerItem: 5, maxBudgetUsdPerRun: 5, maxRoundsPerItem: 2, escalateAfterRounds: 0 });
      // Round 1 spends $3.00/100k; round 2 resumes the session and spends $0.40/10k of its own.
      const gen = session([
        { text: REPORT, costUsd: 3, tokens: 100_000 },
        backend === "claude" ? { text: REPORT, costUsd: 3.4, tokens: 110_000 } : { text: REPORT, costUsd: 0.4, tokens: 10_000 },
      ]);
      const FAIL_JSON = PASS_JSON.replace('"verdict":"pass"', '"verdict":"fail"').replace(/:90/g, ":20").replace('"blocking":[]', '"blocking":["fix it"]');
      let evals = 0;
      const res = await cmdBuild(ctx, { workspaceOverride: dir }, {
        ...baseDeps(),
        generateItem: (args) => generateItem({ ...args, runSessionFn: gen.fn }),
        evaluateItem: (args) => evaluateItem({ ...args, runSessionFn: freeSession(evals++ === 0 ? FAIL_JSON : PASS_JSON).fn, integrityDeps: cleanIntegrityDeps }),
      });
      const st = ctx.store.data.build.items["item-001"]!;
      expect(gen.calls).toHaveLength(2);
      expect(gen.calls[1]!.resume).toBe("sess-1"); // the patch round resumed round 1's session
      expect(st.costUsd).toBeCloseTo(3.4, 9);
      expect(st.tokensUsed).toBe(110_000);
      expect(st.status).toBe("passed");
      expect(res.runCap).toBeUndefined();
      expect(ledgerCost(ctx).at(-1)).toBeCloseTo(3.4, 9);
      cleanup(dir);
    });
  }
});
