import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Paths } from "../src/paths.ts";
import {
  appendLearning,
  capEntries,
  formatLearning,
  readRecords,
  selectLearnings,
  renderLearnings,
  memorySection,
  readMemory,
  hasLearning,
  MEMORY_SCHEMA_VERSION,
  type Learning,
  type MemoryCaps,
  type MemoryRecord,
} from "../src/memory.ts";

const V = MEMORY_SCHEMA_VERSION;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function mk(): { paths: Paths; md: string; jl: string } {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "memrec-"));
  dirs.push(d);
  fs.mkdirSync(path.join(d, ".sparra"));
  const paths = new Paths(d);
  return { paths, md: paths.memory, jl: paths.memoryRecords };
}
const rd = (f: string) => fs.readFileSync(f, "utf8");
const jsonl = (f: string) => rd(f).trim().split("\n").map((s) => JSON.parse(s) as MemoryRecord);
const det = (s: MemoryRecord[]) => s.map((r) => r.detail).join("|");

const SUMMARY = "> older learnings summarized — pivot:1 budget_exceeded:0 passed:2 failed:3 note:0 measure:0 (total 6)";
const LEGACY = `# Sparra memory\n\nx\n\n${SUMMARY}\n- [2026-07-01] item-001 · FAILED: legacy fail\n- [2026-07-02] item-002 · PASSED: legacy ok\n`;

describe("memory.jsonl — legacy migration", () => {
  it("imports legacy entries once with parsed date/item/kind/detail; the summary line is never a record", async () => {
    const { paths, md, jl } = mk();
    fs.writeFileSync(md, LEGACY);
    const first = await readRecords(paths);
    const second = await readRecords(paths);
    const lines = jsonl(jl);
    expect(lines).toHaveLength(2);
    expect(second.map((r) => r.id)).toEqual(first.map((r) => r.id));
    expect(lines.map((r) => [r.item, r.kind, r.detail, r.at])).toEqual([
      ["item-001", "failed", "legacy fail", "2026-07-01"],
      ["item-002", "passed", "legacy ok", "2026-07-02"],
    ]);
    expect(rd(jl)).not.toContain("summarized");
  });

  it("migration triggered FIRST by appendLearning: legacy entries + 1 new = no duplicates; summary preserved in memory.md", async () => {
    const { paths, md, jl } = mk();
    fs.writeFileSync(md, LEGACY);
    await appendLearning(paths, { item: "item-003", kind: "note", detail: "after migrate", at: "2026-07-03T00:00:00Z" });
    await appendLearning(paths, { item: "item-004", kind: "note", detail: "second", at: "2026-07-04T00:00:00Z" });
    expect(jsonl(jl).map((r) => r.detail)).toEqual(["legacy fail", "legacy ok", "after migrate", "second"]);
    expect(rd(md)).toContain(`${SUMMARY}\n- [2026-07-01] item-001 · FAILED: legacy fail`);
    expect(rd(md).endsWith("- [2026-07-04] item-004 · NOTE: second\n")).toBe(true);
  });

  it("contrast: no memory.md → no migration, a read creates nothing", async () => {
    const { paths, jl } = mk();
    expect(await readRecords(paths)).toEqual([]);
    expect(fs.existsSync(jl)).toBe(false);
  });

  it("contrast: an existing memory.jsonl is never re-imported from memory.md", async () => {
    const { paths, md, jl } = mk();
    fs.writeFileSync(jl, "");
    fs.writeFileSync(md, LEGACY);
    expect(await readRecords(paths)).toEqual([]);
  });

  it("parses an undated legacy line and a detail carrying the ' · ' separator", async () => {
    const { paths, md } = mk();
    fs.writeFileSync(md, "# Sparra memory\n\n- u1 · PASSED: run r · accepted · title (1 round, score 90)\n- junk line without kind\n");
    const recs = await readRecords(paths);
    expect(recs.map((r) => [r.item, r.kind, r.detail, r.at])).toEqual([["u1", "passed", "run r · accepted · title (1 round, score 90)", undefined]]);
  });
});

