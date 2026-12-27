import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import "../src/sdk/session.ts"; // side-effect: registers claude, codex, agy
import {
  authRemediationHint,
  getBackend,
  listBackends,
  type AgentRequest,
  type SessionEvent,
} from "../src/sdk/backend.ts";
import {
  AgyBackend,
  agySandboxMode,
  buildAgyArgs,
  buildAgyInput,
  buildAgySettings,
  isEmptyCompletion,
  limitFromErrors,
  markEmptyCompletion,
  totalTokens,
} from "../src/sdk/backends/agy.ts";
import { resetGroupsForTests } from "../src/util/procGroup.ts";

const tempDirs: string[] = [];

function mkTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-agy-backend-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function baseReq(overrides: Partial<AgentRequest> = {}): AgentRequest {
  const dir = mkTempDir();
  return {
    role: "generator",
    prompt: "Implement add(a, b).",
    systemPrompt: "You are a disciplined engineer.",
    model: "gemini-4-neon-high",
    effort: "high",
    cwd: dir,
    traceDir: path.join(dir, "traces"),
    traceSeq: 1,
    echoActivity: false,
    ...overrides,
  };
}

interface FakeProcOpts {
  stdoutLines?: string[];
  stderrText?: string;
  exitCode?: number | null;
  spawnError?: NodeJS.ErrnoException;
  holdOpen?: boolean;
  pid?: number;
}

function makeFakeSpawn(opts: FakeProcOpts) {
  const calls: Array<{ cmd: string; args: readonly string[]; options: SpawnOptions; stdinText: string }> = [];
  let killed = false;
  const closers: Array<() => void> = [];

  const spawnFn = (cmd: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const ev = new EventEmitter();
    closers.push(() => {
      stdout.end();
      stderr.end();
      queueMicrotask(() => ev.emit("close", null, "SIGTERM"));
    });

    const record = { cmd, args, options, stdinText: "" };
    calls.push(record);
    stdin.on("data", (chunk: Buffer) => {
      record.stdinText += chunk.toString("utf8");
    });

    const proc = Object.assign(ev, {
      pid: opts.pid,
      stdin,
      stdout,
      stderr,
      kill: () => {
        killed = true;
        stdout.end();
        stderr.end();
        queueMicrotask(() => ev.emit("close", null, "SIGTERM"));
        return true;
      },
    }) as unknown as ChildProcess;

    queueMicrotask(() => {
      if (opts.spawnError) {
        stdout.end();
        stderr.end();
        ev.emit("error", opts.spawnError);
        return;
      }
      if (opts.stderrText) stderr.write(opts.stderrText);
      for (const line of opts.stdoutLines ?? []) {
        stdout.write(`${line}\n`);
      }
      if (!opts.holdOpen) {
        stdout.end();
        stderr.end();
        queueMicrotask(() => {
          ev.emit("exit", opts.exitCode ?? 0, null);
          ev.emit("close", opts.exitCode ?? 0, null);
        });
      }
    });

    return proc;
  };

  return { spawnFn, calls, wasKilled: () => killed, closeNow: () => closers.at(-1)?.() };
}

