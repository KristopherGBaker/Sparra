import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { refuteFailures, renderRefuteSection, parseRefutations, type RefuteOutput } from "../src/build/refute.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig, normalizeRefuteConfig, type RefuteConfig, type RoleConfig } from "../src/config.ts";
import { DEFAULT_PROMPTS } from "../src/prompts.ts";
import type { Ctx } from "../src/context.ts";
import type { Verdict } from "../src/build/types.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

/**
 * U7 refute-the-fail — the refuter session in isolation. Every session is an injected fake: no live
 * model calls. Guard tests pair each guarded case with a contrasting case in this file, so removing a
 * guard (independence, holdout scope/hook, id validation, cap) fails a test here.
 */

const HOLDOUT_LINE = "The secret acceptance check nobody may see in a prompt.";

function captureStdout() {
  const prior = process.env.SPARRA_LOG_IN_TESTS;
  process.env.SPARRA_LOG_IN_TESTS = "1";
  let buf = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    return true;
  });
  return {
    lines: () => buf,
    restore: () => {
      spy.mockRestore();
      if (prior === undefined) delete process.env.SPARRA_LOG_IN_TESTS;
      else process.env.SPARRA_LOG_IN_TESTS = prior;
    },
  };
}

/** A ctx whose root holds a holdout, built on a SEPARATE workspace dir (worktree-shaped), plus a
 *  holdout-free extra read dir. */
async function makeCtx(withHoldout = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-refute-root-"));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-refute-ws-"));
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-refute-extra-"));
  const paths = new Paths(root);
  await paths.ensureScaffold();
  const store = StateStore.create(paths, "greenfield");
  const config = defaultConfig();
  config.build.extraReadDirs = [extra];
  const ctx: Ctx = { root, paths, config, store };
  if (withHoldout) fs.writeFileSync(paths.holdout, `# Holdout\n\n- ${HOLDOUT_LINE}\n`);
  const cleanup = () => {
    for (const d of [root, ws, extra]) fs.rmSync(d, { recursive: true, force: true });
  };
  return { ctx, root, ws, extra, cleanup };
}

const item = { id: "item-001", title: "thing", summary: "", dependsOn: [], rationale: "" };
const OPUS: RoleConfig = { model: "opus", effort: "high" };
const CFG: RefuteConfig = { enabled: true, maxBudgetUsd: 1, maxAssertions: 8 };

function verdictOf(assertions: Verdict["assertions"], over: Partial<Verdict> = {}): Verdict {
  return {
    assertions,
    scores: { design: 10, originality: 80, craft: 80, functionality: 80 },
    weightedTotal: 30,
    verdict: "fail",
    blocking: ["b"],
    notes: "n",
    ...over,
  };
}

function result(resultText: string, over: Partial<RunResult> = {}): RunResult {
  return {
    ok: true, subtype: "success", resultText, sessionId: "r", costUsd: 0.25, tokens: 40,
    numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "", ...over,
  };
}

function session(reply: string | ((p: RunSessionParams) => RunResult | Promise<RunResult>)) {
  const calls: RunSessionParams[] = [];
  const fn = async (p: RunSessionParams): Promise<RunResult> => {
    calls.push(p);
    return typeof reply === "string" ? result(reply) : reply(p);
  };
  return { calls, fn };
}

const reply = (entries: unknown[]) => "checked.\n```json\n" + JSON.stringify({ refutations: entries }) + "\n```";

async function refute(
  ctx: Ctx,
  ws: string,
  verdict: Verdict,
  fn: (p: RunSessionParams) => Promise<RunResult>,
  over: { config?: RefuteConfig; evaluatorRole?: RoleConfig; contractText?: string; remainingBudgetUsd?: number } = {},
) {
  return refuteFailures({
    ctx, item, verdict, workspaceDir: ws, round: 2, traceDir: ws, traceSeq: 1,
    contractText: over.contractText ?? "1. the CLI prints hello\n2. exits 0",
    config: over.config ?? CFG,
    evaluatorRole: over.evaluatorRole ?? OPUS,
    remainingBudgetUsd: over.remainingBudgetUsd ?? 0,
    runSessionFn: fn,
  });
}

