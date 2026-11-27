import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateItem } from "../src/build/generate.ts";
import { reviewItem } from "../src/build/review.ts";
import { negotiateContract } from "../src/build/contract.ts";
import { decompose } from "../src/build/decompose.ts";
import { decomposeConduct } from "../src/conduct/decompose.ts";
import { reconcilePlan } from "../src/build/reconcile.ts";
import { commitItem } from "../src/build/commit.ts";
import { commitUnit } from "../src/conduct/commit.ts";
import { buildConductBrain } from "../src/conduct/run.ts";
import { makeHoldoutReadDecider } from "../src/build/holdout.ts";
import { readOnlyGuard } from "../src/sdk/guard.ts";
import { plannerWriteScope } from "../src/sdk/permissions.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { HookConfig } from "../src/sdk/hooks.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

/**
 * Holdout-leak audit (Item C): the AUTONOMOUS build-loop forbid roles must enforce the holdout
 * wall on disk — not just via the prompt-leak check — exactly like the interactive role-runner.
 * A forbid role running with Read tools (and, on a worktree, the repo root granted) could
 * otherwise `Read`/`cat` .sparra/HOLDOUT.md.
 */

async function makeCtx(): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-leak-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  const store = StateStore.create(paths, "greenfield");
  const ctx: Ctx = { root: dir, paths, config: defaultConfig(), store };
  fs.writeFileSync(paths.holdout, "# Holdout\n\n- The output must be byte-identical to the source.\n");
  return { ctx, dir };
}

const item = { id: "item-001", title: "thing", summary: "", dependsOn: [], rationale: "" };

function fakeRun(capture: (p: RunSessionParams) => void): (p: RunSessionParams) => Promise<RunResult> {
  return async (p) => {
    capture(p);
    return {
      ok: true, subtype: "success", resultText: '{"findings":[]}', sessionId: "s",
      costUsd: 0, tokens: 0, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
    };
  };
}

/** True if ANY of the captured PreToolUse hooks denies the tool call. */
async function hooksDeny(hooks: HookConfig | undefined, tool_name: string, tool_input: unknown): Promise<boolean> {
  for (const matcher of hooks?.PreToolUse ?? []) {
    for (const cb of matcher.hooks) {
      const out: any = await cb({ hook_event_name: "PreToolUse", tool_name, tool_input } as any, "id", {} as any);
      if (out?.hookSpecificOutput?.permissionDecision === "deny") return true;
    }
  }
  return false;
}

