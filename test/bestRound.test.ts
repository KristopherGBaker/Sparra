import { describe, it, expect } from "vitest";
import {
  selectBestRound,
  countFailedAssertions,
  roundOutcomeFromVerdict,
  compareRounds,
  type RoundOutcome,
} from "../src/build/bestRound.ts";
import type { Verdict } from "../src/build/types.ts";

const r = (round: number, over: Partial<RoundOutcome> = {}): RoundOutcome => ({
  round,
  verdict: "fail",
  failedAssertions: 1,
  blockingCount: 1,
  weightedTotal: 50,
  ...over,
});

/** Both orders must pick the same round — so "later round wins" can't pass a case on its own. */
function bothOrders(a: RoundOutcome, b: RoundOutcome): [number | undefined, number | undefined] {
  return [selectBestRound([a, b])?.round, selectBestRound([b, a])?.round];
}

function verdict(over: Partial<Verdict> = {}): Verdict {
  return {
    assertions: [],
    scores: { design: 50, originality: 50, craft: 50, functionality: 50 },
    weightedTotal: 50,
    verdict: "fail",
    blocking: [],
    notes: "",
    ...over,
  };
}

describe("selectBestRound — the documented ranking (assertion 3)", () => {
  it("a PASS beats a fail despite a lower weighted score (both orders; pass is the EARLIER round)", () => {
    const pass = r(1, { verdict: "pass", failedAssertions: 3, blockingCount: 5, weightedTotal: 40 });
    const fail = r(2, { verdict: "fail", failedAssertions: 0, blockingCount: 0, weightedTotal: 99 });
    expect(bothOrders(pass, fail)).toEqual([1, 1]);
  });

  it("a PASS beats a fail — reversed twin (pass is the LATER round)", () => {
    const fail = r(1, { verdict: "fail", failedAssertions: 0, blockingCount: 0, weightedTotal: 99 });
    const pass = r(2, { verdict: "pass", failedAssertions: 3, blockingCount: 5, weightedTotal: 40 });
    expect(bothOrders(fail, pass)).toEqual([2, 2]);
  });

  it("fewer failed assertions beats a higher score (earlier + reversed twin)", () => {
    expect(bothOrders(r(1, { failedAssertions: 1, weightedTotal: 40 }), r(2, { failedAssertions: 2, weightedTotal: 90 }))).toEqual([1, 1]);
    expect(bothOrders(r(1, { failedAssertions: 2, weightedTotal: 90 }), r(2, { failedAssertions: 1, weightedTotal: 40 }))).toEqual([2, 2]);
  });

  it("equal failed → fewer blocking wins (earlier + reversed twin), even at a lower score", () => {
    expect(bothOrders(r(1, { blockingCount: 1, weightedTotal: 40 }), r(2, { blockingCount: 3, weightedTotal: 90 }))).toEqual([1, 1]);
    expect(bothOrders(r(1, { blockingCount: 3, weightedTotal: 90 }), r(2, { blockingCount: 1, weightedTotal: 40 }))).toEqual([2, 2]);
  });

  it("equal failed + blocking → higher weightedTotal wins (earlier + reversed twin)", () => {
    expect(bothOrders(r(1, { weightedTotal: 70 }), r(2, { weightedTotal: 60 }))).toEqual([1, 1]);
    expect(bothOrders(r(1, { weightedTotal: 60 }), r(2, { weightedTotal: 70 }))).toEqual([2, 2]);
  });

  it("a full tie → the LATER round, regardless of input order", () => {
    expect(bothOrders(r(1), r(2))).toEqual([2, 2]);
    expect(selectBestRound([r(3), r(1), r(2)])?.round).toBe(3);
  });

  it("unevaluated rounds are ignored (even if their placeholder numbers would rank best)", () => {
    const unevaluated = r(3, { verdict: null, failedAssertions: 0, blockingCount: 0, weightedTotal: 100 });
    expect(selectBestRound([r(1, { failedAssertions: 2 }), unevaluated])?.round).toBe(1);
    expect(selectBestRound([unevaluated, r(1, { failedAssertions: 2 })])?.round).toBe(1);
  });

  it("empty / all-unevaluated → undefined", () => {
    expect(selectBestRound([])).toBeUndefined();
    expect(selectBestRound([r(1, { verdict: null })])).toBeUndefined();
  });

  it("compareRounds is antisymmetric on distinct rounds", () => {
    const a = r(1, { failedAssertions: 1 });
    const b = r(2, { failedAssertions: 2 });
    expect(Math.sign(compareRounds(a as never, b as never))).toBe(-Math.sign(compareRounds(b as never, a as never)));
  });
});