describe("agy AgentBackend — registration, capabilities, args & settings", () => {
  it("is registered in the backend registry with accurate capability flags", () => {
    expect(listBackends()).toContain("agy");
    const b = getBackend("agy");
    expect(b.id).toBe("agy");
    expect(b.capabilities).toEqual({
      resume: true,
      streaming: true,
      outputSchema: true,
      mcp: true,
      inProcessMcp: false,
      hooks: false,
      sandbox: true,
      skills: false,
      cost: "tokens",
      cumulativeUsageOnResume: true,
    });
    expect(authRemediationHint("agy")).toMatch(/agy/i);
  });

  it("maps sandbox intent identically to Codex (read-only wins unless exerciseScratch)", () => {
    expect(agySandboxMode({ readOnly: true })).toBe("read-only");
    expect(agySandboxMode({ readOnly: true, sandbox: "danger-full-access" })).toBe("read-only");
    expect(agySandboxMode({ readOnly: true, exerciseScratch: true })).toBe("workspace-write");
    expect(agySandboxMode({ readOnly: true, exerciseScratch: true, sandbox: "danger-full-access" })).toBe(
      "danger-full-access"
    );
    expect(agySandboxMode({ readOnly: false })).toBe("workspace-write");
    expect(agySandboxMode({ readOnly: false, sandbox: "danger-full-access" })).toBe("danger-full-access");
  });

  it("builds safe CLI args and --settings deny rules (never --dangerously-skip-permissions or --mode plan)", () => {
    // 1. Writer (default sandbox)
    const writerArgs = buildAgyArgs(baseReq({ readOnly: false, additionalDirectories: ["/extra/a"] }));
    expect(writerArgs).toContain("--input-format");
    expect(writerArgs).toContain("--output-format");
    expect(writerArgs).toContain("--disable-slash-commands");
    expect(writerArgs).toContain("--mode");
    expect(writerArgs[writerArgs.indexOf("--mode") + 1]).toBe("accept-edits");
    expect(writerArgs).toContain("--sandbox");
    expect(writerArgs).not.toContain("--dangerously-skip-permissions");
    expect(writerArgs).not.toContain("plan");
    expect(writerArgs).toContain("--add-dir");
    expect(writerArgs[writerArgs.indexOf("--add-dir") + 1]).toBe("/extra/a");
    const writerSettings = JSON.parse(writerArgs[writerArgs.indexOf("--settings") + 1]!) as {
      permissions: { deny: string[] };
    };
    expect(writerSettings.permissions.deny).toEqual(["mcp(*)"]);

    // 2. Read-only role: denies write_file(*) + edit_file(*) + mcp(*), omits --mode accept-edits
    const roArgs = buildAgyArgs(baseReq({ readOnly: true, resume: "conv-123", outputSchema: { type: "object" } }));
    expect(roArgs).not.toContain("--mode");
    expect(roArgs).toContain("--sandbox");
    expect(roArgs).toContain("--resume");
    expect(roArgs[roArgs.indexOf("--resume") + 1]).toBe("conv-123");
    expect(roArgs).toContain("--json-schema");
    expect(buildAgySettings({ readOnly: true }).permissions.deny).toEqual([
      "write_file(*)",
      "edit_file(*)",
      "mcp(*)",
    ]);

    // 3. Text-only re-ask (tools: []): denies all tool classes
    expect(buildAgySettings({ readOnly: true, tools: [] }).permissions.deny).toEqual([
      "write_file(*)",
      "edit_file(*)",
      "command(*)",
      "read_file(*)",
      "mcp(*)",
    ]);

    // 4. Opt-in danger-full-access on writer lifts --sandbox; unknown effort is dropped
    const liftedArgs = buildAgyArgs(
      baseReq({ readOnly: false, sandbox: "danger-full-access", effort: "ultra" as AgentRequest["effort"] })
    );
    expect(liftedArgs).not.toContain("--sandbox");
    expect(liftedArgs).not.toContain("--effort");
  });

  it("folds systemPrompt and inlined skills ahead of prompt", () => {
    const input = buildAgyInput({
      systemPrompt: "SYS",
      prompt: "TASK",
      skills: [{ name: "demo", dir: "/tmp/demo", skillMd: "# Demo Skill" }],
    });
    expect(input).toContain("SYS");
    expect(input).toContain("# Demo Skill");
    expect(input).toContain("TASK");
    expect(input.indexOf("SYS")).toBeLessThan(input.indexOf("TASK"));
  });
});