async function decision(call: RunSessionParams, tool: string, input: Record<string, unknown>): Promise<string> {
  const cb = call.hooks!.PreToolUse![0]!.hooks[0]!;
  const out: any = await cb({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input } as any, "id", {} as any);
  return out?.hookSpecificOutput?.permissionDecision ?? "defer";
}

describe("build.refute config (A3)", () => {
  it("defaults: off, numeric caps, a Claude refuter role on a different model than the evaluator", () => {
    const cfg = defaultConfig();
    expect(cfg.build.refute.enabled).toBe(false);
    expect(typeof cfg.build.refute.maxBudgetUsd).toBe("number");
    expect(Number.isFinite(cfg.build.refute.maxBudgetUsd)).toBe(true);
    expect(Number.isInteger(cfg.build.refute.maxAssertions)).toBe(true);
    expect(cfg.build.refute.maxAssertions).toBeGreaterThan(0);
    expect(cfg.roles.refuter.backend ?? "claude").toBe("claude");
    expect(typeof cfg.roles.refuter.model).toBe("string");
    expect(cfg.roles.refuter.model).not.toBe(cfg.roles.evaluator.model);
  });

  it("normalization: every bad value → its default with ONE warning naming them; never throws", () => {
    const def = defaultConfig().build.refute;
    const badEnabled: unknown[] = ["true", 1, null];
    const badBudget: unknown[] = [NaN, Infinity, -1, "5"];
    const badMax: unknown[] = [0, -2, 1.5, NaN, Infinity];
    for (const enabled of badEnabled) {
      for (const maxBudgetUsd of badBudget) {
        for (const maxAssertions of badMax) {
          const out = captureStdout();
          let got: RefuteConfig;
          try {
            got = normalizeRefuteConfig({ enabled, maxBudgetUsd, maxAssertions } as unknown as RefuteConfig);
          } finally {
            out.restore();
          }
          expect(got).toEqual(def);
          const warnings = out.lines().split("\n").filter((l) => l.includes("build.refute"));
          expect(warnings).toHaveLength(1);
          expect(warnings[0]).toMatch(/enabled, maxBudgetUsd, maxAssertions/);
        }
      }
    }
  });

  it("normalization contrast: valid values pass through silently; absent/garbage blocks → defaults", () => {
    const out = captureStdout();
    const ok = normalizeRefuteConfig({ enabled: true, maxBudgetUsd: 2.5, maxAssertions: 3 });
    const absent = normalizeRefuteConfig(undefined);
    const nul = normalizeRefuteConfig(null);
    out.restore();
    expect(ok).toEqual({ enabled: true, maxBudgetUsd: 2.5, maxAssertions: 3 });
    expect(absent).toEqual(defaultConfig().build.refute);
    expect(nul).toEqual(defaultConfig().build.refute);
    expect(out.lines()).not.toContain("build.refute");
  });
});

describe("refuteFailures — independence (A9)", () => {
  const failed = verdictOf([{ id: 1, pass: false, evidence: "printed nothing" }]);

  it("same backend+model as the evaluator that graded → no session, a warning, empty set", async () => {
    const { ctx, ws, cleanup } = await makeCtx();
    ctx.config.roles.refuter = { model: "opus" };
    const s = session(reply([{ id: 1, refuted: true, reason: "r" }]));
    const out = captureStdout();
    const res = await refute(ctx, ws, failed, s.fn, { evaluatorRole: { model: "opus", effort: "high" } });
    out.restore();
    expect(s.calls).toHaveLength(0);
    expect(res.refuted.size).toBe(0);
    expect(res.skipped).toMatch(/same model/);
    expect(out.lines()).toMatch(/refutation skipped/);
    cleanup();
  });

  it("the identity is the ACTUAL evaluator role passed in (a limit fallback), not roles.evaluator", async () => {
    const { ctx, ws, cleanup } = await makeCtx();
    ctx.config.roles.evaluator = { model: "opus", fallback: { backend: "codex", model: "gpt-5.5" } };
    ctx.config.roles.refuter = { backend: "codex", model: "gpt-5.5" };
    const s = session(reply([{ id: 1, refuted: true, reason: "r" }]));
    const res = await refute(ctx, ws, failed, s.fn, { evaluatorRole: { backend: "codex", model: "gpt-5.5" } });
    expect(s.calls).toHaveLength(0);
    expect(res.refuted.size).toBe(0);
    cleanup();
  });

  it("contrast: a different model (or the same model on another backend) runs the session", async () => {
    const { ctx, ws, cleanup } = await makeCtx();
    ctx.config.roles.refuter = { model: "sonnet" };
    const s = session(reply([{ id: 1, refuted: true, reason: "hello is printed" }]));
    const res = await refute(ctx, ws, failed, s.fn, { evaluatorRole: OPUS });
    expect(s.calls).toHaveLength(1);
    expect([...res.refuted]).toEqual(["1"]);
    ctx.config.roles.refuter = { backend: "codex", model: "opus" };
    const s2 = session(reply([]));
    await refute(ctx, ws, failed, s2.fn, { evaluatorRole: OPUS });
    expect(s2.calls).toHaveLength(1);
    cleanup();
  });
});

