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
