import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cmdBuild, type BuildDeps } from "../src/phases/build.ts";
import { decompose } from "../src/build/decompose.ts";
import { diffClaims } from "../src/build/claims.ts";
import { DEFAULT_PROMPTS } from "../src/prompts.ts";
import { Paths } from "../src/paths.ts";
import { StateStore, newState, type ItemState } from "../src/state.ts";
import { validateDepGraph } from "../src/build/depGraph.ts";
import { maybeResetWorkspace, type ResetDeps } from "../src/build/reset.ts";
import { APPROACH_CAP, FAILURE_CAP } from "../src/build/attempts.ts";
import { TRUNCATION_MARKER } from "../src/build/feedback.ts";
import { defaultConfig, type SparraConfig } from "../src/config.ts";
import { TECHNIQUE_MARKER } from "../src/memory.ts";
import type { Ctx } from "../src/context.ts";
import type { WorkItem, Verdict } from "../src/build/types.ts";
import { generateItem, type GenerateOutput } from "../src/build/generate.ts";
import { writeRunStopReport } from "../src/stopReport.ts";
import { readAttemptLedger, buildAttemptLedgerPath } from "../src/build/attemptLedger.ts";
import type { EvalOutput } from "../src/build/evaluate.ts";
import type { CommandExecutor, ExecOutcome } from "../src/build/exec.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";
import type { LimitHit } from "../src/sdk/backend.ts";
import { refuteFailures, type RefuteOutput } from "../src/build/refute.ts";

function makeVerdict(pass: boolean, scores: Partial<Verdict["scores"]> = {}): Verdict {
  return {
    assertions: [],
    scores: { design: 80, originality: 80, craft: 80, functionality: 80, ...scores },
    weightedTotal: pass ? 90 : 30,
    verdict: pass ? "pass" : "fail",
    blocking: pass ? [] : ["something is wrong"],
    notes: "n",
  };
}

function genOut(over: Partial<GenerateOutput> = {}): GenerateOutput {
  return { report: "", deviations: [], sessionId: "g", hitMaxTurns: false, hitBudget: false, costUsd: 0.001, tokens: 100, ...over };
}
function evalOut(pass: boolean, over: Partial<EvalOutput> = {}): EvalOutput {
  return { verdict: makeVerdict(pass), raw: "", sessionId: "e", costUsd: 0.001, tokens: 100, ...over };
}

function captureStdout() {
  // The logger is silenced under vitest; lift the gate via the documented escape hatch while capturing.
  const priorLogInTests = process.env.SPARRA_LOG_IN_TESTS;
  process.env.SPARRA_LOG_IN_TESTS = "1";
  let buf = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    return true;
  });
  return {
    lines: () => buf,
    restore: () => {
      spy.mockRestore();
      if (priorLogInTests === undefined) delete process.env.SPARRA_LOG_IN_TESTS;
      else process.env.SPARRA_LOG_IN_TESTS = priorLogInTests;
    },
  };
}

async function makeCtx(buildOver: Partial<SparraConfig["build"]> = {}): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-build-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  fs.writeFileSync(paths.frozenPlan, "# Plan\nBuild some things.\n");
  const store = StateStore.create(paths, "greenfield");
  store.data.phase = "frozen";
  const config = defaultConfig();
  config.build = { ...config.build, ...buildOver };
  return { ctx: { root: dir, paths, config, store }, dir };
}

/** Deps that never touch the SDK/git; per-test overrides supply generate/evaluate. */
function baseDeps(): Partial<BuildDeps> {
  return {
    ensureAutoProbed: async () => {},
    negotiateContract: async () => ({ text: "contract", agreed: true, tracesUsed: 0 }),
    recordDeviations: async () => ({ changelog: 0, proposals: 0 }),
    reconcilePlan: async () => {},
  };
}

const items: WorkItem[] = [
  { id: "item-001", title: "first", summary: "", dependsOn: [], rationale: "" },
  { id: "item-002", title: "second", summary: "", dependsOn: [], rationale: "" },
];

