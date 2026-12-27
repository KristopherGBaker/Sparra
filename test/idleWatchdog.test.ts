import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  boundIdleTimeout,
  IDLE_RAW_LEN,
  IDLE_TEXT_LEN,
  registerBackend,
  type AgentBackend,
  type AgentRequest,
  type AgentResult,
} from "../src/sdk/backend.ts";
import { runSession, runWithIdleWatchdog, IDLE_ABORT_GRACE_MS } from "../src/sdk/session.ts";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { spawn } from "node:child_process";
import { createCodexBackend } from "../src/sdk/backends/codex.ts";
import { runCodexMcpList, type CodexMcpDeps } from "../src/sdk/backends/codexMcp.ts";

// A stub SDK for the Codex-listing case below: the session must never get as far as constructing it.
const sdk = vi.hoisted(() => ({ constructed: 0 }));
vi.mock("@openai/codex-sdk", () => ({
  Codex: class {
    constructor() {
      sdk.constructed++;
    }
  },
}));

/**
 * rr-procs: the run-level idle watchdog in the `runSession` seam, driven by fake timers and a fake
 * backend (no model, no process). The fake's `script` decides what it emits and how it ends.
 */

const MIN = 60_000;

type Script = (req: AgentRequest, done: (r: AgentResult) => void, fail: (e: unknown) => void) => void;
let script: Script;
const seen: AgentRequest[] = [];

const result = (over: Partial<AgentResult> = {}): AgentResult => ({
  ok: true,
  subtype: "success",
  resultText: "done",
  sessionId: "s-1",
  costUsd: 0,
  tokens: 10,
  numTurns: 1,
  hitMaxTurns: false,
  hitBudget: false,
  errors: [],
  tracePath: "/t",
  ...over,
});

const fake: AgentBackend = {
  id: "fake-idle",
  capabilities: { resume: false, streaming: true, outputSchema: false, mcp: false, inProcessMcp: false, hooks: false, sandbox: false, skills: false, cost: "none" },
  runTask(req) {
    seen.push(req);
    return new Promise((resolve, reject) => script(req, resolve, reject));
  },
};
registerBackend(fake);

const req = (over: Partial<AgentRequest> = {}): AgentRequest => ({
  role: "evaluator",
  prompt: "p",
  systemPrompt: "s",
  model: "m",
  cwd: "/tmp",
  traceDir: "",
  traceSeq: 1,
  backend: "fake-idle",
  echoActivity: false,
  ...over,
});

/** The fake emits init + one Bash call, then goes silent; an abort ends it as `aborted` (or throws). */
function silentAfterBash(onAbort: "resolve" | "throw" | "hang" = "resolve"): Script {
  return (r, done, fail) => {
    r.onEvent?.({ kind: "init", sessionId: "s-1", model: "m" });
    r.onEvent?.({ kind: "tool", name: "Bash", summary: "swift test --filter Slow" });
    r.abortController?.signal.addEventListener("abort", () => {
      if (onAbort === "throw") fail(new Error("Claude Code process aborted by user"));
      else if (onAbort === "resolve") done(result({ ok: false, subtype: "aborted", resultText: "", numTurns: 0, tokens: 0, limitHit: { kind: "session", raw: "empty" }, emptyCompletion: true }));
    });
  };
}

