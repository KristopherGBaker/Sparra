import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  renderPatchFeedback,
  renderPivotFeedback,
  renderBlockedFeedback,
  truncateEvidence,
  EVIDENCE_CAP,
  TRUNCATION_MARKER,
} from "../src/build/feedback.ts";
import { cmdBuild, type BuildDeps } from "../src/phases/build.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig, type SparraConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { WorkItem, Verdict } from "../src/build/types.ts";
import type { GenerateOutput } from "../src/build/generate.ts";
import type { EvalOutput } from "../src/build/evaluate.ts";

/** A verdict with a mixed pass/fail assertion set — the contract's contrast case. */
function mixedVerdict(over: Partial<Verdict> = {}): Verdict {
  return {
    assertions: [
      { id: 1, pass: true, evidence: "ran sub, saw ok" },
      { id: 2, pass: false, evidence: "ran add 2 3, saw 6" },
      { id: 4, pass: false, evidence: "crash: TypeError" },
    ],
    scores: { design: 40, originality: 40, craft: 40, functionality: 40 },
    weightedTotal: 40,
    verdict: "fail",
    blocking: ["add returns the wrong sum", "process crashes on empty input"],
    notes: "n",
    ...over,
  };
}

describe("renderPatchFeedback — per-assertion evidence (pure function of the Verdict)", () => {
  it("includes each FAILED assertion's evidence and NOT the passed assertion's evidence", () => {
    const fb = renderPatchFeedback(mixedVerdict());
    expect(fb).toContain("#2: ran add 2 3, saw 6");
    expect(fb).toContain("#4: crash: TypeError");
    expect(fb).not.toContain("ran sub, saw ok"); // passed assertion's evidence stays out
  });

  it("separates UN-RUN assertions from failed assertion feedback", () => {
    const fb = renderPatchFeedback(
      mixedVerdict({
        assertions: [
          { id: 1, pass: true, evidence: "ok" },
          { id: 2, pass: false, evidence: "real failure" },
          { id: 3, pass: false, evidence: "command not found in evaluator env" },
        ],
        unrunAssertionIds: [3],
      })
    );
    const failedSection = fb.split("Un-run assertions")[0]!;
    expect(failedSection).toContain("#2: real failure");
    expect(failedSection).not.toContain("#3: command not found");
    expect(fb).toContain("Un-run assertions (no signal");
    expect(fb).toContain("#3: command not found in evaluator env");
    expect(fb).not.toContain("ok");
  });

  it("renders a failing string id verbatim (#6b) and never lists an un-run \"H4\" as a failure", () => {
    const fb = renderPatchFeedback(
      mixedVerdict({
        assertions: [
          { id: 1, pass: true, evidence: "ok" },
          { id: "6b", pass: false, evidence: "sub-assertion broke" },
          { id: "H4", pass: false, evidence: "simctl unavailable" },
        ],
        unrunAssertionIds: ["H4"],
      })
    );
    expect(fb).not.toContain("NaN");
    const failedSection = fb.split("Un-run assertions")[0]!;
    expect(failedSection).toContain("#6b: sub-assertion broke");
    expect(failedSection).not.toContain("H4");
    expect(fb).toContain("#H4: simctl unavailable"); // only under the un-run section
  });

  it("escalates a string id by key: uncapped evidence + diagnose-first names #6b", () => {
    const long = "x".repeat(EVIDENCE_CAP + 500);
    const v = mixedVerdict({ assertions: [{ id: "6b", pass: false, evidence: long }], unrunAssertionIds: [] });
    const capped = renderPatchFeedback(v);
    expect(capped).toContain(TRUNCATION_MARKER);
    const fb = renderPatchFeedback(v, { escalateAssertionIds: ["6b"] });
    expect(fb).toContain("DIAGNOSE FIRST: assertion(s) #6b");
    expect(fb).toContain(long);
  });

  it("includes every blocking[] item (no regression from the ids-only format)", () => {
    const fb = renderPatchFeedback(mixedVerdict());
    expect(fb).toContain("- add returns the wrong sum");
    expect(fb).toContain("- process crashes on empty input");
  });

  it("caps long evidence with a truncation marker; the full un-elided text is absent", () => {
    // A no-error blob far over the cap → head + marker + tail, marker present, full text gone.
    const long = "x".repeat(EVIDENCE_CAP * 2) + "MIDDLE-CONTENT-DROPPED" + "y".repeat(EVIDENCE_CAP * 2);
    const v = mixedVerdict({ assertions: [{ id: 7, pass: false, evidence: long }] });
    const fb = renderPatchFeedback(v);
    expect(fb).toContain(TRUNCATION_MARKER);
    expect(fb).not.toContain(long); // full contiguous text absent (it was elided)
    expect(fb).not.toContain("MIDDLE-CONTENT-DROPPED"); // the elided middle is gone
  });

  it("keeps a readable fallback when no assertions failed", () => {
    const v = mixedVerdict({ assertions: [{ id: 1, pass: true, evidence: "ok" }] });
    expect(renderPatchFeedback(v)).toContain("(see verdict)");
  });
});

