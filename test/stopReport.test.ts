import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  renderStopReport,
  writeStopReport,
  renderRunStopReport,
  writeRunStopReport,
  type StopReportInput,
  type RunStopReportInput,
} from "../src/stopReport.ts";
import { cmdBuild, type BuildDeps } from "../src/phases/build.ts";
import { pauseDir } from "../src/build/interactive.ts";
import { cmdStatus } from "../src/phases/status.ts";
import { buildRunRolePayload } from "../src/mcp/runRoleServer.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig, type SparraConfig } from "../src/config.ts";
import { loadCtxForRole, type Ctx } from "../src/context.ts";
import type { WorkItem, Verdict } from "../src/build/types.ts";
import type { GenerateOutput } from "../src/build/generate.ts";
import type { EvalOutput } from "../src/build/evaluate.ts";
import type { RoleRunResult } from "../src/build/roleRun.ts";
import type { ParentSummary, RunRoleSpec } from "../conductors/core/index.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

// ───────────────────────── run stop summary (run-level caps, U5 assertion 14a) ─────────────────────────

function runStopInput(over: Partial<RunStopReportInput> = {}): RunStopReportInput {
  return {
    runId: "build-123",
    cap: "build.maxBudgetUsdPerRun",
    capValue: 0.05,
    haltedAt: "generate",
    spentUsd: 0.06,
    elapsedMs: 7 * 60_000,
    completed: [{ id: "item-001" }],
    halted: { id: "item-002", stopReportPath: "reports/build-123/item-002.stop.md" },
    untouched: ["item-003"],
    otherTerminal: [
      { id: "item-004", status: "failed" },
      { id: "item-005", status: "blocked" },
      { id: "item-006", status: "abandoned" },
    ],
    nextAction: "Raise build.maxBudgetUsdPerRun and re-run `sparra build`.",
    ...over,
  };
}

/** The body of the `## <heading>` section (up to the next `## `). */
function section(md: string, heading: string): string {
  const start = md.indexOf(`## ${heading}`);
  if (start < 0) return "";
  const rest = md.slice(start + 3 + heading.length);
  const end = rest.indexOf("\n## ");
  return end < 0 ? rest : rest.slice(0, end);
}

describe("renderRunStopReport — run stop summary", () => {
  it("names the cap + value, checkpoint, spend, wall-clock, and every id under its section", () => {
    const md = renderRunStopReport(runStopInput());
    expect(md).toContain("build.maxBudgetUsdPerRun");
    expect(md).toContain("0.05");
    expect(md).toContain("$0.060");
    expect(md).toContain("7m");
    expect(md).toContain("generate");
    expect(md).toContain("sparra build");
    expect(section(md, "Completed")).toContain("item-001");
    expect(section(md, "Halted item")).toMatch(/item-002 — budget_exceeded.*item-002\.stop\.md/);
    expect(section(md, "Untouched")).toContain("item-003");
    const other = section(md, "Other terminal");
    expect(other).toContain("item-004 — failed");
    expect(other).toContain("item-005 — blocked");
    expect(other).toContain("item-006 — abandoned");
    // no id leaks into the wrong section
    expect(section(md, "Untouched")).not.toContain("item-002");
    expect(section(md, "Completed")).not.toContain("item-003");
  });

  it("a post-accept halt lists the item under Completed with its pending acceptance steps, and no halted item", () => {
    const md = renderRunStopReport(
      runStopInput({
        cap: "build.maxWallClockMinutesPerRun",
        capValue: 60,
        haltedAt: "post-accept:measure",
        completed: [{ id: "item-001", pendingSteps: ["commit", "memory"] }],
        halted: undefined,
        otherTerminal: [],
      })
    );
    expect(section(md, "Completed")).toMatch(/item-001 — passed; the run stopped after accepting it.*commit, memory/);
    expect(section(md, "Halted item")).not.toContain("item-001");
    expect(md).toContain("60 min");
    expect(md).toContain("post-accept:measure");
  });

  it("writeRunStopReport is best-effort: a write failure warns and reports written:false, never throws", async () => {
    const warns: string[] = [];
    const res = await writeRunStopReport({
      filePath: "/nope/run.stop.md",
      input: runStopInput(),
      warn: (m) => warns.push(m),
      writeFile: async () => {
        throw new Error("disk full");
      },
    });
    expect(res).toEqual({ written: false });
    expect(warns.join("\n")).toMatch(/run stop report NOT written.*disk full/);
  });
});

