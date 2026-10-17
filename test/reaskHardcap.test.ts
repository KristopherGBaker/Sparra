import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { runRole } from "../src/build/roleRun.ts";
import { evaluateItem } from "../src/build/evaluate.ts";
import { generateItem } from "../src/build/generate.ts";
import {
  effectiveBudgetCeilingUsd,
  planReask,
  reaskBudgetUsd,
  reaskOverageNote,
  reaskSpentUsd,
  reportReaskOverrides,
} from "../src/build/jsonReask.ts";
import { ClaudeBackend } from "../src/sdk/backends/claude.ts";
import { getBackend, type RunResult, type RunSessionParams } from "../src/sdk/session.ts";
import type { SpendProfile } from "../src/sdk/backend.ts";
import {
  billingFromModelUsage,
  CACHE_PRICE_FLOORS,
  MAX_REASK_OUTPUT_TOKENS,
  maxPrices,
  MIN_REASK_OUTPUT_TOKENS,
  PRICE_RATIO_RANGE,
  priceScenarios,
  REASK_MAX_MODEL_CALLS,
  REASK_PROMPT_OVERHEAD_TOKENS,
  reaskInputTokensUpper,
  reaskOutputCap,
  SpendWatchdog,
  worstCaseReaskUsd,
} from "../src/sdk/spendGuard.ts";
import { defaultConfig, loadConfig, normalizeReaskBudgetUsd } from "../src/config.ts";
import type { IntegrityDeps } from "../src/build/integrity.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import type { Ctx } from "../src/context.ts";

/**
 * U3 — the post-cap re-ask is HARD-capped at its authorization. Every session here is an injected
 * fake (a scripted `runSessionFn`, or a scripted SDK message stream fed to a real `ClaudeBackend`
 * through its `queryFn` seam — including a simulated CLI that honors `max_tokens`) — no live calls.
 */

// ── helpers ──────────────────────────────────────────────────────────────────────────────────

function captureStdout() {
  const prior = process.env.SPARRA_LOG_IN_TESTS;
  process.env.SPARRA_LOG_IN_TESTS = "1";
  let buf = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    return true;
  });
  return {
    text: () => buf,
    restore: () => {
      spy.mockRestore();
      if (prior === undefined) delete process.env.SPARRA_LOG_IN_TESTS;
      else process.env.SPARRA_LOG_IN_TESTS = prior;
    },
  };
}

async function makeCtx(): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-reask-cap-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  const store = StateStore.create(paths, "greenfield");
  return { ctx: { root: dir, paths, config: defaultConfig(), store }, dir };
}

const cleanIntegrityDeps: IntegrityDeps = {
  listArtifactFiles: () => [],
  readFile: () => null,
  writeFile: () => {},
  removeFile: () => {},
};

/** Fake session: scripted RunResult per call (clamped to the last), recording every request. */
function seqSession(results: Partial<RunResult>[]) {
  const calls: RunSessionParams[] = [];
  const base: RunResult = {
    ok: false, subtype: "error", resultText: "", sessionId: "sess-A", costUsd: 0, tokens: 0, numTurns: 1,
    hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
  };
  const fn = async (p: RunSessionParams): Promise<RunResult> => {
    const shape = results[Math.min(calls.length, results.length - 1)]!;
    calls.push(p);
    return { ...base, ...shape };
  };
  return { calls, fn };
}

function scripted(seq: string[][]) {
  let i = 0;
  return () => seq[Math.min(i++, seq.length - 1)]!;
}

const FILE = "/ws/src/new.ts";
const REPORT = '```json\n{"report":"RECOVERED-REPORT","deviations":[]}\n```';
const VERDICT =
  '```json\n{"assertions":[{"id":1,"pass":true,"evidence":"ok"}],' +
  '"scores":{"design":90,"originality":90,"craft":90,"functionality":90},"verdict":"pass","blocking":[],"notes":"n"}\n```';
const ITEM = { id: "item-001", title: "t", summary: "", dependsOn: [], rationale: "" };

/** A profile whose dying run was BILLED at true prices `pIn`/`pOut` per token for the given totals. */
function billedProfile(
  lastContextTokens: number,
  pIn: number,
  pOut: number,
  t: { input?: number; cacheRead?: number; output?: number } = {}
): SpendProfile {
  const input = t.input ?? 100_000;
  const cacheRead = t.cacheRead ?? 0;
  const output = t.output ?? 10_000;
  return {
    lastContextTokens,
    trailingInputTokensUpper: 0,
    billing: [{ costUsd: input * pIn + cacheRead * 0.1 * pIn + output * pOut, inputTokens: input, cacheWriteTokens: 0, cacheReadTokens: cacheRead, outputTokens: output }],
  };
}

/** A fable-like price over a big context: no useful output cap fits a $4 authorization. */
const EXPENSIVE = billedProfile(400_000, 15e-6, 75e-6);
/** A modest profile whose re-ask fits comfortably inside a $4 authorization. */
const CHEAP = billedProfile(20_000, 3e-6, 15e-6);

/**
 * What the provider would TRULY bill the worst-case re-ask at output cap `n`: K requests, request k
 * sending base + k·n prompt tokens and n output tokens, at the true per-token prices — with the
 * long-context tier (input 2×, output 1.5×) on any request whose prompt exceeds 200K when `tiered`.
 */
function trueWorstBill(profile: SpendProfile, n: number, pIn: number, pOut: number, tiered = true): number {
  let usd = 0;
  for (let k = 0; k < REASK_MAX_MODEL_CALLS; k++) {
    const prompt = reaskInputTokensUpper(profile) + k * n;
    const lc = tiered && prompt > 200_000;
    usd += prompt * pIn * (lc ? 2 : 1) + n * pOut * (lc ? 1.5 : 1);
  }
  return usd;
}

const BUDGET_DEATH: Partial<RunResult> = {
  ok: false, subtype: "error_max_budget_usd", resultText: "", hitBudget: true, sessionId: "sess-dying",
  costUsd: 5, errors: ["error_max_budget_usd"],
};
const TURN_CAP: Partial<RunResult> = {
  ok: false, subtype: "error_max_turns", resultText: "prose, no JSON", hitMaxTurns: true, sessionId: "sess-dying",
  errors: ["error_max_turns"],
};
const RECOVERED_REPORT: Partial<RunResult> = { ok: true, subtype: "success", resultText: REPORT, sessionId: "sess-dying", costUsd: 0.4 };
const RECOVERED_VERDICT: Partial<RunResult> = { ok: true, subtype: "success", resultText: VERDICT, sessionId: "sess-dying", costUsd: 0.4 };

// ── 1. the knob ──────────────────────────────────────────────────────────────────────────────

