import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateItem } from "../src/build/evaluate.ts";
import { parseVerdict, runRole } from "../src/build/roleRun.ts";
import { renderPatchFeedback } from "../src/build/feedback.ts";
import {
  redactAssertion,
  redactAssertionId,
  redactRawAssertionIds,
  structuredEvidenceFrom,
  structuredEvidenceLines,
  STRUCTURED_FIELD_MAX_CHARS,
} from "../src/build/structuredEvidence.ts";
import { buildRunRolePayload } from "../src/mcp/runRoleServer.ts";
import { toParentSummary } from "../conductors/core/summary.ts";
import type { IntegrityDeps } from "../src/build/integrity.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { Verdict, WorkItem } from "../src/build/types.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

// U6 — structured evidence (`expected`/`actual`/`repro`/`files`) on verdict assertions, through BOTH
// verdict paths. Sessions are injected fakes: no live model call, no CLI/tsx spawn.

const HOLD = "The archive must round-trip every symlink without dereferencing it.";
const ITEM: WorkItem = { id: "item-001", title: "t", summary: "", dependsOn: [], rationale: "" };
const cleanIntegrityDeps: IntegrityDeps = { listArtifactFiles: () => [], readFile: () => null, writeFile: () => {}, removeFile: () => {} };

async function makeCtx(holdout = false): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-structev-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  const ctx: Ctx = { root: dir, paths, config: defaultConfig(), store: StateStore.create(paths, "greenfield") };
  if (holdout) fs.writeFileSync(paths.holdout, `# Holdout\n\n- ${HOLD}\n`);
  return { ctx, dir };
}

function session(resultText: string) {
  const calls: RunSessionParams[] = [];
  const fn = async (p: RunSessionParams): Promise<RunResult> => {
    calls.push(p);
    return { ok: true, subtype: "success", resultText, sessionId: "s", costUsd: 0, tokens: 1, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "" };
  };
  return { calls, fn };
}

function verdictJson(assertions: unknown[], over: Record<string, unknown> = {}): string {
  const body = {
    assertions,
    scores: { design: 70, originality: 70, craft: 70, functionality: 90 },
    verdict: "fail",
    blocking: ["fix it"],
    notes: "n",
    ...over,
  };
  return "```json\n" + JSON.stringify(body) + "\n```";
}

async function evaluate(ctx: Ctx, dir: string, text: string) {
  return evaluateItem({
    ctx,
    item: ITEM,
    contractText: "contract",
    workspaceDir: dir,
    round: 1,
    traceDir: path.join(dir, "trace"),
    traceSeq: 1,
    runSessionFn: session(text).fn,
    integrityDeps: cleanIntegrityDeps,
  });
}

const FIELDS = { expected: "5", actual: "3", repro: "npm test -- x", files: ["src/a.ts:12"] };
const STRUCTURED_JSON = verdictJson([
  { id: 1, pass: false, evidence: "boom", ...FIELDS },
  { id: 2, pass: true, evidence: "ok" },
]);

/** The `## Failed assertions` section body of a verdict markdown file (up to the next blank line). */
function failedSection(md: string): string {
  const after = md.slice(md.indexOf("## Failed assertions"));
  return after.slice(after.indexOf("\n") + 1).split("\n\n")[0]!;
}

