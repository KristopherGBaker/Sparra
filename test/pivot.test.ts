import { describe, it, expect } from "vitest";
import { updateStreaksAndDecide, updateAssertionStreaks, assertionsToEscalate } from "../src/build/pivot.ts";
import { defaultConfig } from "../src/config.ts";
import type { ItemState } from "../src/state.ts";
import type { Verdict } from "../src/build/types.ts";
import { SILVERPOINT, unrunVerdict } from "./helpers/unrunFixture.ts";

function makeVerdict(scores: { design: number; originality: number; craft: number; functionality: number }): Verdict {
  return {
    assertions: [],
    scores,
    weightedTotal: 0,
    verdict: "fail",
    blocking: [],
    notes: "",
  };
}

function makeItem(streaks: Record<string, number> = {}): ItemState {
  return {
    status: "building",
    round: 1,
    pivots: 0,
    criterionFailStreak: streaks,
  };
}

describe("updateStreaksAndDecide", () => {
  it("resets all streaks to 0 when every criterion score is at or above the threshold", () => {
    const cfg = defaultConfig(); // pivot.threshold = 50
    const item = makeItem({ design: 2, craft: 1 });
    const verdict = makeVerdict({ design: 60, originality: 70, craft: 80, functionality: 75 });

    const result = updateStreaksAndDecide(item, verdict, cfg);

    expect(result.pivot).toBe(false);
    expect(result.streaks.design).toBe(0);
    expect(result.streaks.craft).toBe(0);
    expect(result.streaks.originality).toBe(0);
    expect(result.streaks.functionality).toBe(0);
  });

  it("increments the fail streak for a criterion that scores below the threshold", () => {
    const cfg = defaultConfig();
    const item = makeItem({});
    const verdict = makeVerdict({ design: 40, originality: 70, craft: 80, functionality: 75 });

    const result = updateStreaksAndDecide(item, verdict, cfg);

    expect(result.pivot).toBe(false);
    expect(result.streaks.design).toBe(1);
    expect(result.streaks.originality).toBe(0);
  });

  it("does not trigger pivot before N consecutive failures", () => {
    const cfg = defaultConfig(); // N = 3
    const item = makeItem({ design: 1 }); // streak at 1 already
    const verdict = makeVerdict({ design: 40, originality: 70, craft: 80, functionality: 75 });

    const result = updateStreaksAndDecide(item, verdict, cfg);

    expect(result.pivot).toBe(false);
    expect(result.streaks.design).toBe(2);
  });

  it("CRITICAL: triggers pivot at N=3 consecutive failures on the same criterion (threaded state)", () => {
    const cfg = defaultConfig(); // pivot.N = 3, pivot.threshold = 50
    const allFail = makeVerdict({ design: 40, originality: 70, craft: 80, functionality: 75 });

    // Round 1
    let item = makeItem({});
    const result1 = updateStreaksAndDecide(item, allFail, cfg);
    expect(result1.pivot).toBe(false);
    expect(result1.streaks["design"]).toBe(1);

    // Round 2 — thread streaks from round 1
    item = makeItem(result1.streaks);
    const result2 = updateStreaksAndDecide(item, allFail, cfg);
    expect(result2.pivot).toBe(false);
    expect(result2.streaks["design"]).toBe(2);

    // Round 3 — thread streaks from round 2 — streak reaches N=3, pivot fires
    item = makeItem(result2.streaks);
    const result3 = updateStreaksAndDecide(item, allFail, cfg);
    expect(result3.pivot).toBe(true);
    expect(result3.criterion).toBe("design");
    expect(result3.streaks["design"]).toBe(3);
  });

  it("resets a streak after a passing round interrupts consecutive failures", () => {
    const cfg = defaultConfig();
    const item = makeItem({ design: 2 }); // two failures so far
    const passVerdict = makeVerdict({ design: 55, originality: 70, craft: 80, functionality: 75 });

    const result = updateStreaksAndDecide(item, passVerdict, cfg);

    expect(result.pivot).toBe(false);
    expect(result.streaks.design).toBe(0); // reset because score >= threshold
  });

  it("a BLOCKED exercise never pivots and never advances a streak — even repeated N+1 times", () => {
    const cfg = defaultConfig(); // N = 3
    const blocked: Verdict = { ...makeVerdict({ design: 0, originality: 0, craft: 0, functionality: 0 }), exerciseStatus: "blocked" };

    // Feed it more than N consecutive blocked rounds with 0 scores — must never pivot or count.
    let item = makeItem({ design: 5 }); // even with a pre-existing streak
    for (let i = 0; i < cfg.pivot.N + 1; i++) {
      const result = updateStreaksAndDecide(item, blocked, cfg);
      expect(result.pivot).toBe(false);
      expect(result.streaks.design).toBe(5); // unchanged — blocked doesn't move streaks
      item = makeItem(result.streaks);
    }
  });

  it("all-UN-RUN assertions never pivot and never advance a streak", () => {
    const cfg = defaultConfig();
    const allUnrun: Verdict = {
      ...makeVerdict({ design: 0, originality: 0, craft: 0, functionality: 0 }),
      assertions: [
        { id: 1, pass: false, evidence: "command not found" },
        { id: 2, pass: false, evidence: "CoreSimulator unavailable" },
      ],
      unrunAssertionIds: [1, 2],
      exerciseStatus: "mixed",
    };
    const item = makeItem({ design: 2 });
    const result = updateStreaksAndDecide(item, allUnrun, cfg);
    expect(result.pivot).toBe(false);
    expect(result.streaks.design).toBe(2);
  });

  it("mixed status alone does not block normal scoring when there are observed failures", () => {
    const cfg = defaultConfig();
    const mixedObservedFail: Verdict = {
      ...makeVerdict({ design: 40, originality: 70, craft: 80, functionality: 75 }),
      assertions: [
        { id: 1, pass: false, evidence: "observed product failure" },
        { id: 2, pass: false, evidence: "command not found" },
      ],
      unrunAssertionIds: [2],
      exerciseStatus: "mixed",
    };
    const result = updateStreaksAndDecide(makeItem({}), mixedObservedFail, cfg);
    expect(result.streaks.design).toBe(1);
  });
});