describe("cmdBuild — per-item budget guard (CHANGE 1)", () => {
  it("halts an item as budget_exceeded when its USD cost crosses the cap, and continues to the next item", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0.01, maxRoundsPerItem: 6 });
    const genCalls: string[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => items,
      generateItem: async (args) => {
        genCalls.push(args.item.id);
        // item-001 immediately blows the tiny cap; item-002 is cheap.
        return genOut({ costUsd: args.item.id === "item-001" ? 5 : 0.001 });
      },
      evaluateItem: async (args) => evalOut(args.item.id === "item-002"),
    };

    const res = await cmdBuild(ctx, { workspaceOverride: dir }, deps);

    expect(ctx.store.data.build.items["item-001"]!.status).toBe("budget_exceeded");
    expect(ctx.store.data.build.items["item-002"]!.status).toBe("passed");
    expect(res.budgetExceeded).toBe(1);
    expect(res.passed).toBe(1);
    // The run did not crash — it moved on and exercised item-002.
    expect(genCalls).toContain("item-002");

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("halts on the TOKEN cap (the subscription lever) and continues the run", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxTokensPerItem: 1000, maxRoundsPerItem: 6 });
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => items,
      generateItem: async (args) =>
        // item-001 blows the token cap on the first round; item-002 stays small.
        genOut({ tokens: args.item.id === "item-001" ? 5000 : 50, costUsd: 0 }),
      evaluateItem: async (args) => evalOut(args.item.id === "item-002", { tokens: 50, costUsd: 0 }),
    };

    const res = await cmdBuild(ctx, { workspaceOverride: dir }, deps);

    expect(ctx.store.data.build.items["item-001"]!.status).toBe("budget_exceeded");
    expect(ctx.store.data.build.items["item-001"]!.tokensUsed).toBeGreaterThanOrEqual(1000);
    expect(ctx.store.data.build.items["item-002"]!.status).toBe("passed");
    expect(res.budgetExceeded).toBe(1);
    expect(res.passed).toBe(1);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does not cap when both budgets are 0 (explicit opt-out)", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxTokensPerItem: 0, maxRoundsPerItem: 2 });
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [items[0]!],
      generateItem: async () => genOut({ costUsd: 1000, tokens: 10_000_000 }),
      evaluateItem: async () => evalOut(true, { costUsd: 1000, tokens: 10_000_000 }),
    };
    const res = await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(res.budgetExceeded).toBe(0);
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("halts on build.zeroCostTokenCap when the USD cap is active but reported cost is zero", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxTokensPerItem: 0, zeroCostTokenCap: 1000, maxRoundsPerItem: 6 });
    const out = captureStdout();
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [items[0]!],
      generateItem: async () => genOut({ costUsd: 0, tokens: 1000 }),
      evaluateItem: async () => evalOut(true),
    };

    const res = await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    out.restore();

    expect(ctx.store.data.build.items["item-001"]!.status).toBe("budget_exceeded");
    expect(res.budgetExceeded).toBe(1);
    expect(out.lines()).toMatch(/build\.zeroCostTokenCap 1000/i);
    expect(out.lines()).toMatch(/USD cap did not bind because reported cost was zero or unknown/i);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("treats missing costUsd as zero for the fallback cap and keeps item cost finite", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxTokensPerItem: 0, zeroCostTokenCap: 1000, maxRoundsPerItem: 6 });
    const out = captureStdout();
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [items[0]!],
      generateItem: async () => ({ ...genOut({ tokens: 1000 }), costUsd: undefined as unknown as number }),
      evaluateItem: async () => evalOut(true),
    };

    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    out.restore();

    const st = ctx.store.data.build.items["item-001"]!;
    expect(st.status).toBe("budget_exceeded");
    expect(Number.isFinite(st.costUsd)).toBe(true);
    expect(st.costUsd).toBe(0);
    expect(out.lines()).toMatch(/zero or unknown/i);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does not halt on the zero-cost fallback when build.zeroCostTokenCap is 0", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxTokensPerItem: 0, zeroCostTokenCap: 0, maxRoundsPerItem: 2 });
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [items[0]!],
      generateItem: async () => genOut({ costUsd: 0, tokens: 10_000_000 }),
      evaluateItem: async () => evalOut(true, { costUsd: 0, tokens: 10_000_000 }),
    };

    const res = await cmdBuild(ctx, { workspaceOverride: dir }, deps);

    expect(res.budgetExceeded).toBe(0);
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("names explicit maxTokensPerItem as the effective cap when it overrides zeroCostTokenCap", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxTokensPerItem: 50_000, zeroCostTokenCap: 1000, maxRoundsPerItem: 2 });
    const out = captureStdout();
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [items[0]!],
      generateItem: async () => genOut({ costUsd: 0, tokens: 10 }),
      evaluateItem: async () => evalOut(true, { costUsd: 0, tokens: 10 }),
    };

    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    out.restore();

    expect(out.lines()).toMatch(/build\.maxTokensPerItem \(50000 tokens\)/);
    expect(out.lines()).not.toMatch(/effective token bound: build\.zeroCostTokenCap/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does not warn or fallback-halt when reported cost is nonzero", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxTokensPerItem: 0, zeroCostTokenCap: 1000, maxRoundsPerItem: 2 });
    const out = captureStdout();
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [items[0]!],
      generateItem: async () => genOut({ costUsd: 0.001, tokens: 10_000 }),
      evaluateItem: async () => evalOut(true, { costUsd: 0.001, tokens: 10_000 }),
    };

    const res = await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    out.restore();

    expect(res.budgetExceeded).toBe(0);
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    expect(out.lines()).not.toMatch(/zero or unknown/i);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cmdBuild — budget-death short-circuit (U1)", () => {
  const one: WorkItem[] = [{ id: "item-001", title: "only", summary: "", dependsOn: [], rationale: "" }];
  const failCraft = (): EvalOutput => evalOut(false, { verdict: makeVerdict(false, { craft: 10 }) });
  const ledgerFor = (ctx: Ctx) =>
    readAttemptLedger(buildAttemptLedgerPath(ctx.paths, ctx.store.data.build.runId!, "item-001"));

  it("(A3/A9) budget death with headroom → NO evaluator that round; the dead session's spend still accrues; resumes and passes", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxRoundsPerItem: 4, escalateAfterRounds: 0 });
    let genCalls = 0;
    let evalCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => {
        genCalls++;
        // Round 1 dies on the per-role cap (headroom remains); round 2 completes cleanly.
        return genCalls === 1
          ? genOut({ hitBudget: true, costUsd: 0.5, tokens: 1000, sessionId: "dead-1" })
          : genOut({ costUsd: 0.1, tokens: 100, sessionId: "live-2" });
      },
      evaluateItem: async () => {
        evalCalls++;
        return evalOut(true, { costUsd: 0, tokens: 0 }); // zero-cost eval so the spend assertion is exact
      },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const st = ctx.store.data.build.items["item-001"]!;
    expect(genCalls).toBe(2);
    expect(evalCalls).toBe(1); // the budget-dead round was NEVER graded
    expect(st.status).toBe("passed");
    // Truthful spend: the dead session's cost/tokens still accrued to the item.
    expect(st.costUsd).toBeCloseTo(0.6);
    expect(st.tokensUsed).toBe(1100);
    // A budget bounce never advances the fail streaks.
    expect(st.criterionFailStreak).toEqual({});
    expect(st.assertionFailStreak ?? {}).toEqual({});
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A8) the headroom bounce writes NO ledger record — the reused round number stays free for the later genuine decision", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxRoundsPerItem: 4, escalateAfterRounds: 0 });
    let genCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => {
        genCalls++;
        return genCalls === 1
          ? genOut({ hitBudget: true, costUsd: 0.5, sessionId: "dead-1" })
          : genOut({ costUsd: 0.1, sessionId: "live-2" });
      },
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const ledger = ledgerFor(ctx);
    // Exactly ONE record — the round-1 accept. No phantom budget-bounce record occupies round 1,
    // and the accept reuses that same round number (proving the slot was freed).
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.decision).toBe("accept");
    expect(ledger[0]!.round).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A4a) after a budget-dead round the NEXT generation resumes the SAME session (resumeSessionId) on the same backend", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxRoundsPerItem: 4, escalateAfterRounds: 0 });
    let genCalls = 0;
    const resumeIds: (string | undefined)[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async (args) => {
        genCalls++;
        resumeIds.push(args.resumeSessionId);
        return genCalls === 1
          ? genOut({ hitBudget: true, costUsd: 0.5, sessionId: "dead-1" })
          : genOut({ sessionId: "live-2" });
      },
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(resumeIds[0]).toBeUndefined(); // round 1 started fresh
    expect(resumeIds[1]).toBe("dead-1"); // round 2 resumes the budget-dead session
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A4b) budget death DURING a fresh pivot → next generation resumes with fresh:false; the pivot reset runs exactly once", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxRoundsPerItem: 5, escalateAfterRounds: 0 });
    let resetInvoked = 0;
    let evalCalls = 0;
    const genFlags: { fresh: boolean; resume: string | undefined }[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      maybeResetWorkspace: () => {
        resetInvoked++;
        return { reset: true };
      },
      generateItem: async (args) => {
        genFlags.push({ fresh: !!args.fresh, resume: args.resumeSessionId });
        // The fresh (pivot) generation dies on budget; every other generation is clean.
        return args.fresh
          ? genOut({ hitBudget: true, costUsd: 0.3, sessionId: "dead-pivot" })
          : genOut({ costUsd: 0.1, sessionId: `s${genFlags.length}` });
      },
      evaluateItem: async () => {
        evalCalls++;
        // Rounds 1-3 fail the SAME criterion → GAN pivot at round 3; after the pivot, pass.
        return evalCalls <= 3 ? failCraft() : evalOut(true);
      },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const st = ctx.store.data.build.items["item-001"]!;
    expect(st.pivots).toBeGreaterThanOrEqual(1);
    // The fresh pivot generation (index 3) died on budget; the very next generation resumes the
    // SAME dead session with fresh:false — so the pivot reset is NOT repeated on the bounce.
    const deadIdx = genFlags.findIndex((g) => g.fresh);
    expect(deadIdx).toBeGreaterThanOrEqual(0);
    expect(genFlags[deadIdx + 1]).toEqual({ fresh: false, resume: "dead-pivot" });
    expect(resetInvoked).toBe(1); // the pivot reset ran exactly once, never again on the bounce
    expect(st.status).toBe("passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A5) budget death whose accrued cost crosses the cap → budget_exceeded via the halt path; evaluator never called", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0.5, maxRoundsPerItem: 4, escalateAfterRounds: 0 });
    let evalCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut({ hitBudget: true, costUsd: 5, tokens: 1000 }), // one death blows the $0.5 cap
      evaluateItem: async () => {
        evalCalls++;
        return evalOut(true);
      },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const st = ctx.store.data.build.items["item-001"]!;
    expect(st.status).toBe("budget_exceeded");
    expect(evalCalls).toBe(0);
    const ledger = ledgerFor(ctx);
    const halt = ledger.find((r) => r.decision === "budget-halt");
    expect(halt).toBeDefined();
    // A pre-evaluation halt carries null eval fields — never fabricated.
    expect(halt!.score).toBeNull();
    expect(halt!.verdict).toBeNull();
    expect(halt!.verdictPath).toBeNull();
    // budget_exceeded learning was recorded.
    expect(fs.readFileSync(ctx.paths.memory, "utf8")).toMatch(/budget_exceeded/i);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A6) a generator that ALWAYS dies on budget (nonzero cost) terminates ONLY via budget_exceeded — never rounds-exhausted failed; round slot restored, no failed streak", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxRoundsPerItem: 3, escalateAfterRounds: 0 });
    let genCalls = 0;
    let evalCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => {
        genCalls++;
        return genOut({ hitBudget: true, costUsd: 1, tokens: 100 });
      },
      evaluateItem: async () => {
        evalCalls++;
        return evalOut(true);
      },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const st = ctx.store.data.build.items["item-001"]!;
    expect(st.status).toBe("budget_exceeded"); // cost crossed the $5 cap, never rounds-exhausted
    expect(evalCalls).toBe(0);
    // Round restitution: MORE generations ran than maxRoundsPerItem (3) — each bounce gave the slot
    // back. Without the give-back the item would have terminalized "failed" at 3 rounds.
    expect(genCalls).toBeGreaterThan(3);
    expect(st.failedRounds ?? 0).toBe(0);
    expect(st.criterionFailStreak).toEqual({});
    const ledger = ledgerFor(ctx);
    expect(ledger.some((r) => r.decision === "terminal-fail")).toBe(false);
    expect(ledger.some((r) => r.decision === "budget-halt")).toBe(true);
    const mem = fs.readFileSync(ctx.paths.memory, "utf8");
    expect(mem).toMatch(/budget_exceeded/i);
    expect(mem).not.toMatch(/did not pass in/); // no behavioral-failure learning
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A6 pivot-entry) always-budget-dead AFTER a pivot still terminates via budget_exceeded; bounces stay fresh:false and the reset runs at most once", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxRoundsPerItem: 5, escalateAfterRounds: 0 });
    let resetInvoked = 0;
    let evalCalls = 0;
    let sawFreshBudgetDeath = false;
    const genFreshFlags: boolean[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      maybeResetWorkspace: () => {
        resetInvoked++;
        return { reset: true };
      },
      generateItem: async (args) => {
        // Rounds 1-3 are clean (so the evaluator can drive a pivot); from the fresh pivot on, every
        // generation dies on budget with nonzero cost.
        genFreshFlags.push(!!args.fresh);
        if (args.fresh) sawFreshBudgetDeath = true;
        return sawFreshBudgetDeath
          ? genOut({ hitBudget: true, costUsd: 1, tokens: 100, sessionId: "dead-pivot" })
          : genOut({ costUsd: 0.1, sessionId: "clean" });
      },
      evaluateItem: async () => {
        evalCalls++;
        return failCraft(); // fail the same criterion every graded round → pivot at round 3
      },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const st = ctx.store.data.build.items["item-001"]!;
    expect(st.pivots).toBeGreaterThanOrEqual(1);
    expect(st.status).toBe("budget_exceeded"); // cost crossed the cap, never rounds-exhausted "failed"
    expect(resetInvoked).toBe(1); // the pivot reset ran once; the budget bounces never re-reset
    // Exactly one fresh (pivot) generation; every generation after it resumed fresh:false.
    const firstFresh = genFreshFlags.indexOf(true);
    expect(firstFresh).toBeGreaterThanOrEqual(0);
    expect(genFreshFlags.filter((f) => f).length).toBe(1);
    expect(genFreshFlags.slice(firstFresh + 1).every((f) => f === false)).toBe(true);
    const ledger = ledgerFor(ctx);
    expect(ledger.some((r) => r.decision === "terminal-fail")).toBe(false);
    expect(ledger.some((r) => r.decision === "budget-halt")).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A7 contrast) an otherwise-identical run with hitBudget:false is graded as today", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxRoundsPerItem: 4, escalateAfterRounds: 0 });
    let evalCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut({ hitBudget: false, costUsd: 0.5, sessionId: "live" }),
      evaluateItem: async () => {
        evalCalls++;
        return evalOut(true);
      },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(evalCalls).toBe(1); // the evaluator DID run — no degenerate "never evaluate"
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cmdBuild — per-assertion escalation register (U2)", () => {
  const longEvidence = "diagnostic detail ".repeat(30) + "TRAILING-ROOT-CAUSE"; // > EVIDENCE_CAP
  function patchFailEval(): EvalOutput {
    return {
      verdict: {
        assertions: [{ id: 2, pass: false, evidence: longEvidence }],
        scores: { design: 60, originality: 60, craft: 60, functionality: 60 }, // all >= pivot threshold → patch, not pivot
        weightedTotal: 40,
        verdict: "fail",
        blocking: ["assertion 2 keeps failing"],
        notes: "n",
      },
      raw: "",
      sessionId: "e",
      costUsd: 0.001,
      tokens: 100,
    };
  }

  it("escalates after K same-assertion fails: round-3 feedback uncaps #2's evidence + diagnose-first; earlier round not escalated", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 3, assertionEscalateAfter: 2 });
    const feedbacks: (string | undefined)[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [items[0]!],
      generateItem: async (args) => {
        feedbacks.push(args.feedback);
        return genOut();
      },
      evaluateItem: async () => patchFailEval(),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const st = ctx.store.data.build.items["item-001"]!;
    expect(st.assertionFailStreak?.["2"]).toBeGreaterThanOrEqual(2);
    // Feedback delivered into round 3's generate was computed once #2's streak hit K=2.
    expect(feedbacks[2]).toContain("DIAGNOSE FIRST");
    expect(feedbacks[2]).toContain("#2");
    expect(feedbacks[2]).toContain(longEvidence); // uncapped
    // Round 2's feedback (streak only 1) is a plain, capped patch.
    expect(feedbacks[1]).not.toContain("DIAGNOSE FIRST");
    expect(feedbacks[1]).not.toContain(longEvidence);
    expect(feedbacks[1]).toContain(TRUNCATION_MARKER);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("disabled (assertionEscalateAfter:0): never escalates even after repeated same-assertion fails", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 3, assertionEscalateAfter: 0 });
    const feedbacks: (string | undefined)[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [items[0]!],
      generateItem: async (args) => {
        feedbacks.push(args.feedback);
        return genOut();
      },
      evaluateItem: async () => patchFailEval(),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    for (const fb of feedbacks) {
      if (!fb) continue;
      expect(fb).not.toContain("DIAGNOSE FIRST");
      expect(fb).not.toContain(longEvidence);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reset on GAN pivot: the generate right after the pivot sees an empty assertionFailStreak (cleared with criterionFailStreak)", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 4, assertionEscalateAfter: 2 });
    const streaksAtGen: Record<string, number>[] = [];
    const critAtGen: Record<string, number>[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [items[0]!],
      generateItem: async () => {
        const s = ctx.store.data.build.items["item-001"];
        streaksAtGen.push({ ...(s?.assertionFailStreak ?? {}) });
        critAtGen.push({ ...(s?.criterionFailStreak ?? {}) });
        return genOut();
      },
      // Same criterion (craft) below threshold every round → GAN pivot at N=3; #2 fails every round.
      evaluateItem: async () => ({
        verdict: {
          assertions: [{ id: 2, pass: false, evidence: "still broken" }],
          scores: { design: 80, originality: 80, craft: 10, functionality: 80 },
          weightedTotal: 40,
          verdict: "fail",
          blocking: ["b"],
          notes: "n",
        },
        raw: "",
        sessionId: "e",
        costUsd: 0.001,
        tokens: 100,
      }),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const st = ctx.store.data.build.items["item-001"]!;
    expect(st.pivots).toBeGreaterThanOrEqual(1);
    // Round 3's generate saw a growing streak; round 4's (right after the pivot) saw both maps reset.
    expect(streaksAtGen[2]).toEqual({ "2": 2 });
    expect(streaksAtGen[3]).toEqual({});
    expect(critAtGen[3]).toEqual({});
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cmdBuild — cross-run memory on pivot (CHANGE 3)", () => {
  it("writes a pivot learning to memory.md and injects prior learnings into the next item's prompt input", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 4 });
    const injected: Record<string, string> = {};
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => items,
      generateItem: async (args) => {
        injected[args.item.id] = args.priorLearnings ?? "";
        return genOut();
      },
      evaluateItem: async (args) =>
        // item-001 keeps failing on the SAME criterion (craft) → GAN pivot at N=3.
        args.item.id === "item-002" ? evalOut(true) : evalOut(false, { verdict: makeVerdict(false, { craft: 10 }) }),
    };

    await cmdBuild(ctx, { workspaceOverride: dir }, deps);

    // A pivot learning was persisted to memory.md.
    const mem = fs.readFileSync(ctx.paths.memory, "utf8");
    expect(mem).toMatch(/PIVOT/);
    expect(mem).toContain("item-001");
    expect(ctx.store.data.build.items["item-001"]!.pivots).toBeGreaterThanOrEqual(1);

    // The NEXT item received that memory in its session prompt input.
    expect(injected["item-002"]).toMatch(/PIVOT/);
    expect(injected["item-002"]).toContain("item-001");

    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cmdBuild — code review gate (opt-in)", () => {
  it("blocks a behaviorally-passing item until code review is clean", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 3 });
    ctx.config.review.enabled = true;
    const reviewRounds: number[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [items[0]!],
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true), // always passes the exercise
      reviewItem: async (args) => {
        reviewRounds.push(args.round);
        const blocking = args.round === 1 ? ["App.swift:5 — committed API key"] : [];
        return { findings: [], blocking, advisory: [], raw: "", sessionId: "rv", costUsd: 0, tokens: 5 };
      },
    };

    const res = await cmdBuild(ctx, { workspaceOverride: dir }, deps);

    // Blocked on round 1, re-reviewed on round 2, then accepted.
    expect(reviewRounds).toEqual([1, 2]);
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    expect(res.passed).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does not run code review when disabled (default)", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    let reviewed = false;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [items[0]!],
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
      reviewItem: async () => {
        reviewed = true;
        return { findings: [], blocking: [], advisory: [], raw: "", sessionId: "rv", costUsd: 0, tokens: 0 };
      },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(reviewed).toBe(false);
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cmdBuild — commit gating (opt-in, branch-only)", () => {
  it("commits each accepted item onto the Sparra branch when autoCommit is on", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.git.autoCommit = true;
    const committed: string[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      prepareWorkspace: () => ({ dir, branch: "sparra/test", note: "test worktree" }),
      decompose: async () => [items[0]!],
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
      commitItem: async (_ctx, a) => {
        committed.push(a.item.id);
        return { ok: true, commits: 1 };
      },
    };
    await cmdBuild(ctx, {}, deps); // no workspaceOverride → prepareWorkspace sets the branch
    expect(committed).toEqual(["item-001"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does not commit when autoCommit is off (default)", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    let called = false;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      prepareWorkspace: () => ({ dir, branch: "sparra/test", note: "t" }),
      decompose: async () => [items[0]!],
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
      commitItem: async () => {
        called = true;
        return { ok: true, commits: 1 };
      },
    };
    await cmdBuild(ctx, {}, deps);
    expect(called).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does not commit in-place (no Sparra branch) even when autoCommit is on", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.git.autoCommit = true;
    let called = false;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      prepareWorkspace: () => ({ dir, branch: undefined, note: "running in place" }),
      decompose: async () => [items[0]!],
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
      commitItem: async () => {
        called = true;
        return { ok: true, commits: 1 };
      },
    };
    await cmdBuild(ctx, {}, deps);
    expect(called).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cmdBuild — worktree dep provisioning (CHANGE D)", () => {
  it("calls provisionWorkspaceDeps once with (root, workspaceDir, cfg) when workspaceDir !== root", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    const wt = dir + "-wt"; // a worktree path distinct from the repo root
    const calls: Array<{ root: string; ws: string; cfg: unknown }> = [];
    const prewarmCalls: Array<{ root: string; ws: string; cfg: unknown }> = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      prepareWorkspace: () => ({ dir: wt, branch: "sparra/test", note: "t" }),
      provisionWorkspaceDeps: (root, ws, cfg) => {
        calls.push({ root, ws, cfg });
        return { copied: [], skipped: [], failed: [], pruned: [], unprovisioned: [] };
      },
      // U-X: the SwiftPM prewarm runs at PROVISIONING time (before any generate/evaluate).
      prewarmSwiftPackages: (root, ws, cfg) => {
        prewarmCalls.push({ root, ws, cfg });
        return { ran: false, ok: false, skipped: "not-a-swift-package" };
      },
      decompose: async () => [items[0]!],
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, {}, deps); // no override → prepareWorkspace yields the (distinct) worktree
    expect(calls.length).toBe(1);
    expect(calls[0]!.root).toBe(ctx.root);
    expect(calls[0]!.ws).toBe(wt);
    expect(calls[0]!.cfg).toEqual(ctx.config.git.provisionDeps); // exact config threaded through
    // U-X: prewarm invoked once at provisioning with the SAME (root, worktree, cfg).
    expect(prewarmCalls.length).toBe(1);
    expect(prewarmCalls[0]!.root).toBe(ctx.root);
    expect(prewarmCalls[0]!.ws).toBe(wt);
    expect(prewarmCalls[0]!.cfg).toEqual(ctx.config.git.provisionDeps);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does NOT provision when workspaceDir === root (in-place / override === root)", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    let called = false;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      provisionWorkspaceDeps: () => {
        called = true;
        return { copied: [], skipped: [], failed: [], pruned: [], unprovisioned: [] };
      },
      decompose: async () => [items[0]!],
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps); // override === ctx.root
    expect(called).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cmdBuild — git.pullBeforeWork (opt-in ff-only upstream sync before a fresh workspace)", () => {
  it("knob ON, fresh run: injected pullUpstream is called once with ctx.root BEFORE prepareWorkspace", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.git.pullBeforeWork = true;
    const order: string[] = [];
    const pullCalls: string[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      pullUpstream: (root: string) => {
        order.push("pull");
        pullCalls.push(root);
        return { ok: true, updated: true, note: "fast-forwarded" };
      },
      prepareWorkspace: () => {
        order.push("prepareWorkspace");
        return { dir, branch: "sparra/test", note: "t" };
      },
      decompose: async () => [items[0]!],
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, {}, deps); // no workspaceOverride → the fresh-workspace seam runs
    expect(pullCalls).toEqual([ctx.root]);
    expect(order).toEqual(["pull", "prepareWorkspace"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("knob OFF (default): injected pullUpstream is never called", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    expect(ctx.config.git.pullBeforeWork).toBe(false); // default
    let called = false;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      pullUpstream: () => {
        called = true;
        return { ok: true, updated: false, note: "n/a" };
      },
      prepareWorkspace: () => ({ dir, branch: "sparra/test", note: "t" }),
      decompose: async () => [items[0]!],
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, {}, deps);
    expect(called).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a failed pull (ok:false) never blocks workspace creation — the build proceeds", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.git.pullBeforeWork = true;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      pullUpstream: () => ({ ok: false, updated: false, note: "offline — skipping" }),
      prepareWorkspace: () => ({ dir, branch: "sparra/test", note: "t" }),
      decompose: async () => [items[0]!],
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
    };
    const res = await cmdBuild(ctx, {}, deps);
    expect(res.passed).toBe(1);
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("knob ON but resuming an existing workspaceDir: pullUpstream is NOT called", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.git.pullBeforeWork = true;
    // Simulate a resumed run: a workspaceDir is already persisted before cmdBuild runs.
    ctx.store.data.build.runId = "build-existing";
    ctx.store.data.build.workspaceDir = dir;
    ctx.store.data.build.workspaceNote = "resumed";
    let called = false;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      pullUpstream: () => {
        called = true;
        return { ok: true, updated: false, note: "n/a" };
      },
      prepareWorkspace: () => {
        throw new Error("prepareWorkspace must not run on a resumed workspace");
      },
      decompose: async () => [items[0]!],
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, {}, deps); // fresh:false, workspaceDir already set → resume path
    expect(called).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("knob ON but with workspaceOverride: pullUpstream is NOT called", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.git.pullBeforeWork = true;
    let called = false;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      pullUpstream: () => {
        called = true;
        return { ok: true, updated: false, note: "n/a" };
      },
      decompose: async () => [items[0]!],
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(called).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cmdBuild — hybrid generation routing (gen: local)", () => {
  it("routes items tagged gen:'local' to roles.generatorLocal and others to roles.generator", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.roles.generatorLocal = { backend: "codex", model: "local-qwen", baseUrl: "http://localhost:1234/v1" };
    const routed: WorkItem[] = [
      { id: "item-001", title: "trivial", summary: "", dependsOn: [], rationale: "", gen: "local" },
      { id: "item-002", title: "hard", summary: "", dependsOn: [], rationale: "" },
    ];
    const seenModel: Record<string, string | undefined> = {};
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => routed,
      generateItem: async (args) => {
        seenModel[args.item.id] = args.role?.model;
        return genOut();
      },
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(seenModel["item-001"]).toBe("local-qwen"); // tagged → local generator
    expect(seenModel["item-002"]).toBe(ctx.config.roles.generator.model); // default → main generator
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("falls back to the main generator when gen:'local' but no generatorLocal is configured", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    const routed: WorkItem[] = [
      { id: "item-001", title: "trivial", summary: "", dependsOn: [], rationale: "", gen: "local" },
    ];
    let seen: string | undefined;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => routed,
      generateItem: async (args) => {
        seen = args.role?.model;
        return genOut();
      },
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(seen).toBe(ctx.config.roles.generator.model);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cmdBuild — flakiness RERUN gate (Q3)", () => {
  /** A contract whose "I will verify by" section carries ONE runnable command. */
  const contractWithVerify = async () => ({
    text: "## Item\nthing\n## I will verify by\n- `npm test` → exit 0\n## Assertions\n1. works",
    agreed: true,
    tracesUsed: 0,
  });
  const one: WorkItem[] = [{ id: "item-001", title: "only", summary: "", dependsOn: [], rationale: "" }];
  /** Fake executor: dequeues scripted exit codes; never spawns anything. */
  const scriptedExec = (exits: number[]) => {
    const calls: string[] = [];
    const fn = async (_ws: string, command: string) => {
      calls.push(command);
      const exitCode = exits.shift() ?? 0;
      return { ran: true as const, command, exitCode, stdout: "", stderr: exitCode ? "1 test failed" : "", timedOut: false };
    };
    return { calls, fn };
  };

  it("(a) mixed exits across reruns → demoted to fail, blocking feedback names the flaky command", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    const exec = scriptedExec([0, 1, 0, 0]); // round 1 gate: flaky (0 then 1); round 2 gate: clean
    const feedbacks: (string | undefined)[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      negotiateContract: contractWithVerify,
      decompose: async () => one,
      generateItem: async (args) => {
        feedbacks.push(args.feedback);
        return genOut();
      },
      evaluateItem: async () => evalOut(true), // evaluator says pass EVERY round
      execVerifyCommand: exec.fn,
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);

    const st = ctx.store.data.build.items["item-001"]!;
    expect(st.status).toBe("passed"); // round 2's clean reruns kept the pass
    expect(st.round).toBe(2); // …but round 1's pass WAS demoted (a second round happened)
    expect(feedbacks[1]).toMatch(/RERUN GATE/);
    expect(feedbacks[1]).toContain("npm test"); // blocking feedback names the flaky command
    expect(feedbacks[1]).toMatch(/FLAKY/);
    const mem = fs.readFileSync(ctx.paths.memory, "utf8");
    expect(mem).toMatch(/demoted by rerun gate/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(b) deterministic nonzero across ALL reruns → demoted as failing-as-shipped", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 1 });
    const exec = scriptedExec([1, 1]);
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      negotiateContract: contractWithVerify,
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
      execVerifyCommand: exec.fn,
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("failed"); // pass verdict did NOT survive
    const mem = fs.readFileSync(ctx.paths.memory, "utf8");
    expect(mem).toMatch(/rerun gate/);
    expect(mem).toMatch(/failing/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(d) an UNSAFE contracted command (never ran) demotes the pass; blocking feedback names it", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    // The contract shipped with a chained command the safety rules reject — the executor
    // (mirroring the real one) reports it unsafe WITHOUT running it, every round.
    const calls: string[] = [];
    const unsafeExec = async (_ws: string, command: string) => {
      calls.push(command);
      return { ran: false as const, command, unsafeReason: "chained command (&&) — single self-contained commands only" };
    };
    const feedbacks: (string | undefined)[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      negotiateContract: async () => ({
        text: "## Item\nthing\n## I will verify by\n- `npm test && true` → exit 0\n## Assertions\n1. works",
        agreed: true,
        tracesUsed: 0,
      }),
      decompose: async () => one,
      generateItem: async (args) => {
        feedbacks.push(args.feedback);
        return genOut();
      },
      evaluateItem: async () => evalOut(true), // evaluator says pass EVERY round
      execVerifyCommand: unsafeExec,
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);

    // The pass never survives: the contracted command was never witnessed exiting 0.
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("failed");
    expect(feedbacks[1]).toMatch(/RERUN GATE/);
    expect(feedbacks[1]).toContain("npm test && true"); // blocking feedback names the unsafe command
    expect(feedbacks[1]).toMatch(/UNSAFE/);
    expect(calls).toEqual(["npm test && true", "npm test && true"]); // once per round — unsafe is not retried within a gate
    const mem = fs.readFileSync(ctx.paths.memory, "utf8");
    expect(mem).toMatch(/demoted by rerun gate/);
    expect(mem).toMatch(/unsafe/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(c) deterministic exit 0 across K runs → pass unchanged (gate ran exactly K times)", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    const exec = scriptedExec([0, 0]);
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      negotiateContract: contractWithVerify,
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
      execVerifyCommand: exec.fn,
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const st = ctx.store.data.build.items["item-001"]!;
    expect(st.status).toBe("passed");
    expect(st.round).toBe(1); // no demotion — accepted on the first pass verdict
    expect(exec.calls).toEqual(["npm test", "npm test"]); // K=2 reruns of the ONE contract command
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("build.flakinessReruns=0 disables the gate (executor never called)", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2, flakinessReruns: 0 });
    const exec = scriptedExec([1, 1]); // would demote if it ran
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      negotiateContract: contractWithVerify,
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
      execVerifyCommand: exec.fn,
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    expect(exec.calls).toEqual([]); // gate is OFF — no reruns at all
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a contract with no verify commands leaves the pass untouched (nothing to rerun)", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    const exec = scriptedExec([1]);
    const deps: Partial<BuildDeps> = {
      ...baseDeps(), // baseDeps' contract has NO "I will verify by" section
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
      execVerifyCommand: exec.fn,
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    expect(exec.calls).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cmdBuild — quality escalation routing (Q5)", () => {
  /** Per-SDK-call capture through the REAL generateItem: model/backend/resume as actually sent. */
  type Call = { role: string; model?: string; backend?: string; resume?: string };
  const makeRun =
    (calls: Call[], limitWhen?: (p: RunSessionParams, n: number) => LimitHit | undefined) =>
    async (p: RunSessionParams): Promise<RunResult> => {
      calls.push({ role: p.role, model: p.model, backend: p.backend, resume: p.resume });
      return {
        ok: true, subtype: "success", resultText: "{}", sessionId: `s${calls.length}`,
        costUsd: 0, tokens: 10, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
        limitHit: limitWhen?.(p, calls.length),
      };
    };
  /** BuildDeps.generateItem that runs the real generator with an injected runSessionFn. */
  const realGen = (
    calls: Call[],
    limitWhen?: (p: RunSessionParams, n: number) => LimitHit | undefined
  ): BuildDeps["generateItem"] => {
    const run = makeRun(calls, limitWhen);
    return (args) => generateItem({ ...args, runSessionFn: run });
  };
  const one: WorkItem[] = [{ id: "item-001", title: "only", summary: "", dependsOn: [], rationale: "" }];
  const RATE: LimitHit = { kind: "rate", raw: "429" };

  it("defaults OFF: defaultConfig sets build.escalateAfterRounds to 0", () => {
    expect(defaultConfig().build.escalateAfterRounds).toBe(0);
  });

  it("escalates after N FAILED rounds: rounds 1-2 on the primary, 3+ on the escalation role; memory notes the switch", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 4, escalateAfterRounds: 2 });
    ctx.config.roles.generator = { model: "mid-model", escalation: { model: "strong-model" } };
    const calls: Call[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: realGen(calls),
      evaluateItem: async () => evalOut(false), // fails every round
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(calls.map((c) => c.model)).toEqual(["mid-model", "mid-model", "strong-model", "strong-model"]);
    const mem = fs.readFileSync(ctx.paths.memory, "utf8");
    expect(mem).toMatch(/NOTE: escalated generator to strong-model after 2 failed round/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("contrast: a pass before the threshold means the escalation model is never used", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 4, escalateAfterRounds: 2 });
    ctx.config.roles.generator = { model: "mid-model", escalation: { model: "strong-model" } };
    const calls: Call[] = [];
    let evals = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: realGen(calls),
      evaluateItem: async () => evalOut(++evals >= 2), // fail round 1, pass round 2
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(calls.map((c) => c.model)).toEqual(["mid-model", "mid-model"]); // no strong-model, ever
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    expect(fs.readFileSync(ctx.paths.memory, "utf8")).not.toMatch(/escalated/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("blocked rounds don't count: fail, BLOCKED, fail → escalation fires after the second FAIL (round 4), not round 3", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 4, escalateAfterRounds: 2 });
    ctx.config.roles.generator = { model: "mid-model", escalation: { model: "strong-model" } };
    const calls: Call[] = [];
    let evals = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: realGen(calls),
      evaluateItem: async () =>
        ++evals === 2
          ? evalOut(false, { verdict: { ...makeVerdict(false), exerciseStatus: "blocked" } }) // round 2: inconclusive
          : evalOut(false),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    // Round 3 is still on the primary (the blocked round 2 did NOT advance the counter);
    // round 3's FAIL is the second counted failure, so round 4 escalates.
    expect(calls.map((c) => c.model)).toEqual(["mid-model", "mid-model", "mid-model", "strong-model"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("per-item reset: after item-1 escalates, item-2's first generate is back on the primary", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2, escalateAfterRounds: 1 });
    ctx.config.roles.generator = { model: "mid-model", escalation: { model: "strong-model" } };
    const calls: Call[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => items, // item-001 + item-002
      generateItem: realGen(calls),
      evaluateItem: async (args) => evalOut(args.item.id === "item-002"), // item-001 always fails
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const byItem = (id: string) => calls.filter((c) => c.role === `generator-${id}`).map((c) => c.model);
    expect(byItem("item-001")).toEqual(["mid-model", "strong-model"]); // escalated
    expect(byItem("item-002")).toEqual(["mid-model"]); // next item starts on the primary
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("no-resume-on-switch: pre-switch rounds resume; the first escalated call starts a NEW session; later escalated rounds resume it", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 4, escalateAfterRounds: 2 });
    ctx.config.roles.generator = { model: "mid-model", escalation: { model: "strong-model" } };
    const calls: Call[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: realGen(calls),
      evaluateItem: async () => evalOut(false),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(calls.map((c) => c.resume)).toEqual([
      undefined, // round 1: first session
      "s1", // round 2: pre-switch patch round resumes as today
      undefined, // round 3: escalation switch → NEW session (no resume)
      "s3", // round 4: the escalated session resumes normally
    ]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("escalateAfterRounds: 0 never switches even with an escalation configured (existing routing/resume unchanged)", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 3, escalateAfterRounds: 0 });
    ctx.config.roles.generator = { model: "mid-model", escalation: { model: "strong-model" } };
    const calls: Call[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: realGen(calls),
      evaluateItem: async () => evalOut(false),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(calls.map((c) => c.model)).toEqual(["mid-model", "mid-model", "mid-model"]);
    expect(calls.map((c) => c.resume)).toEqual([undefined, "s1", "s2"]); // plain resume chain, no reset
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a missing role.escalation never switches even with a threshold set", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 3, escalateAfterRounds: 1 });
    ctx.config.roles.generator = { model: "mid-model" }; // no escalation configured
    const calls: Call[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: realGen(calls),
      evaluateItem: async () => evalOut(false),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(calls.map((c) => c.model)).toEqual(["mid-model", "mid-model", "mid-model"]);
    expect(calls.map((c) => c.resume)).toEqual([undefined, "s1", "s2"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("generatorLocal items escalate via THEIR role's escalation", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2, escalateAfterRounds: 1 });
    ctx.config.roles.generatorLocal = { backend: "codex", model: "local-qwen", escalation: { model: "strong-model" } };
    const local: WorkItem[] = [{ id: "item-001", title: "t", summary: "", dependsOn: [], rationale: "", gen: "local" }];
    const calls: Call[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => local,
      generateItem: realGen(calls),
      evaluateItem: async () => evalOut(false),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(calls.map((c) => c.model)).toEqual(["local-qwen", "strong-model"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("limit interplay: a limitHit on the ESCALATED role still routes through its own fallback chain", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 6, escalateAfterRounds: 1 });
    ctx.config.build.autoRestart = { enabled: true, maxWaitSec: 3600, pollSec: 300, maxRestarts: 20 };
    ctx.config.roles.generator = {
      backend: "codex", model: "mid-model",
      escalation: { backend: "codex", model: "strong-model", fallback: { backend: "claude", model: "opus" } },
    };
    const calls: Call[] = [];
    let evals = 0;
    let waited = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: realGen(calls, (p) => (p.model === "strong-model" ? RATE : undefined)),
      evaluateItem: async () => evalOut(++evals >= 2), // round 1 fails (→ escalate), then passes
      waitForLimit: async () => {
        waited++;
      },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    // mid fails → escalate to strong; strong hits a limit → the ESCALATED role's fallback (opus).
    expect(calls.map((c) => c.model)).toEqual(["mid-model", "strong-model", "opus"]);
    expect(waited).toBe(0); // fell back, never slept
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("limit interplay: a limit-triggered fallback round does NOT advance the escalation counter", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 4, escalateAfterRounds: 2 });
    ctx.config.build.autoRestart = { enabled: true, maxWaitSec: 3600, pollSec: 300, maxRestarts: 20 };
    ctx.config.roles.generator = {
      backend: "codex", model: "mid-model",
      fallback: { backend: "claude", model: "fb-model" },
      escalation: { model: "strong-model" },
    };
    const calls: Call[] = [];
    let midCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      // The SECOND primary call hits a limit (the first fails normally → counter = 1).
      generateItem: realGen(calls, (p) => (p.model === "mid-model" && ++midCalls === 2 ? RATE : undefined)),
      evaluateItem: async () => evalOut(false), // every evaluated round fails
      waitForLimit: async () => {},
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    // Rounds 2-4 ran on the limit-fallback (fb-model) and their fails did NOT count, so the
    // threshold (2) is never crossed: strong-model never appears.
    expect(calls.map((c) => c.model)).toEqual(["mid-model", "mid-model", "fb-model", "fb-model", "fb-model"]);
    expect(ctx.store.data.build.items["item-001"]!.failedRounds).toBe(1); // only round 1's primary fail counted
    expect(fs.readFileSync(ctx.paths.memory, "utf8")).not.toMatch(/escalated/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cmdBuild — pivot workspace reset + attempt ledger (Q6)", () => {
  const one: WorkItem[] = [{ id: "item-001", title: "only", summary: "", dependsOn: [], rationale: "" }];
  /** Evaluator that fails craft every round → GAN pivot at N=3 (rounds 3, 6, …). */
  const failCraft = async () => evalOut(false, { verdict: makeVerdict(false, { craft: 10 }) });
  /** Fake ResetDeps whose probes pass but whose reset OPS count (the "no reset invocation" proof). */
  const countingResetDeps = () => {
    const calls = { restore: 0, clean: 0 };
    const deps: ResetDeps = {
      isGitRepo: () => true,
      hasHead: () => true,
      currentBranch: () => "sparra/test",
      restoreTracked: () => { calls.restore++; },
      cleanUntracked: () => { calls.clean++; },
    };
    return { calls, deps };
  };

  it("ordering: the reset completes BEFORE the fresh generateItem (and only for the fresh round); gate inputs are threaded from config/state", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 4 });
    ctx.config.git.autoCommit = true;
    const events: string[] = [];
    const seenArgs: Parameters<typeof maybeResetWorkspace>[0][] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      prepareWorkspace: () => ({ dir, branch: "sparra/test", note: "t" }),
      commitItem: async () => ({ ok: true, commits: 0 }),
      decompose: async () => one,
      maybeResetWorkspace: (args) => {
        events.push("reset");
        seenArgs.push(args);
        return { reset: true };
      },
      generateItem: async (args) => {
        events.push(`gen:${!!args.fresh}`);
        return genOut();
      },
      evaluateItem: failCraft,
    };
    await cmdBuild(ctx, {}, deps);
    // Rounds 1-3 patch (no reset); the pivot's fresh round 4 resets FIRST, then generates fresh.
    expect(events).toEqual(["gen:false", "gen:false", "gen:false", "reset", "gen:true"]);
    expect(seenArgs[0]).toEqual({
      workspaceDir: dir,
      persistedWorkspaceDir: dir,
      recordedBranch: "sparra/test",
      branchPrefix: "sparra/", // ownership gate threaded from ctx.config.git.branchPrefix
      resetWorkspaceEnabled: true,
      autoCommit: true,
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("gate (a) + ledger-without-reset: in-place (no branch) pivot records + injects the ledger but NEVER calls a reset op", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 4 });
    ctx.config.git.autoCommit = true; // even with autoCommit on, no branch → refuse
    const { calls, deps: resetDeps } = countingResetDeps();
    const prompts: string[] = [];
    const run = async (p: RunSessionParams): Promise<RunResult> => {
      prompts.push(p.prompt);
      return {
        ok: true, subtype: "success", resultText: `{"report":"approach-${prompts.length}","deviations":[]}`,
        sessionId: `s${prompts.length}`, costUsd: 0, tokens: 10, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
      };
    };
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      maybeResetWorkspace: (args) => maybeResetWorkspace(args, resetDeps), // REAL gates, fake git
      generateItem: (args) => generateItem({ ...args, runSessionFn: run }),
      evaluateItem: failCraft,
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps); // in-place: no Sparra branch
    const st = ctx.store.data.build.items["item-001"]!;
    expect(st.attempts?.length).toBe(1); // pivot at round 3 recorded
    expect(st.attempts![0]!.approach).toContain("approach-3");
    expect(prompts[3]).toContain("PRIOR ATTEMPTS"); // round 4 (fresh) injects the ledger…
    expect(prompts[3]).toContain("approach-3");
    expect(calls).toEqual({ restore: 0, clean: 0 }); // …while the reset ops never ran
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("gate (b): autoCommit off → pivot happens with NO reset op", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 4 });
    ctx.config.git.autoCommit = false;
    const { calls, deps: resetDeps } = countingResetDeps();
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      prepareWorkspace: () => ({ dir, branch: "sparra/test", note: "t" }),
      decompose: async () => one,
      maybeResetWorkspace: (args) => maybeResetWorkspace(args, resetDeps),
      generateItem: async () => genOut(),
      evaluateItem: failCraft,
    };
    await cmdBuild(ctx, {}, deps);
    expect(ctx.store.data.build.items["item-001"]!.pivots).toBe(1); // the pivot DID fire
    expect(calls).toEqual({ restore: 0, clean: 0 });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("gate (c): pivot.resetWorkspace: false → pivot happens with NO reset op", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 4 });
    ctx.config.git.autoCommit = true;
    ctx.config.pivot.resetWorkspace = false;
    const { calls, deps: resetDeps } = countingResetDeps();
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      prepareWorkspace: () => ({ dir, branch: "sparra/test", note: "t" }),
      commitItem: async () => ({ ok: true, commits: 0 }),
      decompose: async () => one,
      maybeResetWorkspace: (args) => maybeResetWorkspace(args, resetDeps),
      generateItem: async () => genOut(),
      evaluateItem: failCraft,
    };
    await cmdBuild(ctx, {}, deps);
    expect(ctx.store.data.build.items["item-001"]!.pivots).toBe(1);
    expect(calls).toEqual({ restore: 0, clean: 0 });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("gate (d): ordinary failed rounds (no pivot) never invoke the reset path at all", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 3 });
    ctx.config.git.autoCommit = true;
    let invoked = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      prepareWorkspace: () => ({ dir, branch: "sparra/test", note: "t" }),
      decompose: async () => one,
      maybeResetWorkspace: () => {
        invoked++;
        return { reset: true };
      },
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(false), // fails, but all criteria ≥ threshold → never pivots
    };
    await cmdBuild(ctx, {}, deps);
    expect(ctx.store.data.build.items["item-001"]!.pivots).toBe(0);
    expect(invoked).toBe(0); // no pivot → the reset seam is never even consulted
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("4b: a throwing reset dep halts the round — the error surfaces + is recorded, and generateItem(fresh) is NOT called", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 6 });
    ctx.config.git.autoCommit = true;
    const freshFlags: boolean[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      prepareWorkspace: () => ({ dir, branch: "sparra/test", note: "t" }),
      decompose: async () => one,
      maybeResetWorkspace: () => {
        throw new Error("git clean -fd failed in /ws: disk error");
      },
      generateItem: async (args) => {
        freshFlags.push(!!args.fresh);
        return genOut();
      },
      evaluateItem: failCraft,
    };
    await expect(cmdBuild(ctx, {}, deps)).rejects.toThrow(/reset failed.*dirty tree/);
    expect(freshFlags).toEqual([false, false, false]); // rounds 1-3 only; the fresh generate never ran
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("failed");
    expect(fs.readFileSync(ctx.paths.memory, "utf8")).toMatch(/pivot workspace reset FAILED/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("ledger recording: two consecutive pivots → two entries with round, approach (from the report) and failure (from blocking), caps enforced", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 7 });
    let n = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut({ report: `approach-${++n} ${"A".repeat(600)}` }), // oversized
      evaluateItem: async () =>
        evalOut(false, { verdict: { ...makeVerdict(false, { craft: 10 }), blocking: ["B".repeat(600)] } }),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const st = ctx.store.data.build.items["item-001"]!;
    expect(st.attempts?.length).toBe(2); // pivots at rounds 3 and 6
    expect(st.attempts!.map((a) => a.round)).toEqual([3, 6]);
    expect(st.attempts![0]!.approach).toContain("approach-3");
    expect(st.attempts![1]!.approach).toContain("approach-6");
    for (const a of st.attempts!) {
      expect(a.approach.length).toBe(APPROACH_CAP + TRUNCATION_MARKER.length); // truncated + marked
      expect(a.approach.endsWith(TRUNCATION_MARKER)).toBe(true);
      expect(a.failure.length).toBe(FAILURE_CAP + TRUNCATION_MARKER.length);
      expect(a.failure.endsWith(TRUNCATION_MARKER)).toBe(true);
      expect(a.failure).toContain("BBB"); // from the verdict's blocking items
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("ledger injection: the fresh prompts carry PRIOR ATTEMPTS (2nd fresh carries BOTH entries); patch-round prompts don't (runSessionFn proof)", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 7 });
    const prompts: string[] = [];
    const run = async (p: RunSessionParams): Promise<RunResult> => {
      prompts.push(p.prompt);
      return {
        ok: true, subtype: "success", resultText: `{"report":"approach-${prompts.length}","deviations":[]}`,
        sessionId: `s${prompts.length}`, costUsd: 0, tokens: 10, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
      };
    };
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: (args) => generateItem({ ...args, runSessionFn: run }),
      evaluateItem: failCraft,
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(prompts.length).toBe(7);
    expect(prompts[1]).not.toContain("PRIOR ATTEMPTS"); // round 2: ordinary patch round
    expect(prompts[3]).toContain("PRIOR ATTEMPTS"); // round 4: fresh after pivot 1
    expect(prompts[3]).toContain("approach-3");
    expect(prompts[6]).toContain("PRIOR ATTEMPTS"); // round 7: fresh after pivot 2 — BOTH entries
    expect(prompts[6]).toContain("approach-3");
    expect(prompts[6]).toContain("approach-6");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("durability: the ledger survives a state save/load round-trip; `cmdBuild --fresh` clears it with the per-item state", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    // Seed a prior run whose item carries a ledger.
    ctx.store.data.build.runId = "build-old";
    ctx.store.data.build.items["item-001"] = {
      status: "failed", round: 4, pivots: 1, criterionFailStreak: {},
      attempts: [{ round: 3, approach: "old approach", failure: "old failure" }],
    };
    await ctx.store.save();
    const reloaded = await StateStore.load(ctx.paths);
    expect(reloaded!.data.build.items["item-001"]!.attempts).toEqual([
      { round: 3, approach: "old approach", failure: "old failure" },
    ]); // durable across save/load
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, { fresh: true, workspaceOverride: dir }, deps);
    const st = ctx.store.data.build.items["item-001"]!;
    expect(st.status).toBe("passed");
    expect(st.attempts).toBeUndefined(); // --fresh cleared the ledger with the item state
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ───────────────────────────── post-accept MEASURE step (non-blocking, config-gated) ─────────────────────────────

describe("cmdBuild — post-accept measure step", () => {
  const one: WorkItem[] = [{ id: "item-001", title: "only", summary: "", dependsOn: [], rationale: "" }];
  const okMeasure = (regressions = 0) => ({
    ran: true as const,
    ok: true as const,
    metrics: { p50_ms: { value: 12.3, goal: "min" as const } },
    deltas: [],
    regressions: Array.from({ length: regressions }, (_, i) => ({
      name: `m${i}`,
      current: 2,
      baseline: 1,
      goal: "min" as const,
      isNew: false,
      regressed: true,
      pct: 1,
    })),
    baselineUpdated: true,
  });

  it("(a) runs the measure hook between reconcile and commit when enabled", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.measure = { ...ctx.config.measure, enabled: true, command: "npm run qa:metrics" };
    ctx.config.git.autoCommit = true;
    const order: string[] = [];
    let measuredWith: string | undefined;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      prepareWorkspace: () => ({ dir, branch: "sparra/test", note: "t" }),
      reconcilePlan: async () => {
        order.push("reconcile");
      },
      measureAccepted: async (_ctx, workspaceDir) => {
        order.push("measure");
        measuredWith = workspaceDir;
        return okMeasure();
      },
      commitItem: async () => {
        order.push("commit");
        return { ok: true, commits: 1 };
      },
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, {}, deps); // prepareWorkspace → branch set, so autoCommit commits
    expect(order).toEqual(["reconcile", "measure", "commit"]);
    expect(measuredWith).toBe(dir); // cwd = the workspace holding the accepted artifact
    expect(ctx.store.data.build.items["item-001"]!.acceptance!.measured).toBe(true);
    // a measure learning line landed in memory
    expect(fs.readFileSync(ctx.paths.memory, "utf8")).toMatch(/MEASURE:/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(b) skips the measure hook when disabled (default)", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    let called = false;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      measureAccepted: async () => {
        called = true;
        return okMeasure();
      },
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(called).toBe(false);
    expect(ctx.store.data.build.items["item-001"]!.acceptance!.measured).toBeUndefined();
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(c) is idempotent via acc.measured — a resumed acceptance does not re-measure", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.measure = { ...ctx.config.measure, enabled: true, command: "npm run qa:metrics" };
    // Seed a passed item whose acceptance already measured + reconciled, but memory not appended.
    ctx.store.data.build.runId = "build-x";
    ctx.store.data.build.workspaceDir = dir;
    ctx.store.data.build.items["item-001"] = {
      status: "passed",
      round: 1,
      pivots: 0,
      criterionFailStreak: {},
      acceptance: { reconciled: true, measured: true, committed: true, memoryAppended: false },
    };
    await ctx.store.save();
    let measureCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      measureAccepted: async () => {
        measureCalls++;
        return okMeasure();
      },
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, {}, deps);
    expect(measureCalls).toBe(0); // acc.measured already set → never re-run
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(d) still commits (non-blocking) when a regression is reported", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.measure = { ...ctx.config.measure, enabled: true, command: "npm run qa:metrics" };
    ctx.config.git.autoCommit = true;
    let committed = false;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      prepareWorkspace: () => ({ dir, branch: "sparra/test", note: "t" }),
      measureAccepted: async () => okMeasure(3), // 3 regressions
      commitItem: async () => {
        committed = true;
        return { ok: true, commits: 1 };
      },
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, {}, deps);
    expect(committed).toBe(true); // a regression NEVER blocks the commit
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed"); // stays passed
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(e) a measure hook that THROWS is non-fatal — item stays passed and the commit proceeds", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.measure = { ...ctx.config.measure, enabled: true, command: "npm run qa:metrics" };
    ctx.config.git.autoCommit = true;
    let committed = false;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      prepareWorkspace: () => ({ dir, branch: "sparra/test", note: "t" }),
      measureAccepted: async () => {
        throw new Error("measure blew up");
      },
      commitItem: async () => {
        committed = true;
        return { ok: true, commits: 1 };
      },
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, {}, deps);
    expect(committed).toBe(true);
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    expect(ctx.store.data.build.items["item-001"]!.acceptance!.measured).toBe(true); // flag still flips
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ───────────────────────────── Q7a: decompose — prompt via loadPrompt + build.maxItems clamp ─────────────────────────────

describe("decompose — DEFAULT_PROMPTS prompt + build.maxItems clamp (Q7a)", () => {
  const itemsJson = (n: number) =>
    "```json\n" +
    JSON.stringify(
      Array.from({ length: n }, (_, i) => ({
        id: `item-${String(i + 1).padStart(3, "0")}`,
        title: `t${i + 1}`,
        summary: "",
        dependsOn: [],
        rationale: "",
      }))
    ) +
    "\n```";

  function decomposeRun(n: number) {
    const calls: RunSessionParams[] = [];
    const fn = async (p: RunSessionParams): Promise<RunResult> => {
      calls.push(p);
      return {
        ok: true, subtype: "success", resultText: itemsJson(n), sessionId: "d",
        costUsd: 0, tokens: 0, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
      };
    };
    return { calls, fn };
  }

  function captureStdout(): { lines: () => string; restore: () => void } {
    // The logger is silenced under vitest; lift the gate via the documented escape hatch while capturing.
    const priorLogInTests = process.env.SPARRA_LOG_IN_TESTS;
    process.env.SPARRA_LOG_IN_TESTS = "1";
    let buf = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
      return true;
    });
    return {
      lines: () => buf,
      restore: () => {
        spy.mockRestore();
        if (priorLogInTests === undefined) delete process.env.SPARRA_LOG_IN_TESTS;
        else process.env.SPARRA_LOG_IN_TESTS = priorLogInTests;
      },
    };
  }

  it("clamps a 20-item decomposition to build.maxItems (default 12), keeps the head, and warns", async () => {
    const { ctx, dir } = await makeCtx();
    expect(ctx.config.build.maxItems).toBe(12); // the default lives in defaultConfig
    const rec = decomposeRun(20);
    const out = captureStdout();
    const result = await decompose(ctx, path.join(dir, "trace"), true, dir, rec.fn);
    out.restore();
    expect(result).toHaveLength(12);
    expect(result[0]!.id).toBe("item-001"); // order preserved — the head is kept
    expect(result[11]!.id).toBe("item-012");
    expect(out.lines()).toContain("clamping to build.maxItems (12)");
    // The persisted items.json is clamped too.
    expect(JSON.parse(fs.readFileSync(ctx.paths.workitemsFile, "utf8"))).toHaveLength(12);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("contrast: a count ≤ the cap passes through unclamped with no warning", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = decomposeRun(5);
    const out = captureStdout();
    const result = await decompose(ctx, path.join(dir, "trace"), true, dir, rec.fn);
    out.restore();
    expect(result).toHaveLength(5);
    expect(out.lines()).not.toContain("clamping");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("loads the system prompt via loadPrompt — the default text absent a file, an edited prompts/decomposer.md when present", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = decomposeRun(2);
    await decompose(ctx, path.join(dir, "trace"), true, dir, rec.fn);
    expect(rec.calls[0]!.systemPrompt).toBe(DEFAULT_PROMPTS.decomposer);
    // An on-disk edit wins — proves there is no hard-coded const left in decompose.ts.
    fs.writeFileSync(ctx.paths.promptFile("decomposer"), "CUSTOM DECOMPOSER PROMPT\n");
    const rec2 = decomposeRun(2);
    await decompose(ctx, path.join(dir, "trace"), true, dir, rec2.fn);
    expect(rec2.calls[0]!.systemPrompt).toBe("CUSTOM DECOMPOSER PROMPT\n");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Decomposer emitting an arbitrary item shape (to exercise relevantPaths normalization, U5). */
  function decomposeItems(rawItems: unknown[]) {
    const calls: RunSessionParams[] = [];
    const fn = async (p: RunSessionParams): Promise<RunResult> => {
      calls.push(p);
      return {
        ok: true, subtype: "success", resultText: "```json\n" + JSON.stringify(rawItems) + "\n```", sessionId: "d",
        costUsd: 0, tokens: 0, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
      };
    };
    return { calls, fn };
  }

  it("documents relevantPaths as an OPTIONAL field in the decomposer prompt", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = decomposeItems([{ id: "item-001", title: "t", summary: "", dependsOn: [], rationale: "" }]);
    await decompose(ctx, path.join(dir, "trace"), true, dir, rec.fn);
    expect(rec.calls[0]!.prompt).toContain("relevantPaths (OPTIONAL");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("preserves a valid non-empty relevantPaths array on the normalized item (mirrors gen)", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = decomposeItems([
      { id: "item-001", title: "t", summary: "", dependsOn: [], rationale: "", relevantPaths: ["src/a.ts", "src/b.ts"] },
    ]);
    const result = await decompose(ctx, path.join(dir, "trace"), true, dir, rec.fn);
    expect(result[0]!.relevantPaths).toEqual(["src/a.ts", "src/b.ts"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("omits relevantPaths when absent, empty, or non-array (never invents it)", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = decomposeItems([
      { id: "item-001", title: "absent", summary: "", dependsOn: [], rationale: "" },
      { id: "item-002", title: "empty", summary: "", dependsOn: [], rationale: "", relevantPaths: [] },
      { id: "item-003", title: "nonarray", summary: "", dependsOn: [], rationale: "", relevantPaths: "src/a.ts" },
      { id: "item-004", title: "nonstring", summary: "", dependsOn: [], rationale: "", relevantPaths: [1, 2] },
    ]);
    const result = await decompose(ctx, path.join(dir, "trace"), true, dir, rec.fn);
    for (const it of result) expect(it).not.toHaveProperty("relevantPaths");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ───────────────────────────── Q7c: assertionsClaimed → calibration gap ─────────────────────────────

describe("diffClaims — pure claims-vs-verdict diff (Q7c)", () => {
  const asserts = [
    { id: 1, pass: true, evidence: "ok" },
    { id: 2, pass: false, evidence: "broken" },
  ];

  it("claims {1: pass, 2: pass} vs verdict 1 pass / 2 fail → count 1, naming id 2", () => {
    expect(diffClaims([{ id: 1, claim: "pass" }, { id: 2, claim: "pass" }], asserts)).toEqual({ count: 1, ids: [2] });
  });

  it("omitted or empty claims → complete no-op", () => {
    expect(diffClaims(undefined, asserts)).toEqual({ count: 0, ids: [] });
    expect(diffClaims([], asserts)).toEqual({ count: 0, ids: [] });
  });

  it("agreeing claims, unknown ids, and junk claim values never count; a wrong fail-claim does", () => {
    expect(diffClaims([{ id: 1, claim: "pass" }, { id: 2, claim: "fail" }], asserts)).toEqual({ count: 0, ids: [] });
    expect(diffClaims([{ id: 9, claim: "pass" }, { id: 2, claim: "dunno" }], asserts)).toEqual({ count: 0, ids: [] });
    expect(diffClaims([{ id: 1, claim: "fail" }], asserts)).toEqual({ count: 1, ids: [1] });
  });
});

describe("cmdBuild — assertionsClaimed calibration gap surfaced (Q7c)", () => {
  const mixedVerdict = (): Verdict => {
    const v = makeVerdict(true);
    v.assertions = [
      { id: 1, pass: true, evidence: "ok" },
      { id: 2, pass: false, evidence: "broken" },
    ];
    return v;
  };

  it("a claims-vs-verdict mismatch lands in the round's verdict artifact AND a memory note on completion", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 2 });
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [items[0]!],
      generateItem: async () =>
        genOut({ assertionsClaimed: [{ id: 1, claim: "pass", how: "ran" }, { id: 2, claim: "pass", how: "ran" }] }),
      evaluateItem: async () => ({ verdict: mixedVerdict(), raw: "", sessionId: "e", costUsd: 0.001, tokens: 100 }),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    // Run-scoped: the gap append lands under verdicts/<runId>/ (collision-free across build runs).
    const vf = fs.readFileSync(ctx.paths.verdictFile("item-001", 1, ctx.store.data.build.runId), "utf8");
    expect(vf).toContain("Calibration gap");
    expect(vf).toContain("1 claimed assertion(s) contradicted by the evaluator: ids 2");
    const mem = fs.readFileSync(ctx.paths.memory, "utf8");
    expect(mem).toContain("calibration gap");
    expect(mem).toContain("ids 2");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("zero mismatches → no verdict gap entry and no memory note", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 2 });
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [items[0]!],
      generateItem: async () =>
        genOut({ assertionsClaimed: [{ id: 1, claim: "pass" }, { id: 2, claim: "fail" }] }), // matches the verdict
      evaluateItem: async () => ({ verdict: mixedVerdict(), raw: "", sessionId: "e", costUsd: 0.001, tokens: 100 }),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    // The faked evaluateItem never writes a verdict file, so only a gap-append could create it.
    expect(fs.existsSync(ctx.paths.verdictFile("item-001", 1, ctx.store.data.build.runId))).toBe(false);
    const mem = fs.existsSync(ctx.paths.memory) ? fs.readFileSync(ctx.paths.memory, "utf8") : "";
    expect(mem).not.toContain("calibration gap");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("generator omitted the field entirely → no-op: no crash, no gap entry, no note", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 2 });
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [items[0]!],
      generateItem: async () => genOut(), // no assertionsClaimed at all
      evaluateItem: async () => ({ verdict: mixedVerdict(), raw: "", sessionId: "e", costUsd: 0.001, tokens: 100 }),
    };
    const res = await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(res.passed).toBe(1);
    expect(fs.existsSync(ctx.paths.verdictFile("item-001", 1, ctx.store.data.build.runId))).toBe(false);
    const mem = fs.existsSync(ctx.paths.memory) ? fs.readFileSync(ctx.paths.memory, "utf8") : "";
    expect(mem).not.toContain("calibration gap");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cmdBuild — pre-evaluator preflight gate (build.preflightVerify)", () => {
  // A contract whose "I will verify by" section yields exactly one runnable command.
  const CONTRACT = "# Contract\n\n## I will verify by\n- `npm test`\n";
  const contractDeps = (): Partial<BuildDeps> => ({
    ...baseDeps(),
    negotiateContract: async () => ({ text: CONTRACT, agreed: true, tracesUsed: 0 }),
    decompose: async () => [items[0]!],
  });
  // Outcome factories for the injected executor spy.
  const behavioral = (command: string): ExecOutcome => ({ ran: true, command, exitCode: 1, stdout: "", stderr: "1 failing test", timedOut: false });
  const okOutcome = (command: string): ExecOutcome => ({ ran: true, command, exitCode: 0, stdout: "ok", stderr: "", timedOut: false });
  const usage = (command: string): ExecOutcome => ({ ran: true, command, exitCode: 127, stdout: "", stderr: "npm: command not found", timedOut: false });
  const unsafe = (command: string): ExecOutcome => ({ ran: false, command, unsafeReason: "argv[0] is not a known build/test runner" });
  const execSpy = (calls: string[], out: (c: string) => ExecOutcome): CommandExecutor =>
    async (_ws, command) => { calls.push(command); return out(command); };

  it("disabled by default: ZERO preflight executor calls, evaluateItem runs normally (mutation: forcing the branch on breaks this)", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 2, flakinessReruns: 0 }); // preflightVerify defaults false
    const execCalls: string[] = [];
    let evalCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...contractDeps(),
      execVerifyCommand: execSpy(execCalls, behavioral),
      generateItem: async () => genOut(),
      evaluateItem: async () => { evalCalls++; return evalOut(true); },
    };
    const res = await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(execCalls).toEqual([]); // no preflight (and rerun gate off) → zero executor calls
    expect(evalCalls).toBe(1);
    expect(res.passed).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("enabled + behavioral fail: SKIPS evaluateItem this round and bounces with the exec output as the NEXT round's feedback", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 2, flakinessReruns: 0, preflightVerify: true });
    const execCalls: string[] = [];
    let evalCalls = 0;
    const genFeedback: (string | undefined)[] = [];
    const evalCountAtGen: number[] = [];
    const deps: Partial<BuildDeps> = {
      ...contractDeps(),
      execVerifyCommand: execSpy(execCalls, behavioral),
      generateItem: async (args) => { genFeedback.push(args.feedback); evalCountAtGen.push(evalCalls); return genOut(); },
      evaluateItem: async () => { evalCalls++; return evalOut(true); },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    // Round 1 bounced: the evaluator had NOT run by the time round 2 generated.
    expect(evalCountAtGen).toEqual([0, 0]);
    expect(execCalls).toContain("npm test");
    // Round 2's generator feedback carries the failing command's rendered output.
    expect(genFeedback[1]).toContain("npm test");
    expect(genFeedback[1]).toContain("exit 1");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("enabled + all-ok: proceeds to evaluateItem (no bounce)", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 2, flakinessReruns: 0, preflightVerify: true });
    const execCalls: string[] = [];
    let evalCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...contractDeps(),
      execVerifyCommand: execSpy(execCalls, okOutcome),
      generateItem: async () => genOut(),
      evaluateItem: async () => { evalCalls++; return evalOut(true); },
    };
    const res = await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(execCalls).toEqual(["npm test"]); // preflight ran once
    expect(evalCalls).toBe(1); // then evaluated (no bounce)
    expect(res.passed).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("enabled + usage outcome does NOT bounce (broken command is not a gate fail) → evaluateItem still runs", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 2, flakinessReruns: 0, preflightVerify: true });
    let evalCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...contractDeps(),
      execVerifyCommand: execSpy([], usage),
      generateItem: async () => genOut(),
      evaluateItem: async () => { evalCalls++; return evalOut(true); },
    };
    const res = await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(evalCalls).toBe(1);
    expect(res.passed).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("enabled + unsafe/never-ran outcome does NOT bounce → evaluateItem still runs", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 2, flakinessReruns: 0, preflightVerify: true });
    let evalCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...contractDeps(),
      execVerifyCommand: execSpy([], unsafe),
      generateItem: async () => genOut(),
      evaluateItem: async () => { evalCalls++; return evalOut(true); },
    };
    const res = await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(evalCalls).toBe(1);
    expect(res.passed).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("cap: an ALWAYS-failing preflight bounces ONCE then the next generation proceeds to evaluateItem (mutation: no cap → bounces forever, eval never runs)", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 2, flakinessReruns: 0, preflightVerify: true });
    let evalCalls = 0;
    let genCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...contractDeps(),
      execVerifyCommand: execSpy([], behavioral), // ALWAYS behavioral-fails
      generateItem: async () => { genCalls++; return genOut(); },
      evaluateItem: async () => { evalCalls++; return evalOut(false); },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(genCalls).toBe(2); // both rounds generated
    expect(evalCalls).toBe(1); // round 1 bounced, round 2 forced to the evaluator by the cap
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("cap is durable across resume: seeded with a recorded bounce, a resumed still-failing preflight proceeds to evaluateItem (no re-bounce)", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 3, flakinessReruns: 0, preflightVerify: true });
    // Seed the post-bounce durable state a prior process would have persisted. A preset runId
    // marks this as a RESUME (not a fresh run), so the seeded item state is not wiped.
    ctx.store.data.build.runId = "build-resume";
    ctx.store.data.build.items["item-001"] = {
      status: "building", round: 1, pivots: 0, criterionFailStreak: {}, costUsd: 0, tokensUsed: 0, preflightBounces: 1,
    };
    let evalCalls = 0;
    let genCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...contractDeps(),
      execVerifyCommand: execSpy([], behavioral), // preflight still failing
      generateItem: async () => { genCalls++; return genOut(); },
      evaluateItem: async () => { evalCalls++; return evalOut(true); },
    };
    const res = await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(genCalls).toBe(1); // the resumed generation
    expect(evalCalls).toBe(1); // went straight to the evaluator (did NOT bounce again)
    expect(res.passed).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("holdout redaction: the bounced feedback is passed through redactHoldout (holdout text absent, redaction marker present)", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 2, flakinessReruns: 0, preflightVerify: true });
    const HOLDOUT_LINE = "The secret acceptance probe expects sentinel-XYZ output";
    fs.writeFileSync(ctx.paths.holdout, `# Holdout\n- ${HOLDOUT_LINE}\n`);
    const leaky = (command: string): ExecOutcome => ({ ran: true, command, exitCode: 1, stdout: "", stderr: `assertion failed: ${HOLDOUT_LINE}`, timedOut: false });
    const genFeedback: (string | undefined)[] = [];
    const deps: Partial<BuildDeps> = {
      ...contractDeps(),
      execVerifyCommand: execSpy([], leaky),
      generateItem: async (args) => { genFeedback.push(args.feedback); return genOut(); },
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(genFeedback[1]).toBeTruthy();
    expect(genFeedback[1]).not.toContain(HOLDOUT_LINE);
    expect(genFeedback[1]).toContain("[redacted: holdout]");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("framing: the bounced feedback names a PREFLIGHT failure, not an evaluator verdict", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 2, flakinessReruns: 0, preflightVerify: true });
    const genFeedback: (string | undefined)[] = [];
    const deps: Partial<BuildDeps> = {
      ...contractDeps(),
      execVerifyCommand: execSpy([], behavioral),
      generateItem: async (args) => { genFeedback.push(args.feedback); return genOut(); },
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(genFeedback[1]).toMatch(/PREFLIGHT/);
    expect(genFeedback[1]).toMatch(/your OWN verify commands failed/i);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cmdBuild — terminal technique distillation (build.distillTechnique)", () => {
  const one: WorkItem[] = [{ id: "item-001", title: "only", summary: "", dependsOn: [], rationale: "" }];
  const TECH_REPORT = "Fixed the flaky UI read by adding @MainActor to the assertion so it runs on the main actor.";
  // Count the distilled-technique NOTE lines in memory.md (marker-keyed, so unrelated notes don't count).
  const countTechniqueNotes = (mem: string): number =>
    mem.split("\n").filter((l) => l.includes("· NOTE:") && l.includes(TECHNIQUE_MARKER)).length;

  // Assertion 6 — OFF (default): the terminal memory equals baseline; NO technique note appears.
  it("off (default): no technique note is appended, memory carries only the usual passed line", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    expect(ctx.config.build.distillTechnique).toBe(false); // default
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut({ report: TECH_REPORT }),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const mem = fs.readFileSync(ctx.paths.memory, "utf8");
    expect(mem).toMatch(/PASSED:/); // the usual accepted line is still there
    expect(mem).not.toContain(TECHNIQUE_MARKER); // …and NO technique note
    expect(countTechniqueNotes(mem)).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Assertion 7 (passed path) — ON: exactly ONE marked technique note, preserving the technique.
  it("on: a PASSED item appends exactly one marked technique note that preserves the technique", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2, distillTechnique: true });
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut({ report: TECH_REPORT }),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const mem = fs.readFileSync(ctx.paths.memory, "utf8");
    expect(countTechniqueNotes(mem)).toBe(1);
    expect(mem).toContain("@MainActor"); // the distinctive technique survived
    expect(mem).not.toMatch(/NOTE: technique:[^\n]*\bscore\b/i); // never the score
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Assertion 7 (failed path) — ON: a FAILED item also appends exactly ONE marked technique note.
  it("on: a FAILED item appends exactly one marked technique note", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2, distillTechnique: true });
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut({ report: TECH_REPORT }),
      evaluateItem: async () => evalOut(false), // never passes → terminal FAILED
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const st = ctx.store.data.build.items["item-001"]!;
    expect(st.status).toBe("failed");
    const mem = fs.readFileSync(ctx.paths.memory, "utf8");
    expect(mem).toMatch(/FAILED:/); // the usual failed line is still there
    expect(countTechniqueNotes(mem)).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Assertion 7 (resume) — a resumed PASSED terminal with the technique note already present
  // does not double-append (the marker dedup, not `hasLearning(item,"note")`).
  it("on: a resumed passed acceptance does not double-append the technique note", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2, distillTechnique: true });
    ctx.store.data.build.runId = "build-resume";
    ctx.store.data.build.workspaceDir = dir;
    // Seed a passed item whose acceptance is mid-finish (memory step not yet done)…
    ctx.store.data.build.items["item-001"] = {
      status: "passed",
      round: 1,
      pivots: 0,
      criterionFailStreak: {},
      lastReport: TECH_REPORT,
      acceptance: { reconciled: true, committed: true, memoryAppended: false },
    };
    // …and pre-seed BOTH the passed line and the technique note (as a prior, crashed attempt would have).
    fs.writeFileSync(
      ctx.paths.memory,
      `# Sparra memory\n\n- [2026-06-24] item-001 · PASSED: accepted in round 1.\n- [2026-06-24] item-001 · NOTE: ${TECHNIQUE_MARKER} add @MainActor to the assertion.\n`
    );
    await ctx.store.save();
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut({ report: TECH_REPORT }),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, {}, deps);
    const mem = fs.readFileSync(ctx.paths.memory, "utf8");
    expect(countTechniqueNotes(mem)).toBe(1); // still exactly one — the resume did not re-append
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Assertion 8 — dedup keys on the MARKER, not the kind: an unrelated pre-existing NOTE for the
  // same item neither suppresses the technique note nor lets it duplicate on a re-run.
  it("on: an unrelated pre-existing note does not suppress the technique note (marker-keyed dedup)", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2, distillTechnique: true });
    // An unrelated NOTE for the SAME item already in memory (would fool a hasLearning(item,"note") guard).
    fs.writeFileSync(
      ctx.paths.memory,
      "# Sparra memory\n\n- [2026-06-24] item-001 · NOTE: some unrelated calibration note.\n"
    );
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut({ report: TECH_REPORT }),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const mem = fs.readFileSync(ctx.paths.memory, "utf8");
    expect(mem).toContain("some unrelated calibration note"); // the unrelated note is preserved
    expect(countTechniqueNotes(mem)).toBe(1); // and the technique note WAS appended (not suppressed)
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Assertion 9 — the appended technique note is holdout-redacted (holdout text absent).
  it("on: the technique note is passed through redactHoldout (holdout text absent)", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2, distillTechnique: true });
    const HOLDOUT_LINE = "The sentinel token ABC appears in the output stream";
    fs.writeFileSync(ctx.paths.holdout, `# Holdout\n- ${HOLDOUT_LINE}\n`);
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      // The generator's own report happens to echo the holdout wording.
      generateItem: async () => genOut({ report: `${HOLDOUT_LINE} after wiring the check.` }),
      evaluateItem: async () => evalOut(true),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const mem = fs.readFileSync(ctx.paths.memory, "utf8");
    expect(countTechniqueNotes(mem)).toBe(1);
    expect(mem).not.toContain(HOLDOUT_LINE); // holdout text scrubbed…
    expect(mem).toContain("[redacted: holdout]"); // …via redactHoldout
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cmdBuild — second-opinion gate (opt-in)", () => {
  const one: WorkItem[] = [{ id: "item-001", title: "first", summary: "", dependsOn: [], rationale: "" }];
  // A second-opinion EvalOutput with an overridable verdict (defaults to a fail).
  const secondEval = (over: Partial<Verdict> = {}, evalOver: Partial<EvalOutput> = {}): EvalOutput => ({
    verdict: { ...makeVerdict(false), ...over },
    raw: "",
    sessionId: "e2",
    costUsd: 0.001,
    tokens: 100,
    ...evalOver,
  });
  // Distinguish the primary evaluator (default opus/claude) from the injected second (codex/gpt-5.5).
  const isSecond = (role?: { backend?: string; model?: string }) => role?.model === "gpt-5.5";

  it("(A2) on a PASS, invokes a SECOND evaluateItem with evaluatorSecond against the same inputs", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 3 });
    ctx.config.evaluator.secondOpinion.enabled = true;
    ctx.config.roles.evaluatorSecond = { backend: "codex", model: "gpt-5.5" };
    const calls: Array<{ role: unknown; item: string; contractText: string; workspaceDir: string; round: number }> = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async (args) => {
        calls.push({ role: args.role, item: args.item.id, contractText: args.contractText, workspaceDir: args.workspaceDir, round: args.round });
        return isSecond(args.role) ? secondEval({ verdict: "pass", blocking: [] }) : evalOut(true);
      },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);

    const primary = calls.find((c) => !isSecond(c.role as { model?: string }))!;
    const second = calls.find((c) => isSecond(c.role as { model?: string }))!;
    expect(second).toBeTruthy();
    expect(second.role).toEqual({ backend: "codex", model: "gpt-5.5" }); // full RoleConfig threaded through
    // Same item / contract / workspace / round as the primary grade.
    expect(second.item).toBe(primary.item);
    expect(second.contractText).toBe(primary.contractText);
    expect(second.workspaceDir).toBe(primary.workspaceDir);
    expect(second.round).toBe(primary.round);
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed"); // agreeing pass → accepted
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A3a) NO-OPs with a warning when evaluatorSecond is unset", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.evaluator.secondOpinion.enabled = true; // enabled but no roles.evaluatorSecond
    let evalCount = 0;
    const cap = captureStdout();
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async () => { evalCount++; return evalOut(true); },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    cap.restore();
    expect(evalCount).toBe(1); // only the primary grade ran — no second
    expect(cap.lines()).toContain("second-opinion gate is a no-op");
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A3b) NO-OPs when evaluatorSecond equals the configured primary backend+model", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.evaluator.secondOpinion.enabled = true;
    // Same effective backend+model as the default primary evaluator (opus/claude).
    ctx.config.roles.evaluatorSecond = { model: "opus", effort: "high" };
    let evalCount = 0;
    const cap = captureStdout();
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async () => { evalCount++; return evalOut(true); },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    cap.restore();
    expect(evalCount).toBe(1);
    expect(cap.lines()).toContain("second-opinion gate is a no-op");
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A3c) NO-OPs when the primary FALLS BACK to a role matching evaluatorSecond (post-pickRole)", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.build.autoRestart = { ...ctx.config.build.autoRestart, enabled: true };
    // Primary evaluator's backend (claude) is in a limit window → pickRole selects its fallback…
    ctx.config.roles.evaluator = { model: "opus", effort: "high", fallback: { backend: "codex", model: "gpt-5.5" } };
    ctx.store.data.build.limitedRoles = { claude: Date.now() + 60 * 60 * 1000 };
    // …which is the SAME effective backend+model as evaluatorSecond → independence guard no-ops.
    ctx.config.evaluator.secondOpinion.enabled = true;
    ctx.config.roles.evaluatorSecond = { backend: "codex", model: "gpt-5.5" };
    let evalCount = 0;
    const cap = captureStdout();
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async () => { evalCount++; return evalOut(true); },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    cap.restore();
    expect(evalCount).toBe(1); // only the (fallback) primary grade — the gate no-opped
    expect(cap.lines()).toContain("second-opinion gate is a no-op");
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A4) a second-opinion FAIL demotes the round; feedback carries the redacted blocking, holdout-scrubbed", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.evaluator.secondOpinion.enabled = true;
    ctx.config.roles.evaluatorSecond = { backend: "codex", model: "gpt-5.5" };
    const HOLDOUT_LINE = "the secret flag SPARRA_XYZ must equal 42 exactly";
    fs.writeFileSync(ctx.paths.holdout, `# Holdout\n- ${HOLDOUT_LINE}\n`);
    const genFeedbacks: Array<string | undefined> = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async (args) => { genFeedbacks.push(args.feedback); return genOut(); },
      // The (unredacted) second-opinion verdict quotes holdout text in its blocking.
      evaluateItem: async (args) =>
        isSecond(args.role)
          ? secondEval({ verdict: "fail", blocking: [`Assertion 3 fails: ${HOLDOUT_LINE} was not honored`] })
          : evalOut(true),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);

    const round2 = genFeedbacks[1]!; // the demote set feedback for the next round
    expect(round2).toBeTruthy();
    expect(round2).toContain("SECOND-OPINION");
    expect(round2).toContain("[redacted: holdout]");
    expect(round2).not.toContain(HOLDOUT_LINE); // raw holdout never reaches the generator
    expect(ctx.store.data.build.items["item-001"]!.status).not.toBe("passed"); // demoted, not accepted
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A5a) a second fail with NO parseable verdict (non-empty, non-limit) DEMOTES", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.evaluator.secondOpinion.enabled = true;
    ctx.config.roles.evaluatorSecond = { backend: "codex", model: "gpt-5.5" };
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut(),
      // Mirrors evaluateItem's forced-FAIL fallback: fail verdict, no limitHit, ran, no assertions.
      evaluateItem: async (args) =>
        isSecond(args.role)
          ? secondEval({ verdict: "fail", exerciseStatus: "ran", blocking: ["Evaluator did not produce a parseable JSON verdict; re-run."] })
          : evalOut(true),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(ctx.store.data.build.items["item-001"]!.status).not.toBe("passed"); // fail-closed demote
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A5b) a second fail carrying limitHit / empty completion does NOT demote — accept proceeds", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.evaluator.secondOpinion.enabled = true;
    ctx.config.roles.evaluatorSecond = { backend: "codex", model: "gpt-5.5" };
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async (args) =>
        isSecond(args.role)
          ? secondEval({ verdict: "fail" }, { limitHit: { kind: "usage" } as LimitHit })
          : evalOut(true),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed"); // no second opinion → accept
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A5c) a second fail that is only environment-BLOCKED or ALL-UN-RUN does NOT demote", async () => {
    for (const variant of ["blocked", "allUnrun"] as const) {
      const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
      ctx.config.evaluator.secondOpinion.enabled = true;
      ctx.config.roles.evaluatorSecond = { backend: "codex", model: "gpt-5.5" };
      const over: Partial<Verdict> =
        variant === "blocked"
          ? { verdict: "fail", exerciseStatus: "blocked" }
          : { verdict: "fail", assertions: [{ id: 1, pass: false, evidence: "x" }], unrunAssertionIds: [1] };
      const deps: Partial<BuildDeps> = {
        ...baseDeps(),
        decompose: async () => one,
        generateItem: async () => genOut(),
        evaluateItem: async (args) => (isSecond(args.role) ? secondEval(over) : evalOut(true)),
      };
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      expect(ctx.store.data.build.items["item-001"]!.status, `variant ${variant}`).toBe("passed");
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(A6) a second-opinion PASS lets acceptance proceed exactly as today", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.evaluator.secondOpinion.enabled = true;
    ctx.config.roles.evaluatorSecond = { backend: "codex", model: "gpt-5.5" };
    let secondCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async (args) => {
        if (isSecond(args.role)) { secondCalls++; return secondEval({ verdict: "pass", blocking: [] }); }
        return evalOut(true);
      },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(secondCalls).toBe(1);
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A7) bounded to PASS: no second grade runs on a primary FAIL", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.evaluator.secondOpinion.enabled = true;
    ctx.config.roles.evaluatorSecond = { backend: "codex", model: "gpt-5.5" };
    let secondCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async (args) => {
        if (isSecond(args.role)) secondCalls++;
        return evalOut(false); // primary always fails → gate never reached
      },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(secondCalls).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A8) the second grade's cost/tokens fold into the item's spend", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    ctx.config.evaluator.secondOpinion.enabled = true;
    ctx.config.roles.evaluatorSecond = { backend: "codex", model: "gpt-5.5" };
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut({ costUsd: 0.001, tokens: 100 }),
      evaluateItem: async (args) =>
        isSecond(args.role)
          ? secondEval({ verdict: "pass", blocking: [] }, { costUsd: 0.5, tokens: 1000 })
          : evalOut(true, { costUsd: 0.001, tokens: 100 }),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const st = ctx.store.data.build.items["item-001"]!;
    expect(st.costUsd).toBeGreaterThanOrEqual(0.5); // floor: includes the second-opinion cost
    expect(st.tokensUsed).toBeGreaterThanOrEqual(1000);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A9) DISABLED by default: no second grade runs", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    // secondOpinion.enabled defaults to false; evaluatorSecond set but ignored.
    ctx.config.roles.evaluatorSecond = { backend: "codex", model: "gpt-5.5" };
    let secondCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async (args) => {
        if (isSecond(args.role)) secondCalls++;
        return evalOut(true);
      },
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(secondCalls).toBe(0);
    expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A1) default config carries evaluator.secondOpinion.enabled=false and no evaluatorSecond", () => {
    const cfg = defaultConfig();
    expect(cfg.evaluator.secondOpinion.enabled).toBe(false);
    expect(cfg.roles.evaluatorSecond).toBeUndefined();
  });
});

