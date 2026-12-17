import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { failReason, failReasonLine, type FailReasonInput } from "../src/build/failReason.ts";
import { evaluateItem } from "../src/build/evaluate.ts";
import { runRole } from "../src/build/roleRun.ts";
import { buildRunRolePayload, handleRunRole } from "../src/mcp/runRoleServer.ts";
import { PARENT_SAFE_FIELDS, toParentSummary } from "../conductors/core/summary.ts";
import type { Exerciser } from "../src/sdk/exercise.ts";
import type { IntegrityDeps } from "../src/build/integrity.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

const base: FailReasonInput = { verdict: "fail", modelVerdict: "pass", weightedTotal: 83.9, threshold: 75, exerciseStatus: "ran", assertionCount: 6, unrunAssertionIds: [] };

describe("failReason — pure, from the decision inputs", () => {
  it("a pass has no reason (and no verdict-file line)", () => {
    expect(failReason({ ...base, verdict: "pass" })).toBeUndefined();
    expect(failReasonLine(undefined)).toBe("");
  });

  it("model said fail → names that", () => {
    expect(failReason({ ...base, modelVerdict: "fail" })).toBe("fail: model said fail");
  });

  it("below threshold → names score and threshold", () => {
    expect(failReason({ ...base, modelVerdict: "fail", weightedTotal: 61.25 })).toBe("fail: model said fail; below threshold (61.3 < 75)");
    // A model pass under the threshold is an override and does not claim ≥.
    expect(failReason({ ...base, weightedTotal: 70 })).toBe("overridden to fail: below threshold (70 < 75) (model said pass)");
  });

  it("exercise blocked with the model saying pass → an override naming the un-run ids", () => {
    expect(failReason({ ...base, exerciseStatus: "blocked", unrunAssertionIds: [5, 6] })).toBe(
      "overridden to fail: exercise blocked; un-run #5, #6 (model said pass, 83.9 ≥ 75)"
    );
  });

  it("every assertion un-run → names that", () => {
    expect(failReason({ ...base, assertionCount: 2, unrunAssertionIds: [1, "6b"] })).toBe(
      "overridden to fail: every assertion un-run; un-run #1, #6b (model said pass, 83.9 ≥ 75)"
    );
  });

  it("several causes at once → all named, in a fixed order", () => {
    expect(
      failReason({ ...base, modelVerdict: "fail", weightedTotal: 40, exerciseStatus: "blocked", assertionCount: 2, unrunAssertionIds: [1, 2], integrityViolations: 1 })
    ).toBe("fail: model said fail; below threshold (40 < 75); exercise blocked; every assertion un-run; un-run #1, #2; integrity violation (1 artifact file(s) reverted)");
    expect(failReason({ ...base, exerciseStatus: "blocked", weightedTotal: 50, unobservedPass: true })).toBe(
      "overridden to fail: below threshold (50 < 75); exercise blocked; unobserved pass (no mcp__exercise__ activity) (model said pass)"
    );
  });

  it("no parseable verdict → says so (no threshold noise)", () => {
    expect(failReason({ ...base, modelVerdict: undefined, weightedTotal: 0 })).toBe("fail: no parseable verdict");
  });

  it("ids only: unsafe ids are dropped, holdout-bearing ones redacted, duplicates folded, long lists capped", () => {
    const holdoutText = "# Holdout\n\n- secret-holdout-label must hold\n";
    const r = failReason({
      ...base,
      exerciseStatus: "blocked",
      unrunAssertionIds: ["secret-holdout-label", "free text: with spaces", 3, "3", 0] as never,
      holdoutText,
    })!;
    expect(r).not.toContain("secret-holdout-label");
    expect(r).not.toContain("free text");
    expect(r).toMatch(/un-run #redacted-[0-9a-f]{8}, #3 \(/);
    const many = failReason({ ...base, exerciseStatus: "blocked", unrunAssertionIds: Array.from({ length: 13 }, (_, i) => i + 1) })!;
    expect(many).toContain("#10 (+3 more)");
    expect(many).not.toContain("#11");
  });

  it("submodule integrity entries are counted apart from artifact files (submodule-only, mixed)", () => {
    const only = failReason({ ...base, integritySubmodules: 1 })!;
    expect(only).toBe("overridden to fail: integrity violation (1 submodule(s) changed) (model said pass, 83.9 ≥ 75)");
    expect(only).not.toContain("artifact file(s)");
    expect(failReason({ ...base, integrityViolations: 1, integritySubmodules: 1 })).toBe(
      "overridden to fail: integrity violation (1 artifact file(s) reverted, 1 submodule(s) changed) (model said pass, 83.9 ≥ 75)"
    );
  });
});

// ── Both verdict writers ──────────────────────────────────────────────────────────────────────────

async function makeCtx(): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-failreason-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  fs.writeFileSync(paths.holdout, "# Holdout\n\n- The export must be byte-identical to the original file.\n");
  return { ctx: { root: dir, paths, config: defaultConfig(), store: StateStore.create(paths, "greenfield") }, dir };
}