describe("countFailedAssertions — un-run + env-blocked exclusion (assertion 3)", () => {
  it("un-run assertions don't count — counting them would FLIP the winner", () => {
    // rA: 1 real failure. rB: 0 real failures + 2 un-run (also !pass).
    const vA = verdict({ assertions: [{ id: 1, pass: false, evidence: "" }, { id: 2, pass: true, evidence: "" }] });
    const vB = verdict({
      assertions: [{ id: 1, pass: true, evidence: "" }, { id: 2, pass: false, evidence: "" }, { id: 3, pass: false, evidence: "" }],
      unrunAssertionIds: [2, 3],
    });
    expect(countFailedAssertions(vA)).toBe(1);
    expect(countFailedAssertions(vB)).toBe(0);
    // rA is the LATER round, so a tie-break-only implementation would pick it — the rule must pick rB.
    const a = roundOutcomeFromVerdict(2, vA);
    const b = roundOutcomeFromVerdict(1, vB);
    expect(bothOrders(a, b)).toEqual([1, 1]);
    // Contrast: counting un-run as failed (2 > 1) would make rA win.
    const naive = { ...b, failedAssertions: vB.assertions.filter((x) => !x.pass).length };
    expect(bothOrders(a, naive)).toEqual([2, 2]);
  });

  it("env-blocked (auto band) assertions don't count — counting ONLY those would flip the winner", () => {
    const vA = verdict({ assertions: [{ id: 1, pass: false, evidence: "" }] }); // 1 real failure
    const vB = verdict({
      assertions: [{ id: 1, pass: true, evidence: "" }, { id: 4, pass: false, evidence: "" }, { id: 5, pass: false, evidence: "" }],
      envBlock: {
        model: "jev",
        assertions: [
          { id: 4, noul: 0.95, choice: "environment_blocked", confidence: 0.9, band: "auto" },
          { id: 5, noul: 0.95, choice: "environment_blocked", confidence: 0.9, band: "auto" },
        ],
      },
    });
    expect(countFailedAssertions(vB)).toBe(0);
    const a = roundOutcomeFromVerdict(2, vA);
    const b = roundOutcomeFromVerdict(1, vB);
    expect(bothOrders(a, b)).toEqual([1, 1]);
    const naive = { ...b, failedAssertions: 2 }; // the env-blocked ones counted
    expect(bothOrders(a, naive)).toEqual([2, 2]);
  });

  it("a SUSPECT-band env flag still counts as a failure (only the auto band is excluded)", () => {
    const v = verdict({
      assertions: [{ id: 4, pass: false, evidence: "" }],
      envBlock: { model: "jev", assertions: [{ id: 4, noul: 0.6, choice: "environment_blocked", confidence: 0.5, band: "suspect" }] },
    });
    expect(countFailedAssertions(v)).toBe(1);
  });

  it("string/int id forms are matched via assertionKey (\"6b\", \"7\" vs 7)", () => {
    const v = verdict({
      assertions: [
        { id: "6b", pass: false, evidence: "" },
        { id: 7, pass: false, evidence: "" },
        { id: "H4", pass: false, evidence: "" },
      ],
      unrunAssertionIds: ["6b"],
      envBlock: { model: "jev", assertions: [{ id: "7", noul: 0.95, choice: "environment_blocked", confidence: 0.9, band: "auto" }] },
    });
    expect(countFailedAssertions(v)).toBe(1); // only H4
    const other = verdict({ assertions: [{ id: "6b", pass: false, evidence: "" }, { id: 7, pass: false, evidence: "" }] });
    expect(countFailedAssertions(other)).toBe(2);
    expect(bothOrders(roundOutcomeFromVerdict(1, v), roundOutcomeFromVerdict(2, other))).toEqual([1, 1]);
  });

  it("roundOutcomeFromVerdict carries verdict/blocking/weightedTotal", () => {
    const o = roundOutcomeFromVerdict(4, verdict({ verdict: "pass", blocking: ["x", "y"], weightedTotal: 81 }));
    expect(o).toEqual({ round: 4, verdict: "pass", failedAssertions: 0, blockingCount: 2, weightedTotal: 81 });
  });
});
