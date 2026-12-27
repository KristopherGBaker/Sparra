import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cmdBuild, type BuildDeps } from "../src/phases/build.ts";
import { decompose } from "../src/build/decompose.ts";
import { evaluateItem, type EvalOutput } from "../src/build/evaluate.ts";
import { generateItem, type GenerateOutput } from "../src/build/generate.ts";
import { reviewItem, type ReviewOutput } from "../src/build/review.ts";
import { negotiateContract } from "../src/build/contract.ts";
import { reconcilePlan } from "../src/build/reconcile.ts";
import { commitItem } from "../src/build/commit.ts";
import { runRole } from "../src/build/roleRun.ts";
import { buildRunRolePayload } from "../src/mcp/runRoleServer.ts";
import { toParentSummary } from "../conductors/core/summary.ts";
import { readAttemptLedger, buildAttemptLedgerPath } from "../src/build/attemptLedger.ts";
import { registerBackend, type AgentResult, type SessionNotStarted } from "../src/sdk/backend.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig, type SparraConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { IntegrityDeps } from "../src/build/integrity.ts";
import type { WorkItem, Verdict } from "../src/build/types.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";
import { createCodexBackend, limitFromErrors, markEmptyCompletion } from "../src/sdk/backends/codex.ts";
import { fakeCodexMcpDeps } from "./helpers/codexMcpFake.ts";

// The Codex SDK fails to import here, exactly as when it is not installed (no model, no CLI).
vi.mock("@openai/codex-sdk", () => {
  throw new Error("Cannot find package '@openai/codex-sdk'");
});

// The backend's own error line. Carries ENOENT so the role-run path proves the never-started check
// runs BEFORE the launch-ENOENT check (which would misreport it as a missing workspace).
const REASON = "Codex MCP isolation: could not spawn the codex CLI (ENOENT); the session was not started.";
const SNS: SessionNotStarted = { kind: "mcp_isolation", reason: REASON };

const ITEM: WorkItem = { id: "item-001", title: "only", summary: "s", dependsOn: [], rationale: "" };

/** A RunResult exactly as the Codex backend returns a pre-spend refusal. */
function refused(): RunResult {
  return {
    ok: false, subtype: "error_mcp_isolation", resultText: "", sessionId: "", costUsd: 0, tokens: 0, numTurns: 0,
    hitMaxTurns: false, hitBudget: false, errors: [REASON], tracePath: "", sessionNotStarted: { ...SNS },
  };
}
function ran(resultText: string, numTurns = 1): RunResult {
  return { ok: true, subtype: "success", resultText, sessionId: "s1", costUsd: 0, tokens: 5, numTurns, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "" };
}
/** A recording fake session answering from `answer`. */
function sessions(answer: (p: RunSessionParams, n: number) => RunResult) {
  const calls: RunSessionParams[] = [];
  const fn = async (p: RunSessionParams): Promise<RunResult> => {
    calls.push(p);
    return answer(p, calls.length);
  };
  return { calls, fn };
}

const cleanIntegrityDeps: IntegrityDeps = { listArtifactFiles: () => [], readFile: () => null, writeFile: () => {}, removeFile: () => {} };

async function makeCtx(buildOver: Partial<SparraConfig["build"]> = {}): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-sns-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  fs.writeFileSync(paths.frozenPlan, "# Plan\nBuild some things.\n");
  const store = StateStore.create(paths, "greenfield");
  store.data.phase = "frozen";
  const config = defaultConfig();
  config.build = { ...config.build, ...buildOver };
  return { ctx: { root: dir, paths, config, store }, dir };
}

function captureStdout() {
  const prior = process.env.SPARRA_LOG_IN_TESTS;
  process.env.SPARRA_LOG_IN_TESTS = "1";
  let buf = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    return true;
  });
  return {
    text: () => buf,
    reasonLines: () => buf.split("\n").filter((l) => l.includes(REASON)),
    restore: () => {
      spy.mockRestore();
      if (prior === undefined) delete process.env.SPARRA_LOG_IN_TESTS;
      else process.env.SPARRA_LOG_IN_TESTS = prior;
    },
  };
}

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
const genOut = (over: Partial<GenerateOutput> = {}): GenerateOutput => ({ report: "r", deviations: [], sessionId: "g", hitMaxTurns: false, hitBudget: false, costUsd: 0, tokens: 1, ...over });
const evalOut = (pass: boolean, over: Partial<EvalOutput> = {}): EvalOutput => ({ verdict: makeVerdict(pass), raw: "", sessionId: "e", costUsd: 0, tokens: 1, ...over });
const refusedEval = (): EvalOutput => ({ ...evalOut(false), sessionNotStarted: { ...SNS } });