describe("cmdBuild — evaluator limitHit takes INFRA-RETRY path: round given back (U-2 assertion 4/d)", () => {
  const one: WorkItem[] = [{ id: "item-001", title: "only", summary: "", dependsOn: [], rationale: "" }];

  it("evaluator limitHit → round given back (no weightedTotal:0 applied to st.lastScore); second attempt passes", async () => {
    // Wire autoRestart + fallback so the onLimit handler fires without sleeping.
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 3 });
    ctx.config.build.autoRestart = { enabled: true, maxWaitSec: 3600, pollSec: 300, maxRestarts: 10 };
    // A fallback model ensures onLimit returns "retry" immediately (no sleep needed).
    ctx.config.roles.evaluator = { model: "primary-eval", fallback: { model: "fallback-eval" } };
    let evalCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut(),
      // First evaluator call returns limitHit (auth); second call passes normally.
      evaluateItem: async () => {
        evalCalls++;
        if (evalCalls === 1) {
          // Infra result — injected directly (no live model call); simulates the auth intercept.
          return evalOut(false, { limitHit: { kind: "auth", raw: "http 401" } as LimitHit });
        }
        return evalOut(true); // genuine pass on retry
      },
      waitForLimit: async () => {}, // no-op wait so the test runs instantly
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const st = ctx.store.data.build.items["item-001"]!;
    // Item should pass — the infra-retried round did NOT count as a fail.
    expect(st.status).toBe("passed");
    // The final lastScore must be from the passing eval (90), NOT the infra placeholder (0).
    expect(st.lastScore).toBe(90); // makeVerdict(true).weightedTotal
    // Two evaluator calls total: one infra (round back), one real pass.
    expect(evalCalls).toBe(2);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("evaluator limitHit does NOT increment the failed-round escalation counter (round genuinely given back)", async () => {
    // If the round were consumed as a fail, the escalation counter (failedRounds) would advance;
    // with INFRA-RETRY it must NOT.
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 4, escalateAfterRounds: 1 });
    ctx.config.build.autoRestart = { enabled: true, maxWaitSec: 3600, pollSec: 300, maxRestarts: 10 };
    ctx.config.roles.evaluator = { model: "primary-eval", fallback: { model: "fallback-eval" } };
    ctx.config.roles.generator = { model: "gen-model" };
    let evalCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async () => genOut(),
      evaluateItem: async () => {
        evalCalls++;
        if (evalCalls === 1) return evalOut(false, { limitHit: { kind: "auth", raw: "http 401" } as LimitHit });
        return evalOut(true);
      },
      waitForLimit: async () => {},
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const st = ctx.store.data.build.items["item-001"]!;
    expect(st.status).toBe("passed");
    // failedRounds should be 0 — the auth round was given back, so no real fail was counted.
    // (If the round had been consumed, it would be 1, triggering escalation.)
    expect(st.failedRounds ?? 0).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ───────────────────────────── U1: validated dependency graph + dependency-ordered build ─────────────────────────────

describe("dependency graph — decompose validation", () => {
  function decomposeWith(rawItems: unknown[]) {
    const calls: RunSessionParams[] = [];
    const fn = async (p: RunSessionParams): Promise<RunResult> => {
      calls.push(p);
      return {
        ok: true, subtype: "success", resultText: "```json\n" + JSON.stringify(rawItems) + "\n```", sessionId: "d",
        costUsd: 0, tokens: 0, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
      };
    };
    return { calls, fn };
  }
  const raw = (id: string, dependsOn: string[]) => ({ id, title: id, summary: "", dependsOn, rationale: "" });

  /** Every path under `root` (recursive), skipping `.sparra/` — the "written outside .sparra" probe. */
  function outsideSparra(root: string): string[] {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const n of fs.readdirSync(d)) {
        const p = path.join(d, n);
        if (p === path.join(root, ".sparra")) continue;
        out.push(path.relative(root, p));
        if (fs.lstatSync(p).isDirectory()) walk(p);
      }
    };
    walk(root);
    return out.sort();
  }

  it("sec-c: unsafe model ids get collision-free item-NNN fallbacks, dependsOn follows, no path leaves .sparra/", async () => {
    // `.sparra/contracts/../../probe/x.contract.md` is `<root>/probe/x.contract.md`: the escape the
    // unvalidated id produced. The probe below lists everything under the root outside `.sparra/`.
    const { ctx, dir } = await makeCtx({ maxItems: 0 });
    const long = "x".repeat(65);
    const rec = decomposeWith([
      { id: "../../probe/x", title: "a", summary: "", dependsOn: [], rationale: "" },
      { id: "a/b", title: "b", summary: "", dependsOn: ["../../probe/x"], rationale: "" },
      { id: "..", title: "c", summary: "", dependsOn: [], rationale: "" },
      { id: ".", title: "d", summary: "", dependsOn: [], rationale: "" },
      { id: "", title: "e", summary: "", dependsOn: [], rationale: "" },
      { id: 42, title: "f", summary: "", dependsOn: [], rationale: "" },
      { id: long, title: "g", summary: "", dependsOn: [], rationale: "" },
      { id: "ok-1", title: "h", summary: "", dependsOn: ["a/b", long], rationale: "" },
      { id: "item-001", title: "i", summary: "", dependsOn: ["ok-1"], rationale: "" },
    ]);
    const before = outsideSparra(dir);
    const out = captureStdout();
    const result = await decompose(ctx, path.join(ctx.paths.traces, "t"), true, dir, rec.fn);
    out.restore();
    const ids = result.map((i) => i.id);
    expect(result).toHaveLength(9);
    expect(ids[7]).toBe("ok-1");
    expect(ids[8]).toBe("item-001");
    expect(ids.slice(0, 7).every((id) => /^item-\d{3}$/.test(id) && id !== "item-001")).toBe(true);
    expect(new Set(ids).size).toBe(9);
    expect(result[1]!.dependsOn).toEqual([ids[0]]);
    expect(result[7]!.dependsOn).toEqual([ids[1], ids[6]]);
    expect(out.lines()).toContain("unsafe item id");
    // items.json persists the sanitized ids.
    expect((JSON.parse(fs.readFileSync(ctx.paths.workitemsFile, "utf8")) as WorkItem[]).map((i) => i.id)).toEqual(ids);
    // Compute AND write every id-joined artifact path: all land under .sparra/, nothing outside.
    const runId = "build-ids";
    for (const it of result) {
      for (const f of [
        ctx.paths.contractFile(it.id),
        ctx.paths.verdictFile(it.id, 1, runId),
        ctx.paths.reviewFile(it.id, 1),
        ctx.paths.stopReportFile(runId, it.id),
        buildAttemptLedgerPath(ctx.paths, runId, it.id),
      ]) {
        expect(path.relative(ctx.paths.dir, f).startsWith("..")).toBe(false);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, "x");
      }
    }
    expect(outsideSparra(dir)).toEqual(before);
    expect(fs.existsSync(path.join(dir, "probe"))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("sec-c: a hand-edited items.json with an unsafe id is sanitized on load (file left as written)", async () => {
    const { ctx, dir } = await makeCtx();
    const handEdited = [raw("../../x", []), raw("item-002", ["../../x"])];
    fs.writeFileSync(ctx.paths.workitemsFile, JSON.stringify(handEdited));
    const out = captureStdout();
    const result = await decompose(ctx, path.join(dir, "trace"), false, dir, async () => {
      throw new Error("must not run the decomposer on a load");
    });
    out.restore();
    expect(result.map((i) => i.id)).toEqual(["item-001", "item-002"]);
    expect(result[1]!.dependsOn).toEqual(["item-001"]);
    expect(out.lines()).toContain(`unsafe item id "../../x" replaced with "item-001"`);
    expect(() => result.map((i) => ctx.paths.contractFile(i.id))).not.toThrow();
    expect(JSON.parse(fs.readFileSync(ctx.paths.workitemsFile, "utf8"))).toEqual(handEdited);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("dependency: fresh decompose strips self/unknown edges and edges to items dropped by the build.maxItems clamp", async () => {
    const { ctx, dir } = await makeCtx({ maxItems: 3 });
    const rec = decomposeWith([
      raw("item-001", []),
      raw("item-002", ["item-002", "nope"]),
      raw("item-003", ["item-004"]),
      raw("item-004", []),
    ]);
    const out = captureStdout();
    const result = await decompose(ctx, path.join(dir, "trace"), true, dir, rec.fn);
    out.restore();
    const written = JSON.parse(fs.readFileSync(ctx.paths.workitemsFile, "utf8")) as WorkItem[];
    expect(written).toHaveLength(3);
    expect(written.find((i) => i.id === "item-003")!.dependsOn).toEqual([]);
    expect(written.find((i) => i.id === "item-002")!.dependsOn).toEqual([]);
    expect(result).toEqual(written);
    const log = out.lines();
    expect(log.split("\n").some((l) => l.includes("build.maxItems") && l.includes("item-004") && l.includes("item-003"))).toBe(true);
    expect(log).toMatch(/item-002 depends on itself/);
    expect(log).toMatch(/item-002 depends on unknown item "nope"/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("dependency: fresh decompose breaks a cycle so the written items.json is a valid graph", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = decomposeWith([raw("item-001", ["item-002"]), raw("item-002", ["item-001"])]);
    const out = captureStdout();
    await decompose(ctx, path.join(dir, "trace"), true, dir, rec.fn);
    out.restore();
    const written = JSON.parse(fs.readFileSync(ctx.paths.workitemsFile, "utf8")) as WorkItem[];
    expect(written.map((i) => i.dependsOn)).toEqual([[], ["item-001"]]);
    expect(out.lines()).toMatch(/item-001 → item-002/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("dependency: an existing items.json is validated on load with no model call, one warning per defect", async () => {
    const { ctx, dir } = await makeCtx();
    const fileItems = [
      { id: "a", dependsOn: ["b", "ghost"] },
      { id: "b", dependsOn: ["a"] },
      { id: "c", dependsOn: ["c"] },
      { id: "b", dependsOn: [] },
    ];
    fs.writeFileSync(ctx.paths.workitemsFile, JSON.stringify(fileItems));
    const spy = vi.fn(async (_p: RunSessionParams): Promise<RunResult> => {
      throw new Error("decomposer must not run when items.json exists");
    });
    const out = captureStdout();
    const result = await decompose(ctx, path.join(dir, "trace"), false, dir, spy);
    out.restore();
    expect(spy).toHaveBeenCalledTimes(0);
    expect(result).toEqual(validateDepGraph(fileItems).items);
    expect(result.map((i) => i.id)).toEqual(["a", "b", "c"]);
    expect(result.find((i) => i.id === "c")!.dependsOn).toEqual([]);
    expect(result.flatMap((i) => i.dependsOn)).not.toContain("ghost");
    expect(validateDepGraph(result).cycles).toEqual([]);
    const lines = out.lines().split("\n");
    expect(lines.filter((l) => l.includes("ghost"))).toHaveLength(1);
    expect(lines.filter((l) => /c depends on itself/.test(l))).toHaveLength(1);
    expect(lines.filter((l) => /duplicate item id "b"/.test(l))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("removing edge a → b"))).toHaveLength(1);
    // The file itself is the human's to fix — left as written.
    expect(JSON.parse(fs.readFileSync(ctx.paths.workitemsFile, "utf8"))).toEqual(fileItems);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("dependency graph — dependency-ordered build", () => {
  const wi = (id: string, dependsOn: string[] = []): WorkItem => ({ id, title: id, summary: "", dependsOn, rationale: "" });

  /** Deps recording which items reached contracting + generation; `passing` decides each eval. */
  function trackingDeps(list: WorkItem[], passing: (id: string) => boolean) {
    const contracted: string[] = [];
    const generated: string[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => list,
      negotiateContract: async (_ctx, item) => {
        contracted.push(item.id);
        return { text: "contract", agreed: true, tracesUsed: 0 };
      },
      generateItem: async (args) => {
        generated.push(args.item.id);
        return genOut();
      },
      evaluateItem: async (args) => evalOut(passing(args.item.id)),
    };
    return { deps, contracted, generated };
  }

  /** Seed a resumable run with pre-set item statuses (as an earlier `sparra build` would leave). */
  async function seedRun(ctx: Ctx, statuses: Record<string, ItemState["status"]>): Promise<void> {
    await ctx.store.transition("build", true);
    ctx.store.data.build.runId = "build-test";
    for (const [id, status] of Object.entries(statuses)) {
      ctx.store.data.build.items[id] = { status, round: 1, pivots: 0, criterionFailStreak: {} };
    }
  }

  it("dependency: runs items in topological order, not decomposer order", async () => {
    const { ctx, dir } = await makeCtx();
    const t = trackingDeps([wi("item-001", ["item-002"]), wi("item-002")], () => true);
    await cmdBuild(ctx, { workspaceOverride: dir }, t.deps);
    expect(t.generated).toEqual(["item-002", "item-001"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const chain = () => [wi("item-001"), wi("item-002", ["item-001"]), wi("item-003", ["item-002"])];

  it("dependency: an item whose dependency failed is blocked — never contracted/generated, named, counted", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 1 });
    const t = trackingDeps(chain(), () => false);
    const out = captureStdout();
    const res = await cmdBuild(ctx, { workspaceOverride: dir }, t.deps);
    out.restore();
    const items = ctx.store.data.build.items;
    expect(items["item-001"]!.status).toBe("failed");
    expect(items["item-002"]!.status).toBe("blocked");
    expect(items["item-002"]!.blockedBy).toEqual(["item-001"]);
    expect(items["item-003"]!.status).toBe("blocked");
    expect(items["item-003"]!.blockedBy).toEqual(["item-002"]);
    expect(t.contracted).toEqual(["item-001"]);
    expect(t.generated).toEqual(["item-001"]);
    expect(res.blocked).toBe(2);
    expect(res.failed).toBe(1);
    expect(res.total).toBe(3);
    expect(out.lines()).toContain("2 blocked");
    expect(out.lines()).toMatch(/item-002 blocked by item-001/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const depStatus of ["abandoned", "budget_exceeded"] as const) {
    it(`dependency: a ${depStatus} dependency blocks its dependent`, async () => {
      const { ctx, dir } = await makeCtx();
      const t = trackingDeps([wi("item-001"), wi("item-002", ["item-001"])], () => true);
      await seedRun(ctx, { "item-001": depStatus });
      const res = await cmdBuild(ctx, { workspaceOverride: dir }, t.deps);
      expect(ctx.store.data.build.items["item-002"]!.status).toBe("blocked");
      expect(t.generated).toEqual([]);
      expect(res.blocked).toBe(1);
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }

  it("dependency: a dependency that passes later (--only, then a plain run) unblocks its dependents", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 1 });
    let pass = false;
    const t = trackingDeps(chain(), () => pass);
    await cmdBuild(ctx, { workspaceOverride: dir }, t.deps);
    expect(ctx.store.data.build.items["item-002"]!.status).toBe("blocked");

    ctx.config.build.maxRoundsPerItem = 2;
    pass = true;
    await cmdBuild(ctx, { only: "item-001", workspaceOverride: dir }, t.deps);
    const items = ctx.store.data.build.items;
    expect(items["item-001"]!.status).toBe("passed");
    expect(items["item-002"]!.status).toBe("blocked");
    expect(items["item-003"]!.status).toBe("blocked");

    t.generated.length = 0;
    const res = await cmdBuild(ctx, { workspaceOverride: dir }, t.deps);
    expect(items["item-002"]!.status).toBe("passed");
    expect(items["item-003"]!.status).toBe("passed");
    expect(items["item-002"]!.blockedBy ?? []).toEqual([]);
    expect(items["item-003"]!.blockedBy ?? []).toEqual([]);
    expect(t.generated).toEqual(["item-002", "item-003"]);
    expect(res.blocked).toBe(0);
    expect(res.passed).toBe(3);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("dependency: a still-failing dependency keeps a blocked item blocked on the next run", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 1 });
    const t = trackingDeps([wi("item-001"), wi("item-002", ["item-001"])], () => false);
    await cmdBuild(ctx, { workspaceOverride: dir }, t.deps);
    t.generated.length = 0;
    const res = await cmdBuild(ctx, { workspaceOverride: dir }, t.deps);
    expect(ctx.store.data.build.items["item-002"]!.status).toBe("blocked");
    expect(t.generated).not.toContain("item-002");
    expect(res.blocked).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("dependency: a blocked item whose blocking edge was removed from items.json is unblocked and built", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 1 });
    const list = [wi("item-001"), wi("item-002", ["item-001"])];
    const t = trackingDeps(list, (id) => id !== "item-001");
    await cmdBuild(ctx, { workspaceOverride: dir }, t.deps);
    expect(ctx.store.data.build.items["item-002"]!.status).toBe("blocked");
    list[1] = wi("item-002"); // the human dropped the edge; item-001 is still failed
    t.generated.length = 0;
    const out = captureStdout();
    const res = await cmdBuild(ctx, { workspaceOverride: dir }, t.deps);
    out.restore();
    const st = ctx.store.data.build.items["item-002"]!;
    expect(st.status).toBe("passed");
    expect(st.blockedBy).toBeUndefined();
    expect(t.generated).toContain("item-002");
    expect(out.lines()).not.toMatch(/item-002 has unmet dependenc/);
    expect(res.blocked).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("dependency: blockedBy is refreshed to the deps still failing (a passed sibling dep drops out)", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 1 });
    let passA = false;
    const t = trackingDeps([wi("a"), wi("b"), wi("c", ["a", "b"])], (id) => (id === "a" ? passA : false));
    await cmdBuild(ctx, { workspaceOverride: dir }, t.deps);
    expect(ctx.store.data.build.items["c"]!.blockedBy).toEqual(["a", "b"]);
    ctx.config.build.maxRoundsPerItem = 2;
    passA = true;
    await cmdBuild(ctx, { workspaceOverride: dir }, t.deps);
    expect(ctx.store.data.build.items["c"]!.status).toBe("blocked");
    expect(ctx.store.data.build.items["c"]!.blockedBy).toEqual(["b"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("dependency: --only with a PENDING dependency warns naming it and proceeds", async () => {
    const { ctx, dir } = await makeCtx();
    const t = trackingDeps([wi("item-001"), wi("item-002", ["item-001"])], () => true);
    const out = captureStdout();
    await cmdBuild(ctx, { only: "item-002", workspaceOverride: dir }, t.deps);
    out.restore();
    expect(out.lines()).toMatch(/item-002.*unmet dependenc.*item-001/);
    expect(t.generated).toEqual(["item-002"]);
    expect(ctx.store.data.build.items["item-002"]!.status).toBe("passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("dependency: --only with a FAILED dependency warns naming it and proceeds (explicit override, never refuses)", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 1 });
    const t = trackingDeps([wi("item-001"), wi("item-002", ["item-001"])], () => true);
    await seedRun(ctx, { "item-001": "failed" });
    const out = captureStdout();
    await cmdBuild(ctx, { only: "item-002", workspaceOverride: dir }, t.deps);
    out.restore();
    expect(out.lines()).toMatch(/item-002.*unmet dependenc.*item-001/);
    expect(t.generated).toEqual(["item-002"]);
    const st = ctx.store.data.build.items["item-002"]!;
    expect(st.status).toBe("passed");
    expect(st.status).not.toBe("blocked");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("dependency: --only on a previously blocked item clears the block and builds it", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 1 });
    const t = trackingDeps([wi("item-001"), wi("item-002", ["item-001"])], (id) => id !== "item-001");
    await cmdBuild(ctx, { workspaceOverride: dir }, t.deps);
    expect(ctx.store.data.build.items["item-002"]!.status).toBe("blocked");
    await cmdBuild(ctx, { only: "item-002", workspaceOverride: dir }, t.deps);
    const st = ctx.store.data.build.items["item-002"]!;
    expect(st.status).toBe("passed");
    expect(st.blockedBy).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("dependency: a legacy state.json (old status union, no blockedBy) loads and resumes", async () => {
    const { ctx, dir } = await makeCtx();
    const legacy = newState("greenfield");
    legacy.phase = "build";
    legacy.build.runId = "build-legacy";
    legacy.build.workspaceDir = dir;
    legacy.build.items = {
      "item-001": { status: "passed", round: 1, pivots: 0, criterionFailStreak: {} },
      "item-002": { status: "pending", round: 0, pivots: 0, criterionFailStreak: {} },
    };
    fs.writeFileSync(ctx.paths.state, JSON.stringify(legacy));
    const store = await StateStore.load(ctx.paths);
    expect(store).not.toBeNull();
    const loaded: Ctx = { ...ctx, store: store! };
    const t = trackingDeps([wi("item-001"), wi("item-002", ["item-001"])], () => true);
    const res = await cmdBuild(loaded, {}, t.deps);
    expect(t.generated).toEqual(["item-002"]);
    expect(loaded.store.data.build.items["item-002"]!.status).toBe("passed");
    expect(res.blocked).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ─────────────────────────── Run-level budgets (U5): run USD + item/run wall-clock caps ───────────────────────────
// Every test injects a FAKE clock (`now`) that the fakes advance — nothing sleeps — and a contrasting
// negative (cap 0 / under the cap) in the same `it`, so setting the knob to 0 makes the halt disappear.

describe("cmdBuild — run-level budgets (U5)", () => {
  const MIN = 60_000;
  const wi = (id: string, dependsOn: string[] = []): WorkItem => ({ id, title: id, summary: "", dependsOn, rationale: "" });
  const two = [wi("item-001"), wi("item-002")];
  const three = [wi("item-001"), wi("item-002"), wi("item-003")];
  const RATE: LimitHit = { kind: "rate", raw: "429" };

  /** Fake epoch-ms clock, far later than any seeded timestamp; tests advance it inside fakes. */
  function fakeClock(start = 1_900_000_000_000) {
    let t = start;
    return { now: () => t, advance: (minutes: number) => void (t += minutes * MIN) };
  }
  type Clock = ReturnType<typeof fakeClock>;
  type Calls = { contract: string[]; gen: string[]; eval: string[] };

  /** Model/git-free deps + call recorders. `gen`/`ev`/`contract` shape each call's result. */
  function u5Deps(
    clock: Clock,
    list: WorkItem[],
    shape: {
      gen?: (id: string, n: number) => GenerateOutput;
      ev?: (id: string, n: number, model: string) => EvalOutput;
      contract?: (id: string) => void;
    } = {},
    over: Partial<BuildDeps> = {}
  ) {
    const calls: Calls = { contract: [], gen: [], eval: [] };
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      now: clock.now,
      decompose: async () => list,
      negotiateContract: async (_ctx, item) => {
        calls.contract.push(item.id);
        shape.contract?.(item.id);
        return { text: "contract", agreed: true, tracesUsed: 0 };
      },
      generateItem: async (a) => {
        calls.gen.push(a.item.id);
        return shape.gen ? shape.gen(a.item.id, calls.gen.filter((x) => x === a.item.id).length) : genOut({ costUsd: 0 });
      },
      evaluateItem: async (a) => {
        calls.eval.push(a.item.id);
        return shape.ev ? shape.ev(a.item.id, calls.eval.filter((x) => x === a.item.id).length, a.role?.model ?? "") : evalOut(true, { costUsd: 0 });
      },
      snapshotRound: () => ({ ok: false as const, reason: "no snapshots in this test" }),
      waitForLimit: async () => {
        throw new Error("waitForLimit must be injected by the test that needs it");
      },
      ...over,
    };
    return { deps, calls };
  }

  async function runBuild(ctx: Ctx, opts: Parameters<typeof cmdBuild>[1], deps: Partial<BuildDeps>) {
    const out = captureStdout();
    try {
      const res = await cmdBuild(ctx, opts, deps);
      return { res, out: out.lines() };
    } finally {
      out.restore();
    }
  }

  const memoryOf = (ctx: Ctx) => (fs.existsSync(ctx.paths.memory) ? fs.readFileSync(ctx.paths.memory, "utf8") : "");
  const count = (hay: string, needle: string) => hay.split(needle).length - 1;
  const runIdOf = (ctx: Ctx) => ctx.store.data.build.runId!;
  const stopReportOf = (ctx: Ctx, id: string) => fs.readFileSync(ctx.paths.stopReportFile(runIdOf(ctx), id), "utf8");
  const runStopOf = (ctx: Ctx) => fs.readFileSync(ctx.paths.runStopReportFile(runIdOf(ctx)), "utf8");
  const ledgerOf = (ctx: Ctx, id: string) => readAttemptLedger(buildAttemptLedgerPath(ctx.paths, runIdOf(ctx), id));
  const itemOf = (ctx: Ctx, id: string) => ctx.store.data.build.items[id]!;

  /** Assertion 12: an item after the halted one is TRULY untouched. */
  function expectUntouched(ctx: Ctx, id: string, calls: Calls) {
    const st = itemOf(ctx, id);
    expect(st.status).toBe("pending");
    expect(st.blockedBy).toBeUndefined();
    expect(st.round).toBe(0);
    expect(st.costUsd).toBe(0);
    expect(st.elapsedMs).toBeUndefined();
    expect(calls.contract).not.toContain(id);
    expect(calls.gen).not.toContain(id);
    expect(calls.eval).not.toContain(id);
    const contractsDir = path.dirname(ctx.paths.contractFile(id));
    const contracts = fs.existsSync(contractsDir) ? fs.readdirSync(contractsDir) : [];
    expect(contracts.filter((f) => f.startsWith(id))).toEqual([]);
    expect(fs.existsSync(ctx.paths.verdictFile(id, 1, runIdOf(ctx)))).toBe(false);
    expect(fs.existsSync(buildAttemptLedgerPath(ctx.paths, runIdOf(ctx), id))).toBe(false);
    expect(fs.existsSync(ctx.paths.stopReportFile(runIdOf(ctx), id))).toBe(false);
  }

  const okMeasure = () => ({
    ran: true as const,
    ok: true as const,
    metrics: { p50_ms: { value: 12.3, goal: "min" as const } },
    deltas: [],
    regressions: [],
    baselineUpdated: true,
  });

  it("run USD cap trips on CUMULATIVE spend across items (not per item); banner + result distinguish it; contrast cap 0 runs all", async () => {
    const run = async (runCap: number) => {
      const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxBudgetUsdPerRun: runCap, maxRoundsPerItem: 3 });
      const { deps, calls } = u5Deps(fakeClock(), three, {
        gen: () => genOut({ costUsd: 0.03 }),
        ev: () => evalOut(true, { costUsd: 0 }),
      });
      return { ctx, dir, calls, ...(await runBuild(ctx, { workspaceOverride: dir }, deps)) };
    };

    const capped = await run(0.05);
    expect(itemOf(capped.ctx, "item-001").status).toBe("passed");
    expect(itemOf(capped.ctx, "item-002").status).toBe("budget_exceeded");
    expect(stopReportOf(capped.ctx, "item-002")).toContain("build.maxBudgetUsdPerRun");
    expectUntouched(capped.ctx, "item-003", capped.calls);
    expect(capped.res.runCap).toEqual({ cap: "build.maxBudgetUsdPerRun", haltedItem: "item-002" });
    expect(capped.res.budgetExceeded).toBe(1);
    expect(capped.res.failed).toBe(0);
    expect(capped.res.blocked).toBe(0);
    expect(capped.ctx.store.data.phase).toBe("build");
    expect(capped.ctx.store.data.build.runStop).toMatchObject({ cap: "build.maxBudgetUsdPerRun", haltedItem: "item-002", haltedAt: "generate", haltedItemStatus: "budget_exceeded" });
    // assertion 16: the banner names the run cap and is NOT a normal completion
    expect(capped.out).toContain("BUILD STOPPED — run cap");
    expect(capped.out).toContain("build.maxBudgetUsdPerRun");
    expect(capped.out).not.toContain("BUILD COMPLETE");
    // assertion 15: the stop banner's totals come from persisted state
    expect(capped.out).toMatch(/cumulative \$0\.060 · wall-clock \d+m/);

    const open = await run(0);
    for (const id of ["item-001", "item-002", "item-003"]) expect(itemOf(open.ctx, id).status).toBe("passed");
    expect(open.res.runCap).toBeUndefined();
    expect(open.ctx.store.data.phase).toBe("done");
    expect(open.ctx.store.data.build.runStop).toBeUndefined();
    expect(open.out).toContain("BUILD COMPLETE");
    expect(open.out).not.toContain("run cap");

    fs.rmSync(capped.dir, { recursive: true, force: true });
    fs.rmSync(open.dir, { recursive: true, force: true });
  });

  it("run USD cap is cumulative across resume: prior spend of the same runId counts", async () => {
    const run = async (seededCost: number) => {
      const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxBudgetUsdPerRun: 0.05, maxRoundsPerItem: 3 });
      ctx.store.data.build.runId = "build-seeded";
      ctx.store.data.build.items = {
        "item-001": { status: "passed", round: 1, pivots: 0, criterionFailStreak: {}, costUsd: seededCost, tokensUsed: 0 },
      };
      const { deps, calls } = u5Deps(fakeClock(), three, { gen: () => genOut({ costUsd: 0.02 }), ev: () => evalOut(true, { costUsd: 0 }) });
      return { ctx, dir, calls, ...(await runBuild(ctx, { workspaceOverride: dir }, deps)) };
    };

    const capped = await run(0.04);
    expect(runIdOf(capped.ctx)).toBe("build-seeded");
    expect(itemOf(capped.ctx, "item-002").status).toBe("budget_exceeded");
    expect(stopReportOf(capped.ctx, "item-002")).toMatch(/build\.maxBudgetUsdPerRun.*\(during generate\)/);
    expect(capped.ctx.store.data.build.runStop?.haltedAt).toBe("generate");
    expectUntouched(capped.ctx, "item-003", capped.calls);

    const under = await run(0.01);
    expect(itemOf(under.ctx, "item-002").status).toBe("passed");

    fs.rmSync(capped.dir, { recursive: true, force: true });
    fs.rmSync(under.dir, { recursive: true, force: true });
  });

  it("item wall-clock cap behaves like the per-item USD cap (item halts, run continues); contrast: clock never advanced", async () => {
    const run = async (advance: boolean) => {
      const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxWallClockMinutesPerItem: 20, maxRoundsPerItem: 3 });
      const clock = fakeClock();
      const { deps } = u5Deps(clock, two, {
        gen: (id) => {
          if (advance) clock.advance(id === "item-001" ? 30 : 5);
          return genOut({ costUsd: 0.001 });
        },
      });
      return { ctx, dir, ...(await runBuild(ctx, { workspaceOverride: dir }, deps)) };
    };

    const capped = await run(true);
    expect(itemOf(capped.ctx, "item-001").status).toBe("budget_exceeded");
    expect(stopReportOf(capped.ctx, "item-001")).toContain("build.maxWallClockMinutesPerItem 20");
    expect(ledgerOf(capped.ctx, "item-001").some((r) => r.decision === "budget-halt")).toBe(true);
    expect(memoryOf(capped.ctx)).toMatch(/item-001 · budget_exceeded/i);
    expect(itemOf(capped.ctx, "item-002").status).toBe("passed");
    expect(capped.res.runCap).toBeUndefined();
    expect(capped.ctx.store.data.phase).toBe("done");

    const open = await run(false);
    expect(itemOf(open.ctx, "item-001").status).toBe("passed");
    expect(itemOf(open.ctx, "item-002").status).toBe("passed");

    fs.rmSync(capped.dir, { recursive: true, force: true });
    fs.rmSync(open.dir, { recursive: true, force: true });
  });

  it("run wall-clock cap counts the autoRestart wait and halts the run; contrast cap 0 completes", async () => {
    const run = async (runWallCap: number) => {
      const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxWallClockMinutesPerRun: runWallCap, maxRoundsPerItem: 3 });
      ctx.config.build.autoRestart = { enabled: true, maxWaitSec: 3600, pollSec: 300, maxRestarts: 20 };
      ctx.config.roles.generator = { backend: "claude", model: "gen-model" }; // no fallback → must wait
      const clock = fakeClock();
      const waits: string[] = [];
      const { deps, calls } = u5Deps(
        clock,
        two,
        { gen: (id, n) => genOut({ costUsd: 0.001, ...(id === "item-001" && n === 1 ? { limitHit: RATE } : {}) }) },
        {
          // The ONLY time source: the injected fake wait advances the fake clock 120 min; nothing sleeps.
          waitForLimit: async () => {
            waits.push("waited");
            clock.advance(120);
          },
        }
      );
      return { ctx, dir, calls, waits, ...(await runBuild(ctx, { workspaceOverride: dir }, deps)) };
    };

    const capped = await run(60);
    expect(capped.waits).toEqual(["waited"]);
    expect(itemOf(capped.ctx, "item-001").status).toBe("budget_exceeded");
    expect(stopReportOf(capped.ctx, "item-001")).toContain("build.maxWallClockMinutesPerRun 60");
    expectUntouched(capped.ctx, "item-002", capped.calls);
    expect(capped.res.runCap?.cap).toBe("build.maxWallClockMinutesPerRun");
    expect(capped.ctx.store.data.build.runStop?.haltedItem).toBe("item-001");
    expect(fs.existsSync(capped.ctx.paths.runStopReportFile(runIdOf(capped.ctx)))).toBe(true);
    expect(capped.ctx.store.data.build.runElapsedMs).toBeGreaterThanOrEqual(120 * MIN);

    const open = await run(0);
    expect(open.waits).toEqual(["waited"]);
    expect(itemOf(open.ctx, "item-001").status).toBe("passed");
    expect(itemOf(open.ctx, "item-002").status).toBe("passed");
    expect(open.ctx.store.data.build.runStop).toBeUndefined();
    expect(open.ctx.store.data.phase).toBe("done");

    fs.rmSync(capped.dir, { recursive: true, force: true });
    fs.rmSync(open.dir, { recursive: true, force: true });
  });

  it("run wall-clock: elapsed across resume is cumulative ACTIVE time (the idle gap is excluded)", async () => {
    const run = async (seededMs: number) => {
      const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxWallClockMinutesPerRun: 60, maxRoundsPerItem: 3 });
      ctx.store.data.build.runId = "build-seeded";
      ctx.store.data.build.runElapsedMs = seededMs;
      // The fake clock starts ~decades after any state timestamp: the gap since the last process must not count.
      const clock = fakeClock(4_000_000_000_000);
      const { deps } = u5Deps(clock, [wi("item-001")], {
        gen: () => (clock.advance(5), genOut({ costUsd: 0.001 })),
        ev: () => (clock.advance(6), evalOut(true, { costUsd: 0.001 })),
      });
      return { ctx, dir, ...(await runBuild(ctx, { workspaceOverride: dir }, deps)) };
    };

    const capped = await run(50 * MIN);
    expect(itemOf(capped.ctx, "item-001").status).toBe("budget_exceeded");
    expect(capped.ctx.store.data.build.runStop).toMatchObject({ haltedAt: "evaluate", cap: "build.maxWallClockMinutesPerRun" });
    expect(stopReportOf(capped.ctx, "item-001")).toMatch(/build\.maxWallClockMinutesPerRun 60.*\(during evaluate\)/);
    expect(capped.ctx.store.data.build.runElapsedMs).toBe(61 * MIN);

    const fresh = await run(0);
    expect(itemOf(fresh.ctx, "item-001").status).toBe("passed");
    expect(fresh.ctx.store.data.build.runElapsedMs).toBe(11 * MIN);

    fs.rmSync(capped.dir, { recursive: true, force: true });
    fs.rmSync(fresh.dir, { recursive: true, force: true });
  });

  it("elapsed reset on a new runId (--fresh): a prior run's elapsed never counts", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxWallClockMinutesPerRun: 60, maxRoundsPerItem: 3 });
    ctx.store.data.build.runId = "build-old";
    ctx.store.data.build.runElapsedMs = 55 * MIN;
    const clock = fakeClock();
    const { deps } = u5Deps(clock, [wi("item-001")], { gen: () => (clock.advance(10), genOut({ costUsd: 0.001 })) });
    const { res } = await runBuild(ctx, { fresh: true, workspaceOverride: dir }, deps);
    expect(res.runCap).toBeUndefined();
    expect(runIdOf(ctx)).not.toBe("build-old");
    expect(itemOf(ctx, "item-001").status).toBe("passed");
    const persisted = (await StateStore.load(ctx.paths))!.data.build;
    expect(persisted.runElapsedMs).toBe(10 * MIN); // not 65

    // Contrast: the SAME seed resumed (no --fresh) keeps the prior 55 min → 65 ≥ 60 halts.
    const { ctx: ctx2, dir: dir2 } = await makeCtx({ maxBudgetUsdPerItem: 5, maxWallClockMinutesPerRun: 60, maxRoundsPerItem: 3 });
    ctx2.store.data.build.runId = "build-old";
    ctx2.store.data.build.runElapsedMs = 55 * MIN;
    const clock2 = fakeClock();
    const { deps: deps2 } = u5Deps(clock2, [wi("item-001")], { gen: () => (clock2.advance(10), genOut({ costUsd: 0.001 })) });
    const { res: res2 } = await runBuild(ctx2, { workspaceOverride: dir2 }, deps2);
    expect(res2.runCap?.cap).toBe("build.maxWallClockMinutesPerRun");

    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  });

  it("elapsed persisted: folded into run + items before every return (complete run AND provider-limit pause)", async () => {
    // (b) a successful 2-item run, no caps: 3 + 4 minutes of generation.
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxRoundsPerItem: 3 });
    const clock = fakeClock();
    const { deps } = u5Deps(clock, two, { gen: (id) => (clock.advance(id === "item-001" ? 3 : 4), genOut({ costUsd: 0.001 })) });
    await runBuild(ctx, { workspaceOverride: dir }, deps);
    const done = (await StateStore.load(ctx.paths))!.data;
    expect(done.phase).toBe("done");
    expect(done.build.runElapsedMs).toBe(7 * MIN);
    expect(done.build.items["item-001"]!.elapsedMs).toBe(3 * MIN);
    expect(done.build.items["item-002"]!.elapsedMs).toBe(4 * MIN);

    // (c) a provider-limit pause (maxRestarts exhausted) persists the elapsed accrued up to the pause.
    const { ctx: ctx2, dir: dir2 } = await makeCtx({ maxBudgetUsdPerItem: 5, maxRoundsPerItem: 3 });
    ctx2.config.build.autoRestart = { enabled: true, maxWaitSec: 3600, pollSec: 300, maxRestarts: 0 };
    ctx2.config.roles.generator = { backend: "claude", model: "gen-model" };
    const clock2 = fakeClock();
    const { deps: deps2 } = u5Deps(clock2, two, { gen: () => (clock2.advance(2), genOut({ costUsd: 0.001, limitHit: RATE })) });
    const paused = await runBuild(ctx2, { workspaceOverride: dir2 }, deps2);
    expect(paused.out).toContain("BUILD PAUSED — provider limit");
    const onDisk = (await StateStore.load(ctx2.paths))!.data;
    expect(onDisk.phase).toBe("build");
    expect(onDisk.build.runElapsedMs).toBeGreaterThan(0);
    expect(onDisk.build.runElapsedMs).toBe(2 * MIN);
    expect(onDisk.build.items["item-001"]!.elapsedMs).toBe(2 * MIN);

    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  });

  it("elapsed persisted: time accrued AFTER the loop's fold (run-stop report write; final done transition) is still persisted", async () => {
    // Run-cap return path: the run-stop report write advances the clock 3 min AFTER the loop folded.
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxWallClockMinutesPerRun: 60, maxRoundsPerItem: 3 });
    const clock = fakeClock();
    const { deps } = u5Deps(
      clock,
      two,
      { gen: () => (clock.advance(70), genOut({ costUsd: 0.001 })) },
      { writeRunStopReport: async (a) => (clock.advance(3), writeRunStopReport(a)) }
    );
    const capped = await runBuild(ctx, { workspaceOverride: dir }, deps);
    expect(capped.res.runCap?.haltedItem).toBe("item-001");
    const onDisk = (await StateStore.load(ctx.paths))!.data.build;
    expect(onDisk.runElapsedMs).toBe(73 * MIN);
    expect(onDisk.runStop?.elapsedMs).toBe(73 * MIN);
    // item-001 stopped accruing at the halt (70); the post-fold 3 min is run-only (no item is active).
    expect(onDisk.items["item-001"]!.elapsedMs).toBe(70 * MIN);

    // Normal-completion return path: the clock advances 4 min inside the final `done` transition.
    const { ctx: ctx2, dir: dir2 } = await makeCtx({ maxBudgetUsdPerItem: 5, maxRoundsPerItem: 3 });
    const clock2 = fakeClock();
    const { deps: deps2 } = u5Deps(clock2, two, { gen: () => (clock2.advance(2), genOut({ costUsd: 0.001 })) });
    const realTransition = ctx2.store.transition.bind(ctx2.store);
    ctx2.store.transition = async (to, force) => {
      if (to === "done") clock2.advance(4);
      await realTransition(to, force);
    };
    await runBuild(ctx2, { workspaceOverride: dir2 }, deps2);
    const done = (await StateStore.load(ctx2.paths))!.data;
    expect(done.phase).toBe("done");
    expect(done.build.runElapsedMs).toBe(8 * MIN); // 2 + 2 generate + 4 after the loop fold

    // Contrast: no post-fold time → exactly the generate time (the late minutes above are not double-counted).
    const { ctx: ctx3, dir: dir3 } = await makeCtx({ maxBudgetUsdPerItem: 5, maxRoundsPerItem: 3 });
    const clock3 = fakeClock();
    const { deps: deps3 } = u5Deps(clock3, two, { gen: () => (clock3.advance(2), genOut({ costUsd: 0.001 })) });
    await runBuild(ctx3, { workspaceOverride: dir3 }, deps3);
    expect((await StateStore.load(ctx3.paths))!.data.build.runElapsedMs).toBe(4 * MIN);

    for (const x of [dir, dir2, dir3]) fs.rmSync(x, { recursive: true, force: true });
  });

  it("passing grade over cap halts — never accepts (run cap AND item cap); contrast: under the cap → passed", async () => {
    const run = async (over: Partial<SparraConfig["build"]>, evalCost: (id: string) => number) => {
      const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxRoundsPerItem: 3, ...over });
      const { deps, calls } = u5Deps(fakeClock(), two, {
        gen: () => genOut({ costUsd: 0.01 }),
        ev: (id) => evalOut(true, { costUsd: evalCost(id) }),
      });
      return { ctx, dir, calls, ...(await runBuild(ctx, { workspaceOverride: dir }, deps)) };
    };

    // (a) run cap
    const a = await run({ maxBudgetUsdPerRun: 0.05 }, () => 0.05);
    const a1 = itemOf(a.ctx, "item-001");
    expect(a1.status).toBe("budget_exceeded");
    expect(a1.acceptance).toBeUndefined();
    expect(a.ctx.store.data.build.runStop).toMatchObject({ haltedAt: "evaluate", cap: "build.maxBudgetUsdPerRun" });
    expect(memoryOf(a.ctx)).not.toContain("item-001 · PASSED");
    expect(ledgerOf(a.ctx, "item-001").some((r) => r.decision === "accept")).toBe(false);
    expectUntouched(a.ctx, "item-002", a.calls);

    // (b) item cap — item-002 is cheaper and passes
    const b = await run({ maxBudgetUsdPerItem: 0.05 }, (id) => (id === "item-001" ? 0.05 : 0.01));
    expect(itemOf(b.ctx, "item-001").status).toBe("budget_exceeded");
    expect(itemOf(b.ctx, "item-001").acceptance).toBeUndefined();
    expect(stopReportOf(b.ctx, "item-001")).toContain("build.maxBudgetUsdPerItem");
    expect(itemOf(b.ctx, "item-002").status).toBe("passed");
    expect(b.res.runCap).toBeUndefined();

    // contrast
    const c = await run({ maxBudgetUsdPerRun: 0.05 }, (id) => (id === "item-001" ? 0.01 : 0));
    expect(itemOf(c.ctx, "item-001").status).toBe("passed");

    for (const r of [a, b, c]) fs.rmSync(r.dir, { recursive: true, force: true });
  });

  it("clean review over cap halts at review — no acceptance, no commit; contrast review cost 0 → passed + committed", async () => {
    const run = async (reviewCost: number) => {
      const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxBudgetUsdPerRun: 0.05, maxRoundsPerItem: 3 });
      ctx.config.review.enabled = true;
      ctx.config.git.autoCommit = true;
      const commits: string[] = [];
      const { deps, calls } = u5Deps(
        fakeClock(),
        two,
        { gen: () => genOut({ costUsd: 0.01 }), ev: () => evalOut(true, { costUsd: 0 }) },
        {
          prepareWorkspace: () => ({ dir, branch: "sparra/test", note: "t" }),
          reviewItem: async () => ({ findings: [], blocking: [], advisory: [], raw: "", sessionId: "rv", costUsd: reviewCost, tokens: 0 }),
          commitItem: async (_c, a) => {
            commits.push(a.item.id);
            return { ok: true, commits: 1 };
          },
        }
      );
      return { ctx, dir, calls, commits, ...(await runBuild(ctx, {}, deps)) };
    };

    const capped = await run(0.05);
    expect(itemOf(capped.ctx, "item-001").status).toBe("budget_exceeded");
    expect(itemOf(capped.ctx, "item-001").acceptance).toBeUndefined();
    expect(capped.ctx.store.data.build.runStop?.haltedAt).toBe("review");
    expect(capped.commits).toEqual([]);
    expectUntouched(capped.ctx, "item-002", capped.calls);

    const open = await run(0);
    expect(itemOf(open.ctx, "item-001").status).toBe("passed");
    expect(open.commits).toContain("item-001");

    fs.rmSync(capped.dir, { recursive: true, force: true });
    fs.rmSync(open.dir, { recursive: true, force: true });
  });

  it("second-opinion over cap: an AGREEING re-grade that crosses the run cap halts; contrast cost 0 → passed", async () => {
    const run = async (secondCost: number) => {
      const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxBudgetUsdPerRun: 0.05, maxRoundsPerItem: 3 });
      ctx.config.evaluator.secondOpinion.enabled = true;
      ctx.config.roles.evaluatorSecond = { backend: "codex", model: "second-model" };
      const { deps, calls } = u5Deps(fakeClock(), two, {
        gen: () => genOut({ costUsd: 0.01 }),
        ev: (_id, _n, model) => evalOut(true, { costUsd: model === "second-model" ? secondCost : 0 }),
      });
      return { ctx, dir, calls, ...(await runBuild(ctx, { workspaceOverride: dir }, deps)) };
    };

    const capped = await run(0.05);
    expect(itemOf(capped.ctx, "item-001").status).toBe("budget_exceeded");
    expect(capped.ctx.store.data.build.runStop?.haltedAt).toBe("second-opinion");
    expect(itemOf(capped.ctx, "item-001").acceptance).toBeUndefined();
    expectUntouched(capped.ctx, "item-002", capped.calls);

    const open = await run(0);
    expect(itemOf(open.ctx, "item-001").status).toBe("passed");

    fs.rmSync(capped.dir, { recursive: true, force: true });
    fs.rmSync(open.dir, { recursive: true, force: true });
  });

  /** Ratchet fakes over a REAL tmp workspace: a snapshot captures the marker file, a restore writes it back. */
  function markerRatchet(dir: string) {
    const marker = path.join(dir, "u5-marker.txt");
    const snaps = new Map<string, string>();
    const restores: { itemId: string; round: number }[] = [];
    const over: Partial<BuildDeps> = {
      snapshotRound: (input) => {
        const ref = `refs/sparra/snapshots/${input.runId}/${input.itemId}/r${input.round}`;
        snaps.set(ref, fs.readFileSync(marker, "utf8"));
        return { ok: true as const, ref, commit: "c0ffee" };
      },
      restoreSnapshot: (input) => {
        const m = /\/([^/]+)\/r(\d+)$/.exec(input.ref)!;
        restores.push({ itemId: m[1]!, round: Number(m[2]) });
        fs.writeFileSync(marker, snaps.get(input.ref)!);
        return { restored: true as const, tree: "t" };
      },
      pruneSnapshotRefs: () => ({ ok: true as const, deleted: [] }),
    };
    return { marker, restores, over };
  }
  const scored = (pass: boolean, total: number): EvalOutput["verdict"] => ({ ...makeVerdict(pass), weightedTotal: total });

  it("best round on run-cap halt: U3's restore (shared terminal handler) leaves the workspace at the best round", async () => {
    const run = async (runCap: number) => {
      const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxBudgetUsdPerRun: runCap, maxRoundsPerItem: 3 });
      const r = markerRatchet(dir);
      const { deps } = u5Deps(
        fakeClock(),
        two,
        {
          gen: (id, n) => {
            if (id === "item-001") fs.writeFileSync(r.marker, `round-${n}`);
            return genOut({ costUsd: 0.01 });
          },
          ev: (id, n) =>
            id !== "item-001"
              ? evalOut(true, { costUsd: 0 })
              : n === 1
              ? evalOut(false, { costUsd: 0.01, verdict: scored(false, 60) })
              : n === 2
              ? evalOut(false, { costUsd: 0.05, verdict: scored(false, 30) }) // crosses the run cap
              : evalOut(true, { costUsd: 0 }),
        },
        r.over
      );
      return { ctx, dir, r, ...(await runBuild(ctx, { workspaceOverride: dir }, deps)) };
    };

    const capped = await run(0.05);
    const st = itemOf(capped.ctx, "item-001");
    expect(st.status).toBe("budget_exceeded");
    expect(st.bestRound).toBe(1);
    expect(st.bestScore).toBe(60);
    const report = stopReportOf(capped.ctx, "item-001");
    expect(report).toContain("Best score:** 60 (round 1)");
    expect(report).toMatch(/Outcome:\*\* budget_exceeded/);
    expect(runStopOf(capped.ctx)).toMatch(/## Halted item\n- item-001 — budget_exceeded/);
    const halt = ledgerOf(capped.ctx, "item-001").find((rec) => rec.decision === "budget-halt")!;
    expect(halt.reason).toContain("maxBudgetUsdPerRun");
    expect(capped.r.restores).toEqual([{ itemId: "item-001", round: 1 }]);
    expect(fs.readFileSync(capped.r.marker, "utf8")).toBe("round-1");

    // Contrast: no run cap → round 3 passes; the marker holds the LAST round, no restore.
    const open = await run(0);
    expect(itemOf(open.ctx, "item-001").status).toBe("passed");
    expect(open.r.restores).toEqual([]);
    expect(fs.readFileSync(open.r.marker, "utf8")).toBe("round-3");

    fs.rmSync(capped.dir, { recursive: true, force: true });
    fs.rmSync(open.dir, { recursive: true, force: true });
  });

  it("run-cap halt parity: the same artifact set as a per-item USD halt (only reason/next-action differ)", async () => {
    const run = async (over: Partial<SparraConfig["build"]>) => {
      const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxRoundsPerItem: 3, ...over });
      const r = markerRatchet(dir);
      const { deps } = u5Deps(
        fakeClock(),
        two,
        {
          gen: (id, n) => {
            if (id === "item-001") fs.writeFileSync(r.marker, `round-${n}`);
            return genOut({ costUsd: 0.01 });
          },
          ev: (id, n) =>
            id !== "item-001"
              ? evalOut(true, { costUsd: 0 })
              : evalOut(false, { costUsd: n === 1 ? 0.01 : 0.05, verdict: scored(false, n === 1 ? 60 : 30) }),
        },
        r.over
      );
      const out = await runBuild(ctx, { workspaceOverride: dir }, deps);
      const st = itemOf(ctx, "item-001");
      const report = stopReportOf(ctx, "item-001");
      const halt = ledgerOf(ctx, "item-001").find((rec) => rec.decision === "budget-halt");
      const artifacts = {
        status: st.status,
        memoryKind: /item-001 · BUDGET_EXCEEDED:/.test(memoryOf(ctx)),
        ledgerHalt: !!halt,
        reportExists: fs.existsSync(ctx.paths.stopReportFile(runIdOf(ctx), "item-001")),
        outcome: /Outcome:\*\* budget_exceeded/.test(report),
        costNumeric: typeof st.costUsd === "number" && typeof st.tokensUsed === "number",
        restored: r.restores.some((x) => x.itemId === "item-001" && x.round === 1),
        marker: fs.readFileSync(r.marker, "utf8"),
      };
      return { ctx, dir, out, report, artifacts };
    };

    const perItem = await run({ maxBudgetUsdPerItem: 0.05 });
    const perRun = await run({ maxBudgetUsdPerRun: 0.05 });
    expect(perRun.artifacts).toEqual(perItem.artifacts);
    expect(perItem.artifacts).toMatchObject({ status: "budget_exceeded", memoryKind: true, ledgerHalt: true, reportExists: true, outcome: true, costNumeric: true, restored: true, marker: "round-1" });
    // the differences: reason/next action name the cap that bound
    expect(perItem.report).toContain("build.maxBudgetUsdPerItem");
    expect(perRun.report).toContain("build.maxBudgetUsdPerRun");
    expect(perItem.report).not.toContain("build.maxBudgetUsdPerRun");
    // …and the run cap also stopped the run, the item cap did not
    expect(itemOf(perItem.ctx, "item-002").status).toBe("passed");
    expect(itemOf(perRun.ctx, "item-002").status).toBe("pending");

    fs.rmSync(perItem.dir, { recursive: true, force: true });
    fs.rmSync(perRun.dir, { recursive: true, force: true });
  });

  it("run stop report: persisted with every classification (completed / halted / untouched / other terminal)", async () => {
    const six = [wi("item-001"), wi("item-002"), wi("item-003"), wi("item-004"), wi("item-005"), wi("item-006", ["item-004"])];
    const seed = (ctx: Ctx) => {
      ctx.store.data.build.runId = "build-seeded";
      ctx.store.data.build.items = {
        "item-004": { status: "failed", round: 3, pivots: 0, criterionFailStreak: {}, costUsd: 0, tokensUsed: 0 },
        "item-005": { status: "abandoned", round: 1, pivots: 0, criterionFailStreak: {}, costUsd: 0, tokensUsed: 0 },
        "item-006": { status: "blocked", blockedBy: ["item-004"], round: 0, pivots: 0, criterionFailStreak: {}, costUsd: 0, tokensUsed: 0 },
      };
    };
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxBudgetUsdPerRun: 0.05, maxRoundsPerItem: 3 });
    seed(ctx);
    const { deps, calls } = u5Deps(fakeClock(), six, { gen: () => genOut({ costUsd: 0.03 }), ev: () => evalOut(true, { costUsd: 0 }) });
    const { out } = await runBuild(ctx, { workspaceOverride: dir }, deps);
    const md = runStopOf(ctx);
    const section = (h: string) => md.slice(md.indexOf(`## ${h}`)).split("\n## ")[0]!;
    expect(section("Completed")).toContain("- item-001");
    expect(section("Halted item")).toContain("item-002 — budget_exceeded");
    expect(section("Halted item")).toContain("item-002.stop.md");
    expect(section("Untouched")).toContain("- item-003");
    expect(section("Other terminal")).toContain("item-004 — failed");
    expect(section("Other terminal")).toContain("item-005 — abandoned");
    expect(section("Other terminal")).toContain("item-006 — blocked");
    expect(md).toContain("build.maxBudgetUsdPerRun");
    expect(md).toContain("$0.060");
    expectUntouched(ctx, "item-003", calls);
    expect(out).toMatch(/run stop report: .*run\.stop\.md/);

    // (c) the writer fails → the outcome is unchanged and the banner never names the report.
    const { ctx: ctx2, dir: dir2 } = await makeCtx({ maxBudgetUsdPerItem: 5, maxBudgetUsdPerRun: 0.05, maxRoundsPerItem: 3 });
    seed(ctx2);
    const { deps: deps2 } = u5Deps(
      fakeClock(),
      six,
      { gen: () => genOut({ costUsd: 0.03 }), ev: () => evalOut(true, { costUsd: 0 }) },
      { writeRunStopReport: async () => ({ written: false }) }
    );
    const failed = await runBuild(ctx2, { workspaceOverride: dir2 }, deps2);
    expect(ctx2.store.data.build.runStop?.haltedItem).toBe("item-002");
    const statuses = (c: Ctx) => Object.fromEntries(Object.entries(c.store.data.build.items).map(([k, v]) => [k, v.status]));
    expect(statuses(ctx2)).toEqual(statuses(ctx));
    expect(failed.out).toContain("BUILD STOPPED — run cap");
    expect(failed.out).not.toContain("run.stop.md");
    expect(fs.existsSync(ctx2.paths.runStopReportFile(runIdOf(ctx2)))).toBe(false);

    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  });

  it("summary cumulative: BUILD COMPLETE totals come from persisted state across a resume", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxRoundsPerItem: 3 });
    ctx.store.data.build.runId = "build-seeded";
    ctx.store.data.build.runElapsedMs = 50 * MIN;
    ctx.store.data.build.items = {
      "item-001": { status: "passed", round: 1, pivots: 0, criterionFailStreak: {}, costUsd: 0.04, tokensUsed: 0 },
    };
    const clock = fakeClock();
    const { deps } = u5Deps(clock, two, { gen: () => (clock.advance(5), genOut({ costUsd: 0.02 })), ev: () => evalOut(true, { costUsd: 0 }) });
    const { out } = await runBuild(ctx, { workspaceOverride: dir }, deps);
    expect(out).toContain("BUILD COMPLETE");
    expect(out).toMatch(/cumulative \$0\.060 · wall-clock 55m/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("runStop cleared on the next build start (caps raised → pending items resume and pass)", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxRoundsPerItem: 3 });
    ctx.store.data.phase = "build";
    ctx.store.data.build.runId = "build-seeded";
    ctx.store.data.build.items = {
      "item-001": { status: "passed", round: 1, pivots: 0, criterionFailStreak: {}, costUsd: 0.03, tokensUsed: 0 },
      "item-002": { status: "budget_exceeded", round: 1, pivots: 0, criterionFailStreak: {}, costUsd: 0.03, tokensUsed: 0 },
      "item-003": { status: "pending", round: 0, pivots: 0, criterionFailStreak: {}, costUsd: 0, tokensUsed: 0 },
    };
    ctx.store.data.build.runStop = {
      cap: "build.maxBudgetUsdPerRun",
      capValue: 0.05,
      haltedItem: "item-002",
      haltedItemStatus: "budget_exceeded",
      haltedAt: "generate",
      spentUsd: 0.06,
      elapsedMs: 0,
      at: "2026-10-04T00:00:00.000Z",
    };
    const { deps } = u5Deps(fakeClock(), three);
    const { res } = await runBuild(ctx, { workspaceOverride: dir }, deps);
    expect(ctx.store.data.build.runStop).toBeUndefined();
    expect(itemOf(ctx, "item-003").status).toBe("passed");
    expect(itemOf(ctx, "item-002").status).toBe("budget_exceeded"); // retry semantics unchanged
    expect(res.runCap).toBeUndefined();
    expect(ctx.store.data.phase).toBe("done");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("contract over cap: contract negotiation is a checkpoint (run cap stops the run; item twin continues); contrast 5 min proceeds", async () => {
    const run = async (over: Partial<SparraConfig["build"]>, contractMinutes: number) => {
      const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxRoundsPerItem: 3, ...over });
      const clock = fakeClock();
      const { deps, calls } = u5Deps(clock, two, {
        contract: (id) => {
          if (id !== "item-001") return;
          clock.advance(contractMinutes);
          fs.mkdirSync(path.dirname(ctx.paths.contractFile(id)), { recursive: true });
          fs.writeFileSync(ctx.paths.contractFile(id), "CONTRACT: AGREED\n");
        },
      });
      return { ctx, dir, calls, ...(await runBuild(ctx, { workspaceOverride: dir }, deps)) };
    };

    const capped = await run({ maxWallClockMinutesPerRun: 60 }, 90);
    const st = itemOf(capped.ctx, "item-001");
    expect(st.status).toBe("budget_exceeded");
    expect(stopReportOf(capped.ctx, "item-001")).toMatch(/build\.maxWallClockMinutesPerRun 60.*\(during contract\)/);
    expect(capped.calls.gen).not.toContain("item-001");
    expect(fs.existsSync(capped.ctx.paths.contractFile("item-001"))).toBe(true);
    expect(st.elapsedMs).toBeGreaterThanOrEqual(90 * MIN);
    expect(capped.ctx.store.data.build.runStop?.haltedAt).toBe("contract");
    expectUntouched(capped.ctx, "item-002", capped.calls);

    const itemTwin = await run({ maxWallClockMinutesPerItem: 60 }, 90);
    expect(itemOf(itemTwin.ctx, "item-001").status).toBe("budget_exceeded");
    expect(stopReportOf(itemTwin.ctx, "item-001")).toContain("build.maxWallClockMinutesPerItem 60");
    expect(itemTwin.calls.gen).not.toContain("item-001");
    expect(itemOf(itemTwin.ctx, "item-002").status).toBe("passed");
    expect(itemTwin.res.runCap).toBeUndefined();

    const open = await run({ maxWallClockMinutesPerRun: 60 }, 5);
    expect(open.calls.gen).toContain("item-001");
    expect(itemOf(open.ctx, "item-001").status).toBe("passed");

    for (const r of [capped, itemTwin, open]) fs.rmSync(r.dir, { recursive: true, force: true });
  });

  it("post-accept over cap: a run cap at measure (inside finishAcceptance) stops before the item gate; resume finishes acceptance once", async () => {
    const setup = async (measureMinutes: number) => {
      const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxWallClockMinutesPerRun: 60, maxRoundsPerItem: 3 });
      ctx.config.measure = { ...ctx.config.measure, enabled: true, command: "npm run qa:metrics" };
      const clock = fakeClock();
      let measures = 0;
      const { deps, calls } = u5Deps(
        clock,
        two,
        { ev: (id) => (id === "item-001" && clock.advance(5), evalOut(true, { costUsd: 0 })) },
        {
          measureAccepted: async () => {
            if (++measures === 1) clock.advance(measureMinutes);
            return okMeasure();
          },
        }
      );
      return { ctx, dir, calls, deps, measureCount: () => measures };
    };

    const s = await setup(70);
    const first = await runBuild(s.ctx, { workspaceOverride: s.dir, step: ["item"] }, s.deps);
    const st = itemOf(s.ctx, "item-001");
    expect(st.status).toBe("passed");
    expect(st.acceptance).toMatchObject({ reconciled: true, measured: true });
    expect(st.acceptance!.committed).toBeUndefined();
    expect(st.acceptance!.memoryAppended).toBeUndefined();
    expect(fs.existsSync(s.ctx.paths.stopReportFile(runIdOf(s.ctx), "item-001"))).toBe(false);
    expect(memoryOf(s.ctx)).toContain("item-001 · MEASURE:");
    expect(memoryOf(s.ctx)).not.toContain("item-001 · PASSED");
    expect(s.ctx.store.data.build.runStop).toMatchObject({
      cap: "build.maxWallClockMinutesPerRun",
      haltedItem: "item-001",
      haltedItemStatus: "passed",
      haltedAt: "post-accept:measure",
    });
    expect(s.ctx.store.data.build.paused).toBeUndefined();
    expect(fs.existsSync(path.join(s.ctx.paths.dir, "interactive", runIdOf(s.ctx), "item-001"))).toBe(false); // gate never prompted
    expectUntouched(s.ctx, "item-002", s.calls);
    const md = runStopOf(s.ctx);
    expect(md.slice(md.indexOf("## Completed")).split("\n## ")[0]).toMatch(/item-001 — passed; the run stopped after accepting it.*commit, memory/);
    expect(s.ctx.store.data.phase).toBe("build");
    expect(first.res.runCap?.haltedItem).toBe("item-001");
    expect(first.out).toContain("BUILD STOPPED — run cap");

    // RESUME with the cap raised to 0 (and the item gate dropped, so the run can proceed past item-001).
    s.ctx.config.build.maxWallClockMinutesPerRun = 0;
    await runBuild(s.ctx, { workspaceOverride: s.dir, step: [] }, s.deps);
    const after = itemOf(s.ctx, "item-001");
    expect(after.acceptance).toMatchObject({ reconciled: true, measured: true, committed: true, memoryAppended: true });
    expect(count(memoryOf(s.ctx), "item-001 · PASSED:")).toBe(1);
    expect(count(memoryOf(s.ctx), "item-001 · MEASURE:")).toBe(1); // measure NOT re-run for item-001
    expect(itemOf(s.ctx, "item-002").status).toBe("passed");
    expect(s.ctx.store.data.phase).toBe("done");

    // Contrast: measure takes 5 min → the item gate fires after item-001; continuing passes item-002.
    const c = await setup(5);
    await runBuild(c.ctx, { workspaceOverride: c.dir, step: ["item"] }, c.deps);
    expect(c.ctx.store.data.build.runStop).toBeUndefined();
    expect(c.ctx.store.data.build.paused).toMatchObject({ kind: "item", itemId: "item-001" });
    expect(fs.existsSync(path.join(c.ctx.paths.dir, "interactive", runIdOf(c.ctx), "item-001"))).toBe(true);
    await runBuild(c.ctx, { workspaceOverride: c.dir }, c.deps); // default decision: continue
    expect(itemOf(c.ctx, "item-002").status).toBe("passed");
    expect(c.ctx.store.data.phase).toBe("done");

    fs.rmSync(s.dir, { recursive: true, force: true });
    fs.rmSync(c.dir, { recursive: true, force: true });
  });

  it("post-accept commit over cap: a run cap after commitItem stops with committed=true; resume appends ONE passed line", async () => {
    const setup = async (commitMinutes: number) => {
      const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxWallClockMinutesPerRun: 60, maxRoundsPerItem: 3 });
      ctx.config.git.autoCommit = true;
      const clock = fakeClock();
      const commits: string[] = [];
      const { deps, calls } = u5Deps(
        clock,
        two,
        { ev: (id) => (id === "item-001" && clock.advance(5), evalOut(true, { costUsd: 0 })) },
        {
          prepareWorkspace: () => ({ dir, branch: "sparra/test", note: "t" }),
          commitItem: async (_c, a) => {
            commits.push(a.item.id);
            if (a.item.id === "item-001") clock.advance(commitMinutes);
            return { ok: true, commits: 1 };
          },
        }
      );
      return { ctx, dir, calls, deps, commits };
    };

    const s = await setup(70);
    const first = await runBuild(s.ctx, {}, s.deps);
    const st = itemOf(s.ctx, "item-001");
    expect(st.status).toBe("passed");
    expect(st.acceptance!.committed).toBe(true);
    expect(st.acceptance!.memoryAppended).toBeUndefined();
    expect(memoryOf(s.ctx)).not.toContain("item-001 · PASSED");
    expect(s.ctx.store.data.build.runStop).toMatchObject({ haltedAt: "post-accept:commit", haltedItemStatus: "passed", haltedItem: "item-001" });
    expect(first.res.runCap?.haltedItem).toBe("item-001");
    expectUntouched(s.ctx, "item-002", s.calls);

    s.ctx.config.build.maxWallClockMinutesPerRun = 0;
    await runBuild(s.ctx, {}, s.deps);
    expect(count(memoryOf(s.ctx), "item-001 · PASSED:")).toBe(1);
    expect(s.commits.filter((x) => x === "item-001")).toHaveLength(1); // not re-committed on resume
    expect(itemOf(s.ctx, "item-002").status).toBe("passed");
    expect(s.ctx.store.data.phase).toBe("done");

    const c = await setup(5);
    await runBuild(c.ctx, {}, c.deps);
    expect(c.ctx.store.data.build.runStop).toBeUndefined();
    expect(itemOf(c.ctx, "item-002").status).toBe("passed");
    expect(c.ctx.store.data.phase).toBe("done");

    fs.rmSync(s.dir, { recursive: true, force: true });
    fs.rmSync(c.dir, { recursive: true, force: true });
  });

  it("run cap before commit gate: --step=commit never pauses once a run cap tripped; the resume then pauses at the gate", async () => {
    const setup = async (measureMinutes: number) => {
      const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxWallClockMinutesPerRun: 60, maxRoundsPerItem: 3 });
      ctx.config.git.autoCommit = true;
      ctx.config.measure = { ...ctx.config.measure, enabled: true, command: "npm run qa:metrics" };
      const clock = fakeClock();
      const { deps, calls } = u5Deps(
        clock,
        two,
        { ev: (id) => (id === "item-001" && clock.advance(5), evalOut(true, { costUsd: 0 })) },
        {
          prepareWorkspace: () => ({ dir, branch: "sparra/test", note: "t" }),
          measureAccepted: async () => (clock.advance(measureMinutes), okMeasure()),
          commitItem: async () => ({ ok: true, commits: 1 }),
        }
      );
      return { ctx, dir, calls, deps };
    };
    const pauseMd = (ctx: Ctx) => path.join(ctx.paths.dir, "interactive", runIdOf(ctx), "item-001", "pause.md");

    const s = await setup(70);
    const first = await runBuild(s.ctx, { step: ["commit"] }, s.deps);
    expect(s.ctx.store.data.build.paused).toBeUndefined();
    expect(fs.existsSync(pauseMd(s.ctx))).toBe(false);
    expect(first.out).not.toContain("paused before commit");
    expect(s.ctx.store.data.build.runStop).toMatchObject({ haltedAt: "post-accept:measure", haltedItemStatus: "passed" });
    expect(first.res.runCap?.haltedItem).toBe("item-001");
    expect(itemOf(s.ctx, "item-001").acceptance!.committed).toBeUndefined();
    expectUntouched(s.ctx, "item-002", s.calls);
    expect(s.ctx.store.data.phase).toBe("build");
    expect(first.out).toContain("BUILD STOPPED — run cap");

    // Resume with the cap raised: NOW the commit gate pauses (gate ordering unchanged).
    s.ctx.config.build.maxWallClockMinutesPerRun = 0;
    await runBuild(s.ctx, {}, s.deps);
    expect(s.ctx.store.data.build.paused).toEqual({ kind: "commit", itemId: "item-001", round: 1 });
    expect(fs.existsSync(pauseMd(s.ctx))).toBe(true);
    expect(itemOf(s.ctx, "item-002").status).toBe("pending");

    // Contrast: measure takes 5 min → the first run writes the commit pause directly.
    const c = await setup(5);
    await runBuild(c.ctx, { step: ["commit"] }, c.deps);
    expect(c.ctx.store.data.build.paused?.kind).toBe("commit");
    expect(c.ctx.store.data.build.runStop).toBeUndefined();

    fs.rmSync(s.dir, { recursive: true, force: true });
    fs.rmSync(c.dir, { recursive: true, force: true });
  });

  it("item wall-clock post-accept: crossing the item cap after acceptance keeps the item passed and the run continues", async () => {
    const run = async (measureMinutes: number) => {
      const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 5, maxWallClockMinutesPerItem: 20, maxWallClockMinutesPerRun: 0, maxRoundsPerItem: 3 });
      ctx.config.measure = { ...ctx.config.measure, enabled: true, command: "npm run qa:metrics" };
      const clock = fakeClock();
      let measures = 0;
      const { deps } = u5Deps(
        clock,
        two,
        { ev: (id) => (id === "item-001" && clock.advance(5), evalOut(true, { costUsd: 0 })) },
        {
          measureAccepted: async () => {
            if (++measures === 1) clock.advance(measureMinutes);
            return okMeasure();
          },
        }
      );
      return { ctx, dir, ...(await runBuild(ctx, { workspaceOverride: dir }, deps)) };
    };

    const crossed = await run(30);
    const st = itemOf(crossed.ctx, "item-001");
    expect(st.status).toBe("passed");
    expect(st.acceptance).toMatchObject({ reconciled: true, measured: true, committed: true, memoryAppended: true });
    expect(fs.existsSync(crossed.ctx.paths.stopReportFile(runIdOf(crossed.ctx), "item-001"))).toBe(false);
    const mem = memoryOf(crossed.ctx);
    expect(mem).not.toContain("item-001 · BUDGET_EXCEEDED");
    expect(mem).toContain("item-001 · PASSED:");
    expect(mem).toMatch(/item-001 · NOTE:.*maxWallClockMinutesPerItem/);
    expect(crossed.out).toContain("build.maxWallClockMinutesPerItem 20 crossed during post-accept");
    expect(st.elapsedMs).toBeGreaterThanOrEqual(35 * MIN);
    expect(itemOf(crossed.ctx, "item-002").status).toBe("passed");
    expect(crossed.ctx.store.data.build.runStop).toBeUndefined();
    expect(crossed.ctx.store.data.phase).toBe("done");

    const under = await run(5);
    expect(memoryOf(under.ctx)).not.toMatch(/NOTE:.*maxWallClockMinutesPerItem/);
    expect(under.out).not.toContain("crossed during post-accept");
    expect(itemOf(under.ctx, "item-001").status).toBe("passed");
    expect(itemOf(under.ctx, "item-002").status).toBe("passed");

    fs.rmSync(crossed.dir, { recursive: true, force: true });
    fs.rmSync(under.dir, { recursive: true, force: true });
  });

  it("old per-item knobs alone halt exactly as before (reason names maxBudgetUsdPerItem / maxTokensPerItem)", async () => {
    const usd = await makeCtx({ maxBudgetUsdPerItem: 0.01, maxRoundsPerItem: 3 });
    const { deps: d1 } = u5Deps(fakeClock(), [wi("item-001")], { gen: () => genOut({ costUsd: 5 }) });
    await runBuild(usd.ctx, { workspaceOverride: usd.dir }, d1);
    expect(stopReportOf(usd.ctx, "item-001")).toContain("$5.000 ≥ cap $0.01 — crossed cap build.maxBudgetUsdPerItem $0.01 (during generate)");

    const tok = await makeCtx({ maxBudgetUsdPerItem: 0, maxTokensPerItem: 1000, maxRoundsPerItem: 3 });
    const { deps: d2 } = u5Deps(fakeClock(), [wi("item-001")], { gen: () => genOut({ costUsd: 0, tokens: 5000 }) });
    await runBuild(tok.ctx, { workspaceOverride: tok.dir }, d2);
    expect(stopReportOf(tok.ctx, "item-001")).toContain("5000 tokens ≥ cap 1000 — crossed cap build.maxTokensPerItem 1000 (during generate)");

    fs.rmSync(usd.dir, { recursive: true, force: true });
    fs.rmSync(tok.dir, { recursive: true, force: true });
  });
});

