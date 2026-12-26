import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateItem } from "../src/build/generate.ts";
import { LEASE_REDACTED, registerLeaseSecret, resetTouchstoneForTests } from "../src/build/touchstoneLease.ts";
import { appleConventions, isApplePlatform } from "../src/build/swiftConventions.ts";
import { JUDGE_SCRATCH_ENV_KEYS } from "../src/build/judgeScratch.ts";
import { swiftpmCacheDir } from "../src/util/provision.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig, idleTimeoutMs } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

async function ctxFor(mechanism: "ios" | "cli"): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-gen-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  const store = StateStore.create(paths, "greenfield");
  const config = defaultConfig();
  config.exercise.mechanism = mechanism;
  return { ctx: { root: dir, paths, config, store }, dir };
}

const item = { id: "item-001", title: "thing", summary: "", dependsOn: [], rationale: "" };

// A parseable report block, so the default-on JSON re-ask (Q7d) never fires in these tests
// and each capture reflects the single real generation call.
const OK_REPORT = '```json\n{"report":"ok","deviations":[]}\n```';

function fakeRun(capture: (p: RunSessionParams) => void): (p: RunSessionParams) => Promise<RunResult> {
  return async (p) => {
    capture(p);
    return {
      ok: true, subtype: "success", resultText: OK_REPORT, sessionId: "s",
      costUsd: 0, tokens: 0, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
    };
  };
}

