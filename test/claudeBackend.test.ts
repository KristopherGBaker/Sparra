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
  /** When set, ONE query() yields ALL of these result messages in order (a session whose background
   *  shell finished after the report, opening another short turn). */
  stream: null as Record<string, unknown>[] | null,
}));

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  query: vi.fn(({ options }) => {
    const i = sdk.calls.length;
    sdk.calls.push(options);
    const results = sdk.stream ?? [sdk.results[Math.min(i, sdk.results.length - 1)]!];
    return (async function* () {
      yield { type: "system", subtype: "init", session_id: "claude-session", model: "mock" };
      for (const result of results) yield { type: "result", session_id: "claude-session", total_cost_usd: 0.01, num_turns: 1, ...result };
    })();
  }),
}));

const { claudeBackend } = await import("../src/sdk/backends/claude.ts");

const SCHEMA = { type: "object", required: ["answer"], properties: { answer: { type: "string" } } };
const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-claude-backend-"));
const baseReq = (over: Partial<AgentRequest> = {}): AgentRequest => ({
  role: "tester", prompt: "p", systemPrompt: "SYSTEM", model: "sonnet", cwd: traceDir, traceDir, traceSeq: 1, ...over,
});

beforeEach(() => {
  sdk.calls = [];
  sdk.results = [];
  sdk.stream = null;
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

// fl-signals T4 A11: a session that ENDS on a limit notice, through the REAL consumeQuery (the SDK
// `query` is the only fake) and up through runRole / MCP / CLI — no hand-made `{limitHit}` stub.
describe("Claude completed-session limit → ok:false + limitHit through runRole, MCP and CLI", () => {
  const LIMIT = { subtype: "success", result: "Claude AI usage limit reached|1766300000" };
  const makeCtx = async () => {
    const { Paths } = await import("../src/paths.ts");
    const { StateStore } = await import("../src/state.ts");
    const { defaultConfig } = await import("../src/config.ts");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-claude-limit-"));
    const paths = new Paths(dir);
    await paths.ensureScaffold();
    const ctx = { root: dir, paths, config: defaultConfig(), store: StateStore.create(paths, "greenfield") };
    return { ctx, dir };
  };

  it("runRole: the limited claude attempt hands off to the fallback backend", async () => {
    const { runRole } = await import("../src/build/roleRun.ts");
    const { runSession } = await import("../src/sdk/session.ts");
    const { ctx, dir } = await makeCtx();
    ctx.config.roles.generator = { backend: "claude", model: "opus", fallback: { backend: "codex", model: "gpt" } };
    sdk.results = [LIMIT];
    const backends: string[] = [];
    const res = await runRole({
      ctx,
      roleKind: "generator",
      brief: "build",
      runSessionFn: async (p) => {
        backends.push(p.backend ?? "claude");
        if (p.backend === "codex") {
          return { ok: true, subtype: "success", resultText: "done", sessionId: "c", costUsd: 0, tokens: 1, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "" };
        }
        return runSession(p); // real claude backend → mocked query → real consumeQuery
      },
    });
    expect(sdk.calls).toHaveLength(1);
    expect(backends).toEqual(["claude", "codex"]);
    expect(res.ok).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("MCP handleRunRole with no fallback → payload ok:false + limitHit.kind usage", async () => {
    const { handleRunRole } = await import("../src/mcp/runRoleServer.ts");
    const { ctx, dir } = await makeCtx();
    ctx.config.roles.generator = { backend: "claude", model: "opus" };
    sdk.results = [LIMIT];
    const res = await handleRunRole(dir, { roleKind: "generator", brief: "build" }, undefined, {
      loadCtxFn: (async () => ctx) as never,
      autoProbeFn: async () => {},
    });
    expect(res.isError, res.content[0]!.text).toBeFalsy();
    const payload = JSON.parse(res.content[0]!.text);
    expect(payload.ok).toBe(false);
    expect(payload.limitHit.kind).toBe("usage");
    expect(payload.limitHit.resetAt).toBe(1766300000000);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("CLI cmdRoleRun --json with no fallback → payload ok:false + limitHit.kind usage", async () => {
    const { cmdRoleRun } = await import("../src/phases/role.ts");
    const { ctx, dir } = await makeCtx();
    ctx.config.roles.generator = { backend: "claude", model: "opus" };
    sdk.results = [LIMIT];
    let stdout = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
      return true;
    });
    try {
      await cmdRoleRun(ctx as never, { kind: "generator", json: true, "brief-text": "build" }, undefined, async () => {});
    } finally {
      spy.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const payload = JSON.parse(stdout);
    expect(payload.ok).toBe(false);
    expect(payload.limitHit.kind).toBe("usage");
  });
});

// rr-report: a background shell that finished AFTER the generator's report opened another short
// turn, and that turn's one-line reply replaced the report (229–773 bytes left). The backend now
// keeps EVERY success text in order; `resultText` stays the last one (verdict/critique meaning).
describe("Claude backend — several result messages in one session (rr-report)", () => {
  const REPORT_JSON = '```json\n{"report":"Implemented the widget and its tests.","deviations":[]}\n```';
  const PROSE = "Implementation notes. ".repeat(60); // ≥1 KB of prose around the report
  const REPORT_1 = `${PROSE}\n\n${REPORT_JSON}`;
  const LATE = "Background build finished.";
  const STREAM = () => [
    { subtype: "success", result: REPORT_1, total_cost_usd: 1.5, num_turns: 40 },
    { subtype: "success", result: LATE, total_cost_usd: 1.62, num_turns: 41 },
  ];

  it("resultTexts holds both texts; resultText, cost and turns come from the FINAL result", async () => {
    expect(REPORT_1.length).toBeGreaterThan(1024);
    sdk.stream = STREAM();
    const r = await claudeBackend.runTask(baseReq());
    expect(r.resultTexts).toHaveLength(2);
    expect(r.resultTexts).toEqual([REPORT_1, LATE]);
    expect(r.resultText).toBe(LATE);
    expect(r.costUsd).toBe(1.62);
    expect(r.numTurns).toBe(41);
    expect(r.ok).toBe(true);
  });

  it("a single result still yields a one-element resultTexts equal to resultText", async () => {
    sdk.results = [{ subtype: "success", result: "plain text" }];
    const r = await claudeBackend.runTask(baseReq());
    expect(r.resultTexts).toEqual(["plain text"]);
    expect(r.resultText).toBe("plain text");
  });

  it("through runRole (real consumeQuery): the generator report file, --out and resultText keep report #1", async () => {
    const { Paths } = await import("../src/paths.ts");
    const { StateStore } = await import("../src/state.ts");
    const { defaultConfig } = await import("../src/config.ts");
    const { runRole } = await import("../src/build/roleRun.ts");
    const { runSession } = await import("../src/sdk/session.ts");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-claude-multi-"));
    const paths = new Paths(dir);
    await paths.ensureScaffold();
    const ctx = { root: dir, paths, config: defaultConfig(), store: StateStore.create(paths, "greenfield") };
    ctx.config.roles.generator = { backend: "claude", model: "opus" };
    sdk.stream = STREAM();
    const out = path.join(dir, "gen-out.md");
    const res = await runRole({ ctx, roleKind: "generator", brief: "build", out, runSessionFn: (p) => runSession(p) });
    for (const text of [res.resultText, fs.readFileSync(res.generatorReportPath!, "utf8"), fs.readFileSync(out, "utf8")]) {
      expect(text.startsWith(PROSE.trim().slice(0, 40))).toBe(true);
      expect(text).toContain(REPORT_JSON);
      expect(text).toMatch(/## Later replies\s+Background build finished\./);
      expect(text.length).toBeGreaterThan(1024);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

const { groupSpawnClaudeCode, withStderrTail } = await import("../src/sdk/backends/claude.ts");
const { resetGroupsForTests } = await import("../src/util/procGroup.ts");
const { PassThrough } = await import("node:stream");
const { EventEmitter } = await import("node:events");

describe("Claude backend — the CLI runs in its own process group (rr-procs)", () => {

  function fakeCli(pid: number) {
    const calls: any[][] = [];
    const children: any[] = [];
    const spawnFn = vi.fn((...args: any[]) => {
      calls.push(args);
      const child = Object.assign(new EventEmitter(), {
        pid,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        killed: false,
        exitCode: null as number | null,
        signalCode: null,
        kill: vi.fn(() => true),
      });
      children.push(child);
      return child;
    });
    return { spawnFn: spawnFn as any, calls, children };
  }

  it("runTask hands the SDK a spawnClaudeCodeProcess and still passes the caller's abortController", async () => {
    sdk.results = [{ subtype: "success", result: "done" }];
    const ac = new AbortController();
    await claudeBackend.runTask(baseReq({ abortController: ac }));
    expect(typeof sdk.calls[0].spawnClaudeCodeProcess).toBe("function");
    expect(sdk.calls[0].abortController).toBe(ac);
  });

  it("spawns detached, returns a SpawnedProcess, and its kill() signals the whole group", () => {
    resetGroupsForTests();
    const kill = vi.fn();
    const cli = fakeCli(660_001);
    const { spawn } = groupSpawnClaudeCode({ spawnFn: cli.spawnFn, group: { kill, platform: "darwin" } });
    const ac = new AbortController();
    const p = spawn({ command: "claude", args: ["--x"], cwd: "/ws", env: { A: "1" }, signal: ac.signal });
    expect(cli.calls[0]![0]).toBe("claude");
    expect(cli.calls[0]![1]).toEqual(["--x"]);
    expect(cli.calls[0]![2]).toMatchObject({ detached: true, cwd: "/ws", env: { A: "1" }, stdio: ["pipe", "pipe", "pipe"] });
    expect(cli.calls[0]![2]).not.toHaveProperty("signal"); // the CLI alone is never the abort target
    expect(p.stdin).toBe(cli.children[0].stdin);
    expect(p.stdout).toBe(cli.children[0].stdout);
    expect(p.killed).toBe(false);
    expect(p.exitCode).toBeNull();
    for (const m of ["kill", "on", "once", "off"] as const) expect(typeof p[m]).toBe("function");
    expect(p.kill("SIGTERM")).toBe(true);
    expect(kill).toHaveBeenCalledWith(-660_001, "SIGTERM");
    expect(cli.children[0].kill).not.toHaveBeenCalled();
    expect(p.killed).toBe(true);
    const onExit = vi.fn();
    p.once("exit", onExit);
    cli.children[0].emit("exit", 0, null);
    expect(onExit).toHaveBeenCalledWith(0, null);
  });

  it("the SDK's forwarded abort ends the group: SIGTERM to -pgid, then SIGKILL after the grace", async () => {
    resetGroupsForTests();
    vi.useFakeTimers();
    try {
      const kill = vi.fn();
      const cli = fakeCli(660_002);
      const { spawn } = groupSpawnClaudeCode({ spawnFn: cli.spawnFn, group: { kill, platform: "darwin", graceMs: 1_000 } });
      const ac = new AbortController();
      spawn({ command: "claude", args: [], env: {}, signal: ac.signal });
      ac.abort();
      expect(kill).toHaveBeenCalledWith(-660_002, "SIGTERM");
      await vi.advanceTimersByTimeAsync(1_100);
      expect(kill).toHaveBeenCalledWith(-660_002, "SIGKILL");
    } finally {
      vi.useRealTimers();
    }
  });

  it("on CLI exit, members it left behind are ended; an empty group is only probed", async () => {
    resetGroupsForTests();
    const kill = vi.fn();
    const cli = fakeCli(660_003);
    const { spawn } = groupSpawnClaudeCode({ spawnFn: cli.spawnFn, group: { kill, platform: "darwin", graceMs: 30 } });
    spawn({ command: "claude", args: [], env: {}, signal: new AbortController().signal });
    cli.children[0].emit("exit", 0, null);
    await new Promise((r) => setTimeout(r, 120));
    expect(kill.mock.calls.filter((c) => c[1] !== 0)).toEqual([
      [-660_003, "SIGTERM"],
      [-660_003, "SIGKILL"],
    ]);

    resetGroupsForTests();
    const gone = vi.fn((_p: number, _s: unknown) => {
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    });
    const cli2 = fakeCli(660_004);
    groupSpawnClaudeCode({ spawnFn: cli2.spawnFn, group: { kill: gone, platform: "darwin" } }).spawn({ command: "c", args: [], env: {}, signal: new AbortController().signal });
    cli2.children[0].emit("exit", 0, null);
    expect(gone.mock.calls).toEqual([[-660_004, 0]]);
  });

  it("the CLI's stderr tail is kept and put back on a pre-result throw (the auth classifier reads it)", async () => {
    resetGroupsForTests();
    const cli = fakeCli(660_005);
    const spawner = groupSpawnClaudeCode({ spawnFn: cli.spawnFn, group: { kill: vi.fn(), platform: "darwin" } });
    spawner.spawn({ command: "c", args: [], env: {}, signal: new AbortController().signal });
    cli.children[0].stderr.write("Invalid API key · Please run /login\n");
    await new Promise((r) => setImmediate(r));
    expect(spawner.stderrTail()).toContain("Please run /login");
    const failing = (async function* () {
      throw new Error("Claude Code process exited with code 1");
    })();
    await expect(async () => {
      for await (const _ of withStderrTail(failing as never, spawner.stderrTail)) void _;
    }).rejects.toThrow(/exited with code 1\nInvalid API key/);
  });
});