// ───────────────────────────────── shared fixtures ─────────────────────────────────

function baseInput(over: Partial<StopReportInput> = {}): StopReportInput {
  return {
    scope: "build",
    id: "u1",
    outcome: "budget_exceeded",
    reason: "cost $1.250 crossed maxBudgetUsdPerItem $1.00 (during evaluate)",
    bestScore: 71.5,
    bestRound: 1,
    workspaceRound: 2,
    rounds: 2,
    pivots: 1,
    costUsd: 1.25,
    tokensUsed: 120000,
    artifact: { worktree: ".wt/u1", branch: "sparra/u1", committed: false, uncommitted: true },
    blocking: ["CLI exits 2 on --json"],
    failedAssertions: [{ id: 4, evidence: "expected 5, got 3" }],
    verdictPath: "verdicts/r1/u1.r2.verdict.md",
    nextAction: "resume with a raised cap",
    ...over,
  };
}

// ─────────────────────────────── assertion 1: renderer ───────────────────────────────

describe("renderStopReport — assertion 1 (smoke greps)", () => {
  it("renders every fact the verify-cmd greps for", () => {
    const out = renderStopReport(baseInput());
    for (const needle of [
      "budget_exceeded",
      "maxBudgetUsdPerItem $1.00",
      "71.5",
      "1.25",
      "120000",
      "CLI exits 2 on --json",
      "#4",
      "expected 5, got 3",
      "u1.r2.verdict.md",
    ]) {
      expect(out, `missing "${needle}"`).toContain(needle);
    }
  });

  it("renders unavailable facts EXPLICITLY (never silently omitted)", () => {
    const out = renderStopReport(
      baseInput({
        bestScore: "unknown",
        bestRound: "unknown",
        costUsd: "unknown",
        tokensUsed: "unknown",
        artifact: { committed: "unknown", uncommitted: "unknown" },
        blocking: [],
        failedAssertions: [],
        verdictPath: false,
      }),
    );
    expect(out).toContain("unknown");
    // worktree absent → explicit in-place marker; branch absent → explicit "unknown" (never omitted).
    expect(out).toMatch(/\*\*Worktree:\*\* in-place \(no isolated worktree\)/);
    expect(out).toMatch(/\*\*Branch:\*\* unknown/);
    expect(out).toMatch(/\*\*Committed:\*\* unknown/);
    expect(out).toMatch(/\*\*Uncommitted work:\*\* unknown/);
    expect(out).toContain("_none reported_"); // blocking
    expect(out).toContain("_none_"); // failed assertions / verdict
  });

  it("renders a present worktree AND branch explicitly (no silent omission of either)", () => {
    const out = renderStopReport(
      baseInput({ artifact: { worktree: ".wt/u1", branch: "sparra/u1", committed: false, uncommitted: "unknown" } }),
    );
    expect(out).toMatch(/\*\*Worktree:\*\* `\.wt\/u1`/);
    expect(out).toMatch(/\*\*Branch:\*\* `sparra\/u1`/);
    expect(out).toMatch(/\*\*Committed:\*\* false/); // known boolean → literal false, not "no"
    expect(out).toMatch(/\*\*Uncommitted work:\*\* unknown/);
  });

  it("known booleans render as literal true/false (never yes/no)", () => {
    const out = renderStopReport(
      baseInput({ artifact: { worktree: ".wt/u1", branch: "sparra/u1", committed: true, uncommitted: false } }),
    );
    expect(out).toMatch(/\*\*Committed:\*\* true/);
    expect(out).toMatch(/\*\*Uncommitted work:\*\* false/);
    expect(out).not.toContain("Committed:** yes");
    expect(out).not.toContain("Committed:** no");
  });

  it("a present worktree with NO branch still renders branch explicitly as unknown", () => {
    const out = renderStopReport(
      baseInput({ artifact: { worktree: ".wt/u1", committed: false, uncommitted: false } }),
    );
    expect(out).toMatch(/\*\*Worktree:\*\* `\.wt\/u1`/);
    expect(out).toMatch(/\*\*Branch:\*\* unknown/); // branch missing → explicit, not omitted
    expect(out).toMatch(/\*\*Committed:\*\* false/);
    expect(out).toMatch(/\*\*Uncommitted work:\*\* false/);
  });

  it("does not emit thousands separators that would break a raw-number grep", () => {
    expect(renderStopReport(baseInput({ tokensUsed: 120000 }))).not.toContain("120,000");
  });
});