/** The model's 83.9 pass with #5/#6 un-run (weights .25/.15/.3/.3 → 83.9). */
const BLOCKED_PASS_JSON =
  '```json\n{"assertions":[{"id":1,"pass":true,"evidence":"ok"},{"id":5,"pass":false,"evidence":"The export must be byte-identical to the original file — could not run"},{"id":6,"pass":false,"evidence":"no sim"}],' +
  '"unrunAssertionIds":[5,6],"scores":{"design":85,"originality":70,"craft":86,"functionality":88},"verdict":"pass","exerciseStatus":"blocked","blocking":[],"notes":"n"}\n```';
const PASS_JSON =
  '```json\n{"assertions":[{"id":1,"pass":true,"evidence":"ok"}],"scores":{"design":90,"originality":90,"craft":90,"functionality":90},"verdict":"pass","blocking":[],"notes":"n"}\n```';

function recorder(text: string) {
  const calls: RunSessionParams[] = [];
  const fn = async (p: RunSessionParams): Promise<RunResult> => {
    calls.push(p);
    return { ok: true, subtype: "success", resultText: text, sessionId: "e", costUsd: 0, tokens: 1, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "" };
  };
  return { calls, fn };
}
const stubExerciser = (status: "blocked" | "ran"): Exerciser => ({ mcpServers: {}, allowedTools: ["mcp__exercise__run_command"], guidance: "", exerciseStatus: () => status });
const cleanIntegrity: IntegrityDeps = { listArtifactFiles: () => [], readFile: () => null, writeFile: () => {}, removeFile: () => {} };
const WANT = "overridden to fail: exercise blocked; un-run #5, #6 (model said pass, 83.9 ≥ 75)";

function linesAfterVerdict(md: string): [string, string] {
  const lines = md.split("\n");
  const i = lines.findIndex((l) => l.startsWith("- verdict:"));
  return [lines[i]!, lines[i + 1]!];
}

