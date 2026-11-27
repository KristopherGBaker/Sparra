import { describe, it, expect } from "vitest";
import { assertionKey, assertionKeySet, normalizeAssertionId, normalizeUnrunIds, verdictAssertionIds } from "../src/build/assertionId.ts";
import { diffClaims } from "../src/build/claims.ts";
import type { AssertionId } from "../src/build/types.ts";

describe("normalizeAssertionId", () => {
  it("integers and integer-literal strings → number", () => {
    expect(normalizeAssertionId(7)).toBe(7);
    expect(normalizeAssertionId("7")).toBe(7);
    expect(normalizeAssertionId(" 7 ")).toBe(7);
  });

  it("integer literals within the safe range → number; beyond it stay strings (no precision loss)", () => {
    expect(normalizeAssertionId("9007199254740991")).toBe(9007199254740991);
    expect(normalizeAssertionId(" 9007199254740991 ")).toBe(9007199254740991);
    expect(normalizeAssertionId("9007199254740992")).toBe("9007199254740992");
    expect(normalizeAssertionId("9007199254740993")).toBe("9007199254740993");
    expect(normalizeAssertionId(" 9007199254740993 ")).toBe("9007199254740993");
    expect(normalizeAssertionId("-9007199254740993")).toBe("-9007199254740993");
  });

  it("short safe labels are kept; long / spaced / colon / punctuated ids fall back to the position (sec-b)", () => {
    for (const ok of ["6b", "H4", "A-12", "R2.1", "x".repeat(32)]) expect(normalizeAssertionId(ok, 9)).toBe(ok);
    for (const bad of ["x".repeat(33), "has space", "a:b", "H4 :: The export must", "#1", "a/b", "é1"]) {
      expect(normalizeAssertionId(bad, 9)).toBe(9);
      expect(normalizeAssertionId(bad)).toBe(0); // no position known → the historical unusable id
    }
    expect(normalizeAssertionId(3, 9)).toBe(3); // integers are never replaced
  });

  it("verdictAssertionIds: positional fallback per assertion, and un-run refs resolve to the same id", () => {
    const { ids, resolve } = verdictAssertionIds([1, "6b", "bad id: secret text", undefined]);
    expect(ids).toEqual([1, "6b", 3, 0]);
    expect(resolve("bad id: secret text")).toBe(3);
    expect(resolve(" bad id: secret text ")).toBe(3);
    expect(resolve("6b")).toBe("6b");
    expect(resolve("other unsafe ref")).toBe(0);
    expect(normalizeUnrunIds(["bad id: secret text", "6b", "other unsafe ref"], resolve)).toEqual([3, "6b"]);
  });

  it("a fallback never collides with a kept id or another fallback (index when free, else the next unused integer)", () => {
    const keys = (ids: AssertionId[]) => ids.map(assertionKey);
    const distinct = (ids: AssertionId[]) => expect(assertionKeySet(ids).size).toBe(ids.length);

    const a = verdictAssertionIds([1, "bad id", 2]).ids;
    expect(a).toEqual([1, 3, 2]);
    distinct(a);

    const b = verdictAssertionIds(["2", "bad id"]).ids;
    expect(b).toEqual([2, 3]); // "2" normalizes to 2, so index 2 is taken
    distinct(b);

    const c = verdictAssertionIds(["x y", 2, "a:b", 3, "z".repeat(33), "6b", "q r"]).ids;
    expect(c).toEqual([1, 2, 4, 3, 5, "6b", 7]);
    distinct(c);

    const d = verdictAssertionIds(["p q", "r s", 1, 2]).ids; // both indices taken by kept ids
    expect(d).toEqual([3, 4, 1, 2]);
    distinct(d);
    expect(keys(d)).toEqual(["3", "4", "1", "2"]);

    // Deterministic: the same verdict always yields the same ids.
    expect(verdictAssertionIds([1, "bad id", 2]).ids).toEqual(a);
    // Un-run refs resolve to the collision-free fallback.
    const { resolve } = verdictAssertionIds([1, "bad id", 2]);
    expect(normalizeUnrunIds(["bad id"], resolve)).toEqual([3]);
  });

  it("other non-empty strings → trimmed string", () => {
    expect(normalizeAssertionId("6b")).toBe("6b");
    expect(normalizeAssertionId(" H4 ")).toBe("H4");
    expect(normalizeAssertionId("A6")).toBe("A6");
    expect(normalizeAssertionId("1.5")).toBe("1.5");
  });

  it("missing / unusable → 0", () => {
    for (const bad of [undefined, null, "", "  ", NaN, 2.5, {}, [], true, Infinity]) {
      expect(normalizeAssertionId(bad)).toBe(0);
    }
  });
});

describe("assertionKey / assertionKeySet", () => {
  it("key is String(id); 7 and \"7\" normalize to the same key", () => {
    expect(assertionKey(7)).toBe("7");
    expect(assertionKey("6b")).toBe("6b");
    expect(assertionKey(normalizeAssertionId("7"))).toBe(assertionKey(normalizeAssertionId(7)));
  });

  it("keySet compares mixed forms by key", () => {
    const set = assertionKeySet(["7", "H4"]);
    expect(set.has(assertionKey(7))).toBe(true);
    expect(set.has(assertionKey("H4"))).toBe(true);
    expect(set.has("6b")).toBe(false);
    expect(assertionKeySet(undefined).size).toBe(0);
  });
});

describe("normalizeUnrunIds", () => {
  it("keeps positive ints + string ids, dedupes by key, drops 0/negative/empty/non-arrays", () => {
    expect(normalizeUnrunIds(["H4", 3, "3", "H4", 0, -2, "", "  ", null, "6b"])).toEqual(["H4", 3, "6b"]);
    expect(normalizeUnrunIds(undefined)).toEqual([]);
    expect(normalizeUnrunIds("H4")).toEqual([]);
  });
});

describe("diffClaims — string ids", () => {
  const assertions = [
    { id: 7, pass: true, evidence: "" },
    { id: "6b", pass: false, evidence: "" },
  ];

  it("detects a \"6b\" claimed pass vs graded fail", () => {
    expect(diffClaims([{ id: "6b", claim: "pass" }], assertions)).toEqual({ count: 1, ids: ["6b"] });
  });

  it("matches a claim id \"7\" to verdict id 7", () => {
    expect(diffClaims([{ id: "7", claim: "fail" }], assertions)).toEqual({ count: 1, ids: [7] });
    expect(diffClaims([{ id: "7", claim: "pass" }], assertions)).toEqual({ count: 0, ids: [] });
  });

  it("dedupes by key and skips claims without a usable id or matching assertion", () => {
    const out = diffClaims(
      [
        { id: "6b", claim: "pass" },
        { id: "6b ", claim: "pass" },
        { id: "zz", claim: "pass" },
        { id: undefined as unknown as string, claim: "pass" },
      ],
      assertions,
    );
    expect(out).toEqual({ count: 1, ids: ["6b"] });
  });
});
