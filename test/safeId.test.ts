import { describe, it, expect } from "vitest";
import path from "node:path";
import { assignSafeIds, containedJoin, isSafeId, SAFE_ID_MAX } from "../src/util/safeId.ts";

describe("isSafeId — single safe path segment, default-deny", () => {
  it("accepts ordinary ids", () => {
    for (const ok of ["item-001", "ok-1", "u1", "A", "9lives", "a.b", "a_b", "x".repeat(SAFE_ID_MAX)]) expect(isSafeId(ok)).toBe(true);
  });

  it.each([
    ["../../probe/x"], ["a/b"], ["a\\b"], [".."], ["."], [""], [".hidden"], ["-flag"], ["_x"], ["a..b"], ["a b"],
    ["/abs"], ["x".repeat(SAFE_ID_MAX + 1)], ["é"], ["a\0b"], ["item-001/"], ["~"],
  ])("rejects %j", (bad) => {
    expect(isSafeId(bad)).toBe(false);
  });

  it("rejects non-strings", () => {
    for (const bad of [42, null, undefined, {}, ["a"], true]) expect(isSafeId(bad)).toBe(false);
  });
});

describe("assignSafeIds — collision-free fallbacks + dependsOn remap", () => {
  it("keeps valid ids, replaces every unsafe one with an unused <prefix>-NNN, remaps dependsOn", () => {
    const entries = [
      { id: "../../probe/x" },
      { id: "a/b", dependsOn: ["../../probe/x"] },
      { id: ".." },
      { id: "." },
      { id: "" },
      { id: 42 },
      { id: "x".repeat(65) },
      { id: "ok-1", dependsOn: ["a/b", "item-001", 42, "."] },
      { id: "item-001", dependsOn: ["ok-1"] },
    ];
    const r = assignSafeIds(entries, "item");
    expect(r.ids[7]).toBe("ok-1");
    expect(r.ids[8]).toBe("item-001");
    // Position 1 would have been item-001 — taken by a valid id, so the fallback skips it.
    expect(r.ids[0]).not.toBe("item-001");
    expect(r.ids.slice(0, 7).every((id) => /^item-\d{3}$/.test(id))).toBe(true);
    expect(new Set(r.ids).size).toBe(r.ids.length);
    for (const id of r.ids) expect(isSafeId(id)).toBe(true);
    // dependsOn follows the remap (incl. a numeric raw id), valid refs untouched.
    expect(r.dependsOn[1]).toEqual([r.ids[0]]);
    expect(r.dependsOn[7]).toEqual([r.ids[1], "item-001", r.ids[5], r.ids[3]]);
    expect(r.dependsOn[8]).toEqual(["ok-1"]);
    expect(r.warnings).toHaveLength(7);
  });

  it("a reference that names no input id but equals a fresh fallback is dropped, never bound to it", () => {
    const r = assignSafeIds([{ id: "ok" }, { id: "../x", dependsOn: [] }, { id: "z", dependsOn: ["unit-002", "ghost"] }], "unit");
    expect(r.ids).toEqual(["ok", "unit-002", "z"]);
    expect(r.dependsOn[2]).toEqual(["ghost"]); // unknown → passed through for depGraph to report
    expect(r.warnings.some((w) => w.includes(`dropped dependency "unit-002"`))).toBe(true);
  });

  it("duplicate unsafe raw ids remap to the FIRST (depGraph's keep-first rule) and each gets its own fallback", () => {
    const r = assignSafeIds([{ id: ".." }, { id: ".." }, { id: "c", dependsOn: [".."] }], "item");
    expect(r.ids[0]).not.toBe(r.ids[1]);
    expect(r.dependsOn[2]).toEqual([r.ids[0]]);
  });

  it("an already-valid list is unchanged (no warnings)", () => {
    const r = assignSafeIds([{ id: "item-001", dependsOn: [] }, { id: "item-002", dependsOn: ["item-001"] }], "item");
    expect(r.ids).toEqual(["item-001", "item-002"]);
    expect(r.dependsOn).toEqual([[], ["item-001"]]);
    expect(r.warnings).toEqual([]);
  });
});

describe("containedJoin — defense in depth for id-joining path helpers", () => {
  const base = path.join(path.sep, "proj", ".sparra", "contracts");
  it("joins plain segments under base", () => {
    expect(containedJoin(base, "item-001.contract.md")).toBe(path.join(base, "item-001.contract.md"));
    expect(containedJoin(base, "run-1", "item-001", "attempts.jsonl")).toBe(path.join(base, "run-1", "item-001", "attempts.jsonl"));
  });
  it.each([["../../x.contract.md"], [".."], ["."], [""], ["a/b"], ["a\\b"], [path.join(path.sep, "etc", "passwd")]])("throws for %j", (seg) => {
    expect(() => containedJoin(base, seg)).toThrow(/refusing a path outside/);
  });
});