describe("agy AgentBackend — streaming runTask, structured output, errors & limits", () => {
  it("streams NDJSON events, delivers prompt via stdin, and returns sessionId, text, tokens, and structured_output", async () => {
    const fake = makeFakeSpawn({
      stdoutLines: [
        JSON.stringify({
          event: "init",
          conversation_id: "conv-abc",
          init: { model: "gemini-4-neon-high", cwd: "/tmp/ws" },
        }),
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "conv-abc",
            step_index: 1,
            state: "DONE",
            step_type: "tool",
            tool_name: "read_file",
            tool_info: { name: "read_file", parameters: { Path: "src/add.ts" } },
          },
        }),
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "conv-abc",
            step_index: 2,
            state: "ACTIVE",
            step_type: "agent_response",
            text_delta: '{"ok":true}',
          },
        }),
        JSON.stringify({
          event: "result",
          result: {
            conversation_id: "conv-abc",
            status: "SUCCESS",
            response: '{"ok":true}\n',
            structured_output: { ok: true },
            num_turns: 2,
            usage: { input_tokens: 1000, output_tokens: 50, thinking_tokens: 20, total_tokens: 1070 },
          },
        }),
      ],
    });

    const events: SessionEvent[] = [];
    const chunks: string[] = [];
    const req = baseReq({
      outputSchema: { type: "object" },
      env: { ...process.env, CUSTOM_FLAG: "yes" },
      onEvent: (e) => events.push(e),
      onAssistantText: (t) => chunks.push(t),
    });

    const res = await new AgyBackend(fake.spawnFn).runTask(req);
    expect(res.ok).toBe(true);
    expect(res.subtype).toBe("success");
    expect(res.sessionId).toBe("conv-abc");
    expect(res.resultText).toBe('{"ok":true}\n');
    expect(res.structured).toEqual({ ok: true });
    expect(res.tokens).toBe(1070);
    expect(res.numTurns).toBe(2);
    expect(res.costUsd).toBe(0);
    expect(chunks).toEqual(['{"ok":true}']);
    expect(events.map((e) => e.kind)).toEqual(["init", "tool", "text", "result"]);
    expect(events[0]).toEqual({ kind: "init", sessionId: "conv-abc", model: "gemini-4-neon-high" });
    expect(events[1]).toEqual({ kind: "tool", name: "read_file", summary: "src/add.ts" });

    // Prompt sent over stdin NDJSON and env forwarded
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.cmd).toBe("agy");
    expect((fake.calls[0]!.options.env as Record<string, string>).CUSTOM_FLAG).toBe("yes");
    const stdinMsg = JSON.parse(fake.calls[0]!.stdinText.trim()) as { event: string; message: { content: string } };
    expect(stdinMsg.event).toBe("user");
    expect(stdinMsg.message.content).toContain("You are a disciplined engineer.");
    expect(stdinMsg.message.content).toContain("Implement add(a, b).");
  });

  it("traces the final result event IN FULL while streamed step events keep the short slice", async () => {
    const longResponse = "R".repeat(6000);
    const longDelta = "D".repeat(3000);
    const fake = makeFakeSpawn({
      stdoutLines: [
        JSON.stringify({ event: "init", conversation_id: "conv-t", init: { model: "m" } }),
        JSON.stringify({ event: "step_update", step_update: { conversation_id: "conv-t", step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: longDelta } }),
        JSON.stringify({ event: "result", result: { conversation_id: "conv-t", status: "SUCCESS", response: longResponse, num_turns: 1, usage: { total_tokens: 5 } } }),
      ],
    });
    const req = baseReq();
    await new AgyBackend(fake.spawnFn).runTask(req);
    const trace = fs.readdirSync(req.traceDir!).map((f) => fs.readFileSync(path.join(req.traceDir!, f), "utf8")).join("\n");
    const blocks = [...trace.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => m[1]!);
    const resultBlock = blocks.find((b) => b.startsWith('{"event":"result"'))!;
    const parsed = JSON.parse(resultBlock) as { result: { response: string } };
    expect(parsed.result.response.length).toBe(longResponse.length);
    const stepBlock = blocks.find((b) => b.startsWith('{"event":"step_update"'))!;
    expect(stepBlock.length).toBe(1500);
    expect(() => JSON.parse(stepBlock)).toThrow();
  });

  it("reports missing agy CLI (ENOENT) cleanly", async () => {
    const err = Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
    const fake = makeFakeSpawn({ spawnError: err });
    const res = await new AgyBackend(fake.spawnFn).runTask(baseReq());
    expect(res.ok).toBe(false);
    expect(res.errors.join(" ")).toMatch(/Antigravity CLI/);
    // Never started: the typed signal carries the existing message, word for word — not a limit.
    expect(res.sessionNotStarted).toEqual({ kind: "backend_unavailable", reason: "agy backend requires the Antigravity CLI (`agy`) on PATH." });
    expect(res.errors[0]).toBe(res.sessionNotStarted!.reason);
    expect(res.limitHit).toBeUndefined();
    expect(res.emptyCompletion).toBeUndefined();
    expect(limitFromErrors(res.errors)).toBeUndefined();
  });

  it("a non-ENOENT spawn error (EACCES) is also a never-started session", async () => {
    const err = Object.assign(new Error("spawn agy EACCES"), { code: "EACCES" });
    const res = await new AgyBackend(makeFakeSpawn({ spawnError: err }).spawnFn).runTask(baseReq());
    expect(res.ok).toBe(false);
    expect(res.sessionNotStarted).toEqual({ kind: "backend_unavailable", reason: "Failed to spawn agy: spawn agy EACCES" });
    expect(res.limitHit).toBeUndefined();
    // markEmptyCompletion never stamps a limit/empty marker beside the signal.
    const stamped = { ...res, ok: true, errors: [...res.errors] };
    markEmptyCompletion(stamped);
    expect(stamped.limitHit).toBeUndefined();
    expect(stamped.emptyCompletion).toBeUndefined();
  });

  it("aborted before launch stays `aborted` with no never-started signal", async () => {
    const ac = new AbortController();
    ac.abort();
    const res = await new AgyBackend(makeFakeSpawn({}).spawnFn).runTask(baseReq({ abortController: ac }));
    expect(res.subtype).toBe("aborted");
    expect(res.sessionNotStarted).toBeUndefined();
  });

  it("classifies rate/quota/auth limits and silent empty completions", async () => {
    expect(limitFromErrors(["429 Too Many Requests"])?.kind).toBe("rate");
    expect(limitFromErrors(["RESOURCE_EXHAUSTED: quota exceeded"])?.kind).toBe("usage");
    expect(limitFromErrors(["401 Unauthorized: not logged in"])?.kind).toBe("auth");
    expect(limitFromErrors(["syntax error in file.ts"])).toBeUndefined();

    expect(totalTokens({ input_tokens: 100, output_tokens: 20, thinking_tokens: 5 })).toBe(125);
    expect(isEmptyCompletion({ ok: true, tokens: 0, resultText: "   " })).toBe(true);
    const emptyRes = {
      ok: true,
      subtype: "success",
      resultText: "",
      sessionId: "s1",
      costUsd: 0,
      tokens: 0,
      numTurns: 1,
      hitMaxTurns: false,
      hitBudget: false,
      errors: [] as string[],
      tracePath: "",
    };
    markEmptyCompletion(emptyRes);
    expect(emptyRes.ok).toBe(false);
    expect((emptyRes as { emptyCompletion?: boolean }).emptyCompletion).toBe(true);
    expect((emptyRes as { limitHit?: { kind: string } }).limitHit?.kind).toBe("session");

    // Live-shaped error result from agy -> classified as usage limit
    const fake = makeFakeSpawn({
      stdoutLines: [
        JSON.stringify({
          event: "result",
          result: {
            conversation_id: "c-err",
            status: "ERROR",
            response: "",
            error: "RESOURCE_EXHAUSTED: daily quota reached",
            usage: { total_tokens: 0 },
          },
        }),
      ],
      exitCode: 1,
    });
    const res = await new AgyBackend(fake.spawnFn).runTask(baseReq());
    expect(res.ok).toBe(false);
    expect(res.limitHit?.kind).toBe("usage");
  });

  it("aborts an in-flight agy child process cleanly via AbortController", async () => {
    const fake = makeFakeSpawn({ holdOpen: true });
    const ac = new AbortController();
    const p = new AgyBackend(fake.spawnFn).runTask(baseReq({ abortController: ac }));
    setTimeout(() => ac.abort(), 15);
    const res = await p;
    expect(fake.wasKilled()).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.subtype).toBe("aborted");
  });
});