describe("memory.jsonl — schema", () => {
  it("records carry distinct, stable, non-empty ids and v === MEMORY_SCHEMA_VERSION (even for identical content)", async () => {
    const { paths } = mk();
    const l: Learning = { item: "item-1", kind: "note", detail: "same", at: "2026-07-01T00:00:00Z" };
    await appendLearning(paths, l);
    await appendLearning(paths, l);
    const a = await readRecords(paths);
    const b = await readRecords(paths);
    expect(a).toHaveLength(2);
    expect(a[0]!.id).not.toBe(a[1]!.id);
    expect(a.every((r) => typeof r.id === "string" && r.id.length > 0 && r.v === V)).toBe(true);
    expect(b.map((r) => r.id)).toEqual(a.map((r) => r.id));
  });

  it("round-trips paths/tags/provenance/supersedes deep-equal", async () => {
    const { paths } = mk();
    const provenance = { runId: "r9", round: 2, unitId: "u1", verdictPath: ".sparra/verdicts/x.md" };
    await appendLearning(paths, { item: "i", kind: "failed", detail: "rt", paths: ["src/a.ts"], tags: ["t1"], provenance, supersedes: ["abc"] });
    const [rt] = await readRecords(paths);
    expect([rt!.paths, rt!.tags, rt!.provenance, rt!.supersedes]).toEqual([["src/a.ts"], ["t1"], provenance, ["abc"]]);
  });

  it("skips malformed lines (bad JSON, missing id/item/detail, unsupported v, unknown kind) and never throws", async () => {
    const { paths, jl } = mk();
    await appendLearning(paths, { item: "ok", kind: "note", detail: "valid" });
    fs.appendFileSync(
      jl,
      "{not json\n" +
        [
          { v: V, item: "i", kind: "note", detail: "no id" },
          { id: "zz", v: 999, item: "i", kind: "note", detail: "future v" },
          { id: "yy", v: V, item: "i", kind: "note" },
          { id: "ww", v: V, kind: "note", detail: "no item" },
          { id: "kk", v: V, item: "i", kind: "bogus", detail: "bad kind" },
          { id: "", v: V, item: "i", kind: "note", detail: "empty id" },
        ]
          .map((o) => JSON.stringify(o))
          .join("\n") +
        "\n[1,2]\nnull\n"
    );
    const recs = await readRecords(paths);
    expect(recs.map((r) => r.detail)).toEqual(["valid"]);
  });

  it("skips a line whose PRESENT optional field is malformed; keeps full-valid and bare contrast records", async () => {
    const { paths, jl } = mk();
    const bad: [string, Record<string, unknown>][] = [
      ["o1", { paths: "bad" }],
      ["o2", { paths: [1] }],
      ["o3", { paths: ["/etc/x"] }],
      ["o4", { paths: ["a/../../x"] }],
      ["o4b", { paths: ["C:\\x"] }],
      ["o4c", { paths: [""] }],
      ["o5", { tags: "t" }],
      ["o6", { tags: [2] }],
      ["o7", { supersedes: [1] }],
      ["o8", { supersedes: "abc" }],
      ["o9", { provenance: "x" }],
      ["o9b", { provenance: [] }],
      ["o10", { provenance: { evil: "verdict text" } }],
      ["o11", { provenance: { round: "2" } }],
      ["o11b", { provenance: { round: -1 } }],
      ["o11c", { provenance: { round: 1.5 } }],
      ["o12", { provenance: { runId: 7 } }],
      ["o12b", { provenance: { unitId: "" } }],
      ["o13", { provenance: { verdictPath: "/abs/v.md" } }],
      ["o13b", { provenance: { verdictPath: "../out.md" } }],
      ["o14", { at: 5 }],
      ["o14b", { at: "" }],
    ];
    const good = [
      { id: "g1", v: V, item: "i", kind: "note", detail: "good-full", at: "2026-07-03T00:00:00Z", paths: ["src/a.ts", "src/b"], tags: ["x"], supersedes: ["zz"], provenance: { runId: "r", round: 0, unitId: "u", verdictPath: ".sparra/v.md" } },
      { id: "g2", v: V, item: "i", kind: "note", detail: "good-bare" },
    ];
    fs.writeFileSync(jl, bad.map(([id, x]) => JSON.stringify({ id, v: V, item: "i", kind: "note", detail: `bad-${id}`, ...x })).concat(good.map((o) => JSON.stringify(o))).join("\n") + "\n");
    const recs = await readRecords(paths);
    expect(recs.map((r) => r.detail)).toEqual(["good-full", "good-bare"]);
    expect(() => selectLearnings(recs, { item: "i", paths: ["src/a.ts"], tokenBudget: 1000 })).not.toThrow();
  });

  it("drops invalid metadata on WRITE so the learning itself is never lost to the read validator", async () => {
    const { paths } = mk();
    await appendLearning(paths, {
      item: "i",
      kind: "note",
      detail: "kept",
      paths: ["/abs/x.ts", "src/ok.ts", "../up.ts"],
      provenance: { runId: "r", verdictPath: "/abs/v.md" },
    });
    const [r] = await readRecords(paths);
    expect(r!.detail).toBe("kept");
    expect(r!.paths).toEqual(["src/ok.ts"]);
    expect(r!.provenance).toEqual({ runId: "r" });
  });

  it("never throws: an unreadable store reads as [] and an unwritable one still renders memory.md", async () => {
    const { paths, jl, md } = mk();
    fs.mkdirSync(jl); // a directory where the JSONL file should be
    await expect(appendLearning(paths, { item: "i", kind: "note", detail: "still rendered" })).resolves.toBeUndefined();
    await expect(readRecords(paths)).resolves.toEqual([]);
    expect(rd(md)).toContain("- i · NOTE: still rendered");
  });
});

