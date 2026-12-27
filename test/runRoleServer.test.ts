import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildRunRolePayload,
  createPromptDriftGate,
  createRunRoleHandler,
  handleRemoveUnitWorktree,
  handleRunRole,
  startRunRoleServer,
  toRunRoleRequest,
  type RunRolePayload,
} from "../src/mcp/runRoleServer.ts";
import { z } from "zod";
import { PARENT_SAFE_FIELDS, toParentSummary } from "../conductors/core/summary.ts";

// The MCP server class is replaced by a recorder so a test can read the REAL registered `run_role`
// input shape (it is an inline literal in `startRunRoleServer`). No transport is ever connected;
// every other test here uses the pure helpers / `handleRunRole`, which never touch McpServer.
const mcpTools = vi.hoisted(() => ({ shapes: new Map<string, unknown>() }));
vi.mock("@modelcontextprotocol/sdk/server/mcp.js", () => ({
  McpServer: class {
    tool(name: string, _desc: string, shape: unknown) {
      mcpTools.shapes.set(name, shape);
    }
    async connect() {}
  },
}));
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({ StdioServerTransport: class {} }));
import { Paths } from "../src/paths.ts";
import { defaultConfig } from "../src/config.ts";
import type { PromptState } from "../src/prompts.ts";
import { createStalenessCheck, STALENESS_TTL_MS } from "../src/runnerVersion.ts";
import type { Ctx } from "../src/context.ts";
import type { RoleRunResult } from "../src/build/roleRun.ts";
import { GATE_SLOT_POLL_MS, withGateSlot } from "../src/build/gateSlot.ts";
import { HEARTBEAT_INTERVAL_MS } from "../src/mcp/heartbeat.ts";
import { LEASE_REDACTED, registerLeaseSecret, resetTouchstoneForTests } from "../src/build/touchstoneLease.ts";


// The holdout-safe field split for the `run_role` MCP payload. The wall-critical invariant is that
// the EVALUATOR payload never carries `traceDir` (its trace is holdout-bearing), while every other
// role does (holdout-free by scope) so the conductor can tail it for live progress.

function baseResult(over: Partial<RoleRunResult>): RoleRunResult {
  return {
    ok: true,
    roleKind: "generator",
    backend: "claude",
    model: "opus",
    resultText: "did the thing",
    traceDir: "/proj/.sparra/traces/role-run-generator-x/",
    sessionId: "sess-1",
    costUsd: 0.12,
    tokens: 3400,
    errors: [],
    ...over,
  };
}

describe("buildRunRolePayload — sp-pool simulator fields", () => {
  const base = { roleKind: "evaluator", backend: "claude", model: "opus", sessionId: "", ok: false, costUsd: 0, tokens: 0, errors: ["e"] } as const;
  it("a held simulator rides both branches; an expired wait withholds the evaluator's trace and text", () => {
    const sim = { name: "iPhone 16e", udid: "U1", waitSeconds: 2 };
    const unavailable = { waitedSeconds: 1800, holders: [{ name: "iPhone 16e", udid: "U1", pid: 42 }] };
    const noVerdict = buildRunRolePayload({ ...base, roleKind: "generator", ok: true, resultText: "r", traceDir: "/t", simulator: sim } as unknown as RoleRunResult, 70);
    expect(noVerdict.simulator).toEqual(sim);
    const gone = buildRunRolePayload({ ...base, resultText: "partial", traceDir: "/t", simulatorUnavailable: unavailable } as unknown as RoleRunResult, 70);
    expect(gone.simulatorUnavailable).toEqual(unavailable);
    expect(gone.traceDir).toBeUndefined();
    expect(gone.resultText).toBe("");
    const verdict = { verdict: "fail", weightedTotal: 10, blocking: [], assertions: [], unrunAssertionIds: [] };
    const graded = buildRunRolePayload({ ...base, resultText: "", traceDir: "/t", verdict, verdictPath: "/v", simulator: sim } as unknown as RoleRunResult, 70);
    expect(graded.simulator).toEqual(sim);
    expect(graded).not.toHaveProperty("simulatorUnavailable");
  });
});

describe("buildRunRolePayload — contract agreement is three-state", () => {
  const critique = (text: string) =>
    buildRunRolePayload(baseResult({ roleKind: "contract-evaluator", resultText: text }), 75);

  it("reports a caveated agreement as AGREED, with the status and requirements alongside", () => {
    const p = critique("CONTRACT: AGREED WITH CAVEATS\n- pin the floor, not the version\n- verify green first\n");
    // The field failure: this came back `false`, so a conductor re-opened negotiation forever on a
    // contract the judge had accepted.
    expect(p.contractAgreed).toBe(true);
    expect(p.contractStatus).toBe("agreed-with-caveats");
    expect(p.caveats).toEqual(["pin the floor, not the version", "verify green first"]);
  });

  it("keeps plain agreement and rejection distinguishable, and omits caveats when there are none", () => {
    const agreed = critique("CONTRACT: AGREED");
    expect(agreed.contractAgreed).toBe(true);
    expect(agreed.contractStatus).toBe("agreed");
    expect(agreed).not.toHaveProperty("caveats");

    const rejected = critique("1. tighten assertion 3");
    expect(rejected.contractAgreed).toBe(false);
    expect(rejected.contractStatus).toBe("rejected");
  });

  it("rr-report: a marker closing a completed sentence is agreement (the field report's critique)", () => {
    const p = critique("I found no correctness-critical gap in revision 3. **CONTRACT: AGREED.**");
    expect(p.contractAgreed).toBe(true);
    expect(p.contractStatus).toBe("agreed");
    const c = critique("Looks solid. CONTRACT: AGREED WITH CAVEATS\n- keep #4\n");
    expect(c.contractStatus).toBe("agreed-with-caveats");
    expect(c.caveats).toEqual(["keep #4"]);
    for (const t of ["**CONTRACT: AGREED**", "> CONTRACT: AGREED."]) expect(critique(t).contractStatus).toBe("agreed");
    for (const t of ["I would write CONTRACT: AGREED if #3 were fixed.", "Not CONTRACT: AGREED.", "Do not emit: CONTRACT: AGREED.", "`CONTRACT: AGREED`", "> `CONTRACT: AGREED`."]) {
      expect(critique(t).contractAgreed).toBe(false);
    }
  });

  it("rr-report: contractMarkerWarning / reportMissing / awaitingUser / resumeHint ride the worker payload when set", () => {
    const hint = { resumeSessionId: "s-1", resumeBackend: "claude", cliArgs: ["--resume-session", "s-1", "--resume-backend", "claude"] };
    const p = buildRunRolePayload(
      baseResult({ roleKind: "contract-evaluator", resultText: "x", contractMarkerWarning: "Not CONTRACT: AGREED.", reportMissing: true, awaitingUser: true, resumeHint: hint }),
      75
    );
    expect(p).toMatchObject({ contractMarkerWarning: "Not CONTRACT: AGREED.", reportMissing: true, awaitingUser: true, resumeHint: hint });
    const bare = buildRunRolePayload(baseResult({}), 75);
    for (const k of ["contractMarkerWarning", "reportMissing", "awaitingUser", "resumeHint"]) expect(bare).not.toHaveProperty(k);
  });

  it("carries none of it for a non-contract role", () => {
    const p = buildRunRolePayload(baseResult({ roleKind: "generator", resultText: "CONTRACT: AGREED" }), 75);
    expect(p).not.toHaveProperty("contractAgreed");
    expect(p).not.toHaveProperty("contractStatus");
  });
});