describe("build.reaskBudgetUsd — typed knob, default 4, finite ≥ 0 else default + warning", () => {
  it("defaults to 4", () => {
    expect(defaultConfig().build.reaskBudgetUsd).toBe(4);
  });

  it.each([
    ["negative", -1],
    ["NaN", Number.NaN],
    ["+Infinity", Number.POSITIVE_INFINITY],
    ["a string", "3"],
  ])("%s → the default, with a warning naming the key", (_label, bad) => {
    const out = captureStdout();
    try {
      expect(normalizeReaskBudgetUsd(bad)).toBe(4);
      expect(out.text()).toContain("build.reaskBudgetUsd");
    } finally {
      out.restore();
    }
  });

  it.each([
    [0, 0],
    [1.5, 1.5],
    [undefined, 4],
  ])("%s passes through as %s, silently", (value, want) => {
    const out = captureStdout();
    try {
      expect(normalizeReaskBudgetUsd(value)).toBe(want);
      expect(out.text()).not.toContain("build.reaskBudgetUsd");
    } finally {
      out.restore();
    }
  });

  it("loadConfig sanitizes the YAML value (negative / .nan → default with warning; 0 and 1.5 kept)", async () => {
    const cases: [string, number, boolean][] = [
      ["-2", 4, true],
      [".nan", 4, true],
      ["0", 0, false],
      ["1.5", 1.5, false],
    ];
    for (const [yaml, want, warns] of cases) {
      const { ctx, dir } = await makeCtx();
      fs.writeFileSync(ctx.paths.config, `build:\n  reaskBudgetUsd: ${yaml}\n`);
      const out = captureStdout();
      try {
        expect((await loadConfig(ctx.paths)).build.reaskBudgetUsd).toBe(want);
        expect(out.text().includes("build.reaskBudgetUsd")).toBe(warns);
      } finally {
        out.restore();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("the knob is the re-ask ceiling: 1.5 → authorization ≤ 1.5; 0 → nothing authorized; a bad value → the default", () => {
    expect(reaskBudgetUsd(12, 12, 1.5)).toBe(1.5);
    expect(reaskBudgetUsd(0, 0, 1.5)).toBeLessThanOrEqual(1.5);
    expect(reaskBudgetUsd(12, 12, 0)).toBe(0);
    expect(reaskBudgetUsd(12, 12, 10)).toBe(10); // a roomier knob really raises it (no hidden 4)
    expect(reaskBudgetUsd(12, 12, -3)).toBe(4);
    expect(reaskBudgetUsd(12, 12, Number.NaN)).toBe(4);
  });
});

// ── 2 / 6. the ceiling + the note ───────────────────────────────────────────────────────────

describe("effectiveBudgetCeilingUsd / reaskOverageNote follow the knob and stay true", () => {
  it("ceiling = cap + min(knob, cap); knob 0 makes the cap absolute", () => {
    expect(effectiveBudgetCeilingUsd(5, 4)).toBe(9);
    expect(effectiveBudgetCeilingUsd(12, 1.5)).toBe(13.5);
    expect(effectiveBudgetCeilingUsd(12, 0)).toBe(12);
    expect(effectiveBudgetCeilingUsd(12, 10)).toBe(22);
  });

  it("the note's 'size for $X' is effectiveBudgetCeilingUsd for the knob in force", () => {
    const note = reaskOverageNote(1.2, 1.5, 12, 1.5);
    expect(note).toContain("$1.20");
    expect(note).toContain("authorized ≤ $1.50");
    expect(note).toContain(`size for $${effectiveBudgetCeilingUsd(12, 1.5).toFixed(2)}`);
    expect(note).toContain("build.reaskBudgetUsd: 0");
  });

  it("a spend OVER the authorization is stated as such — the note never advertises a ceiling the call broke", () => {
    const note = reaskOverageNote(8.35, 4, 5, 4);
    expect(note).toContain("OVER its $4.00 authorization");
    expect(note).not.toContain("size for");
  });
});

// ── 4. the structural bound: arithmetic ─────────────────────────────────────────────────────

describe("the structural bound — output cap N sized so the worst case fits the authorization", () => {
  it("worst case = max over the ratio endpoints of pᵢ(r)·(K·base + N·K(K−1)/2) + r·pᵢ(r)·K·N, pᵢ(r) = C/(Ieq + r·O)", () => {
    const K = REASK_MAX_MODEL_CALLS;
    const base = CHEAP.lastContextTokens + REASK_PROMPT_OVERHEAD_TOKENS;
    expect(reaskInputTokensUpper(CHEAP)).toBe(base);
    const n = 2000;
    const b = CHEAP.billing[0]!;
    const w = (r: number) => {
      const pi = b.costUsd / (b.inputTokens + r * b.outputTokens);
      return pi * (K * base + (n * K * (K - 1)) / 2) + r * pi * K * n;
    };
    expect(priceScenarios(CHEAP).map((s) => s.ratio)).toEqual([PRICE_RATIO_RANGE.min, PRICE_RATIO_RANGE.max]);
    expect(worstCaseReaskUsd(CHEAP, n)).toBeCloseTo(Math.max(w(PRICE_RATIO_RANGE.min), w(PRICE_RATIO_RANGE.max)), 12);
    // monotone in r: every interior ratio is below the max of the endpoints
    for (const r of [3.25, 3.75, 5, 6.5]) expect(w(r)).toBeLessThanOrEqual(worstCaseReaskUsd(CHEAP, n) + 1e-12);
  });

  it("cache tokens are read at their price FLOORS (largest inferred input price)", () => {
    const p: SpendProfile = { lastContextTokens: 20_000, billing: [{ costUsd: 1, inputTokens: 0, cacheWriteTokens: 100_000, cacheReadTokens: 1_000_000, outputTokens: 0 }] };
    expect(priceScenarios(p)[0]!.inputUsdPerToken).toBeCloseTo(1 / (100_000 * CACHE_PRICE_FLOORS.cacheWrite + 1_000_000 * CACHE_PRICE_FLOORS.cacheRead), 15);
  });

  it("(adversarial, evaluator's case) long-context tier $6/$22.50 (3.75×), 250k in / 32k out, $12 authorization: the TRUE bill at the chosen N never exceeds $12", () => {
    const p = billedProfile(250_000, 6e-6, 22.5e-6, { input: 250_000, output: 32_000 });
    const n = reaskOutputCap(p, 12);
    // $6/$22.50 IS the long-context price, so the true bill applies it flat (no second tier step).
    const bill = n === undefined ? 0 : trueWorstBill(p, n, 6e-6, 22.5e-6, false);
    expect(bill).toBeLessThanOrEqual(12);
    if (n !== undefined) expect(worstCaseReaskUsd(p, n)).toBeLessThanOrEqual(12);
    // The round-2 defect, pinned: inferring pᵢ under a FIXED 5× ratio under-reads this bill, and the
    // cap sized from it (as round 2 did, no premium) truly costs more than the $12 authorization.
    const b = p.billing[0]!;
    const pi5 = b.costUsd / (b.inputTokens + 5 * b.outputTokens);
    const K = REASK_MAX_MODEL_CALLS;
    const n5 = Math.floor((12 - pi5 * K * reaskInputTokensUpper(p)) / (pi5 * (K * (K - 1)) / 2 + 5 * pi5 * K));
    expect(trueWorstBill(p, n5, 6e-6, 22.5e-6, false)).toBeGreaterThan(12);
  });

  it.each([3, 3.75, 5, 8])("(ratio sweep) true output/input ratio r=%s: an N is chosen and the TRUE bill at that N never exceeds the authorization", (r) => {
    // output-heavy dying run, so a wrong ratio assumption would mis-infer the input price badly
    const pIn = 3e-6;
    const p = billedProfile(40_000, pIn, r * pIn, { input: 20_000, cacheRead: 400_000, output: 20_000 });
    for (const a of [2, 4, 12]) {
      const n = reaskOutputCap(p, a);
      expect(n).toBeDefined();
      expect(trueWorstBill(p, n!, pIn, r * pIn)).toBeLessThanOrEqual(a);
    }
  });

  it("(tier shift) a dying run billed at STANDARD prices whose re-ask prompts can cross 200K: the true tiered bill never exceeds the authorization", () => {
    const p = billedProfile(150_000, 3e-6, 15e-6, { input: 1_000_000, output: 20_000 });
    for (const a of [2, 4, 12]) {
      const n = reaskOutputCap(p, a);
      const bill = n === undefined ? 0 : trueWorstBill(p, n, 3e-6, 15e-6);
      expect(bill).toBeLessThanOrEqual(a);
    }
    const near = billedProfile(195_000, 3e-6, 15e-6, { input: 1_000_000, output: 20_000 });
    const nNear = reaskOutputCap(near, 4);
    expect(nNear === undefined ? 0 : trueWorstBill(near, nNear, 3e-6, 15e-6)).toBeLessThanOrEqual(4);
  });

  it("trailing tool output (bytes after the last call) joins the input upper bound", () => {
    expect(reaskInputTokensUpper({ ...CHEAP, trailingInputTokensUpper: 7000 })).toBe(CHEAP.lastContextTokens + 7000 + REASK_PROMPT_OVERHEAD_TOKENS);
  });

  it("N is the largest cap whose worst case fits: worstCase(N) ≤ A < worstCase(N+1) (or N is clamped at the max)", () => {
    for (const [profile, a] of [[CHEAP, 4], [CHEAP, 1], [billedProfile(60_000, 5e-6, 25e-6), 4], [billedProfile(150_000, 3e-6, 15e-6), 12]] as const) {
      const n = reaskOutputCap(profile, a)!;
      expect(n).toBeGreaterThanOrEqual(MIN_REASK_OUTPUT_TOKENS);
      expect(worstCaseReaskUsd(profile, n)).toBeLessThanOrEqual(a);
      if (n < MAX_REASK_OUTPUT_TOKENS) expect(worstCaseReaskUsd(profile, n + 1)).toBeGreaterThan(a);
    }
  });

  it("no useful cap fits (fable-like price × big context) → undefined (the re-ask is skipped)", () => {
    expect(worstCaseReaskUsd(EXPENSIVE, MIN_REASK_OUTPUT_TOKENS)).toBeGreaterThan(4);
    expect(reaskOutputCap(EXPENSIVE, 4)).toBeUndefined();
    expect(reaskOutputCap(undefined, 4)).toBeUndefined();
  });
});

// ── the plan: decided before any resumed session starts ──────────────────────────────────────

describe("planReask — the bound is decided BEFORE the resumed turn", () => {
  const base = { observedCostUsd: 5, runCapUsd: 5, reaskCapUsd: 4 };

  it("knob 0 → off (no re-ask, not a cut-short) — on Claude AND Codex", () => {
    expect(planReask({ ...base, reaskCapUsd: 0 })).toEqual({ kind: "off" });
    expect(planReask({ ...base, reaskCapUsd: 0, backend: "codex" })).toEqual({ kind: "off" });
  });

  it("Codex (no USD reported) → the one-turn re-ask runs as before: unmetered, no spend guard", () => {
    expect(getBackend("codex").capabilities.spendGuard).toBe(false);
    expect(getBackend("codex").capabilities.cost).toBe("tokens");
    expect(planReask({ ...base, backend: "codex", profile: CHEAP })).toEqual({
      kind: "run", authorizedUsd: 4, unmetered: true, tightCap: { maxBudgetUsd: 4 },
    });
  });

  it("an unregistered backend can't be bounded → skip", () => {
    expect(planReask({ ...base, backend: "no-such-backend" }).kind).toBe("skip");
  });

  it("worst case above the authorization even at the minimum cap → skip", () => {
    const p = planReask({ ...base, profile: EXPENSIVE });
    expect(p.kind).toBe("skip");
    expect(p.kind === "skip" && p.reason).toMatch(/worst-case cost \$\d+\.\d\d .*exceeds the \$4\.00/);
  });

  it("an affordable turn → run, carrying the guard WITH the output cap N", () => {
    expect(planReask({ ...base, profile: CHEAP })).toEqual({
      kind: "run",
      authorizedUsd: 4,
      tightCap: { maxBudgetUsd: 4, spendGuard: { limitUsd: 4, profile: CHEAP, maxOutputTokens: reaskOutputCap(CHEAP, 4) } },
    });
  });

  it("no profile → still a guarded run: the backend itself refuses an unpriced request (asserted below)", () => {
    const p = planReask(base);
    expect(p.kind === "run" && p.tightCap.spendGuard).toEqual({ limitUsd: 4 });
  });

  it("the guarded re-ask request carries the limiting fields (guard + cap + effort low + 1 turn + text-only); an unmetered one keeps the role's effort", () => {
    const p = planReask({ ...base, profile: CHEAP });
    if (p.kind !== "run") throw new Error("expected a run plan");
    const o = reportReaskOverrides({ role: "r", sessionId: "s", tightCap: p.tightCap });
    expect(o.spendGuard?.maxOutputTokens).toBe(reaskOutputCap(CHEAP, 4));
    expect(o.effort).toBe("low");
    expect(o.maxTurns).toBe(1);
    expect(o.tools).toEqual([]);
    const codex = planReask({ ...base, backend: "codex" });
    if (codex.kind !== "run") throw new Error("expected a run plan");
    const oc = reportReaskOverrides({ role: "r", sessionId: "s", tightCap: codex.tightCap });
    expect(oc.spendGuard).toBeUndefined();
    expect("effort" in oc).toBe(false);
    expect(oc.maxTurns).toBe(1);
    expect(oc.tools).toEqual([]);
    expect(oc.readOnly).toBe(true);
  });
});

// ── spend accounting: a resumed session's carried total is not the re-ask's spend ────────────

describe("reaskSpentUsd — never quotes a resumed transcript's carried total as the re-ask's spend", () => {
  it("carried total (costUsd = prior + own) → the own spend, chosen by the streamed estimate", () => {
    expect(reaskSpentUsd({ costUsd: 5.33 + 3.02, streamedCostUsd: 3.0 }, 5.33)).toBeCloseTo(3.02, 6);
  });
  it("no carry → costUsd unchanged", () => {
    expect(reaskSpentUsd({ costUsd: 3.02, streamedCostUsd: 3.0 }, 5.33)).toBe(3.02);
    expect(reaskSpentUsd({ costUsd: 1.2, streamedCostUsd: 1.15 }, 0.5)).toBe(1.2);
  });
  it("no streamed estimate → costUsd (the conservative, larger reading)", () => {
    expect(reaskSpentUsd({ costUsd: 8.35 }, 5.33)).toBe(8.35);
  });
});

// ── the defense-in-depth watchdog ───────────────────────────────────────────────────────────

/** Watchdog prices: $1e-5 in, $5e-5 out per token. */
const P5 = { inputUsdPerToken: 1e-5, outputUsdPerToken: 5e-5 };

describe("SpendWatchdog (defense-in-depth) — clamps output to the cap, decides on the projection", () => {
  it("reads billed modelUsage per model; the price is the MAX over models", () => {
    const billing = billingFromModelUsage({
      main: { inputTokens: 1000, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0, costUSD: 0.015 },
      helper: { inputTokens: 1000, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0, costUSD: 0.001 },
      unbilled: { inputTokens: 1000, outputTokens: 10, costUSD: 0 },
    });
    expect(billing).toHaveLength(2);
    expect(priceScenarios({ lastContextTokens: 1, billing })[0]!.inputUsdPerToken).toBeCloseTo(15e-6, 12);
    expect(billingFromModelUsage({})).toEqual([]);
  });

  it("the watchdog meters at the most expensive scenario prices", () => {
    const m = maxPrices(CHEAP, 2000);
    for (const s of priceScenarios(CHEAP)) {
      expect(m.inputUsdPerToken).toBeGreaterThanOrEqual(s.inputUsdPerToken);
      expect(m.outputUsdPerToken).toBeGreaterThanOrEqual(s.outputUsdPerToken);
    }
  });

  it("ONE huge delta can't record more than the call's output cap (the API can't bill past max_tokens)", () => {
    const w = new SpendWatchdog(1, P5,2000);
    w.observe({ type: "stream_event", event: { type: "message_start", message: { id: "m1", usage: { input_tokens: 5000 } } } });
    w.observe({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "x".repeat(300_000) } } });
    expect(w.estimateUsd).toBeCloseTo((5000 + 2000 * 5) * 1e-5, 9); // $0.15, not $5.05
    expect(w.estimateUsd).toBeLessThanOrEqual(1);
  });

  it("input exact at message_start, thinking frames counted, exact message_delta output replaces the estimate", () => {
    const w = new SpendWatchdog(10, P5,32000);
    w.observe({ type: "stream_event", event: { type: "message_start", message: { id: "m1", usage: { input_tokens: 1000 } } } });
    expect(w.estimateUsd).toBeCloseTo(1000 * 1e-5, 9);
    w.observe({ type: "system", subtype: "thinking_tokens", estimated_tokens: 200, estimated_tokens_delta: 200 });
    expect(w.estimateUsd).toBeCloseTo((1000 + 200 * 5) * 1e-5, 9);
    w.observe({ type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 300 } } });
    expect(w.estimateUsd).toBeCloseTo((1000 + 300 * 5) * 1e-5, 9);
  });

  it("a NEW call commits the previous one, and assistant-only usage (no partials) is priced without double counting", () => {
    const w = new SpendWatchdog(100, P5,32000);
    w.observe({ type: "stream_event", event: { type: "message_start", message: { id: "m1", usage: { input_tokens: 1000 } } } });
    w.observe({ type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 100 } } });
    w.observe({ type: "stream_event", event: { type: "message_start", message: { id: "m2", usage: { input_tokens: 2000 } } } });
    expect(w.estimateUsd).toBeCloseTo((1000 + 100 * 5 + 2000) * 1e-5, 9);
    w.observe({ type: "assistant", message: { id: "m2", usage: { input_tokens: 2000, output_tokens: 50 } } });
    expect(w.estimateUsd).toBeCloseTo((1000 + 500 + 2000 + 250) * 1e-5, 9);
    w.observe({ type: "assistant", message: { id: "m3", usage: { input_tokens: 1000, output_tokens: 10 } } });
    expect(w.estimateUsd).toBeCloseTo((1000 + 500 + 2000 + 250 + 1000 + 50) * 1e-5, 9);
  });

  it("trips at a call boundary when one more worst-case call no longer fits — before that call's input is billed", () => {
    const w = new SpendWatchdog(1, P5,1000);
    // call 1: $0.60 input + $0.05 output; one more worst call ≈ (60k+1k)·p + 6k·p = $0.67 → won't fit.
    expect(w.observe({ type: "stream_event", event: { type: "message_start", message: { id: "m1", usage: { input_tokens: 60_000 } } } })).toBe(false);
    expect(w.observe({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 1000 } } })).toBe(true);
    expect(w.tripped).toBe(true);
    expect(w.estimateUsd).toBeLessThanOrEqual(1);
  });
});

