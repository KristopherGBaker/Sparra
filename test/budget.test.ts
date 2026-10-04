import { describe, it, expect } from "vitest";
import { budgetExceeded, tokensExceeded, remainingBudget, runBudgetExceeded, wallClockExceeded, runSpendUsd } from "../src/build/budget.ts";

describe("runBudgetExceeded (build.maxBudgetUsdPerRun)", () => {
  it("trips at the >= boundary, not below it", () => {
    expect(runBudgetExceeded(1, 1)).toBe(true);
    expect(runBudgetExceeded(1, 1.5)).toBe(true);
    expect(runBudgetExceeded(1, 0.99)).toBe(false);
  });
  it("a 0 or negative cap is off", () => {
    expect(runBudgetExceeded(0, 999)).toBe(false);
    expect(runBudgetExceeded(-1, 999)).toBe(false);
  });
  it("a non-finite spend never trips", () => {
    expect(runBudgetExceeded(1, NaN)).toBe(false);
    expect(runBudgetExceeded(1, Infinity)).toBe(false);
    expect(runBudgetExceeded(1, -Infinity)).toBe(false);
  });
});

describe("wallClockExceeded (build.maxWallClockMinutesPer{Item,Run})", () => {
  it("trips at exactly cap minutes, not one ms earlier", () => {
    expect(wallClockExceeded(60, 3_600_000)).toBe(true);
    expect(wallClockExceeded(60, 3_599_999)).toBe(false);
  });
  it("a 0 or negative cap is off", () => {
    expect(wallClockExceeded(0, 1e12)).toBe(false);
    expect(wallClockExceeded(-5, 1e12)).toBe(false);
  });
  it("a non-finite elapsed never trips", () => {
    expect(wallClockExceeded(60, NaN)).toBe(false);
    expect(wallClockExceeded(60, Infinity)).toBe(false);
    expect(wallClockExceeded(60, -Infinity)).toBe(false);
  });
});

describe("runSpendUsd", () => {
  it("sums persisted item costs, dropping missing and non-finite entries", () => {
    expect(runSpendUsd([{ costUsd: 0.5 }, { costUsd: NaN }, { costUsd: Infinity }, { costUsd: -Infinity }, {}])).toBe(0.5);
    expect(runSpendUsd([{ costUsd: 0.25 }, { costUsd: 0.5 }])).toBeCloseTo(0.75, 10);
    expect(runSpendUsd([])).toBe(0);
  });
});

describe("budgetExceeded", () => {
  it("is false when the cap is 0 (unlimited) regardless of spend", () => {
    expect(budgetExceeded(0, 1000)).toBe(false);
    expect(budgetExceeded(-1, 1000)).toBe(false);
  });
  it("is false when spend is below the cap", () => {
    expect(budgetExceeded(5, 4.99)).toBe(false);
  });
  it("is true when spend reaches or passes the cap", () => {
    expect(budgetExceeded(5, 5)).toBe(true);
    expect(budgetExceeded(5, 6)).toBe(true);
  });
});

describe("tokensExceeded", () => {
  it("is false when the cap is 0 (unlimited)", () => {
    expect(tokensExceeded(0, 10_000_000)).toBe(false);
  });
  it("is false below the cap and true at/above it", () => {
    expect(tokensExceeded(1000, 999)).toBe(false);
    expect(tokensExceeded(1000, 1000)).toBe(true);
    expect(tokensExceeded(1000, 5000)).toBe(true);
  });
});

describe("remainingBudget", () => {
  it("returns 0 when there is no cap (0 = unlimited)", () => {
    expect(remainingBudget(0, 3)).toBe(0);
  });
  it("returns the remainder under a cap", () => {
    expect(remainingBudget(5, 2)).toBe(3);
  });
  it("never goes negative", () => {
    expect(remainingBudget(5, 9)).toBe(0);
  });
});
