import { describe, it, expect, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { getBackend, listBackends, registerBackend, type AgentBackend, type AgentRequest, type AgentResult } from "../src/sdk/backend.ts";
import { codexBackend, codexSandboxMode, isEmptyCompletion, markEmptyCompletion, limitFromErrors as codexLimit } from "../src/sdk/backends/codex.ts";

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
import { consumeQuery, limitFromErrors as claudeLimit, limitNoticeFromText } from "../src/sdk/backends/claude.ts";
import { TraceWriter } from "../src/sdk/trace.ts";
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

  // U5: a provider limit delivered as a "success" result whose text is the notice (field evidence
  // 2026-10-17: `ok:true`, cost > $1, no limitHit, resultText "You've hit your session limit · …").
  describe("consumeQuery — success result carrying a provider limit notice → limitHit (U5)", () => {
    const NOTICE = "You've hit your session limit · resets 12:30pm (Asia/Tokyo)";
    const rejected = (extra: Record<string, unknown> = {}) => ({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: 1_900_000_000, rateLimitType: "five_hour", ...extra },
      uuid: "u-rl",
      session_id: "s-lim",
    });
    const success = (text: string, turns = 7) => ({
      type: "result", subtype: "success", is_error: false, result: text, num_turns: turns, total_cost_usd: 1.4, session_id: "s-lim", uuid: "u-res",
    });
    const init = { type: "system", subtype: "init", session_id: "s-lim", model: "m", uuid: "u-init" };

    it("notice-as-success (no rate_limit_event) → ok:false, limitHit from the text, notice in errors, sessionId kept", async () => {
      const ctx = makeCtx();
      const r = await consumeQuery(fakeStream([init, success(NOTICE)]), ctx);
      expect(r.ok).toBe(false);
      expect(r.limitHit?.kind).toBe("session");
      expect(r.limitHit?.raw).toContain("session limit");
      expect(r.errors).toEqual([NOTICE]);
      expect(r.emptyCompletion).toBeUndefined(); // a real run (7 turns, $1.4) — not the 0-turn marker
      expect(r.sessionId).toBe("s-lim"); // resumable after the reset
      expect(r.costUsd).toBe(1.4);
    });

    it("pending REJECTED rate_limit_event + notice → the event's structured fields (resetAt, rateLimitType) win", async () => {
      const ctx = makeCtx();
      const r = await consumeQuery(fakeStream([init, rejected(), success(NOTICE)]), ctx);
      expect(r.ok).toBe(false);
      expect(r.limitHit?.resetAt).toBe(1_900_000_000_000);
      expect(r.limitHit?.rateLimitType).toBe("five_hour");
      expect(r.limitHit?.kind).toBe("usage");
      expect(r.errors).toEqual([NOTICE]);
    });

    it("pending REJECTED rate_limit_event + a substantive success reply → stays a success (SDK recovered)", async () => {
      const ctx = makeCtx();
      const r = await consumeQuery(fakeStream([init, rejected(), success("Implemented the feature; all 12 tests pass.")]), ctx);
      expect(r.ok).toBe(true);
      expect(r.limitHit).toBeUndefined();
      expect(r.errors).toEqual([]);
    });

    it("pending REJECTED five_hour event + a substantive reply that opens by quoting the notice → stays ok:true (SDK recovered)", async () => {
      const ctx = makeCtx();
      const reply =
        "You've hit your session limit · resets 12:30pm (Asia/Tokyo), but I completed the implementation and all 42 tests pass.";
      const r = await consumeQuery(fakeStream([init, rejected({ rateLimitType: "five_hour" }), success(reply)]), ctx);
      expect(r.ok).toBe(true);
      expect(r.limitHit).toBeUndefined();
      expect(r.errors).toEqual([]);
      expect(r.resultText).toBe(reply);
    });

    it("a long reply that merely mentions 'session limit' is NOT a limit", async () => {
      const ctx = makeCtx();
      const long = "You've hit your session limit handling bug? No — " + "I fixed the retry path and verified it. ".repeat(10);
      const r = await consumeQuery(fakeStream([init, success(long)]), ctx);
      expect(r.ok).toBe(true);
      expect(r.limitHit).toBeUndefined();
    });
  });

  // Short, notice-shaped sentences whose "<category> limit" is NOT a provider window/plan.
  const NON_PROVIDER_LIMIT_SENTENCES = [
    "You've hit your file size limit.",
    "You've hit your patience limit.",
    "You've hit your rate limit.",
    "You've hit your token limit",
    "You've hit your context limit · resets 3pm",
    "You've hit your character limit.",
    "You've hit your upload size limit · try again later",
    "You have reached the max file size limit",
    "You've hit your free tier limit.",
  ];

  describe("consumeQuery — pending rejected event + non-provider 'limit' sentence stays a success (U5)", () => {
    it.each(NON_PROVIDER_LIMIT_SENTENCES)("rejected five_hour event + %j → ok:true, no limitHit", async (sentence) => {
      const ctx = makeCtx();
      const r = await consumeQuery(
        fakeStream([
          { type: "system", subtype: "init", session_id: "s-np", model: "m", uuid: "u1" },
          { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1_900_000_000, rateLimitType: "five_hour" }, uuid: "u2", session_id: "s-np" },
          { type: "result", subtype: "success", is_error: false, result: sentence, num_turns: 3, total_cost_usd: 0.5, session_id: "s-np", uuid: "u3" },
        ]),
        ctx,
      );
      expect(r.ok).toBe(true);
      expect(r.limitHit).toBeUndefined();
      expect(r.errors).toEqual([]);
      expect(r.resultText).toBe(sentence);
    });
  });

  describe("limitNoticeFromText — pure, anchored notice matcher (U5)", () => {
    it.each([
      ["You've hit your session limit · resets 12:30pm (Asia/Tokyo)", "session"],
      ["You’ve hit your session limit · resets 3pm", "session"],
      ["You've hit your usage limit · resets Oct 20, 9am", "usage"],
      ["You've hit your weekly limit · resets Mon 9am (UTC)", "usage"],
      ["You've hit your Opus limit · resets 5pm", "usage"],
      ["You've hit your limit", "usage"],
      ["  You've hit your session limit.\n", "session"],
      ["Claude usage limit reached|1760000000", "usage"],
      ["You've hit your session limit · resets 3am", "session"],
      ["You've hit your session limit · resets Oct 18, 9am", "session"],
      ["You've hit your session limit · resets Oct 18, 9:30am (America/Los_Angeles)", "session"],
      ["You've hit your session limit · resets tomorrow at 9am (UTC).", "session"],
      ["You've hit your session limit · resets 12:30pm (Asia/Tokyo).", "session"],
      ["You've hit your session limit. Try again later.", "session"],
      ["You've hit your usage limit, please try again in 5 hours", "usage"],
      ["You've hit your 5-hour limit · resets 3pm", "usage"],
      ["YOU’VE HIT YOUR FIVE-HOUR LIMIT · resets 3pm (UTC)", "usage"],
      ["You've hit your daily limit · resets 9am", "usage"],
      ["You've hit your monthly limit · resets Nov 1, 9am", "usage"],
      ["You've hit your Sonnet limit · resets 5pm", "usage"],
      ["You've hit your Fable usage limit · resets 5pm", "usage"],
      ["You've hit your Opus weekly limit · resets Mon 9am (UTC)", "usage"],
      ["You've hit your weekly Opus limit · resets Mon 9am (UTC)", "usage"],
      ["You have reached the session limit · resets 3pm", "session"],
    ])("matches %j → %s", (text, kind) => {
      expect(limitNoticeFromText(text)?.kind).toBe(kind);
    });

    it.each([
      "",
      "done",
      ...NON_PROVIDER_LIMIT_SENTENCES,
      "I fixed the session limit bug in retry.ts.",
      "The session limit · resets 12:30pm is shown in the UI now.", // mentions it, not the notice
      "You've hit your session limit handler and it works", // prefix-alike with a substantive tail
      "You've hit your session limit · resets 12:30pm\nThen I continued and wrote src/a.ts with all the changes.", // notice + more content
      "Summary: You've hit your session limit · resets 12:30pm",
      "You've hit your session limit · resets " + "x".repeat(300), // over-long
      // Notice-shaped OPENING followed by a real completion report / more prose — must NOT be a limit.
      "You've hit your session limit · resets 12:30pm (Asia/Tokyo), but I completed the implementation and all 42 tests pass.",
      "You've hit your session limit · resets 12:30pm (Asia/Tokyo). I completed the implementation.",
      "You've hit your session limit · resets 12:30pm (Asia/Tokyo) — done: edited src/a.ts, tests pass",
      "You've hit your session limit · resets 12:30pm (Asia/Tokyo) and I finished anyway",
      "You've hit your session limit · resets 3am; the work is complete",
      "You've hit your session limit · resets soon, work done",
      "You've hit your session limit · resets 12:30pm (Asia/Tokyo) {\"done\":true,\"filesChanged\":5}",
      "You've hit your session limit · resets 12:30pm (Asia/Tokyo)\n```json\n{\"done\":true}\n```",
      "You've hit your session limit, but I completed the implementation and all 42 tests pass.",
      "You've hit your usage limit · try again later because I already finished the task",
      "You've hit your session limit · resets 12:30pm (Asia/Tokyo) (see notes)",
      "You've hit your weekly limit · please try again in 5 hours, but first here is my report",
    ])("does NOT match %j", (text) => {
      expect(limitNoticeFromText(text)).toBeUndefined();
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