// ── the Claude backend: structural fields on the built request; refusals ────────────────────

/** A scripted SDK query: yields `messages`, checking the abort signal before EACH one (the real SDK
 *  rejects the next pull once its controller aborts). Records the options and how much it yielded. */
function scriptedQuery(byCall: ((opts: Options) => SDKMessage[])[]) {
  const seen: Options[] = [];
  const yielded: number[] = [];
  const fn = (params: { prompt: string; options: Options }): AsyncIterable<SDKMessage> => {
    const call = seen.length;
    seen.push(params.options);
    yielded.push(0);
    const msgs = byCall[Math.min(call, byCall.length - 1)]!(params.options);
    return (async function* () {
      for (const m of msgs) {
        if (params.options.abortController?.signal.aborted) throw new Error("Claude Code process aborted by user");
        yielded[call]!++;
        yield m;
      }
    })();
  };
  return { fn, seen, yielded };
}

const msg = (m: Record<string, unknown>) => m as unknown as SDKMessage;
const init = (sid: string) => msg({ type: "system", subtype: "init", session_id: sid, model: "fable" });
const start = (id: string, usage: Record<string, number>) =>
  msg({ type: "stream_event", event: { type: "message_start", message: { id, usage } } });
const textDelta = (chars: number) =>
  msg({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x".repeat(chars) } } });
const stop = (outputTokens: number, reason: string) =>
  msg({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: outputTokens } } });

