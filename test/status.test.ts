import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cmdStatus } from "../src/phases/status.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";

function captureStdout() {
  // The logger is silenced under vitest; lift the gate via the documented escape hatch while capturing.
  const prior = process.env.SPARRA_LOG_IN_TESTS;
  process.env.SPARRA_LOG_IN_TESTS = "1";
  let buf = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    return true;
  });
  return {
    lines: () => buf,
    restore: () => {
      spy.mockRestore();
      if (prior === undefined) delete process.env.SPARRA_LOG_IN_TESTS;
      else process.env.SPARRA_LOG_IN_TESTS = prior;
    },
  };
}

async function makeCtx(): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-status-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  const store = StateStore.create(paths, "greenfield");
  store.data.phase = "build";
  return { ctx: { root: dir, paths, config: defaultConfig(), store }, dir };
}

describe("cmdStatus — blocked items", () => {
  it("renders a blocked item with the dependency that blocked it; a passed sibling is not marked blocked", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.store.data.build.items = {
      "item-001": { status: "passed", round: 1, pivots: 0, criterionFailStreak: {}, lastScore: 90 },
      "item-002": { status: "blocked", blockedBy: ["item-001"], round: 0, pivots: 0, criterionFailStreak: {} },
    };
    const out = captureStdout();
    try {
      cmdStatus(ctx);
    } finally {
      out.restore();
    }
    const lines = out.lines().split("\n");
    const blockedLine = lines.find((l) => l.includes("item-002"));
    const passedLine = lines.find((l) => l.includes("item-001") && !l.includes("item-002"));
    expect(blockedLine).toMatch(/item-002.*blocked.*item-001/);
    expect(passedLine).toBeDefined();
    expect(passedLine).not.toMatch(/blocked/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("names every blocking dependency", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.store.data.build.items = {
      "item-003": { status: "blocked", blockedBy: ["item-001", "item-002"], round: 0, pivots: 0, criterionFailStreak: {} },
    };
    const out = captureStdout();
    try {
      cmdStatus(ctx);
    } finally {
      out.restore();
    }
    expect(out.lines()).toMatch(/item-003 — blocked by item-001, item-002/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cmdStatus — stopped by run cap", () => {
  const runStopState = (ctx: Ctx) => {
    ctx.store.data.build.runId = "build-rc";
    ctx.store.data.build.items = {
      "item-001": { status: "passed", round: 1, pivots: 0, criterionFailStreak: {}, lastScore: 90 },
      "item-002": { status: "budget_exceeded", round: 1, pivots: 0, criterionFailStreak: {} },
      "item-003": { status: "pending", round: 0, pivots: 0, criterionFailStreak: {} },
    };
    const report = ctx.paths.runStopReportFile("build-rc");
    fs.mkdirSync(path.dirname(report), { recursive: true });
    fs.writeFileSync(report, "# Run stop report\n");
  };
  const render = (ctx: Ctx): string => {
    const out = captureStdout();
    try {
      cmdStatus(ctx);
    } finally {
      out.restore();
    }
    return out.lines();
  };

  it("names the cap, its value, the halted item, the untouched count and the run stop report", async () => {
    const { ctx, dir } = await makeCtx();
    runStopState(ctx);
    ctx.store.data.build.runStop = {
      cap: "build.maxWallClockMinutesPerRun",
      capValue: 60,
      haltedItem: "item-002",
      haltedItemStatus: "budget_exceeded",
      haltedAt: "evaluate",
      spentUsd: 0.1,
      elapsedMs: 61 * 60_000,
      at: "2026-10-04T00:00:00.000Z",
    };
    const out = render(ctx);
    expect(out).toContain("stopped by run cap");
    expect(out).toMatch(/stopped by run cap: build\.maxWallClockMinutesPerRun \(60\) — halted item-002; 1 item\(s\) untouched/);
    expect(out).toMatch(/run stop report: .*run\.stop\.md/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the same state WITHOUT runStop prints none of it", async () => {
    const { ctx, dir } = await makeCtx();
    runStopState(ctx); // the run.stop.md file exists on disk — only `runStop` gates the lines
    const out = render(ctx);
    expect(out).not.toContain("stopped by run cap");
    expect(out).not.toContain("build.maxWallClockMinutesPerRun");
    expect(out).not.toContain("run.stop.md");
    expect(out).toContain("item-002"); // the item list itself still renders
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
