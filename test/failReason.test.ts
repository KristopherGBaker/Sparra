import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { failReason, failReasonLine, type FailReasonInput } from "../src/build/failReason.ts";
import { unrunShare, unrunShareFromCounts } from "../src/build/unrunShare.ts";

describe("rr-evidence — the inspect un-run rule and the unfinished test gate", () => {
  it("A12: inspect is exempt from mostlyUnrun only; exercise/evidence unchanged; allUnrun ungraded everywhere", () => {
    for (const mode of ["exercise", "evidence", undefined] as const) expect(unrunShareFromCounts(15, 16, 0.5, mode).ungraded).toBe(true);
    expect(unrunShareFromCounts(15, 16, 0.5, "inspect")).toMatchObject({ ungraded: false, mostlyUnrun: true, allUnrun: false });
    for (const mode of ["exercise", "evidence", "inspect", undefined] as const) expect(unrunShareFromCounts(16, 16, 0.5, mode).ungraded).toBe(true);
    const assertions = Array.from({ length: 16 }, (_, i) => ({ id: i + 1 }));
    const unrun = assertions.slice(1).map((a) => a.id);
    expect(unrunShare(assertions, unrun, 0.5, "inspect").ungraded).toBe(false);
    expect(unrunShare(assertions, unrun, 0.5, "evidence").ungraded).toBe(true);
  });

  it("failReason: never `ungraded` in inspect; names an unfinished test gate", () => {
    const base: FailReasonInput = {
      verdict: "fail", modelVerdict: "fail", weightedTotal: 50, threshold: 75, assertionCount: 16,
      unrunAssertionIds: Array.from({ length: 15 }, (_, i) => i + 2),
    };
    expect(failReason({ ...base, evaluatorMode: "inspect" })).not.toContain("ungraded");
    expect(failReason({ ...base, evaluatorMode: "exercise" })).toContain("ungraded: 15/16");
    const unfinished = failReason({
      verdict: "fail", modelVerdict: "pass", weightedTotal: 90, threshold: 75, assertionCount: 1,
      unfinishedTestGates: ["`make test FILTER=A` (timed out after 300s)"],
    });
    expect(unfinished).toBe("overridden to fail: unfinished test gate: `make test FILTER=A` (timed out after 300s) (model said pass, 90 ≥ 75)");
  });

  it("failReason: every assertion resting on conductor evidence (fk-unrun), in both wrappers; fewer is no cause", () => {
    const base: FailReasonInput = { verdict: "fail", weightedTotal: 90, threshold: 75, assertionCount: 5, unrunAssertionIds: [] };
    expect(failReason({ ...base, modelVerdict: "pass", conductorEvidenceCount: 5 })).toBe(
      "overridden to fail: conductor evidence only: 5/5 assertions rest on conductor evidence (model said pass, 90 ≥ 75)"
    );
    expect(failReason({ ...base, modelVerdict: "fail", conductorEvidenceCount: 5 })).toBe(
      "fail: model said fail; conductor evidence only: 5/5 assertions rest on conductor evidence"
    );
    expect(failReason({ ...base, modelVerdict: "fail", conductorEvidenceCount: 4 })).toBe("fail: model said fail");
    expect(failReason({ ...base, modelVerdict: "fail", assertionCount: 0, conductorEvidenceCount: 0 })).toBe("fail: model said fail");
  });

  it("failReason: lifted + every other assertion un-run is conductor evidence only; one judge-graded assertion is no cause", () => {
    const base: FailReasonInput = { verdict: "fail", weightedTotal: 90, threshold: 75, assertionCount: 5, unrunAssertionIds: [5] };
    expect(failReason({ ...base, modelVerdict: "pass", conductorEvidenceCount: 4 })).toBe(
      "overridden to fail: conductor evidence only: 4/5 assertions rest on conductor evidence, 1 un-run (model said pass, 90 ≥ 75)"
    );
    expect(failReason({ ...base, modelVerdict: "fail", conductorEvidenceCount: 4 })).toBe(
      "fail: model said fail; conductor evidence only: 4/5 assertions rest on conductor evidence, 1 un-run"
    );
    expect(failReason({ ...base, modelVerdict: "fail", conductorEvidenceCount: 3 })).toBe("fail: model said fail");
    // Every assertion un-run, none lifted: the un-run cause, not this one.
    expect(failReason({ ...base, modelVerdict: "fail", unrunAssertionIds: [1, 2, 3, 4, 5], conductorEvidenceCount: 0 })).not.toContain("conductor evidence only");
  });
});
import { SILVERPOINT, unrunVerdictJson } from "./helpers/unrunFixture.ts";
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

// ── Mostly-unrun verdicts are ungraded (evaluator.maxUnrunFraction) ─────────────────────────────

describe("unrunShare — the one all-/mostly-un-run rule", () => {
  it("count core: strict > the fraction; all-un-run is the 1.0 edge; zero assertions is never ungraded", () => {
    expect(unrunShareFromCounts(12, 24, 0.5)).toEqual({ unrun: 12, total: 24, allUnrun: false, mostlyUnrun: false, ungraded: false });
    expect(unrunShareFromCounts(13, 24, 0.5)).toMatchObject({ mostlyUnrun: true, allUnrun: false, ungraded: true });
    expect(unrunShareFromCounts(24, 24, 1)).toMatchObject({ mostlyUnrun: false, allUnrun: true, ungraded: true });
    expect(unrunShareFromCounts(23, 24, 1)).toMatchObject({ ungraded: false });
    expect(unrunShareFromCounts(0, 24, 0)).toMatchObject({ ungraded: false });
    expect(unrunShareFromCounts(1, 24, 0)).toMatchObject({ mostlyUnrun: true });
    expect(unrunShareFromCounts(0, 0, 0)).toMatchObject({ ungraded: false });
    expect(unrunShareFromCounts(30, 24)).toMatchObject({ unrun: 24, allUnrun: true }); // clamped; default 0.5
  });

  it("list form counts by key — 7 and '7' match, a duplicate or stray id never double-counts", () => {
    const as = [{ id: 7 }, { id: 8 }, { id: "6b" }];
    expect(unrunShare(as, ["7", 7, 99], 0.5)).toMatchObject({ unrun: 1, total: 3, ungraded: false });
    expect(unrunShare(as, ["7", "6b"], 0.5)).toMatchObject({ unrun: 2, mostlyUnrun: true });
  });
});