/** True fable-like prices the dying run (and the simulated resume) are billed at. */
const TRUE_IN = 15e-6;
const TRUE_OUT = 75e-6;
/** The dying run's bill at those prices: 15e-6·(5,000 + 1.25·20,000 + 0.1·3,000,000) + 75e-6·4,000. */
const DYING_COST = TRUE_IN * (5000 + 1.25 * 20_000 + 0.1 * 3_000_000) + TRUE_OUT * 4000;

/** The dying cap-death session (≈$5.25 against a $5 cap): its last call re-read `context` tokens,
 *  then a tool result of `trailingChars` ASCII characters was appended. */
function dyingSession(context: number, trailingChars = 0): SDKMessage[] {
  const costUsd = DYING_COST;
  return [
    init("sess-dying"),
    msg({ type: "assistant", parent_tool_use_id: null, message: { id: "d1", content: [{ type: "text", text: "grading…" }], usage: { cache_read_input_tokens: context - 2000, input_tokens: 1000, output_tokens: 1000 } } }),
    ...(trailingChars ? [msg({ type: "user", parent_tool_use_id: null, message: { role: "user", content: "y".repeat(trailingChars) } })] : []),
    msg({
      type: "result", subtype: "error_max_budget_usd", is_error: true, session_id: "sess-dying", total_cost_usd: costUsd, num_turns: 40,
      errors: ["error_max_budget_usd"],
      modelUsage: { fable: { inputTokens: 5000, cacheCreationInputTokens: 20_000, cacheReadInputTokens: 3_000_000, outputTokens: 4000, costUSD: costUsd } },
    }),
  ];
}