describe("Item C — build-loop generator enforces the holdout wall on disk", () => {
  it("denies a Read/Bash of the holdout and drops the repo root from the read scope", async () => {
    const { ctx, dir } = await makeCtx();
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-wt-"));
    let p!: RunSessionParams;
    await generateItem({ ctx, item, contractText: "c", workspaceDir: wt, traceDir: wt, traceSeq: 1, runSessionFn: fakeRun((x) => (p = x)) });

    expect(await hooksDeny(p.hooks, "Read", { file_path: ctx.paths.holdout })).toBe(true);
    expect(await hooksDeny(p.hooks, "Bash", { command: "cat .sparra/HOLDOUT.md" })).toBe(true);
    // An ordinary in-scope source read is NOT denied.
    expect(await hooksDeny(p.hooks, "Read", { file_path: path.join(wt, "src/a.ts") })).toBe(false);
    // The holdout-bearing repo root is excluded from the granted read dirs.
    expect(p.additionalDirectories ?? []).not.toContain(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(wt, { recursive: true, force: true });
  });
});

describe("Item C — build-loop reviewer enforces the holdout wall on disk", () => {
  it("denies a holdout read and does not grant the raw repo root", async () => {
    const { ctx, dir } = await makeCtx();
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-wt-"));
    let p!: RunSessionParams;
    await reviewItem({ ctx, item, contractText: "c", workspaceDir: wt, round: 1, traceDir: wt, traceSeq: 1, runSessionFn: fakeRun((x) => (p = x)) });

    expect(await hooksDeny(p.hooks, "Read", { file_path: ctx.paths.holdout })).toBe(true);
    expect(await hooksDeny(p.hooks, "Grep", { path: path.join(dir, ".sparra") })).toBe(true);
    expect(p.additionalDirectories ?? []).not.toContain(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(wt, { recursive: true, force: true });
  });
});

describe("Item C — the guard/permission mechanisms the contract/decompose/reconcile roles use", () => {
  it("readOnlyGuard with the holdout extraDeny (contract-*/decomposer, cwd=root) blocks holdout reads AND pathless searches of root", async () => {
    const { ctx, dir } = await makeCtx();
    // contract/decompose run with cwd = ctx.root (which holds .sparra/HOLDOUT.md).
    const guard = readOnlyGuard(ctx, { extraDeny: [makeHoldoutReadDecider(ctx, ctx.root)] });
    expect(await hooksDeny(guard.hooks, "Read", { file_path: ctx.paths.holdout })).toBe(true);
    expect(await hooksDeny(guard.hooks, "Bash", { command: "grep -r secret .sparra" })).toBe(true);
    // The pathless-search leak Codex found: a Grep/Glob with no path searches the holdout-bearing cwd.
    expect(await hooksDeny(guard.hooks, "Grep", { pattern: "byte-identical" })).toBe(true);
    expect(await hooksDeny(guard.hooks, "Glob", { pattern: "**/HOLDOUT.md" })).toBe(true);
    expect(await hooksDeny(guard.hooks, "Grep", { path: ".", pattern: "x" })).toBe(true);
    // Ordinary reads and subdir-scoped searches still work.
    expect(await hooksDeny(guard.hooks, "Read", { file_path: path.join(dir, "src/a.ts") })).toBe(false);
    expect(await hooksDeny(guard.hooks, "Grep", { path: path.join(dir, "src"), pattern: "x" })).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("plannerWriteScope with the holdout extraDeny (reconcile) denies a holdout read but allows other reads", async () => {
    const { ctx, dir } = await makeCtx();
    const canUse = plannerWriteScope(ctx.paths.plan, [], makeHoldoutReadDecider(ctx, ctx.root));
    const readHoldout = await canUse("Read", { file_path: ctx.paths.holdout } as any, {} as any);
    expect(readHoldout?.behavior).toBe("deny");
    const readSrc = await canUse("Read", { file_path: path.join(dir, "src/a.ts") } as any, {} as any);
    expect(readSrc?.behavior).toBe("allow");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ─────────────── sec-b: the SYSTEM-prompt wall (`loadForbidRolePrompt`) on every forbid role ───────────────
describe("forbid-role system prompts pass the holdout wall (loadForbidRolePrompt)", () => {
  // The dummy holdout line `makeCtx` writes; an on-disk role prompt carrying it (e.g. from a
  // reflected candidate) must be refused before any backend call, with a sanitized message.
  const L = "The output must be byte-identical to the source.";
  const poison = (ctx: Ctx, promptName: string) =>
    fs.writeFileSync(ctx.paths.promptFile(promptName), `You are the ${promptName}.\n\n${L}\n`);
  const counter = () => {
    const calls: RunSessionParams[] = [];
    return { calls, fn: fakeRun((p) => calls.push(p)) };
  };
  async function refused(promise: Promise<unknown>, promptName: string): Promise<void> {
    let msg = "";
    try {
      await promise;
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(new RegExp(`Holdout content detected in the ${promptName} system prompt`));
    expect(msg).not.toContain("byte-identical"); // sanitized: no holdout fragment quoted
  }

  it("generator (build loop) is refused before any session", async () => {
    const { ctx, dir } = await makeCtx();
    poison(ctx, "generator");
    const rec = counter();
    await refused(generateItem({ ctx, item, contractText: "1. ok", workspaceDir: dir, traceDir: dir, traceSeq: 1, runSessionFn: rec.fn } as any), "generator");
    expect(rec.calls).toHaveLength(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reviewer (build loop) is refused before any session", async () => {
    const { ctx, dir } = await makeCtx();
    poison(ctx, "reviewer");
    const rec = counter();
    await refused(reviewItem({ ctx, item, workspaceDir: dir, traceDir: dir, traceSeq: 1, runSessionFn: rec.fn } as any), "reviewer");
    expect(rec.calls).toHaveLength(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const role of ["contract-generator", "contract-evaluator"]) {
    it(`${role} (contract negotiation) is refused before any session`, async () => {
      const { ctx, dir } = await makeCtx();
      poison(ctx, role);
      const rec = counter();
      await refused(negotiateContract(ctx, item as any, dir, 1, "", dir, rec.fn), role);
      expect(rec.calls).toHaveLength(0);
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }

  it("decomposer (build loop + conduct) is refused before any session", async () => {
    const { ctx, dir } = await makeCtx();
    poison(ctx, "decomposer");
    const rec = counter();
    await refused(decompose(ctx, dir, true, dir, rec.fn), "decomposer");
    await refused(decomposeConduct(ctx, { prompt: "build a thing", maxUnits: 3 } as any, rec.fn), "decomposer");
    expect(rec.calls).toHaveLength(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reconciler is refused before any session", async () => {
    const { ctx, dir } = await makeCtx();
    poison(ctx, "reconciler");
    const rec = counter();
    await refused(reconcilePlan(ctx, item as any, [{ summary: "s", rationale: "r", scope: "in-scope" }], dir, 1, { runSessionFn: rec.fn }), "reconciler");
    expect(rec.calls).toHaveLength(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("conductor brain is refused before any session", async () => {
    const { ctx, dir } = await makeCtx();
    poison(ctx, "conductor");
    const rec = counter();
    await refused(buildConductBrain(ctx, { brain: "llm" } as any, { brainSessionFn: rec.fn } as any, dir), "conductor");
    expect(rec.calls).toHaveLength(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("committer (build loop + conduct): refused before any session, falls back to the template commit, logs a sanitized error", async () => {
    const { ctx, dir } = await makeCtx();
    poison(ctx, "committer");
    ctx.config.git.agentCommits = "agent";
    const rec = counter();
    const committed: string[] = [];
    const git = {
      changedFiles: () => [path.join(dir, "src/a.ts")],
      workingDiff: () => "diff",
      commitPaths: (_w: string, _f: string[], msg: string) => (committed.push(msg), { ok: true, out: "" }),
      revParse: () => "abc123",
    };
    const prior = process.env.SPARRA_LOG_IN_TESTS;
    process.env.SPARRA_LOG_IN_TESTS = "1";
    let buf = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
      return true;
    });
    try {
      const a = await commitItem(ctx, { item: item as any, deviations: [], runId: "r1", workspaceDir: dir, traceDir: dir, traceSeq: 1, runSessionFn: rec.fn, git: git as any });
      const b = await commitUnit(ctx, { unit: { id: "u1", title: "t" } as any, runId: "r1", worktreeDir: dir, agentCommits: "agent", traceDir: dir, runSessionFn: rec.fn, git: git as any });
      expect(a.commits).toBe(1);
      expect(b.commits).toBe(1);
    } finally {
      spy.mockRestore();
      if (prior === undefined) delete process.env.SPARRA_LOG_IN_TESTS;
      else process.env.SPARRA_LOG_IN_TESTS = prior;
    }
    expect(rec.calls).toHaveLength(0);
    expect(committed).toHaveLength(2);
    expect(buf).toMatch(/Holdout content detected in the committer system prompt/);
    expect(buf).not.toContain("byte-identical");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a clean on-disk prompt still runs (no false refusal)", async () => {
    const { ctx, dir } = await makeCtx();
    fs.writeFileSync(ctx.paths.promptFile("reviewer"), "You are the reviewer. Review carefully.\n");
    const rec = counter();
    await reviewItem({ ctx, item, workspaceDir: dir, traceDir: dir, traceSeq: 1, runSessionFn: rec.fn } as any);
    expect(rec.calls).toHaveLength(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