describe("buildRunRolePayload — holdout-safe field split", () => {
  it("copies every canonical RoleRunResult field verbatim or accounts for its intentional transformation", () => {
    // Record<keyof ...> makes this fixture fail typecheck when RoleRunResult gains a field until
    // the canonical-envelope policy below is deliberately extended.
    const resultFields: Record<keyof RoleRunResult, true> = {
      ok: true, roleKind: true, backend: true, model: true, resultText: true, verdict: true,
      outPath: true, verdictPath: true, traceDir: true, sessionId: true, costUsd: true,
      tokens: true, errors: true, limitHit: true, noProgress: true, hitMaxTurns: true,
      emptyCompletion: true, filesChanged: true, hitBudget: true, unitWorktree: true,
      fallbackFrom: true, sameModelGrade: true, verifyGateWarning: true, remapCount: true,
      degraded: true, deniedInputs: true, critiquePath: true, wipGapWarning: true, endReason: true,
      authFailure: true, sessionCostUsd: true, sessionTokens: true, budgetExceeded: true,
      evidencePath: true, gatesObserved: true, evaluatorMode: true,
      reviewPath: true, generatorReportPath: true, reportPathSource: true, selfAgreementStripped: true,
      verifyLint: true, contractAgreement: true, idleTimeout: true,
      reportMissing: true, awaitingUser: true, contractMarkerWarning: true, resumeHint: true,
      configPath: true, workspaceConfigPath: true, priorCritiqueHint: true, verifyAllowRefused: true,
      scratchHome: true, guardedPathChanges: true, simulator: true, simulatorUnavailable: true,
      contractReadHash: true, contractDrift: true, sessionNotStarted: true,
    };
    const full = baseResult({
      roleKind: "evaluator", backend: "codex", model: "gpt-complete", resultText: "raw",
      verdict: { verdict: "fail", weightedTotal: 41, blocking: ["b"], assertions: [{ id: 7, pass: false }] } as any,
      outPath: "/out", verdictPath: "/verdict", traceDir: "/secret-trace", sessionId: "session",
      costUsd: 1.25, tokens: 987, errors: ["e"], limitHit: { backend: "claude" } as any,
      noProgress: true, hitMaxTurns: true, emptyCompletion: true, filesChanged: 4, hitBudget: true,
      unitWorktree: { name: "u", dir: "/u", branch: "sparra/u", created: true },
      fallbackFrom: { backend: "claude", model: "opus" }, sameModelGrade: true,
      verifyGateWarning: "run npm test", remapCount: 2,
      degraded: true, deniedInputs: [{ tool: "Read", target: "/p/.sparra/briefs/u.md", reason: "denied" }],
      critiquePath: "/p/.sparra/critiques/role-run-contract-evaluator-x.critique.md",
      wipGapWarning: "unit worktree \"u1\" was branched from HEAD…",
      endReason: { terminalReason: "completed", stopReason: "end_turn", permissionDenials: 2 },
      authFailure: { backend: "codex", model: "gpt-complete", hint: "run `codex logout && codex login`" },
      sessionCostUsd: 15.06, sessionTokens: 4321, budgetExceeded: true,
      evidencePath: "/p/.sparra/evidence/role-run-evaluator-x.evidence.json",
      gatesObserved: 3,
      evaluatorMode: { requested: "auto", effective: "evidence", reason: "r" },
      reviewPath: "/p/.sparra/reviews/role-run-reviewer-x.review.md",
      generatorReportPath: "/p/.sparra/gen-reports/role-run-generator-x.report.md",
      reportPathSource: "loop-ledger", selfAgreementStripped: true,
      verifyLint: [{ command: "npm test | tail", reason: "pipe" }],
      reportMissing: true, awaitingUser: true, contractMarkerWarning: "Not CONTRACT: AGREED.",
      resumeHint: { resumeSessionId: "session", resumeBackend: "codex", cliArgs: ["--resume-session", "session", "--resume-backend", "codex"] },
      configPath: "/p/.sparra/config.yaml", workspaceConfigPath: "/q/.sparra/config.yaml",
      priorCritiqueHint: { priorCritiquePaths: ["/p/.sparra/critiques/c1.critique.md"], note: "n" },
      verifyAllowRefused: [{ command: "cargo test", reason: "program not configured" }],
      scratchHome: { session: "isolated", gates: "isolated", backend: "codex" },
      guardedPathChanges: [{ path: "/home/u/.claude", change: "entries-changed", paths: ["/home/u/.claude/skills/x"] }],
      simulator: { name: "iPhone 16e", udid: "U-16E", waitSeconds: 3 },
      contractReadHash: "aaaaaaaaaaaa",
      contractDrift: { stage: "grade", contractPath: "/p/.sparra/contracts/u.contract.md", readHash: "aaaaaaaaaaaa", currentHash: "bbbbbbbbbbbb", hint: "h" },
    });
    const directWorkerFields = [
      "ok", "roleKind", "backend", "model", "resultText", "outPath", "traceDir", "sessionId",
      "costUsd", "tokens", "errors", "limitHit", "noProgress", "hitMaxTurns", "emptyCompletion",
      "filesChanged", "hitBudget", "unitWorktree", "fallbackFrom", "verifyGateWarning", "remapCount",
      "degraded", "deniedInputs", "critiquePath", "wipGapWarning", "endReason",
      "authFailure", "sessionCostUsd", "sessionTokens", "budgetExceeded",
      "reviewPath", "generatorReportPath", "selfAgreementStripped", "verifyLint",
      "reportMissing", "awaitingUser", "contractMarkerWarning", "resumeHint",
      "configPath", "workspaceConfigPath", "priorCritiqueHint", "verifyAllowRefused",
      "scratchHome", "guardedPathChanges", "simulator", "contractDrift",
    ] as const satisfies readonly (keyof RoleRunResult)[];
    const directEvaluatorFields = [
      "configPath", "workspaceConfigPath", "priorCritiqueHint", "verifyAllowRefused",
      "ok", "roleKind", "backend", "model", "outPath", "verdictPath", "sessionId", "costUsd",
      "tokens", "errors", "limitHit", "hitMaxTurns", "hitBudget", "fallbackFrom", "sameModelGrade",
      "remapCount", "degraded", "deniedInputs", "endReason",
      "authFailure", "sessionCostUsd", "sessionTokens", "budgetExceeded", "evidencePath", "gatesObserved", "evaluatorMode",
      "reportPathSource", "awaitingUser", "resumeHint", "scratchHome", "guardedPathChanges", "simulator", "contractDrift",
    ] as const satisfies readonly (keyof RoleRunResult)[];

    const workerResult = { ...full, roleKind: "generator" as const, verdict: undefined };
    const worker = buildRunRolePayload(workerResult, 75);
    const evaluator = buildRunRolePayload(full, 75);
    for (const key of directWorkerFields) expect(worker[key]).toBe(workerResult[key]);
    for (const key of directEvaluatorFields) expect(evaluator[key]).toBe(full[key]);
    expect(evaluator).toMatchObject({ verdict: "fail", weightedTotal: 41, blocking: full.verdict!.blocking });
    expect(evaluator.failedAssertions).toEqual(full.verdict!.assertions);
    expect(evaluator.passThreshold).toBe(75);
    expect(evaluator).not.toHaveProperty("traceDir");
    expect(evaluator).not.toHaveProperty("resultText");
    expect(worker).not.toHaveProperty("resultDigest");
    // rr-inputs: the refused-line count rides both branches; the parent summary keeps the count, not the lines.
    expect(worker.verifyAllowRefusedCount).toBe(1);
    expect(evaluator.verifyAllowRefusedCount).toBe(1);
    const parent = toParentSummary(worker) as Record<string, unknown>;
    for (const k of ["configPath", "workspaceConfigPath", "priorCritiqueHint", "verifyAllowRefusedCount"]) expect(parent).toHaveProperty(k);
    expect(parent).not.toHaveProperty("verifyAllowRefused");
    for (const k of ["configPath", "workspaceConfigPath", "priorCritiqueHint", "verifyAllowRefusedCount"]) expect(PARENT_SAFE_FIELDS).toContain(k);
    expect(PARENT_SAFE_FIELDS).not.toContain("verifyAllowRefused" as never);

    const accounted = new Set<keyof RoleRunResult>([
      ...directWorkerFields, ...directEvaluatorFields, "verdict", "verdictPath", "traceDir",
      "resultText", "noProgress", "emptyCompletion", "filesChanged", "unitWorktree", "verifyGateWarning",
      "contractAgreement", // → contractAgreed / contractStatus / caveats (contract-evaluator only)
      "idleTimeout", // carried as-is; an idle EVALUATOR drops resultText/traceDir (see the rr-procs test)
      "simulatorUnavailable", // no-verdict branch only; an EVALUATOR then drops resultText/traceDir (sp-pool test above)
      "contractReadHash", // ledger-only (fk-contract): never in RunRolePayload, asserted below
      "sessionNotStarted", // no-verdict branch only, rebuilt as { kind, reason }; an EVALUATOR then drops resultText/traceDir
    ]);
    for (const p of [worker, evaluator]) expect(p).not.toHaveProperty("contractReadHash");
    expect(PARENT_SAFE_FIELDS).toContain("contractDrift");
    expect(PARENT_SAFE_FIELDS).not.toContain("contractReadHash" as never);
    expect(Object.keys(resultFields).filter((key) => !accounted.has(key as keyof RoleRunResult))).toEqual([]);
  });

  it("evidencePath rides the EVALUATOR payload only when the run produced one", () => {
    const verdict = { verdict: "pass", weightedTotal: 90, blocking: [], assertions: [] } as any;
    const evidencePath = "/p/.sparra/evidence/role-run-evaluator-t.evidence.json";
    expect(buildRunRolePayload(baseResult({ roleKind: "evaluator", verdict, evidencePath }), 75).evidencePath).toBe(evidencePath);
    expect(buildRunRolePayload(baseResult({ roleKind: "evaluator", verdict }), 75)).not.toHaveProperty("evidencePath");
    expect(buildRunRolePayload(baseResult({ roleKind: "generator", evidencePath }), 75)).not.toHaveProperty("evidencePath");
  });

  it("gatesObserved rides the EVALUATOR payload (0 included) and the parent summary; absent when the envelope lacks it", () => {
    const verdict = { verdict: "pass", weightedTotal: 90, blocking: [], assertions: [] } as any;
    const zero = buildRunRolePayload(baseResult({ roleKind: "evaluator", verdict, gatesObserved: 0 }), 75);
    expect(zero.gatesObserved).toBe(0);
    expect(buildRunRolePayload(baseResult({ roleKind: "evaluator", verdict, gatesObserved: 2 }), 75).gatesObserved).toBe(2);
    expect(toParentSummary(zero).gatesObserved).toBe(0);
    expect(PARENT_SAFE_FIELDS).toContain("gatesObserved");
    const none = buildRunRolePayload(baseResult({ roleKind: "evaluator", verdict }), 75);
    expect(none).not.toHaveProperty("gatesObserved");
    expect(toParentSummary(none)).not.toHaveProperty("gatesObserved");
  });

  it("the EVALUATOR payload OMITS traceDir (its trace is holdout-bearing) and carries the verdict", () => {
    const r = baseResult({
      roleKind: "evaluator",
      backend: "codex",
      model: "gpt-5.5",
      traceDir: "/proj/.sparra/traces/role-run-evaluator-y/", // set on the result, must NOT be exposed
      verdict: {
        verdict: "PASS",
        weightedTotal: 88,
        blocking: [],
        assertions: [{ pass: true }, { pass: false }],
      } as unknown as RoleRunResult["verdict"],
    });
    const p = buildRunRolePayload(r, 75);

    // WALL: no pointer to the holdout-bearing evaluator trace ever leaves the runner.
    expect("traceDir" in p).toBe(false);
    expect(p.traceDir).toBeUndefined();
    // Verdict branch content is present + threshold echoed; raw result text is NOT.
    expect(p.verdict).toBe("PASS");
    expect(p.weightedTotal).toBe(88);
    expect(p.passThreshold).toBe(75);
    expect(p.failedAssertions).toHaveLength(1);
    expect("result" in p).toBe(false);
    expect("resultText" in p).toBe(false);
    expect(p.errors).toEqual([]);
  });

  it("surfaces the auto-persisted verdictPath (distinct from outPath) on the evaluator branch", () => {
    const r = baseResult({
      roleKind: "evaluator",
      verdictPath: "/proj/.sparra/verdicts/role-run-evaluator-2026-07-06T00-00-00-deadbeef.verdict.md",
      outPath: "/proj/my-out.md",
      verdict: { verdict: "pass", weightedTotal: 90, blocking: [], assertions: [] } as unknown as RoleRunResult["verdict"],
    });
    const p = buildRunRolePayload(r, 75);
    expect(p.verdictPath).toBe("/proj/.sparra/verdicts/role-run-evaluator-2026-07-06T00-00-00-deadbeef.verdict.md");
    expect(p.outPath).toBe("/proj/my-out.md");
    expect(p.verdictPath).not.toBe(p.outPath);
    expect("traceDir" in p).toBe(false); // wall intact
  });

  it("a NON-evaluator payload INCLUDES traceDir (holdout-free by scope) + result text, no verdict", () => {
    const r = baseResult({ roleKind: "generator", noProgress: true });
    const p = buildRunRolePayload(r, 75);

    expect(p.traceDir).toBe("/proj/.sparra/traces/role-run-generator-x/");
    expect(p.resultText).toBe("did the thing");
    expect("result" in p).toBe(false);
    expect(p.errors).toEqual([]);
    expect(p.noProgress).toBe(true);
    expect("verdict" in p).toBe(false);
  });

  it("surfaces contractAgreed for a contract-evaluator (structured AGREED signal), absent for other roles", () => {
    const agreed = buildRunRolePayload(
      baseResult({ roleKind: "contract-evaluator", resultText: "looks good.\nCONTRACT: AGREED\n" }),
      75,
    );
    expect(agreed.contractAgreed).toBe(true);

    const notAgreed = buildRunRolePayload(
      baseResult({ roleKind: "contract-evaluator", resultText: "still needs work; blocking issues remain." }),
      75,
    );
    expect(notAgreed.contractAgreed).toBe(false);

    // Not a contract-evaluator → field absent (a generator's prose is never scanned for the marker).
    const generator = buildRunRolePayload(
      baseResult({ roleKind: "generator", resultText: "CONTRACT: AGREED" }),
      75,
    );
    expect(generator.contractAgreed).toBeUndefined();
  });

  it("preserves recovered resultText together with its recovery errors", () => {
    const p: RunRolePayload = buildRunRolePayload(
      baseResult({ resultText: "recovered report", errors: ["Recovered completion report after one-shot re-ask"] }),
      75
    );
    expect(p.resultText).toBe("recovered report");
    expect(p.errors).toEqual(["Recovered completion report after one-shot re-ask"]);
  });

  it("surfaces the unitWorktree {name,dir,branch,created} on the (non-evaluator) generator branch", () => {
    const uw = { name: "u1", dir: "/proj-unit-u1", branch: "sparra/u1", created: true };
    const p = buildRunRolePayload(baseResult({ roleKind: "generator", unitWorktree: uw }), 75);
    expect(p.unitWorktree).toEqual(uw);
  });

  it("carries the not-a-fail signals through both branches", () => {
    const limited = buildRunRolePayload(baseResult({ limitHit: { backend: "codex" } as any, hitMaxTurns: true }), 75);
    expect(limited.limitHit).toBeTruthy();
    expect(limited.hitMaxTurns).toBe(true);
  });

  // Item A: a payload built from a result CARRYING the new signals must expose all three —
  // adding them to RoleRunResult without surfacing them over MCP fails here.
  it("exposes emptyCompletion / filesChanged / hitBudget on a result carrying them", () => {
    const p = buildRunRolePayload(baseResult({ emptyCompletion: true, filesChanged: 3, hitBudget: true }), 75);
    expect(p.emptyCompletion).toBe(true);
    expect(p.filesChanged).toBe(3);
    expect(p.hitBudget).toBe(true);
  });

  it("the evaluator (verdict) branch carries hitBudget too (a budget-capped eval is resumable)", () => {
    const p = buildRunRolePayload(
      baseResult({
        roleKind: "evaluator",
        hitBudget: true,
        verdict: { verdict: "fail", weightedTotal: 0, blocking: [], assertions: [] } as unknown as RoleRunResult["verdict"],
      }),
      75
    );
    expect(p.hitBudget).toBe(true);
  });
});