describe("refuteFailures — holdout wall + read-only guard (A10)", () => {
  const failed = verdictOf([{ id: 1, pass: false, evidence: "printed nothing" }]);

  it("drops the holdout-bearing dir from the read scope, keeps the holdout-free one, and attaches the deny-hook", async () => {
    const { ctx, root, ws, extra, cleanup } = await makeCtx();
    const s = session(reply([]));
    await refute(ctx, ws, failed, s.fn);
    const call = s.calls[0]!;
    expect(call.additionalDirectories ?? []).not.toContain(root); // holdout-bearing (.sparra + HOLDOUT.md)
    expect(call.additionalDirectories ?? []).toContain(extra); // holdout-free extraReadDir kept
    // The deny-hook: a Read of the holdout is denied; a Read in the kept dir is allowed.
    expect(await decision(call, "Read", { file_path: ctx.paths.holdout })).toBe("deny");
    expect(await decision(call, "Read", { file_path: path.join(extra, "notes.md") })).toBe("allow");
    expect(await decision(call, "Read", { file_path: path.join(ws, "src", "a.ts") })).toBe("allow");
    // Read-only: no write tools offered, and a write is denied by the guard.
    expect(call.tools).toEqual(["Read", "Glob", "Grep", "Bash"]);
    expect(await decision(call, "Write", { file_path: path.join(ws, "a.ts"), content: "x" })).toBe("deny");
    expect(await decision(call, "Edit", { file_path: path.join(ws, "a.ts"), old_string: "a", new_string: "b" })).toBe("deny");
    expect(call.permissionMode).not.toBe("bypassPermissions");
    cleanup();
  });

  it("a prompt carrying holdout text throws via assertNoHoldoutLeak (no session); contrast: a clean contract runs", async () => {
    const { ctx, ws, cleanup } = await makeCtx();
    const s = session(reply([]));
    await expect(refute(ctx, ws, failed, s.fn, { contractText: `1. ${HOLDOUT_LINE}` })).rejects.toThrow(/Holdout leaked into the refuter prompt/);
    expect(s.calls).toHaveLength(0);
    await refute(ctx, ws, failed, s.fn, { contractText: "1. the CLI prints hello" });
    expect(s.calls).toHaveLength(1);
    cleanup();
  });

  it("holdout text quoted in the evidence is redacted before it reaches the prompt", async () => {
    const { ctx, ws, cleanup } = await makeCtx();
    const s = session(reply([]));
    const leaky = verdictOf([{ id: 1, pass: false, evidence: `failed: ${HOLDOUT_LINE}`, repro: `run ${HOLDOUT_LINE}` }]);
    await refute(ctx, ws, leaky, s.fn);
    expect(s.calls[0]!.prompt).not.toContain(HOLDOUT_LINE);
    expect(s.calls[0]!.prompt).toContain("[redacted: holdout]");
    cleanup();
  });
});