describe("memory.md stays a byte-identical rendered view", () => {
  // The PRE-CHANGE appendLearning renderer, verbatim: the reference memory.md must keep matching.
  const OLD_HEADER = `# Sparra memory

Durable cross-run learnings — newest at the bottom. Auto-summarized when over capacity.
The autonomous roles read this at the start of each item so prior failures inform new work.
`;
  function oldAppend(text: string, l: Learning, caps: MemoryCaps): string {
    let summary: string | null = null;
    const entries: string[] = [];
    for (const ln of text.split("\n")) {
      if (ln.startsWith("> older learnings summarized —")) summary = ln;
      else if (ln.startsWith("- ")) entries.push(ln);
    }
    entries.push(formatLearning(l));
    const { keptEntries, summaryLine } = capEntries(entries, summary, caps);
    return `${OLD_HEADER}\n${[summaryLine, ...keptEntries].filter(Boolean).join("\n")}\n`;
  }

  it("matches the pre-change renderer for the same append sequence, including capEntries overflow into the summary", async () => {
    const { paths, md } = mk();
    const caps: MemoryCaps = { maxEntries: 5, maxChars: 600 };
    const kinds = ["failed", "pivot", "passed", "note", "budget_exceeded", "measure"] as const;
    let expected = "";
    for (let i = 0; i < 17; i++) {
      const l: Learning = {
        item: `item-${i}`,
        kind: kinds[i % kinds.length]!,
        detail: `learning ${i} ${"x".repeat(i * 3)}`,
        at: `2026-07-${String((i % 28) + 1).padStart(2, "0")}T00:00:00Z`,
        paths: ["src/a.ts"],
        provenance: { runId: "r", round: i },
      };
      await appendLearning(paths, l, caps);
      expected = oldAppend(expected, l, caps);
      expect(rd(md)).toBe(expected);
    }
    expect(rd(md)).toContain("> older learnings summarized —");
    // the record store keeps every learning, uncapped
    expect(await readRecords(paths)).toHaveLength(17);
    // the existing guards still read the rendered view (item-16 is kinds[16 % 6] = budget_exceeded)
    expect(await hasLearning(paths, "item-16", "pivot")).toBe(false);
    expect(await hasLearning(paths, "item-16", "budget_exceeded")).toBe(true);
  });
});

