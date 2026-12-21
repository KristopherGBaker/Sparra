import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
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

  it("evidence helpers resolve under .sparra/evidence/ and refuse an unsafe id", () => {
    const p = new Paths(root);
    const ev = path.join(root, ".sparra", "evidence");
    expect(p.evidence).toBe(ev);
    expect(p.evidenceFile("item-001", 2)).toBe(path.join(ev, "item-001.r2.evidence.json"));
    expect(p.evidenceFile("item-001", 2, "build-x")).toBe(path.join(ev, "build-x", "item-001.r2.evidence.json"));
    expect(p.roleRunEvidenceFile("evaluator", "20261216-ab12cd34")).toBe(path.join(ev, "role-run-evaluator-20261216-ab12cd34.evidence.json"));
    for (const bad of ["../x", "a/b"]) {
      expect(() => p.evidenceFile(bad, 1)).toThrow(/refusing a path outside/);
      expect(() => p.evidenceFile(bad, 1, "build-x")).toThrow(/refusing a path outside/);
      expect(() => p.evidenceFile("item-001", 1, bad)).toThrow(/refusing a path outside/);
      expect(() => p.roleRunEvidenceFile("evaluator", bad)).toThrow(/refusing a path outside/);
      expect(() => p.roleRunEvidenceFile(bad, "tok")).toThrow(/refusing a path outside/);
    }
  });

  it("ensureScaffold creates the .sparra/evidence/ dir", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-paths-"));
    const p = new Paths(dir);
    await p.ensureScaffold();
    expect(fs.statSync(p.evidence).isDirectory()).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("leaves .sparra machinery at the root regardless of docsDir", () => {
    const p = new Paths(root, "docs");
    expect(p.dir).toBe(path.join(root, ".sparra"));
    expect(p.config).toBe(path.join(root, ".sparra", "config.yaml"));
    expect(p.state).toBe(path.join(root, ".sparra", "state.json"));
  });
});

describe("Paths — role-run reviews and generator reports (fs-plumbing)", () => {
  it("ensureScaffold creates gen-reports/; the file helpers are contained under reviews/ and gen-reports/", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-paths-genrep-"));
    const p = new Paths(root);
    await p.ensureScaffold();
    expect(fs.statSync(p.generatorReports).isDirectory()).toBe(true);
    expect(p.generatorReports).toBe(path.join(root, ".sparra", "gen-reports"));
    expect(p.roleRunReviewFile("reviewer", "t1")).toBe(path.join(root, ".sparra", "reviews", "role-run-reviewer-t1.review.md"));
    expect(p.roleRunGeneratorReportFile("generator", "t1")).toBe(path.join(root, ".sparra", "gen-reports", "role-run-generator-t1.report.md"));
    expect(() => p.roleRunReviewFile("reviewer", "../../escape")).toThrow();
    expect(() => p.roleRunGeneratorReportFile("generator", "../x")).toThrow();
    fs.rmSync(root, { recursive: true, force: true });
  });
});