function assertionItem(streaks: Record<string, number> = {}): ItemState {
  return { status: "building", round: 1, pivots: 0, criterionFailStreak: {}, assertionFailStreak: streaks };
}

function assertionVerdict(assertions: Verdict["assertions"], over: Partial<Verdict> = {}): Verdict {
  return {
    assertions,
    scores: { design: 40, originality: 40, craft: 40, functionality: 40 },
    weightedTotal: 40,
    verdict: "fail",
    blocking: [],
    notes: "",
    ...over,
  };
}

describe("updateAssertionStreaks — per-assertion fail streaks (U2)", () => {
  it("increments a FAILED assertion's streak and resets a PASSED one", () => {
    const item = assertionItem({ "2": 1, "3": 4 });
    const v = assertionVerdict([
      { id: 2, pass: false, evidence: "still wrong" }, // fail → 1→2
      { id: 3, pass: true, evidence: "now ok" }, // pass → reset to 0
    ]);
    const out = updateAssertionStreaks(item, v);
    expect(out["2"]).toBe(2);
    expect(out["3"]).toBe(0);
  });

  it("resets a previously-tracked id that is NOT failing this round (passed) — no stale streak", () => {
    // Prior {2:2, 3:1}; only #3 fails now (#2 passes) → #3 → 2, #2 must drop to 0, not keep 2.
    const item = assertionItem({ "2": 2, "3": 1 });
    const v = assertionVerdict([
      { id: 2, pass: true, evidence: "fixed" },
      { id: 3, pass: false, evidence: "still failing" },
    ]);
    const out = updateAssertionStreaks(item, v);
    expect(out["3"]).toBe(2);
    expect(out["2"]).toBe(0); // reset, not the stale 2 (would spuriously escalate otherwise)
  });

  it("resets a previously-tracked id that is ABSENT from this round's assertions entirely", () => {
    // Prior {2:2, 3:1}; the verdict this round contains ONLY #3 (failing). #2 is gone → reset to 0.
    const item = assertionItem({ "2": 2, "3": 1 });
    const v = assertionVerdict([{ id: 3, pass: false, evidence: "still failing" }]);
    const out = updateAssertionStreaks(item, v);
    expect(out["3"]).toBe(2);
    expect(out["2"]).toBe(0); // absent = not failing → reset, no stale streak
  });

  it("starts a fresh assertion at streak 1 on its first failure", () => {
    const out = updateAssertionStreaks(assertionItem(), assertionVerdict([{ id: 5, pass: false, evidence: "boom" }]));
    expect(out["5"]).toBe(1);
  });

  it("a BLOCKED verdict advances NO assertion streak (mirrors the pivot guard)", () => {
    const item = assertionItem({ "2": 2 });
    const v = assertionVerdict([{ id: 2, pass: false, evidence: "x" }], { exerciseStatus: "blocked" });
    expect(updateAssertionStreaks(item, v)).toEqual({ "2": 2 }); // unchanged
  });

  it("does NOT mutate the item's stored streak map (returns a fresh object)", () => {
    const stored = { "2": 1 };
    const item = assertionItem(stored);
    updateAssertionStreaks(item, assertionVerdict([{ id: 2, pass: false, evidence: "x" }]));
    expect(stored).toEqual({ "2": 1 }); // original untouched
  });

  it("6b: an UN-RUN assertion neither increments nor triggers a streak", () => {
    const item = assertionItem({ "1": 1 });
    const v = assertionVerdict(
      [
        { id: 1, pass: false, evidence: "command not found" },
        { id: 2, pass: false, evidence: "real fail" },
      ],
      { unrunAssertionIds: [1], exerciseStatus: "mixed" }
    );
    const out = updateAssertionStreaks(item, v);
    expect(out["1"]).toBe(1); // un-run: left untouched, NOT incremented
    expect(out["2"]).toBe(1); // the run failure advances
  });

  it("6b: an ALL-un-run verdict leaves assertionFailStreak unchanged", () => {
    const item = assertionItem({ "1": 1, "2": 2 });
    const v = assertionVerdict(
      [
        { id: 1, pass: false, evidence: "not found" },
        { id: 2, pass: false, evidence: "no simulator" },
      ],
      { unrunAssertionIds: [1, 2], exerciseStatus: "mixed" }
    );
    expect(updateAssertionStreaks(item, v)).toEqual({ "1": 1, "2": 2 });
  });
});

