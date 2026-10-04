import { describe, it, expect } from "vitest";
import { validateDepGraph, readiness, type DepNode } from "../src/build/depGraph.ts";

const n = (id: string, ...dependsOn: string[]): DepNode => ({ id, dependsOn });

/** Every sanitized edge must already exist in the input (no invented edges, no invented ids). */
function expectSubsetOfInput(input: DepNode[], out: DepNode[]): void {
  const inputIds = new Set(input.map((i) => i.id));
  for (const it of out) {
    expect(inputIds.has(it.id)).toBe(true);
    const original = input.find((i) => i.id === it.id)!;
    for (const d of it.dependsOn) expect(original.dependsOn).toContain(d);
  }
}

/** `order` must put every dependency before its dependent. */
function expectTopological(r: { items: DepNode[]; order: string[] }): void {
  const pos = new Map(r.order.map((id, i) => [id, i] as const));
  expect(r.order.length).toBe(r.items.length);
  for (const it of r.items) for (const d of it.dependsOn) expect(pos.get(d)!).toBeLessThan(pos.get(it.id)!);
}

describe("validateDepGraph — cycles", () => {
  it("cycle of length 1 (self-dependency) is reported as a self-dep and dropped, not as a cycle", () => {
    const r = validateDepGraph([n("a", "a"), n("b", "a")]);
    expect(r.selfDeps).toEqual(["a"]);
    expect(r.cycles).toEqual([]);
    expect(r.items[0]!.dependsOn).toEqual([]);
    expect(r.items[1]!.dependsOn).toEqual(["a"]);
    expect(r.order).toEqual(["a", "b"]);
    expect(r.warnings.some((w) => /a depends on itself/.test(w))).toBe(true);
  });

  it("cycle of length 2 removes the earlier→later edge", () => {
    const r = validateDepGraph([n("a", "b"), n("b", "a")]);
    expect(r.cycles).toEqual([{ ids: ["a", "b"], removedEdge: { from: "a", to: "b" } }]);
    expect(r.items.map((i) => i.dependsOn)).toEqual([[], ["a"]]);
    expect(r.order).toEqual(["a", "b"]);
    expect(r.warnings.some((w) => w.includes("a → b"))).toBe(true);
  });

  it("cycle of length 3 (probe 3.a): exact order + removed edge", () => {
    const r = validateDepGraph([n("a", "b"), n("b", "c"), n("c", "a")]);
    expect(JSON.stringify({ order: r.order, cycles: r.cycles.map((c) => c.removedEdge) })).toBe(
      '{"order":["a","c","b"],"cycles":[{"from":"a","to":"b"}]}'
    );
    expect(r.cycles[0]!.ids).toEqual(["a", "b", "c"]);
    expectTopological(r);
  });

  it("cycle of length 4 inside a larger graph is broken; the acyclic part is untouched", () => {
    const input = [n("x"), n("a", "x", "d"), n("b", "a"), n("c", "b"), n("d", "c"), n("y", "d")];
    const r = validateDepGraph(input);
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0]!.removedEdge).toEqual({ from: "a", to: "d" });
    expect(r.cycles[0]!.ids).toEqual(["a", "d", "c", "b"]);
    expect(r.items.find((i) => i.id === "a")!.dependsOn).toEqual(["x"]);
    expect(r.items.find((i) => i.id === "y")!.dependsOn).toEqual(["d"]);
    expectTopological(r);
    expectSubsetOfInput(input, r.items);
  });

  it("two independent cycles are each broken with one edge removed", () => {
    const r = validateDepGraph([n("a", "b"), n("b", "a"), n("c", "d"), n("d", "c")]);
    expect(r.cycles.map((c) => c.removedEdge)).toEqual([
      { from: "a", to: "b" },
      { from: "c", to: "d" },
    ]);
    expectTopological(r);
  });

  it("is deterministic: identical input yields identical removed edges and order", () => {
    const mk = () => [n("a", "c"), n("b", "a"), n("c", "b"), n("d", "c", "a")];
    const r1 = validateDepGraph(mk());
    const r2 = validateDepGraph(mk());
    expect(r1.cycles).toEqual(r2.cycles);
    expect(r1.order).toEqual(r2.order);
    expect(r1.cycles.map((c) => c.removedEdge)).toEqual([{ from: "a", to: "c" }]);
  });
});

