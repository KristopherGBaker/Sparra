import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentRequest } from "../src/sdk/backend.ts";

/**
 * The Claude backend's native structured output (sdk.d.ts `Options.outputFormat: OutputFormat`
 * = `JsonSchemaOutputFormat { type: 'json_schema'; schema }`, `SDKResultSuccess.structured_output`,
 * `SDKResultError` subtype `error_max_structured_output_retries`), driven through `runTask` over a
 * fake `query` stream — no live model.
 */

const sdk = vi.hoisted(() => ({
  /** Options passed to each query() call, in order. */
  calls: [] as any[],
  /** Result message for each query() call (the last repeats). */
  results: [] as Record<string, unknown>[],
}));

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  query: vi.fn(({ options }) => {
    const i = sdk.calls.length;
    sdk.calls.push(options);
    const result = sdk.results[Math.min(i, sdk.results.length - 1)]!;
    return (async function* () {
      yield { type: "system", subtype: "init", session_id: "claude-session", model: "mock" };
      yield { type: "result", session_id: "claude-session", total_cost_usd: 0.01, num_turns: 1, ...result };
    })();
  }),
}));

const { claudeBackend } = await import("../src/sdk/backends/claude.ts");
const { makeBrain } = await import("../src/conduct/brain.ts");
const { buildDecisionRequest } = await import("../src/conduct/decision.ts");

const SCHEMA = { type: "object", required: ["answer"], properties: { answer: { type: "string" } } };
const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-claude-backend-"));
const baseReq = (over: Partial<AgentRequest> = {}): AgentRequest => ({
  role: "tester", prompt: "p", systemPrompt: "SYSTEM", model: "sonnet", cwd: traceDir, traceDir, traceSeq: 1, ...over,
});

beforeEach(() => {
  sdk.calls = [];
  sdk.results = [];
});
afterAll(() => fs.rmSync(traceDir, { recursive: true, force: true }));

describe("Claude backend — native structured output", () => {
  it("advertises the capability", () => {
    expect(claudeBackend.capabilities.outputSchema).toBe(true);
  });

  it("outputSchema → options.outputFormat {type: json_schema, schema}; the system prompt is NOT suffixed", async () => {
    sdk.results = [{ subtype: "success", result: "", structured_output: { answer: "x" } }];
    await claudeBackend.runTask(baseReq({ outputSchema: SCHEMA }));
    expect(sdk.calls).toHaveLength(1);
    expect(sdk.calls[0].outputFormat).toEqual({ type: "json_schema", schema: SCHEMA });
    expect(sdk.calls[0].systemPrompt).toBe("SYSTEM");
  });

  it("no outputSchema → no outputFormat, system prompt unchanged (request shape as before)", async () => {
    sdk.results = [{ subtype: "success", result: "plain text" }];
    const r = await claudeBackend.runTask(baseReq());
    expect("outputFormat" in sdk.calls[0]).toBe(false);
    expect(sdk.calls[0].systemPrompt).toBe("SYSTEM");
    expect(r.ok).toBe(true);
    expect(r.resultText).toBe("plain text");
    expect(r.structured).toBeUndefined();
  });

  it("structured_output sets result.structured (and stands in for an empty result text)", async () => {
    sdk.results = [{ subtype: "success", result: "", structured_output: { answer: "native" } }];
    const r = await claudeBackend.runTask(baseReq({ outputSchema: SCHEMA }));
    expect(r.ok).toBe(true);
    expect(r.structured).toEqual({ answer: "native" });
    expect(JSON.parse(r.resultText)).toEqual({ answer: "native" });
    expect(r.emptyCompletion).toBeUndefined(); // an output-tool turn with no text is not an empty completion
  });

  it("structured_output wins over JSON in the text", async () => {
    sdk.results = [{ subtype: "success", result: '{"answer":"from-text"}', structured_output: { answer: "native" } }];
    const r = await claudeBackend.runTask(baseReq({ outputSchema: SCHEMA }));
    expect(r.structured).toEqual({ answer: "native" });
    expect(r.resultText).toBe('{"answer":"from-text"}');
  });

  it("structured_output absent → the extractJson fallback still sets result.structured from the text", async () => {
    sdk.results = [{ subtype: "success", result: 'Here you go:\n```json\n{"answer":"from-text"}\n```' }];
    const r = await claudeBackend.runTask(baseReq({ outputSchema: SCHEMA }));
    expect(r.ok).toBe(true);
    expect(r.structured).toEqual({ answer: "from-text" });
  });

  it("error_max_structured_output_retries → ok:false, an error naming structured output, no limitHit", async () => {
    sdk.results = [{ subtype: "error_max_structured_output_retries", is_error: true, errors: [] }];
    const r = await claudeBackend.runTask(baseReq({ outputSchema: SCHEMA }));
    expect(r.ok).toBe(false);
    expect(r.subtype).toBe("error_max_structured_output_retries");
    expect(r.errors[0]).toMatch(/structured output/i);
    expect(r.limitHit).toBeUndefined();
    expect(r.hitMaxTurns).toBe(false);
    expect(r.hitBudget).toBe(false);
    expect(r.structured).toBeUndefined();
  });

  it("error_max_structured_output_retries stays a non-limit even when the SDK's errors mention a rate limit", async () => {
    sdk.results = [{ subtype: "error_max_structured_output_retries", is_error: true, errors: ["rate limit"] }];
    const r = await claudeBackend.runTask(baseReq({ outputSchema: SCHEMA }));
    expect(r.ok).toBe(false);
    expect(r.limitHit).toBeUndefined();
  });
});

describe("conduct brain over the Claude backend (native structured output)", () => {
  const req = () => buildDecisionRequest({ seq: 1, unit: "unit-001", kind: "unit-exhausted", nowMs: 0, timeoutSec: 1800 });
  const brain = () =>
    makeBrain({
      runSessionFn: (p) => claudeBackend.runTask(p),
      role: { model: "sonnet" },
      systemPrompt: "sys",
      cwd: traceDir,
      traceDir,
      jsonReask: true,
    });

  it("a valid structured answer is applied with no re-ask; the request carries outputFormat", async () => {
    const option = req().options[0]!;
    sdk.results = [{ subtype: "success", result: "", structured_output: { answer: option, rationale: "r" } }];
    const d = await brain().judge(req());
    expect(d).toEqual({ answer: option, rationale: "r" });
    expect(sdk.calls).toHaveLength(1);
    expect(sdk.calls[0].outputFormat?.type).toBe("json_schema");
  });

  it("malformed answer (not an offered option) → exactly one re-ask, resuming the session → valid answer applied", async () => {
    const option = req().options[0]!;
    sdk.results = [
      { subtype: "success", result: "", structured_output: { answer: "not-an-option" } },
      { subtype: "success", result: "", structured_output: { answer: option } },
    ];
    const d = await brain().judge(req());
    expect(d?.answer).toBe(option);
    expect(sdk.calls).toHaveLength(2);
    expect(sdk.calls[1].resume).toBe("claude-session");
  });

  it("structured-output retries exhausted twice → undefined (the caller's deterministic fallback)", async () => {
    sdk.results = [{ subtype: "error_max_structured_output_retries", is_error: true, errors: [] }];
    const d = await brain().judge(req());
    expect(d).toBeUndefined();
    expect(sdk.calls).toHaveLength(2); // one ask + one re-ask
  });
});