describe("agy AgentBackend — process group cleanup (rr-procs)", () => {
  afterEach(() => resetGroupsForTests());

  it("spawns agy detached and an abort signals the whole group (-pid), not just the child", async () => {
    const fake = makeFakeSpawn({ holdOpen: true, pid: 880_001 });
    const kills: Array<[number, NodeJS.Signals | 0]> = [];
    const kill = (pid: number, sig: NodeJS.Signals | 0) => {
      kills.push([pid, sig]);
      if (sig === "SIGTERM") fake.closeNow(); // the group died: the CLI's pipes close
    };
    const ac = new AbortController();
    const p = new AgyBackend(fake.spawnFn, { kill, platform: "darwin", graceMs: 50 }).runTask(baseReq({ abortController: ac }));
    setTimeout(() => ac.abort(), 15);
    const res = await p;
    expect(fake.calls[0]!.options).toMatchObject({ detached: true });
    expect(kills[0]).toEqual([-880_001, "SIGTERM"]);
    expect(res.ok).toBe(false);
    expect(res.subtype).toBe("aborted");
    expect(res.errors).toContain("agy session aborted");
  });

  it("after a NORMAL agy exit, a group with members left is ended too", async () => {
    const fake = makeFakeSpawn({ pid: 880_002, stdoutLines: [JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "done" } })] });
    const kills: Array<[number, NodeJS.Signals | 0]> = [];
    const kill = (pid: number, sig: NodeJS.Signals | 0) => {
      kills.push([pid, sig]); // never throws: a member survives
    };
    const res = await new AgyBackend(fake.spawnFn, { kill, platform: "darwin", graceMs: 50 }).runTask(baseReq());
    expect(res.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    const sigs = kills.filter((k) => k[1] !== 0);
    expect(sigs).toEqual([
      [-880_002, "SIGTERM"],
      [-880_002, "SIGKILL"],
    ]);
  });

  it("a normal exit whose group is already empty signals nothing beyond the liveness probe", async () => {
    const fake = makeFakeSpawn({ pid: 880_003, stdoutLines: [JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "done" } })] });
    const kills: Array<[number, NodeJS.Signals | 0]> = [];
    const kill = (pid: number, sig: NodeJS.Signals | 0) => {
      kills.push([pid, sig]);
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    };
    await new AgyBackend(fake.spawnFn, { kill, platform: "darwin" }).runTask(baseReq());
    expect(kills).toEqual([[-880_003, 0]]);
  });
});