describe("buildRunRolePayload — promptDrift field (present only when actionable, body-free)", () => {
  const note = { stale: ["reviewer"], conflict: ["generator"], note: "newer default prompt(s) available for reviewer — adopt with `sparra prompts sync`" };

  it("OMITS promptDrift when no drift note is passed (non-actionable / absent)", () => {
    expect("promptDrift" in buildRunRolePayload(baseResult({}), 75)).toBe(false);
    expect("promptDrift" in buildRunRolePayload(baseResult({}), 75, null)).toBe(false);
  });

  it("INCLUDES promptDrift (role names + note line only) on the non-evaluator branch when actionable", () => {
    const p = buildRunRolePayload(baseResult({ roleKind: "generator" }), 75, note);
    expect(p.promptDrift).toEqual(note);
    // Never a prompt body: the field carries only role names + the one-liner.
    const json = JSON.stringify(p.promptDrift);
    expect(json).not.toMatch(/You are the/); // no DEFAULT_PROMPTS body text
  });

  it("INCLUDES promptDrift on the evaluator (verdict) branch too, still holdout-safe (no traceDir)", () => {
    const p = buildRunRolePayload(
      baseResult({
        roleKind: "evaluator",
        verdict: { verdict: "pass", weightedTotal: 90, blocking: [], assertions: [] } as unknown as RoleRunResult["verdict"],
      }),
      75,
      note
    );
    expect(p.promptDrift).toEqual(note);
    expect("traceDir" in p).toBe(false); // wall intact
  });
});