function baseDeps(): Partial<BuildDeps> {
  return {
    ensureAutoProbed: async () => {},
    negotiateContract: async () => ({ text: "contract", agreed: true, tracesUsed: 0 }),
    recordDeviations: async () => ({ changelog: 0, proposals: 0 }),
    reconcilePlan: async () => {},
    decompose: async () => [ITEM],
  };
}
const ledgerOf = (ctx: Ctx) => readAttemptLedger(buildAttemptLedgerPath(ctx.paths, ctx.store.data.build.runId!, ITEM.id));

describe("Codex SDK import failure (assertion 3)", () => {
  it("is error_backend_unavailable with a backend_unavailable signal and no limit; no listing runs", async () => {
    const deps = fakeCodexMcpDeps();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-sns-codex-"));
    const r = await createCodexBackend(deps).runTask({ role: "evaluator", prompt: "p", systemPrompt: "s", model: "m", cwd: dir, traceDir: dir, traceSeq: 1, echoActivity: false });
    expect(r.subtype).toBe("error_backend_unavailable");
    expect(r.sessionNotStarted).toEqual({ kind: "backend_unavailable", reason: r.errors[0] });
    expect(r.limitHit).toBeUndefined();
    expect(deps.calls).toHaveLength(0);
    expect(limitFromErrors(r.errors)).toBeUndefined();
    const stamped = { ...r, ok: true, errors: [...r.errors] };
    markEmptyCompletion(stamped); // never stamps a limit/empty marker beside the signal
    expect(stamped.limitHit).toBeUndefined();
    expect(stamped.emptyCompletion).toBeUndefined();
    expect(limitFromErrors([REASON])).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("evaluateItem / generateItem / reviewItem on a session that never started", () => {
  it("evaluateItem: one request, no verdict file, signal carried (assertion 7)", async () => {
    const { ctx, dir } = await makeCtx();
    const s = sessions(() => refused());
    const out = await evaluateItem({
      ctx, item: ITEM, contractText: "c", workspaceDir: dir, round: 1, runId: "run-1",
      traceDir: path.join(dir, "trace"), traceSeq: 1, runSessionFn: s.fn, integrityDeps: cleanIntegrityDeps,
    });
    expect(s.calls).toHaveLength(1); // no JSON re-ask, no idle retry
    expect(fs.existsSync(ctx.paths.verdictFile(ITEM.id, 1, "run-1"))).toBe(false);
    expect(out.sessionNotStarted).toEqual(SNS);
    expect(out.limitHit).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("contrast: a judge that RAN (numTurns>=1) with unparseable text still gets today's forced FAIL + file", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.build.jsonReask = false;
    const out = await evaluateItem({
      ctx, item: ITEM, contractText: "c", workspaceDir: dir, round: 1, runId: "run-1",
      traceDir: path.join(dir, "trace"), traceSeq: 1, runSessionFn: async () => ran("no verdict here", 2), integrityDeps: cleanIntegrityDeps,
    });
    expect(out.sessionNotStarted).toBeUndefined();
    expect(out.verdict.verdict).toBe("fail");
    expect(fs.existsSync(ctx.paths.verdictFile(ITEM.id, 1, "run-1"))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("generateItem: one request (no report re-ask), signal carried (assertion 8)", async () => {
    const { ctx, dir } = await makeCtx();
    const s = sessions(() => refused());
    const out = await generateItem({ ctx, item: ITEM, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1, runSessionFn: s.fn, changedFilesFn: () => [] });
    expect(s.calls).toHaveLength(1);
    expect(out.sessionNotStarted).toEqual(SNS);
    expect(out.limitHit).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reviewItem: no review file (never a 'findings: 0' clean review), signal carried", async () => {
    const { ctx, dir } = await makeCtx();
    const out = await reviewItem({ ctx, item: ITEM, contractText: "c", workspaceDir: dir, round: 1, traceDir: dir, traceSeq: 1, runSessionFn: async () => refused() });
    expect(out.sessionNotStarted).toEqual(SNS);
    expect(fs.existsSync(ctx.paths.reviewFile(ITEM.id, 1))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("build loop — a never-started session gives the round back and stops resumably", () => {
  it("refused generator: no evaluate, round given back, no ledger/failed round/pivot, one warning; a re-run passes (assertion 9)", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 4 });
    let refuse = true;
    let evalCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      generateItem: async () => (refuse ? genOut({ sessionNotStarted: { ...SNS }, sessionId: "" }) : genOut()),
      evaluateItem: async () => {
        evalCalls++;
        return evalOut(true);
      },
    };
    const out = captureStdout();
    try {
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    } finally {
      out.restore();
    }
    const st = ctx.store.data.build.items[ITEM.id]!;
    expect(evalCalls).toBe(0);
    expect(st.round).toBe(0);
    expect(ledgerOf(ctx)).toEqual([]);
    expect(st.failedRounds ?? 0).toBe(0);
    expect(st.pivots ?? 0).toBe(0);
    expect(["passed", "failed"]).not.toContain(st.status);
    expect(ctx.store.data.phase).not.toBe("done");
    expect(out.reasonLines()).toHaveLength(1);
    // The pause banner names the real cause, never a provider limit.
    expect(out.text()).toContain("BUILD PAUSED — a session could not start");
    expect(out.text()).not.toContain("provider limit");

    refuse = false;
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(ctx.store.data.build.items[ITEM.id]!.status).toBe("passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refused primary evaluator: no score/snapshot/failed round/pivot even with the pivot streak primed (assertion 10)", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 6 });
    ctx.config.pivot.N = 2; // round 1's low craft primes the streak one short of a pivot
    let evalCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      generateItem: async () => genOut(),
      evaluateItem: async () => (++evalCalls === 1 ? evalOut(false, { verdict: makeVerdict(false, { craft: 10 }) }) : refusedEval()),
    };
    const out = captureStdout();
    try {
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    } finally {
      out.restore();
    }
    const st = ctx.store.data.build.items[ITEM.id]!;
    expect(evalCalls).toBe(2);
    expect(st.round).toBe(1); // round 2 given back
    expect(st.failedRounds ?? 0).toBe(1); // only round 1 counted
    expect(st.pivots ?? 0).toBe(0);
    expect(st.lastScore).toBe(30); // round 1's score, not the placeholder 0
    expect(st.bestRound).toBe(1);
    expect(Object.values(st.criterionFailStreak ?? {}).every((n) => n <= 1)).toBe(true);
    expect(ledgerOf(ctx).map((r) => r.round)).toEqual([1]);
    expect(st.status).not.toBe("failed");
    expect(out.reasonLines()).toHaveLength(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refused second opinion: no demote, no accept, round given back, one warning (assertion 11)", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 3 });
    ctx.config.evaluator.secondOpinion.enabled = true;
    ctx.config.roles.evaluatorSecond = { backend: "codex", model: "gpt-5.5" };
    let reconciled = 0;
    let committed = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      generateItem: async () => genOut(),
      evaluateItem: async (a) => (a.role?.model === "gpt-5.5" ? refusedEval() : evalOut(true)),
      reconcilePlan: async () => {
        reconciled++;
      },
      commitItem: async () => {
        committed++;
        return { ok: true, commits: 1 };
      },
    };
    const out = captureStdout();
    try {
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    } finally {
      out.restore();
    }
    const st = ctx.store.data.build.items[ITEM.id]!;
    expect(st.status).not.toBe("passed");
    expect(reconciled).toBe(0);
    expect(committed).toBe(0);
    expect(st.failedRounds ?? 0).toBe(0);
    expect(ledgerOf(ctx).filter((r) => r.decision === "continue-patch")).toEqual([]);
    expect(st.round).toBe(0);
    expect(out.reasonLines()).toHaveLength(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refused reviewer (real reviewItem): no accept, no failed round, no 'findings: **0**' file (assertion 12)", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 3 });
    ctx.config.review.enabled = true;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      generateItem: async () => genOut(),
      evaluateItem: async () => evalOut(true),
      reviewItem: (a) => reviewItem({ ...a, runSessionFn: async () => refused() }),
    };
    const out = captureStdout();
    try {
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    } finally {
      out.restore();
    }
    const st = ctx.store.data.build.items[ITEM.id]!;
    expect(st.status).not.toBe("passed");
    expect(st.failedRounds ?? 0).toBe(0);
    expect(st.round).toBe(0);
    const reviewFile = ctx.paths.reviewFile(ITEM.id, 1);
    expect(fs.existsSync(reviewFile) ? fs.readFileSync(reviewFile, "utf8") : "").not.toMatch(/findings: \*\*0\*\*/);
    expect(out.reasonLines()).toHaveLength(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("contrast: a reviewer result WITHOUT the signal and no findings still accepts (clean review)", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 2 });
    ctx.config.review.enabled = true;
    const clean: ReviewOutput = { findings: [], blocking: [], advisory: [], raw: "", sessionId: "rv", costUsd: 0, tokens: 1 };
    await cmdBuild(ctx, { workspaceOverride: dir }, { ...baseDeps(), generateItem: async () => genOut(), evaluateItem: async () => evalOut(true), reviewItem: async () => clean });
    expect(ctx.store.data.build.items[ITEM.id]!.status).toBe("passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("contract negotiation on a never-started session (assertion 13)", () => {
  const PROPOSAL = "## Item\nA thing.\n## Assertions\n1. works";

  it("refused contract-generator in round 1: no further requests, not agreed, no AGREED section", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.contract.maxNegotiationRounds = 3;
    const s = sessions(() => refused());
    const res = await negotiateContract(ctx, ITEM, dir, 1, "", dir, s.fn);
    expect(s.calls.map((c) => c.role)).toEqual(["contract-generator"]);
    expect(res.agreed).toBe(false);
    expect(res.sessionNotStarted).toEqual(SNS);
    expect(fs.readFileSync(ctx.paths.contractFile(ITEM.id), "utf8")).not.toContain("## AGREED CONTRACT");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refused contract-evaluator in round 2: no further requests, not agreed, no AGREED section", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.contract.maxNegotiationRounds = 3;
    const s = sessions((p, n) => (p.role === "contract-generator" ? ran(PROPOSAL) : n === 2 ? ran("Not yet: assertion 1 is vague.") : refused()));
    const res = await negotiateContract(ctx, ITEM, dir, 1, "", dir, s.fn);
    expect(s.calls.map((c) => c.role)).toEqual(["contract-generator", "contract-evaluator", "contract-generator", "contract-evaluator"]);
    expect(res.agreed).toBe(false);
    expect(res.sessionNotStarted).toEqual(SNS);
    expect(fs.readFileSync(ctx.paths.contractFile(ITEM.id), "utf8")).not.toContain("## AGREED CONTRACT");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("build loop: no generation, one warning, and a re-run renegotiates instead of reusing", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 2 });
    ctx.config.contract.maxNegotiationRounds = 2;
    let refuse = true;
    const roles: string[] = [];
    const fn = async (p: RunSessionParams): Promise<RunResult> => {
      roles.push(p.role);
      if (refuse) return refused();
      return p.role === "contract-generator" ? ran(PROPOSAL) : ran("Looks solid.\nCONTRACT: AGREED");
    };
    let genCalls = 0;
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      negotiateContract: (c, it, td, seq, pl, ws) => negotiateContract(c, it, td, seq, pl, ws, fn, async (_cwd, command) => ({ ran: true, command, exitCode: 0, stdout: "", stderr: "", timedOut: false })),
      generateItem: async () => {
        genCalls++;
        return genOut();
      },
      evaluateItem: async () => evalOut(true),
    };
    const out = captureStdout();
    try {
      await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    } finally {
      out.restore();
    }
    expect(genCalls).toBe(0);
    expect(out.reasonLines()).toHaveLength(1);
    expect(ctx.store.data.phase).not.toBe("done");

    refuse = false;
    roles.length = 0;
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(roles).toContain("contract-generator"); // renegotiated, not "already agreed — reusing"
    expect(genCalls).toBe(1);
    expect(ctx.store.data.build.items[ITEM.id]!.status).toBe("passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("decomposer on a never-started session (assertion 14)", () => {
  it("cmdBuild rejects naming the reason; phase is not done; no items.json", async () => {
    const { ctx, dir } = await makeCtx();
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: (c, td, force, ws) => decompose(c, td, force, ws, async () => refused()),
    };
    await expect(cmdBuild(ctx, { workspaceOverride: dir }, deps)).rejects.toThrow(REASON);
    expect(ctx.store.data.phase).toBe("build");
    expect(fs.existsSync(ctx.paths.workitemsFile)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("contrast: a decomposer that RAN but produced nothing parseable is still today's empty result", async () => {
    const { ctx, dir } = await makeCtx();
    expect(await decompose(ctx, dir, false, dir, async () => ran("no json"))).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("runCli(['build']) rejects with the same error (registered refusing backend, no model)", async () => {
    const id = "sns-refuser";
    registerBackend({
      id,
      capabilities: { resume: false, streaming: false, outputSchema: false, mcp: false, inProcessMcp: false, hooks: false, sandbox: false, skills: false, cost: "none" },
      runTask: async (): Promise<AgentResult> => refused(),
    });
    const { ctx, dir } = await makeCtx();
    ctx.store.data.autoSupported = false;
    await ctx.store.save();
    fs.writeFileSync(ctx.paths.config, `roles:\n  decomposer:\n    backend: ${id}\n    model: none\n`);
    const { runCli } = await import("../src/cli.ts");
    await expect(runCli(["build", "--root", dir])).rejects.toThrow(REASON);
    expect(fs.existsSync(ctx.paths.workitemsFile)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("reconciler and committer on a never-started session", () => {
  it("refused reconciler: reconciled unset, no commit/memory, one warning; a re-run finishes once (assertion 15)", async () => {
    const { ctx, dir } = await makeCtx({ maxRoundsPerItem: 2 });
    ctx.config.git.autoCommit = true;
    const two: WorkItem[] = [ITEM, { id: "item-002", title: "next", summary: "", dependsOn: [], rationale: "" }];
    let refuse = true;
    let commits = 0;
    const genItems: string[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      prepareWorkspace: () => ({ dir, branch: "sparra/test", note: "t" }),
      decompose: async () => two,
      generateItem: async (a) => {
        genItems.push(a.item.id);
        return genOut({ deviations: [{ summary: "d", rationale: "r", scope: "in-scope" }] });
      },
      evaluateItem: async () => evalOut(true),
      reconcilePlan: (c, it, dv, td, seq) => reconcilePlan(c, it, dv, td, seq, { runSessionFn: async () => (refuse ? refused() : ran("reconciled")) }),
      commitItem: async () => {
        commits++;
        return { ok: true, commits: 1 };
      },
    };
    const out = captureStdout();
    try {
      await cmdBuild(ctx, {}, deps);
    } finally {
      out.restore();
    }
    const st = ctx.store.data.build.items[ITEM.id]!;
    expect(st.acceptance?.reconciled).toBeUndefined();
    expect(commits).toBe(0);
    expect(fs.existsSync(ctx.paths.memory) ? fs.readFileSync(ctx.paths.memory, "utf8") : "").not.toContain(`${ITEM.id} · PASSED:`);
    expect(genItems).toEqual([ITEM.id]); // the next item never started
    expect(ctx.store.data.phase).toBe("build");
    expect(out.reasonLines()).toHaveLength(1);

    // Crash-recovery resume with a working reconciler: reconcile/commit/memory exactly once.
    refuse = false;
    await cmdBuild(ctx, {}, deps);
    const st2 = ctx.store.data.build.items[ITEM.id]!;
    expect(st2.acceptance?.reconciled).toBe(true);
    const memory = fs.readFileSync(ctx.paths.memory, "utf8");
    expect(memory.split(`${ITEM.id} · PASSED:`).length - 1).toBe(1);
    expect(commits).toBe(2); // item-001 once (on resume) + item-002 once
    expect(genItems).toEqual([ITEM.id, "item-002"]); // item-001 was not rebuilt
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refused committer: one template commit of the changed files with the Sparra-Item trailer (unchanged, assertion 16)", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.git.agentCommits = "agent";
    fs.writeFileSync(ctx.paths.contractFile(ITEM.id), "contract");
    const commitsMade: { files: string[]; message: string }[] = [];
    const res = await commitItem(ctx, {
      item: ITEM, deviations: [], runId: "run-1", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      runSessionFn: async () => refused(),
      git: {
        changedFiles: () => [path.join(dir, "a.ts"), path.join(dir, "b.ts")],
        workingDiff: () => "diff",
        commitPaths: (_ws: string, files: string[], message: string) => {
          commitsMade.push({ files, message });
          return { ok: true };
        },
      },
    } as never);
    expect(res.commits).toBe(1);
    expect(commitsMade).toHaveLength(1);
    expect(commitsMade[0]!.files).toEqual(["a.ts", "b.ts"]);
    expect(commitsMade[0]!.message).toContain("Sparra-Item: item-001");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("role-runs on a never-started session (assertions 17, 18)", () => {
  it("evaluator: ok:false + signal + reason in errors; no verdict/file/re-ask/fallback; ENOENT not hijacked", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.roles.evaluator = { backend: "claude", model: "opus", fallback: { backend: "codex", model: "gpt" } };
    const verdictsBefore = fs.existsSync(ctx.paths.verdicts) ? fs.readdirSync(ctx.paths.verdicts, { recursive: true }).length : 0;
    const s = sessions(() => refused());
    const r = await runRole({ ctx, roleKind: "evaluator", brief: "grade", runSessionFn: s.fn });
    expect(s.calls).toHaveLength(1);
    expect(r.ok).toBe(false);
    expect(r.sessionNotStarted).toEqual(SNS);
    expect(r.errors).toContain(REASON);
    expect(r.errors.join("\n")).not.toMatch(/workspace\/cwd did not exist/);
    expect(r.verdict).toBeUndefined();
    expect(r.verdictPath).toBeUndefined();
    expect(fs.existsSync(ctx.paths.verdicts) ? fs.readdirSync(ctx.paths.verdicts, { recursive: true }).length : 0).toBe(verdictsBefore);

    const p = buildRunRolePayload(r, 75);
    expect(p.ok).toBe(false);
    expect(p.sessionNotStarted).toEqual({ kind: "mcp_isolation", reason: REASON });
    expect(Object.keys(p.sessionNotStarted!).sort()).toEqual(["kind", "reason"]);
    expect(p).not.toHaveProperty("verdict");
    expect(p).not.toHaveProperty("verdictPath");
    expect(p.resultText).toBe("");
    expect(p.traceDir).toBeUndefined();
    const parent = toParentSummary(p) as Record<string, unknown>;
    expect(parent.sessionNotStarted).toEqual({ kind: "mcp_isolation", reason: REASON });
    expect(parent).not.toHaveProperty("resultText");
    expect(parent).not.toHaveProperty("traceDir");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("writer: no report re-ask and no fallback", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.roles.generator = { backend: "claude", model: "opus", fallback: { backend: "codex", model: "gpt" } };
    const s = sessions(() => refused());
    const r = await runRole({ ctx, roleKind: "generator", brief: "build", runSessionFn: s.fn });
    expect(s.calls).toHaveLength(1);
    expect(r.ok).toBe(false);
    expect(r.sessionNotStarted).toEqual(SNS);
    expect(buildRunRolePayload(r, 75).sessionNotStarted).toEqual(SNS);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("contract-evaluator: not agreed, no critique file; contract-generator leaves contractPath byte-identical", async () => {
    const { ctx, dir } = await makeCtx();
    const ce = await runRole({ ctx, roleKind: "contract-evaluator", contract: "- the thing works", runSessionFn: async () => refused() });
    expect(ce.critiquePath).toBeUndefined();
    expect(buildRunRolePayload(ce, 75).contractAgreed).toBe(false);
    const critiques = ctx.paths.critiques;
    expect(fs.existsSync(critiques) ? fs.readdirSync(critiques) : []).toEqual([]);

    const contractPath = path.join(dir, "contract.md");
    fs.writeFileSync(contractPath, "# Contract\n\n## Assertions\n1. PRIOR-DRAFT\n");
    const before = fs.readFileSync(contractPath);
    const cg = await runRole({ ctx, roleKind: "contract-generator", brief: "revise", contractPath, runSessionFn: async () => refused() });
    expect(cg.sessionNotStarted).toEqual(SNS);
    expect(fs.readFileSync(contractPath).equals(before)).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