let lines: string[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  seen.length = 0;
  lines = [];
  vi.stubEnv("SPARRA_LOG_IN_TESTS", "1");
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const idleLines = () => lines.filter((l) => /idle/.test(l));

describe("idle watchdog — fires on silence", () => {
  for (const mode of ["resolve", "throw"] as const) {
    it(`warns once at half, aborts at the limit, resolves idleTimeout (backend ${mode}s on abort)`, async () => {
      script = silentAfterBash(mode);
      const p = runSession(req({ idleTimeoutMs: 10 * MIN }));
      await vi.advanceTimersByTimeAsync(5 * MIN - 1);
      expect(idleLines()).toHaveLength(0);
      expect(seen[0]!.abortController!.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(idleLines()).toHaveLength(1);
      expect(idleLines()[0]).toMatch(/evaluator.*5 min.*10 min.*Bash: swift test/);
      await vi.advanceTimersByTimeAsync(5 * MIN);
      expect(seen[0]!.abortController!.signal.aborted).toBe(true);
      const r = await p;
      expect(r.ok).toBe(false);
      expect(r.idleTimeout).toEqual({ minutes: 10, lastActivity: "Bash: swift test --filter Slow", lastCommand: "swift test --filter Slow" });
      expect(r.limitHit).toBeUndefined();
      expect(r.emptyCompletion).toBeUndefined();
      expect(r.sessionId).toBe("s-1");
      // the warning at half was the only one before the stop line
      expect(idleLines().filter((l) => /no backend activity/.test(l))).toHaveLength(1);
    });
  }

  it("a fired watchdog strips a backend-set sessionNotStarted (the result stays idle_timeout)", async () => {
    script = (r, done) => {
      r.onEvent?.({ kind: "init", sessionId: "s-1", model: "m" });
      r.abortController?.signal.addEventListener("abort", () =>
        done(result({ ok: false, subtype: "error_mcp_isolation", resultText: "", numTurns: 0, tokens: 0, errors: ["Codex MCP isolation: x"], sessionNotStarted: { kind: "mcp_isolation", reason: "Codex MCP isolation: x" } }))
      );
    };
    const p = runSession(req({ idleTimeoutMs: 10 * MIN }));
    await vi.advanceTimersByTimeAsync(10 * MIN);
    const r = await p;
    expect(r.subtype).toBe("idle_timeout");
    expect(r.idleTimeout?.minutes).toBe(10);
    expect(r.sessionNotStarted).toBeUndefined();
  });

  it("idle while a Codex `mcp list` hangs: idle_timeout, the listing child is killed, never a not-started signal", async () => {
    let spawned = 0;
    const killed: string[] = [];
    const spawnFn = (() => {
      spawned++;
      const c = new EventEmitter() as any;
      c.stdout = new EventEmitter();
      c.stderr = new EventEmitter();
      c.kill = (sig: string) => {
        killed.push(sig);
        return true;
      };
      return c; // never exits on its own
    }) as unknown as typeof spawn;
    const deps: CodexMcpDeps = {
      resolveCodex: () => ({ executablePath: "/fake/bin/codex", pathDirs: [] }),
      listMcp: (call) => runCodexMcpList(call, spawnFn),
      listTimeoutMs: 60 * MIN,
    };
    const backend = createCodexBackend(deps);
    const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-idle-codex-"));
    const p = runWithIdleWatchdog(req({ idleTimeoutMs: 10 * MIN, traceDir, backend: "codex" }), (r) => backend.runTask(r));
    await vi.waitFor(() => expect(spawned).toBe(1));
    await vi.advanceTimersByTimeAsync(10 * MIN);
    const r = await p;
    expect(r.subtype).toBe("idle_timeout");
    expect(r.idleTimeout).toBeDefined();
    expect(r.sessionNotStarted).toBeUndefined();
    expect(r.errors.some((e) => e.startsWith("Codex MCP isolation:"))).toBe(false);
    expect(killed).toEqual(["SIGKILL"]);
    expect(spawned).toBe(1);
    expect(sdk.constructed).toBe(0);
    fs.rmSync(traceDir, { recursive: true, force: true });
  });

  it("a backend that never settles after the abort is given up on after the grace", async () => {
    script = silentAfterBash("hang");
    const p = runSession(req({ idleTimeoutMs: 10 * MIN }));
    await vi.advanceTimersByTimeAsync(10 * MIN + IDLE_ABORT_GRACE_MS);
    const r = await p;
    expect(r.ok).toBe(false);
    expect(r.idleTimeout?.minutes).toBe(10);
  });

  it("a throw after a CALLER abort behaves as before (rethrown, no idleTimeout)", async () => {
    script = (r, _done, fail) => r.abortController?.signal.addEventListener("abort", () => fail(new Error("aborted by caller")));
    const caller = new AbortController();
    const p = runSession(req({ idleTimeoutMs: 10 * MIN, abortController: caller }));
    const settled = p.then(
      () => "resolved",
      (e: Error) => e.message
    );
    await vi.advanceTimersByTimeAsync(1 * MIN);
    caller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(await settled).toBe("aborted by caller");
  });
});

describe("idle watchdog — activity resets it (non-degenerate)", () => {
  it("a tool event every 4 min for 30 min: no warning, no abort, ok result untouched", async () => {
    script = (r, done) => {
      r.onEvent?.({ kind: "init", sessionId: "s-1", model: "m" });
      let n = 0;
      const t = setInterval(() => {
        n++;
        r.onEvent?.({ kind: "tool", name: "Read", summary: `file${n}.ts` });
        if (n * 4 >= 30) {
          clearInterval(t);
          done(result());
        }
      }, 4 * MIN);
    };
    const p = runSession(req({ idleTimeoutMs: 10 * MIN }));
    await vi.advanceTimersByTimeAsync(33 * MIN);
    const r = await p;
    expect(r.ok).toBe(true);
    expect(r.idleTimeout).toBeUndefined();
    expect(seen[0]!.abortController!.signal.aborted).toBe(false);
    expect(idleLines()).toHaveLength(0);
  });
});

describe("idle watchdog — disabled, caller abort, timer hygiene", () => {
  for (const idleTimeoutMs of [0, undefined]) {
    it(`idleTimeoutMs ${idleTimeoutMs}: a backend silent for 24 h is never aborted`, async () => {
      let aborted = false;
      script = (r, done) => {
        r.abortController?.signal.addEventListener("abort", () => (aborted = true));
        setTimeout(() => done(result()), 24 * 60 * MIN);
      };
      const p = runSession(req({ idleTimeoutMs, abortController: new AbortController() }));
      await vi.advanceTimersByTimeAsync(24 * 60 * MIN);
      const r = await p;
      expect(aborted).toBe(false);
      expect(r.ok).toBe(true);
      expect(r.idleTimeout).toBeUndefined();
      expect(idleLines()).toHaveLength(0);
    });
  }

  it("a caller-supplied abortController still ends the session; no idleTimeout", async () => {
    script = (r, done) =>
      r.abortController?.signal.addEventListener("abort", () => done(result({ ok: false, subtype: "aborted", errors: ["aborted"] })));
    const caller = new AbortController();
    const p = runSession(req({ idleTimeoutMs: 10 * MIN, abortController: caller }));
    await vi.advanceTimersByTimeAsync(3 * MIN);
    caller.abort();
    const r = await p;
    expect(r.subtype).toBe("aborted");
    expect(r.idleTimeout).toBeUndefined();
    expect(seen[0]!.abortController).not.toBe(caller); // linked, not the caller's own
    expect(seen[0]!.abortController!.signal.aborted).toBe(true);
  });

  it("no watchdog timer stays pending after runSession resolves (every path)", async () => {
    const before = vi.getTimerCount();
    script = (r, done) => {
      r.onEvent?.({ kind: "init", sessionId: "s-1", model: "m" });
      done(result());
    };
    await runSession(req({ idleTimeoutMs: 10 * MIN }));
    expect(vi.getTimerCount()).toBe(before);

    script = silentAfterBash("resolve");
    const p = runSession(req({ idleTimeoutMs: 10 * MIN }));
    await vi.advanceTimersByTimeAsync(10 * MIN);
    await p;
    expect(vi.getTimerCount()).toBe(before);

    script = (_r, _done, fail) => fail(new Error("boom"));
    await expect(runSession(req({ idleTimeoutMs: 10 * MIN }))).rejects.toThrow("boom");
    expect(vi.getTimerCount()).toBe(before);
  });

  it("the watchdog's onEvent wrap keeps the caller's echo decision and still forwards events", async () => {
    const got: string[] = [];
    script = (r, done) => {
      r.onEvent?.({ kind: "tool", name: "Read", summary: "a.ts" });
      done(result());
    };
    await runSession(req({ idleTimeoutMs: 10 * MIN, echoActivity: undefined, onEvent: (e) => got.push(e.kind) }));
    expect(got).toEqual(["tool"]);
    expect(seen[0]!.echoActivity).toBe(false);
    await runSession(req({ idleTimeoutMs: 10 * MIN, echoActivity: undefined }));
    expect(seen[1]!.echoActivity).toBe(true);
  });

  it("lastActivity / lastCommand are length-bounded (raw cap here; envelope cap after redaction)", async () => {
    script = (r) => r.onEvent?.({ kind: "tool", name: "Bash", summary: "x".repeat(10_000) });
    const p = runSession(req({ idleTimeoutMs: 10 * MIN }));
    await vi.advanceTimersByTimeAsync(10 * MIN + IDLE_ABORT_GRACE_MS);
    const r = await p;
    expect(r.idleTimeout!.lastCommand!.length).toBeLessThanOrEqual(IDLE_RAW_LEN);
    expect(r.idleTimeout!.lastActivity!.length).toBeLessThanOrEqual(IDLE_RAW_LEN);
    const bounded = boundIdleTimeout(r.idleTimeout!);
    expect(bounded.lastCommand!.length).toBeLessThanOrEqual(IDLE_TEXT_LEN);
    expect(bounded.lastActivity!.length).toBeLessThanOrEqual(IDLE_TEXT_LEN);
    expect(r.errors.join("\n")).not.toContain("xxxxxxxx"); // the activity never rides in errors
    // the log lines quote a bounded copy only
    expect(Math.max(...idleLines().map((l) => l.length))).toBeLessThan(IDLE_TEXT_LEN + 200);
  });
});