describe("toRunRoleRequest — MCP arg forwarding", () => {
  const ctx = { root: "/proj" } as unknown as Ctx;

  it("forwards worktree→useWorktree and keepWorktree (the drop that made evals run in-place read-only)", () => {
    const req = toRunRoleRequest(ctx, { roleKind: "evaluator", workspace: "/proj", worktree: true, keepWorktree: true });
    expect(req.useWorktree).toBe(true);
    expect(req.keepWorktree).toBe(true);
    expect(req.workspace).toBe("/proj");
    expect(req.ctx).toBe(ctx);
  });

  it("leaves useWorktree undefined when worktree is not set (default in-place)", () => {
    const req = toRunRoleRequest(ctx, { roleKind: "evaluator" });
    expect(req.useWorktree).toBeUndefined();
    expect(req.keepWorktree).toBeUndefined();
  });

  it("forwards unitWorktree (persistent per-unit generator tree)", () => {
    const req = toRunRoleRequest(ctx, { roleKind: "generator", brief: "build", unitWorktree: "u1" });
    expect(req.unitWorktree).toBe("u1");
  });

  it("leaves unitWorktree undefined when not set", () => {
    expect(toRunRoleRequest(ctx, { roleKind: "generator", brief: "build" }).unitWorktree).toBeUndefined();
  });

  it("forwards expectedHead / evalBaseRef (eval-provenance controls)", () => {
    const req = toRunRoleRequest(ctx, { roleKind: "evaluator", expectedHead: "09cb754", evalBaseRef: "HEAD~1" });
    expect(req.expectedHead).toBe("09cb754");
    expect(req.evalBaseRef).toBe("HEAD~1");
  });

  it("leaves expectedHead / evalBaseRef undefined when not set", () => {
    const req = toRunRoleRequest(ctx, { roleKind: "evaluator" });
    expect(req.expectedHead).toBeUndefined();
    expect(req.evalBaseRef).toBeUndefined();
  });

  it("forwards priorCritiquePaths verbatim (contract-evaluator re-critique; .sparra/ paths OK)", () => {
    const req = toRunRoleRequest(ctx, {
      roleKind: "contract-evaluator",
      contractPath: "c.md",
      priorCritiquePaths: [".sparra/loop-x/r1.md", ".sparra/loop-x/r2.md"],
    });
    expect(req.priorCritiquePaths).toEqual([".sparra/loop-x/r1.md", ".sparra/loop-x/r2.md"]);
  });

  it("leaves priorCritiquePaths undefined when not supplied", () => {
    const req = toRunRoleRequest(ctx, { roleKind: "contract-evaluator", contractPath: "c.md" });
    expect(req.priorCritiquePaths).toBeUndefined();
  });

  it("forwards priorBlockingPaths verbatim (evaluator re-grade; .sparra/ paths OK)", () => {
    const req = toRunRoleRequest(ctx, {
      roleKind: "evaluator",
      priorBlockingPaths: [".sparra/verdicts/r1.verdict.md", ".sparra/verdicts/r2.verdict.md"],
    });
    expect(req.priorBlockingPaths).toEqual([".sparra/verdicts/r1.verdict.md", ".sparra/verdicts/r2.verdict.md"]);
  });

  it("leaves priorBlockingPaths undefined when not supplied", () => {
    const req = toRunRoleRequest(ctx, { roleKind: "evaluator" });
    expect(req.priorBlockingPaths).toBeUndefined();
  });

  it("forwards reportPath unchanged to the runner request (evaluator; .sparra/ paths OK) — U2 F2 assertion 5", () => {
    const req = toRunRoleRequest(ctx, {
      roleKind: "evaluator",
      reportPath: ".sparra/runs/u2/report.md",
    });
    expect(req.reportPath).toBe(".sparra/runs/u2/report.md");
  });

  it("leaves reportPath undefined when not supplied", () => {
    const req = toRunRoleRequest(ctx, { roleKind: "evaluator" });
    expect(req.reportPath).toBeUndefined();
  });

  it("forwards a valid (positive integer) maxTurns override", () => {
    const req = toRunRoleRequest(ctx, { roleKind: "generator", brief: "build", maxTurns: 12 });
    expect(req.maxTurns).toBe(12);
  });

  it("leaves maxTurns undefined when omitted (config fallback preserved)", () => {
    const req = toRunRoleRequest(ctx, { roleKind: "generator" });
    expect(req.maxTurns).toBeUndefined();
  });

  it("drops maxTurns:0 to undefined (0 is NOT an unlimited sentinel, unlike maxBudgetUsd)", () => {
    const req = toRunRoleRequest(ctx, { roleKind: "generator", maxTurns: 0 });
    expect(req.maxTurns).toBeUndefined();
  });

  it("drops a negative maxTurns to undefined (config fallback)", () => {
    const req = toRunRoleRequest(ctx, { roleKind: "generator", maxTurns: -3 });
    expect(req.maxTurns).toBeUndefined();
  });

  it("drops a fractional maxTurns to undefined (config fallback)", () => {
    const req = toRunRoleRequest(ctx, { roleKind: "generator", maxTurns: 2.5 });
    expect(req.maxTurns).toBeUndefined();
  });

  it("forwards the rest of the overrides verbatim", () => {
    const req = toRunRoleRequest(ctx, {
      roleKind: "generator",
      briefPath: "b.md",
      contractPath: "c.md",
      backend: "codex",
      model: "gpt-5.5",
      effort: "xhigh",
      out: "v.md",
      maxBudgetUsd: 12,
      allowVerify: true,
      resumeSessionId: "sess-1",
      resumeBackend: "claude",
    });
    expect(req).toMatchObject({
      roleKind: "generator",
      briefPath: "b.md",
      contractPath: "c.md",
      backend: "codex",
      model: "gpt-5.5",
      effort: "xhigh",
      out: "v.md",
      maxBudgetUsd: 12,
      allowVerify: true,
      resumeSessionId: "sess-1",
      resumeBackend: "claude",
    });
  });
});

describe("buildRunRolePayload — verifyGateWarning field (U-V Assertion 5)", () => {
  // (Assertion 5) The warning is surfaced in the MCP payload's non-evaluator branch when set.
  it("exposes verifyGateWarning on the non-evaluator branch when the result carries it", () => {
    const warn = "[VERIFY-GATE ADVISORY] contract references `npm test`; self-verify is off";
    const p = buildRunRolePayload(baseResult({ roleKind: "generator", verifyGateWarning: warn }), 75);
    expect(p.verifyGateWarning).toBe(warn);
  });

  it("verifyGateWarning is absent (undefined) when the result does not carry it", () => {
    const p = buildRunRolePayload(baseResult({ roleKind: "generator" }), 75);
    // The field is optional — when the run had no warning it should be absent / undefined.
    expect(p.verifyGateWarning).toBeUndefined();
  });

  it("verifyGateWarning is NOT present on the evaluator (verdict) branch — evaluator never self-verifies", () => {
    const w = "[VERIFY-GATE ADVISORY] should not appear on evaluator branch";
    const p = buildRunRolePayload(
      baseResult({
        roleKind: "evaluator",
        verifyGateWarning: w,
        verdict: { verdict: "pass", weightedTotal: 88, blocking: [], assertions: [] } as unknown as RoleRunResult["verdict"],
      }),
      75
    );
    // The evaluator branch does not surface verifyGateWarning (it's a writer-only field).
    expect("verifyGateWarning" in p).toBe(false);
  });
});

// ── U-1: Fallback provenance + same-model-grade warning — MCP payload (assertion 4, 7e) ──

describe("buildRunRolePayload — fallbackFrom + sameModelGrade (U-1 assertion 4)", () => {
  const evalVerdict = { verdict: "pass", weightedTotal: 88, blocking: [], assertions: [] } as unknown as RoleRunResult["verdict"];

  // (4-eval-branch) evaluator payload exposes both fallbackFrom and sameModelGrade
  it("evaluator branch: exposes fallbackFrom when the run fell back", () => {
    const p = buildRunRolePayload(
      baseResult({
        roleKind: "evaluator",
        backend: "claude",
        model: "opus",
        fallbackFrom: { backend: "codex", model: "gpt-5.5" },
        verdict: evalVerdict,
      }),
      75
    );
    expect(p.fallbackFrom).toEqual({ backend: "codex", model: "gpt-5.5" });
    // Wall: traceDir still omitted on evaluator branch
    expect("traceDir" in p).toBe(false);
  });

  it("evaluator branch: fallbackFrom is absent when no fallback occurred", () => {
    const p = buildRunRolePayload(
      baseResult({ roleKind: "evaluator", fallbackFrom: undefined, verdict: evalVerdict }),
      75
    );
    expect(p.fallbackFrom).toBeUndefined();
  });

  it("evaluator branch: sameModelGrade===true is exposed when the gate collapsed", () => {
    const p = buildRunRolePayload(
      baseResult({
        roleKind: "evaluator",
        sameModelGrade: true,
        fallbackFrom: { backend: "codex", model: "gpt-5.5" },
        verdict: evalVerdict,
      }),
      75
    );
    expect(p.sameModelGrade).toBe(true);
    expect(p.fallbackFrom).toEqual({ backend: "codex", model: "gpt-5.5" });
    expect("traceDir" in p).toBe(false); // wall intact
  });

  it("evaluator branch: sameModelGrade===false is exposed when baseline is present but differs", () => {
    const p = buildRunRolePayload(
      baseResult({ roleKind: "evaluator", sameModelGrade: false, verdict: evalVerdict }),
      75
    );
    expect(p.sameModelGrade).toBe(false);
  });

  it("evaluator branch: sameModelGrade is absent when no crossModelBaseline was supplied", () => {
    const p = buildRunRolePayload(
      baseResult({ roleKind: "evaluator", sameModelGrade: undefined, verdict: evalVerdict }),
      75
    );
    expect(p.sameModelGrade).toBeUndefined();
  });

  // (4-non-eval-branch) non-evaluator also gets fallbackFrom (but not sameModelGrade)
  it("non-evaluator branch: exposes fallbackFrom when the run fell back (generator path)", () => {
    const p = buildRunRolePayload(
      baseResult({ roleKind: "generator", fallbackFrom: { backend: "codex", model: "gpt-5.5" } }),
      75
    );
    expect(p.fallbackFrom).toEqual({ backend: "codex", model: "gpt-5.5" });
    // traceDir PRESENT on non-evaluator (holdout-free)
    expect(p.traceDir).toBeDefined();
  });

  it("non-evaluator branch: fallbackFrom is absent when no fallback occurred", () => {
    const p = buildRunRolePayload(baseResult({ roleKind: "generator", fallbackFrom: undefined }), 75);
    expect(p.fallbackFrom).toBeUndefined();
  });

  // MUTATION DISCRIMINATOR for the wall: evaluator branch still omits traceDir even when fallbackFrom is present
  it("wall: evaluator branch OMITS traceDir even when fallbackFrom and sameModelGrade are set", () => {
    const p = buildRunRolePayload(
      baseResult({
        roleKind: "evaluator",
        fallbackFrom: { backend: "codex", model: "gpt-5.5" },
        sameModelGrade: true,
        verdict: evalVerdict,
      }),
      75
    );
    expect("traceDir" in p).toBe(false);
    expect(p.traceDir).toBeUndefined();
    expect(p.fallbackFrom).toBeDefined(); // provenance present
    expect(p.sameModelGrade).toBe(true); // signal present
  });
});