function guardedReq(traceDir: string, guard: RunSessionParams["spendGuard"]): RunSessionParams {
  return { role: "reask", prompt: "re-emit", systemPrompt: "s", model: "fable", cwd: traceDir, traceDir, traceSeq: 1, resume: "sess-dying", maxTurns: 1, spendGuard: guard };
}

describe("ClaudeBackend spend guard (injected query stream)", () => {
  const profile = billedProfile(50_000, 1e-6, 5e-6);

  it("the BUILT request carries the structural bound: output cap N in env, thinking disabled, caching + compaction off, 1 turn, env merged over process.env", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-guard-"));
    const n = reaskOutputCap(profile, 2)!;
    const q = scriptedQuery([() => [init("s"), msg({ type: "result", subtype: "success", result: "{}", session_id: "s", total_cost_usd: 0.01, num_turns: 1 })]]);
    await new ClaudeBackend(q.fn).runTask(guardedReq(dir, { limitUsd: 2, profile, maxOutputTokens: n }));
    const o = q.seen[0]!;
    expect(o.thinking).toEqual({ type: "disabled" });
    expect(o.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe(String(n));
    expect(o.env?.DISABLE_PROMPT_CACHING).toBe("1");
    expect(o.env?.DISABLE_COMPACT).toBe("1");
    expect(o.env?.DISABLE_AUTO_COMPACT).toBe("1");
    expect(o.env?.PATH).toBe(process.env.PATH); // Options.env REPLACES the env — it must be merged
    expect(o.maxTurns).toBe(1);
    expect(o.includePartialMessages).toBe(true);
    expect(worstCaseReaskUsd(profile, n)).toBeLessThanOrEqual(2); // the arithmetic bound behind N
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a caller's env is kept (merged), not replaced", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-guard-"));
    const q = scriptedQuery([() => [init("s")]]);
    await new ClaudeBackend(q.fn).runTask({ ...guardedReq(dir, { limitUsd: 2, profile, maxOutputTokens: 2000 }), env: { TMPDIR: "/scratch", PATH: "/p" } });
    expect(q.seen[0]!.env).toMatchObject({ TMPDIR: "/scratch", PATH: "/p", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "2000" });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(adversarial) one huge single delta can't exceed the authorization: the request is output-capped and the recorded spend ≤ authorization", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-guard-"));
    const p = billedProfile(50_000, 1e-6, 5e-6);
    const n = reaskOutputCap(p, 1)!;
    expect(n).toBeGreaterThanOrEqual(MIN_REASK_OUTPUT_TOKENS);
    expect(300_000 / 3).toBeGreaterThan(n); // the delta is far longer than the cap allows
    const q = scriptedQuery([() => [init("s"), start("r1", { input_tokens: 50_000 }), textDelta(300_000), stop(n, "max_tokens")]]);
    const r = await new ClaudeBackend(q.fn).runTask(guardedReq(dir, { limitUsd: 1, profile: p, maxOutputTokens: n }));
    expect(q.seen[0]!.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe(String(n));
    expect(r.streamedCostUsd ?? r.costUsd).toBeLessThanOrEqual(1);
    expect(r.costUsd).toBeLessThanOrEqual(1);
    expect(worstCaseReaskUsd(p, n)).toBeLessThanOrEqual(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(5a, defense-in-depth) usage rising across MORE calls than the bound assumes → aborted at a call boundary; recorded spend ≤ authorization", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-guard-"));
    const n = 2000;
    // 30 calls of 100k input each — a stream that breaks the K-call assumption (unbounded: 30 × $0.11).
    const stream = [init("s"), ...Array.from({ length: 30 }, (_, i) => [start(`c${i}`, { input_tokens: 100_000 }), textDelta(n * 3), stop(n, "max_tokens")]).flat()];
    const q = scriptedQuery([() => stream]);
    const r = await new ClaudeBackend(q.fn).runTask(guardedReq(dir, { limitUsd: 2, profile, maxOutputTokens: n }));
    expect(q.seen[0]!.abortController!.signal.aborted).toBe(true);
    expect(q.yielded[0]).toBeLessThan(stream.length);
    expect(r.spendGuardStop?.reason).toBe("aborted");
    expect(r.costUsd).toBeLessThanOrEqual(2);
    expect(r.resultText).toBe("");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(5b) worst case above the limit → refused, the query is NEVER started", async () => {
    const q = scriptedQuery([() => []]);
    const r = await new ClaudeBackend(q.fn).runTask(guardedReq("/tmp", { limitUsd: 4, profile: EXPENSIVE, maxOutputTokens: MIN_REASK_OUTPUT_TOKENS }));
    expect(q.seen).toHaveLength(0);
    expect(r.spendGuardStop?.reason).toBe("preflight");
    expect(r.costUsd).toBe(0);
  });

  it("a guard whose cap is missing, too small, or too big for the limit → refused (the backend re-checks the planner)", async () => {
    const q = scriptedQuery([() => []]);
    const b = new ClaudeBackend(q.fn);
    for (const maxOutputTokens of [undefined, MIN_REASK_OUTPUT_TOKENS - 1, 10_000_000]) {
      const r = await b.runTask(guardedReq("/tmp", { limitUsd: 2, profile, maxOutputTokens }));
      expect(r.spendGuardStop?.reason).toBe("preflight");
    }
    expect(q.seen).toHaveLength(0);
  });

  it("an unpriced guarded request (no profile) → refused, the query is NEVER started", async () => {
    const q = scriptedQuery([() => []]);
    const r = await new ClaudeBackend(q.fn).runTask(guardedReq("/tmp", { limitUsd: 4 }));
    expect(q.seen).toHaveLength(0);
    expect(r.spendGuardStop?.reason).toBe("unpriced");
  });

  it("Codex still refuses a guarded request without starting a thread (planReask never sends it one)", async () => {
    const r = await getBackend("codex").runTask(guardedReq("/tmp", { limitUsd: 4, profile: CHEAP, maxOutputTokens: 2000 }));
    expect(r.spendGuardStop?.reason).toBe("unsupported");
  });

  it("an UNguarded request is unchanged: no thinking/env override, no partial messages, no runner-owned abort controller", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-guard-"));
    const q = scriptedQuery([() => [init("s"), msg({ type: "result", subtype: "success", result: "hi", session_id: "s", total_cost_usd: 0.1, num_turns: 1 })]]);
    const r = await new ClaudeBackend(q.fn).runTask({ ...guardedReq(dir, undefined), spendGuard: undefined });
    expect(q.seen[0]!.thinking).toBeUndefined();
    expect(q.seen[0]!.env).toBeUndefined();
    expect(q.seen[0]!.includePartialMessages).toBeUndefined();
    expect(q.seen[0]!.abortController).toBeUndefined();
    expect(r.resultText).toBe("hi");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("derives the spendProfile (last main-loop context, trailing tool-output bytes, calibrated price)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-guard-"));
    const q = scriptedQuery([() => dyingSession(300_000, 9000)]);
    const r = await new ClaudeBackend(q.fn).runTask({ ...guardedReq(dir, undefined), spendGuard: undefined, resume: undefined });
    expect(r.hitBudget).toBe(true);
    expect(r.spendProfile?.lastContextTokens).toBe(300_000);
    expect(r.spendProfile?.trailingInputTokensUpper).toBeGreaterThanOrEqual(9000);
    expect(r.spendProfile?.billing).toEqual([
      { costUsd: DYING_COST, inputTokens: 5000, cacheWriteTokens: 20_000, cacheReadTokens: 3_000_000, outputTokens: 4000 },
    ]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ── 3 / 7. every seam: knob 0 skips, unaffordable skips, cut-short is reported ───────────────

describe("role-run WRITER re-ask seam", () => {
  const run = (ctx: Ctx, rec: ReturnType<typeof seqSession>) =>
    runRole({ ctx, roleKind: "generator", brief: "Build it.", maxBudgetUsd: 5, runSessionFn: rec.fn, changedFilesFn: scripted([[], [FILE]]) });

  it("(3) reaskBudgetUsd 0 → only the initial session runs; no cut-short flag (an absolute cap was chosen)", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.build.reaskBudgetUsd = 0;
    const rec = seqSession([BUDGET_DEATH, RECOVERED_REPORT]);
    const r = await run(ctx, rec);
    expect(rec.calls).toHaveLength(1);
    expect(r.reaskCutShort).toBeUndefined();
    expect(r.emptyCompletion).toBe(true);
    expect(r.costUsd).toBe(5);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(1/2) knob 1.5 threads to the request: maxBudgetUsd AND the guard's limit + cap", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.build.reaskBudgetUsd = 1.5;
    const rec = seqSession([{ ...BUDGET_DEATH, spendProfile: CHEAP }, RECOVERED_REPORT]);
    const r = await run(ctx, rec);
    expect(rec.calls).toHaveLength(2);
    expect(rec.calls[1]!.maxBudgetUsd).toBe(1.5);
    expect(rec.calls[1]!.spendGuard).toEqual({ limitUsd: 1.5, profile: CHEAP, maxOutputTokens: reaskOutputCap(CHEAP, 1.5) });
    expect(rec.calls[1]!.effort).toBe("low");
    expect(r.reaskCutShort).toBeUndefined(); // a successful re-ask does not set it
    expect(r.errors.join("\n")).toContain(`size for $${effectiveBudgetCeilingUsd(5, 1.5).toFixed(2)}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(5b/7) unaffordable worst case → no resumed session, reaskCutShort + an errors line, no recovery claim", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = seqSession([{ ...BUDGET_DEATH, spendProfile: EXPENSIVE }, RECOVERED_REPORT]);
    const r = await run(ctx, rec);
    expect(rec.calls).toHaveLength(1);
    expect(r.reaskCutShort).toBe(true);
    expect(r.errors.some((e) => /report recovery CUT SHORT.*worst-case cost/.test(e))).toBe(true);
    expect(r.errors.some((e) => /recovered the final report/.test(e))).toBe(false);
    expect(r.resultText).not.toContain("RECOVERED-REPORT");
    expect(r.emptyCompletion).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(7) the watchdog ABORTED the re-ask → reaskCutShort, no recovered report, only the bounded spend accrues", async () => {
    const { ctx, dir } = await makeCtx();
    const aborted: Partial<RunResult> = {
      ok: false, subtype: "spend_guard_aborted", resultText: "", costUsd: 3.9, streamedCostUsd: 3.9,
      spendGuardStop: { reason: "aborted", estimatedUsd: 3.9, limitUsd: 4 }, errors: ["spend guard: aborted"],
    };
    const rec = seqSession([{ ...BUDGET_DEATH, spendProfile: CHEAP }, aborted]);
    const r = await run(ctx, rec);
    expect(rec.calls).toHaveLength(2);
    expect(r.reaskCutShort).toBe(true);
    expect(r.errors.some((e) => /CUT SHORT.*session was aborted/.test(e))).toBe(true);
    expect(r.errors.some((e) => /recovered the final report/.test(e))).toBe(false);
    expect(r.costUsd).toBeCloseTo(8.9, 6);
    expect(r.costUsd).toBeLessThanOrEqual(effectiveBudgetCeilingUsd(5, 4));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(7) a re-ask with no usable block → reaskCutShort (never a recovered report)", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = seqSession([TURN_CAP, { ok: false, subtype: "error_max_turns", resultText: "", hitMaxTurns: true }]);
    const r = await run(ctx, rec);
    expect(rec.calls).toHaveLength(2);
    expect(r.reaskCutShort).toBe(true);
    expect(r.errors.some((e) => /report recovery CUT SHORT.*no usable report/.test(e))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("Codex writer turn-cap → the one-turn re-ask RUNS (unmetered, text-only), recovers, and is NOT cut short", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.roles.generator = { backend: "codex", model: "gpt" };
    const rec = seqSession([{ ...TURN_CAP }, RECOVERED_REPORT]);
    const r = await run(ctx, rec);
    expect(rec.calls).toHaveLength(2);
    expect(rec.calls[1]!.backend).toBe("codex");
    expect(rec.calls[1]!.spendGuard).toBeUndefined();
    expect(rec.calls[1]!.maxTurns).toBe(1);
    expect(rec.calls[1]!.tools).toEqual([]);
    expect(rec.calls[1]!.readOnly).toBe(true);
    expect(r.resultText).toContain("RECOVERED-REPORT");
    expect(r.reaskCutShort).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("Codex + reaskBudgetUsd 0 → no re-ask", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.roles.generator = { backend: "codex", model: "gpt" };
    ctx.config.build.reaskBudgetUsd = 0;
    const rec = seqSession([{ ...TURN_CAP }, RECOVERED_REPORT]);
    await run(ctx, rec);
    expect(rec.calls).toHaveLength(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("role-run EVALUATOR re-ask seam", () => {
  const run = (ctx: Ctx, rec: ReturnType<typeof seqSession>) =>
    runRole({ ctx, roleKind: "evaluator", brief: "grade", maxBudgetUsd: 5, runSessionFn: rec.fn });

  it("(3) reaskBudgetUsd 0 → only the initial session runs; today's forced-fail verdict", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.build.reaskBudgetUsd = 0;
    const rec = seqSession([BUDGET_DEATH, RECOVERED_VERDICT]);
    const r = await run(ctx, rec);
    expect(rec.calls).toHaveLength(1);
    expect(r.verdict?.verdict).toBe("fail");
    expect(r.reaskCutShort).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(1/2) knob 1.5 threads to the evaluator re-ask request", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.build.reaskBudgetUsd = 1.5;
    const rec = seqSession([{ ...BUDGET_DEATH, spendProfile: CHEAP }, RECOVERED_VERDICT]);
    const r = await run(ctx, rec);
    expect(rec.calls[1]!.maxBudgetUsd).toBe(1.5);
    expect(rec.calls[1]!.spendGuard?.limitUsd).toBe(1.5);
    expect(rec.calls[1]!.spendGuard?.maxOutputTokens).toBe(reaskOutputCap(CHEAP, 1.5));
    expect(r.verdict?.verdict).toBe("pass");
    expect(r.reaskCutShort).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(5b/7) unaffordable → no resumed session, reaskCutShort, the forced-fail verdict is NOT a recovered one", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = seqSession([{ ...BUDGET_DEATH, spendProfile: EXPENSIVE }, RECOVERED_VERDICT]);
    const r = await run(ctx, rec);
    expect(rec.calls).toHaveLength(1);
    expect(r.reaskCutShort).toBe(true);
    expect(r.verdict?.verdict).toBe("fail");
    expect(r.errors.some((e) => /verdict recovery CUT SHORT.*worst-case cost/.test(e))).toBe(true);
    expect(r.errors.some((e) => /recovered the JSON verdict/.test(e))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("evaluate.ts verdict re-ask seam", () => {
  const evaluate = (ctx: Ctx, dir: string, rec: ReturnType<typeof seqSession>, role?: { backend: string; model: string }) =>
    evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1, maxBudgetUsd: 5,
      traceDir: path.join(dir, "trace"), traceSeq: 1, runSessionFn: rec.fn, integrityDeps: cleanIntegrityDeps,
      ...(role ? { role } : {}),
    });
  const NO_VERDICT: Partial<RunResult> = { ok: true, subtype: "success", resultText: "no verdict json", costUsd: 1, numTurns: 3, sessionId: "e0" };

  it("(3) reaskBudgetUsd 0 → only the initial session runs (forced FAIL stands)", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.requireObservedRun = false;
    ctx.config.build.reaskBudgetUsd = 0;
    const rec = seqSession([NO_VERDICT, RECOVERED_VERDICT]);
    const out = await evaluate(ctx, dir, rec);
    expect(rec.calls).toHaveLength(1);
    expect(out.verdict.verdict).toBe("fail");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(1/2) knob 1.5 threads to the request (maxBudgetUsd + guard limit + cap)", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.requireObservedRun = false;
    ctx.config.build.reaskBudgetUsd = 1.5;
    const rec = seqSession([{ ...NO_VERDICT, spendProfile: CHEAP }, RECOVERED_VERDICT]);
    const out = await evaluate(ctx, dir, rec);
    expect(rec.calls).toHaveLength(2);
    expect(rec.calls[1]!.maxBudgetUsd).toBe(1.5);
    expect(rec.calls[1]!.spendGuard?.limitUsd).toBe(1.5);
    expect(rec.calls[1]!.spendGuard?.maxOutputTokens).toBe(reaskOutputCap(CHEAP, 1.5));
    expect(out.verdict.verdict).toBe("pass");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(5b/7) unaffordable → no resumed session; the cut-short reason is logged", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.requireObservedRun = false;
    const rec = seqSession([{ ...NO_VERDICT, spendProfile: EXPENSIVE }, RECOVERED_VERDICT]);
    const out = captureStdout();
    try {
      const res = await evaluate(ctx, dir, rec);
      expect(rec.calls).toHaveLength(1);
      expect(res.verdict.verdict).toBe("fail");
      expect(out.text()).toMatch(/verdict recovery CUT SHORT.*worst-case cost/);
    } finally {
      out.restore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(7) an aborted re-ask is logged as cut short and recovers no verdict", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.requireObservedRun = false;
    const aborted: Partial<RunResult> = {
      ok: false, subtype: "spend_guard_aborted", resultText: VERDICT, costUsd: 1.9, streamedCostUsd: 1.9,
      spendGuardStop: { reason: "aborted", estimatedUsd: 1.9, limitUsd: 2 },
    };
    const rec = seqSession([{ ...NO_VERDICT, spendProfile: CHEAP }, aborted]);
    const out = captureStdout();
    try {
      const res = await evaluate(ctx, dir, rec);
      expect(res.verdict.verdict).toBe("fail"); // a guard-stopped reply is never parsed as a recovered verdict
      expect(out.text()).toMatch(/verdict recovery CUT SHORT.*aborted/);
    } finally {
      out.restore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a Codex evaluator's verdict re-ask RUNS again (one text-only turn, unmetered) and recovers the verdict", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.requireObservedRun = false;
    const rec = seqSession([NO_VERDICT, RECOVERED_VERDICT]);
    const out = await evaluate(ctx, dir, rec, { backend: "codex", model: "gpt" });
    expect(rec.calls).toHaveLength(2);
    expect(rec.calls[1]!.spendGuard).toBeUndefined();
    expect(rec.calls[1]!.maxTurns).toBe(1);
    expect(rec.calls[1]!.tools).toEqual([]);
    expect(out.verdict.verdict).toBe("pass");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("generate.ts turn-cap re-ask seam", () => {
  const gen = (ctx: Ctx, dir: string, rec: ReturnType<typeof seqSession>) =>
    generateItem({
      ctx, item: ITEM, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1, maxBudgetUsd: 5,
      runSessionFn: rec.fn, changedFilesFn: () => ["/ws/a.ts"],
    });

  it("(3) reaskBudgetUsd 0 → only the initial session runs", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.build.reaskBudgetUsd = 0;
    const rec = seqSession([TURN_CAP, RECOVERED_REPORT]);
    const out = await gen(ctx, dir, rec);
    expect(rec.calls).toHaveLength(1);
    expect(out.report).not.toBe("RECOVERED-REPORT");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(1/2) knob 1.5 threads to the turn-cap re-ask request", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.build.reaskBudgetUsd = 1.5;
    const rec = seqSession([{ ...TURN_CAP, spendProfile: CHEAP }, RECOVERED_REPORT]);
    const out = await gen(ctx, dir, rec);
    expect(rec.calls[1]!.maxBudgetUsd).toBe(1.5);
    expect(rec.calls[1]!.spendGuard?.limitUsd).toBe(1.5);
    expect(rec.calls[1]!.spendGuard?.maxOutputTokens).toBe(reaskOutputCap(CHEAP, 1.5));
    expect(out.report).toBe("RECOVERED-REPORT");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(5b/7) unaffordable → no resumed session; the cut-short reason is logged", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = seqSession([{ ...TURN_CAP, spendProfile: EXPENSIVE }, RECOVERED_REPORT]);
    const out = captureStdout();
    try {
      const res = await gen(ctx, dir, rec);
      expect(rec.calls).toHaveLength(1);
      expect(res.report).not.toBe("RECOVERED-REPORT");
      expect(out.text()).toMatch(/report recovery CUT SHORT.*worst-case cost/);
    } finally {
      out.restore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── 5c / 6. the field shape, end to end through runRole → a real ClaudeBackend ──────────────

/**
 * A simulated bundled CLI for the RESUMED turn: honors `CLAUDE_CODE_MAX_OUTPUT_TOKENS` as each
 * request's `max_tokens`, makes up to 3 max-output-tokens recovery continuations (each re-reading the
 * grown context), bills input at the full uncached price only when `DISABLE_PROMPT_CACHING=1` (else
 * as a 1-hour cache write, 2×), bills a request whose prompt exceeds 200K at the long-context tier
 * (input 2×, output 1.5×), and reports `total_cost_usd` carried over from the dying run. The
 * "model" wants to write `wantOutputTokens` tokens. `billed` is what the provider would charge.
 */
function simulatedCliResume(opts: { context: number; pIn: number; pOut: number; prior: number; wantOutputTokens: number; finalText: string }) {
  const sim = { billed: 0, calls: 0 };
  const build = (o: Options): SDKMessage[] => {
    const n = Number(o.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS ?? 64_000);
    const inputRate = o.env?.DISABLE_PROMPT_CACHING === "1" ? 1 : 2;
    const out: SDKMessage[] = [init("sess-dying")];
    let remaining = opts.wantOutputTokens;
    let input = opts.context + 500;
    for (let k = 0; k < 4 && remaining > 0; k++) {
      const emitted = Math.min(n, remaining);
      remaining -= emitted;
      sim.calls++;
      const lc = input > 200_000;
      sim.billed += input * inputRate * opts.pIn * (lc ? 2 : 1) + emitted * opts.pOut * (lc ? 1.5 : 1);
      out.push(start(`r${k}`, { input_tokens: input }), textDelta(emitted * 4), stop(emitted, remaining > 0 ? "max_tokens" : "end_turn"));
      input += emitted;
    }
    out.push(
      remaining > 0
        ? msg({ type: "result", subtype: "error_during_execution", is_error: true, session_id: "sess-dying", total_cost_usd: opts.prior + sim.billed, num_turns: 1, errors: ["max_output_tokens"] })
        : msg({ type: "result", subtype: "success", result: opts.finalText, session_id: "sess-dying", total_cost_usd: opts.prior + sim.billed, num_turns: 1 })
    );
    return out;
  };
  return { sim, build };
}

describe("field shape: a $5 cap death on an expensive model (runRole → ClaudeBackend)", () => {
  const evalRun = (ctx: Ctx, q: ReturnType<typeof scriptedQuery>) => {
    const backend = new ClaudeBackend(q.fn);
    return runRole({ ctx, roleKind: "evaluator", brief: "grade", maxBudgetUsd: 5, runSessionFn: (p) => backend.runTask(p) });
  };

  it("big context: no useful output cap fits → skipped pre-turn; total ≤ effectiveBudgetCeilingUsd(5)", async () => {
    const { ctx, dir } = await makeCtx();
    const q = scriptedQuery([() => dyingSession(400_000)]);
    const r = await evalRun(ctx, q);
    expect(q.seen).toHaveLength(1); // the re-ask never reached the model
    expect(r.reaskCutShort).toBe(true);
    expect(r.costUsd).toBeLessThanOrEqual(effectiveBudgetCeilingUsd(5, ctx.config.build.reaskBudgetUsd));
    expect(r.verdict?.verdict).toBe("fail");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a runaway model (wants 600k output tokens) on an affordable context: the CLI is capped at N per request, so even 4 requests bill ≤ the authorization", async () => {
    const { ctx, dir } = await makeCtx();
    const cli = simulatedCliResume({ context: 20_000, pIn: TRUE_IN, pOut: TRUE_OUT, prior: DYING_COST, wantOutputTokens: 600_000, finalText: VERDICT });
    const q = scriptedQuery([() => dyingSession(20_000), cli.build]);
    const r = await evalRun(ctx, q);
    const authorized = reaskBudgetUsd(DYING_COST, 5, ctx.config.build.reaskBudgetUsd);
    expect(q.seen).toHaveLength(2);
    expect(q.seen[1]!.thinking).toEqual({ type: "disabled" });
    const profile: SpendProfile = {
      lastContextTokens: 20_000,
      trailingInputTokensUpper: 0,
      billing: [{ costUsd: DYING_COST, inputTokens: 5000, cacheWriteTokens: 20_000, cacheReadTokens: 3_000_000, outputTokens: 4000 }],
    };
    expect(Number(q.seen[1]!.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS)).toBe(reaskOutputCap(profile, authorized));
    expect(cli.sim.calls).toBe(4); // the original + 3 recovery continuations all happened
    expect(cli.sim.billed).toBeLessThanOrEqual(authorized); // the provider's bill at TRUE prices — by construction
    expect(r.costUsd - DYING_COST).toBeLessThanOrEqual(authorized + 1e-9); // the recorded re-ask spend
    expect(r.costUsd).toBeLessThanOrEqual(effectiveBudgetCeilingUsd(5, ctx.config.build.reaskBudgetUsd));
    expect(r.reaskCutShort).toBe(true); // truncated → no usable verdict
    expect(r.errors.some((e) => /recovered the JSON verdict/.test(e))).toBe(false);
    expect(r.verdict?.verdict).toBe("fail");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a successful re-ask whose SDK total carried the dying run's $5 → the note quotes the re-ask's OWN spend, the total isn't double-counted", async () => {
    const { ctx, dir } = await makeCtx();
    const cli = simulatedCliResume({ context: 20_000, pIn: TRUE_IN, pOut: TRUE_OUT, prior: DYING_COST, wantOutputTokens: 300, finalText: VERDICT });
    const q = scriptedQuery([() => dyingSession(20_000), cli.build]);
    const r = await evalRun(ctx, q);
    expect(cli.sim.calls).toBe(1);
    expect(r.verdict?.verdict).toBe("pass");
    expect(r.reaskCutShort).toBeUndefined();
    expect(r.costUsd).toBeCloseTo(DYING_COST + cli.sim.billed, 2); // NOT 2 × DYING_COST + billed
    const note = r.errors.find((e) => /recovered the JSON verdict/.test(e))!;
    expect(note).toContain(`The re-ask spent $${cli.sim.billed.toFixed(2)}`);
    expect(note).toContain(`size for $${effectiveBudgetCeilingUsd(5, 4).toFixed(2)}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