describe("renderPivotFeedback — restart instruction + latest evidence", () => {
  it("carries the pivot (rebuild-from-scratch) instruction AND failed-assertion evidence lines", () => {
    const fb = renderPivotFeedback(mixedVerdict(), { criterion: "craft", threshold: 50, rounds: 3 });
    expect(fb).toContain("GAN PIVOT");
    expect(fb).toContain('below 50 on "craft" for 3 rounds');
    expect(fb).toContain("rebuild from scratch");
    expect(fb).toContain("#2: ran add 2 3, saw 6");
    expect(fb).toContain("#4: crash: TypeError");
    expect(fb).not.toContain("ran sub, saw ok");
  });
});

describe("renderBlockedFeedback — inconclusive framing + evidence when present", () => {
  it("keeps the 'make it exercisable' framing and adds failed-assertion evidence lines", () => {
    const v = mixedVerdict({ exerciseStatus: "blocked" });
    const fb = renderBlockedFeedback(v);
    expect(fb).toContain("could NOT run (blocked)");
    expect(fb).toContain("NOT a behavioral failure");
    expect(fb).toContain("exercisable");
    expect(fb).toContain("#2: ran add 2 3, saw 6");
    expect(fb).toContain("#4: crash: TypeError");
  });

  it("omits the evidence section entirely when the verdict carries no failed assertions", () => {
    const v = mixedVerdict({ exerciseStatus: "blocked", assertions: [] });
    const fb = renderBlockedFeedback(v);
    expect(fb).toContain("exercisable");
    expect(fb).not.toContain("observed");
  });
});

describe("calibration nudge — claimMismatches surfaced once via the shared body (Item C)", () => {
  const cm = { count: 2, ids: [3, 5] };

  it("patch, pivot, and blocked feedback all name the contradicted ids + the verify nudge", () => {
    const fbs = [
      renderPatchFeedback(mixedVerdict({ claimMismatches: cm })),
      renderPivotFeedback(mixedVerdict({ claimMismatches: cm }), { criterion: "craft", threshold: 50, rounds: 3 }),
      renderBlockedFeedback(mixedVerdict({ claimMismatches: cm, exerciseStatus: "blocked" })),
    ];
    for (const fb of fbs) {
      expect(fb).toContain("#3, #5");
      expect(fb).toContain("VERIFY those assertions before claiming pass");
    }
  });

  it("absent claimMismatches → feedback identical to today (no calibration line)", () => {
    const fb = renderPatchFeedback(mixedVerdict());
    expect(fb).not.toContain("Calibration");
    expect(renderBlockedFeedback(mixedVerdict({ exerciseStatus: "blocked" }))).not.toContain("Calibration");
  });

  it("count: 0 renders byte-identical to no claimMismatches at all", () => {
    expect(renderPatchFeedback(mixedVerdict({ claimMismatches: { count: 0, ids: [] } }))).toBe(
      renderPatchFeedback(mixedVerdict())
    );
  });

  it("carries ids + count only — never evaluator text beyond the verdict (redaction wall)", () => {
    const fb = renderPatchFeedback(mixedVerdict({ claimMismatches: cm }));
    // The line is built solely from ids; the ids named are NOT echoes of assertion evidence.
    expect(fb).toContain("you claimed pass on #3, #5");
  });
});