describe("toRunRoleRequest — crossModelBaseline forwarding (U-1 assertion 4, 7e)", () => {
  const ctx = { root: "/proj" } as unknown as Ctx;

  it("forwards crossModelBaseline onto the RoleRunRequest", () => {
    const req = toRunRoleRequest(ctx, {
      roleKind: "evaluator",
      crossModelBaseline: { backend: "claude", model: "opus" },
    });
    expect(req.crossModelBaseline).toEqual({ backend: "claude", model: "opus" });
  });

  it("leaves crossModelBaseline undefined when not set (backwards-compatible)", () => {
    const req = toRunRoleRequest(ctx, { roleKind: "evaluator" });
    expect(req.crossModelBaseline).toBeUndefined();
  });

  it("forwards crossModelBaseline with absent backend (model-only baseline)", () => {
    const req = toRunRoleRequest(ctx, {
      roleKind: "evaluator",
      crossModelBaseline: { model: "opus" },
    });
    expect(req.crossModelBaseline).toEqual({ model: "opus" });
    expect(req.crossModelBaseline?.backend).toBeUndefined();
  });
});


// ── Field report 2026-09-15 (Sarukani): two contract-generator runs came back `degraded` with
// denials a holdout fix had already addressed, and there was no way to tell whether the long-lived
// MCP server had picked up that fix — "your own adapter notes warn that it may retain pre-edit
// code". The envelope now says which code answered. ────────────────────────────────────────────────
describe("runnerVersion — which Sparra code answered", () => {
  it("stamps every payload, both the evaluator (verdict) branch and the rest", () => {
    const writer = buildRunRolePayload(baseResult({}), 80);
    const judge = buildRunRolePayload(
      baseResult({
        roleKind: "evaluator",
        verdict: { verdict: "pass", weightedTotal: 93, scores: {}, assertions: [], blocking: [] } as never,
      }),
      80
    );
    for (const p of [writer, judge]) {
      expect(p.runnerVersion).toBeTruthy();
      // `<package version>+<short HEAD>` in a git checkout; the version alone otherwise.
      expect(p.runnerVersion).toMatch(/^[^+]+(\+[0-9a-f]{7,40})?$/);
    }
    expect(writer.runnerVersion).toBe(judge.runnerVersion);
  });

  it("carries no project information — it describes the runner, not the graded tree", () => {
    const p = buildRunRolePayload(baseResult({}), 80);
    expect(p.runnerVersion).not.toContain("/"); // never a path
  });
});

// simp-f1 #3: a long /sparra-loop session got the SAME stale-only promptDrift note on every run_role
// result. One server instance (one process) now sends it once; a conflict is always sent.
describe("run_role handler — stale-only promptDrift once per server instance", () => {
  type DriftRows = Array<{ role: string; state: PromptState }>;
  // fl-signals S2: the stale role is `evaluator` while the calls run `generator` — the once-per-process
  // rule now covers UNRELATED roles only (a stale role's own results always carry the note; see A16).
  const STALE: DriftRows = [{ role: "generator", state: "same" }, { role: "evaluator", state: "stale" }];
  const CONFLICT: DriftRows = [{ role: "evaluator", state: "stale" }, { role: "reviewer", state: "conflict" }];

  function fakeCtx(dir: string): Ctx {
    return { root: dir, paths: new Paths(dir), config: defaultConfig() } as unknown as Ctx;
  }

  function instance(drift: () => DriftRows) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-drift-"));
    const ctx = fakeCtx(dir);
    const runRoleFn = vi.fn(async () => baseResult({}));
    const handler = createRunRoleHandler(dir, {
      loadCtxFn: (async () => ctx) as never,
      autoProbeFn: async () => {},
      runRoleFn: runRoleFn as never,
      promptDriftFn: (async () => drift()) as never,
    });
    const call = async (roleKind: "generator" | "evaluator" = "generator"): Promise<RunRolePayload> => {
      const res = await handler(roleKind === "generator" ? { roleKind, brief: "build" } : { roleKind });
      expect(res.isError).toBeUndefined();
      return JSON.parse(res.content[0]!.text) as RunRolePayload;
    };
    return { dir, call, runRoleFn };
  }

  it("A16 evaluator stale: gen, gen, eval, eval, gen → note on calls 1, 3, 4 only", async () => {
    const s = instance(() => STALE);
    const seq = ["generator", "generator", "evaluator", "evaluator", "generator"] as const;
    const has: boolean[] = [];
    for (const k of seq) has.push(!!(await s.call(k)).promptDrift);
    expect(has).toEqual([true, false, true, true, false]);
    fs.rmSync(s.dir, { recursive: true, force: true });
  });

  it("A17 once evaluator is synced its next result has no note; a conflict is still sent every time", async () => {
    let rows: DriftRows = STALE;
    const s = instance(() => rows);
    expect((await s.call("evaluator")).promptDrift).toBeDefined();
    rows = [{ role: "evaluator", state: "same" }];
    expect((await s.call("evaluator")).promptDrift).toBeUndefined();
    rows = [{ role: "reviewer", state: "conflict" }];
    expect((await s.call("evaluator")).promptDrift).toMatchObject({ conflict: ["reviewer"] });
    expect((await s.call("generator")).promptDrift).toMatchObject({ conflict: ["reviewer"] });
    fs.rmSync(s.dir, { recursive: true, force: true });
  });

  it("three stale-only calls: only the FIRST payload carries promptDrift", async () => {
    const s = instance(() => STALE);
    const payloads = [await s.call(), await s.call(), await s.call()];
    expect(s.runRoleFn).toHaveBeenCalledTimes(3); // each went through the handler
    expect(payloads[0]!.promptDrift).toMatchObject({ stale: ["evaluator"], conflict: [] });
    expect(payloads[0]!.promptDrift!.note).toContain("sparra prompts sync");
    expect("promptDrift" in payloads[1]!).toBe(false);
    expect("promptDrift" in payloads[2]!).toBe(false);
    fs.rmSync(s.dir, { recursive: true, force: true });
  });

  it("a drift with a non-empty conflict is included EVERY time (and doesn't use up the stale note)", async () => {
    let rows = CONFLICT;
    const s = instance(() => rows);
    for (let i = 0; i < 3; i++) expect((await s.call()).promptDrift).toMatchObject({ conflict: ["reviewer"] });
    rows = STALE; // conflict resolved, the stale note remains: the first stale-only result still gets it
    expect((await s.call()).promptDrift).toMatchObject({ stale: ["evaluator"], conflict: [] });
    expect("promptDrift" in (await s.call())).toBe(false);
    rows = CONFLICT;
    expect((await s.call()).promptDrift).toMatchObject({ conflict: ["reviewer"] });
    fs.rmSync(s.dir, { recursive: true, force: true });
  });

  it("a FRESH server instance includes the stale note again on its first call", async () => {
    const a = instance(() => STALE);
    await a.call();
    expect("promptDrift" in (await a.call())).toBe(false);
    const b = instance(() => STALE);
    expect((await b.call()).promptDrift).toMatchObject({ stale: ["evaluator"] });
    expect("promptDrift" in (await b.call())).toBe(false);
    for (const d of [a.dir, b.dir]) fs.rmSync(d, { recursive: true, force: true });
  });

  it("handleRunRole without a gate (the bare handler) keeps sending every actionable note", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-drift-"));
    const ctx = fakeCtx(dir);
    const deps = {
      loadCtxFn: (async () => ctx) as never,
      autoProbeFn: async () => {},
      runRoleFn: (async () => baseResult({})) as never,
      promptDriftFn: (async () => STALE) as never,
    };
    for (let i = 0; i < 2; i++) {
      const res = await handleRunRole(dir, { roleKind: "generator", brief: "build" }, undefined, deps);
      expect(JSON.parse(res.content[0]!.text).promptDrift).toMatchObject({ stale: ["evaluator"] });
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the gate itself: null passes through, stale once, conflict always", () => {
    const g = createPromptDriftGate();
    const stale = { stale: ["a"], conflict: [], note: "n" };
    const conflict = { stale: [], conflict: ["b"], note: "c" };
    expect(g.pass(null)).toBeNull();
    expect(g.pass(stale)).toBe(stale);
    expect(g.pass(stale)).toBeNull();
    expect(g.pass(conflict)).toBe(conflict);
    expect(g.pass(conflict)).toBe(conflict);
    expect(g.pass({ stale: ["z"], conflict: [], note: "other" })).toBeNull(); // at most once per process
  });
});