describe("refuteFailures — prompt content + cap (A11)", () => {
  it("carries the contract and each failed id's evidence + expected/actual/repro/files; never passed/un-run/env-blocked ids", async () => {
    const { ctx, ws, cleanup } = await makeCtx();
    const s = session(reply([]));
    const v = verdictOf(
      [
        { id: 1, pass: false, evidence: "no output", expected: "prints hello", actual: "prints nothing", repro: "node cli.js", files: ["src/cli.ts:4"] },
        { id: 2, pass: true, evidence: "PASSED-EVIDENCE" },
        { id: 3, pass: false, evidence: "UNRUN-EVIDENCE" },
        { id: 4, pass: false, evidence: "ENVBLOCK-EVIDENCE" },
        { id: "5b", pass: false, evidence: "second failure" },
      ],
      {
        unrunAssertionIds: [3],
        envBlock: { model: "jev", assertions: [{ id: 4, noul: 0.95, choice: "environment_blocked", confidence: 0.9, band: "auto" }] },
      },
    );
    await refute(ctx, ws, v, s.fn, { contractText: "CONTRACT-BODY-MARKER" });
    const prompt = s.calls[0]!.prompt;
    expect(prompt).toContain("CONTRACT-BODY-MARKER");
    expect(prompt).toContain("- #1: no output");
    expect(prompt).toContain("expected: prints hello");
    expect(prompt).toContain("actual: prints nothing");
    expect(prompt).toContain("repro: node cli.js");
    expect(prompt).toContain("files: src/cli.ts:4");
    expect(prompt).toContain("- #5b: second failure");
    for (const absent of ["PASSED-EVIDENCE", "UNRUN-EVIDENCE", "ENVBLOCK-EVIDENCE", "#2:", "#3:", "#4:"]) expect(prompt).not.toContain(absent);
    cleanup();
  });

  it("with N > maxAssertions failures, ids past the cap are absent from the prompt and stay unrefuted", async () => {
    const { ctx, ws, cleanup } = await makeCtx();
    const v = verdictOf([1, 2, 3, 4, 5].map((id) => ({ id, pass: false, evidence: `fail-${id}` })));
    const s = session(reply([1, 2, 3, 4, 5].map((id) => ({ id, refuted: true, reason: "ok" }))));
    const res = await refute(ctx, ws, v, s.fn, { config: { ...CFG, maxAssertions: 2 } });
    const prompt = s.calls[0]!.prompt;
    expect(prompt).toContain("fail-1");
    expect(prompt).toContain("fail-2");
    for (const id of [3, 4, 5]) expect(prompt).not.toContain(`fail-${id}`);
    expect([...res.refuted].sort()).toEqual(["1", "2"]);
    expect(res.entries.map((e) => e.id)).toEqual([1, 2]);
    cleanup();
  });

  it("no failed runnable assertion → no session at all", async () => {
    const { ctx, ws, cleanup } = await makeCtx();
    const s = session(reply([]));
    const res = await refute(ctx, ws, verdictOf([{ id: 1, pass: false, evidence: "x" }], { unrunAssertionIds: [1] }), s.fn);
    expect(s.calls).toHaveLength(0);
    expect(res.refuted.size).toBe(0);
    cleanup();
  });
});

describe("refuteFailures — untrusted output is fail-CLOSED (A12)", () => {
  const v = verdictOf([
    { id: 1, pass: false, evidence: "x" },
    { id: 2, pass: false, evidence: "y" },
    { id: 3, pass: true, evidence: "ok" },
  ]);

  it("only a valid failed id is refuted: unknown id, a PASSED id and a non-boolean `refuted` are ignored", async () => {
    const { ctx, ws, cleanup } = await makeCtx();
    const s = session(
      reply([
        { id: 1, refuted: true, reason: "valid" },
        { id: 99, refuted: true, reason: "unknown" },
        { id: 3, refuted: true, reason: "passed id" },
        { id: 2, refuted: "yes", reason: "non-boolean" },
      ]),
    );
    const res = await refute(ctx, ws, v, s.fn);
    expect(res.refuted.has("1")).toBe(true);
    expect(res.refuted.has("3")).toBe(false);
    expect([...res.refuted]).toEqual(["1"]);
    expect(res.entries).toEqual([
      { id: 1, refuted: true, reason: "valid" },
      { id: 2, refuted: false, reason: "no valid refuter entry — upheld" },
    ]);
    cleanup();
  });

  it("malformed / non-JSON / wrong-shape replies → empty set; string ids normalize; first entry per id wins", async () => {
    const { ctx, ws, cleanup } = await makeCtx();
    for (const text of ["I think #1 is fine.", "```json\n{\"refutations\": [ {\"id\": 1, \"refuted\": tr", "```json\n{\"verdict\":\"pass\"}\n```", ""]) {
      const res = await refute(ctx, ws, v, session(text).fn);
      expect(res.refuted.size).toBe(0);
    }
    const res = await refute(ctx, ws, v, session(reply([{ id: "1", refuted: false, reason: "a" }, { id: 1, refuted: true, reason: "b" }, { id: null, refuted: true }])).fn);
    expect(res.refuted.size).toBe(0);
    cleanup();
  });

  it("parseRefutations redacts holdout text and caps the reason", () => {
    const covered = [{ id: 1, pass: false, evidence: "x" }];
    const holdout = `- ${HOLDOUT_LINE}\n`;
    const [e] = parseRefutations(reply([{ id: 1, refuted: true, reason: `${HOLDOUT_LINE} ${"z".repeat(500)}` }]), covered, holdout);
    expect(e!.reason).not.toContain(HOLDOUT_LINE);
    expect(e!.reason).toContain("[redacted: holdout]");
    expect(e!.reason.length).toBeLessThanOrEqual(300);
  });
});