describe("truncateEvidence — error-biased head+tail window (U2)", () => {
  it("keeps the trailing ERROR line when evidence exceeds the cap (mutation: head-only drops it)", () => {
    const evidence = "context ".repeat(60) + "\nEXPECTED 6 but got 5 — the actual failing line";
    expect(evidence.length).toBeGreaterThan(EVIDENCE_CAP);
    const out = truncateEvidence(evidence, EVIDENCE_CAP);
    expect(out).toContain("EXPECTED 6 but got 5 — the actual failing line");
    expect(out).toContain(TRUNCATION_MARKER);
    // A blind head-only slice would end at cap and NOT contain the trailing error line.
    expect(evidence.slice(0, EVIDENCE_CAP)).not.toContain("EXPECTED 6 but got 5");
  });

  it("evidence AT or UNDER the cap is byte-identical (no marker, no window)", () => {
    const atCap = "z".repeat(EVIDENCE_CAP);
    expect(truncateEvidence(atCap, EVIDENCE_CAP)).toBe(atCap);
    const under = "short evidence line";
    expect(truncateEvidence(under, EVIDENCE_CAP)).toBe(under);
    expect(truncateEvidence(atCap, EVIDENCE_CAP)).not.toContain(TRUNCATION_MARKER);
  });

  it("bounded: kept text (excluding the marker) never exceeds the cap; marker present", () => {
    const huge = "line error here\n".repeat(200); // way over cap, error on every line
    const out = truncateEvidence(huge, EVIDENCE_CAP);
    expect(out).toContain(TRUNCATION_MARKER);
    const kept = out.split(TRUNCATION_MARKER).join(""); // head + tail without the marker
    expect(kept.length).toBeLessThanOrEqual(EVIDENCE_CAP);
  });

  it("deterministic: identical input → identical output across repeated calls", () => {
    const evidence = "a".repeat(400) + "\nFAIL: boom\n" + "b".repeat(400);
    const a = truncateEvidence(evidence, EVIDENCE_CAP);
    const b = truncateEvidence(evidence, EVIDENCE_CAP);
    expect(a).toBe(b);
  });

  it("pulls the tail back to an error line the default tail window would just miss", () => {
    // Big head, then the error line, then ~195 chars of frames: a plain 65%-of-cap tail keeps only
    // the frames; the error-bias extension grows the tail (still within cap) to re-include the line.
    const evidence = "H".repeat(400) + "\nERROR: root cause is X\n" + "    at frame\n".repeat(15);
    const out = truncateEvidence(evidence, EVIDENCE_CAP);
    expect(out).toContain("ERROR: root cause is X");
    // Sanity: a naive last-195-chars tail would NOT have contained it.
    expect(evidence.slice(evidence.length - 195)).not.toContain("ERROR: root cause is X");
  });
});