describe("run_role conductorEvidence (fk-unrun) — forwarded, evaluator-only, described apart from reportPath", () => {
  const fakeCtx = (dir: string): Ctx => ({ root: dir, paths: new Paths(dir), config: defaultConfig() }) as unknown as Ctx;
  function harness() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-condev-"));
    const autoProbeFn = vi.fn(async () => {});
    const runRoleFn = vi.fn(async () =>
      baseResult({ roleKind: "evaluator", verdict: { verdict: "pass", weightedTotal: 90, blocking: [], assertions: [], conductorEvidenceAssertionIds: [2, 3, 4] } as any })
    );
    const deps = { loadCtxFn: (async () => fakeCtx(dir)) as never, autoProbeFn: autoProbeFn as never, runRoleFn: runRoleFn as never, promptDriftFn: (async () => []) as never };
    return { dir, deps, autoProbeFn, runRoleFn };
  }

  it("passes conductorEvidence and conductorEvidenceCommit through to the runner request; the payload carries the ids", async () => {
    const h = harness();
    const log = path.join(h.dir, "suite.log");
    fs.writeFileSync(log, "Tests 42 passed\n");
    const res = await handleRunRole(h.dir, { roleKind: "evaluator", conductorEvidence: [log], conductorEvidenceCommit: "abc1234" }, undefined, h.deps);
    expect(res.isError).toBeUndefined();
    expect((h.runRoleFn.mock.calls[0] as unknown[])[0]).toMatchObject({ conductorEvidence: [log], conductorEvidenceCommit: "abc1234" });
    expect(JSON.parse(res.content[0]!.text).conductorEvidenceAssertionIds).toEqual([2, 3, 4]);
    const bare = toRunRoleRequest(fakeCtx(h.dir), { roleKind: "evaluator" });
    expect("conductorEvidence" in bare || "conductorEvidenceCommit" in bare).toBe(false);
    fs.rmSync(h.dir, { recursive: true, force: true });
  });

  it("a non-evaluator with conductorEvidence is an error result; neither the probe nor a session starts", async () => {
    const h = harness();
    const res = await handleRunRole(h.dir, { roleKind: "generator", brief: "b", conductorEvidence: ["a.log"] }, undefined, h.deps);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/conductorEvidence \(--conductor-evidence\) is evaluator-only/);
    expect(h.autoProbeFn).not.toHaveBeenCalled();
    expect(h.runRoleFn).not.toHaveBeenCalled();
    // A missing log is refused before the probe too.
    const missing = await handleRunRole(h.dir, { roleKind: "evaluator", conductorEvidence: [path.join(h.dir, "nope.log")] }, undefined, h.deps);
    expect(missing.isError).toBe(true);
    expect(missing.content[0]!.text).toMatch(/conductor evidence not found: .*nope\.log/);
    expect(h.autoProbeFn).not.toHaveBeenCalled();
    fs.rmSync(h.dir, { recursive: true, force: true });
  });

  it("the registered schema describes both fields as evaluator-only and not reportPath", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-condev-schema-"));
    const realWrite = process.stdout.write;
    try {
      await startRunRoleServer(dir); // McpServer is mocked above: records each tool's shape, connects nowhere
    } finally {
      process.stdout.write = realWrite; // the server redirects stdout for the protocol — restore it
    }
    const shape = mcpTools.shapes.get("run_role") as Record<string, z.ZodTypeAny>;
    const schema = z.object(shape as z.ZodRawShape);
    expect(schema.safeParse({ roleKind: "evaluator", conductorEvidence: ["a.log"], conductorEvidenceCommit: "abc1234" }).success).toBe(true);
    expect(schema.safeParse({ roleKind: "evaluator", conductorEvidence: "a.log" }).success).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const key of ["conductorEvidence", "conductorEvidenceCommit"]) {
      expect(shape[key]!.description).toMatch(/Evaluator ONLY/);
    }
    expect(shape.conductorEvidence!.description).toContain("NOT reportPath");
  });
});

describe("run_role evaluatorMode — validated before the probe, forwarded, and on the evaluator payload", () => {
  const fakeCtx = (dir: string): Ctx => ({ root: dir, paths: new Paths(dir), config: defaultConfig() }) as unknown as Ctx;
  function harness() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-evmode-"));
    const ctx = fakeCtx(dir);
    const autoProbeFn = vi.fn(async () => {});
    const runRoleFn = vi.fn(async () =>
      baseResult({
        roleKind: "evaluator",
        verdict: { verdict: "pass", weightedTotal: 90, blocking: [], assertions: [] } as any,
        evaluatorMode: { requested: "evidence", effective: "evidence" },
      })
    );
    const deps = { loadCtxFn: (async () => ctx) as never, autoProbeFn: autoProbeFn as never, runRoleFn: runRoleFn as never, promptDriftFn: (async () => []) as never };
    return { dir, deps, autoProbeFn, runRoleFn };
  }

  it("an unknown value is a tool error with neither the probe nor the runner called", async () => {
    const h = harness();
    const res = await handleRunRole(h.dir, { roleKind: "evaluator", evaluatorMode: "bogus" as never }, undefined, h.deps);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/evaluatorMode must be one of/);
    expect(h.autoProbeFn).not.toHaveBeenCalled();
    expect(h.runRoleFn).not.toHaveBeenCalled();
    fs.rmSync(h.dir, { recursive: true, force: true });
  });

  it("a non-evaluator role is a tool error with neither the probe nor the runner called", async () => {
    const h = harness();
    const res = await handleRunRole(h.dir, { roleKind: "reviewer", brief: "review", evaluatorMode: "evidence" }, undefined, h.deps);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/evaluatorMode is evaluator-only/);
    expect(h.autoProbeFn).not.toHaveBeenCalled();
    expect(h.runRoleFn).not.toHaveBeenCalled();
    fs.rmSync(h.dir, { recursive: true, force: true });
  });

  for (const args of [{ scratchHome: true }, { scratchHome: false }, { guardPaths: ["/x"] }]) {
    it(`run_role refuses ${JSON.stringify(args)} on a non-evaluator before the probe or the runner`, async () => {
      const h = harness();
      const res = await handleRunRole(h.dir, { roleKind: "generator", brief: "b", ...args }, undefined, h.deps);
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toMatch("guardPaths" in args ? /guardPaths is evaluator-only/ : /scratchHome is evaluator-only/);
      expect(h.autoProbeFn).not.toHaveBeenCalled();
      expect(h.runRoleFn).not.toHaveBeenCalled();
      fs.rmSync(h.dir, { recursive: true, force: true });
    });
  }

  it("toRunRoleRequest forwards scratchHome and guardPaths (and omits them when absent)", () => {
    const ctx = { root: "/proj" } as unknown as Ctx;
    const req = toRunRoleRequest(ctx, { roleKind: "evaluator", scratchHome: false, guardPaths: ["~/.claude/skills", "/tmp/x"] });
    expect(req.scratchHome).toBe(false);
    expect(req.guardPaths).toEqual(["~/.claude/skills", "/tmp/x"]);
    const bare = toRunRoleRequest(ctx, { roleKind: "evaluator" });
    expect("scratchHome" in bare).toBe(false);
    expect("guardPaths" in bare).toBe(false);
  });

  it("an evaluator's mode reaches runRole and comes back on the payload", async () => {
    const h = harness();
    const res = await handleRunRole(h.dir, { roleKind: "evaluator", evaluatorMode: "evidence" }, undefined, h.deps);
    expect(res.isError).toBeUndefined();
    expect((h.runRoleFn.mock.calls[0] as unknown[])[0]).toMatchObject({ roleKind: "evaluator", evaluatorMode: "evidence" });
    expect(JSON.parse(res.content[0]!.text).evaluatorMode).toEqual({ requested: "evidence", effective: "evidence" });
    expect("evaluatorMode" in toRunRoleRequest(fakeCtx(h.dir), { roleKind: "evaluator" })).toBe(false);
    fs.rmSync(h.dir, { recursive: true, force: true });
  });

  it("buildRunRolePayload carries evaluatorMode on the evaluator branch only", () => {
    const evaluatorMode = { requested: "auto" as const, effective: "evidence" as const, reason: "r" };
    const verdict = { verdict: "pass", weightedTotal: 90, blocking: [], assertions: [] } as any;
    expect(buildRunRolePayload(baseResult({ roleKind: "evaluator", verdict, evaluatorMode }), 75).evaluatorMode).toEqual(evaluatorMode);
    expect(buildRunRolePayload(baseResult({ roleKind: "generator" }), 75)).not.toHaveProperty("evaluatorMode");
  });
});