describe("validateDepGraph — sanitization", () => {
  it("probe 3.b: unknown / self / duplicate", () => {
    const r = validateDepGraph([n("a", "a", "zzz"), n("b"), n("b", "a")]);
    expect(
      JSON.stringify({ ids: r.items.map((i) => i.id), a: r.items[0]!.dependsOn, self: r.selfDeps, unk: r.unknown, dup: r.duplicateIds, w: r.warnings.length })
    ).toBe('{"ids":["a","b"],"a":[],"self":["a"],"unk":[{"id":"a","dep":"zzz"}],"dup":["b"],"w":3}');
  });

  it("unknown dependency is dropped and named in a warning", () => {
    const r = validateDepGraph([n("a"), n("b", "a", "ghost")]);
    expect(r.unknown).toEqual([{ id: "b", dep: "ghost" }]);
    expect(r.items[1]!.dependsOn).toEqual(["a"]);
    expect(r.warnings.some((w) => w.includes("b") && w.includes("ghost"))).toBe(true);
  });

  it("duplicate id keeps the FIRST occurrence (its edges), drops later ones", () => {
    const r = validateDepGraph([n("a"), n("b", "a"), n("b"), n("c", "b")]);
    expect(r.items.map((i) => i.id)).toEqual(["a", "b", "c"]);
    expect(r.items[1]!.dependsOn).toEqual(["a"]);
    expect(r.duplicateIds).toEqual(["b"]);
    expect(r.warnings.some((w) => w.includes('"b"'))).toBe(true);
  });

  it("never invents ids or edges (dependsOn ⊆ input dependsOn per item)", () => {
    const input = [n("a", "c", "nope"), n("b", "b", "a"), n("c", "b"), n("a", "b"), n("d", "a", "c", "c")];
    const r = validateDepGraph(input);
    expectSubsetOfInput(input, r.items);
    expectTopological(r);
    expect(r.items.find((i) => i.id === "d")!.dependsOn).toEqual(["a", "c"]); // repeated edge collapsed
  });

  it("tolerates a non-array dependsOn (hand-edited items.json)", () => {
    const r = validateDepGraph([{ id: "a", dependsOn: "b" as unknown as string[] }, n("b")]);
    expect(r.items[0]!.dependsOn).toEqual([]);
    expect(r.order).toEqual(["a", "b"]);
  });

  it("preserves the other fields of each item", () => {
    const r = validateDepGraph([{ id: "a", dependsOn: ["zz"], title: "T" }]);
    expect(r.items[0]).toEqual({ id: "a", dependsOn: [], title: "T" });
  });

  it("clamp interaction: an edge to an item dropped from the list is reported as unknown, never kept", () => {
    const full = [n("a"), n("b", "a"), n("c", "d"), n("d")];
    const r = validateDepGraph(full.slice(0, 3));
    expect(r.unknown).toEqual([{ id: "c", dep: "d" }]);
    expect(r.items[2]!.dependsOn).toEqual([]);
  });
});

describe("validateDepGraph — stable order", () => {
  it("an acyclic input already in dependency order comes back in input order", () => {
    const input = [n("a"), n("b", "a"), n("c"), n("d", "b", "c"), n("e")];
    expect(validateDepGraph(input).order).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("probe 3.d: diamond ties resolve by input index", () => {
    const r = validateDepGraph([n("d", "b", "c"), n("c", "a"), n("b", "a"), n("a")]);
    expect(r.order.join(",")).toBe("a,c,b,d");
  });

  it("a dependency listed later is hoisted ahead of its dependent", () => {
    expect(validateDepGraph([n("item-001", "item-002"), n("item-002")]).order).toEqual(["item-002", "item-001"]);
  });
});

describe("readiness", () => {
  const items = [n("a"), n("b", "a"), n("c", "b"), n("d", "a")];

  it("probe 3.c: a failed dep blocks transitively, blockedBy names direct deps", () => {
    const st: Record<string, string> = { a: "failed", b: "pending", c: "pending", d: "pending" };
    expect(JSON.stringify(readiness(items, (id) => st[id]))).toBe(
      '{"ready":[],"blocked":[{"id":"b","blockedBy":["a"]},{"id":"c","blockedBy":["b"]},{"id":"d","blockedBy":["a"]}]}'
    );
  });

  it("probe 3.c: a passed dep readies its direct dependents only", () => {
    const st: Record<string, string> = { a: "passed", b: "pending", c: "pending", d: "pending" };
    expect(JSON.stringify(readiness(items, (id) => st[id]))).toBe('{"ready":["b","d"],"blocked":[]}');
  });

  it("budget_exceeded dep blocks its dependent", () => {
    expect(readiness([n("a"), n("b", "a")], (id) => (id === "a" ? "budget_exceeded" : undefined)).blocked).toEqual([{ id: "b", blockedBy: ["a"] }]);
  });

  it("abandoned dep blocks its dependent", () => {
    expect(readiness([n("a"), n("b", "a")], (id) => (id === "a" ? "abandoned" : undefined)).blocked).toEqual([{ id: "b", blockedBy: ["a"] }]);
  });

  it("a dep whose stored status is blocked blocks its dependent", () => {
    expect(readiness([n("a"), n("b", "a")], (id) => (id === "a" ? "blocked" : undefined)).blocked).toEqual([{ id: "b", blockedBy: ["a"] }]);
  });

  it("a pending (or in-flight) dep yields neither ready nor blocked", () => {
    for (const s of ["pending", "contracting", "building", undefined]) {
      const r = readiness([n("a"), n("b", "a")], (id) => (id === "a" ? s : undefined));
      expect(r.ready).not.toContain("b");
      expect(r.blocked).toEqual([]);
    }
  });

  it("a stored-blocked item whose deps now all passed is ready again", () => {
    const st: Record<string, string> = { a: "passed", b: "blocked" };
    expect(readiness([n("a"), n("b", "a")], (id) => st[id])).toEqual({ ready: ["b"], blocked: [] });
  });

  it("passed items are never reported blocked; a terminal-failed item is not ready", () => {
    const st: Record<string, string> = { a: "failed", b: "passed", c: "failed" };
    const r = readiness([n("a"), n("b", "a"), n("c")], (id) => st[id]);
    expect(r.blocked).toEqual([]);
    expect(r.ready).toEqual([]);
  });

  it("blockedBy lists only the non-passing direct deps (passed siblings omitted)", () => {
    const st: Record<string, string> = { a: "passed", b: "failed" };
    expect(readiness([n("a"), n("b"), n("c", "a", "b")], (id) => st[id]).blocked).toEqual([{ id: "c", blockedBy: ["b"] }]);
  });
});
