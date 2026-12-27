import { describe, it, expect, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { getBackend, listBackends, registerBackend, type AgentBackend, type AgentRequest, type AgentResult } from "../src/sdk/backend.ts";
import { createCodexBackend, codexSandboxMode, isEmptyCompletion, markEmptyCompletion, limitFromErrors as codexLimit } from "../src/sdk/backends/codex.ts";
import { fakeCodexMcpDeps } from "./helpers/codexMcpFake.ts";

// MCP isolation is injected (fake resolver + lister): nothing spawns codex or reads the real ~/.codex.
const codexBackend = createCodexBackend(fakeCodexMcpDeps());

// Capture the ThreadOptions the codex backend builds, without spawning the codex CLI.
const codexCapture = vi.hoisted(() => ({ threadOptions: undefined as any }));
vi.mock("@openai/codex-sdk", () => ({
  Codex: class {
    id = "codex-thread";
    startThread(opts: any) {
      codexCapture.threadOptions = opts;
      return { id: "codex-thread", run: async () => ({ usage: { total_tokens: 1 }, finalResponse: "ok" }) };
    }
    resumeThread(_id: string, opts: any) {
      return this.startThread(opts);
    }
  },
}));
import { consumeQuery, namePermissionDenials, limitFromErrors as claudeLimit, limitFromResultText } from "../src/sdk/backends/claude.ts";
import { TraceWriter } from "../src/sdk/trace.ts";
import { LEASE_REDACTED, registerLeaseSecret, resetTouchstoneForTests } from "../src/build/touchstoneLease.ts";
import "../src/sdk/session.ts"; // side-effect: registers the claude + codex backends

describe("agent backend registry (the AgentBackend seam)", () => {
  it("registers the claude backend with expected capabilities", () => {
    const b = getBackend("claude");
    expect(b.id).toBe("claude");
    expect(b.capabilities.hooks).toBe(true);
    expect(b.capabilities.mcp).toBe(true);
    expect(b.capabilities.resume).toBe(true);
    expect(b.capabilities.cost).toBe("usd");
    expect(listBackends()).toContain("claude");
  });

  it("defaults to claude", () => {
    expect(getBackend().id).toBe("claude");
  });

  it("distinguishes inProcessMcp per backend: claude hosts an in-process MCP server, codex does not", () => {
    // `mcp` (can call externally-configured MCP tools) is true for BOTH; only `inProcessMcp`
    // (can HOST an in-process createSdkMcpServer via req.mcpServers) discriminates them.
    expect(getBackend("claude").capabilities.mcp).toBe(true);
    expect(getBackend("codex").capabilities.mcp).toBe(true);
    expect(getBackend("claude").capabilities.inProcessMcp).toBe(true);
    expect(getBackend("codex").capabilities.inProcessMcp).toBe(false);
  });

  it("throws on an unknown backend", () => {
    expect(() => getBackend("nope")).toThrow(/Unknown agent backend/);
  });

  it("lets a new backend slot in behind the same interface (where Codex will land)", async () => {
    const fake: AgentBackend = {
      id: "fake",
      capabilities: { resume: false, streaming: false, outputSchema: true, mcp: false, inProcessMcp: false, hooks: false, sandbox: true, skills: false, cost: "tokens" },
      runTask: async (req) => ({
        ok: true,
        subtype: "success",
        resultText: `ran ${req.role} on ${req.model}`,
        sessionId: "t1",
        costUsd: 0,
        tokens: 42,
        numTurns: 1,
        hitMaxTurns: false,
        hitBudget: false,
        errors: [],
        tracePath: "",
      }),
    };
    registerBackend(fake);
    expect(getBackend("fake").capabilities.sandbox).toBe(true);

    // The normalized request shape (writeScope/readOnly/outputSchema intent) is honored
    // without any Claude-specific fields.
    const r = await getBackend("fake").runTask({
      role: "generator",
      prompt: "build it",
      systemPrompt: "you are a builder",
      model: "some-model",
      cwd: "/tmp/work",
      writeScope: ["/tmp/work"],
      outputSchema: { type: "object" },
      maxTokens: 1000,
      traceDir: "/tmp/work",
      traceSeq: 1,
    });
    expect(r.ok).toBe(true);
    expect(r.tokens).toBe(42);
  });
});

describe("codex backend", () => {
  it("is registered with sandbox-first, schema-native capabilities", () => {
    const b = getBackend("codex");
    expect(b.id).toBe("codex");
    expect(b.capabilities.sandbox).toBe(true);
    expect(b.capabilities.outputSchema).toBe(true);
    expect(b.capabilities.hooks).toBe(false);
    expect(b.capabilities.cost).toBe("tokens");
  });

  // NOTE: the "@openai/codex-sdk not installed → error_backend_unavailable" path is in
  // the adapter (try/catch around the lazy import) but isn't unit-tested: the package is
  // an optional dependency, so it's present in dev/CI, and invoking runTask for real would
  // spawn the codex CLI (network). The live path is validated by a manual smoke test.

  // The sandbox DECISION is extracted into a pure helper so we can exercise it without
  // spawning the CLI. (Mirrors the no-live-call rule in test/build.test.ts.)
  describe("codexSandboxMode (req → ThreadOptions.sandboxMode)", () => {
    it("readOnly ALWAYS wins, even when a sandbox knob is set", () => {
      expect(codexSandboxMode({ readOnly: true })).toBe("read-only");
      expect(codexSandboxMode({ readOnly: true, sandbox: "danger-full-access" })).toBe("read-only");
      expect(codexSandboxMode({ readOnly: true, sandbox: "workspace-write" })).toBe("read-only");
    });

    it("a write role defaults to workspace-write when the knob is unset (unchanged from today)", () => {
      expect(codexSandboxMode({})).toBe("workspace-write");
      expect(codexSandboxMode({ readOnly: false })).toBe("workspace-write");
    });

    it("honors the requested write-role sandbox", () => {
      expect(codexSandboxMode({ sandbox: "workspace-write" })).toBe("workspace-write");
      expect(codexSandboxMode({ sandbox: "danger-full-access" })).toBe("danger-full-access");
    });

    it("the exerciseScratch carve-out relaxes a read-only EXERCISE to workspace-write", () => {
      // A plain read-only role stays strictly read-only…
      expect(codexSandboxMode({ readOnly: true })).toBe("read-only");
      // …but the exercising evaluator needs writable scratch for test/build tools.
      expect(codexSandboxMode({ readOnly: true, exerciseScratch: true })).toBe("workspace-write");
      // The carve-out only applies to read-only roles (write roles are unaffected).
      expect(codexSandboxMode({ exerciseScratch: true })).toBe("workspace-write");
      expect(codexSandboxMode({ sandbox: "danger-full-access", exerciseScratch: true })).toBe("danger-full-access");
    });

    it("the carve-out grants the REQUESTED mode: an opt-in full-access exercise is not flattened to workspace-write", () => {
      // The iOS case: CoreSimulatorService XPC is denied by Seatbelt POLICY, so writable scratch is
      // not enough — the judge must actually receive danger-full-access.
      expect(codexSandboxMode({ readOnly: true, exerciseScratch: true, sandbox: "danger-full-access" })).toBe(
        "danger-full-access"
      );
      // Without the exercise carve-out, readOnly still wins over the sandbox knob.
      expect(codexSandboxMode({ readOnly: true, sandbox: "danger-full-access" })).toBe("read-only");
      // An unset sandbox keeps the historical default.
      expect(codexSandboxMode({ readOnly: true, exerciseScratch: true, sandbox: "workspace-write" })).toBe(
        "workspace-write"
      );
    });
  });

  // U-A #6: when scratch flips a read-only judge (evaluator OR contract-evaluator) to
  // workspace-write, `networkAccessEnabled:false` must reach the Codex ThreadOptions for BOTH roles —
  // the write scope widens for test/build scratch, but the network stays sealed.
  describe("network stays OFF when scratch relaxes a judge to workspace-write", () => {
    function judgeReq(role: string, over: Partial<AgentRequest> = {}): AgentRequest {
      return {
        role,
        prompt: "p",
        systemPrompt: "s",
        model: "m",
        cwd: os.tmpdir(),
        readOnly: true,
        exerciseScratch: true,
        traceDir: os.tmpdir(),
        traceSeq: 1,
        echoActivity: false,
        ...over,
      } as AgentRequest;
    }

    it.each(["evaluator", "contract-evaluator"])(
      "%s: readOnly + exerciseScratch ⇒ sandbox workspace-write with networkAccessEnabled:false",
      async (role) => {
        codexCapture.threadOptions = undefined;
        await codexBackend.runTask(judgeReq(role));
        expect(codexCapture.threadOptions.sandboxMode).toBe("workspace-write");
        expect(codexCapture.threadOptions.networkAccessEnabled).toBe(false);
      }
    );

    it("a full-access exercise reaches Codex as danger-full-access, with no unenforceable network flag", async () => {
      codexCapture.threadOptions = undefined;
      await codexBackend.runTask(judgeReq("evaluator", { sandbox: "danger-full-access" }));
      expect(codexCapture.threadOptions.sandboxMode).toBe("danger-full-access");
      // The OS sandbox is lifted, so `networkAccessEnabled:false` would claim an intent nothing can
      // enforce — it is deliberately NOT sent.
      expect(codexCapture.threadOptions.networkAccessEnabled).toBeUndefined();
    });

    it("maps the harness effort scale 1:1 onto Codex modelReasoningEffort — 'max' is sent AS max", async () => {
      for (const [harness, codex] of [
        ["low", "low"],
        ["medium", "medium"],
        ["high", "high"],
        ["xhigh", "xhigh"],
        // Previously folded onto "xhigh" (the SDK union stopped there) — asking for the top level
        // and quietly grading a notch below defeats the escalation path.
        ["max", "max"],
      ] as const) {
        codexCapture.threadOptions = undefined;
        await codexBackend.runTask(judgeReq("evaluator", { effort: harness }));
        expect(codexCapture.threadOptions.modelReasoningEffort).toBe(codex);
      }
    });

    it("omits modelReasoningEffort entirely for an unset or unmapped effort", async () => {
      codexCapture.threadOptions = undefined;
      await codexBackend.runTask(judgeReq("evaluator"));
      expect(codexCapture.threadOptions.modelReasoningEffort).toBeUndefined();
      // The scales are independent: an effort Codex has no name for is DROPPED, never passed through
      // as an unknown `model_reasoning_effort` the CLI would reject.
      codexCapture.threadOptions = undefined;
      await codexBackend.runTask(judgeReq("evaluator", { effort: "ultra" as AgentRequest["effort"] }));
      expect(codexCapture.threadOptions.modelReasoningEffort).toBeUndefined();
    });

    it("a plain read-only judge (no scratch) stays read-only, no network relaxation flag", async () => {
      codexCapture.threadOptions = undefined;
      await codexBackend.runTask(judgeReq("evaluator", { exerciseScratch: false }));
      expect(codexCapture.threadOptions.sandboxMode).toBe("read-only");
      expect(codexCapture.threadOptions.networkAccessEnabled).toBeUndefined();
    });
  });

  // Item I: a silent empty completion (ok, 0 tokens, no text) is classified as a limit so runRole
  // falls back over roles.<role>.fallback (the codex→claude path proven by the auto-fallback tests
  // in roleRun.test.ts) instead of churning on a bogus empty verdict.
  describe("isEmptyCompletion (silent empty result → treated as a limit)", () => {
    it("is true ONLY for ok + zero tokens + no text", () => {
      expect(isEmptyCompletion({ ok: true, tokens: 0, resultText: "" })).toBe(true);
      expect(isEmptyCompletion({ ok: true, tokens: 0, resultText: "   \n " })).toBe(true); // whitespace-only counts as empty
    });
    it("is false when there is real output, tokens, or an error", () => {
      expect(isEmptyCompletion({ ok: true, tokens: 0, resultText: "hi" })).toBe(false); // has text
      expect(isEmptyCompletion({ ok: true, tokens: 5, resultText: "" })).toBe(false); // spent tokens
      expect(isEmptyCompletion({ ok: false, tokens: 0, resultText: "" })).toBe(false); // already an error
    });
  });

  // Item A: the promotion stamps the EXPLICIT `emptyCompletion` marker on our AgentResult —
  // the ORIGIN signal runRole's classification keys on (never re-inferred from tokens/text).
  describe("markEmptyCompletion (the explicit ec marker the Codex path sets)", () => {
    function base(over: Partial<AgentResult>): AgentResult {
      return {
        ok: true,
        subtype: "success",
        resultText: "",
        sessionId: "s",
        costUsd: 0,
        tokens: 0,
        numTurns: 1,
        hitMaxTurns: false,
        hitBudget: false,
        errors: [],
        tracePath: "",
        ...over,
      };
    }

    it("stamps emptyCompletion + promotes to a session limitHit on a silent empty completion", () => {
      const r = base({});
      markEmptyCompletion(r);
      expect(r.emptyCompletion).toBe(true);
      expect(r.ok).toBe(false);
      expect(r.limitHit?.kind).toBe("session");
      expect(r.errors.join(" ")).toMatch(/empty completion/i);
    });

    it("does NOT stamp a genuine limit that happens to have empty text / zero tokens (already failed)", () => {
      const r = base({ ok: false, limitHit: { kind: "usage", raw: "plan window" }, errors: ["limited"] });
      markEmptyCompletion(r);
      expect(r.emptyCompletion).toBeUndefined(); // origin distinguishable: not an ec
      expect(r.limitHit?.kind).toBe("usage"); // untouched
    });

    it("does NOT stamp a real (non-empty) result", () => {
      const r = base({ resultText: "answer", tokens: 12 });
      markEmptyCompletion(r);
      expect(r.emptyCompletion).toBeUndefined();
      expect(r.ok).toBe(true);
      expect(r.limitHit).toBeUndefined();
    });
  });
});

// U-A (#4): an auth/transport failure (401 / missing bearer / not logged in) means the session
// never ran — it's classified as a LimitHit(kind:"auth") so the build loop pauses-and-retries /
// falls back, rather than consuming it as a 0-score behavioral FAIL. Both classifiers are the pure,
// exported functions (string[] → LimitHit | undefined), exercised directly with no live calls.
describe("limitFromErrors — auth/transport failures classify as kind:auth (not a FAIL)", () => {
  const authSignatures = [
    "401 Unauthorized: Missing bearer or basic authentication",
    "Error: missing bearer token",
    "Not logged in · Please run /login",
    "please run /login to authenticate",
    "invalid api key provided",
    "authentication failed",
    "authentication required",
  ];

  for (const backend of [
    { name: "codex", fn: (e: string[]) => codexLimit(e) },
    { name: "claude", fn: (e: string[]) => claudeLimit(e) },
  ]) {
    describe(backend.name, () => {
      for (const sig of authSignatures) {
        it(`classifies "${sig.slice(0, 30)}…" as kind:auth`, () => {
          expect(backend.fn([sig])?.kind).toBe("auth");
        });
      }
      it("is case-insensitive and scoped to the joined error strings", () => {
        expect(backend.fn(["401 UNAUTHORIZED"])?.kind).toBe("auth");
        expect(backend.fn(["boot", "Missing Bearer"])?.kind).toBe("auth");
      });

      // #3: the auth branch must NOT swallow or re-label the existing rate/usage classification,
      // and a plain non-auth non-limit error still returns undefined.
      it("leaves rate/usage classification UNCHANGED and returns undefined for a plain error", () => {
        expect(backend.fn(["rate limit exceeded"])?.kind).toBe("rate");
        expect(backend.fn(["hit the usage limit"])?.kind).toBe("usage");
        expect(backend.fn(["429 too many requests"])?.kind).toBe("rate");
        // Non-auth limit signals classify CONSISTENTLY across both backends (quota→usage,
        // overloaded→rate) — closes a pre-existing claude/codex divergence on `quota`.
        expect(backend.fn(["quota exceeded for this org"])?.kind).toBe("usage");
        expect(backend.fn(["the model is overloaded, try again"])?.kind).toBe("rate");
        expect(backend.fn(["Reached maximum number of turns (2)"])).toBeUndefined();
        expect(backend.fn(["TypeError: cannot read property x of undefined"])).toBeUndefined();
        // a bare "401" without "unauthorized" is not enough to claim an auth failure
        expect(backend.fn(["exit code 401 lines processed"])).toBeUndefined();
      });
    });
  }
});

// Item J: the message-consumption seam must surface a terminal result (hitMaxTurns/hitBudget)
// instead of rejecting on the SDK's trailing exit-throw — see the ordering note in consumeQuery.
describe("consumeQuery — terminal results survive the SDK's trailing exit-throw", () => {
  // A hand-rolled AsyncIterable<SDKMessage> mirroring the observed SDK ordering: it yields the
  // listed messages, then (optionally) THROWS — exactly as query() does after an error result.
  function fakeStream(msgs: any[], throwAfter?: Error): AsyncIterable<any> {
    return {
      async *[Symbol.asyncIterator]() {
        for (const m of msgs) yield m;
        if (throwAfter) throw throwAfter;
      },
    };
  }

  function blankResult(): AgentResult {
    return {
      ok: false,
      subtype: "unknown",
      resultText: "",
      sessionId: "",
      costUsd: 0,
      tokens: 0,
      numTurns: 0,
      hitMaxTurns: false,
      hitBudget: false,
      errors: [],
      tracePath: "",
    };
  }

  function makeCtx() {
    const file = path.join(os.tmpdir(), `sparra-consumeQuery-${Date.now()}-${Math.random().toString(36).slice(2)}.md`);
    const trace = new TraceWriter(file, "# test\n");
    const req = { role: "tester", prompt: "p", systemPrompt: "s", model: "m", cwd: "/tmp", traceDir: os.tmpdir(), traceSeq: 1 } as AgentRequest;
    return { result: blankResult(), trace, req, echo: false };
  }

  const initMsg = { type: "system", subtype: "init", session_id: "sess-J", model: "m", uuid: "u1" };

  it("turn-cap: yields init + error_max_turns then THROWS ⇒ structured, resumable, no throw", async () => {
    const ctx = makeCtx();
    const r = await consumeQuery(
      fakeStream(
        [
          initMsg,
          { type: "result", subtype: "error_max_turns", is_error: true, errors: ["Reached maximum number of turns (2)"], num_turns: 2, total_cost_usd: 0, session_id: "sess-J", uuid: "u2" },
        ],
        new Error("Claude Code returned an error result: Reached maximum number of turns (2)"),
      ),
      ctx,
    );
    expect(r.hitMaxTurns).toBe(true);
    expect(r.hitBudget).toBe(false);
    expect(r.ok).toBe(false);
    expect(r.subtype).toBe("error_max_turns");
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.sessionId).toBe("sess-J");
  });

  it("records terminal_reason, stop_reason and permission denials from the result", async () => {
    const ctx = makeCtx();
    const r = await consumeQuery(
      fakeStream([
        initMsg,
        { type: "result", subtype: "success", result: "done", num_turns: 3, total_cost_usd: 0, session_id: "sess-J", stop_reason: "end_turn", terminal_reason: "completed", permission_denials: [{ tool_name: "Bash" }, { tool_name: "Bash" }] },
      ]),
      ctx,
    );
    expect(r).toMatchObject({ ok: true, terminalReason: "completed", stopReason: "end_turn", permissionDenials: 2 });
    expect(r.refused).toBeUndefined();
  });

  it("names the refused calls from the stream: first 5 + gap marker + last 5 in order, input ≤100 chars (S1, A11, rr-inputs 9)", async () => {
    const denials = Array.from({ length: 12 }, (_, i) =>
      i % 2
        ? { tool_name: "Write", tool_use_id: `t${i}`, tool_input: { file_path: `/ws/f${i}.ts`, content: "SECRET BODY" } }
        : { tool_name: "Bash", tool_use_id: `t${i}`, tool_input: { command: `cmd${i} `.padEnd(250, "x") } }
    );
    const r = await consumeQuery(
      fakeStream([initMsg, { type: "result", subtype: "success", result: "done", num_turns: 1, total_cost_usd: 0, session_id: "s", permission_denials: denials }]),
      makeCtx(),
    );
    expect(r.permissionDenials).toBe(12);
    expect(r.permissionDenied).toHaveLength(11);
    expect(r.permissionDenied!.map((d) => d.tool)).toEqual(["Bash", "Write", "Bash", "Write", "Bash", "…", "Write", "Bash", "Write", "Bash", "Write"]);
    expect(r.permissionDenied![5]).toEqual({ tool: "…", input: "2 refusals omitted" });
    for (const d of r.permissionDenied!) expect(d.input.length).toBeLessThanOrEqual(100);
    expect(r.permissionDenied![0]!.input).toBe(denials[0]!.tool_input.command!.slice(0, 100));
    expect(r.permissionDenied![1]!.input).toBe("/ws/f1.ts");
    expect(r.permissionDenied![10]!.input).toBe("/ws/f11.ts");
    expect(JSON.stringify(r.permissionDenied)).not.toContain("SECRET BODY");
    // the runner's untruncated copy (for redact-then-truncate) holds the full command
    expect(r.permissionDeniedFull![0]!.input).toBe(denials[0]!.tool_input.command);
  });

  it("an empty denial list omits permissionDenied; a denial with no tool_input reads as \"\" (A11b)", async () => {
    const empty = await consumeQuery(
      fakeStream([initMsg, { type: "result", subtype: "success", result: "done", num_turns: 1, total_cost_usd: 0, session_id: "s", permission_denials: [] }]),
      makeCtx(),
    );
    expect(empty).not.toHaveProperty("permissionDenied");
    const bare = await consumeQuery(
      fakeStream([initMsg, { type: "result", subtype: "success", result: "done", num_turns: 1, total_cost_usd: 0, session_id: "s", permission_denials: [{ tool_name: "Bash" }] }]),
      makeCtx(),
    );
    expect(bare.permissionDenied).toEqual([{ tool: "Bash", input: "" }]);
    expect(JSON.stringify(bare.permissionDenied)).not.toContain("undefined");
  });

  it("rr-inputs 9: 23 denials → 1–5, a 13-omitted gap marker, 19–23; 10 denials → all, no marker", () => {
    const mk = (n: number) => Array.from({ length: n }, (_, i) => ({ tool_name: "Bash", tool_input: { command: `cmd${i + 1}` } }));
    const named = namePermissionDenials(mk(23));
    expect(named.map((d) => d.input)).toEqual([
      "cmd1", "cmd2", "cmd3", "cmd4", "cmd5", "13 refusals omitted", "cmd19", "cmd20", "cmd21", "cmd22", "cmd23",
    ]);
    expect(named[5]).toEqual({ tool: "…", input: "13 refusals omitted" });
    const ten = namePermissionDenials(mk(10));
    expect(ten.map((d) => d.input)).toEqual(Array.from({ length: 10 }, (_, i) => `cmd${i + 1}`));
    expect(ten.some((d) => d.tool === "…")).toBe(false);
  });

  it("a non-Bash, non-path input falls back to compact JSON", () => {
    expect(namePermissionDenials([{ tool_name: "WebSearch", tool_input: { query: "q" } }])).toEqual([{ tool: "WebSearch", input: '{"query":"q"}' }]);
  });

  it("the runner's untruncated copy keeps a long path target whole (no 300-char target cap)", () => {
    const file_path = `/ws/${"d/".repeat(300)}x.ts`; // > 600 chars
    expect(namePermissionDenials([{ tool_name: "Write", tool_input: { file_path } }], 4096)[0]!.input).toBe(file_path);
    expect(namePermissionDenials([{ tool_name: "Write", tool_input: { file_path } }])[0]!.input).toBe(file_path.slice(0, 100));
  });

  it("a refusal (model_refusal_no_fallback / stop_reason refusal) sets refused", async () => {
    const ctx = makeCtx();
    const r = await consumeQuery(
      fakeStream([
        initMsg,
        { type: "system", subtype: "model_refusal_no_fallback", original_model: "m", content: "x", session_id: "sess-J" },
        { type: "result", subtype: "success", result: "I can't help", num_turns: 1, total_cost_usd: 0, session_id: "sess-J", stop_reason: "refusal" },
      ]),
      ctx,
    );
    expect(r.refused).toBe(true);
    expect(r.stopReason).toBe("refusal");
  });

  it("budget-cap: error_max_budget_usd then THROWS ⇒ hitBudget, no throw", async () => {
    const ctx = makeCtx();
    const r = await consumeQuery(
      fakeStream(
        [
          initMsg,
          { type: "result", subtype: "error_max_budget_usd", is_error: true, errors: ["Reached max budget"], num_turns: 1, total_cost_usd: 5, session_id: "sess-J", uuid: "u2" },
        ],
        new Error("Claude Code returned an error result: Reached max budget"),
      ),
      ctx,
    );
    expect(r.hitBudget).toBe(true);
    expect(r.hitMaxTurns).toBe(false);
    expect(r.ok).toBe(false);
    expect(r.subtype).toBe("error_max_budget_usd");
    expect(r.sessionId).toBe("sess-J");
  });

  it("pre-result failure (negative): init then THROWS with NO result ⇒ REJECTS (gate is on the result, not sessionId)", async () => {
    const ctx = makeCtx();
    await expect(
      consumeQuery(fakeStream([initMsg], new Error("spawn ENOENT")), ctx),
    ).rejects.toThrow(/spawn ENOENT/);
    // The init message arrived (sessionId captured) but a never-completed run must NOT
    // be returned as a silent ok:false result.
    expect(ctx.result.subtype).toBe("unknown");
  });

  // U-2 (a): auth pre-result throw → limitHit.kind="auth", no reject.
  // Drives the NEW !gotResult catch path via a throwing fakeStream — distinct from the existing
  // limitFromErrors unit tests (which test the classifier directly, not the intercept point).
  describe("consumeQuery — auth pre-result throw → limitHit.kind=auth, no reject (U-2 assertion a)", () => {
    const authSignatures = [
      "401 Unauthorized: Missing bearer or basic authentication",
      "Error: Not logged in · please run /login",
      "invalid api key provided by the caller",
      "authentication failed with the provider",
      "authentication required to use this endpoint",
    ];

    for (const sig of authSignatures) {
      it(`auth sig "${sig.slice(0, 45)}…" → limitHit.kind=auth, no throw`, async () => {
        const ctx = makeCtx();
        // Stream throws BEFORE any result message (gotResult remains false).
        const throwingStream: AsyncIterable<any> = {
          async *[Symbol.asyncIterator]() { throw new Error(sig); },
        };
        const r = await consumeQuery(throwingStream, ctx);
        expect(r.limitHit?.kind).toBe("auth");
        expect(r.errors.join(" ")).toContain(sig);
        // No throw — the promise resolves.
      });
    }

    it("negative: non-auth pre-result throw (spawn ENOENT) still REJECTS — no bogus limitHit", async () => {
      // This is the existing :364 behavior — must not be altered by the auth intercept.
      const ctx = makeCtx();
      const throwingStream: AsyncIterable<any> = {
        async *[Symbol.asyncIterator]() {
          yield { type: "system", subtype: "init", session_id: "s", model: "m", uuid: "u1" };
          throw new Error("spawn ENOENT: /usr/bin/claude");
        },
      };
      await expect(consumeQuery(throwingStream, ctx)).rejects.toThrow(/spawn ENOENT/);
      expect(ctx.result.limitHit).toBeUndefined(); // no bogus limitHit
    });

    it("adversarial: a rate-limit pre-result throw does NOT match auth — still rejects (only auth → limitHit)", async () => {
      // The contract is auth-only; a rate-limit pre-result throw is a genuine error, not an auth failure.
      const ctx = makeCtx();
      const throwingStream: AsyncIterable<any> = {
        async *[Symbol.asyncIterator]() { throw new Error("rate limit exceeded (429)"); },
      };
      await expect(consumeQuery(throwingStream, ctx)).rejects.toThrow(/rate limit/);
      expect(ctx.result.limitHit).toBeUndefined();
    });
  });

  // U-2 (b): 0-turn empty completion → emptyCompletion:true + limitHit.
  // Drives the NEW markEmptyCompletion-equivalent path at the end of consumeQuery.
  describe("consumeQuery — 0-turn empty completion → emptyCompletion + limitHit (U-2 assertion b)", () => {
    it("ok:true + numTurns:0 + empty resultText → emptyCompletion:true, limitHit set, ok:false", async () => {
      const ctx = makeCtx();
      // A success result with 0 turns and no output text.
      const r = await consumeQuery(
        fakeStream([
          { type: "system", subtype: "init", session_id: "s-empty", model: "m", uuid: "u1" },
          { type: "result", subtype: "success", is_error: false, result: "", num_turns: 0, total_cost_usd: 0, session_id: "s-empty", uuid: "u2" },
        ]),
        ctx,
      );
      expect(r.emptyCompletion).toBe(true);
      expect(r.limitHit).toBeDefined();
      expect(r.ok).toBe(false); // promoted to infra failure
      expect(r.errors.join(" ")).toMatch(/empty completion/i);
    });

    it("ok:true + numTurns:0 + whitespace-only resultText → also promoted (whitespace counts as empty)", async () => {
      const ctx = makeCtx();
      const r = await consumeQuery(
        fakeStream([
          { type: "system", subtype: "init", session_id: "s-ws", model: "m", uuid: "u1" },
          { type: "result", subtype: "success", is_error: false, result: "   \n  ", num_turns: 0, total_cost_usd: 0, session_id: "s-ws", uuid: "u2" },
        ]),
        ctx,
      );
      expect(r.emptyCompletion).toBe(true);
      expect(r.limitHit).toBeDefined();
    });

    it("negative: normal success (numTurns>=1, non-empty text) → NOT promoted (no emptyCompletion, no limitHit)", async () => {
      const ctx = makeCtx();
      const r = await consumeQuery(
        fakeStream([
          { type: "system", subtype: "init", session_id: "s-real", model: "m", uuid: "u1" },
          { type: "result", subtype: "success", is_error: false, result: "real answer", num_turns: 1, total_cost_usd: 0.5, session_id: "s-real", uuid: "u2" },
        ]),
        ctx,
      );
      expect(r.emptyCompletion).toBeUndefined();
      expect(r.limitHit).toBeUndefined();
      expect(r.ok).toBe(true);
      expect(r.resultText).toBe("real answer");
    });

    it("negative: numTurns>=1 + empty text → NOT promoted (turns happened, content may have been in tools not result text)", async () => {
      const ctx = makeCtx();
      const r = await consumeQuery(
        fakeStream([
          { type: "system", subtype: "init", session_id: "s-t1e", model: "m", uuid: "u1" },
          { type: "result", subtype: "success", is_error: false, result: "", num_turns: 1, total_cost_usd: 0.1, session_id: "s-t1e", uuid: "u2" },
        ]),
        ctx,
      );
      expect(r.emptyCompletion).toBeUndefined();
      expect(r.ok).toBe(true); // genuine run with 1 turn but no result text — still a valid outcome
    });
  });

  it("success control: init + success result ⇒ ok:true, resultText populated, no throw", async () => {
    const ctx = makeCtx();
    const r = await consumeQuery(
      fakeStream([
        initMsg,
        { type: "result", subtype: "success", is_error: false, result: "all done", num_turns: 1, total_cost_usd: 1, session_id: "sess-J", uuid: "u2" },
      ]),
      ctx,
    );
    expect(r.ok).toBe(true);
    expect(r.subtype).toBe("success");
    expect(r.resultText).toBe("all done");
    expect(r.sessionId).toBe("sess-J");
  });
});