// ─────────────────────────── best-effort writer (assertions 8/14 core) ───────────────────────────

describe("writeStopReport — best-effort", () => {
  it("returns { written:false } and warns (never throws) on a write failure; no false claim", async () => {
    const warns: string[] = [];
    const res = await writeStopReport({
      filePath: "/nope/x.md",
      input: baseInput(),
      warn: (m) => warns.push(m),
      writeFile: async () => {
        throw new Error("disk full");
      },
    });
    expect(res.written).toBe(false);
    expect(res.path).toBeUndefined();
    expect(warns.join("\n")).toMatch(/NOT written/);
    expect(warns.join("\n")).toContain("disk full");
  });

  it("writes on success and returns the concrete path", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-stop-w-"));
    try {
      const fp = path.join(dir, "sub", "x.stop.md");
      const res = await writeStopReport({ filePath: fp, input: baseInput() });
      expect(res.written).toBe(true);
      expect(res.path).toBe(fp);
      expect(fs.readFileSync(fp, "utf8")).toContain("budget_exceeded");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ───────────────────────────────── build wiring (2–8) ─────────────────────────────────

function makeVerdict(pass: boolean, over: Partial<Verdict> = {}): Verdict {
  return {
    assertions: [],
    scores: { design: 80, originality: 80, craft: 80, functionality: 80 },
    weightedTotal: pass ? 90 : 30,
    verdict: pass ? "pass" : "fail",
    blocking: pass ? [] : ["something is wrong"],
    notes: "n",
    ...over,
  };
}
function genOut(over: Partial<GenerateOutput> = {}): GenerateOutput {
  return { report: "", deviations: [], sessionId: "g", hitMaxTurns: false, hitBudget: false, costUsd: 0.001, tokens: 100, ...over };
}
function evalOut(verdict: Verdict, over: Partial<EvalOutput> = {}): EvalOutput {
  return { verdict, raw: "", sessionId: "e", costUsd: 0.001, tokens: 100, ...over };
}

async function makeBuildCtx(buildOver: Partial<SparraConfig["build"]> = {}): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-stop-build-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  fs.writeFileSync(paths.frozenPlan, "# Plan\nBuild.\n");
  const store = StateStore.create(paths, "greenfield");
  store.data.phase = "frozen";
  const config = defaultConfig();
  config.build = { ...config.build, ...buildOver };
  return { ctx: { root: dir, paths, config, store }, dir };
}
function buildBaseDeps(): Partial<BuildDeps> {
  return {
    ensureAutoProbed: async () => {},
    negotiateContract: async () => ({ text: "contract", agreed: true, tracesUsed: 0 }),
    recordDeviations: async () => ({ changelog: 0, proposals: 0 }),
    reconcilePlan: async () => {},
  };
}
const oneItem: WorkItem[] = [{ id: "item-001", title: "first", summary: "", dependsOn: [], rationale: "" }];

function readBuildReport(ctx: Ctx): string {
  const runId = ctx.store.data.build.runId!;
  const fp = ctx.paths.stopReportFile(runId, "item-001");
  return fs.readFileSync(fp, "utf8");
}
function buildReportExists(ctx: Ctx, itemId = "item-001"): boolean {
  const runId = ctx.store.data.build.runId!;
  return fs.existsSync(ctx.paths.stopReportFile(runId, itemId));
}

describe("cmdBuild stop report — budget path (assertion 2)", () => {
  it("writes a budget_exceeded report with cap name+value, spend, best round, artifact, verdict items", async () => {
    const { ctx, dir } = await makeBuildCtx({ maxBudgetUsdPerItem: 0.01, maxRoundsPerItem: 6 });
    try {
      const failV = makeVerdict(false, {
        weightedTotal: 42,
        blocking: ["CLI exits 2 on --json"],
        assertions: [{ id: 4, pass: false, evidence: "expected 5, got 3" }],
      });
      const deps: Partial<BuildDeps> = {
        ...buildBaseDeps(),
        decompose: async () => oneItem,
        generateItem: async () => genOut(),
        // Cross the cap DURING evaluate, so a verdict exists when the halt fires.
        evaluateItem: async () => evalOut(failV, { costUsd: 5 }),
      };
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      expect(ctx.store.data.build.items["item-001"]!.status).toBe("budget_exceeded");
      const r = readBuildReport(ctx);
      expect(r).toContain("budget_exceeded");
      expect(r).toContain("maxBudgetUsdPerItem"); // cap NAME
      expect(r).toMatch(/maxBudgetUsdPerItem \$0\.01/); // configured VALUE
      // Exact accumulated spend (independently: gen 100 tok + eval 100 tok = 200; read off state, not
      // hard-coded to a magic literal — but asserted present verbatim in the report).
      const st = ctx.store.data.build.items["item-001"]!;
      expect(st.tokensUsed).toBe(200);
      expect(r).toContain("200 tokens");
      expect(r).toMatch(/Spend:\*\* \$5\.001 \/ 200 tokens/); // gen 0.001 + eval 5.000
      // Artifact facts EXPLICIT: committed known-false; uncommitted unknown (git status not run);
      // in-place build → worktree in-place, branch unknown.
      expect(r).toMatch(/Committed:\*\* false/);
      expect(r).toMatch(/Uncommitted work:\*\* unknown/);
      expect(r).toMatch(/\*\*Worktree:\*\* in-place \(no isolated worktree\)/);
      expect(r).toMatch(/\*\*Branch:\*\* unknown/);
      expect(r).toContain("#4");
      expect(r).toContain("expected 5, got 3");
      expect(r).toContain("CLI exits 2 on --json");
      expect(r).toContain(".verdict.md"); // pointer to the most recent verdict
      expect(r).toMatch(/Best score:\*\* 42 \(round 1\)/);
      expect(r).toMatch(/Rounds used:\*\* 1/);
      expect(r).toMatch(/Pivots used:\*\* 0/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cmdBuild stop report — best-round non-degenerate (assertion 3)", () => {
  it("names the EARLIER higher-scoring round, not the terminal one", async () => {
    const { ctx, dir } = await makeBuildCtx({ maxRoundsPerItem: 2, maxBudgetUsdPerItem: 0 });
    try {
      let round = 0;
      const deps: Partial<BuildDeps> = {
        ...buildBaseDeps(),
        decompose: async () => oneItem,
        generateItem: async () => genOut(),
        evaluateItem: async () => {
          round += 1;
          // r1 = 71.5 (higher), terminal r2 = 55 — both FAIL (below pass threshold).
          return evalOut(makeVerdict(false, { weightedTotal: round === 1 ? 71.5 : 55 }));
        },
      };
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      expect(ctx.store.data.build.items["item-001"]!.status).toBe("failed");
      const r = readBuildReport(ctx);
      expect(r).toMatch(/Best score:\*\* 71\.5 \(round 1\)/);
      expect(r).not.toMatch(/Best score:\*\* 55/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cmdBuild stop report — latest-verdict non-degenerate (assertion 4)", () => {
  it("carries r2's items + r2 verdict path, not r1's stale content", async () => {
    const { ctx, dir } = await makeBuildCtx({ maxRoundsPerItem: 2, maxBudgetUsdPerItem: 0 });
    try {
      let round = 0;
      const deps: Partial<BuildDeps> = {
        ...buildBaseDeps(),
        decompose: async () => oneItem,
        generateItem: async () => genOut(),
        evaluateItem: async () => {
          round += 1;
          return evalOut(
            makeVerdict(false, {
              weightedTotal: 40,
              blocking: round === 1 ? ["STALE-R1-BLOCK"] : ["FRESH-R2-BLOCK"],
              assertions:
                round === 1
                  ? [{ id: 1, pass: false, evidence: "R1-EVIDENCE" }]
                  : [{ id: 2, pass: false, evidence: "R2-EVIDENCE" }],
            }),
          );
        },
      };
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      const r = readBuildReport(ctx);
      expect(r).toContain("FRESH-R2-BLOCK");
      expect(r).toContain("R2-EVIDENCE");
      expect(r).toContain(".r2.verdict.md");
      expect(r).not.toContain("STALE-R1-BLOCK");
      expect(r).not.toContain("R1-EVIDENCE");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cmdBuild stop report — rounds-exhausted failed (assertion 5)", () => {
  it("names rounds exhausted + maxRoundsPerItem (NOT a budget reason)", async () => {
    const { ctx, dir } = await makeBuildCtx({ maxRoundsPerItem: 2, maxBudgetUsdPerItem: 0 });
    try {
      const deps: Partial<BuildDeps> = {
        ...buildBaseDeps(),
        decompose: async () => oneItem,
        generateItem: async () => genOut(),
        evaluateItem: async () => evalOut(makeVerdict(false)),
      };
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      expect(ctx.store.data.build.items["item-001"]!.status).toBe("failed");
      const r = readBuildReport(ctx);
      expect(r).toContain("maxRoundsPerItem");
      expect(r).toMatch(/Outcome:\*\* failed/);
      expect(r).not.toContain("budget_exceeded");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocked/inconclusive: report names the BLOCKED exercise reason, not a behavioral fail", async () => {
    const { ctx, dir } = await makeBuildCtx({ maxRoundsPerItem: 2, maxBudgetUsdPerItem: 0 });
    try {
      const blockedV = makeVerdict(false, {
        exerciseStatus: "blocked",
        blocking: ["sandbox denied listen(2)"],
        assertions: [{ id: 9, pass: false, evidence: "could not exercise" }],
      });
      const deps: Partial<BuildDeps> = {
        ...buildBaseDeps(),
        decompose: async () => oneItem,
        generateItem: async () => genOut(),
        evaluateItem: async () => evalOut(blockedV),
      };
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      expect(ctx.store.data.build.items["item-001"]!.status).toBe("failed"); // terminal status
      const r = readBuildReport(ctx);
      expect(r).toMatch(/Outcome:\*\* inconclusive/);
      expect(r).toMatch(/BLOCKED/i);
      expect(r).toContain("maxRoundsPerItem"); // never verified within the round cap
      expect(r).not.toContain("budget_exceeded");
      // Latest verdict's redacted items still surface.
      expect(r).toContain("sandbox denied listen(2)");
      expect(r).toContain("#9");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("interactive human-abandoned: report names the human abandon reason", async () => {
    const { ctx, dir } = await makeBuildCtx({ maxRoundsPerItem: 6, maxBudgetUsdPerItem: 0 });
    try {
      const deps: Partial<BuildDeps> = {
        ...buildBaseDeps(),
        decompose: async () => oneItem,
        generateItem: async () => genOut(),
        evaluateItem: async () => evalOut(makeVerdict(false, { blocking: ["needs rethink"] })),
      };
      // Pause after round 1, then the human abandons on resume.
      await cmdBuild(ctx, { workspaceOverride: dir, step: ["round"] }, deps);
      const runId = ctx.store.data.build.runId!;
      const pd = pauseDir(ctx, runId, "item-001");
      fs.writeFileSync(path.join(pd, "decision.json"), JSON.stringify({ decision: "abandon", reason: "" }));
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      expect(ctx.store.data.build.items["item-001"]!.status).toBe("abandoned");
      const r = readBuildReport(ctx);
      expect(r).toMatch(/Outcome:\*\* abandoned/);
      expect(r).toMatch(/human abandoned/i);
      expect(r).not.toContain("budget_exceeded");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cmdBuild stop report — passed produces NO report (assertion 6)", () => {
  it("an accepted item writes no stop report file", async () => {
    const { ctx, dir } = await makeBuildCtx({ maxRoundsPerItem: 2 });
    try {
      const deps: Partial<BuildDeps> = {
        ...buildBaseDeps(),
        decompose: async () => oneItem,
        generateItem: async () => genOut(),
        evaluateItem: async () => evalOut(makeVerdict(true)),
      };
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
      expect(buildReportExists(ctx)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cmdBuild stop report — holdout canary (assertion 7)", () => {
  it("report carries redacted blocking, never the raw-output canary", async () => {
    const { ctx, dir } = await makeBuildCtx({ maxBudgetUsdPerItem: 0.01, maxRoundsPerItem: 6 });
    try {
      const canary = "HOLDOUT-CANARY-XYZ";
      const deps: Partial<BuildDeps> = {
        ...buildBaseDeps(),
        decompose: async () => oneItem,
        generateItem: async () => genOut(),
        // raw evaluator output carries the canary; the REDACTED blocking differs. Cross the cap
        // during evaluate so the verdict is captured into the report.
        evaluateItem: async () =>
          evalOut(makeVerdict(false, { blocking: ["redacted safe blocker"] }), { raw: `leak ${canary}`, costUsd: 5 }),
      };
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      const r = readBuildReport(ctx);
      expect(r).toContain("redacted safe blocker");
      expect(r).not.toContain(canary);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cmdBuild stop report — best-effort truthful (assertion 8)", () => {
  it("a write failure leaves the outcome intact, warns FAILED, never claims the report exists", async () => {
    const { ctx, dir } = await makeBuildCtx({ maxBudgetUsdPerItem: 0.01, maxRoundsPerItem: 6 });
    const warns: string[] = [];
    try {
      const deps: Partial<BuildDeps> = {
        ...buildBaseDeps(),
        decompose: async () => oneItem,
        generateItem: async () => genOut({ costUsd: 5 }),
        evaluateItem: async () => evalOut(makeVerdict(false)),
        // Force the underlying fs write to throw — the real best-effort writer must catch + warn.
        writeStopReport: (opts) =>
          writeStopReport({
            ...opts,
            warn: (m) => warns.push(m),
            writeFile: async () => {
              throw new Error("injected disk failure");
            },
          }),
      };
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
      expect(ctx.store.data.build.items["item-001"]!.status).toBe("budget_exceeded");
      expect(buildReportExists(ctx)).toBe(false);
      expect(warns.join("\n")).toMatch(/NOT written/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ─────────────────────────── UN-RUN payload filter (assertion 12 direct) ───────────────────────────

describe("buildRunRolePayload — excludes UN-RUN ids from failedAssertions (assertion 12)", () => {
  it("keeps genuine failures, drops un-run ids", () => {
    const r: RoleRunResult = {
      ok: true,
      roleKind: "evaluator",
      backend: "stub",
      model: "m",
      resultText: "",
      traceDir: "",
      sessionId: "s",
      costUsd: 0,
      tokens: 0,
      errors: [],
      verdict: {
        assertions: [
          { id: 4, pass: false, evidence: "genuine fail" },
          { id: 7, pass: false, evidence: "unrun evidence" },
        ],
        unrunAssertionIds: [7],
        scores: { design: 1, originality: 1, craft: 1, functionality: 1 },
        weightedTotal: 10,
        verdict: "fail",
        blocking: [],
        notes: "",
      },
    };
    const payload = buildRunRolePayload(r, 75);
    const ids = (payload.failedAssertions ?? []).map((a) => a.id);
    expect(ids).toContain(4);
    expect(ids).not.toContain(7);
    expect(JSON.stringify(payload.failedAssertions)).not.toContain("unrun evidence");
  });
});

// ─────────────────────────── sparra status surfacing (assertion 15) ───────────────────────────

/** Capture stdout+stderr with the phase logger un-silenced (it's gated on VITEST). */
function captureStdout() {
  const prior = process.env.SPARRA_LOG_IN_TESTS;
  process.env.SPARRA_LOG_IN_TESTS = "1";
  let buf = "";
  const sink = (chunk: string | Uint8Array) => {
    buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    return true;
  };
  const o = vi.spyOn(process.stdout, "write").mockImplementation(sink as typeof process.stdout.write);
  const e = vi.spyOn(process.stderr, "write").mockImplementation(sink as typeof process.stderr.write);
  return {
    text: () => buf,
    restore: () => {
      o.mockRestore();
      e.mockRestore();
      if (prior === undefined) delete process.env.SPARRA_LOG_IN_TESTS;
      else process.env.SPARRA_LOG_IN_TESTS = prior;
    },
  };
}

/** Run a conduct reporting command with stdout+stderr captured + the resulting exit code. */
async function captureConduct(fn: () => Promise<void>): Promise<{ out: string; exit: number }> {
  const prior = process.exitCode;
  process.exitCode = 0;
  const cap = captureStdout();
  try {
    await fn();
  } finally {
    cap.restore();
  }
  const exit = typeof process.exitCode === "number" ? process.exitCode : 0;
  process.exitCode = prior;
  return { out: cap.text(), exit };
}

describe("sparra status stop-report surfacing (assertion 15)", () => {
  it("prints the concrete stop-report path for a non-pass item that has a report", async () => {
    const { ctx, dir } = await makeBuildCtx();
    try {
      const runId = "build-20260725-abc";
      ctx.store.data.build.runId = runId;
      ctx.store.data.build.items["item-001"] = {
        status: "budget_exceeded",
        round: 2,
        pivots: 1,
        criterionFailStreak: {},
        lastScore: 42,
      };
      const reportPath = ctx.paths.stopReportFile(runId, "item-001");
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      fs.writeFileSync(reportPath, renderStopReport(baseInput({ id: "item-001" })));

      const cap = captureStdout();
      try {
        cmdStatus(ctx);
      } finally {
        cap.restore();
      }
      const out = cap.text();
      expect(out).toContain("stop report:");
      expect(out).toContain(path.relative(ctx.root, reportPath));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders without error or a spurious marker when a non-pass item has NO report (older run)", async () => {
    const { ctx, dir } = await makeBuildCtx();
    try {
      ctx.store.data.build.runId = "build-old-run";
      ctx.store.data.build.items["item-001"] = {
        status: "failed",
        round: 3,
        pivots: 0,
        criterionFailStreak: {},
      };
      // No report file written for this run/item.
      const cap = captureStdout();
      let threw = false;
      try {
        cmdStatus(ctx);
      } catch {
        threw = true;
      } finally {
        cap.restore();
      }
      expect(threw).toBe(false);
      expect(cap.text()).not.toContain("stop report:");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