describe("assertionsToEscalate — escalation trigger set (U2)", () => {
  const v = assertionVerdict([
    { id: 2, pass: false, evidence: "a" },
    { id: 3, pass: false, evidence: "b" },
    { id: 4, pass: true, evidence: "ok" },
  ]);

  it("returns failed ids at/over the threshold; passing ids and below-threshold ids excluded", () => {
    expect(assertionsToEscalate({ "2": 2, "3": 1 }, v, 2)).toEqual([2]);
  });

  it("disabled (after <= 0) never escalates, even at a high streak", () => {
    expect(assertionsToEscalate({ "2": 9 }, v, 0)).toEqual([]);
  });

  it("6b: an un-run failing id cannot escalate even at a high streak", () => {
    const unrun = assertionVerdict([{ id: 2, pass: false, evidence: "not found" }], { unrunAssertionIds: [2] });
    expect(assertionsToEscalate({ "2": 9 }, unrun, 2)).toEqual([]);
  });
});

describe("assertion streaks — non-numeric ids (\"6a\", \"6b\") keep SEPARATE keys", () => {
  it("two distinct failing string ids get separate streak keys (no shared NaN key)", () => {
    const v = assertionVerdict([
      { id: "6a", pass: false, evidence: "a" },
      { id: "6b", pass: false, evidence: "b" },
    ]);
    const first = updateAssertionStreaks(assertionItem(), v);
    expect(first).toEqual({ "6a": 1, "6b": 1 });
    expect(first["NaN"]).toBeUndefined();
    const second = updateAssertionStreaks(assertionItem(first), assertionVerdict([{ id: "6b", pass: false, evidence: "b" }, { id: "6a", pass: true, evidence: "ok" }]));
    expect(second).toEqual({ "6a": 0, "6b": 2 });
  });

  it("a tracked \"6b\" streak resets to 0 when 6b passes, and a tracked key ABSENT from the verdict also resets", () => {
    const passed = updateAssertionStreaks(assertionItem({ "6b": 3 }), assertionVerdict([{ id: "6b", pass: true, evidence: "ok" }, { id: 1, pass: false, evidence: "x" }]));
    expect(passed["6b"]).toBe(0);
    expect(passed["1"]).toBe(1);
    const absent = updateAssertionStreaks(assertionItem({ "6b": 3 }), assertionVerdict([{ id: 1, pass: false, evidence: "x" }]));
    expect(absent["6b"]).toBe(0);
  });

  it("a tracked \"6b\" streak is untouched when 6b is un-run", () => {
    const v = assertionVerdict(
      [{ id: "6b", pass: false, evidence: "env" }, { id: 1, pass: false, evidence: "real" }],
      { unrunAssertionIds: ["6b"] },
    );
    const out = updateAssertionStreaks(assertionItem({ "6b": 3 }), v);
    expect(out["6b"]).toBe(3);
    expect(out["1"]).toBe(1);
  });

  it("compares by key across number/string forms (verdict id 7 vs un-run \"7\")", () => {
    const v = assertionVerdict([{ id: 7, pass: false, evidence: "env" }, { id: 1, pass: false, evidence: "real" }], {
      unrunAssertionIds: ["7"],
    });
    const out = updateAssertionStreaks(assertionItem({ "7": 2 }), v);
    expect(out["7"]).toBe(2);
    expect(assertionsToEscalate({ "7": 9, "1": 9 }, v, 2)).toEqual([1]);
  });

  it("assertionsToEscalate returns \"6b\" at threshold, not below, and never an un-run string id", () => {
    const v = assertionVerdict([
      { id: "6b", pass: false, evidence: "b" },
      { id: "H4", pass: false, evidence: "env" },
    ], { unrunAssertionIds: ["H4"] });
    expect(assertionsToEscalate({ "6b": 2, H4: 9 }, v, 2)).toEqual(["6b"]);
    expect(assertionsToEscalate({ "6b": 1 }, v, 2)).toEqual([]);
  });
});