describe("U6 parsing — both verdict paths", () => {
  it("(1) interactive parseVerdict carries the four fields verbatim; a no-field assertion keeps exactly id/pass/evidence", async () => {
    const { ctx, dir } = await makeCtx();
    const v = parseVerdict(ctx, STRUCTURED_JSON);
    expect(v.assertions[0]).toEqual({ id: 1, pass: false, evidence: "boom", ...FIELDS });
    expect(Object.keys(v.assertions[1]!).sort()).toEqual(["evidence", "id", "pass"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(2) autonomous evaluateItem carries the same fields; a no-field assertion keeps exactly id/pass/evidence", async () => {
    const { ctx, dir } = await makeCtx();
    const out = await evaluate(ctx, dir, STRUCTURED_JSON);
    expect(out.verdict.assertions[0]).toEqual({ id: 1, pass: false, evidence: "boom", ...FIELDS });
    expect(Object.keys(out.verdict.assertions[1]!).sort()).toEqual(["evidence", "id", "pass"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const MALFORMED = verdictJson([
    { id: 1, pass: false, evidence: "e1", expected: 42, actual: null, repro: {}, files: "a.ts" },
    { id: 2, pass: false, evidence: "e2", files: [1, "", "ok.ts"], actual: "y".repeat(10_000) },
    { id: 3, pass: false, evidence: "e3", files: Array.from({ length: 25 }, (_, i) => `f${i}.ts`) },
    { id: 4, pass: false, evidence: "e4", expected: "   ", files: [] },
  ]);
  function expectSanitized(assertions: Verdict["assertions"]): void {
    expect(assertions.map((a) => [a.id, a.pass, a.evidence])).toEqual([
      [1, false, "e1"],
      [2, false, "e2"],
      [3, false, "e3"],
      [4, false, "e4"],
    ]);
    expect(Object.keys(assertions[0]!).sort()).toEqual(["evidence", "id", "pass"]);
    expect(assertions[1]!.files).toEqual(["ok.ts"]);
    expect(assertions[1]!.actual!.length).toBeLessThanOrEqual(2000);
    expect(assertions[2]!.files!.length).toBe(20);
    expect(Object.keys(assertions[3]!).sort()).toEqual(["evidence", "id", "pass"]); // whitespace / empty dropped
  }

  it("(3) malformed values never crash either parser — wrong types dropped, oversized capped", async () => {
    const { ctx, dir } = await makeCtx();
    expectSanitized(parseVerdict(ctx, MALFORMED).assertions);
    expectSanitized((await evaluate(ctx, dir, MALFORMED)).verdict.assertions);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("structuredEvidenceFrom never throws on non-object input and caps files entries", () => {
    for (const raw of [null, undefined, 3, "x", [], [1, 2], true]) expect(structuredEvidenceFrom(raw)).toEqual({});
    expect(structuredEvidenceFrom({ files: ["z".repeat(500)] }).files![0]!.length).toBe(300);
    expect(structuredEvidenceFrom({ repro: "r".repeat(3000) }).repro!.length).toBe(STRUCTURED_FIELD_MAX_CHARS);
  });

  it("(4) scoring is unchanged by the fields on both paths (verdict, scores, weightedTotal, un-run ids)", async () => {
    const { ctx, dir } = await makeCtx();
    const plain = [
      { id: 1, pass: false, evidence: "boom" },
      { id: 2, pass: true, evidence: "ok" },
      { id: 3, pass: false, evidence: "EPERM" },
    ];
    const rich = plain.map((a) => (a.pass ? a : { ...a, ...FIELDS }));
    const pick = (v: Verdict) => ({ verdict: v.verdict, scores: v.scores, weightedTotal: v.weightedTotal, unrun: v.unrunAssertionIds });
    for (const over of [{ unrunAssertionIds: [3] }, { verdict: "pass", unrunAssertionIds: [] }]) {
      const a = verdictJson(plain, over);
      const b = verdictJson(rich, over);
      expect(pick(parseVerdict(ctx, b))).toEqual(pick(parseVerdict(ctx, a)));
      expect(pick((await evaluate(ctx, dir, b)).verdict)).toEqual(pick((await evaluate(ctx, dir, a)).verdict));
    }
    // The anchor cap actually fired (so the comparison isn't vacuous): 1/2 runnable passed → ≤ 50.
    expect(parseVerdict(ctx, verdictJson(rich, { unrunAssertionIds: [3] })).scores.functionality).toBe(50);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("U6 holdout redaction — every structured field", () => {
  const KEYS = ["expected", "actual", "repro", "files"] as const;
  /** A failed assertion with HOLD planted ONLY in `field`, plus a non-holdout control in a sibling. */
  function planted(field: (typeof KEYS)[number]) {
    const control = field === "expected" ? "actual" : "expected";
    const controlValue = "control value survives verbatim";
    const a: Record<string, unknown> = { id: 1, pass: false, evidence: "boom", [control]: controlValue };
    a[field] = field === "files" ? [`docs/${HOLD}`, "src/keep.ts"] : `saw: ${HOLD}`;
    return { json: verdictJson([a, { id: 2, pass: true, evidence: "ok" }]), control, controlValue };
  }

  it.each(KEYS)("(9) autonomous path: holdout in `%s` never reaches the verdict, the verdict file or the feedback", async (field) => {
    const { ctx, dir } = await makeCtx(true);
    const { json, control, controlValue } = planted(field);
    const out = await evaluate(ctx, dir, json);
    const file = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    const feedback = renderPatchFeedback(out.verdict);
    for (const surface of [JSON.stringify(out.verdict), file, feedback]) {
      expect(surface).not.toContain(HOLD);
      expect(surface).toContain("[redacted: holdout]");
    }
    expect((out.verdict.assertions[0] as Record<string, unknown>)[control]).toBe(controlValue);
    expect(feedback).toContain(controlValue);
    if (field === "files") expect(out.verdict.assertions[0]!.files![1]).toBe("src/keep.ts");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(KEYS)("(10) interactive path: holdout in `%s` never reaches the verdict, verdict file, envelope or parent summary", async (field) => {
    const { ctx, dir } = await makeCtx(true);
    const { json, control, controlValue } = planted(field);
    const r = await runRole({ ctx, roleKind: "evaluator", brief: "grade", runSessionFn: session(json).fn });
    const payload = buildRunRolePayload(r, 75);
    const summary = toParentSummary(payload);
    const surfaces = [
      JSON.stringify(r.verdict),
      fs.readFileSync(r.verdictPath!, "utf8"),
      JSON.stringify(payload.failedAssertions),
      JSON.stringify(summary.failedAssertions),
    ];
    for (const surface of surfaces) {
      expect(surface).not.toContain(HOLD);
      expect(surface).toContain("[redacted: holdout]");
    }
    expect((summary.failedAssertions![0] as Record<string, unknown>)[control]).toBe(controlValue);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("redactAssertion rebuilds the exact schema (no stray key) and is a no-op on clean text", () => {
    const a = { id: 1, pass: false, evidence: "e", expected: "x", files: ["a.ts"], holdoutQuote: HOLD } as Verdict["assertions"][number];
    expect(redactAssertion(a, `- ${HOLD}`)).toEqual({ id: 1, pass: false, evidence: "e", expected: "x", files: ["a.ts"] });
  });

  it("a holdout line split across two `files` entries cannot reassemble in the joined render", async () => {
    const commaHold = "Every exported row must keep its order, its encoding and its checksum intact.";
    const [left, right] = commaHold.split(", its encoding");
    const files = [left!, `its encoding${right!}`];
    expect(files.join(", ")).toBe(commaHold); // the fixture really reassembles
    const red = redactAssertion({ id: 1, pass: false, evidence: "e", files }, `- ${commaHold}`);
    expect(red.files).toEqual(["[redacted: holdout]"]);
    // End-to-end through the autonomous path: verdict file + feedback stay clean.
    const { ctx, dir } = await makeCtx();
    fs.writeFileSync(ctx.paths.holdout, `# Holdout\n\n- ${commaHold}\n`);
    const out = await evaluate(ctx, dir, verdictJson([{ id: 1, pass: false, evidence: "boom", files }]));
    expect(renderPatchFeedback(out.verdict)).not.toContain(commaHold);
    expect(fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8")).not.toContain(commaHold);
    // A clean multi-entry list is untouched.
    expect(redactAssertion({ id: 1, pass: false, evidence: "e", files: ["a.ts", "b.ts"] }, `- ${commaHold}`).files).toEqual(["a.ts", "b.ts"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a parse-capped field ending mid-holdout-line does not leak the fragment", () => {
    const fragment = HOLD.slice(0, 40);
    const raw = "q".repeat(STRUCTURED_FIELD_MAX_CHARS - fragment.length) + HOLD; // the cap cuts HOLD mid-way
    const parsed = structuredEvidenceFrom({ actual: raw });
    expect(parsed.actual!.endsWith(fragment)).toBe(true);
    const red = redactAssertion({ id: 1, pass: false, evidence: "", ...parsed }, `- ${HOLD}`);
    expect(red.actual).not.toContain(fragment);
    expect(red.actual!.endsWith("[redacted: holdout]")).toBe(true);
    // An UNcapped value ending in the same prefix is left alone (no over-redaction).
    expect(redactAssertion({ id: 1, pass: false, evidence: "", actual: `x ${fragment}` }, `- ${HOLD}`).actual).toBe(`x ${fragment}`);
  });
});

describe("U6 persisted markdown + envelope", () => {
  const SUB = "- #1: boom\n  expected: 5\n  actual: 3\n  repro: npm test -- x\n  files: src/a.ts:12";
  const PLAIN_JSON = verdictJson([
    { id: 1, pass: false, evidence: "boom" },
    { id: 2, pass: true, evidence: "ok" },
  ]);

  it("(12) autonomous verdict file: sub-lines under `- #1: boom`; exactly the bullet with no fields", async () => {
    const { ctx, dir } = await makeCtx();
    await evaluate(ctx, dir, STRUCTURED_JSON);
    expect(failedSection(fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8"))).toBe(SUB);
    await evaluate(ctx, dir, PLAIN_JSON);
    expect(failedSection(fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8"))).toBe("- #1: boom");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(12) interactive verdict file: sub-lines under `- #1: boom`; exactly the bullet with no fields", async () => {
    const { ctx, dir } = await makeCtx();
    const rich = await runRole({ ctx, roleKind: "evaluator", brief: "grade", runSessionFn: session(STRUCTURED_JSON).fn });
    expect(failedSection(fs.readFileSync(rich.verdictPath!, "utf8"))).toBe(SUB);
    const plain = await runRole({ ctx, roleKind: "evaluator", brief: "grade", runSessionFn: session(PLAIN_JSON).fn });
    expect(failedSection(fs.readFileSync(plain.verdictPath!, "utf8"))).toBe("- #1: boom");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("un-run section renders the sub-lines too", async () => {
    const { ctx, dir } = await makeCtx();
    await evaluate(ctx, dir, verdictJson([{ id: 1, pass: false, evidence: "boom", ...FIELDS }], { unrunAssertionIds: [1] }));
    const md = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    expect(md).toContain(`## Un-run assertions (no signal)\n${SUB}\n`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(13) the role envelope's failedAssertions carries all four fields", async () => {
    const { ctx, dir } = await makeCtx();
    const r = await runRole({ ctx, roleKind: "evaluator", brief: "grade", runSessionFn: session(STRUCTURED_JSON).fn });
    const payload = buildRunRolePayload(r, 75);
    expect(payload.failedAssertions).toEqual([{ id: 1, pass: false, evidence: "boom", ...FIELDS }]);
    expect(toParentSummary(payload).failedAssertions).toEqual([{ id: 1, pass: false, evidence: "boom", ...FIELDS }]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("structuredEvidenceLines uncapped returns the evidence verbatim then the ordered sub-lines", () => {
    expect(structuredEvidenceLines({ id: 1, pass: false, evidence: " raw ", files: ["a", "b"], expected: "e" }, undefined)).toEqual([
      " raw ",
      "  expected: e",
      "  files: a, b",
    ]);
  });
});

describe("assertion id redaction (sec-b defense in depth)", () => {
  const H = "# Holdout\n\n- Exports-must-be-byte-identical-always\n- The second holdout check line is here\n";

  it("redactAssertion replaces a string id that is, or is a ≥8-char fragment of, a holdout line — deterministically", () => {
    const whole = redactAssertion({ id: "Exports-must-be-byte-identical-always", pass: false, evidence: "e" }, H).id;
    const frag = redactAssertion({ id: "byte-identical", pass: false, evidence: "e" }, H).id;
    expect(whole).toMatch(/^redacted-[0-9a-f]{8}$/);
    expect(frag).toMatch(/^redacted-[0-9a-f]{8}$/);
    expect(redactAssertionId("byte-identical", H)).toBe(frag); // same key everywhere it is referenced
    expect(redactAssertion({ id: frag, pass: false, evidence: "e" }, H).id).toBe(frag); // idempotent
  });

  it("numbers and holdout-free short labels pass through", () => {
    for (const id of [3, "6b", "H4", "A-12"]) expect(redactAssertion({ id, pass: false, evidence: "e" }, H).id).toBe(id);
  });

  it("redactRawAssertionIds scrubs every literal of an unsafe raw id (id field + un-run refs), leaving safe ids", () => {
    const raw = JSON.stringify({ assertions: [{ id: "6b" }, { id: "H4 :: secret words" }, { id: 7 }], unrunAssertionIds: ["H4 :: secret words"] });
    const out = redactRawAssertionIds(raw);
    expect(out).not.toContain("secret words");
    expect(out).toContain('"id":"6b"');
    expect(out).toContain('"id":7');
    expect(out.match(/\[redacted: unsafe id\]/g)).toHaveLength(2);
    expect(redactRawAssertionIds("no json here")).toBe("no json here");
  });
});