describe("failReason — ungraded (mostly un-run)", () => {
  const sp: FailReasonInput = {
    verdict: "fail", modelVerdict: "pass", weightedTotal: 80.1, threshold: 75, exerciseStatus: "ran",
    assertionCount: 24, unrunAssertionIds: Array.from({ length: 22 }, (_, i) => i + 3), maxUnrunFraction: 0.5,
  };

  it("the Silverpoint verdict (22/24 un-run, model pass 80.1) is an override naming the share", () => {
    const r = failReason(sp)!;
    expect(r.startsWith("overridden to fail:")).toBe(true);
    expect(r).toContain("ungraded: 22/24 assertions un-run (> 50%)");
    expect(r).toBe("overridden to fail: ungraded: 22/24 assertions un-run (> 50%) (model said pass, 80.1 ≥ 75)");
    expect(failReason({ ...sp, maxUnrunFraction: 0.333 })).toContain("(> 33%)");
  });

  it("all-un-run keeps its own text (no `ungraded`), a pass has no reason, blocked keeps its text", () => {
    const all = failReason({ ...sp, unrunAssertionIds: Array.from({ length: 24 }, (_, i) => i + 1) })!;
    expect(all).toContain("every assertion un-run");
    expect(all).not.toContain("ungraded");
    expect(failReason({ ...sp, verdict: "pass" })).toBeUndefined();
    expect(failReason({ ...sp, exerciseStatus: "blocked" })).not.toContain("ungraded");
    // Defaults to 0.5 when the caller passes no fraction.
    expect(failReason({ ...sp, maxUnrunFraction: undefined })).toContain("ungraded: 22/24");
  });
});

describe("both verdict paths force an ungraded pass to fail", () => {
  const item = { id: "item-001", title: "t", summary: "", dependsOn: [], rationale: "" };
  const viaEvaluate = async (ctx: Ctx, dir: string, total: number, unrun: number) => {
    const out = await evaluateItem({
      ctx, item, contractText: "contract", workspaceDir: dir, round: 1, traceDir: path.join(dir, "trace"), traceSeq: 1,
      runSessionFn: recorder(unrunVerdictJson(total, unrun)).fn, integrityDeps: cleanIntegrity, buildExerciserFn: () => stubExerciser("ran"),
    });
    return { verdict: out.verdict, md: fs.readFileSync(ctx.paths.verdictFile("item-001", 1), "utf8") };
  };
  const viaRunRole = async (ctx: Ctx, _dir: string, total: number, unrun: number) => {
    const r = await runRole({ ctx, roleKind: "evaluator", brief: "grade", runSessionFn: recorder(unrunVerdictJson(total, unrun)).fn, buildExerciserFn: () => stubExerciser("ran") });
    return { verdict: r.verdict!, md: fs.readFileSync(r.verdictPath!, "utf8") };
  };

  for (const [name, run] of [["sparra build (evaluateItem)", viaEvaluate], ["role-run (runRole core)", viaRunRole]] as const) {
    it(`${name}: the Silverpoint fixture → fail with the ungraded reason in the verdict and the file`, async () => {
      const { ctx, dir } = await makeCtx();
      const { verdict, md } = await run(ctx, dir, SILVERPOINT.total, SILVERPOINT.unrun);
      expect(verdict.weightedTotal).toBe(SILVERPOINT.weightedTotal);
      expect(verdict.verdict).toBe("fail");
      expect(verdict.failReason).toContain("ungraded: 22/24");
      expect(verdict.failReason).toBe("overridden to fail: ungraded: 22/24 assertions un-run (> 50%) (model said pass, 80.1 ≥ 75)");
      expect(md).toContain(`- fail reason: ${verdict.failReason}`);
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it(`${name}: boundaries — strict >, configured fraction, and the 0 / 1 edges`, async () => {
      const { ctx, dir } = await makeCtx();
      const grade = async (unrun: number, max: number) => {
        ctx.config.evaluator.maxUnrunFraction = max;
        return (await run(ctx, dir, 24, unrun)).verdict;
      };
      expect((await grade(12, 0.5)).verdict).toBe("pass"); // exactly 50% is not ABOVE 50%
      const thirteen = await grade(13, 0.5);
      expect(thirteen.verdict).toBe("fail");
      expect(thirteen.failReason).toContain("ungraded: 13/24 assertions un-run (> 50%)");
      expect((await grade(22, 0.95)).verdict).toBe("pass");
      expect((await grade(1, 0)).verdict).toBe("fail");
      expect((await grade(0, 0)).verdict).toBe("pass");
      expect((await grade(23, 1)).verdict).toBe("pass");
      const all = await grade(24, 1);
      expect(all.verdict).toBe("fail");
      expect(all.failReason).toContain("every assertion un-run");
      expect(all.failReason).not.toContain("ungraded");
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }
});