describe("ungraded (mostly un-run) verdicts move no streak", () => {
  // Low scores everywhere, so a GRADED round would advance every criterion and (at pivot.N) pivot.
  const LOW = { design: 10, originality: 10, craft: 10, functionality: 10 };
  const low = (unrun: number) => unrunVerdict(SILVERPOINT.total, unrun, { scores: LOW, verdict: "fail", weightedTotal: 10 });
  // Every id 1..24 already on a streak of 1 — a graded round resets the passing ones / advances the failing ones.
  const assertionStreaks = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [String(i + 1), 1]));
  const item = (): ItemState => ({ ...makeItem({ design: 2, originality: 2, craft: 2, functionality: 2 }), assertionFailStreak: { ...assertionStreaks } });
  const cfg = (max?: number) => {
    const c = defaultConfig(); // pivot.N = 3: one more low round pivots
    if (max !== undefined) c.evaluator.maxUnrunFraction = max;
    return c;
  };

  it("the Silverpoint verdict (22/24 un-run) never pivots and leaves both streak maps identical", () => {
    const it0 = item();
    const d = updateStreaksAndDecide(it0, low(SILVERPOINT.unrun), cfg());
    expect(d.pivot).toBe(false);
    expect(d.streaks).toEqual(it0.criterionFailStreak);
    expect(updateAssertionStreaks(it0, low(SILVERPOINT.unrun), 0.5)).toEqual(assertionStreaks);
    // No argument behaves as the 0.5 default.
    expect(updateAssertionStreaks(it0, low(SILVERPOINT.unrun))).toEqual(assertionStreaks);
  });

  it("contrast: 2/24 un-run with the same low scores is graded — streaks advance and pivot.N pivots", () => {
    const it0 = item();
    const v = low(2);
    v.assertions = v.assertions.map((a) => ({ ...a, pass: false })); // the run ones fail too
    const d = updateStreaksAndDecide(it0, v, cfg());
    expect(d.pivot).toBe(true);
    expect(d.streaks.design).toBe(3);
    const s = updateAssertionStreaks(it0, v);
    expect(s["1"]).toBe(2); // a run, failed id advanced
    expect(s["24"]).toBe(1); // an un-run id is left as-is
  });

  it("a non-default fraction is honored by both functions", () => {
    // 0.95: 22/24 (91.7%) is graded → streaks advance.
    const it0 = item();
    expect(updateStreaksAndDecide(it0, low(22), cfg(0.95)).streaks.design).toBe(3);
    const loose = low(22);
    loose.assertions = loose.assertions.map((a) => ({ ...a, pass: false }));
    expect(updateAssertionStreaks(it0, loose, 0.95)["1"]).toBe(2);
    // 0.2: 6/24 (25%) is ungraded → frozen.
    const six = low(6);
    six.assertions = six.assertions.map((a) => ({ ...a, pass: false }));
    expect(updateStreaksAndDecide(it0, six, cfg(0.2))).toEqual({ pivot: false, criterion: undefined, streaks: it0.criterionFailStreak });
    expect(updateAssertionStreaks(it0, six, 0.2)).toEqual(assertionStreaks);
    // …while the default 0.5 grades those same 6/24.
    expect(updateAssertionStreaks(it0, six)["1"]).toBe(2);
  });
});

describe("rr-evidence — an inspect verdict is exempt from the mostly-un-run part", () => {
  const LOW = { design: 10, originality: 10, craft: 10, functionality: 10 };
  it("A13: an inspect FAIL with 15/16 un-run advances both streaks; exercise/evidence leave them; all-un-run never counts", () => {
    const v = unrunVerdict(16, 15, { verdict: "fail", scores: LOW, weightedTotal: 10 });
    v.assertions[0]!.pass = false; // the one runnable assertion failed
    const cfg = defaultConfig();
    expect(updateStreaksAndDecide(makeItem({}), v, cfg, "inspect").streaks.design).toBe(1);
    expect(updateStreaksAndDecide(makeItem({}), v, cfg, "exercise").streaks.design ?? 0).toBe(0);
    expect(updateStreaksAndDecide(makeItem({}), v, cfg).streaks.design ?? 0).toBe(0);
    expect(updateAssertionStreaks(assertionItem(), v, 0.5, "inspect")["1"]).toBe(1);
    expect(updateAssertionStreaks(assertionItem(), v, 0.5, "evidence")["1"]).toBeUndefined();
    const all = unrunVerdict(16, 16, { verdict: "fail", scores: LOW, weightedTotal: 10 });
    expect(updateStreaksAndDecide(makeItem({}), all, cfg, "inspect").streaks.design ?? 0).toBe(0);
  });
});