describe("run_role addendum (fs-plumbing #13)", () => {
  const fakeCtx = (dir: string): Ctx => ({ root: dir, paths: new Paths(dir), config: defaultConfig() }) as unknown as Ctx;

  it("toRunRoleRequest forwards addendum (and omits it when absent)", () => {
    const ctx = fakeCtx("/tmp/x");
    expect(toRunRoleRequest(ctx, { roleKind: "generator", brief: "b", addendum: "use simulator B" }).addendum).toBe("use simulator B");
    expect(toRunRoleRequest(ctx, { roleKind: "generator", brief: "b" })).not.toHaveProperty("addendum");
  });

  it("an over-cap addendum is a tool error naming the cap, before the probe or the runner", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-addendum-"));
    const autoProbeFn = vi.fn(async () => {});
    const runRoleFn = vi.fn(async () => baseResult({ roleKind: "generator" }));
    const deps = { loadCtxFn: (async () => fakeCtx(dir)) as never, autoProbeFn: autoProbeFn as never, runRoleFn: runRoleFn as never, promptDriftFn: (async () => []) as never };
    const res = await handleRunRole(dir, { roleKind: "generator", brief: "b", addendum: "é".repeat(2049) }, undefined, deps);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/4096-byte cap/);
    expect(autoProbeFn).not.toHaveBeenCalled();
    expect(runRoleFn).not.toHaveBeenCalled();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// fl-signals T7: the staleness seam (fake HEAD/version/clock — no real git) and its envelope wiring.
describe("staleServer — the running server vs its install checkout", () => {
  const check = (head: () => string | null, version = () => "0.1.0", clock = { t: 0 }) =>
    createStalenessCheck("0.1.0+aaa1111", { readHeadFn: head, readVersionFn: version, nowFn: () => clock.t });

  it("A12/A13: stale on a moved HEAD or a bumped version; absent when equal, not git, or the running commit is unknown", () => {
    expect(check(() => "bbb2222")()).toMatchObject({
      running: "0.1.0+aaa1111",
      installed: "0.1.0+bbb2222",
      hint: expect.stringMatching(/restart the sparra-run MCP server/),
    });
    expect(check(() => "aaa1111", () => "0.2.0")()?.installed).toBe("0.2.0+aaa1111");
    expect(check(() => "aaa1111")()).toBeUndefined();
    expect(check(() => null)()).toBeUndefined();
    expect(check(() => { throw new Error("not a git repo"); })()).toBeUndefined();
    expect(createStalenessCheck("0.1.0", { readHeadFn: () => "bbb2222", readVersionFn: () => "0.1.0" })()).toBeUndefined();
    // git's auto-abbrev growing a character is the SAME commit — not stale; a different commit is.
    expect(check(() => "aaa11112")()).toBeUndefined();
    expect(check(() => "aaa1112")()).toBeDefined();
  });

  it("A14: a HEAD change inside the TTL is not yet reflected; past the TTL it is", () => {
    let head = "aaa1111";
    const clock = { t: 0 };
    const c = check(() => head, undefined, clock);
    expect(c()).toBeUndefined();
    head = "bbb2222";
    clock.t = STALENESS_TTL_MS - 1;
    expect(c()).toBeUndefined(); // cached read
    clock.t = STALENESS_TTL_MS + 1;
    expect(c()?.installed).toBe("0.1.0+bbb2222");
  });

  it("A12: run_role (JSON on 3 calls + isError text) and remove_unit_worktree (JSON + catch text) carry staleServer", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-stale-"));
    const ctx = { root: dir, paths: new Paths(dir), config: defaultConfig() } as unknown as Ctx;
    const staleCheckFn = check(() => "bbb2222");
    const deps = {
      loadCtxFn: (async () => ctx) as never,
      autoProbeFn: async () => {},
      runRoleFn: (async () => baseResult({})) as never,
      promptDriftFn: (async () => []) as never,
      staleCheckFn,
    };
    for (let i = 0; i < 3; i++) {
      const res = await handleRunRole(dir, { roleKind: "generator", brief: "build" }, undefined, deps);
      const p = JSON.parse(res.content[0]!.text);
      expect(p.staleServer).toMatchObject({ running: "0.1.0+aaa1111", installed: "0.1.0+bbb2222" });
      expect(p.staleServer.hint).toMatch(/restart the sparra-run MCP server/);
    }
    const throwingCtx = (async () => {
      throw new Error("untrusted");
    }) as never;
    const bad = await handleRunRole(dir, { roleKind: "generator", brief: "build" }, undefined, { ...deps, loadCtxFn: throwingCtx });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toMatch(/\nstaleServer: \{/);
    for (const r of [{ ok: true }, { ok: false, reason: "dirty" }]) {
      const rm = await handleRemoveUnitWorktree(dir, { name: "u1" }, { loadCtxFn: (async () => ctx) as never, removeFn: (async () => r) as never, staleCheckFn });
      expect(rm.isError).toBe(!r.ok);
      expect(JSON.parse(rm.content[0]!.text).staleServer.running).toBe("0.1.0+aaa1111");
    }
    const rmBad = await handleRemoveUnitWorktree(dir, { name: "u1" }, { loadCtxFn: throwingCtx, staleCheckFn });
    expect(rmBad.isError).toBe(true);
    expect(rmBad.content[0]!.text).toMatch(/^remove_unit_worktree failed: untrusted\nstaleServer: \{/);
    const fresh = await handleRunRole(dir, { roleKind: "generator", brief: "build" }, undefined, { ...deps, staleCheckFn: check(() => "aaa1111") });
    expect(JSON.parse(fresh.content[0]!.text)).not.toHaveProperty("staleServer");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("run_role baselineFailingGates (T8, A16c)", () => {
  const fakeCtx = (dir: string): Ctx => ({ root: dir, paths: new Paths(dir), config: defaultConfig() }) as unknown as Ctx;

  it("toRunRoleRequest maps baselineFailingGates onto the request (and omits it when absent)", () => {
    const ctx = fakeCtx("/tmp/x");
    expect(toRunRoleRequest(ctx, { roleKind: "evaluator", evalBaseRef: "main", baselineFailingGates: true }).baselineFailingGates).toBe(true);
    expect(toRunRoleRequest(ctx, { roleKind: "evaluator" })).not.toHaveProperty("baselineFailingGates");
  });

  it("the REGISTERED run_role Zod input schema accepts baselineFailingGates (a non-boolean is refused)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-bfg-schema-"));
    const realWrite = process.stdout.write;
    try {
      await startRunRoleServer(dir); // McpServer is mocked above: records each tool's shape, connects nowhere
    } finally {
      process.stdout.write = realWrite; // the server redirects stdout for the protocol — restore it
    }
    const schema = z.object(mcpTools.shapes.get("run_role") as z.ZodRawShape);
    expect(schema.safeParse({ roleKind: "evaluator", evalBaseRef: "main", baselineFailingGates: true }).success).toBe(true);
    expect(schema.safeParse({ roleKind: "evaluator", baselineFailingGates: "yes" }).success).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const [label, args, error] of [
    ["a generator + flag", { roleKind: "generator", brief: "b", baselineFailingGates: true }, /baselineFailingGates is evaluator-only/],
    ["an evaluator + flag without evalBaseRef", { roleKind: "evaluator", baselineFailingGates: true }, /requires evalBaseRef/],
  ] as const) {
    it(`handleRunRole: ${label} is a tool error with neither the probe nor the runner called`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-bfg-"));
      const autoProbeFn = vi.fn(async () => {});
      const runRoleFn = vi.fn(async () => baseResult({ roleKind: "evaluator" }));
      const deps = { loadCtxFn: (async () => fakeCtx(dir)) as never, autoProbeFn: autoProbeFn as never, runRoleFn: runRoleFn as never, promptDriftFn: (async () => []) as never };
      const res = await handleRunRole(dir, args as never, undefined, deps);
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toMatch(error);
      expect(autoProbeFn).not.toHaveBeenCalled();
      expect(runRoleFn).not.toHaveBeenCalled();
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }
});

describe("endReason.permissionDenied rides BOTH payload branches (S1, A12)", () => {
  it("evaluator and non-evaluator payloads carry the named refused calls unchanged", () => {
    const endReason = { permissionDenials: 1, permissionDenied: [{ tool: "Bash", input: "swift test" }] };
    const verdict = { verdict: "pass", weightedTotal: 90, blocking: [], assertions: [] } as any;
    expect(buildRunRolePayload(baseResult({ roleKind: "evaluator", verdict, endReason }), 75).endReason).toEqual(endReason);
    expect(buildRunRolePayload(baseResult({ roleKind: "generator", endReason }), 75).endReason).toEqual(endReason);
  });
});

// rr-inputs: extraInputs / existingTestCommand over MCP, and configPath on the MCP + CLI --json results.
describe("run_role rr-inputs — parity, pre-probe validation, configPath", () => {
  async function realCtx() {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-rr-inputs-mcp-")));
    const paths = new Paths(dir);
    await paths.ensureScaffold();
    const { StateStore } = await import("../src/state.ts");
    const ctx = { root: dir, paths, config: defaultConfig(), store: StateStore.create(paths, "greenfield") } as unknown as Ctx;
    return { dir, ctx };
  }
  const fakeSession = async () => ({
    ok: true, subtype: "success", resultText: "done", sessionId: "s", costUsd: 0, tokens: 1, numTurns: 1,
    hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
  });

  it("toRunRoleRequest forwards extraInputs and keeps an empty existingTestCommand", () => {
    const ctx = { root: "/tmp/x", paths: new Paths("/tmp/x"), config: defaultConfig() } as unknown as Ctx;
    expect(toRunRoleRequest(ctx, { roleKind: "generator", brief: "b", extraInputs: ["a.md", "b.md"] }).extraInputs).toEqual(["a.md", "b.md"]);
    expect(toRunRoleRequest(ctx, { roleKind: "evaluator", existingTestCommand: "" }).existingTestCommand).toBe("");
    const bare = toRunRoleRequest(ctx, { roleKind: "evaluator" });
    expect(bare).not.toHaveProperty("extraInputs");
    expect(bare).not.toHaveProperty("existingTestCommand");
  });

  it("the REGISTERED schema accepts extraInputs (string[]) and existingTestCommand (string)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-rr-inputs-schema-"));
    const realWrite = process.stdout.write;
    try {
      await startRunRoleServer(dir);
    } finally {
      process.stdout.write = realWrite;
    }
    const schema = z.object(mcpTools.shapes.get("run_role") as z.ZodRawShape);
    expect(schema.safeParse({ roleKind: "evaluator", extraInputs: ["a"], existingTestCommand: "" }).success).toBe(true);
    expect(schema.safeParse({ roleKind: "evaluator", extraInputs: "a" }).success).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const [label, args, error] of [
    ["an unsafe override", { roleKind: "evaluator", existingTestCommand: "npm test; rm -rf ." }, /existingTestCommand "npm test; rm -rf \." refused/],
    ["an override on a generator", { roleKind: "generator", brief: "b", existingTestCommand: "npm test" }, /existingTestCommand is evaluator-only/],
    ["a missing extra input", { roleKind: "generator", brief: "b", extraInputs: ["/nope/never.md"] }, /extra input not found: \/nope\/never\.md/],
  ] as const) {
    it(`${label} → a tool error before the auto-mode probe`, async () => {
      const { dir, ctx } = await realCtx();
      const autoProbeFn = vi.fn(async () => {});
      const runRoleFn = vi.fn(async () => baseResult({}));
      const res = await handleRunRole(dir, args as never, undefined, {
        loadCtxFn: (async () => ctx) as never, autoProbeFn: autoProbeFn as never, runRoleFn: runRoleFn as never, promptDriftFn: (async () => []) as never,
      });
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toMatch(error);
      expect(autoProbeFn).not.toHaveBeenCalled();
      expect(runRoleFn).not.toHaveBeenCalled();
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }

  it("configPath rides the MCP run_role output and the CLI --json output", async () => {
    const { dir, ctx } = await realCtx();
    fs.writeFileSync(ctx.paths.config, "build: {}\n");
    const { runRole } = await import("../src/build/roleRun.ts");
    const runRoleFn = (req: Parameters<typeof runRole>[0]) => runRole({ ...req, runSessionFn: fakeSession as never });
    const res = await handleRunRole(dir, { roleKind: "contract-generator", brief: "b" }, undefined, {
      loadCtxFn: (async () => ctx) as never, autoProbeFn: (async () => {}) as never, runRoleFn: runRoleFn as never, promptDriftFn: (async () => []) as never,
    });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.content[0]!.text).configPath).toBe(path.resolve(ctx.paths.config));

    const { cmdRoleRun } = await import("../src/phases/role.ts");
    let out = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => {
      out += typeof c === "string" ? c : Buffer.from(c).toString();
      return true;
    });
    try {
      await cmdRoleRun(ctx, { kind: "contract-generator", "brief-text": "b", json: true }, runRoleFn as never, (async () => {}) as never);
    } finally {
      spy.mockRestore();
    }
    const line = out.split("\n").find((l) => l.startsWith("{") && l.includes("configPath"));
    expect(line).toBeDefined();
    expect(JSON.parse(line!).configPath).toBe(path.resolve(ctx.paths.config));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("handleRunRole — Touchstone lease redaction (sp-touchstone A12)", () => {
  const S = "tslease-SENTINEL-7f3a";

  it("a catch-path error carrying the handle is returned redacted; so is a payload echoing it", async () => {
    registerLeaseSecret(S);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-rrs-lease-"));
    try {
      const ctx = { root: dir, paths: new Paths(dir), config: defaultConfig() } as unknown as Ctx;
      const failing = await handleRunRole(dir, { roleKind: "generator", brief: "build" }, undefined, {
        loadCtxFn: (async () => ctx) as never,
        autoProbeFn: async () => {},
        runRoleFn: (async () => {
          throw new Error(`touchstone said TOUCHSTONE_LEASE=${S}`);
        }) as never,
        promptDriftFn: (async () => []) as never,
      });
      expect(failing.isError).toBe(true);
      expect(failing.content[0]!.text).toContain("run_role failed");
      expect(failing.content[0]!.text).toContain(LEASE_REDACTED);
      expect(failing.content[0]!.text).not.toContain(S);

      const echoing = await handleRunRole(dir, { roleKind: "generator", brief: "build" }, undefined, {
        loadCtxFn: (async () => ctx) as never,
        autoProbeFn: async () => {},
        runRoleFn: (async () => baseResult({ resultText: `lease ${S}`, errors: [`e ${S}`] })) as never,
        promptDriftFn: (async () => []) as never,
      });
      expect(echoing.content[0]!.text).not.toContain(S);
      expect((JSON.parse(echoing.content[0]!.text) as RunRolePayload).resultText).toBe(`lease ${LEASE_REDACTED}`);
    } finally {
      resetTouchstoneForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fk-queue A7: the run_role heartbeat keeps beating while a gate waits for the machine-wide slot", () => {
  it("≥2 progress notifications arrive while runRoleFn sits in a withGateSlot wait, before it resolves", async () => {
    vi.useFakeTimers();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-slotbeat-"));
    const slotDir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-slot-beat-"));
    try {
      const slotFile = path.join(slotDir, "slot.json");
      fs.writeFileSync(slotFile, JSON.stringify({ v: 1, kind: "gate-slot", pid: 999_995, host: os.hostname(), startId: "s", token: "held", createdAt: "t" }));
      const ctx = { root: dir, paths: new Paths(dir), config: defaultConfig() } as unknown as Ctx;
      const cfg = defaultConfig();
      cfg.build.serialGates = true;
      let waiting = false;
      let resolved = false;
      let gateRan = false;
      const runRoleFn = vi.fn(async () => {
        await withGateSlot(cfg, async () => void (gateRan = true), {
          dir: slotDir, pid: 760_001, isAlive: () => true, startIdentity: () => "s", env: {}, log: () => {}, warn: () => {}, onWaiting: () => void (waiting = true),
        });
        resolved = true;
        return baseResult({ roleKind: "evaluator", verdict: { verdict: "pass", weightedTotal: 90, blocking: [], assertions: [] } as any });
      });
      const notes: { method: string }[] = [];
      const deps = { loadCtxFn: (async () => ctx) as never, autoProbeFn: (async () => {}) as never, runRoleFn: runRoleFn as never, promptDriftFn: (async () => []) as never };
      const extra = { sendNotification: async (n: { method: string }) => void notes.push(n), _meta: { progressToken: "tok" } };
      const p = handleRunRole(dir, { roleKind: "evaluator" }, extra, deps);
      await vi.advanceTimersByTimeAsync(2 * HEARTBEAT_INTERVAL_MS + 5_000);
      expect(waiting).toBe(true);
      expect(resolved).toBe(false);
      expect(gateRan).toBe(false);
      expect(notes.filter((n) => n.method === "notifications/progress").length).toBeGreaterThanOrEqual(2);
      fs.rmSync(slotFile); // the other grade's gate finishes
      await vi.advanceTimersByTimeAsync(2 * GATE_SLOT_POLL_MS);
      const res = await p;
      expect(res.isError).toBeUndefined();
      expect(gateRan).toBe(true);
      expect(resolved).toBe(true);
    } finally {
      vi.useRealTimers();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(slotDir, { recursive: true, force: true });
    }
  });
});