// rr-report: a background shell finishing after the report opened another turn whose one-line reply
// replaced the report in resultText, so the build loop parsed an EMPTY report (no deviations/claims).
describe("generateItem — keeps the report across several result texts (rr-report)", () => {
  it("resultTexts = [report JSON, one-line reply] → the report's deviations and assertionsClaimed, no re-ask", async () => {
    const { ctx, dir } = await ctxFor("cli");
    const REPORT =
      '```json\n{"report":"Implemented X.","deviations":[{"summary":"renamed a helper","rationale":"clarity","scope":"in-scope"}],' +
      '"assertionsClaimed":[{"id":1,"claim":"pass","how":"ran npm test"}]}\n```';
    const LATE = "Background build finished.";
    let calls = 0;
    const out = await generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      runSessionFn: async () => {
        calls++;
        return {
          ok: true, subtype: "success", resultText: LATE, resultTexts: [REPORT, LATE], sessionId: "s",
          costUsd: 0, tokens: 0, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
        };
      },
    });
    expect(calls).toBe(1); // the report was found → no JSON re-ask
    expect(out.report).toBe("Implemented X.");
    expect(out.deviations).toEqual([{ summary: "renamed a helper", rationale: "clarity", scope: "in-scope" }]);
    expect(out.assertionsClaimed).toEqual([{ id: 1, claim: "pass", how: "ran npm test" }]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("appleConventions / isApplePlatform", () => {
  it("flags ios mechanism as Apple", async () => {
    const a = await ctxFor("ios");
    const c = await ctxFor("cli");
    expect(isApplePlatform(a.ctx)).toBe(true);
    expect(isApplePlatform(c.ctx)).toBe(false);
    fs.rmSync(a.dir, { recursive: true, force: true });
    fs.rmSync(c.dir, { recursive: true, force: true });
  });

  it("covers the key house rules", () => {
    const t = appleConventions();
    expect(t).toMatch(/XcodeGen/);
    expect(t).toMatch(/Swift Testing/);
    expect(t).toMatch(/@Observable/);
    expect(t).toMatch(/provider seam|PROVIDER SEAM/i);
    expect(t).toMatch(/Shikisha/);
    expect(t).toMatch(/disable-sandbox/); // don't bake build-env workarounds into project.yml
    expect(t).toMatch(/debounce|per-keystroke/); // deterministic UI guidance
  });

  it("carries the iOS #if DEBUG launch-arg reach clause on ios but NOT on macos (contrast pair)", () => {
    const ios = appleConventions("ios");
    const mac = appleConventions("macos");
    expect(ios).toContain("#if DEBUG");
    expect(ios).toContain("ProcessInfo.processInfo.arguments");
    // macOS uses an XCUITest target for reach, not simctl launch args — the ios-only clause is absent.
    expect(mac).not.toContain("ProcessInfo.processInfo.arguments");
  });
});

describe("generateItem — writable-scratch session env (U-X #1/#3/#4)", () => {
  it("routes the redirect keys into the autonomous generator session env (durable SwiftPM, ephemeral clang/TMPDIR)", async () => {
    const { ctx, dir } = await ctxFor("ios");
    let captured: RunSessionParams | undefined;
    await generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      runSessionFn: fakeRun((p) => (captured = p)),
    });
    const env = captured!.env!;
    expect(env).toBeDefined();
    // Previously plain mergedBuildEnv (no redirect); now every scratch key reaches the SDK env.
    for (const key of JUDGE_SCRATCH_ENV_KEYS) expect(typeof env[key]).toBe("string");
    expect(env.TMPDIR).toMatch(/sprj-[0-9a-f]{8}/);
    expect(env.CLANG_MODULE_CACHE_PATH).toMatch(/sprj-[0-9a-f]{8}/);
    // Durable, worktree-local SwiftPM cache keyed on the workspace — NOT the ephemeral per-run scratch.
    expect(env.SWIFTPM_CACHE_DIR).toBe(swiftpmCacheDir(dir));
    expect(path.basename(path.dirname(env.SWIFTPM_CACHE_DIR!))).toBe("sparra-swiftpm");
    expect(env.PATH).toBe(process.env.PATH); // unrelated process.env survives
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("autonomous generator env has NO SPARRA_JUDGE_SANDBOX flag (self-verify must run everything)", async () => {
    const { ctx, dir } = await ctxFor("cli");
    // Isolate from a flag-on FULL-suite run (`SPARRA_JUDGE_SANDBOX=1 npm test`): the generator env
    // merges process.env, so proving the WIRING adds nothing requires an ambient-clean baseline.
    const prev = process.env.SPARRA_JUDGE_SANDBOX;
    delete process.env.SPARRA_JUDGE_SANDBOX;
    let captured: RunSessionParams | undefined;
    try {
      await generateItem({
        ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1,
        runSessionFn: fakeRun((p) => (captured = p)),
      });
      expect(captured!.env!.SPARRA_JUDGE_SANDBOX).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.SPARRA_JUDGE_SANDBOX;
      else process.env.SPARRA_JUDGE_SANDBOX = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("user build.env still overrides the generator scratch defaults", async () => {
    const { ctx, dir } = await ctxFor("cli");
    ctx.config.build.env = { TMPDIR: "/mine", FOO: "1" };
    let captured: RunSessionParams | undefined;
    await generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      runSessionFn: fakeRun((p) => (captured = p)),
    });
    const env = captured!.env!;
    expect(env.TMPDIR).toBe("/mine"); // user override beats the scratch default
    expect(env.FOO).toBe("1");
    expect(env.CLANG_MODULE_CACHE_PATH).toMatch(/sprj-[0-9a-f]{8}/); // non-colliding default still applies
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("generateItem — Apple conventions injection", () => {
  it("injects the house conventions into the generator prompt for ios builds", async () => {
    const { ctx, dir } = await ctxFor("ios");
    let prompt = "";
    await generateItem({
      ctx, item, contractText: "the contract", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      runSessionFn: fakeRun((p) => (prompt = p.prompt)),
    });
    expect(prompt).toMatch(/HOUSE CONVENTIONS/);
    expect(prompt).toMatch(/Swift Testing/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does NOT inject Swift conventions for a non-Apple (cli) build", async () => {
    const { ctx, dir } = await ctxFor("cli");
    let prompt = "";
    await generateItem({
      ctx, item, contractText: "the contract", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      runSessionFn: fakeRun((p) => (prompt = p.prompt)),
    });
    expect(prompt).not.toMatch(/HOUSE CONVENTIONS/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("routes the generator role to its configured backend", async () => {
    const { ctx, dir } = await ctxFor("cli");
    ctx.config.roles.generator.backend = "codex";
    let backend: string | undefined = "unset";
    await generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      runSessionFn: fakeRun((p) => (backend = p.backend)),
    });
    expect(backend).toBe("codex");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("leaves the backend unset (→ claude default) when not configured", async () => {
    const { ctx, dir } = await ctxFor("cli");
    let backend: string | undefined = "unset";
    await generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      runSessionFn: fakeRun((p) => (backend = p.backend)),
    });
    expect(backend).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("generateItem — targeted map context (relevantPaths, U5)", () => {
  // A frozen map whose section for the named path sits PAST the 5000-char generator head cap.
  const LATE = "## src/build/late.ts\nSENTINEL_LATE marks the tricky seam for this item.\n";
  const MAP = "# Overview\n" + "unrelated filler describing other modules.\n".repeat(140) + LATE;

  it("wires item.relevantPaths through selectMapContext: prefers the named section + lists the file", async () => {
    const { ctx, dir } = await ctxFor("cli");
    fs.writeFileSync(ctx.paths.frozenMap, MAP);
    expect(MAP.indexOf("SENTINEL_LATE")).toBeGreaterThan(5000); // past the head cap
    let prompt = "";
    await generateItem({
      ctx, item: { ...item, relevantPaths: ["src/build/late.ts"] },
      contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      runSessionFn: fakeRun((p) => (prompt = p.prompt)),
    });
    expect(prompt).toContain("Files most relevant to this item:");
    expect(prompt).toContain("- src/build/late.ts");
    expect(prompt).toContain("SENTINEL_LATE");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("absent relevantPaths → the blind head-slice, byte-for-byte today (no late seam, no listing)", async () => {
    const { ctx, dir } = await ctxFor("cli");
    fs.writeFileSync(ctx.paths.frozenMap, MAP);
    let prompt = "";
    await generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      runSessionFn: fakeRun((p) => (prompt = p.prompt)),
    });
    expect(prompt).toContain(MAP.slice(0, 5000));
    expect(prompt).not.toContain("Files most relevant to this item:");
    expect(prompt).not.toContain("SENTINEL_LATE");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("generateItem — JSON re-ask + assertionsClaimed (Q7 c/d)", () => {
  const REPORT_JSON =
    '```json\n{"report":"did it","deviations":[],"assertionsClaimed":[{"id":1,"claim":"pass","how":"ran tests"}]}\n```';

  /** Fake session returning texts[i] on the i-th call (last one repeats). */
  function seqRun(texts: string[]) {
    const calls: RunSessionParams[] = [];
    const fn = async (p: RunSessionParams): Promise<RunResult> => {
      const i = calls.length;
      calls.push(p);
      return {
        ok: true, subtype: "success", resultText: texts[Math.min(i, texts.length - 1)]!, sessionId: `s${i}`,
        costUsd: 0, tokens: 1, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
      };
    };
    return { calls, fn };
  }

  async function gen(ctx: Ctx, dir: string, rec: ReturnType<typeof seqRun>) {
    return generateItem({ ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1, runSessionFn: rec.fn });
  }

  it("re-asks ONCE on an unparseable report, resuming the SAME session, and parses the re-ask's JSON", async () => {
    const { ctx, dir } = await ctxFor("cli");
    const rec = seqRun(["no json in sight", REPORT_JSON]);
    const out = await gen(ctx, dir, rec);
    expect(rec.calls).toHaveLength(2);
    expect(rec.calls[1]!.resume).toBe("s0"); // resumed the first call's session
    expect(rec.calls[1]!.prompt).toContain("Re-emit ONLY the JSON block");
    expect(out.report).toBe("did it"); // parsed from the re-ask, not the degraded fallback
    expect(out.assertionsClaimed).toEqual([{ id: 1, claim: "pass", how: "ran tests" }]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("both responses unparseable → one re-ask, then today's degraded-report fallback", async () => {
    const { ctx, dir } = await ctxFor("cli");
    const rec = seqRun(["first garbage", "second garbage"]);
    const out = await gen(ctx, dir, rec);
    expect(rec.calls).toHaveLength(2); // exactly ONE re-ask, never more
    expect(out.report).toBe("first garbage"); // degraded: first 500 chars of the original output
    expect(out.deviations).toEqual([]);
    expect(out.assertionsClaimed).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("build.jsonReask: false → NO re-ask call, straight to the degraded fallback (contrast)", async () => {
    const { ctx, dir } = await ctxFor("cli");
    ctx.config.build.jsonReask = false;
    const rec = seqRun(["garbage", REPORT_JSON]);
    const out = await gen(ctx, dir, rec);
    expect(rec.calls).toHaveLength(1);
    expect(out.report).toBe("garbage");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("skips the re-ask when the session already exhausted the item budget", async () => {
    const { ctx, dir } = await ctxFor("cli");
    const rec = seqRun(["garbage", REPORT_JSON]);
    const expensive = async (p: RunSessionParams): Promise<RunResult> => ({ ...(await rec.fn(p)), costUsd: 99 });
    const out = await generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      maxBudgetUsd: 1, runSessionFn: expensive,
    });
    expect(rec.calls).toHaveLength(1); // budget-exhausted → no re-ask
    expect(out.report).toBe("garbage");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a clean first response parses assertionsClaimed with no re-ask; omitted field stays undefined", async () => {
    const { ctx, dir } = await ctxFor("cli");
    const rec = seqRun([REPORT_JSON]);
    const out = await gen(ctx, dir, rec);
    expect(rec.calls).toHaveLength(1);
    expect(out.assertionsClaimed).toEqual([{ id: 1, claim: "pass", how: "ran tests" }]);

    const rec2 = seqRun(['```json\n{"report":"r","deviations":[]}\n```']);
    const out2 = await gen(ctx, dir, rec2);
    expect(rec2.calls).toHaveLength(1);
    expect(out2.assertionsClaimed).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("generateItem — turn-cap report recovery (U-D)", () => {
  const REPORT_JSON =
    '```json\n{"report":"recovered","deviations":[],"assertionsClaimed":[{"id":1,"claim":"pass","how":"ran tests"}]}\n```';

  /** Fake session returning results[i] (last repeats), recording every request. */
  function capSession(results: Partial<RunResult>[]) {
    const calls: RunSessionParams[] = [];
    const base: RunResult = {
      ok: true, subtype: "success", resultText: "", sessionId: "cap-sess",
      costUsd: 0, tokens: 1, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
    };
    const fn = async (p: RunSessionParams): Promise<RunResult> => {
      const shape = results[Math.min(calls.length, results.length - 1)]!;
      calls.push(p);
      return { ...base, ...shape };
    };
    return { calls, fn };
  }

  /** A turn-capped writer death: hit the 60-turn cap with a partial reply. */
  const TURN_CAP = (resultText: string): Partial<RunResult> => ({
    ok: false, subtype: "error_max_turns", resultText, hitMaxTurns: true, sessionId: "cap-sess", errors: ["error_max_turns"],
  });

  async function gen(ctx: Ctx, dir: string, rec: ReturnType<typeof capSession>, landed: string[]) {
    return generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      runSessionFn: rec.fn, changedFilesFn: () => landed,
    });
  }

  it("(#3/#5) turn-cap + landed work + prose (no JSON) → ONE tightCap report-only re-ask on the same session; report + assertionsClaimed recovered, hitMaxTurns STAYS true", async () => {
    const { ctx, dir } = await ctxFor("cli");
    const rec = capSession([TURN_CAP("I was still editing files when I ran out of turns…"), { resultText: REPORT_JSON, sessionId: "cap-sess" }]);
    const out = await gen(ctx, dir, rec, ["/ws/a.ts"]);
    // exactly ONE re-ask, resuming the dying session, report-only (no full-brief replay).
    expect(rec.calls).toHaveLength(2);
    expect(rec.calls[1]!.resume).toBe("cap-sess");
    expect(rec.calls[1]!.prompt).toContain("Re-emit ONLY the JSON block");
    expect(rec.calls[1]!.prompt).not.toContain("Implement work item"); // never replays the brief
    // tightCap: one text-only turn — tools stripped, no plan mode, read-only sandbox.
    expect(rec.calls[0]!.permissionMode).not.toBe("plan"); // the writer run was NOT read-only…
    expect(rec.calls[0]!.hooks).toBeDefined(); // …and carried writer hooks
    expect(rec.calls[1]!.maxTurns).toBe(1);
    expect(rec.calls[1]!.maxBudgetUsd).toBeLessThan(ctx.config.build.maxBudgetUsdPerItem);
    expect(rec.calls[1]!.tools).toEqual([]); // no built-in tools → nothing can be invoked
    expect(rec.calls[1]!.permissionMode).toBe("default"); // NOT plan (plan mode invited the blocked Write)
    expect(rec.calls[1]!.readOnly).toBe(true);
    expect(rec.calls[1]!.hooks).toBeUndefined();
    // recovery never launders the capped run as complete.
    expect(out.report).toBe("recovered");
    expect(out.assertionsClaimed).toEqual([{ id: 1, claim: "pass", how: "ran tests" }]);
    expect(out.hitMaxTurns).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(#2 robustness) turn-cap + landed work + incidental WRONG-SHAPE JSON → still re-asks (a non-report block is not a report)", async () => {
    const { ctx, dir } = await ctxFor("cli");
    // a JSON block that is NOT a completion report (no report/deviations) — the old noJson-only gate
    // would have skipped the re-ask; the turn-cap path must still recover.
    const rec = capSession([TURN_CAP('here is some telemetry ```json\n{"tokens":42,"note":"partial"}\n```'), { resultText: REPORT_JSON, sessionId: "cap-sess" }]);
    const out = await gen(ctx, dir, rec, ["/ws/a.ts"]);
    expect(rec.calls).toHaveLength(2);
    expect(rec.calls[1]!.maxTurns).toBe(1); // tightCap fired
    expect(out.report).toBe("recovered");
    expect(out.hitMaxTurns).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(#2 contrast) turn-cap but a PROPER report already emitted → NO re-ask", async () => {
    const { ctx, dir } = await ctxFor("cli");
    const rec = capSession([TURN_CAP(REPORT_JSON)]);
    const out = await gen(ctx, dir, rec, ["/ws/a.ts"]);
    expect(rec.calls).toHaveLength(1); // nothing to recover
    expect(out.report).toBe("recovered");
    expect(out.hitMaxTurns).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(#4 gating) turn-cap with NO landed work → NO re-ask (nothing to recover)", async () => {
    const { ctx, dir } = await ctxFor("cli");
    const rec = capSession([TURN_CAP("prose, no report"), { resultText: REPORT_JSON }]);
    const out = await gen(ctx, dir, rec, []); // zero changed files
    expect(rec.calls).toHaveLength(1);
    expect(out.hitMaxTurns).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(#4 gating) build.jsonReask off → NO re-ask even on a turn-cap", async () => {
    const { ctx, dir } = await ctxFor("cli");
    ctx.config.build.jsonReask = false;
    const rec = capSession([TURN_CAP("prose, no report"), { resultText: REPORT_JSON }]);
    const out = await gen(ctx, dir, rec, ["/ws/a.ts"]);
    expect(rec.calls).toHaveLength(1);
    expect(out.hitMaxTurns).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(#4 gating) a provider limitHit on a turn-capped reply → NO re-ask (the fallback chain owns limits)", async () => {
    const { ctx, dir } = await ctxFor("cli");
    const rec = capSession([{ ...TURN_CAP("prose"), limitHit: { kind: "usage", raw: "limited" } }, { resultText: REPORT_JSON }]);
    const out = await gen(ctx, dir, rec, ["/ws/a.ts"]);
    expect(rec.calls).toHaveLength(1);
    expect(out.limitHit).toBeDefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Model-aware re-ask budget floor (jsonReask.ts reaskBudgetUsd): the derived cap must clear a
  // single expensive (opus) turn's real observed cost ($1.5775, trace 2026-07-13T07-52-03) yet stay
  // materially tighter than a real per-item run cap — three policy shapes per the contract.
  it("(budget floor) constrained run cap ($1) → resumed maxBudgetUsd clamped in (0, 1]", async () => {
    const { ctx, dir } = await ctxFor("cli");
    const rec = capSession([TURN_CAP("prose, no report"), { resultText: REPORT_JSON, sessionId: "cap-sess" }]);
    const out = await generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      maxBudgetUsd: 1, runSessionFn: rec.fn, changedFilesFn: () => ["/ws/a.ts"],
    });
    expect(rec.calls).toHaveLength(2);
    expect(rec.calls[1]!.maxBudgetUsd).toBeGreaterThan(0);
    expect(rec.calls[1]!.maxBudgetUsd).toBeLessThanOrEqual(1);
    expect(out.report).toBe("recovered");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(budget floor) unlimited run cap (0) → resumed maxBudgetUsd covers an expensive opus turn ($1.5775)", async () => {
    const { ctx, dir } = await ctxFor("cli");
    const rec = capSession([TURN_CAP("prose, no report"), { resultText: REPORT_JSON, sessionId: "cap-sess" }]);
    const out = await generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      maxBudgetUsd: 0, runSessionFn: rec.fn, changedFilesFn: () => ["/ws/a.ts"],
    });
    expect(rec.calls).toHaveLength(2);
    expect(rec.calls[1]!.maxBudgetUsd).toBeGreaterThan(1.5775);
    expect(out.report).toBe("recovered");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(budget floor) roomy run cap ($25) → resumed maxBudgetUsd covers the expensive turn AND stays tighter than the run", async () => {
    const { ctx, dir } = await ctxFor("cli");
    const rec = capSession([TURN_CAP("prose, no report"), { resultText: REPORT_JSON, sessionId: "cap-sess" }]);
    const out = await generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      maxBudgetUsd: 25, runSessionFn: rec.fn, changedFilesFn: () => ["/ws/a.ts"],
    });
    expect(rec.calls).toHaveLength(2);
    expect(rec.calls[1]!.maxBudgetUsd).toBeGreaterThan(1.5775);
    expect(rec.calls[1]!.maxBudgetUsd).toBeLessThan(25);
    expect(out.report).toBe("recovered");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("generateItem — budget-death surfaced + aggregated (U1)", () => {
  const REPORT_JSON = '```json\n{"report":"recovered","deviations":[]}\n```';
  const base: RunResult = {
    ok: true, subtype: "success", resultText: "", sessionId: "bud-sess",
    costUsd: 0, tokens: 1, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
  };
  function capSession(results: Partial<RunResult>[]) {
    const calls: RunSessionParams[] = [];
    const fn = async (p: RunSessionParams): Promise<RunResult> => {
      const shape = results[Math.min(calls.length, results.length - 1)]!;
      calls.push(p);
      return { ...base, ...shape };
    };
    return { calls, fn };
  }
  /** A budget-cap death: the session died on OUR per-role USD cap mid-work (error_max_budget_usd). */
  const BUDGET_DEATH = (resultText: string): Partial<RunResult> => ({
    ok: false, subtype: "error_max_budget_usd", resultText, hitBudget: true, sessionId: "bud-sess", errors: ["error_max_budget_usd"],
  });

  it("(A1) surfaces hitBudget:true from the session result (budget death that still emitted a report → no re-ask)", async () => {
    const { ctx, dir } = await ctxFor("cli");
    const rec = capSession([BUDGET_DEATH(REPORT_JSON)]);
    const out = await generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1, runSessionFn: rec.fn,
    });
    expect(rec.calls).toHaveLength(1); // a parseable report → no re-ask
    expect(out.hitBudget).toBe(true);
    expect(out.report).toBe("recovered"); // NOT laundered — the death surfaces alongside the parsed report
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A2a) initial budget death + no parseable report → re-ask recovers report; hitBudget STAYS true and re-ask cost/tokens are included", async () => {
    const { ctx, dir } = await ctxFor("cli");
    const rec = capSession([
      { ...BUDGET_DEATH("ran out of budget mid-edit — no report block"), costUsd: 0.1, tokens: 100 },
      { resultText: REPORT_JSON, sessionId: "bud-sess", costUsd: 0.05, tokens: 20, hitBudget: false },
    ]);
    const out = await generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1, runSessionFn: rec.fn,
    });
    expect(rec.calls).toHaveLength(2); // the re-ask fired to recover the forfeited report
    expect(out.hitBudget).toBe(true); // a recovered report never launders the budget death
    expect(out.report).toBe("recovered");
    expect(out.costUsd).toBeCloseTo(0.15); // BOTH calls' cost accrued
    expect(out.tokens).toBe(120); // BOTH calls' tokens accrued
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(A2b) initial run clears budget but the RE-ASK dies on budget → hitBudget:true (aggregated across calls)", async () => {
    const { ctx, dir } = await ctxFor("cli");
    const rec = capSession([
      { resultText: "prose, no json at all", costUsd: 0.1, tokens: 100, hitBudget: false },
      { ...BUDGET_DEATH(REPORT_JSON), costUsd: 0.05, tokens: 20 },
    ]);
    const out = await generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1, runSessionFn: rec.fn,
    });
    expect(rec.calls).toHaveLength(2);
    expect(out.hitBudget).toBe(true); // surfaced from the RE-ASK, not the first call
    expect(out.report).toBe("recovered");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(contrast) a clean run never sets hitBudget", async () => {
    const { ctx, dir } = await ctxFor("cli");
    const rec = capSession([{ resultText: REPORT_JSON }]);
    const out = await generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1, runSessionFn: rec.fn,
    });
    expect(out.hitBudget).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("generateItem — build read scope (extraReadDirs)", () => {
  it("adds absolute, ~, and repo-relative extra dirs to additionalDirectories", async () => {
    const { ctx, dir } = await ctxFor("cli");
    ctx.config.build.extraReadDirs = ["/opt/models", "~/cache/assets", "models"];
    let dirs: string[] | undefined;
    await generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      runSessionFn: fakeRun((p) => (dirs = p.additionalDirectories)),
    });
    expect(dirs).toContain("/opt/models");
    expect(dirs).toContain(path.join(os.homedir(), "cache/assets"));
    expect(dirs).toContain(path.resolve(dir, "models"));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("is undefined with no extra dirs when building in the repo root (inputs are already in the cwd)", async () => {
    const { ctx, dir } = await ctxFor("cli");
    let dirs: string[] | undefined = ["x"];
    await generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      runSessionFn: fakeRun((p) => (dirs = p.additionalDirectories)),
    });
    expect(dirs).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("DROPS the holdout-bearing repo root but keeps clean extras on a separate worktree (no holdout leak)", async () => {
    const { ctx, dir } = await ctxFor("cli");
    // A REAL holdout — the assertion below is about a holdout-BEARING root, and exclusion is now
    // existence-aware (a project with no holdout has no wall and keeps its root).
    fs.writeFileSync(ctx.paths.holdout, "# Holdout\n\n- the evaluator-only check\n");
    ctx.config.build.extraReadDirs = ["/opt/models"];
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-wt-"));
    let dirs: string[] | undefined;
    await generateItem({
      ctx, item, contractText: "c", workspaceDir: wt, traceDir: wt, traceSeq: 1,
      runSessionFn: fakeRun((p) => (dirs = p.additionalDirectories)),
    });
    // The repo root holds .sparra/HOLDOUT.md — the generator (a forbid role) must NOT get it as a
    // readable dir. A clean extra dir is still granted.
    expect(dirs).not.toContain(dir);
    expect(dirs).toContain("/opt/models");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(wt, { recursive: true, force: true });
  });
});

describe("generateItem — idle watchdog (rr-procs)", () => {
  it("passes the shared idleTimeoutMs; an idle stop surfaces idleTimeout with NO JSON re-ask", async () => {
    const { ctx, dir } = await ctxFor("cli");
    const calls: RunSessionParams[] = [];
    const out = await generateItem({
      ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1,
      runSessionFn: async (p) => {
        calls.push(p);
        return {
          ok: false, subtype: "idle_timeout", resultText: "", sessionId: "s", costUsd: 0, tokens: 0, numTurns: 1,
          hitMaxTurns: false, hitBudget: false, errors: ["idle"], tracePath: "",
          idleTimeout: { minutes: 30, lastCommand: "swift test" },
        };
      },
    });
    expect(calls).toHaveLength(1); // no-JSON reply would normally be re-asked
    expect(calls[0]!.idleTimeoutMs).toBe(idleTimeoutMs(ctx.config.build));
    expect(calls[0]!.idleTimeoutMs).toBeGreaterThan(0);
    expect(out.idleTimeout).toEqual({ minutes: 30, lastCommand: "swift test" });
    expect(out.limitHit).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the interactive planner passes no idle limit (a person may be typing)", () => {
    const plan = fs.readFileSync(path.resolve("src/phases/plan.ts"), "utf8");
    expect(plan).toContain("runSession({");
    expect(plan).not.toContain("idleTimeoutMs");
  });
});

describe("generateItem — Touchstone lease (sp-touchstone A9/A12)", () => {
  const S = "tslease-SENTINEL-7f3a";
  const U = "CCCCCCCC-0000-4000-8000-000000000003";

  it("the returned report/deviations echoing the handle are redacted; the task names $TOUCHSTONE_LEASE only with a lease", async () => {
    registerLeaseSecret(S);
    try {
      const { ctx, dir } = await ctxFor("ios");
      const REPORT = '```json\n{"report":"used lease ' + S + '","deviations":[{"summary":"lease ' + S + '","rationale":"r","scope":"in-scope"}]}\n```';
      const prompts: string[] = [];
      const run = async (p: RunSessionParams): Promise<RunResult> => (
        prompts.push(p.prompt),
        { ok: true, subtype: "success", resultText: REPORT, sessionId: "s", costUsd: 0, tokens: 0, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "" }
      );
      const out = await generateItem({
        ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 1, runSessionFn: run, simulator: { name: "iPhone 16e", udid: U, lease: true },
      });
      expect(JSON.stringify(out)).not.toContain(S);
      expect(out.report).toBe(`used lease ${LEASE_REDACTED}`);
      expect(prompts[0]).toContain('--lease "$TOUCHSTONE_LEASE"');
      expect(prompts[0]).toContain("`touchstone run` reads it");
      await generateItem({ ctx, item, contractText: "c", workspaceDir: dir, traceDir: dir, traceSeq: 2, runSessionFn: run, simulator: { name: "iPhone 16e", udid: U } });
      expect(prompts[1]).toContain("RESERVED SIMULATOR");
      expect(prompts[1]).not.toContain("TOUCHSTONE_LEASE");
      fs.rmSync(dir, { recursive: true, force: true });
    } finally {
      resetTouchstoneForTests();
    }
  });
});