describe("cmdBuild — refute-the-fail before a pivot/escalation (U7)", () => {
  const one: WorkItem[] = [{ id: "item-001", title: "only", summary: "", dependsOn: [], rationale: "" }];
  const HOLDOUT_LINE = "The hidden refuter-holdout check that must stay redacted.";
  type Shape = "pivot" | "escalate" | "neither" | "pass" | "blocked" | "unrun";

  /** A fresh verdict per call. `pivot`: design 10 (< threshold 50) every round → GAN pivot at N=3.
   *  `escalate`/`neither`: every criterion ≥ threshold → patch only; #1 fails every round. */
  function verdictFor(shape: Shape): Verdict {
    const failing: Verdict["assertions"] = [
      { id: 1, pass: false, evidence: "REFUTED-FAILURE-EVIDENCE", expected: "prints hello", actual: "prints nothing", repro: "node cli.js" },
      { id: 2, pass: true, evidence: "ok" },
    ];
    const low = { design: 10, originality: 80, craft: 80, functionality: 80 };
    const ok = { design: 60, originality: 60, craft: 60, functionality: 60 };
    const base: Verdict = { assertions: failing, scores: low, weightedTotal: 40, verdict: "fail", blocking: ["assertion 1 fails"], notes: "n" };
    switch (shape) {
      case "pivot": return base;
      case "escalate":
      case "neither": return { ...base, scores: ok };
      case "pass": return { ...base, assertions: [{ id: 1, pass: true, evidence: "ok" }], scores: { design: 90, originality: 90, craft: 90, functionality: 90 }, weightedTotal: 90, verdict: "pass", blocking: [] };
      case "blocked": return { ...base, exerciseStatus: "blocked" };
      case "unrun": return { ...base, unrunAssertionIds: [1, 2] };
    }
  }

  /** A refuter result refuting (or upholding) every failed id of the round. */
  function refuterResult(refute: boolean, over: Partial<RefuteOutput> = {}): RefuteOutput {
    return {
      entries: [{ id: 1, refuted: refute, reason: refute ? `hello IS printed — ${HOLDOUT_LINE}` : "really prints nothing" }],
      refuted: new Set(refute ? ["1"] : []),
      refuter: "claude/sonnet",
      costUsd: 0,
      tokens: 0,
      ...over,
    };
  }

  interface Harness {
    ctx: Ctx;
    dir: string;
    feedbacks: (string | undefined)[];
    freshFlags: boolean[];
    critAtGen: Record<string, number>[];
    assertAtGen: Record<string, number>[];
    evalRoles: (string | undefined)[];
    verdicts: Verdict[];
  }

  /** Build harness: the fake evaluator also writes the round's verdict file (as evaluateItem does). */
  async function setup(
    shape: Shape,
    buildOver: Partial<SparraConfig["build"]>,
    refute: Partial<SparraConfig["build"]["refute"]> | "delete" = { enabled: true },
  ): Promise<{ h: Harness; deps: Partial<BuildDeps> }> {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 4, assertionEscalateAfter: 0, ...buildOver });
    if (refute === "delete") delete (ctx.config.build as Partial<SparraConfig["build"]>).refute;
    else ctx.config.build.refute = { ...ctx.config.build.refute, ...refute };
    fs.writeFileSync(ctx.paths.holdout, `# Holdout\n\n- ${HOLDOUT_LINE}\n`);
    const h: Harness = { ctx, dir, feedbacks: [], freshFlags: [], critAtGen: [], assertAtGen: [], evalRoles: [], verdicts: [] };
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => one,
      generateItem: async (args) => {
        const s = ctx.store.data.build.items["item-001"];
        h.feedbacks.push(args.feedback);
        h.freshFlags.push(!!args.fresh);
        h.critAtGen.push({ ...(s?.criterionFailStreak ?? {}) });
        h.assertAtGen.push({ ...(s?.assertionFailStreak ?? {}) });
        return genOut();
      },
      evaluateItem: async (args) => {
        h.evalRoles.push(args.role?.model);
        const v = verdictFor(shape);
        h.verdicts.push(v);
        fs.mkdirSync(path.dirname(ctx.paths.verdictFile(args.item.id, args.round, args.runId)), { recursive: true });
        fs.writeFileSync(ctx.paths.verdictFile(args.item.id, args.round, args.runId), `# Verdict — round ${args.round}\n\nverdict: ${v.verdict}\n`);
        return { verdict: v, raw: "", sessionId: "e", costUsd: 0.001, tokens: 100 };
      },
    };
    return { h, deps };
  }

  const runIdOf = (ctx: Ctx) => ctx.store.data.build.runId!;
  const ledgerOf = (ctx: Ctx) => readAttemptLedger(buildAttemptLedgerPath(ctx.paths, runIdOf(ctx), "item-001"));
  const verdictText = (ctx: Ctx, round: number) => fs.readFileSync(ctx.paths.verdictFile("item-001", round, runIdOf(ctx)), "utf8");
  const stOf = (ctx: Ctx) => ctx.store.data.build.items["item-001"]!;

  describe("disabled = today (A3/A4)", () => {
    it("enabled:false on a would-pivot round: refuter never called, no section, ledger `GAN pivot on \"`, pivot happens", async () => {
      const { h, deps } = await setup("pivot", {}, { enabled: false });
      const spy = vi.fn(async () => refuterResult(true));
      await cmdBuild(h.ctx, { workspaceOverride: h.dir }, { ...deps, refuteFailures: spy });
      expect(spy).toHaveBeenCalledTimes(0);
      expect(stOf(h.ctx).pivots).toBe(1);
      for (const r of [1, 2, 3, 4]) expect(verdictText(h.ctx, r)).not.toContain("Refutation");
      const pivotRec = ledgerOf(h.ctx).find((r) => r.decision === "pivot")!;
      expect(pivotRec.round).toBe(3);
      expect(pivotRec.reason.startsWith('GAN pivot on "')).toBe(true);
      fs.rmSync(h.dir, { recursive: true, force: true });
    });

    it("a garbage `enabled: \"true\"` normalizes to off: refuter called 0 times and the pivot fires", async () => {
      const { h, deps } = await setup("pivot", {}, { enabled: "true" as unknown as boolean });
      const spy = vi.fn(async () => refuterResult(true));
      const out = captureStdout();
      await cmdBuild(h.ctx, { workspaceOverride: h.dir }, { ...deps, refuteFailures: spy });
      out.restore();
      expect(spy).toHaveBeenCalledTimes(0);
      expect(stOf(h.ctx).pivots).toBe(1);
      expect(out.lines()).toMatch(/build\.refute: invalid enabled/);
      fs.rmSync(h.dir, { recursive: true, force: true });
    });

    it("byte-identity A/B: key deleted + no dep (legacy) vs enabled:false + spy → every persisted artifact equal", async () => {
      async function runVariant(variant: "legacy" | "off") {
        const { h, deps } = await setup("pivot", {}, variant === "legacy" ? "delete" : { enabled: false });
        const spy = vi.fn(async () => refuterResult(true));
        const out = captureStdout();
        await cmdBuild(h.ctx, { workspaceOverride: h.dir }, variant === "legacy" ? deps : { ...deps, refuteFailures: spy });
        out.restore();
        const runId = runIdOf(h.ctx);
        const norm = (s: string) =>
          s.split(h.dir).join("<DIR>").split(runId).join("<RUN>")
            .replace(/"(at|startedAt|updatedAt|finishedAt|ts|time|timestamp)":\s*"[^"]*"/g, '"$1":"<T>"')
            .replace(/"(elapsedMs|durationMs)":\s*\d+/g, '"$1":0');
        const verdictDir = path.dirname(h.ctx.paths.verdictFile("item-001", 1, runId));
        const verdictFiles = Object.fromEntries(
          fs.readdirSync(verdictDir).sort().map((f) => [f, norm(fs.readFileSync(path.join(verdictDir, f), "utf8"))]),
        );
        const ledger = norm(fs.readFileSync(buildAttemptLedgerPath(h.ctx.paths, runId, "item-001"), "utf8"));
        const state = norm(JSON.stringify(stOf(h.ctx)));
        const traceDir = path.join(h.ctx.paths.dir, "traces");
        const refuterTraces = fs.existsSync(traceDir) ? fs.readdirSync(traceDir, { recursive: true }).map(String).filter((f) => /refut/i.test(f)) : [];
        const result = { verdictFiles, ledger, state, feedbacks: h.feedbacks.map((f) => (f === undefined ? f : norm(f))) };
        fs.rmSync(h.dir, { recursive: true, force: true });
        return { result, spyCalls: spy.mock.calls.length, log: out.lines(), refuterTraces };
      }
      const a = await runVariant("legacy");
      const b = await runVariant("off");
      expect(Object.keys(a.result.verdictFiles).length).toBeGreaterThanOrEqual(4);
      expect(a.result.state).toContain('"pivots":1');
      expect(b.result).toEqual(a.result);
      expect(b.spyCalls).toBe(0);
      expect(b.log).not.toMatch(/refut/i);
      expect(b.refuterTraces).toEqual([]);
    });
  });

  describe("trigger (A5)", () => {
    const callsFor = async (shape: Shape, buildOver: Partial<SparraConfig["build"]>) => {
      const { h, deps } = await setup(shape, buildOver);
      const rounds: number[] = [];
      const spy = vi.fn(async (args: Parameters<BuildDeps["refuteFailures"]>[0]) => {
        rounds.push(args.round);
        return refuterResult(false);
      });
      await cmdBuild(h.ctx, { workspaceOverride: h.dir }, { ...deps, refuteFailures: spy });
      fs.rmSync(h.dir, { recursive: true, force: true });
      return rounds;
    };

    it("runs exactly once, on the would-pivot round", async () => {
      expect(await callsFor("pivot", {})).toEqual([3]);
    });

    it("runs exactly once, on the would-escalate-only round", async () => {
      expect(await callsFor("escalate", { assertionEscalateAfter: 2, maxRoundsPerItem: 3 })).toEqual([2]);
    });

    it("contrast: a failed round that would do neither never runs it", async () => {
      expect(await callsFor("neither", { assertionEscalateAfter: 0, maxRoundsPerItem: 4 })).toEqual([]);
    });

    it("never on a pass, a BLOCKED exercise, or an all-un-run verdict", async () => {
      expect(await callsFor("pass", { assertionEscalateAfter: 1 })).toEqual([]);
      expect(await callsFor("blocked", { assertionEscalateAfter: 1 })).toEqual([]);
      expect(await callsFor("unrun", { assertionEscalateAfter: 1 })).toEqual([]);
    });

    it("never on the item's LAST round (no pivot/escalation can fire after it)", async () => {
      expect(await callsFor("pivot", { maxRoundsPerItem: 3 })).toEqual([]);
    });
  });

  describe("effect + record (A6/A8/A14)", () => {
    it("every failure refuted on the would-pivot round: no pivot, streaks frozen, patch next; verdict/feedback untouched; recorded", async () => {
      const { h, deps } = await setup("pivot", {});
      const spy = vi.fn(async (args: Parameters<BuildDeps["refuteFailures"]>[0]) => refuterResult(args.round === 3));
      await cmdBuild(h.ctx, { workspaceOverride: h.dir }, { ...deps, refuteFailures: spy });
      const st = stOf(h.ctx);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(st.pivots).toBe(0);
      expect(h.freshFlags[3]).toBe(false); // round 4 is a patch, not a fresh restart
      expect(h.critAtGen[2]!.design).toBe(2); // before round 3
      expect(h.critAtGen[3]!.design).toBe(2); // after round 3: unchanged (frozen)
      expect(h.assertAtGen[3]!["1"]).toBe(2); // refuted id's streak untouched
      // Verdict untouched: what the loop holds equals a fresh evaluator output.
      const r3 = h.verdicts[2]!;
      const pristine = verdictFor("pivot");
      expect(r3.verdict).toBe(pristine.verdict);
      expect(r3.scores).toEqual(pristine.scores);
      expect(r3.weightedTotal).toBe(pristine.weightedTotal);
      expect(r3.blocking).toEqual(pristine.blocking);
      expect(r3.assertions).toEqual(pristine.assertions);
      // The generator still gets the refuted failure to fix.
      expect(h.feedbacks[3]).toContain("#1");
      expect(h.feedbacks[3]).toContain("REFUTED-FAILURE-EVIDENCE");
      // Verdict file: the refutation section, holdout-redacted.
      const v3 = verdictText(h.ctx, 3);
      expect(v3).toContain("## Refutation");
      expect(v3).toContain("outcome: pivot averted");
      expect(v3).toContain("- #1: **refuted** — hello IS printed");
      expect(v3).not.toContain(HOLDOUT_LINE);
      expect(v3).toContain("[redacted: holdout]");
      // Ledger: continue-patch with "pivot averted".
      const rec3 = ledgerOf(h.ctx).find((r) => r.round === 3)!;
      expect(rec3.decision).toBe("continue-patch");
      expect(rec3.reason).toContain("pivot averted");
      fs.rmSync(h.dir, { recursive: true, force: true });
    });

    it("contrast: the refuter upholds every failure → the pivot fires; streaks rose by exactly 1 per round", async () => {
      const { h, deps } = await setup("pivot", {});
      const spy = vi.fn(async () => refuterResult(false));
      await cmdBuild(h.ctx, { workspaceOverride: h.dir }, { ...deps, refuteFailures: spy });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(stOf(h.ctx).pivots).toBe(1);
      expect(h.freshFlags[3]).toBe(true);
      expect(verdictText(h.ctx, 3)).toContain("- #1: upheld — really prints nothing");
      expect(ledgerOf(h.ctx).find((r) => r.round === 3)!.reason.startsWith('GAN pivot on "')).toBe(true);
      fs.rmSync(h.dir, { recursive: true, force: true });
    });

    it("an upheld round where the refuter ran advances each streak by exactly +1 (never +2)", async () => {
      // design low but N=5 → no pivot; #1 fails every round → escalation at streak 2 (round 2).
      const { h, deps } = await setup("pivot", { assertionEscalateAfter: 2, maxRoundsPerItem: 3 });
      h.ctx.config.pivot = { ...h.ctx.config.pivot, N: 5 };
      const spy = vi.fn(async () => refuterResult(false));
      await cmdBuild(h.ctx, { workspaceOverride: h.dir }, { ...deps, refuteFailures: spy });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(h.critAtGen[1]!.design).toBe(1); // after round 1
      expect(h.assertAtGen[1]!["1"]).toBe(1);
      expect(h.critAtGen[2]!.design).toBe(2); // after round 2 (refuter ran, upheld) — +1, not +2
      expect(h.assertAtGen[2]!["1"]).toBe(2);
      expect(h.feedbacks[2]).toContain("DIAGNOSE FIRST"); // upheld → the escalation still fires
      fs.rmSync(h.dir, { recursive: true, force: true });
    });

    it("escalation case: a refuted id is not escalated; ledger says `escalation averted (#1)`", async () => {
      const { h, deps } = await setup("escalate", { assertionEscalateAfter: 2, maxRoundsPerItem: 3 });
      const spy = vi.fn(async () => refuterResult(true));
      await cmdBuild(h.ctx, { workspaceOverride: h.dir }, { ...deps, refuteFailures: spy });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(h.feedbacks[2]).not.toContain("DIAGNOSE FIRST");
      expect(h.feedbacks[2]).toContain("REFUTED-FAILURE-EVIDENCE");
      const rec2 = ledgerOf(h.ctx).find((r) => r.round === 2)!;
      expect(rec2.decision).toBe("continue-patch");
      expect(rec2.reason).toContain("escalation averted (#1)");
      expect(verdictText(h.ctx, 2)).toContain("outcome: escalation averted (#1)");
      fs.rmSync(h.dir, { recursive: true, force: true });
    });

    it("refuter cost is added to the item's cost and counted by the budget cap", async () => {
      const { h, deps } = await setup("pivot", {});
      await cmdBuild(h.ctx, { workspaceOverride: h.dir }, { ...deps, refuteFailures: async () => refuterResult(false, { costUsd: 0.5, tokens: 7 }) });
      // 4 rounds × (gen 0.001 + eval 0.001) + one refuter session 0.5
      expect(stOf(h.ctx).costUsd).toBeCloseTo(4 * 0.002 + 0.5, 6);
      fs.rmSync(h.dir, { recursive: true, force: true });

      const capped = await setup("pivot", { maxBudgetUsdPerItem: 1 });
      await cmdBuild(capped.h.ctx, { workspaceOverride: capped.h.dir }, { ...capped.deps, refuteFailures: async () => refuterResult(true, { costUsd: 5 }) });
      expect(stOf(capped.h.ctx).status).toBe("budget_exceeded");
      expect(stOf(capped.h.ctx).round).toBe(3);
      fs.rmSync(capped.h.dir, { recursive: true, force: true });
    });
  });

  describe("independence + fail-open through the real refuteFailures (A9/A13)", () => {
    const session = (impl: () => RunResult | Promise<RunResult>) => {
      const calls: RunSessionParams[] = [];
      const fn = async (p: RunSessionParams) => {
        calls.push(p);
        return impl();
      };
      return { calls, fn };
    };
    const refutesAll: RunResult = {
      ok: true, subtype: "success", resultText: '```json\n{"refutations":[{"id":1,"refuted":true,"reason":"r"}]}\n```',
      sessionId: "r", costUsd: 0, tokens: 0, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
    };

    it("refuter == the LIMIT-FALLBACK evaluator that graded → no session, a warning, the pivot fires", async () => {
      const { h, deps } = await setup("pivot", {});
      h.ctx.config.build.autoRestart = { ...h.ctx.config.build.autoRestart, enabled: true };
      h.ctx.config.roles.evaluator = { model: "opus", effort: "high", fallback: { backend: "codex", model: "gpt-5.5" } };
      h.ctx.store.data.build.limitedRoles = { claude: Date.now() + 60 * 60 * 1000 };
      h.ctx.config.roles.refuter = { backend: "codex", model: "gpt-5.5" };
      const s = session(() => refutesAll);
      const seen: string[] = [];
      const out = captureStdout();
      await cmdBuild(h.ctx, { workspaceOverride: h.dir }, {
        ...deps,
        refuteFailures: (args) => {
          seen.push(`${args.evaluatorRole.backend ?? "claude"}/${args.evaluatorRole.model}`);
          return refuteFailures({ ...args, runSessionFn: s.fn });
        },
      });
      out.restore();
      expect(h.evalRoles).toContain("gpt-5.5"); // graded by the fallback
      expect(seen).toEqual(["codex/gpt-5.5"]); // the role passed to evaluateItem, not roles.evaluator
      expect(s.calls).toHaveLength(0);
      expect(out.lines()).toMatch(/refutation skipped/);
      expect(stOf(h.ctx).pivots).toBe(1);
      fs.rmSync(h.dir, { recursive: true, force: true });
    });

    it("contrast: a different-model refuter runs the session and the pivot is averted", async () => {
      const { h, deps } = await setup("pivot", {});
      h.ctx.config.roles.refuter = { backend: "codex", model: "gpt-5.5" };
      const s = session(() => refutesAll);
      await cmdBuild(h.ctx, { workspaceOverride: h.dir }, { ...deps, refuteFailures: (args) => refuteFailures({ ...args, runSessionFn: s.fn }) });
      expect(s.calls).toHaveLength(1);
      expect(s.calls[0]!.role).toBe("refuter-item-001-r3");
      expect(stOf(h.ctx).pivots).toBe(0);
      fs.rmSync(h.dir, { recursive: true, force: true });
    });

    it.each([
      ["throws", () => { throw new Error("boom"); }],
      ["limitHit", () => ({ ...refutesAll, ok: false, limitHit: { kind: "rate", raw: "429" } as LimitHit })],
      ["budget hit", () => ({ ...refutesAll, ok: false, hitBudget: true })],
    ] as const)("refuter session %s → no refutations, no throw, the pivot proceeds as with refute off", async (_n, impl) => {
      const { h, deps } = await setup("pivot", {});
      h.ctx.config.roles.refuter = { backend: "codex", model: "gpt-5.5" };
      const s = session(impl as () => RunResult);
      await cmdBuild(h.ctx, { workspaceOverride: h.dir }, { ...deps, refuteFailures: (args) => refuteFailures({ ...args, runSessionFn: s.fn }) });
      expect(s.calls).toHaveLength(1);
      expect(stOf(h.ctx).pivots).toBe(1);
      expect(ledgerOf(h.ctx).find((r) => r.round === 3)!.reason.startsWith('GAN pivot on "')).toBe(true);
      fs.rmSync(h.dir, { recursive: true, force: true });
    });
  });
});