describe("renderPatchFeedback — escalation register (U2, assertion 7 & 8)", () => {
  const longEvidence = "detail ".repeat(80) + "TAIL-MARK"; // > cap
  function escVerdict(): Verdict {
    return mixedVerdict({
      assertions: [
        { id: 2, pass: false, evidence: longEvidence }, // escalated
        { id: 4, pass: false, evidence: "y".repeat(EVIDENCE_CAP + 50) + "CAPPED-TAIL" }, // NOT escalated
      ],
    });
  }

  it("escalated id: FULL uncapped evidence + a diagnose-first instruction naming #id", () => {
    const fb = renderPatchFeedback(escVerdict(), { escalateAssertionIds: [2] });
    expect(fb).toContain(longEvidence); // full, uncapped
    expect(fb).toContain("DIAGNOSE FIRST");
    expect(fb).toContain("ROOT CAUSE");
    expect(fb).toContain("#2");
  });

  it("a non-escalated failing assertion in the same verdict stays CAPPED", () => {
    const fb = renderPatchFeedback(escVerdict(), { escalateAssertionIds: [2] });
    expect(fb).toContain(TRUNCATION_MARKER); // #4 was truncated
    expect(fb).not.toContain("y".repeat(EVIDENCE_CAP + 50) + "CAPPED-TAIL"); // full #4 text absent
  });

  it("disabled/no ids: no diagnose-first prefix, no uncap — byte-identical to a plain patch", () => {
    const v = escVerdict();
    expect(renderPatchFeedback(v, { escalateAssertionIds: [] })).toBe(renderPatchFeedback(v));
    expect(renderPatchFeedback(v)).not.toContain("DIAGNOSE FIRST");
    // #2's full long evidence is truncated when NOT escalated.
    expect(renderPatchFeedback(v)).not.toContain(longEvidence);
  });

  it("deterministic under escalation: same verdict + ids → identical string", () => {
    const v = escVerdict();
    expect(renderPatchFeedback(v, { escalateAssertionIds: [2] })).toBe(
      renderPatchFeedback(v, { escalateAssertionIds: [2] })
    );
  });
});

// ── Wiring: the build loop threads helper-rendered feedback into the NEXT generator round ──

function genOut(over: Partial<GenerateOutput> = {}): GenerateOutput {
  return { report: "", deviations: [], sessionId: "g", hitMaxTurns: false, hitBudget: false, costUsd: 0.001, tokens: 100, ...over };
}
function evalOut(verdict: Verdict, over: Partial<EvalOutput> = {}): EvalOutput {
  return { verdict, raw: "", sessionId: "e", costUsd: 0.001, tokens: 100, ...over };
}

async function makeCtx(buildOver: Partial<SparraConfig["build"]> = {}): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-feedback-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  fs.writeFileSync(paths.frozenPlan, "# Plan\nBuild some things.\n");
  const store = StateStore.create(paths, "greenfield");
  store.data.phase = "frozen";
  const config = defaultConfig();
  config.build = { ...config.build, ...buildOver };
  return { ctx: { root: dir, paths, config, store }, dir };
}

function baseDeps(): Partial<BuildDeps> {
  return {
    ensureAutoProbed: async () => {},
    negotiateContract: async () => ({ text: "contract", agreed: true, tracesUsed: 0 }),
    recordDeviations: async () => ({ changelog: 0, proposals: 0 }),
    reconcilePlan: async () => {},
  };
}

const item: WorkItem = { id: "item-001", title: "first", summary: "", dependsOn: [], rationale: "" };