// fl-signals T4: a session STOPPED by a usage/rate limit that still ends on a `success` result.
describe("consumeQuery — completed-session usage/rate limit → ok:false + limitHit", () => {
  const stream = (msgs: any[]): AsyncIterable<any> => ({
    async *[Symbol.asyncIterator]() {
      for (const m of msgs) yield m;
    },
  });
  const ctxWithEvents = () => {
    const events: any[] = [];
    const file = path.join(os.tmpdir(), `sparra-limit-${Date.now()}-${Math.random().toString(36).slice(2)}.md`);
    const req = { role: "generator", prompt: "p", systemPrompt: "s", model: "m", cwd: "/tmp", traceDir: os.tmpdir(), traceSeq: 1, onEvent: (e: any) => events.push(e) } as AgentRequest;
    const result: AgentResult = { ok: false, subtype: "unknown", resultText: "", sessionId: "", costUsd: 0, tokens: 0, numTurns: 0, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "" };
    return { events, ctx: { result, trace: new TraceWriter(file, "# t\n"), req, echo: false } };
  };
  const assistant = (text: string) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
  const rle = (info: any) => ({ type: "rate_limit_event", rate_limit_info: info });
  const success = (result: string, extra: any = {}) => ({ type: "result", subtype: "success", result, num_turns: 4, total_cost_usd: 0, session_id: "s", ...extra });
  const run = async (msgs: any[]) => {
    const { events, ctx } = ctxWithEvents();
    const r = await consumeQuery(stream(msgs), ctx);
    return { r, resultEvent: events.find((e) => e.kind === "result") };
  };

  it("A7 a rejected rate_limit_event with no later turn → ok:false, usage limitHit with resetAt", async () => {
    const { r, resultEvent } = await run([assistant("partial report"), rle({ status: "rejected", rateLimitType: "five_hour", resetsAt: 1766300000 }), success("partial report")]);
    expect(r.ok).toBe(false);
    expect(r.limitHit?.kind).toBe("usage");
    expect(r.limitHit?.resetAt).toBe(1766300000000);
    expect(r.errors.length).toBeGreaterThan(0);
    expect(resultEvent.ok).toBe(false);
  });

  it("an allowed window with overageStatus rejected (no overage on the plan) is not a limit stop", async () => {
    // Field case (exercise-env loop, 2026-12-21): status allowed at 21% of the 5-hour window, overage
    // unavailable → the finished contract was dropped as a "usage limit".
    const info = { status: "allowed", overageStatus: "rejected", rateLimitType: "five_hour", utilization: 0.21, resetsAt: 1766300000 };
    for (const msgs of [
      [rle(info), assistant("full report"), success("full report")],
      [assistant("full report"), rle(info), success("full report")],
    ]) {
      const { r, resultEvent } = await run(msgs);
      expect(r.ok).toBe(true);
      expect(r.limitHit).toBeUndefined();
      expect(resultEvent.ok).toBe(true);
    }
  });

  it("A8 recovery: a later assistant turn or a later allowed event clears the pending limit", async () => {
    const rejected = rle({ status: "rejected", rateLimitType: "five_hour", resetsAt: 1766300000 });
    for (const msgs of [
      [rejected, assistant("resumed and finished"), success("finished report")],
      [rejected, rle({ status: "allowed" }), success("finished report")],
      [rejected, rle({ status: "allowed_warning" }), success("finished report")],
    ]) {
      const { r } = await run(msgs);
      expect(r.ok).toBe(true);
      expect(r.limitHit).toBeUndefined();
    }
  });

  it("A9 a success whose WHOLE text is a known limit notice → ok:false, usage limitHit (epoch form → resetAt)", async () => {
    for (const text of [
      "Claude AI usage limit reached|1766300000",
      "You've hit your limit · resets 3pm (America/Los_Angeles)",
      // Field case (Silverpoint loop, 2026-12-21): the hyphenated window name.
      "You've hit your 5-hour limit · resets 4:30pm (Asia/Tokyo)",
      "You've hit your weekly limit · resets Mon 9am",
      "5-hour limit reached ∙ resets 3pm",
      "Weekly limit reached ∙ resets Mon 9am",
      "Session limit reached ∙ resets 3pm",
    ]) {
      const { r } = await run([success(text)]);
      expect(r.ok, text).toBe(false);
      expect(r.limitHit?.kind, text).toBe("usage");
    }
    expect(limitFromResultText("Claude AI usage limit reached|1766300000")?.resetAt).toBe(1766300000000);
  });

  it("A9b success + is_error:true → ok:false with limitHit (429 status, or the limit text); onEvent ok:false", async () => {
    const a = await run([success("API Error: 429 too many requests", { is_error: true, api_error_status: 429 })]);
    expect(a.r.ok).toBe(false);
    expect(a.r.limitHit).toBeDefined();
    expect(a.resultEvent.ok).toBe(false);
    const b = await run([success("You've hit your limit · resets 3pm", { is_error: true })]);
    expect(b.r.ok).toBe(false);
    expect(b.r.limitHit?.kind).toBe("usage");
    expect(b.r.errors).toContain("You've hit your limit · resets 3pm");
    expect(b.resultEvent.ok).toBe(false);
  });

  it("A10 negatives: prose mentioning a limit stays ok:true with no limitHit", async () => {
    for (const text of [
      "## Report\nFixed the bug where the usage limit reached message was shown.\nAlso handled the rate limit retry.",
      "User saw: You've hit your limit · resets 3pm — fixed",
      "You've hit your limit · resets 3pm\nThen I fixed the banner that renders it.",
      "Weekly limit reached is now rendered in the banner",
      "Weekly limit reached - resets now persist across restarts",
      "Claude AI usage limit reached|1766300000 is the string we now parse",
      "> You've hit your limit · resets 3pm",
    ]) {
      const { r, resultEvent } = await run([success(text)]);
      expect(r.ok, text).toBe(true);
      expect(r.limitHit, text).toBeUndefined();
      expect(resultEvent.ok).toBe(true);
    }
  });
});

describe("sp-touchstone — TraceWriter redacts a Touchstone lease handle (A12)", () => {
  it("a header and a write carrying the handle leave no sentinel in the trace file", async () => {
    const S = "tslease-SENTINEL-7f3a";
    const fs = await import("node:fs");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-trace-lease-"));
    registerLeaseSecret(S);
    try {
      const file = path.join(dir, "01-evaluator.md");
      const trace = new TraceWriter(file, `# header TOUCHSTONE_LEASE=${S}\n`);
      await trace.write(`**assistant:** my lease is ${S}\n`);
      const text = fs.readFileSync(file, "utf8");
      expect(text).not.toContain(S);
      expect(text.split(LEASE_REDACTED)).toHaveLength(3);
    } finally {
      resetTouchstoneForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