describe("verdict files — the reason sits right under `- verdict:` on a fail, nothing on a pass", () => {
  const evaluate = (ctx: Ctx, dir: string, text: string, status: "blocked" | "ran") =>
    evaluateItem({
      ctx, item: { id: "item-001", title: "t", summary: "", dependsOn: [], rationale: "" }, contractText: "contract",
      workspaceDir: dir, round: 1, traceDir: path.join(dir, "trace"), traceSeq: 1, runSessionFn: recorder(text).fn,
      integrityDeps: cleanIntegrity, buildExerciserFn: () => stubExerciser(status),
    });

  it("sparra build (evaluate.ts)", async () => {
    const { ctx, dir } = await makeCtx();
    const out = await evaluate(ctx, dir, BLOCKED_PASS_JSON, "blocked");
    expect(out.verdict.verdict).toBe("fail");
    expect(out.verdict.failReason).toBe(WANT);
    const md = fs.readFileSync(ctx.paths.verdictFile("item-001", 1), "utf8");
    expect(linesAfterVerdict(md)).toEqual(["- verdict: **fail**", `- fail reason: ${WANT}`]);

    const pass = await evaluate(ctx, dir, PASS_JSON, "ran");
    expect(pass.verdict.verdict).toBe("pass");
    expect(pass.verdict.failReason).toBeUndefined();
    const passMd = fs.readFileSync(ctx.paths.verdictFile("item-001", 1), "utf8");
    expect(passMd).not.toContain("fail reason");
    expect(linesAfterVerdict(passMd)[1]).toMatch(/^- weighted total:/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("sparra build: an unobserved pass demoted by the harness names that", async () => {
    const { ctx, dir } = await makeCtx();
    const out = await evaluateItem({
      ctx, item: { id: "item-001", title: "t", summary: "", dependsOn: [], rationale: "" }, contractText: "contract",
      workspaceDir: dir, round: 1, traceDir: path.join(dir, "trace"), traceSeq: 1, runSessionFn: recorder(PASS_JSON).fn,
      integrityDeps: cleanIntegrity, buildExerciserFn: () => ({ ...stubExerciser("ran"), exerciseStatus: () => "none" }),
    });
    expect(out.verdict.failReason).toBe("overridden to fail: unobserved pass (no mcp__exercise__ activity) (model said pass, 90 ≥ 75)");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("role-runs (roleRun.ts): both the auto-persisted verdict and --out", async () => {
    const { ctx, dir } = await makeCtx();
    const out = path.join(dir, "verdict-out.md");
    const r = await runRole({ ctx, roleKind: "evaluator", brief: "grade", out, runSessionFn: recorder(BLOCKED_PASS_JSON).fn, buildExerciserFn: () => stubExerciser("blocked") });
    expect(r.verdict!.failReason).toBe(WANT);
    for (const file of [r.verdictPath!, out]) {
      expect(linesAfterVerdict(fs.readFileSync(file, "utf8"))).toEqual(["- verdict: **fail**", `- fail reason: ${WANT}`]);
    }
    const pass = await runRole({ ctx, roleKind: "evaluator", brief: "grade", runSessionFn: recorder(PASS_JSON).fn, buildExerciserFn: () => stubExerciser("ran") });
    expect(pass.verdict!.failReason).toBeUndefined();
    expect(fs.readFileSync(pass.verdictPath!, "utf8")).not.toContain("fail reason");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ── Envelope ──────────────────────────────────────────────────────────────────────────────────────

describe("envelope — one optional failReason, allowlisted, holdout-free", () => {
  it("the MCP result carries it for an evaluator fail (and the parent summary keeps it); a pass has none", async () => {
    const { ctx, dir } = await makeCtx();
    const call = (text: string, status: "blocked" | "ran") =>
      handleRunRole(dir, { roleKind: "evaluator", brief: "grade" }, undefined, {
        loadCtxFn: (async () => ctx) as never,
        autoProbeFn: async () => {},
        promptDriftFn: (async () => []) as never,
        runRoleFn: (req) => runRole({ ...req, runSessionFn: recorder(text).fn, buildExerciserFn: () => stubExerciser(status) }),
      });
    const fail = JSON.parse((await call(BLOCKED_PASS_JSON, "blocked")).content[0]!.text);
    expect(fail.verdict).toBe("fail");
    expect(fail.failReason).toBe(WANT);
    expect(toParentSummary(fail).failReason).toBe(WANT);
    // Ids and numbers only: no assertion evidence, no holdout text.
    expect(fail.failReason).not.toMatch(/byte-identical|could not run|no sim/);
    const pass = JSON.parse((await call(PASS_JSON, "ran")).content[0]!.text);
    expect("failReason" in pass).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a holdout-quoting id never reaches the envelope verbatim", async () => {
    const { ctx, dir } = await makeCtx();
    fs.writeFileSync(ctx.paths.holdout, "# Holdout\n\n- H-secret-export-check\n");
    const json =
      '```json\n{"assertions":[{"id":"H-secret-export-check","pass":false,"evidence":"x"}],"unrunAssertionIds":["H-secret-export-check"],' +
      '"scores":{"design":90,"originality":90,"craft":90,"functionality":90},"verdict":"pass","exerciseStatus":"blocked","blocking":[],"notes":""}\n```';
    const r = await runRole({ ctx, roleKind: "evaluator", brief: "grade", runSessionFn: recorder(json).fn, buildExerciserFn: () => stubExerciser("blocked") });
    const payload = buildRunRolePayload(r, 75);
    expect(payload.failReason).toMatch(/^overridden to fail: exercise blocked; every assertion un-run; un-run #redacted-[0-9a-f]{8} \(/);
    expect(JSON.stringify(toParentSummary(payload))).not.toContain("H-secret-export-check");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the allowlist gains exactly failReason", () => {
    expect(PARENT_SAFE_FIELDS.filter((f) => f === "failReason")).toHaveLength(1);
    expect(PARENT_SAFE_FIELDS.indexOf("failReason")).toBe(PARENT_SAFE_FIELDS.indexOf("verdict") + 1);
  });
});