describe("refuteFailures — session failures are fail-OPEN (A13)", () => {
  const v = verdictOf([{ id: 1, pass: false, evidence: "x" }]);
  const refutesAll = reply([{ id: 1, refuted: true, reason: "r" }]);

  it.each([
    ["throws", (): RunResult => { throw new Error("boom"); }, 0],
    ["limitHit", () => result(refutesAll, { ok: false, limitHit: { kind: "rate", raw: "429" } as RunResult["limitHit"] }), 0.25],
    ["budget hit", () => result(refutesAll, { ok: false, subtype: "error_max_budget_usd", hitBudget: true }), 0.25],
    ["not ok", () => result(refutesAll, { ok: false, subtype: "error_during_execution" }), 0.25],
  ] as const)("%s → empty refuted set, no throw, cost still counted", async (_name, make, cost) => {
    const { ctx, ws, cleanup } = await makeCtx();
    const res = await refute(ctx, ws, v, session(make as () => RunResult).fn);
    expect(res.refuted.size).toBe(0);
    expect(res.skipped).toBeTruthy();
    expect(res.costUsd).toBe(cost);
    cleanup();
  });

  it("the session cap is the tighter of build.refute.maxBudgetUsd and the item's remaining budget", async () => {
    const { ctx, ws, cleanup } = await makeCtx();
    const s = session(reply([]));
    await refute(ctx, ws, v, s.fn, { config: { ...CFG, maxBudgetUsd: 1 }, remainingBudgetUsd: 0.3 });
    await refute(ctx, ws, v, s.fn, { config: { ...CFG, maxBudgetUsd: 1 }, remainingBudgetUsd: 0 });
    await refute(ctx, ws, v, s.fn, { config: { ...CFG, maxBudgetUsd: 0 }, remainingBudgetUsd: 2 });
    expect(s.calls.map((c) => c.maxBudgetUsd)).toEqual([0.3, 1, 2]);
    cleanup();
  });
});

describe("renderRefuteSection (A14)", () => {
  const out: RefuteOutput = {
    entries: [
      { id: 1, refuted: true, reason: `it prints hello (${HOLDOUT_LINE})` },
      { id: 2, refuted: false, reason: "really fails" },
    ],
    refuted: new Set(["1"]),
    refuter: "claude/sonnet",
    costUsd: 0,
    tokens: 0,
  };

  it("lists every covered id as refuted/upheld with its reason, redacted", () => {
    const md = renderRefuteSection(out, "pivot averted", `- ${HOLDOUT_LINE}\n`);
    expect(md).toContain("## Refutation");
    expect(md).toContain("outcome: pivot averted");
    expect(md).toContain("- #1: **refuted** — it prints hello");
    expect(md).toContain("- #2: upheld — really fails");
    expect(md).not.toContain(HOLDOUT_LINE);
  });

  it("a skipped refutation records why", () => {
    const md = renderRefuteSection({ ...out, entries: [], refuted: new Set(), skipped: "same model as the evaluator (claude/opus)" }, "no refutation");
    expect(md).toContain("skipped: same model as the evaluator");
  });
});

describe("DEFAULT_PROMPTS.refuter (A15)", () => {
  it("is adversarial toward the failure, evidence-only, default-upheld, and references repro", () => {
    const p = DEFAULT_PROMPTS.refuter!;
    expect(p).toBeTruthy();
    expect(p).toMatch(/upheld/i);
    expect(p).toMatch(/unsure/i);
    expect(p).toMatch(/ONLY with concrete evidence/);
    expect(p).toContain("repro");
    expect(p).toContain('"refutations"');
  });
});
