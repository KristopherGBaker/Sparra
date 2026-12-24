import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reviewItem } from "../src/build/review.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

async function ctxFor(blockOn: "high" | "all" | "none"): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-review-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  const store = StateStore.create(paths, "greenfield");
  const config = defaultConfig();
  config.review.blockOn = blockOn;
  return { ctx: { root: dir, paths, config, store }, dir };
}

const item = { id: "item-001", title: "thing", summary: "", dependsOn: [], rationale: "" };

function fakeRun(resultText: string): (p: RunSessionParams) => Promise<RunResult> {
  return async () => ({
    ok: true, subtype: "success", resultText, sessionId: "r", costUsd: 0, tokens: 0,
    numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
  });
}

const FINDINGS =
  '```json\n{"findings":[' +
  '{"severity":"blocking","file":"App.swift","line":5,"issue":"committed API key","why":"secret leak","fix":"move to Keychain"},' +
  '{"severity":"advisory","file":"View.swift","issue":"duplicated layout","why":"maintainability"}' +
  '],"summary":"one blocker"}\n```';

async function review(blockOn: "high" | "all" | "none", text = FINDINGS) {
  const { ctx, dir } = await ctxFor(blockOn);
  const r = await reviewItem({
    ctx, item, contractText: "c", workspaceDir: dir, round: 1, traceDir: dir, traceSeq: 1,
    runSessionFn: fakeRun(text),
  });
  return { r, ctx, dir };
}

describe("reviewItem", () => {
  it("blockOn=high blocks only blocking-severity findings", async () => {
    const { r, dir } = await review("high");
    expect(r.findings).toHaveLength(2);
    expect(r.blocking).toHaveLength(1);
    expect(r.blocking[0]).toMatch(/App\.swift:5/);
    expect(r.advisory).toHaveLength(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("blockOn=all blocks advisory findings too", async () => {
    const { r, dir } = await review("all");
    expect(r.blocking).toHaveLength(2);
    expect(r.advisory).toHaveLength(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("blockOn=none never blocks (advisory-only)", async () => {
    const { r, dir } = await review("none");
    expect(r.blocking).toHaveLength(0);
    expect(r.advisory).toHaveLength(2);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("clean code → no findings, nothing blocks", async () => {
    const { r, dir } = await review("high", '```json\n{"findings":[],"summary":"clean"}\n```');
    expect(r.findings).toHaveLength(0);
    expect(r.blocking).toHaveLength(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("writes a review file", async () => {
    const { ctx, dir } = await review("high");
    expect(fs.existsSync(ctx.paths.reviewFile("item-001", 1))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("reviewItem — security precondition (fs-prompts)", () => {
  const withPre = (pre: unknown) =>
    '```json\n{"findings":[' +
    JSON.stringify({ severity: "advisory", file: "Server.swift", line: 9, issue: "token-gated admin route", why: "needs bearer", precondition: pre }) +
    "," +
    '{"severity":"blocking","file":"App.swift","line":5,"issue":"committed API key","why":"secret leak"}' +
    '],"summary":"s"}\n```';

  it("carries a string precondition into findings, the rendered line and the review file", async () => {
    const { r, ctx, dir } = await review("high", withPre("authenticated"));
    expect(r.findings).toHaveLength(2);
    expect(r.findings[0]!.precondition).toBe("authenticated");
    expect(r.findings[1]!.precondition).toBeUndefined();
    expect(r.advisory).toHaveLength(1);
    expect(r.advisory[0]).toContain("precondition: authenticated");
    expect(r.blocking).toHaveLength(1);
    expect(r.blocking[0]).not.toMatch(/precondition/);
    const file = fs.readFileSync(ctx.paths.reviewFile("item-001", 1), "utf8");
    expect(file).toMatch(/## Advisory\n- Server\.swift:9 — token-gated admin route \(precondition: authenticated\)/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("blockOn=all renders the precondition on the blocking line the generator feedback is built from", async () => {
    const { r, dir } = await review("all", withPre("operator config"));
    expect(r.blocking).toHaveLength(2);
    expect(r.blocking[0]).toContain("precondition: operator config");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("trims a padded precondition", async () => {
    const { r, dir } = await review("high", withPre("  local access  "));
    expect(r.findings[0]!.precondition).toBe("local access");
    expect(r.advisory[0]).toContain("(precondition: local access)");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const junk of [42, "", "   ", null, { kind: "none" }]) {
    it(`strips a junk precondition (${JSON.stringify(junk)}) without dropping the finding`, async () => {
      const { r, ctx, dir } = await review("high", withPre(junk));
      expect(r.findings).toHaveLength(2);
      expect(r.findings[0]!.precondition).toBeUndefined();
      expect("precondition" in r.findings[0]!).toBe(false);
      expect(r.advisory).toHaveLength(1);
      expect(r.blocking).toHaveLength(1);
      expect(r.advisory[0]).not.toMatch(/precondition/);
      expect(fs.readFileSync(ctx.paths.reviewFile("item-001", 1), "utf8").split("<details>")[0]).not.toMatch(/precondition/);
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }

  it("findings without precondition (the legacy shape) render unchanged under every blockOn", async () => {
    const expected = { high: [1, 1], all: [2, 0], none: [0, 2] } as const;
    for (const blockOn of ["high", "all", "none"] as const) {
      const { r, dir } = await review(blockOn);
      expect(r.findings.every((f) => f.precondition === undefined)).toBe(true);
      expect([r.blocking.length, r.advisory.length]).toEqual(expected[blockOn]);
      for (const line of [...r.blocking, ...r.advisory]) expect(line).not.toMatch(/precondition/);
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const { r, dir } = await review("high");
    expect(r.blocking[0]).toBe("App.swift:5 — committed API key → move to Keychain");
    expect(r.advisory[0]).toBe("View.swift — duplicated layout");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("reviewItem — precondition on any finding (rr-prompts)", () => {
  const out = (findings: object[]) => "```json\n" + JSON.stringify({ findings, summary: "s" }) + "\n```";
  const race = { severity: "advisory", file: "Cache.ts", line: 40, issue: "stale read between check and set", why: "lost update", fix: "use a lock", precondition: "only under a narrow race" };

  it("keeps a non-security finding's precondition and renders it on the line and in the review file", async () => {
    const { r, ctx, dir } = await review("high", out([race]));
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]!.precondition).toBe("only under a narrow race");
    expect(r.advisory[0]).toBe("Cache.ts:40 — stale read between check and set (precondition: only under a narrow race) → use a lock");
    expect(fs.readFileSync(ctx.paths.reviewFile("item-001", 1), "utf8")).toContain("(precondition: only under a narrow race)");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a legacy finding with no precondition and one with a junk value both parse and are kept", async () => {
    const legacy = { severity: "blocking", file: "Store.ts", line: 3, issue: "swallowed write error", why: "data loss" };
    const junk = { ...race, file: "Queue.ts", precondition: ["not", "a", "string"] };
    const { r, dir } = await review("high", out([legacy, junk]));
    expect(r.findings).toHaveLength(2);
    expect(r.findings.every((f) => !("precondition" in f))).toBe(true);
    expect(r.blocking).toEqual(["Store.ts:3 — swallowed write error"]);
    expect(r.advisory).toEqual(["Queue.ts:40 — stale read between check and set → use a lock"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