describe("cmdBuild — feedback paths carry per-assertion evidence", () => {
  it("PATCH path: round-2 generator feedback carries failed-assertion evidence, not passed evidence", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    const feedbacks: (string | undefined)[] = []; // one entry per generate round, in order
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [item],
      generateItem: async (args) => {
        feedbacks.push(args.feedback);
        return genOut();
      },
      evaluateItem: async () => evalOut(mixedVerdict()),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const round2 = feedbacks[1];
    expect(round2).toContain("#2: ran add 2 3, saw 6");
    expect(round2).toContain("#4: crash: TypeError");
    expect(round2).toContain("- add returns the wrong sum");
    expect(round2).not.toContain("ran sub, saw ok");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("PIVOT path: post-pivot feedback carries the pivot instruction AND the latest verdict's evidence", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 4 });
    const feedbacks: (string | undefined)[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [item],
      generateItem: async (args) => {
        feedbacks.push(args.feedback);
        return genOut();
      },
      // Same criterion (craft) below threshold every round → GAN pivot at N=3.
      evaluateItem: async () => evalOut(mixedVerdict({ scores: { design: 80, originality: 80, craft: 10, functionality: 80 } })),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    expect(ctx.store.data.build.items["item-001"]!.pivots).toBeGreaterThanOrEqual(1);
    const pivotFeedback = feedbacks[3]; // round 4 = the generation right after the pivot decision
    expect(pivotFeedback).toContain("GAN PIVOT");
    expect(pivotFeedback).toContain("rebuild from scratch");
    expect(pivotFeedback).toContain("#2: ran add 2 3, saw 6");
    expect(pivotFeedback).toContain("#4: crash: TypeError");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("BLOCKED path: stays inconclusive (no pivot, no streak advance) while feedback carries evidence", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    const feedbacks: (string | undefined)[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [item],
      generateItem: async (args) => {
        feedbacks.push(args.feedback);
        return genOut();
      },
      evaluateItem: async () =>
        evalOut(mixedVerdict({ exerciseStatus: "blocked", scores: { design: 0, originality: 0, craft: 0, functionality: 0 } })),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const st = ctx.store.data.build.items["item-001"]!;
    expect(st.pivots).toBe(0); // blocked never advances the pivot machinery
    expect(st.criterionFailStreak).toEqual({}); // ...nor the fail streaks
    const round2 = feedbacks[1];
    expect(round2).toContain("could NOT run (blocked)");
    expect(round2).toContain("exercisable"); // framing preserved
    expect(round2).toContain("#2: ran add 2 3, saw 6");
    expect(round2).toContain("#4: crash: TypeError");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("ALL-UN-RUN path: does not advance failed-round or pivot counters and feeds back no-signal ids", async () => {
    const { ctx, dir } = await makeCtx({ maxBudgetUsdPerItem: 0, maxRoundsPerItem: 2 });
    const feedbacks: (string | undefined)[] = [];
    const deps: Partial<BuildDeps> = {
      ...baseDeps(),
      decompose: async () => [item],
      generateItem: async (args) => {
        feedbacks.push(args.feedback);
        return genOut();
      },
      evaluateItem: async () =>
        evalOut(
          mixedVerdict({
            assertions: [
              { id: 1, pass: false, evidence: "command not found" },
              { id: 2, pass: false, evidence: "simulator unavailable" },
            ],
            unrunAssertionIds: [1, 2],
            exerciseStatus: "mixed",
            scores: { design: 0, originality: 0, craft: 0, functionality: 0 },
          })
        ),
    };
    await cmdBuild(ctx, { workspaceOverride: dir }, deps);
    const st = ctx.store.data.build.items["item-001"]!;
    expect(st.failedRounds ?? 0).toBe(0);
    expect(st.pivots).toBe(0);
    expect(st.criterionFailStreak).toEqual({});
    const round2 = feedbacks[1];
    expect(round2).toContain("UN-RUN/no-signal");
    expect(round2).toContain("Un-run assertions (no signal");
    expect(round2).toContain("#1: command not found");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("renderPatchFeedback — Jev env-block annotation (auto band only)", () => {
  const SUFFIX = " — likely environment-blocked (Jev): confirm the gate runs before changing code";
  const flag = (id: number, band: "auto" | "suspect") => ({ id, noul: 0.9, choice: "environment_blocked", confidence: 0.9, band });

  it("an auto id's failure line carries the suffix; suspect and unflagged lines are unchanged", () => {
    const annotated = mixedVerdict({ envBlock: { model: "m", assertions: [flag(2, "auto"), flag(4, "suspect")] } });
    const fb = renderPatchFeedback(annotated);
    expect(fb).toContain(`#2: ran add 2 3, saw 6${SUFFIX}\n`);
    expect(fb).toMatch(/#4: crash: TypeError$/m); // suspect: no suffix
    expect(fb.match(/likely environment-blocked/g)).toHaveLength(1);
    // Nothing but the auto line's suffix changed.
    expect(fb.replace(SUFFIX, "")).toBe(renderPatchFeedback(mixedVerdict()));
  });

  it("applies to the pivot/blocked renderers' failed lines, never to un-run or passed lines", () => {
    const v = mixedVerdict({
      assertions: [
        { id: 1, pass: true, evidence: "fine" },
        { id: 2, pass: false, evidence: "EPERM" },
        { id: 3, pass: false, evidence: "no simulator" },
      ],
      unrunAssertionIds: [3],
      envBlock: { model: "m", assertions: [flag(2, "auto")] },
    });
    expect(renderPivotFeedback(v, { criterion: "design", threshold: 50, rounds: 3 })).toContain(`#2: EPERM${SUFFIX}`);
    const blocked = renderBlockedFeedback(v);
    expect(blocked).toContain(`#2: EPERM${SUFFIX}`);
    expect(blocked).toContain("#3: no simulator");
    expect(blocked.match(/likely environment-blocked/g)).toHaveLength(1);
  });

  it("a verdict without a flagged id renders byte-identically", () => {
    expect(renderPatchFeedback(mixedVerdict())).not.toContain("Jev");
    expect(renderPatchFeedback(mixedVerdict({ envBlock: { model: "m", assertions: [] } }))).toBe(renderPatchFeedback(mixedVerdict()));
  });
});

describe("U6 structured evidence in generator feedback", () => {
  const FULL = { expected: "5", actual: "3", repro: "npm test -- x", files: ["src/a.ts:12", "src/b.ts"] };
  function u6Verdict(a1: Partial<Verdict["assertions"][number]> = {}, over: Partial<Verdict> = {}): Verdict {
    return {
      assertions: [
        { id: 1, pass: false, evidence: "boom", ...a1 },
        { id: 2, pass: true, evidence: "ok" },
      ],
      scores: { design: 40, originality: 40, craft: 40, functionality: 40 },
      weightedTotal: 40,
      verdict: "fail",
      blocking: ["fix b"],
      notes: "n",
      ...over,
    };
  }

  /** The rendered block for `#<id>`: its `#id: ` line plus the indented sub-lines under it. */
  function block(text: string, id = 1): string[] {
    const lines = text.split("\n");
    const start = lines.findIndex((l) => l.startsWith(`#${id}: `));
    expect(start).toBeGreaterThanOrEqual(0);
    const out = [lines[start]!];
    for (let i = start + 1; i < lines.length && /^  (expected|actual|repro|files): /.test(lines[i]!); i++) out.push(lines[i]!);
    return out;
  }
  /** Retained content per the contract: strip `#1: ` / `  <label>: `, delete every marker, sum lengths. */
  function retained(lines: string[], id = 1): number {
    return lines
      .map((l, i) => (i === 0 ? l.slice(`#${id}: `.length) : l.replace(/^  (expected|actual|repro|files): /, "")))
      .map((l) => l.split(TRUNCATION_MARKER).join(""))
      .reduce((n, l) => n + l.length, 0);
  }

  it("is byte-identical to today with no structured field (golden literal)", () => {
    expect(renderPatchFeedback(u6Verdict())).toBe(
      "Address these blocking issues from the evaluator:\n- fix b\nFailed assertions (id: observed evidence):\n#1: boom"
    );
  });

  it("renders all four fields as indented sub-lines in fixed order under `#id: evidence`", () => {
    const out = renderPatchFeedback(u6Verdict(FULL));
    expect(out).toContain("#1: boom\n  expected: 5\n  actual: 3\n  repro: npm test -- x\n  files: src/a.ts:12, src/b.ts");
    expect(out.endsWith("files: src/a.ts:12, src/b.ts")).toBe(true);
  });

  it("omits absent fields (no empty label lines) and keeps the fixed order", () => {
    const out = renderPatchFeedback(u6Verdict({ files: ["src/b.ts"], actual: "3" }));
    expect(block(out)).toEqual(["#1: boom", "  actual: 3", "  files: src/b.ts"]);
    expect(out).not.toContain("expected:");
    expect(out).not.toContain("repro:");
  });

  it("never renders a PASSED assertion's structured fields", () => {
    const v = u6Verdict(FULL);
    v.assertions[1] = { id: 2, pass: true, evidence: "ok", expected: "PASSED-EXPECTED", actual: "PASSED-ACTUAL", repro: "PASSED-REPRO", files: ["PASSED-FILE"] };
    expect(renderPatchFeedback(v)).not.toContain("PASSED-");
  });

  it("renders an UN-RUN assertion's fields under its un-run line", () => {
    const out = renderPatchFeedback(u6Verdict(FULL, { unrunAssertionIds: [1] }));
    expect(out).toContain(
      "Un-run assertions (no signal; environment/tooling could not execute):\n#1: boom\n  expected: 5\n  actual: 3\n  repro: npm test -- x\n  files: src/a.ts:12, src/b.ts"
    );
  });

  it("keeps the Jev env-blocked suffix on the `#id:` line, above the sub-lines", () => {
    const out = renderPatchFeedback(u6Verdict(FULL, { envBlock: { model: "m", assertions: [{ id: 1, noul: 0.95, choice: "environment_blocked", confidence: 0.9, band: "auto" }] } }));
    expect(block(out)[0]).toMatch(/^#1: boom — likely environment-blocked \(Jev\)/);
    expect(block(out)[1]).toBe("  expected: 5");
  });

  describe("ONE aggregate retained-content budget per block", () => {
    const BIG = {
      expected: "5",
      actual: "A".repeat(5000),
      repro: "R".repeat(1000),
      files: Array.from({ length: 20 }, (_, i) => `${String(i).padStart(2, "0")}${"F".repeat(98)}`),
    };
    function expectCapped(lines: string[]): void {
      expect(retained(lines)).toBeLessThanOrEqual(EVIDENCE_CAP);
      expect(lines[0]).toBe("#1: boom");
      expect(lines[1]).toBe("  expected: 5");
      expect(lines.map((l) => l.split(": ")[0]!.trim())).toEqual(["#1", "expected", "actual", "repro", "files"]);
      for (const l of lines.slice(1)) expect(l.replace(/^  (expected|actual|repro|files): /, "").length).toBeGreaterThan(0);
      expect(lines.join("\n")).toContain(TRUNCATION_MARKER);
    }

    it("(a) a non-escalated failed block stays within EVIDENCE_CAP, short fields verbatim", () => {
      const lines = block(renderPatchFeedback(u6Verdict(BIG)));
      expectCapped(lines);
      // Max-min fair: the long fields share what the short ones leave, so the budget is used, not wasted.
      expect(retained(lines)).toBeGreaterThan(EVIDENCE_CAP - 5);
    });

    it("(b) an ESCALATED id renders every field verbatim in full, no truncation marker", () => {
      const lines = block(renderPatchFeedback(u6Verdict(BIG), { escalateAssertionIds: [1] }));
      expect(lines).toEqual([
        "#1: boom",
        "  expected: 5",
        `  actual: ${BIG.actual}`,
        `  repro: ${BIG.repro}`,
        `  files: ${BIG.files.join(", ")}`,
      ]);
      expect(lines.join("\n")).not.toContain(TRUNCATION_MARKER);
    });

    it("(c) the budget holds in pivot + blocked feedback and for an un-run block (escalation never uncaps un-run)", () => {
      expectCapped(block(renderPivotFeedback(u6Verdict(BIG), { criterion: "functionality", threshold: 70, rounds: 2 })));
      expectCapped(block(renderBlockedFeedback(u6Verdict(BIG, { exerciseStatus: "blocked" }))));
      expectCapped(block(renderPatchFeedback(u6Verdict(BIG, { unrunAssertionIds: [1] }), { escalateAssertionIds: [1] })));
    });

    it("honors an evidenceCap override as the block budget", () => {
      expect(retained(block(renderPatchFeedback(u6Verdict(BIG), { evidenceCap: 120 })))).toBeLessThanOrEqual(120);
    });

    it("with no structured field the evidence gets the whole budget (== truncateEvidence)", () => {
      const long = "x".repeat(2000);
      expect(block(renderPatchFeedback(u6Verdict({ evidence: long })))).toEqual([`#1: ${truncateEvidence(long, EVIDENCE_CAP)}`]);
    });
  });
});
