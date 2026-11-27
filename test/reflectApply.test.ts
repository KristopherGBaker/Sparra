import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import { seedPrompts } from "../src/prompts.ts";
import { applyReflection, cmdReflect } from "../src/phases/reflect.ts";
import type { Ctx } from "../src/context.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

/**
 * sec-b holdout wall: `reflect --apply` copies candidate prompts into the live role prompt files a
 * forbid role's SYSTEM prompt is loaded from, and the reflector may have read holdout-bearing
 * evaluator traces. A holdout-bearing forbid-role candidate is refused; SUMMARY.md is redacted.
 * Dummy holdout text in a temp dir only — never a real project holdout.
 */

const L = "The export must produce a byte-identical copy of the original file.";
const savedHome = process.env.SPARRA_HOME;

afterEach(() => {
  if (savedHome === undefined) delete process.env.SPARRA_HOME;
  else process.env.SPARRA_HOME = savedHome;
});

async function ctxFor(): Promise<{ ctx: Ctx; dir: string; home: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-reflect-apply-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-home-"));
  process.env.SPARRA_HOME = home;
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  await seedPrompts(paths);
  fs.writeFileSync(paths.holdout, `# Holdout\n\n- ${L}\n`);
  const store = StateStore.create(paths, "existing");
  store.data.autoSupported = false;
  return { ctx: { root: dir, paths, config: defaultConfig(), store }, dir, home };
}

function cleanup(...dirs: string[]) {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
}

function seedReflection(ctx: Ctx, stamp: string, candidates: Record<string, string>): string {
  const outDir = path.join(ctx.paths.reflect, stamp);
  const candDir = path.join(outDir, "candidates");
  fs.mkdirSync(candDir, { recursive: true });
  for (const [role, body] of Object.entries(candidates)) fs.writeFileSync(path.join(candDir, `${role}.md`), body);
  return outDir;
}

async function applyError(ctx: Ctx): Promise<string> {
  try {
    await applyReflection(ctx);
  } catch (e) {
    return (e as Error).message;
  }
  return "";
}

describe("applyReflection refuses holdout-bearing forbid-role candidates", () => {
  it("leaves the generator prompt unchanged, names generator in the error, and still applies a clean candidate", async () => {
    const { ctx, dir, home } = await ctxFor();
    try {
      const genLive = ctx.paths.promptFile("generator");
      const before = fs.readFileSync(genLive, "utf8");
      const outDir = seedReflection(ctx, "reflect-001", {
        generator: `You are the generator.\nRemember: ${L}\n`,
        reviewer: "CLEAN REVIEWER PROMPT",
      });
      const msg = await applyError(ctx);
      expect(msg).toMatch(/generator/);
      expect(msg).toMatch(/holdout content detected/i);
      expect(msg).not.toContain("byte-identical"); // the refusal never quotes the holdout
      expect(fs.readFileSync(genLive, "utf8")).toBe(before);
      expect(fs.existsSync(path.join(outDir, "backup", "generator.md"))).toBe(false); // nothing written for it
      expect(fs.readFileSync(ctx.paths.promptFile("reviewer"), "utf8")).toBe("CLEAN REVIEWER PROMPT");
    } finally {
      cleanup(dir, home);
    }
  });

  it("refuses every forbid role (not just the generator); the evaluator candidate is exempt", async () => {
    const { ctx, dir, home } = await ctxFor();
    try {
      const roles = ["reviewer", "contract-generator", "contract-evaluator", "decomposer", "reconciler", "committer", "conductor"];
      const before = Object.fromEntries(roles.map((r) => [r, fs.readFileSync(ctx.paths.promptFile(r), "utf8")]));
      seedReflection(ctx, "reflect-001", {
        ...Object.fromEntries(roles.map((r) => [r, `poisoned ${r}: ${L}`])),
        evaluator: `EVALUATOR may see: ${L}`,
      });
      const msg = await applyError(ctx);
      for (const r of roles) {
        expect(msg).toContain(r);
        expect(fs.readFileSync(ctx.paths.promptFile(r), "utf8")).toBe(before[r]);
      }
      expect(fs.readFileSync(ctx.paths.promptFile("evaluator"), "utf8")).toBe(`EVALUATOR may see: ${L}`);
    } finally {
      cleanup(dir, home);
    }
  });

  it("clean candidates apply with no error (no false refusal)", async () => {
    const { ctx, dir, home } = await ctxFor();
    try {
      seedReflection(ctx, "reflect-001", { generator: "CLEAN GENERATOR" });
      await expect(applyReflection(ctx)).resolves.toBeUndefined();
      expect(fs.readFileSync(ctx.paths.promptFile("generator"), "utf8")).toBe("CLEAN GENERATOR");
    } finally {
      cleanup(dir, home);
    }
  });
});

describe("cmdReflect redacts holdout lines from SUMMARY.md (like upstream.md)", () => {
  it("SUMMARY.md written by the reflector is holdout-redacted in place", async () => {
    const { ctx, dir, home } = await ctxFor();
    try {
      const traceDir = path.join(ctx.paths.traces, "role-run-generator-2026-07-03T00-00-00-abcdef12");
      fs.mkdirSync(traceDir, { recursive: true });
      fs.writeFileSync(path.join(traceDir, "01-role-run-generator.md"), "GENERATOR BODY");
      let outDir = "";
      const fn = async (p: RunSessionParams): Promise<RunResult> => {
        outDir = path.dirname(p.traceDir!);
        fs.writeFileSync(path.join(outDir, "SUMMARY.md"), `# Summary\n\nThe evaluator checked: ${L}\nKeep this rationale.\n`);
        return {
          ok: true, subtype: "success", resultText: "done", sessionId: "s", costUsd: 0, tokens: 0, numTurns: 1,
          hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
        };
      };
      await cmdReflect(ctx, { runSessionFn: fn });
      const summary = fs.readFileSync(path.join(outDir, "SUMMARY.md"), "utf8");
      expect(summary).not.toContain(L);
      expect(summary).toContain("[redacted: holdout]");
      expect(summary).toContain("Keep this rationale.");
    } finally {
      cleanup(dir, home);
    }
  });
});