describe("selectLearnings — ranking, budget, supersedes", () => {
  const R: [string, string[], string, string][] = [
    ["item-e", ["src/build/pivot.ts"], "01", "E exact"],
    ["item-p", ["src/build/other.ts"], "02", "P prefix"],
    ["item-x", ["src/building/x.ts"], "03", "B boundary"],
    ["item-q", ["docs/z.md"], "04", "S same-item"],
    ["item-u", ["docs/y.md"], "05", "U unrelated"],
    ["item-r1", ["lib/a.ts"], "06", "R1 older"],
    ["item-r2", ["lib/b.ts"], "07", "R2 newer"],
  ];
  const REC = "R2 newer|R1 older|U unrelated|S same-item|B boundary|P prefix|E exact";
  const q = { item: "item-q", paths: ["src/build/pivot.ts", "src/build"], tokenBudget: 100000 };

  async function seed() {
    const ctx = mk();
    for (const [item, paths, dd, detail] of R) await appendLearning(ctx.paths, { item, kind: "note", detail, at: `2026-07-${dd}T00:00:00Z`, paths });
    return ctx;
  }

  it("ranks exact > dir-prefix > same item > recency; src/building gets no src/build prefix credit", async () => {
    const { paths } = await seed();
    const rr = await readRecords(paths);
    expect(det(selectLearnings(rr, q))).toBe("E exact|P prefix|S same-item|R2 newer|R1 older|U unrelated|B boundary");
    expect(det(selectLearnings(rr, { item: "item-zzz", paths: ["nowhere/q.ts"], tokenBudget: 100000 }))).toBe(REC);
    expect(det(selectLearnings(rr, { tokenBudget: 100000 }))).toBe(REC);
  });

  it("a record DIRECTORY path is prefix-credited by a query file under it (both directions)", async () => {
    const { paths } = mk();
    await appendLearning(paths, { item: "a", kind: "note", detail: "dir rec", at: "2026-07-01T00:00:00Z", paths: ["src/build"] });
    await appendLearning(paths, { item: "b", kind: "note", detail: "newer unrelated", at: "2026-07-09T00:00:00Z", paths: ["lib"] });
    const rr = await readRecords(paths);
    expect(det(selectLearnings(rr, { paths: ["src/build/pivot.ts"], tokenBudget: 1000 }))).toBe("dir rec|newer unrelated");
    expect(det(selectLearnings(rr, { paths: ["src/buildx.ts"], tokenBudget: 1000 }))).toBe("newer unrelated|dir rec");
  });

  it("budget: selection fits, starts with the top-ranked record, and is maximal", async () => {
    const { paths } = await seed();
    const rr = await readRecords(paths);
    const b = 25;
    const sb = selectLearnings(rr, { ...q, tokenBudget: b });
    expect(sb[0]!.detail).toBe("E exact");
    expect(Math.ceil(renderLearnings(sb).length / 4)).toBeLessThanOrEqual(b);
    for (const r of rr.filter((r) => !sb.some((s) => s.id === r.id))) {
      expect(Math.ceil(renderLearnings([...sb, r]).length / 4)).toBeGreaterThan(b);
    }
    expect(selectLearnings(rr, { ...q, tokenBudget: 0 })).toEqual([]);
  });

  it("old relevant records survive 30 newer fillers; an unrelated query gets the newest fillers", async () => {
    const { paths } = await seed();
    for (let i = 0; i < 30; i++) await appendLearning(paths, { item: `item-f${i}`, kind: "note", detail: `filler ${i}`, at: "2026-07-08T00:00:00Z", paths: ["src/other.ts"] });
    const rf = await readRecords(paths);
    const sf = selectLearnings(rf, { ...q, tokenBudget: 25 });
    expect(det(sf)).toContain("E exact");
    expect(det(sf)).toContain("P prefix");
    const sf2 = selectLearnings(rf, { item: "item-zzz", paths: ["nowhere/q.ts"], tokenBudget: 25 });
    expect(sf2.length).toBeGreaterThan(0);
    expect(sf2.every((r) => r.detail.startsWith("filler"))).toBe(true);
    // newest-appended first on an `at` tie
    expect(sf2[0]!.detail).toBe("filler 29");
  });

  it("a same-run passed supersedes exactly the same item's same-run failed/pivot/budget records", async () => {
    const { paths, md } = mk();
    const add = (item: string, kind: Learning["kind"], detail: string, at: string, runId: string) =>
      appendLearning(paths, { item, kind, detail, at, provenance: { runId, round: 1 } });
    await add("item-009", "failed", "same-run fail", "2026-07-01T00:00:00Z", "r1");
    await add("item-009", "pivot", "same-run pivot", "2026-07-01T01:00:00Z", "r1");
    await add("item-009", "budget_exceeded", "same-run budget", "2026-07-01T02:00:00Z", "r1");
    await add("item-009", "note", "same-run note", "2026-07-01T03:00:00Z", "r1");
    await add("item-009", "failed", "other-run fail", "2026-06-01T00:00:00Z", "r0");
    await add("item-010", "failed", "other-item fail", "2026-07-01T02:00:00Z", "r1");
    await add("item-009", "passed", "fixed", "2026-07-05T00:00:00Z", "r1");
    const sr = await readRecords(paths);
    const passed = sr.find((r) => r.detail === "fixed")!;
    const want = sr.filter((r) => ["same-run fail", "same-run pivot", "same-run budget"].includes(r.detail)).map((r) => r.id).sort();
    expect([...(passed.supersedes ?? [])].sort()).toEqual(want);
    const sel = det(selectLearnings(sr, { item: "item-009", tokenBudget: 100000 }));
    expect(sel).toContain("fixed");
    expect(sel).not.toMatch(/same-run (fail|pivot|budget)/);
    expect(sel).toContain("same-run note");
    expect(sel).toContain("other-run fail");
    expect(sel).toContain("other-item fail");
    // memory.md still shows every line, superseded ones included
    expect(rd(md)).toContain("- [2026-07-01] item-009 · FAILED: same-run fail");
    expect(rd(md)).toContain("- [2026-07-05] item-009 · PASSED: fixed");
  });

  it("contrast: a passed WITHOUT a runId, or with an explicit supersedes, auto-supersedes nothing extra", async () => {
    const { paths } = mk();
    await appendLearning(paths, { item: "i", kind: "failed", detail: "f", provenance: { runId: "r1" } });
    await appendLearning(paths, { item: "i", kind: "passed", detail: "p-no-run" });
    await appendLearning(paths, { item: "i", kind: "passed", detail: "p-explicit", provenance: { runId: "r1" }, supersedes: ["other"] });
    const sr = await readRecords(paths);
    expect(sr.find((r) => r.detail === "p-no-run")!.supersedes).toBeUndefined();
    expect(sr.find((r) => r.detail === "p-explicit")!.supersedes).toEqual(["other"]);
    expect(det(selectLearnings(sr, { tokenBudget: 1000 }))).toContain("|f");
  });

  it("renderLearnings renders memory.md lines oldest→newest; memorySection wraps it", () => {
    const recs: MemoryRecord[] = [
      { id: "b", v: V, item: "i2", kind: "passed", detail: "newer", at: "2026-07-02T00:00:00Z" },
      { id: "a", v: V, item: "i1", kind: "failed", detail: "older", at: "2026-07-01T00:00:00Z" },
    ];
    const text = renderLearnings(recs);
    expect(text).toBe("- [2026-07-01] i1 · FAILED: older\n- [2026-07-02] i2 · PASSED: newer");
    expect(memorySection(text)).toContain(text);
  });

  it("readMemory (the default 'recent' source) is unaffected by the record store", async () => {
    const { paths } = mk();
    await appendLearning(paths, { item: "i", kind: "note", detail: "x", at: "2026-07-01T00:00:00Z", paths: ["src/a.ts"] });
    expect(await readMemory(paths)).toBe("- [2026-07-01] i · NOTE: x");
  });
});
