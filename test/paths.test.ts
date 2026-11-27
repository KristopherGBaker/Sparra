import { describe, expect, it } from "vitest";
import path from "node:path";
import { Paths } from "../src/paths.ts";

describe("Paths docsDir", () => {
  const root = "/tmp/proj";

  it("keeps human-facing docs at the root by default", () => {
    const p = new Paths(root);
    expect(p.docsBase).toBe(root);
    expect(p.plan).toBe(path.join(root, "PLAN.md"));
    expect(p.changelog).toBe(path.join(root, "CHANGELOG.md"));
    expect(p.codebaseMap).toBe(path.join(root, "CODEBASE_MAP.md"));
    expect(p.holdout).toBe(path.join(root, "HOLDOUT.md"));
  });

  it("relocates the human-facing docs under docsDir when set", () => {
    const p = new Paths(root, "docs");
    expect(p.docsBase).toBe(path.join(root, "docs"));
    expect(p.plan).toBe(path.join(root, "docs", "PLAN.md"));
    expect(p.changelog).toBe(path.join(root, "docs", "CHANGELOG.md"));
    expect(p.codebaseMap).toBe(path.join(root, "docs", "CODEBASE_MAP.md"));
    expect(p.holdout).toBe(path.join(root, "docs", "HOLDOUT.md"));
  });

  it("sec-c: id-joining helpers throw for an unsafe id and return the same paths for safe ids", () => {
    const p = new Paths(root);
    const s = path.join(root, ".sparra");
    expect(p.contractFile("item-001")).toBe(path.join(s, "contracts", "item-001.contract.md"));
    expect(p.verdictFile("item-001", 2)).toBe(path.join(s, "verdicts", "item-001.r2.verdict.md"));
    expect(p.verdictFile("item-001", 2, "build-x")).toBe(path.join(s, "verdicts", "build-x", "item-001.r2.verdict.md"));
    expect(p.reviewFile("item-001", 3)).toBe(path.join(s, "reviews", "item-001.r3.review.md"));
    expect(p.stopReportFile("build-x", "item-001")).toBe(path.join(s, "reports", "build-x", "item-001.stop.md"));
    for (const bad of ["../../x", "a/b", "../../probe/x"]) {
      expect(() => p.contractFile(bad)).toThrow(/refusing a path outside/);
      expect(() => p.verdictFile(bad, 1)).toThrow(/refusing a path outside/);
      expect(() => p.verdictFile(bad, 1, "build-x")).toThrow(/refusing a path outside/);
      expect(() => p.reviewFile(bad, 1)).toThrow(/refusing a path outside/);
      expect(() => p.stopReportFile("build-x", bad)).toThrow(/refusing a path outside/);
    }
    // The run id is a segment too.
    expect(() => p.stopReportFile("../..", "item-001")).toThrow(/refusing a path outside/);
    expect(() => p.verdictFile("item-001", 1, "../x")).toThrow(/refusing a path outside/);
  });

  it("leaves .sparra machinery at the root regardless of docsDir", () => {
    const p = new Paths(root, "docs");
    expect(p.dir).toBe(path.join(root, ".sparra"));
    expect(p.config).toBe(path.join(root, ".sparra", "config.yaml"));
    expect(p.state).toBe(path.join(root, ".sparra", "state.json"));
  });
});
