import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { evaluateItem } from "../src/build/evaluate.ts";
import { LEASE_REDACTED, registerLeaseSecret, resetTouchstoneForTests } from "../src/build/touchstoneLease.ts";
import { renderPatchFeedback } from "../src/build/feedback.ts";
import { holdoutId, RETIRED_HOLDOUT_MARKER } from "../src/build/holdout.ts";
import { RETIRED_HOLDOUT_INSTRUCTION } from "../src/build/contract.ts";
import type { Exerciser } from "../src/sdk/exercise.ts";
import type { IntegrityDeps } from "../src/build/integrity.ts";
import { spawnSync } from "node:child_process";
import { addWipWorktree } from "../src/util/git.ts";
import { makeSubmoduleFixture, isolatedGitEnv, type SubmoduleFixture } from "./helpers/submoduleFixture.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig, idleTimeoutMs } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { WorkItem } from "../src/build/types.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";
import type { EvidenceDeps } from "../src/build/evidence.ts";
import { realIntegrityDeps } from "../src/build/integrity.ts";
import { evidenceRunner, makeEvidenceRepo, makePlainEvidenceRepo, NO_TREE, passJson } from "./helpers/evidenceRepo.ts";

async function makeCtx(): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-eval-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  const store = StateStore.create(paths, "greenfield");
  const config = defaultConfig();
  return { ctx: { root: dir, paths, config, store }, dir };
}

const ITEM: WorkItem = { id: "item-001", title: "t", summary: "", dependsOn: [], rationale: "" };

const PASS_JSON =
  '```json\n{"assertions":[{"id":1,"pass":true,"evidence":"ok"}],' +
  '"scores":{"design":90,"originality":90,"craft":90,"functionality":90},"verdict":"pass","blocking":[],"notes":"n"}\n```';

function recorder(resultText = PASS_JSON) {
  const calls: RunSessionParams[] = [];
  const fn = async (p: RunSessionParams): Promise<RunResult> => {
    calls.push(p);
    return {
      ok: true,
      subtype: "success",
      resultText,
      sessionId: "e",
      costUsd: 0,
      tokens: 5,
      numTurns: 1,
      hitMaxTurns: false,
      hitBudget: false,
      errors: [],
      tracePath: "",
    };
  };
  return { calls, fn };
}

const cleanIntegrityDeps: IntegrityDeps = {
  listArtifactFiles: () => [],
  readFile: () => null,
  writeFile: () => {},
  removeFile: () => {},
};

function mutatingIntegrityDeps(rel: string): IntegrityDeps {
  let reads = 0;
  return {
    listArtifactFiles: () => [rel],
    readFile: () => Buffer.from(reads++ === 0 ? "before" : "after"),
    writeFile: () => {},
    removeFile: () => {},
  };
}

async function run(ctx: Ctx, dir: string, rec: ReturnType<typeof recorder>, integrityDeps: IntegrityDeps) {
  return evaluateItem({
    ctx,
    item: ITEM,
    contractText: "contract",
    workspaceDir: dir,
    round: 1,
    traceDir: path.join(dir, "trace"),
    traceSeq: 1,
    runSessionFn: rec.fn,
    integrityDeps,
  });
}

describe("evaluateItem — exercising evaluator scratch + integrity guard", () => {
  it("carries readOnly + exerciseScratch on a branch boundary with sandbox=workspace-write", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.store.data.build.branch = "sparra/x";
    ctx.config.exercise.sandbox = "workspace-write";
    const rec = recorder();
    await run(ctx, dir, rec, cleanIntegrityDeps);
    expect(rec.calls[0]!.readOnly).toBe(true);
    expect(rec.calls[0]!.exerciseScratch).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // sec-c: this used to assert the VULNERABLE behavior — a persisted build.branch alone lifted the
  // judge's sandbox. Full access now needs the judge's workspace to be a real linked worktree.
  it("a stale build.branch alone does NOT lift the exercise sandbox: workspace-write scratch, no full access", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.store.data.build.branch = "sparra/x";
    ctx.config.exercise.sandbox = "danger-full-access";
    const rec = recorder();
    await run(ctx, dir, rec, cleanIntegrityDeps);
    expect(rec.calls[0]!.readOnly).toBe(true);
    expect(rec.calls[0]!.exerciseScratch).toBe(true); // the branch still earns workspace-write scratch
    expect(rec.calls[0]!.sandbox).toBeUndefined(); // …but never the lifted sandbox
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("carries the opt-in danger-full-access exercise sandbox when the judge's workspace is a real linked worktree", async () => {
    const { ctx, dir } = await makeCtx();
    const gx = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const wt = `${dir}-wt`;
    try {
      gx(dir, ["init", "-q"]);
      fs.writeFileSync(path.join(dir, ".gitignore"), ".sparra/\n");
      gx(dir, ["add", "-A"]);
      gx(dir, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base"]);
      gx(dir, ["worktree", "add", "-q", "-b", "sparra/x", wt]);
      ctx.store.data.build.branch = "sparra/x";
      ctx.config.exercise.sandbox = "danger-full-access";
      const rec = recorder();
      await run(ctx, wt, rec, cleanIntegrityDeps);
      // readOnly intent + the scratch carve-out still hold; `sandbox` selects WHICH relaxed mode, so a
      // Codex judge gets a lifted sandbox (CoreSimulatorService XPC) rather than workspace-write.
      expect(rec.calls[0]!.readOnly).toBe(true);
      expect(rec.calls[0]!.exerciseScratch).toBe(true);
      expect(rec.calls[0]!.sandbox).toBe("danger-full-access");
    } finally {
      fs.rmSync(wt, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("leaves the default workspace-write request shape untouched — no `sandbox` field", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.store.data.build.branch = "sparra/x";
    ctx.config.exercise.sandbox = "workspace-write";
    const rec = recorder();
    await run(ctx, dir, rec, cleanIntegrityDeps);
    expect(rec.calls[0]!.exerciseScratch).toBe(true);
    expect(rec.calls[0]!.sandbox).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("GATES full access on the isolated checkout: no branch ⇒ neither scratch nor a lifted sandbox", async () => {
    const { ctx, dir } = await makeCtx(); // no branch, not a worktree
    ctx.config.exercise.sandbox = "danger-full-access";
    const rec = recorder();
    await run(ctx, dir, rec, cleanIntegrityDeps);
    expect(rec.calls[0]!.readOnly).toBe(true);
    expect(rec.calls[0]!.exerciseScratch).toBeUndefined();
    expect(rec.calls[0]!.sandbox).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does NOT carry exerciseScratch with no branch, or when sandbox=read-only", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.sandbox = "workspace-write";

    const a = recorder();
    await run(ctx, dir, a, cleanIntegrityDeps); // no branch
    expect(a.calls[0]!.exerciseScratch).toBeUndefined();
    expect(a.calls[0]!.readOnly).toBe(true);

    ctx.store.data.build.branch = "sparra/x";
    ctx.config.exercise.sandbox = "read-only";
    const b = recorder();
    await run(ctx, dir, b, cleanIntegrityDeps);
    expect(b.calls[0]!.exerciseScratch).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("carries SPARRA_JUDGE_SANDBOX=1 in the evaluator request env (socket suites SKIP under the judge)", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = recorder();
    await run(ctx, dir, rec, cleanIntegrityDeps);
    expect(rec.calls[0]!.env!.SPARRA_JUDGE_SANDBOX).toBe("1");
    // The writable-scratch layer is still merged in alongside the flag (unrelated env preserved).
    expect(rec.calls[0]!.env!.TMPDIR).toMatch(/sprj-[0-9a-f]{8}/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("an integrity violation FORCES the verdict to fail and records the blocking line in the verdict file", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.store.data.build.branch = "sparra/x";
    ctx.config.exercise.sandbox = "workspace-write";
    const rec = recorder(PASS_JSON); // model says pass…
    const out = await run(ctx, dir, rec, mutatingIntegrityDeps("src/App.ts"));
    expect(out.verdict.verdict).toBe("fail"); // …but the guard overrides
    expect(out.verdict.blocking[0]).toMatch(/Integrity violation/);
    expect(out.verdict.blocking[0]).toContain("src/App.ts");
    const written = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    expect(written).toMatch(/verdict: \*\*fail\*\*/);
    expect(written).toMatch(/Integrity violation/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("redacts holdout the evaluator quoted from blocking/notes/evidence (no leak to generator feedback)", async () => {
    const { ctx, dir } = await makeCtx();
    const secret = "The widget must persist across app restarts reliably";
    fs.writeFileSync(ctx.paths.holdout, `# HOLDOUT\n\n- ${secret}\n`);
    const failJson =
      '```json\n{"assertions":[{"id":1,"pass":false,"evidence":"' +
      secret +
      '"}],"scores":{"design":40,"originality":40,"craft":40,"functionality":40},"verdict":"fail",' +
      '"blocking":["fails: ' +
      secret +
      '"],"notes":"because ' +
      secret +
      '"}\n```';
    const rec = recorder(failJson);
    const out = await run(ctx, dir, rec, cleanIntegrityDeps);
    expect(out.verdict.blocking[0]).toContain("[redacted: holdout]");
    expect(out.verdict.blocking.join(" ")).not.toContain(secret);
    expect(out.verdict.notes).not.toContain(secret);
    expect(out.verdict.assertions[0]!.evidence).not.toContain(secret);
    expect(out.raw).not.toContain(secret); // returned raw is redacted too
    const written = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    expect(written).not.toContain(secret); // verdict file (incl. raw <details>) is clean
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("an unsafe (holdout-fragment) assertion id becomes its 1-based index in the verdict, raw output, file and generator feedback", async () => {
    const { ctx, dir } = await makeCtx();
    const secret = "The widget must persist across app restarts reliably";
    fs.writeFileSync(ctx.paths.holdout, `# HOLDOUT\n\n- ${secret}\n`);
    const badId = "H4 :: " + secret.slice(0, 40);
    const failJson =
      "```json\n" +
      JSON.stringify({
        assertions: [{ id: "6b", pass: true, evidence: "ok" }, { id: badId, pass: false, evidence: "broke" }],
        unrunAssertionIds: [],
        scores: { design: 40, originality: 40, craft: 40, functionality: 40 },
        verdict: "fail",
        blocking: [],
        notes: "n",
      }) +
      "\n```";
    const out = await run(ctx, dir, recorder(failJson), cleanIntegrityDeps);
    expect(out.verdict.assertions.map((a) => a.id)).toEqual(["6b", 2]);
    const written = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    const feedback = renderPatchFeedback(out.verdict);
    expect(feedback).toContain("#2: broke");
    for (const text of [out.raw, written, feedback]) {
      for (let k = 12; k <= 40; k += 4) expect(text).not.toContain(secret.slice(0, k));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("build-loop verdict: a fallback id never collides with a real id ([1,'bad id',2] → [1,3,2])", async () => {
    const { ctx, dir } = await makeCtx();
    const json =
      "```json\n" +
      JSON.stringify({
        assertions: [1, "bad id", 2].map((id, i) => ({ id, pass: false, evidence: `ev${i}` })),
        unrunAssertionIds: [],
        scores: { design: 40, originality: 40, craft: 40, functionality: 40 },
        verdict: "fail",
        blocking: [],
        notes: "n",
      }) +
      "\n```";
    const out = await run(ctx, dir, recorder(json), cleanIntegrityDeps);
    expect(out.verdict.assertions.map((a) => a.id)).toEqual([1, 3, 2]);
    const feedback = renderPatchFeedback(out.verdict);
    for (const line of ["#1: ev0", "#3: ev1", "#2: ev2"]) expect(feedback).toContain(line);
    expect(fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8")).toContain("## Failed assertions (3/3 runnable)");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("carries exerciseStatus:blocked from the evaluator JSON, and defaults junk/absent to ran", async () => {
    const blockedJson =
      '```json\n{"assertions":[],"scores":{"design":80,"originality":80,"craft":80,"functionality":80},' +
      '"verdict":"fail","exerciseStatus":"blocked","blocking":["EPERM — could not run tests"],"notes":"n"}\n```';
    const { ctx, dir } = await makeCtx();
    const out = await run(ctx, dir, recorder(blockedJson), cleanIntegrityDeps);
    expect(out.verdict.exerciseStatus).toBe("blocked");
    expect(out.verdict.scores.design).toBe(80); // score preserved (H5), not zeroed

    // Absent → "ran"; a garbage value → "ran" (only the exact string "blocked" blocks). (H4)
    const junkJson =
      '```json\n{"assertions":[],"scores":{"design":40,"originality":40,"craft":40,"functionality":40},' +
      '"verdict":"fail","exerciseStatus":"weird","blocking":[],"notes":""}\n```';
    const junk = await run(ctx, dir, recorder(junkJson), cleanIntegrityDeps);
    expect(junk.verdict.exerciseStatus).toBe("ran");
    const plain = await run(ctx, dir, recorder(PASS_JSON), cleanIntegrityDeps);
    expect(plain.verdict.exerciseStatus).toBe("ran");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("parses un-run assertion ids and excludes them from the functionality cap denominator", async () => {
    const { ctx, dir } = await makeCtx();
    const json =
      "```json\n" +
      JSON.stringify({
        assertions: [
          { id: 1, pass: true, evidence: "ok" },
          { id: 2, pass: true, evidence: "ok" },
          { id: 3, pass: false, evidence: "observed failure" },
          { id: 4, pass: false, evidence: "xcrun simctl unavailable in evaluator env" },
        ],
        unrunAssertionIds: [4],
        scores: { design: 90, originality: 90, craft: 90, functionality: 95 },
        verdict: "fail",
        blocking: ["real assertion 3 failed"],
        notes: "assertion 4 UN-RUN: CoreSimulator unavailable",
      }) +
      "\n```";
    const out = await run(ctx, dir, recorder(json), cleanIntegrityDeps);
    expect(out.verdict.unrunAssertionIds).toEqual([4]);
    expect(out.verdict.scores.functionality).toBe(67); // 2/3 runnable, not 2/4
    const written = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    expect(written).toContain("un-run assertions: #4");
    expect(written).toContain("2/3 assertions passed; 1 un-run excluded");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("model pass with passing runnable assertions plus an un-run id remains pass", async () => {
    const { ctx, dir } = await makeCtx();
    const json =
      "```json\n" +
      JSON.stringify({
        assertions: [
          { id: 1, pass: true, evidence: "ok" },
          { id: 2, pass: true, evidence: "ok" },
          { id: 3, pass: false, evidence: "simulator unavailable" },
        ],
        unrunAssertionIds: [3],
        scores: { design: 90, originality: 90, craft: 90, functionality: 90 },
        verdict: "pass",
        exerciseStatus: "ran",
        blocking: [],
        notes: "assertion 3 UN-RUN: simulator unavailable",
      }) +
      "\n```";
    const out = await runWithExerciser(recorder(json), "ran", dir, ctx);
    expect(out.verdict.verdict).toBe("pass");
    expect(out.verdict.unrunAssertionIds).toEqual([3]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("all-un-run verdict is inconclusive and never normalizes to pass", async () => {
    const { ctx, dir } = await makeCtx();
    const json =
      "```json\n" +
      JSON.stringify({
        assertions: [
          { id: 1, pass: false, evidence: "command not found" },
          { id: 2, pass: false, evidence: "CoreSimulator dead" },
        ],
        unrunAssertionIds: [1, 2],
        scores: { design: 90, originality: 90, craft: 90, functionality: 90 },
        verdict: "pass",
        exerciseStatus: "mixed",
        blocking: [],
        notes: "all gates UN-RUN in evaluator environment",
      }) +
      "\n```";
    const out = await runWithExerciser(recorder(json), "mixed", dir, ctx);
    expect(out.verdict.exerciseStatus).toBe("mixed");
    expect(out.verdict.verdict).toBe("fail");
    expect(out.verdict.scores.functionality).toBe(90); // no runnable denominator, so no cap
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("preserves non-numeric assertion ids (\"6b\", \"H4\"): un-run string id is honored, no #NaN anywhere", async () => {
    const { ctx, dir } = await makeCtx();
    const json =
      "```json\n" +
      JSON.stringify({
        assertions: [
          { id: 1, pass: true, evidence: "ok" },
          { id: "6b", pass: false, evidence: "sub-assertion observed failure" },
          { id: "H4", pass: false, evidence: "holdout gate could not execute: simctl unavailable" },
        ],
        unrunAssertionIds: ["H4"],
        scores: { design: 90, originality: 90, craft: 90, functionality: 95 },
        verdict: "fail",
        blocking: ["6b failed"],
        notes: "H4 UN-RUN",
      }) +
      "\n```";
    const out = await run(ctx, dir, recorder(json), cleanIntegrityDeps);
    expect(out.verdict.assertions.map((a) => a.id)).toEqual([1, "6b", "H4"]);
    expect(out.verdict.unrunAssertionIds).toEqual(["H4"]);
    // Cap: runnable = {1, 6b} (H4 excluded) → 1/2 passed → 50; H4 is NOT counted as a failure.
    expect(out.verdict.scores.functionality).toBe(50);
    const written = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    expect(written).not.toContain("NaN");
    expect(written).toContain("un-run assertions: #H4");
    expect(written).toContain("1/2 assertions passed; 1 un-run excluded");
    expect(written).toContain("## Failed assertions (1/2 runnable)");
    const failed = written.split("## Failed assertions")[1]!.split("## Un-run assertions")[0]!;
    const unrunSection = written.split("## Un-run assertions (no signal)")[1]!.split("## Blocking")[0]!;
    expect(failed).toContain("- #6b: sub-assertion observed failure");
    expect(failed).not.toContain("#H4");
    expect(unrunSection).toContain("- #H4: holdout gate could not execute");
    expect(unrunSection).not.toContain("#6b");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("numeric-string ids and un-run entries normalize to numbers; duplicates and non-positive un-run ids drop", async () => {
    const { ctx, dir } = await makeCtx();
    const json =
      "```json\n" +
      JSON.stringify({
        assertions: [
          { id: "1", pass: true, evidence: "ok" },
          { id: " 2 ", pass: false, evidence: "env" },
        ],
        unrunAssertionIds: ["2", 2, 0, -1, "", "9"],
        scores: { design: 90, originality: 90, craft: 90, functionality: 90 },
        verdict: "pass",
        blocking: [],
        notes: "n",
      }) +
      "\n```";
    const out = await run(ctx, dir, recorder(json), cleanIntegrityDeps);
    expect(out.verdict.assertions.map((a) => a.id)).toEqual([1, 2]);
    expect(out.verdict.unrunAssertionIds).toEqual([2]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("grants exerciseScratch on a REAL linked worktree with state.build.branch UNSET (Item E, anti-no-op)", async () => {
    const { ctx, dir } = await makeCtx();
    // A real offline git repo + linked worktree; only local `git` runs (no model/network).
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-eval-repo-"));
    const g = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
    g("init", "-q");
    g("config", "user.email", "t@example.com");
    g("config", "user.name", "Test");
    g("commit", "--allow-empty", "-q", "-m", "init");
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-eval-wt-"));
    fs.rmSync(worktree, { recursive: true, force: true });
    g("worktree", "add", "--detach", "-q", worktree, "HEAD");

    ctx.config.exercise.sandbox = "workspace-write";
    expect(ctx.store.data.build.branch).toBeFalsy(); // no branch — worktree is the only reason
    const rec = recorder();
    await run(ctx, worktree, rec, cleanIntegrityDeps);
    expect(rec.calls[0]!.exerciseScratch).toBe(true); // fails for a no-op isWorktree:false wiring

    // WALL: the same setup with workspace = the MAIN worktree gets NO scratch.
    const recMain = recorder();
    await run(ctx, repo, recMain, cleanIntegrityDeps);
    expect(recMain.calls[0]!.exerciseScratch).toBeUndefined();

    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(worktree, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });

  // A stub exerciser that reports a fixed harness status — no real run_command needed (the faked
  // session never calls the tools, so the real exerciser would always report "none").
  const stubExerciser = (status: "blocked" | "ran" | "mixed" | "none"): Exerciser => ({
    mcpServers: {},
    allowedTools: ["mcp__exercise__run_command"],
    guidance: "",
    exerciseStatus: () => status,
  });

  async function runWithExerciser(rec: ReturnType<typeof recorder>, status: "blocked" | "ran" | "mixed" | "none", dir: string, ctx: Ctx) {
    return evaluateItem({
      ctx,
      item: ITEM,
      contractText: "contract",
      workspaceDir: dir,
      round: 1,
      traceDir: path.join(dir, "trace"),
      traceSeq: 1,
      runSessionFn: rec.fn,
      integrityDeps: cleanIntegrityDeps,
      buildExerciserFn: () => stubExerciser(status),
    });
  }

  it("harness 'blocked' OVERRIDES a model {pass, ran} — final blocked AND not a pass (Item F)", async () => {
    const { ctx, dir } = await makeCtx();
    const out = await runWithExerciser(recorder(PASS_JSON), "blocked", dir, ctx);
    expect(out.verdict.exerciseStatus).toBe("blocked");
    expect(out.verdict.verdict).toBe("fail"); // unverified — can't launder into a pass
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("harness 'ran' OVERRIDES a model that self-reported blocked (Item F)", async () => {
    const blockedJson =
      '```json\n{"assertions":[],"scores":{"design":80,"originality":80,"craft":80,"functionality":80},' +
      '"verdict":"fail","exerciseStatus":"blocked","blocking":["claimed EPERM"],"notes":"n"}\n```';
    const { ctx, dir } = await makeCtx();
    const out = await runWithExerciser(recorder(blockedJson), "ran", dir, ctx);
    expect(out.verdict.exerciseStatus).toBe("ran");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("harness 'mixed' OVERRIDES model status and remains gradeable", async () => {
    const { ctx, dir } = await makeCtx();
    const out = await runWithExerciser(recorder(PASS_JSON), "mixed", dir, ctx);
    expect(out.verdict.exerciseStatus).toBe("mixed");
    expect(out.verdict.verdict).toBe("pass");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("real run_command aggregation produces mixed and does not fail from an un-runnable command alone", async () => {
    const { ctx, dir } = await makeCtx();
    const calls: RunSessionParams[] = [];
    const fn = async (p: RunSessionParams): Promise<RunResult> => {
      calls.push(p);
      // Drive the REAL MCP handler from buildExerciser: one observed run + one env-blocked command.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const server = (p.mcpServers?.exercise as any);
      const runCommand = server.instance._registeredTools.run_command.handler;
      await runCommand({ command: "echo ok" }, {});
      await runCommand({ command: "this-binary-does-not-exist-xyz" }, {});
      return {
        ok: true,
        subtype: "success",
        resultText: PASS_JSON,
        sessionId: "mixed",
        costUsd: 0,
        tokens: 5,
        numTurns: 1,
        hitMaxTurns: false,
        hitBudget: false,
        errors: [],
        tracePath: "",
      };
    };
    const out = await evaluateItem({
      ctx,
      item: ITEM,
      contractText: "contract",
      workspaceDir: dir,
      round: 1,
      traceDir: path.join(dir, "trace"),
      traceSeq: 1,
      runSessionFn: fn,
      integrityDeps: cleanIntegrityDeps,
    });
    expect(calls).toHaveLength(1);
    expect(out.verdict.exerciseStatus).toBe("mixed");
    expect(out.verdict.verdict).toBe("pass");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("harness 'none' falls back to the model's self-reported status (Item F)", async () => {
    const { ctx, dir } = await makeCtx();
    const ran = await runWithExerciser(recorder(PASS_JSON), "none", dir, ctx);
    expect(ran.verdict.exerciseStatus).toBe("ran");
    const blockedJson =
      '```json\n{"assertions":[],"scores":{"design":80,"originality":80,"craft":80,"functionality":80},' +
      '"verdict":"fail","exerciseStatus":"blocked","blocking":["EPERM"],"notes":"n"}\n```';
    const blocked = await runWithExerciser(recorder(blockedJson), "none", dir, ctx);
    expect(blocked.verdict.exerciseStatus).toBe("blocked");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("no-parseable-verdict + harness 'blocked' ⇒ verdict carries blocked, not the hardcoded 'ran' (Item F)", async () => {
    const { ctx, dir } = await makeCtx();
    const out = await runWithExerciser(recorder("no json here at all"), "blocked", dir, ctx);
    expect(out.verdict.exerciseStatus).toBe("blocked");
    expect(out.verdict.verdict).toBe("fail");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // — Observed-run gate (Q2): an unobserved pass (harness "none") is demoted to fail on cli/web —
  const UNOBSERVED_NOTE = "no mcp__exercise__ activity backed this pass; run gating commands via run_command";

  it("mechanism cli + harness 'none' + model pass ⇒ FAIL with the unobserved-exercise blocking note (Q2)", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.mechanism = "cli";
    const out = await runWithExerciser(recorder(PASS_JSON), "none", dir, ctx);
    expect(out.verdict.verdict).toBe("fail");
    expect(out.verdict.blocking.join(" ")).toContain(UNOBSERVED_NOTE);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("mechanism web + harness 'none' + model pass ⇒ FAIL with the same note (gate covers web too) (Q2)", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.mechanism = "web";
    const out = await runWithExerciser(recorder(PASS_JSON), "none", dir, ctx);
    expect(out.verdict.verdict).toBe("fail");
    expect(out.verdict.blocking.join(" ")).toContain(UNOBSERVED_NOTE);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("mechanism cli + harness 'ran' + model pass ⇒ stays PASS (gate discriminates observed vs unobserved) (Q2)", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.mechanism = "cli";
    const out = await runWithExerciser(recorder(PASS_JSON), "ran", dir, ctx);
    expect(out.verdict.verdict).toBe("pass");
    expect(out.verdict.blocking.join(" ")).not.toContain(UNOBSERVED_NOTE);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("mechanisms ios, computer-use, and custom are EXEMPT — 'none' + model pass stays PASS (Q2)", async () => {
    for (const mech of ["ios", "computer-use", "custom"] as const) {
      const { ctx, dir } = await makeCtx();
      ctx.config.exercise.mechanism = mech;
      const out = await runWithExerciser(recorder(PASS_JSON), "none", dir, ctx);
      expect(out.verdict.verdict, `mechanism ${mech} should be exempt`).toBe("pass");
      expect(out.verdict.blocking.join(" ")).not.toContain(UNOBSERVED_NOTE);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a FAILING verdict with 'none' observed stays fail WITHOUT the unobserved-pass note (gate targets passes only) (Q2)", async () => {
    const failJson =
      '```json\n{"assertions":[{"id":1,"pass":false,"evidence":"broken"}],' +
      '"scores":{"design":40,"originality":40,"craft":40,"functionality":40},"verdict":"fail","blocking":["it is broken"],"notes":"n"}\n```';
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.mechanism = "cli";
    const out = await runWithExerciser(recorder(failJson), "none", dir, ctx);
    expect(out.verdict.verdict).toBe("fail");
    expect(out.verdict.blocking.join(" ")).not.toContain(UNOBSERVED_NOTE);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // — Backend-aware exercise-tool wiring (U1) —
  it("attaches the exercise mcpServers/allowedTools for a Claude eval backend, NOT for a Codex one (U1)", async () => {
    const { ctx, dir } = await makeCtx();
    const claude = recorder();
    await evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1,
      traceDir: path.join(dir, "trace"), traceSeq: 1, runSessionFn: claude.fn,
      integrityDeps: cleanIntegrityDeps, role: { backend: "claude", model: "opus" },
    });
    expect(claude.calls[0]!.mcpServers).toBeDefined();
    expect(claude.calls[0]!.allowedTools).toContain("mcp__exercise__run_command");

    // The vitest/tsx notes are STACK-CONDITIONAL, so the graded tree has to be a vitest project.
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ devDependencies: { vitest: "^3" } }));
    fs.mkdirSync(path.join(dir, "test/helpers"), { recursive: true });
    fs.writeFileSync(path.join(dir, "test/helpers/judgeEnv.ts"), "process.env.SPARRA_JUDGE_SANDBOX;\n");
    const codex = recorder();
    await evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1,
      traceDir: path.join(dir, "trace"), traceSeq: 1, runSessionFn: codex.fn,
      integrityDeps: cleanIntegrityDeps, role: { backend: "codex", model: "gpt" },
    });
    expect(codex.calls[0]!.mcpServers).toBeUndefined();
    expect(codex.calls[0]!.allowedTools ?? []).not.toContain("mcp__exercise__run_command");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a Codex eval backend gets native-runner guidance (no mcp__exercise__ token); Claude keeps the mcp mandate (U1)", async () => {
    const { ctx, dir } = await makeCtx();
    // The vitest/tsx notes are STACK-CONDITIONAL, so the graded tree has to be a vitest project.
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ devDependencies: { vitest: "^3" } }));
    fs.mkdirSync(path.join(dir, "test/helpers"), { recursive: true });
    fs.writeFileSync(path.join(dir, "test/helpers/judgeEnv.ts"), "process.env.SPARRA_JUDGE_SANDBOX;\n");
    const codex = recorder();
    await evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1,
      traceDir: path.join(dir, "trace"), traceSeq: 1, runSessionFn: codex.fn,
      integrityDeps: cleanIntegrityDeps, role: { backend: "codex", model: "gpt" },
    });
    // Non-degenerate: assert the FULLY-ASSEMBLED no-inProcessMcp evaluator system prompt (template +
    // injected guidance + PROCESS-step run-instruction) contains ZERO `mcp__exercise__` token — not
    // just the injected guidance phrase (the prompts.ts PROCESS-step run-instruction must also be
    // backend-aware, else this fails). Contract assertion 5.
    const sys = codex.calls[0]!.systemPrompt ?? "";
    expect(sys).not.toContain("mcp__exercise__"); // NO phantom mandate anywhere in the assembled prompt
    expect(sys).toContain("Exercise it with your shell/Bash");
    expect(sys).toMatch(/cannot observe or classify exit codes/i);

    const claude = recorder();
    await evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1,
      traceDir: path.join(dir, "trace"), traceSeq: 1, runSessionFn: claude.fn,
      integrityDeps: cleanIntegrityDeps, role: { backend: "claude", model: "opus" },
    });
    // The Claude (inProcessMcp) prompt still names the tool in BOTH the guidance AND the PROCESS step.
    const claudeSys = claude.calls[0]!.systemPrompt ?? "";
    expect(claudeSys).toContain("Exercise it with mcp__exercise__run_command"); // injected guidance
    expect(claudeSys).toContain("Run via `mcp__exercise__run_command`"); // PROCESS-step run-instruction
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // — Sandbox capability-notes injection (U-K) —
  it("injects the KNOWN sandbox-capability notes into the task for a Codex eval backend, NOT a Claude one (U-K)", async () => {
    const { ctx, dir } = await makeCtx();
    // The vitest/tsx notes are STACK-CONDITIONAL, so the graded tree has to be a vitest project.
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ devDependencies: { vitest: "^3" } }));
    fs.mkdirSync(path.join(dir, "test/helpers"), { recursive: true });
    fs.writeFileSync(path.join(dir, "test/helpers/judgeEnv.ts"), "process.env.SPARRA_JUDGE_SANDBOX;\n");
    const codex = recorder();
    await evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1,
      traceDir: path.join(dir, "trace"), traceSeq: 1, runSessionFn: codex.fn,
      integrityDeps: cleanIntegrityDeps, role: { backend: "codex", model: "gpt" },
    });
    const codexPrompt = codex.calls[0]!.prompt;
    expect(codexPrompt).toContain("unix-domain-socket-listen");
    expect(codexPrompt).toContain("UN-RUN");
    expect(codexPrompt).toMatch(/AT MOST ONE/);
    expect(codexPrompt.toLowerCase()).toMatch(/do not re-prove/);
    // The runner-limits flake note co-renders in the same injected block.
    expect(codexPrompt).toContain('Timeout calling "onTaskUpdate"');

    const claude = recorder();
    await evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1,
      traceDir: path.join(dir, "trace"), traceSeq: 1, runSessionFn: claude.fn,
      integrityDeps: cleanIntegrityDeps, role: { backend: "claude", model: "opus" },
    });
    // A no-OS-sandbox Claude judge gets NO sandbox-policy rows (nothing is policy-denied)…
    const claudePrompt = claude.calls[0]!.prompt;
    expect(claudePrompt).not.toContain("unix-domain-socket-listen");
    expect(claudePrompt).not.toContain("KNOWN SANDBOX CAPABILITY LIMITS");
    // …but STILL receives the KNOWN RUNNER LIMITS flake note (the vitest worker/reporter-RPC flake).
    expect(claudePrompt).toContain("KNOWN RUNNER LIMITS");
    expect(claudePrompt).toContain('Timeout calling "onTaskUpdate"');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("observed-run demotion fires for a Claude backend but NOT a Codex one (harness 'none' is expected on Codex) (U1)", async () => {
    // Harness 'none' + cli + model pass: on Claude (inProcessMcp) an observed run was possible, so
    // the unobserved pass is demoted; on Codex (no inProcessMcp) 'none' is EXPECTED (the server was
    // never attachable), so the honest pass must stand.
    const stub = (): Exerciser => ({ mcpServers: {}, allowedTools: ["mcp__exercise__run_command"], guidance: "", exerciseStatus: () => "none" });
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.mechanism = "cli";

    const claude = await evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1,
      traceDir: path.join(dir, "trace"), traceSeq: 1, runSessionFn: recorder(PASS_JSON).fn,
      integrityDeps: cleanIntegrityDeps, role: { backend: "claude", model: "opus" }, buildExerciserFn: stub,
    });
    expect(claude.verdict.verdict).toBe("fail");
    expect(claude.verdict.blocking.join(" ")).toContain(UNOBSERVED_NOTE);

    const codex = await evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1,
      traceDir: path.join(dir, "trace"), traceSeq: 1, runSessionFn: recorder(PASS_JSON).fn,
      integrityDeps: cleanIntegrityDeps, role: { backend: "codex", model: "gpt" }, buildExerciserFn: stub,
    });
    expect(codex.verdict.verdict).toBe("pass");
    expect(codex.verdict.blocking.join(" ")).not.toContain(UNOBSERVED_NOTE);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the demoted verdict's markdown carries the unobserved-exercise note in its Blocking section (Q2)", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.mechanism = "cli";
    await runWithExerciser(recorder(PASS_JSON), "none", dir, ctx);
    const written = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    expect(written).toMatch(/verdict: \*\*fail\*\*/);
    const blockingSection = written.split("## Blocking")[1]!.split("## Notes")[0]!;
    expect(blockingSection).toContain(UNOBSERVED_NOTE);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the evaluator's assembled system prompt carries the anchored rubric (definitions + bands) (Q4)", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = recorder();
    await run(ctx, dir, rec, cleanIntegrityDeps);
    const sys = rec.calls[0]!.systemPrompt ?? "";
    expect(sys).toContain("functionality (weight 0.3): works when exercised");
    expect(sys).toContain("90+ exemplary");
    expect(sys).toContain("70-89 solid");
    expect(sys).toContain("50-69 notable gaps");
    expect(sys).toContain("<50 broken/deficient");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a blocked exercise can NEVER pass, even if the model claims pass with a high score (H3)", async () => {
    // Contradictory verdict: model says pass + 90s but admits the exercise was blocked.
    const blockedButPass =
      '```json\n{"assertions":[{"id":1,"pass":true,"evidence":"asserted"}],' +
      '"scores":{"design":90,"originality":90,"craft":90,"functionality":90},"weightedTotal":90,' +
      '"verdict":"pass","exerciseStatus":"blocked","blocking":["EPERM — never ran the suite"],"notes":"n"}\n```';
    const { ctx, dir } = await makeCtx();
    const out = await run(ctx, dir, recorder(blockedButPass), cleanIntegrityDeps);
    expect(out.verdict.exerciseStatus).toBe("blocked");
    expect(out.verdict.verdict).toBe("fail"); // never accepted — unverified
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("evaluateItem — JSON re-ask on no-parseable-verdict (Q7d)", () => {
  /** Fake session returning texts[i] on the i-th call (last one repeats); sessionId is s<i>. */
  function seqRecorder(texts: string[], costUsd = 0) {
    const calls: RunSessionParams[] = [];
    const fn = async (p: RunSessionParams): Promise<RunResult> => {
      const i = calls.length;
      calls.push(p);
      return {
        ok: true, subtype: "success", resultText: texts[Math.min(i, texts.length - 1)]!, sessionId: `s${i}`,
        costUsd, tokens: 1, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
      };
    };
    return { calls, fn };
  }

  async function runSeq(ctx: Ctx, dir: string, rec: ReturnType<typeof seqRecorder>) {
    return evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1,
      traceDir: path.join(dir, "trace"), traceSeq: 1, runSessionFn: rec.fn, integrityDeps: cleanIntegrityDeps,
    });
  }

  it("re-asks ONCE, resuming the SAME session; a valid verdict on the re-ask is parsed, NOT forced FAIL", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.mechanism = "custom"; // isolate the re-ask from the observed-run gate (custom is exempt)
    const rec = seqRecorder(["no verdict json here", PASS_JSON]);
    const out = await runSeq(ctx, dir, rec);
    expect(rec.calls).toHaveLength(2);
    expect(rec.calls[1]!.resume).toBe("s0"); // resumed the first call's session
    expect(rec.calls[1]!.prompt).toContain("Re-emit ONLY the JSON block");
    expect(out.verdict.verdict).toBe("pass"); // round proceeds normally
    expect(out.verdict.notes).not.toBe("no verdict parsed");
    expect(out.raw).toContain("no verdict json here"); // original output preserved in the raw record
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("both responses unparseable → one re-ask, then today's forced-FAIL fallback", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = seqRecorder(["garbage one", "garbage two"]);
    const out = await runSeq(ctx, dir, rec);
    expect(rec.calls).toHaveLength(2); // exactly ONE re-ask, never more
    expect(out.verdict.verdict).toBe("fail");
    expect(out.verdict.notes).toBe("no verdict parsed");
    expect(out.verdict.blocking.join(" ")).toContain("parseable JSON verdict");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("build.jsonReask: false → NO re-ask call, straight to the forced FAIL (contrast)", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.build.jsonReask = false;
    const rec = seqRecorder(["garbage", PASS_JSON]);
    const out = await runSeq(ctx, dir, rec);
    expect(rec.calls).toHaveLength(1);
    expect(out.verdict.verdict).toBe("fail");
    expect(out.verdict.notes).toBe("no verdict parsed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("skips the re-ask when the session already exhausted the item budget", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = seqRecorder(["garbage", PASS_JSON], 99); // each call costs $99 vs the default $5 cap
    const out = await runSeq(ctx, dir, rec);
    expect(rec.calls).toHaveLength(1); // budget-exhausted → no re-ask
    expect(out.verdict.verdict).toBe("fail");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("accumulates a per-turn backend's re-ask cost + tokens into the eval output", async () => {
    const { ctx, dir } = await makeCtx();
    // Codex reports each turn's own usage, so the re-ask's figure is added whole. (A Claude resume
    // reports the session's running total instead — test/resumedSpend.test.ts covers that split.)
    ctx.config.roles.evaluator = { ...ctx.config.roles.evaluator, backend: "codex" };
    const rec = seqRecorder(["garbage", PASS_JSON], 0.5);
    const out = await runSeq(ctx, dir, rec);
    expect(rec.calls).toHaveLength(2);
    expect(out.costUsd).toBe(1); // 0.5 × 2
    expect(out.tokens).toBe(2);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a cumulative-on-resume (Claude) re-ask adds only its own segment", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = seqRecorder(["garbage", PASS_JSON], 0.5); // the re-ask's $0.50 is the session total so far
    const out = await runSeq(ctx, dir, rec);
    expect(rec.calls).toHaveLength(2);
    expect(out.costUsd).toBe(0.5);
    expect(out.tokens).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ── Unit B: the evaluate.ts verdict re-ask is routed through the shared tightCap (one turn,
// text-only) and its maxBudgetUsd is derived via jsonReask.ts's reaskBudgetUsd, not a blind literal.

describe("evaluateItem — re-ask is tightCap/text-only + model-aware budget floor (Unit B)", () => {
  /** Fake session returning texts[i] on the i-th call (last one repeats); observed cost per call. */
  function seqRecorder(texts: string[], costUsd = 0) {
    const calls: RunSessionParams[] = [];
    const fn = async (p: RunSessionParams): Promise<RunResult> => {
      const i = calls.length;
      calls.push(p);
      return {
        ok: true, subtype: "success", resultText: texts[Math.min(i, texts.length - 1)]!, sessionId: `s${i}`,
        costUsd, tokens: 1, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
      };
    };
    return { calls, fn };
  }

  async function runSeq(ctx: Ctx, dir: string, rec: ReturnType<typeof seqRecorder>, maxBudgetUsd?: number) {
    return evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1,
      traceDir: path.join(dir, "trace"), traceSeq: 1, runSessionFn: rec.fn, integrityDeps: cleanIntegrityDeps,
      ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
    });
  }

  it("resumed re-ask request is one turn, text-only, and read-only via the shared reportReaskOverrides tightCap", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.mechanism = "custom"; // exempt from the observed-run gate
    const rec = seqRecorder(["no verdict json here", PASS_JSON]);
    await runSeq(ctx, dir, rec);
    expect(rec.calls).toHaveLength(2);
    const retryReq = rec.calls[1]!;
    expect(retryReq.maxTurns).toBe(1);
    expect(retryReq.tools).toEqual([]);
    expect(retryReq.permissionMode).toBe("default");
    expect(retryReq.readOnly).toBe(true);
    expect(retryReq.mcpServers).toBeUndefined();
    expect(retryReq.allowedTools).toBeUndefined();
    expect(retryReq.hooks).toBeUndefined();
    // verdict-targeted prompt preserved (no-JSON generic branch)
    expect(retryReq.prompt).toContain("Re-emit ONLY the JSON block");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("wrong-shape re-ask keeps the field-targeted verdictReaskPrompt under the same tightCap", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.mechanism = "custom"; // exempt from the observed-run gate
    const wrongShape = '```json\n{"verdict":"fail","blocking":["broken"],"notes":"n"}\n```'; // has verdict, no scores
    const rec = seqRecorder([wrongShape, PASS_JSON]);
    await runSeq(ctx, dir, rec);
    const retryReq = rec.calls[1]!;
    expect(retryReq.maxTurns).toBe(1);
    expect(retryReq.tools).toEqual([]);
    expect(retryReq.prompt).toContain("Re-emit ONLY the JSON verdict block");
    expect(retryReq.prompt).toContain("scores");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(budget floor) constrained run cap ($1) → resumed maxBudgetUsd clamped in (0, 1]", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.mechanism = "custom"; // exempt from the observed-run gate
    const rec = seqRecorder(["no verdict json here", PASS_JSON]);
    await runSeq(ctx, dir, rec, 1);
    expect(rec.calls[1]!.maxBudgetUsd).toBeGreaterThan(0);
    expect(rec.calls[1]!.maxBudgetUsd).toBeLessThanOrEqual(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(budget floor) unlimited run cap (0) → resumed maxBudgetUsd covers an expensive opus turn ($1.5775)", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.mechanism = "custom"; // exempt from the observed-run gate
    const rec = seqRecorder(["no verdict json here", PASS_JSON]);
    await runSeq(ctx, dir, rec, 0);
    expect(rec.calls[1]!.maxBudgetUsd).toBeGreaterThan(1.5775);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(budget floor) roomy run cap ($25) → resumed maxBudgetUsd covers the expensive turn AND stays tighter than the run", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.mechanism = "custom"; // exempt from the observed-run gate
    const rec = seqRecorder(["no verdict json here", PASS_JSON]);
    await runSeq(ctx, dir, rec, 25);
    expect(rec.calls[1]!.maxBudgetUsd).toBeGreaterThan(1.5775);
    expect(rec.calls[1]!.maxBudgetUsd).toBeLessThan(25);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("evaluateItem — TARGETED re-ask on a WRONG-SHAPE verdict (U-C #7)", () => {
  /** Fake session returning texts[i] on the i-th call (last repeats); optionally sets limitHit. */
  function seqRecorder(texts: string[], opts: { costUsd?: number; limitHit?: boolean } = {}) {
    const calls: RunSessionParams[] = [];
    const fn = async (p: RunSessionParams): Promise<RunResult> => {
      const i = calls.length;
      calls.push(p);
      return {
        ok: true, subtype: "success", resultText: texts[Math.min(i, texts.length - 1)]!, sessionId: `s${i}`,
        costUsd: opts.costUsd ?? 0, tokens: 1, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
        ...(opts.limitHit ? { limitHit: { kind: "usage", raw: "usage limit" } as RunResult["limitHit"] } : {}),
      };
    };
    return { calls, fn };
  }

  async function runSeq(ctx: Ctx, dir: string, rec: ReturnType<typeof seqRecorder>) {
    return evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1,
      traceDir: path.join(dir, "trace"), traceSeq: 1, runSessionFn: rec.fn, integrityDeps: cleanIntegrityDeps,
    });
  }

  // GAMEABILITY FIXTURE: incidental command-output JSON (no rubric fields) FIRST and LAST, with a
  // wrong-shaped verdict-like block (has `verdict`, NO `scores`) in the MIDDLE — so a naive
  // first/last-block impl derives fields from the incidental block, not the verdict candidate.
  const GAMEABLE_WRONG_SHAPE =
    "I ran the suite:\n```json\n" +
    '{"command":"npm test","exitCode":0,"stdout":"5 passing"}\n```\n' +
    "My assessment:\n```json\n" +
    '{"verdict":"fail","blocking":["broken"],"notes":"n"}\n```\n' +
    "Final status:\n```json\n" +
    '{"command":"echo done","exitCode":0}\n```';

  it("names the field missing from the VERDICT-LIKE candidate (scores), NOT the incidental block (kills first/last-block impls)", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = seqRecorder([GAMEABLE_WRONG_SHAPE, "still garbage"]);
    await runSeq(ctx, dir, rec);
    expect(rec.calls).toHaveLength(2); // exactly one targeted re-ask
    expect(rec.calls[1]!.resume).toBe("s0"); // same resumed session
    const prompt = rec.calls[1]!.prompt!;
    expect(prompt).toContain("Re-emit ONLY the JSON");
    // The named missing field(s) come from the candidate (`scores`), not the incidental object.
    const fieldList = prompt.split("invalid value for:")[1]!.split(".")[0]!;
    expect(fieldList).toContain("scores");
    expect(fieldList).not.toContain("verdict"); // candidate HAS verdict → naive [scores,verdict] must fail
    expect(fieldList).not.toContain("command"); // never fields derived from the incidental block
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a valid verdict on the wrong-shape re-ask is parsed and used (no forced FAIL)", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.mechanism = "custom"; // exempt from the observed-run gate
    const rec = seqRecorder([GAMEABLE_WRONG_SHAPE, PASS_JSON]);
    const out = await runSeq(ctx, dir, rec);
    expect(rec.calls).toHaveLength(2);
    expect(out.verdict.verdict).toBe("pass");
    expect(out.verdict.notes).not.toBe("no verdict parsed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("wrong-shape re-ask still invalid → forced-FAIL fallback unchanged", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = seqRecorder([GAMEABLE_WRONG_SHAPE, "no json at all"]);
    const out = await runSeq(ctx, dir, rec);
    expect(rec.calls).toHaveLength(2);
    expect(out.verdict.verdict).toBe("fail");
    expect(out.verdict.notes).toBe("no verdict parsed");
    expect(out.verdict.blocking.join(" ")).toContain("parseable JSON verdict");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("budget-exhausted → NO wrong-shape re-ask (guard holds)", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = seqRecorder([GAMEABLE_WRONG_SHAPE, PASS_JSON], { costUsd: 99 });
    const out = await runSeq(ctx, dir, rec);
    expect(rec.calls).toHaveLength(1);
    expect(out.verdict.verdict).toBe("fail");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("limitHit set → NO wrong-shape re-ask (the fallback chain owns provider limits)", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = seqRecorder([GAMEABLE_WRONG_SHAPE, PASS_JSON], { limitHit: true });
    const out = await runSeq(ctx, dir, rec);
    expect(rec.calls).toHaveLength(1);
    expect(out.verdict.verdict).toBe("fail");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("build.jsonReask:false → NO wrong-shape re-ask", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.build.jsonReask = false;
    const rec = seqRecorder([GAMEABLE_WRONG_SHAPE, PASS_JSON]);
    const out = await runSeq(ctx, dir, rec);
    expect(rec.calls).toHaveLength(1);
    expect(out.verdict.verdict).toBe("fail");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("evaluateItem — assertion-anchored functionality cap (Q4, rubric.anchorFunctionality)", () => {
  // Verdict JSON with a chosen assertion pass/fail mix + a chosen functionality score.
  const verdictJson = (passes: boolean[], functionality: number, others = 90) =>
    "```json\n" +
    JSON.stringify({
      assertions: passes.map((pass, i) => ({ id: i + 1, pass, evidence: pass ? "ok" : "broken" })),
      scores: { design: others, originality: others, craft: others, functionality },
      verdict: "fail",
      blocking: [],
      notes: "n",
    }) +
    "\n```";

  it("2 of 4 assertions failed + model functionality 95 ⇒ capped to 50, weightedTotal recomputed, cap noted in the verdict markdown", async () => {
    const { ctx, dir } = await makeCtx();
    const out = await run(ctx, dir, recorder(verdictJson([true, true, false, false], 95)), cleanIntegrityDeps);
    expect(out.verdict.scores.functionality).toBe(50); // round(100 × 2/4)
    // Recomputed from the CAPPED score: 90×(0.25+0.15+0.3) + 50×0.3 = 78 (uncapped would be 91.5).
    expect(out.verdict.weightedTotal).toBe(78);
    const written = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    expect(written).toContain("functionality capped at 50");
    expect(written).toContain("2/4 assertions passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("1 of 3 assertions passed + model functionality 90 ⇒ capped to 33 (distinct fixture — not a hardcoded cap), noted in the markdown", async () => {
    const { ctx, dir } = await makeCtx();
    const out = await run(ctx, dir, recorder(verdictJson([true, false, false], 90, 80)), cleanIntegrityDeps);
    expect(out.verdict.scores.functionality).toBe(33); // round(100 × 1/3)
    // Recomputed from the CAPPED score: 80×0.7 + 33×0.3 = 65.9.
    expect(out.verdict.weightedTotal).toBe(65.9);
    const written = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    expect(written).toContain("functionality capped at 33");
    expect(written).toContain("1/3 assertions passed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("contrast: ALL assertions passed + functionality 95 ⇒ unchanged, no cap note", async () => {
    const { ctx, dir } = await makeCtx();
    const out = await run(ctx, dir, recorder(verdictJson([true, true, true], 95)), cleanIntegrityDeps);
    expect(out.verdict.scores.functionality).toBe(95);
    expect(out.verdict.weightedTotal).toBe(91.5); // 90×0.7 + 95×0.3 — untouched
    const written = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    expect(written).not.toContain("functionality capped");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("contrast: failures present but functionality already BELOW the ceiling (30 < 50) ⇒ unchanged (a cap never raises)", async () => {
    const { ctx, dir } = await makeCtx();
    const out = await run(ctx, dir, recorder(verdictJson([true, true, false, false], 30)), cleanIntegrityDeps);
    expect(out.verdict.scores.functionality).toBe(30);
    const written = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    expect(written).not.toContain("functionality capped");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("zero assertions listed ⇒ no cap (division guard), existing behavior preserved", async () => {
    const { ctx, dir } = await makeCtx();
    const out = await run(ctx, dir, recorder(verdictJson([], 95)), cleanIntegrityDeps);
    expect(out.verdict.scores.functionality).toBe(95);
    expect(out.verdict.weightedTotal).toBe(91.5);
    const written = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    expect(written).not.toContain("functionality capped");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("always on: a fresh defaultConfig applies the cap with no config edits", async () => {
    const { ctx, dir } = await makeCtx();
    expect(ctx.config.rubric).not.toHaveProperty("anchorFunctionality"); // retired into code
    const out = await run(ctx, dir, recorder(verdictJson([false], 100)), cleanIntegrityDeps);
    expect(out.verdict.scores.functionality).toBe(0); // 0/1 passed
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("evaluateItem — infra limitHit skips verdict file write and is surfaced (U-2 assertion 3/c)", () => {
  /** Build a RunResult that carries a limitHit (simulating a backend auth/infra failure). */
  function infraResult(kind: "auth" | "session" | "rate" = "auth"): RunResult {
    return {
      ok: false,
      subtype: "error",
      resultText: "",
      sessionId: "infra-session",
      costUsd: 0,
      tokens: 0,
      numTurns: 0,
      hitMaxTurns: false,
      hitBudget: false,
      errors: ["401 Unauthorized"],
      limitHit: { kind, raw: `http ${kind === "auth" ? "401" : "limit"}` },
      tracePath: "",
    };
  }

  /** Build a RunResult for a model that RAN but produced garbage output (numTurns>=1, no limitHit). */
  function ranButGarbageResult(): RunResult {
    return {
      ok: true,
      subtype: "success",
      resultText: "This is not valid JSON verdict output at all — no scores block here.",
      sessionId: "ran-session",
      costUsd: 0.01,
      tokens: 200,
      numTurns: 2,
      hitMaxTurns: false,
      hitBudget: false,
      errors: [],
      tracePath: "",
    };
  }

  it("limitHit set → verdict file ABSENT + limitHit surfaced in output (primary fail-on-revert guard)", async () => {
    const { ctx, dir } = await makeCtx();
    const out = await evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1,
      traceDir: path.join(dir, "trace"), traceSeq: 1,
      runSessionFn: async () => infraResult("auth"),
      integrityDeps: cleanIntegrityDeps,
    });
    // File must NOT be written — infra failure is not a real verdict round.
    expect(fs.existsSync(ctx.paths.verdictFile(ITEM.id, 1))).toBe(false);
    // limitHit must be surfaced so build.ts onLimit gives the round back.
    expect(out.limitHit?.kind).toBe("auth");
    // The returned verdict is a placeholder — it must NOT carry "no verdict parsed" notes
    // that would mislead feedback, and it MUST carry notes marking it as infra-retry.
    expect(out.verdict.notes).toBe("infra-retry");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("emptyCompletion set (0-turn silent success) → verdict file ABSENT + limitHit surfaced", async () => {
    const { ctx, dir } = await makeCtx();
    const emptyCompResult: RunResult = {
      ok: false,
      subtype: "error",
      resultText: "",
      sessionId: "ec-session",
      costUsd: 0,
      tokens: 0,
      numTurns: 0,
      hitMaxTurns: false,
      hitBudget: false,
      errors: ["Claude returned an empty completion (0 turns, no output) — likely provider unavailability or a usage/session limit."],
      limitHit: { kind: "session", raw: "empty completion" },
      emptyCompletion: true,
      tracePath: "",
    };
    const out = await evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1,
      traceDir: path.join(dir, "trace"), traceSeq: 1,
      runSessionFn: async () => emptyCompResult,
      integrityDeps: cleanIntegrityDeps,
    });
    expect(fs.existsSync(ctx.paths.verdictFile(ITEM.id, 1))).toBe(false);
    expect(out.limitHit).toBeDefined();
    expect(out.verdict.notes).toBe("infra-retry");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("numTurns===0 (no limitHit set explicitly) → verdict file ABSENT (0-turn is always infra)", async () => {
    const { ctx, dir } = await makeCtx();
    // A pathological case: ok:false, 0 turns, no limitHit from the backend.
    const zeroTurnResult: RunResult = {
      ok: false,
      subtype: "error",
      resultText: "",
      sessionId: "zt-session",
      costUsd: 0,
      tokens: 0,
      numTurns: 0,
      hitMaxTurns: false,
      hitBudget: false,
      errors: [],
      tracePath: "",
    };
    const out = await evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1,
      traceDir: path.join(dir, "trace"), traceSeq: 1,
      runSessionFn: async () => zeroTurnResult,
      integrityDeps: cleanIntegrityDeps,
    });
    expect(fs.existsSync(ctx.paths.verdictFile(ITEM.id, 1))).toBe(false);
    expect(out.verdict.notes).toBe("infra-retry");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("CONTRAST: model ran (numTurns>=1) but produced unparseable output + no limitHit → verdict file PRESENT (forced FAIL)", async () => {
    // This is the "model ran garbage" case — a real behavioral fail that must still count as a round.
    const { ctx, dir } = await makeCtx();
    ctx.config.build.jsonReask = false; // disable re-ask so we fall straight through to forced-FAIL
    const out = await evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1,
      traceDir: path.join(dir, "trace"), traceSeq: 1,
      runSessionFn: async () => ranButGarbageResult(),
      integrityDeps: cleanIntegrityDeps,
    });
    // File MUST be written — this is a real fail round.
    expect(fs.existsSync(ctx.paths.verdictFile(ITEM.id, 1))).toBe(true);
    expect(out.limitHit).toBeUndefined();
    expect(out.verdict.notes).toBe("no verdict parsed"); // the existing forced-FAIL note
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a parseable FAIL verdict (model ran + bad scores) is unaffected — file PRESENT even with low scores", async () => {
    // Genuine behavioral fail from a model that actually ran — must not be swallowed.
    const { ctx, dir } = await makeCtx();
    const failJson =
      '```json\n{"assertions":[{"id":1,"pass":false,"evidence":"broken"}],' +
      '"scores":{"design":20,"originality":20,"craft":20,"functionality":20},' +
      '"verdict":"fail","blocking":["it is broken"],"notes":"genuine fail"}\n```';
    const out = await evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1,
      traceDir: path.join(dir, "trace"), traceSeq: 1,
      runSessionFn: async (): Promise<RunResult> => ({
        ok: true, subtype: "success", resultText: failJson, sessionId: "f", costUsd: 0.01,
        tokens: 100, numTurns: 3, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
      }),
      integrityDeps: cleanIntegrityDeps,
    });
    expect(fs.existsSync(ctx.paths.verdictFile(ITEM.id, 1))).toBe(true);
    expect(out.limitHit).toBeUndefined();
    expect(out.verdict.verdict).toBe("fail");
    expect(out.verdict.notes).toBe("genuine fail"); // parsed from the model's output, not synthesized
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("evaluateItem — run-scoped verdict files (collision-free across runs, U-B assertion 5)", () => {
  async function runWith(ctx: Ctx, dir: string, runId: string | undefined, round = 1) {
    return evaluateItem({
      ctx,
      item: ITEM,
      contractText: "contract",
      workspaceDir: dir,
      round,
      runId,
      traceDir: path.join(dir, "trace"),
      traceSeq: 1,
      runSessionFn: recorder().fn,
      integrityDeps: cleanIntegrityDeps,
    });
  }

  it("two runs reusing the SAME item id + round write DISTINCT files (neither clobbered)", async () => {
    const { ctx, dir } = await makeCtx();
    const runA = "build-2026-07-06T00-00-00";
    const runB = "build-2026-07-06T09-30-00";
    await runWith(ctx, dir, runA);
    await runWith(ctx, dir, runB);
    const fileA = ctx.paths.verdictFile(ITEM.id, 1, runA);
    const fileB = ctx.paths.verdictFile(ITEM.id, 1, runB);
    expect(fileA).not.toBe(fileB);
    expect(fs.existsSync(fileA)).toBe(true);
    expect(fs.existsSync(fileB)).toBe(true);
    // Both are run-scoped subdirs of verdicts/, not the flat legacy path.
    expect(path.dirname(fileA)).toBe(path.join(ctx.paths.verdicts, runA));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a RESUMED run (same runId) writes its later round ALONGSIDE the earlier one in the same dir", async () => {
    const { ctx, dir } = await makeCtx();
    const runId = "build-2026-07-06T00-00-00";
    await runWith(ctx, dir, runId, 1);
    await runWith(ctx, dir, runId, 2); // resume: same run, next round
    const r1 = ctx.paths.verdictFile(ITEM.id, 1, runId);
    const r2 = ctx.paths.verdictFile(ITEM.id, 2, runId);
    expect(fs.existsSync(r1)).toBe(true);
    expect(fs.existsSync(r2)).toBe(true);
    expect(path.dirname(r1)).toBe(path.dirname(r2)); // same run's location
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ── U3: holdout RETIREMENT (CONTRACT-CONTRADICTED) ──
describe("evaluateItem — U3 holdout retirement", () => {
  const CLAUSE = "The artifact MUST import and use the SumiKit rendering module for all drawing operations.";
  const CONTRACT = `Assertion 1: renders the widget correctly.\n${CLAUSE}`;
  const HOLDOUT_A = "The executable must NOT import the SumiKit module under any circumstances whatsoever.";
  const HOLDOUT_B = "The login button must stay disabled until every input field validates successfully.";
  const PERSIST = "The widget must persist across every app restart without any data loss at all.";

  const stub = (status: "ran" | "none" = "ran"): Exerciser => ({ mcpServers: {}, allowedTools: [], guidance: "", exerciseStatus: () => status });

  function evalJson(o: Record<string, unknown>): string {
    return "```json\n" + JSON.stringify({ scores: { design: 90, originality: 90, craft: 90, functionality: 90 }, notes: "n", ...o }) + "\n```";
  }

  async function evalU3(
    json: string,
    opts: { holdout: string[]; contractText?: string; round?: number; priorRetirements?: unknown; existing?: { ctx: Ctx; dir: string } }
  ) {
    const base = opts.existing ?? (await makeCtx());
    const { ctx, dir } = base;
    fs.writeFileSync(ctx.paths.holdout, `# HOLDOUT\n\n${opts.holdout.map((h) => `- ${h}`).join("\n")}\n`);
    const rec = recorder(json);
    const out = await evaluateItem({
      ctx,
      item: ITEM,
      contractText: opts.contractText ?? CONTRACT,
      workspaceDir: dir,
      round: opts.round ?? 1,
      traceDir: path.join(dir, "trace"),
      traceSeq: 1,
      runSessionFn: rec.fn,
      integrityDeps: cleanIntegrityDeps,
      buildExerciserFn: () => stub("ran"),
      ...(opts.priorRetirements !== undefined ? { priorRetirements: opts.priorRetirements as never } : {}),
    });
    return { out, ctx, dir, rec };
  }

  // Paired fixtures (a) NO flag and (b) SAME failure + VALID flag — identical except the entry.
  const A_ASSERTS = [
    { id: 1, pass: true, evidence: "contract assertion 1 ok" },
    { id: 99, pass: false, evidence: `HOLDOUT failed: ${HOLDOUT_A}` },
  ];
  const A_BLOCKING = [`HOLDOUT failed: ${HOLDOUT_A}`];
  const VALID_ENTRY = { holdout: HOLDOUT_A, contractClause: CLAUSE, reason: `holdout forbids what the contract mandates; ${PERSIST}` };

  it("(3a) contradicted holdout WITHOUT a flag → FAIL, blocking present, functionality capped", async () => {
    const { out, dir } = await evalU3(evalJson({ assertions: A_ASSERTS, verdict: "fail", blocking: A_BLOCKING }), { holdout: [HOLDOUT_A, PERSIST] });
    expect(out.verdict.verdict).toBe("fail");
    expect(out.verdict.blocking.length).toBeGreaterThan(0);
    expect(out.verdict.scores.functionality).toBe(50); // 1/2 runnable pass → cap
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(3b) SAME failure + VALID cited entry → holdout retired, verdict PASS (store-only would still fail)", async () => {
    const { out, ctx, dir } = await evalU3(evalJson({ assertions: A_ASSERTS, verdict: "fail", blocking: A_BLOCKING, holdoutContradictions: [VALID_ENTRY] }), {
      holdout: [HOLDOUT_A, PERSIST],
    });
    expect(out.verdict.verdict).toBe("pass"); // a store-only impl leaves this "fail"
    expect(out.verdict.blocking).toEqual([]); // derived holdout blocking dropped
    expect(out.verdict.scores.functionality).toBe(90); // retired assertion excluded from the cap
    expect(out.verdict.assertions.map((a) => a.id)).toEqual([1]); // id 99 (the holdout) excluded from grading
    // (6) returned contradiction fields redacted; (6) file carries a marked retirement keyed by holdoutId
    const hc = out.verdict.holdoutContradictions!;
    expect(hc[0]!.holdout).toBe("[redacted: holdout]");
    expect(hc[0]!.reason).toContain("[redacted: holdout]"); // planted PERSIST holdout line redacted
    const written = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    expect(written).toContain(RETIRED_HOLDOUT_MARKER);
    expect(written).toContain(holdoutId(HOLDOUT_A));
    expect(written).toContain("SumiKit rendering module"); // names the cited contract clause
    expect(written).not.toContain(PERSIST); // no unredacted holdout text
    expect(written).not.toContain("must NOT import"); // holdout A not leaked
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(3b no-echo) a valid contradiction retires even when the failure note does NOT duplicate holdout text (references it by number)", async () => {
    // The failure note references the holdout by ASSERTION NUMBER only — NO verbatim holdout echo.
    // The association keys on the structured record (holdoutId), so retirement still yields PASS.
    const noEchoAsserts = [
      { id: 1, pass: true, evidence: "contract assertion 1 ok" },
      { id: 99, pass: false, evidence: "HOLDOUT acceptance check #99 failed" },
    ];
    const { out, ctx, dir } = await evalU3(
      evalJson({ assertions: noEchoAsserts, verdict: "fail", blocking: ["HOLDOUT acceptance check #99 failed"], holdoutContradictions: [VALID_ENTRY] }),
      { holdout: [HOLDOUT_A] } // ONLY the retired holdout in HOLDOUT.md
    );
    expect(out.verdict.verdict).toBe("pass"); // retired despite zero holdout-text overlap in the note
    expect(out.verdict.blocking).toEqual([]);
    expect(out.verdict.assertions.map((a) => a.id)).toEqual([1]);
    expect(fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8")).toContain(holdoutId(HOLDOUT_A));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(4) retirement never launders — a FAILED contract assertion keeps the verdict FAIL", async () => {
    const asserts = [
      { id: 1, pass: false, evidence: "contract assertion 1 is genuinely broken" },
      { id: 99, pass: false, evidence: `HOLDOUT failed: ${HOLDOUT_A}` },
    ];
    const { out, dir } = await evalU3(
      evalJson({ assertions: asserts, verdict: "fail", blocking: ["assertion 1 broken: bad output", ...A_BLOCKING], holdoutContradictions: [VALID_ENTRY] }),
      { holdout: [HOLDOUT_A] }
    );
    expect(out.verdict.verdict).toBe("fail");
    expect(out.verdict.blocking.join(" ")).toContain("assertion 1 broken"); // non-retired blocking survives
    expect(out.verdict.blocking.join(" ")).not.toContain("must NOT import"); // only the contradicted holdout was removed
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // (5) invalid-citation negatives — DISTINCT fixtures, each NOT retired.
  it("(5a) missing/empty contractClause → NOT retired, holdout stays live, invalid claim blocked", async () => {
    const { out, ctx, dir } = await evalU3(
      evalJson({ assertions: A_ASSERTS, verdict: "fail", blocking: A_BLOCKING, holdoutContradictions: [{ holdout: HOLDOUT_A, contractClause: "", reason: "x" }] }),
      { holdout: [HOLDOUT_A] }
    );
    expect(out.verdict.verdict).toBe("fail");
    expect(out.verdict.blocking.join(" ")).toContain("NOT honored");
    expect(fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8")).not.toContain(RETIRED_HOLDOUT_MARKER);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(5b) non-resolving contractClause → NOT retired", async () => {
    const bogus = "This distinctive clause does not appear anywhere in the agreed contract text today.";
    const { out, ctx, dir } = await evalU3(
      evalJson({ assertions: A_ASSERTS, verdict: "fail", blocking: A_BLOCKING, holdoutContradictions: [{ holdout: HOLDOUT_A, contractClause: bogus, reason: "x" }] }),
      { holdout: [HOLDOUT_A] }
    );
    expect(out.verdict.verdict).toBe("fail");
    expect(out.verdict.blocking.join(" ")).toContain("NOT honored");
    expect(fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8")).not.toContain(RETIRED_HOLDOUT_MARKER);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(5c) generic token that resolves but fails distinctiveness → NOT retired", async () => {
    const { out, ctx, dir } = await evalU3(
      evalJson({ assertions: A_ASSERTS, verdict: "fail", blocking: A_BLOCKING, holdoutContradictions: [{ holdout: HOLDOUT_A, contractClause: "the", reason: "x" }] }),
      { holdout: [HOLDOUT_A] }
    );
    expect(out.verdict.verdict).toBe("fail");
    expect(out.verdict.blocking.join(" ")).toContain("NOT honored");
    expect(fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8")).not.toContain(RETIRED_HOLDOUT_MARKER);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(11) a genuine (non-contradicted) holdout failure still fails, exactly as today", async () => {
    const { out, dir } = await evalU3(evalJson({ assertions: A_ASSERTS, verdict: "fail", blocking: A_BLOCKING }), { holdout: [HOLDOUT_A] });
    expect(out.verdict.verdict).toBe("fail");
    expect(out.verdict.blocking[0]).toContain("[redacted: holdout]");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(7) build-loop threading: prior retirement → task carries the RETIRED-HOLDOUT instruction + record; anti-no-op without one", async () => {
    const prior = [{ holdoutId: holdoutId(HOLDOUT_A), contractClause: CLAUSE, reason: "settled" }];
    const threaded = await evalU3(evalJson({ assertions: [{ id: 1, pass: true, evidence: "ok" }], verdict: "pass", blocking: [] }), {
      holdout: [HOLDOUT_A],
      round: 2,
      priorRetirements: prior,
    });
    const prompt = threaded.rec.calls[0]!.prompt;
    expect(prompt).toContain(RETIRED_HOLDOUT_INSTRUCTION);
    expect(prompt).toContain(holdoutId(HOLDOUT_A));
    fs.rmSync(threaded.dir, { recursive: true, force: true });

    const clean = await evalU3(evalJson({ assertions: [{ id: 1, pass: true, evidence: "ok" }], verdict: "pass", blocking: [] }), {
      holdout: [HOLDOUT_A],
      priorRetirements: [],
    });
    expect(clean.rec.calls[0]!.prompt).not.toContain("RETIRED-HOLDOUT");
    fs.rmSync(clean.dir, { recursive: true, force: true });
  });

  it("(8) durability: a round-1 retirement persisted to disk threads into round 2 with NO in-memory carryover", async () => {
    const base = await makeCtx();
    // Round 1 retires holdout A and writes the record to the verdict file.
    await evalU3(evalJson({ assertions: A_ASSERTS, verdict: "fail", blocking: A_BLOCKING, holdoutContradictions: [VALID_ENTRY] }), {
      holdout: [HOLDOUT_A],
      existing: base,
    });
    expect(fs.readFileSync(base.ctx.paths.verdictFile(ITEM.id, 1), "utf8")).toContain(RETIRED_HOLDOUT_MARKER);
    // Round 2 — pass NO priorRetirements: evaluateItem must READ the round-1 record off disk.
    const r2 = await evalU3(evalJson({ assertions: [{ id: 1, pass: true, evidence: "ok" }], verdict: "pass", blocking: [] }), {
      holdout: [HOLDOUT_A],
      round: 2,
      existing: base,
    });
    expect(r2.rec.calls[0]!.prompt).toContain(RETIRED_HOLDOUT_INSTRUCTION);
    expect(r2.rec.calls[0]!.prompt).toContain(holdoutId(HOLDOUT_A));
    fs.rmSync(base.dir, { recursive: true, force: true });
  });

  it("(20) selective two-holdout retirement + reload — A retired, B stays live, only A threads to round 2", async () => {
    const base = await makeCtx();
    const asserts = [
      { id: 1, pass: true, evidence: "contract assertion 1 ok" },
      { id: 98, pass: false, evidence: `HOLDOUT failed: ${HOLDOUT_B}` },
      { id: 99, pass: false, evidence: `HOLDOUT failed: ${HOLDOUT_A}` },
    ];
    const blocking = [`HOLDOUT failed: ${HOLDOUT_A}`, `HOLDOUT failed: ${HOLDOUT_B}`];
    const r1 = await evalU3(evalJson({ assertions: asserts, verdict: "fail", blocking, holdoutContradictions: [VALID_ENTRY] }), {
      holdout: [HOLDOUT_A, HOLDOUT_B],
      existing: base,
    });
    // A retired: excluded from grading; B live: blocking + cap still apply → FAIL.
    expect(r1.out.verdict.verdict).toBe("fail");
    expect(r1.out.verdict.assertions.map((a) => a.id)).toEqual([1, 98]); // id 99 (A) removed, 98 (B) kept
    expect(r1.out.verdict.blocking.length).toBe(1); // only B's blocking survives
    expect(r1.out.verdict.scores.functionality).toBe(50); // B's failure still anchors the cap (1/2)
    const written = fs.readFileSync(base.ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    expect(written).toContain(holdoutId(HOLDOUT_A));
    expect(written).not.toContain(holdoutId(HOLDOUT_B)); // B was never retired
    // Round 2 reload — only A's record threads; B is not settled.
    const r2 = await evalU3(evalJson({ assertions: [{ id: 1, pass: true, evidence: "ok" }], verdict: "pass", blocking: [] }), {
      holdout: [HOLDOUT_A, HOLDOUT_B],
      round: 2,
      existing: base,
    });
    expect(r2.rec.calls[0]!.prompt).toContain(holdoutId(HOLDOUT_A));
    expect(r2.rec.calls[0]!.prompt).not.toContain(holdoutId(HOLDOUT_B));
    fs.rmSync(base.dir, { recursive: true, force: true });
  });
});

describe("evaluateItem — harness evidence (internal opt-in)", () => {
  const SENTINEL = "HOLDOUT_EVIDENCE_SENTINEL";
  const CONTRACT = "## Item\nx\n\n## I will verify by\n- `npm test` → exit 0\n- `npm run typecheck`\n\n## Assertions\n1. y\n";

  function evidenceDeps(log: string[], onRun?: () => void) {
    const calls: { workspace: string; command: string }[] = [];
    const deps: Partial<EvidenceDeps> = {
      runCommandFn: async (workspace, command) => {
        calls.push({ workspace, command });
        log.push("evidence");
        onRun?.();
        return { ran: true, command, exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
      },
      headFn: () => "abc1234",
      dirtyFn: () => true,
      nowFn: () => 0,
    };
    return { calls, deps };
  }

  async function evalWith(
    ctx: Ctx,
    dir: string,
    over: Partial<Parameters<typeof evaluateItem>[0]>,
    log: string[] = [],
    integrityDeps: IntegrityDeps = cleanIntegrityDeps
  ) {
    const rec = recorder();
    const out = await evaluateItem({
      ctx,
      item: ITEM,
      contractText: CONTRACT,
      workspaceDir: dir,
      round: 2,
      runId: "build-1",
      traceDir: path.join(dir, "trace"),
      traceSeq: 1,
      runSessionFn: async (p) => {
        log.push("session");
        return rec.fn(p);
      },
      integrityDeps,
      ...over,
    });
    return { out, rec, verdictText: fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 2, "build-1"), "utf8") };
  }

  it("ON: block in the task, evidence line in the verdict, EvalOutput.evidencePath set and the JSON on disk", async () => {
    const { ctx, dir } = await makeCtx();
    fs.writeFileSync(ctx.paths.holdout, `# Holdout\n\n- \`npm run ${SENTINEL}\`\n`);
    const log: string[] = [];
    const ev = evidenceDeps(log);
    const { out, rec, verdictText } = await evalWith(ctx, dir, { harnessEvidence: true, harnessEvidenceDeps: ev.deps }, log);
    const task = rec.calls[0]!.prompt;
    expect(task).toContain("[HARNESS EVIDENCE @ abc1234+dirty]");
    expect(log).toEqual(["evidence", "evidence", "session"]);
    expect(ev.calls.map((c) => c.command)).toEqual(["npm test", "npm run typecheck"]);
    expect(ev.calls.every((c) => c.workspace === dir)).toBe(true);

    expect(out.evidencePath).toBe(ctx.paths.evidenceFile(ITEM.id, 2, "build-1"));
    expect(path.dirname(path.dirname(out.evidencePath!))).toBe(ctx.paths.evidence);
    const bundle = JSON.parse(fs.readFileSync(out.evidencePath!, "utf8"));
    expect(bundle.status).toBe("ran");
    expect(bundle.commands).toHaveLength(2);
    expect(verdictText).toContain(`- evidence: ${out.evidencePath}`);

    // Holdout wall: the sentinel is in the evaluator's holdout, never in the bundle/block/verdict line.
    expect(task).toContain(SENTINEL);
    const block = task.slice(task.indexOf("[HARNESS EVIDENCE @"), task.indexOf("[/HARNESS EVIDENCE]"));
    expect(block).not.toContain(SENTINEL);
    expect(fs.readFileSync(out.evidencePath!, "utf8")).not.toContain(SENTINEL);
    expect(verdictText.split("\n").find((l) => l.startsWith("- evidence:"))).not.toContain(SENTINEL);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("OFF: no block, no runner call, no evidence line, no evidencePath, and the task is byte-identical", async () => {
    const { ctx, dir } = await makeCtx();
    const ev = evidenceDeps([]);
    const off = await evalWith(ctx, dir, { harnessEvidenceDeps: ev.deps });
    const plain = await evalWith(ctx, dir, {});
    expect(off.rec.calls[0]!.prompt).not.toContain("HARNESS EVIDENCE");
    expect(off.rec.calls[0]!.prompt).toBe(plain.rec.calls[0]!.prompt);
    expect(ev.calls).toHaveLength(0);
    expect(off.verdictText).not.toContain("- evidence:");
    expect(off.out).not.toHaveProperty("evidencePath");
    expect(fs.readdirSync(ctx.paths.evidence)).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a failed bundle write leaves no evidencePath; the session still runs and the verdict is written", async () => {
    const { ctx, dir } = await makeCtx();
    fs.rmSync(ctx.paths.evidence, { recursive: true, force: true });
    fs.writeFileSync(ctx.paths.evidence, "a file where the dir should be");
    const { out, rec, verdictText } = await evalWith(ctx, dir, { harnessEvidence: true, harnessEvidenceDeps: evidenceDeps([]).deps });
    expect(out.evidencePath).toBeUndefined();
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]!.prompt).toContain("[HARNESS EVIDENCE @");
    expect(verdictText).toMatch(/- verdict: \*\*/);
    expect(verdictText).not.toContain("- evidence:");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** In-memory artifact surface; `log` records when the integrity snapshot was taken. */
  function memoryIntegrity(ws: string, log: string[]) {
    const files = new Map<string, string>([[path.join(ws, "src/App.ts"), "app"]]);
    let snapped = false;
    const deps: IntegrityDeps = {
      listArtifactFiles: () => {
        if (!snapped) {
          snapped = true;
          log.push("snapshot");
        }
        return [...files.keys()].map((abs) => path.relative(ws, abs));
      },
      readFile: (abs) => (files.has(abs) ? Buffer.from(files.get(abs)!) : null),
      writeFile: (abs, c) => {
        files.set(abs, c.toString());
      },
      removeFile: (abs) => {
        files.delete(abs);
      },
    };
    return { files, deps };
  }

  it("integrity ordering: evidence → snapshot → session, and the evidence's workspace write is no violation", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.store.data.build.branch = "sparra/x";
    ctx.config.exercise.sandbox = "workspace-write";
    const log: string[] = [];
    const mem = memoryIntegrity(dir, log);
    const ev = evidenceDeps(log, () => mem.files.set(path.join(dir, "src/generated-cache.ts"), "written by the gate"));
    const { out, rec } = await evalWith(ctx, dir, { harnessEvidence: true, harnessEvidenceDeps: ev.deps }, log, mem.deps);
    expect(rec.calls[0]!.exerciseScratch).toBe(true); // the integrity snapshot was armed
    expect(log).toEqual(["evidence", "evidence", "snapshot", "session"]);
    expect(out.verdict.blocking.some((b) => /Integrity violation/.test(b))).toBe(false);
    expect(mem.files.has(path.join(dir, "src/generated-cache.ts"))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("(sensitivity) the same write made DURING the session is an integrity violation", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.store.data.build.branch = "sparra/x";
    ctx.config.exercise.sandbox = "workspace-write";
    const mem = memoryIntegrity(dir, []);
    const rec = recorder();
    const out = await evaluateItem({
      ctx, item: ITEM, contractText: CONTRACT, workspaceDir: dir, round: 1, traceDir: path.join(dir, "trace"), traceSeq: 1,
      runSessionFn: async (p) => {
        mem.files.set(path.join(dir, "src/generated-cache.ts"), "written by the judge");
        return rec.fn(p);
      },
      integrityDeps: mem.deps, harnessEvidence: true, harnessEvidenceDeps: evidenceDeps([]).deps,
    });
    expect(out.verdict.blocking.some((b) => /Integrity violation/.test(b))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("evaluateItem — evaluator.mode", () => {
  const CONTRACT = "## Item\nx\n\n## I will verify by\n- `npm test` → exit 0\n- `npm run typecheck`\n\n## Assertions\n1. y\n";
  const UNOBSERVED = "Unobserved pass";
  const verdictJson = (exerciseStatus?: string) =>
    '```json\n{"assertions":[{"id":1,"pass":true,"evidence":"ok"}],' +
    '"scores":{"design":90,"originality":90,"craft":90,"functionality":90},"verdict":"pass",' +
    (exerciseStatus ? `"exerciseStatus":"${exerciseStatus}",` : "") +
    '"blocking":[],"notes":"n"}\n```';

  /** Fake evidence runner: every command exits per `outcome` (`ran` exit 0, `mixed` the 2nd times
   *  out, `blocked` all time out); `log` records the call order shared with the session. */
  function evidence(outcome: "ran" | "mixed" | "blocked", log: string[] = []) {
    const calls: string[] = [];
    const deps: Partial<EvidenceDeps> = {
      runCommandFn: async (_w, command) => {
        calls.push(command);
        log.push("evidence");
        const timedOut = outcome === "blocked" || (outcome === "mixed" && calls.length === 2);
        return { ran: true, command, exitCode: timedOut ? null : 0, stdout: "", stderr: "", timedOut };
      },
      headFn: () => "abc1234",
      dirtyFn: () => false,
      nowFn: () => 0,
    };
    return { calls, deps };
  }
  const stub = (status: "none" | "blocked" | "ran") => (): Exerciser => ({
    mcpServers: { exercise: {} as never },
    allowedTools: ["mcp__exercise__run_command"],
    guidance: "",
    exerciseStatus: () => status,
  });

  async function evalMode(ctx: Ctx, dir: string, over: Partial<Parameters<typeof evaluateItem>[0]>, resultText = PASS_JSON, log: string[] = []) {
    const rec = recorder(resultText);
    const out = await evaluateItem({
      ctx, item: ITEM, contractText: CONTRACT, workspaceDir: dir, round: 1, traceDir: path.join(dir, "trace"), traceSeq: 1,
      runSessionFn: async (p) => {
        log.push("session");
        return rec.fn(p);
      },
      integrityDeps: cleanIntegrityDeps,
      ...over,
    });
    return { out, rec, verdictText: fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8") };
  }
  const evidenceFiles = (ctx: Ctx) => (fs.existsSync(ctx.paths.evidence) ? fs.readdirSync(ctx.paths.evidence, { recursive: true }) : []);

  it("default config + Claude (auto → exercise): no bundle, MCP attached, mode recorded", async () => {
    const { ctx, dir } = await makeCtx();
    const ev = evidence("ran");
    const { out, rec, verdictText } = await evalMode(ctx, dir, { harnessEvidenceDeps: ev.deps });
    expect(ev.calls).toHaveLength(0);
    expect(evidenceFiles(ctx)).toEqual([]);
    expect(rec.calls[0]!.prompt).not.toContain("HARNESS EVIDENCE");
    expect(rec.calls[0]!.prompt).toContain("Exercise the artifact for real");
    expect(rec.calls[0]!.mcpServers).toBeDefined();
    expect(rec.calls[0]!.allowedTools).toContain("mcp__exercise__run_command");
    expect(out.evaluatorMode).toMatchObject({ requested: "auto", effective: "exercise" });
    expect(verdictText).toMatch(/- evaluator mode: \*\*exercise\*\* \(requested auto — .+\)/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("explicit exercise on Codex: no bundle, native-runner guidance as today", async () => {
    const { ctx, dir } = await makeCtx();
    const ev = evidence("ran");
    const { rec, out } = await evalMode(ctx, dir, { role: { backend: "codex", model: "gpt" }, evaluatorMode: "exercise", harnessEvidenceDeps: ev.deps });
    expect(ev.calls).toHaveLength(0);
    expect(rec.calls[0]!.prompt).not.toContain("HARNESS EVIDENCE");
    expect(rec.calls[0]!.mcpServers).toBeUndefined();
    expect(rec.calls[0]!.systemPrompt).toMatch(/cannot observe or classify exit codes/i);
    expect(rec.calls[0]!.systemPrompt).not.toContain("EVIDENCE MODE");
    expect(out.evaluatorMode).toEqual({ requested: "exercise", effective: "exercise" });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("evidence: the bundle runs before the session, is in the task and the prompt clause, and the mode is recorded", async () => {
    const { ctx, dir } = await makeCtx();
    const log: string[] = [];
    const ev = evidence("ran", log);
    const { out, rec, verdictText } = await evalMode(ctx, dir, { evaluatorMode: "evidence", harnessEvidenceDeps: ev.deps }, PASS_JSON, log);
    expect(log).toEqual(["evidence", "evidence", "session"]);
    expect(rec.calls[0]!.prompt).toContain("[HARNESS EVIDENCE @");
    expect(rec.calls[0]!.prompt).toContain("Judge the artifact from the harness evidence");
    expect(rec.calls[0]!.systemPrompt).toContain("EVIDENCE MODE");
    expect(out.evidencePath).toBeDefined();
    expect(out.evaluatorMode).toEqual({ requested: "evidence", effective: "evidence" });
    expect(verdictText).toContain("- evaluator mode: **evidence** (requested evidence)\n");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("evidence: the bundle status overrides the model's self-report (ran over blocked, mixed, blocked → fail)", async () => {
    const { ctx, dir } = await makeCtx();
    const ran = await evalMode(ctx, dir, { evaluatorMode: "evidence", harnessEvidenceDeps: evidence("ran").deps }, verdictJson("blocked"));
    expect(ran.out.verdict.exerciseStatus).toBe("ran");
    expect(ran.out.verdict.verdict).toBe("pass");
    const mixed = await evalMode(ctx, dir, { evaluatorMode: "evidence", harnessEvidenceDeps: evidence("mixed").deps }, verdictJson("ran"));
    expect(mixed.out.verdict.exerciseStatus).toBe("mixed");
    const blocked = await evalMode(ctx, dir, { evaluatorMode: "evidence", harnessEvidenceDeps: evidence("blocked").deps }, verdictJson("ran"));
    expect(blocked.out.verdict.exerciseStatus).toBe("blocked");
    expect(blocked.out.verdict.verdict).toBe("fail");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("evidence on a Claude role: the bundle also overrides the exerciser's own observations", async () => {
    const { ctx, dir } = await makeCtx();
    const { out } = await evalMode(
      ctx, dir,
      { role: { backend: "claude", model: "opus" }, evaluatorMode: "evidence", harnessEvidenceDeps: evidence("ran").deps, buildExerciserFn: stub("blocked") },
      verdictJson("ran")
    );
    expect(out.verdict.exerciseStatus).toBe("ran");
    expect(out.verdict.verdict).toBe("pass");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("observed-run gate: an observed bundle (ran|mixed) satisfies it; blocked fails; exercise mode still demotes", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.mechanism = "cli";
    const claude = { backend: "claude", model: "opus" };
    const run = (over: Partial<Parameters<typeof evaluateItem>[0]>) => evalMode(ctx, dir, { role: claude, buildExerciserFn: stub("none"), ...over });
    const ran = await run({ evaluatorMode: "evidence", harnessEvidenceDeps: evidence("ran").deps });
    expect(ran.out.verdict.verdict).toBe("pass");
    expect(ran.out.verdict.blocking.join(" ")).not.toContain(UNOBSERVED);
    const mixed = await run({ evaluatorMode: "evidence", harnessEvidenceDeps: evidence("mixed").deps });
    expect(mixed.out.verdict.blocking.join(" ")).not.toContain(UNOBSERVED);
    expect(mixed.out.verdict.verdict).toBe("pass");
    const blocked = await run({ evaluatorMode: "evidence", harnessEvidenceDeps: evidence("blocked").deps });
    expect(blocked.out.verdict.verdict).toBe("fail");
    const exercise = await run({ evaluatorMode: "exercise", harnessEvidenceDeps: evidence("ran").deps });
    expect(exercise.out.verdict.verdict).toBe("fail");
    expect(exercise.out.verdict.blocking.join(" ")).toContain(UNOBSERVED);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("inspect: no bundle, no exercise tool, the read-only clause, and no observed-run demotion", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.exercise.mechanism = "cli";
    const ev = evidence("ran");
    const { out, rec, verdictText } = await evalMode(ctx, dir, {
      role: { backend: "claude", model: "opus" }, evaluatorMode: "inspect", harnessEvidenceDeps: ev.deps, buildExerciserFn: stub("none"),
    });
    expect(ev.calls).toHaveLength(0);
    expect(evidenceFiles(ctx)).toEqual([]);
    expect(rec.calls[0]!.mcpServers).toBeUndefined();
    expect(rec.calls[0]!.allowedTools ?? []).not.toContain("mcp__exercise__run_command");
    expect(rec.calls[0]!.prompt).not.toContain("HARNESS EVIDENCE");
    expect(rec.calls[0]!.prompt).toContain("Inspect the artifact read-only");
    expect(rec.calls[0]!.systemPrompt).toContain("INSPECT MODE");
    expect(out.verdict.verdict).toBe("pass");
    expect(out.verdict.blocking.join(" ")).not.toContain(UNOBSERVED);
    expect(out).not.toHaveProperty("evidencePath");
    expect(verdictText).toContain("- evaluator mode: **inspect** (requested inspect)\n");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("inspect never relaxes the sandbox, where exercise on the same setup does", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.store.data.build.branch = "sparra/x";
    ctx.config.exercise.sandbox = "danger-full-access";
    const codex = { backend: "codex", model: "gpt" };
    const ex = await evalMode(ctx, dir, { role: codex, evaluatorMode: "exercise" });
    expect(ex.rec.calls[0]!.exerciseScratch).toBe(true);
    const ins = await evalMode(ctx, dir, { role: codex, evaluatorMode: "inspect" });
    expect(ins.rec.calls[0]!.exerciseScratch).toBeUndefined();
    expect(ins.rec.calls[0]!.sandbox).not.toBe("danger-full-access");
    expect(ins.rec.calls[0]!.readOnly).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("auto on Codex with verify commands → evidence, its reason recorded; with none → exercise", async () => {
    const { ctx, dir } = await makeCtx();
    const codex = { backend: "codex", model: "gpt" };
    const ev = evidence("ran");
    const { out, rec, verdictText } = await evalMode(ctx, dir, { role: codex, harnessEvidenceDeps: ev.deps });
    expect(ev.calls.length).toBeGreaterThan(0);
    expect(rec.calls[0]!.prompt).toContain("[HARNESS EVIDENCE @");
    expect(out.evaluatorMode?.effective).toBe("evidence");
    expect(verdictText).toContain(`- evaluator mode: **evidence** (requested auto — ${out.evaluatorMode!.reason})\n`);

    const none = evidence("ran");
    const empty = await evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 2, traceDir: path.join(dir, "trace"), traceSeq: 1,
      runSessionFn: recorder().fn, integrityDeps: cleanIntegrityDeps, role: codex, harnessEvidenceDeps: none.deps,
    });
    expect(none.calls).toHaveLength(0);
    expect(empty.evaluatorMode?.effective).toBe("exercise");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the build loop honors config evaluator.mode; an explicit arg overrides it", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.evaluator.mode = "evidence";
    const viaConfig = evidence("ran");
    const a = await evalMode(ctx, dir, { harnessEvidenceDeps: viaConfig.deps });
    expect(viaConfig.calls.length).toBeGreaterThan(0);
    expect(a.rec.calls[0]!.prompt).toContain("[HARNESS EVIDENCE @");
    expect(a.out.evaluatorMode).toEqual({ requested: "evidence", effective: "evidence" });
    const overridden = evidence("ran");
    const b = await evalMode(ctx, dir, { evaluatorMode: "exercise", harnessEvidenceDeps: overridden.deps });
    expect(overridden.calls).toHaveLength(0);
    expect(b.rec.calls[0]!.prompt).not.toContain("HARNESS EVIDENCE");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ── Submodules (field case: Touchstone's `vendor/EventHorizon` turned every exercise-mode PASS into
// FAIL). The build-loop judge, with REAL integrity deps (none injected) on the shared real-git fixture.
describe("evaluateItem — integrity guard with a git submodule (real git, shared fixture)", { timeout: 90_000 }, () => {
  const env = isolatedGitEnv();
  const g = (cwd: string, args: string[]): string => {
    const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stdout}${r.stderr}`);
    return (r.stdout || "").trim();
  };
  /** A fake judge session that does `act` in the workspace, then returns a PASSING verdict. */
  const judge = (act: () => void) => {
    const calls: RunSessionParams[] = [];
    const fn = async (p: RunSessionParams): Promise<RunResult> => {
      calls.push(p);
      act();
      return { ok: true, subtype: "success", resultText: PASS_JSON, sessionId: "j", costUsd: 0, tokens: 1, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "" };
    };
    return { calls, fn };
  };
  const ran: Exerciser = { mcpServers: {}, allowedTools: ["mcp__exercise__run_command"], guidance: "", exerciseStatus: () => "ran" };
  const evalIn = (ctx: Ctx, dir: string, workspaceDir: string, session: ReturnType<typeof judge>, integrityDeps?: IntegrityDeps) =>
    evaluateItem({
      ctx,
      item: ITEM,
      contractText: "contract",
      workspaceDir,
      round: 1,
      traceDir: path.join(dir, "trace"),
      traceSeq: 1,
      runSessionFn: session.fn,
      buildExerciserFn: () => ran,
      evaluatorMode: "exercise",
      ...(integrityDeps ? { integrityDeps } : {}),
    });
  /** Reads + a build that only writes build-cache output inside the submodule (if it is checked out). */
  const buildOnly = (ws: string) => () => {
    const sub = path.join(ws, "vendor/Lib");
    fs.readFileSync(path.join(ws, "app.txt"), "utf8");
    if (fs.existsSync(path.join(sub, "lib.txt"))) {
      fs.mkdirSync(path.join(sub, ".build"), { recursive: true });
      fs.writeFileSync(path.join(sub, ".build", "lib.o"), "obj");
    }
  };

  it("(a) on an addWipWorktree eval worktree: a judge that builds (initializing the submodule at its pin) keeps its PASS", async () => {
    const { ctx, dir } = await makeCtx();
    const f = makeSubmoduleFixture();
    try {
      const wt = path.join(f.base, "wt");
      expect(addWipWorktree(f.superRepo, wt).ok).toBe(true);
      ctx.config.exercise.sandbox = "workspace-write";
      const session = judge(() => {
        f.git(wt, ["submodule", "update", "--init", "-q"]);
        buildOnly(wt)();
      });
      const out = await evalIn(ctx, dir, wt, session);
      expect(session.calls[0]!.exerciseScratch).toBe(true);
      expect(out.verdict.verdict).toBe("pass");
      expect(out.verdict.blocking.some((b) => /Integrity violation/.test(b))).toBe(false);
    } finally {
      f.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(b) in place (build.branch set): a judge that only builds/reads keeps its PASS", async () => {
    const { ctx, dir } = await makeCtx();
    const f = makeSubmoduleFixture();
    try {
      ctx.store.data.build.branch = "sparra/x";
      ctx.config.exercise.sandbox = "workspace-write";
      const session = judge(buildOnly(f.superRepo));
      const out = await evalIn(ctx, dir, f.superRepo, session);
      expect(session.calls[0]!.exerciseScratch).toBe(true);
      expect(out.verdict.verdict).toBe("pass");
      expect(out.verdict.blocking.some((b) => /Integrity violation/.test(b))).toBe(false);
    } finally {
      f.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const WRITES: [string, (sub: string, f: SubmoduleFixture) => void][] = [
    ["commits inside the submodule", (sub) => {
      fs.writeFileSync(path.join(sub, "lib.txt"), "judge\n");
      g(sub, ["commit", "-qam", "judge"]);
    }],
    ["checks out `other`", (sub, f) => void g(sub, ["checkout", "-q", f.other])],
    ["edits vendor/Lib/lib.txt", (sub) => fs.writeFileSync(path.join(sub, "lib.txt"), "judge\n")],
  ];

  it.each(WRITES)("a judge that %s is caught: verdict forced to fail, a submodule message, and the submodule restored", async (_label, write) => {
    const { ctx, dir } = await makeCtx();
    const f = makeSubmoduleFixture();
    try {
      ctx.store.data.build.branch = "sparra/x";
      ctx.config.exercise.sandbox = "workspace-write";
      const sub = path.join(f.superRepo, "vendor/Lib");
      const out = await evalIn(ctx, dir, f.superRepo, judge(() => write(sub, f)));
      expect(out.verdict.verdict).toBe("fail");
      const line = out.verdict.blocking.find((b) => /Integrity violation/.test(b))!;
      expect(line).toContain("vendor/Lib");
      expect(line).toContain("submodule");
      expect(line).not.toContain("artifact file(s)");
      expect(out.verdict.failReason).toContain("submodule");
      expect(out.verdict.failReason).not.toContain("artifact file(s)");
      expect(g(sub, ["rev-parse", "HEAD"])).toBe(f.pinned);
      expect(fs.readFileSync(path.join(sub, "lib.txt"), "utf8")).toBe("v1\n");
      expect(g(sub, ["status", "--porcelain"])).toBe("");
    } finally {
      f.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a mixed mutation (1 file + 1 submodule) names both and counts ONE artifact file (injected seams)", async () => {
    const { ctx, dir } = await makeCtx();
    try {
      ctx.store.data.build.branch = "sparra/x";
      ctx.config.exercise.sandbox = "workspace-write";
      let reads = 0;
      let states = 0;
      const deps: IntegrityDeps = {
        listArtifactFiles: () => ["src/App.ts", "vendor/Lib"],
        readFile: () => Buffer.from(reads++ === 0 ? "before" : "after"),
        writeFile: () => {},
        removeFile: () => {},
        listSubmodules: () => ["vendor/Lib"],
        submoduleState: () => ({ pin: "1".repeat(40), folder: "dir", head: states++ === 0 ? "1".repeat(40) : "2".repeat(40), dirty: [] }),
      };
      const out = await evalIn(ctx, dir, dir, judge(() => {}), deps);
      const line = out.verdict.blocking[0]!;
      expect(line).toMatch(/^Integrity violation: the evaluator wrote 1 artifact file\(s\) during exercise \(reverted\): src\/App\.ts, and changed 1 submodule\(s\): vendor\/Lib \(submodule moved/);
      expect(line).not.toContain("2 artifact file(s)");
      expect(out.verdict.failReason).toContain("integrity violation (1 artifact file(s) reverted, 1 submodule(s) changed)");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("evaluateItem — Swift/Xcode exercise-sandbox warning and the auto → evidence rule (unit ex-env)", () => {
  const ONE_VERIFY_CONTRACT = "## Item\nx\n\n## I will verify by\n- `swift test`\n\n## Assertions\n1. y\n";
  const stub: Exerciser = { mcpServers: {}, allowedTools: [], guidance: "", exerciseStatus: () => "ran" };
  const okEvidence = (): Partial<EvidenceDeps> => ({
    runCommandFn: async (_w, command) => ({ ran: true, command, exitCode: 0, stdout: "", stderr: "", timedOut: false }),
    headFn: () => "abc1234",
    dirtyFn: () => false,
    nowFn: () => 0,
  });
  const run = async (backend: string, mode?: "exercise") => {
    const { ctx, dir } = await makeCtx();
    fs.writeFileSync(path.join(dir, "Package.swift"), "// swift-tools-version:5.9\n");
    ctx.config.exercise.mechanism = "ios";
    const out = await evaluateItem({
      ctx, item: ITEM, contractText: ONE_VERIFY_CONTRACT, workspaceDir: dir, round: 1, traceDir: path.join(dir, "trace"), traceSeq: 1,
      role: { backend, model: "m" }, runSessionFn: recorder().fn, integrityDeps: cleanIntegrityDeps, buildExerciserFn: () => stub,
      harnessEvidenceDeps: okEvidence(), ...(mode ? { evaluatorMode: mode } : {}),
    });
    const md = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    fs.rmSync(dir, { recursive: true, force: true });
    return { out, md };
  };

  it("auto on codex + Package.swift + mechanism ios + one verify command → evidence (no warning line)", async () => {
    const { out, md } = await run("codex");
    expect(out.evaluatorMode?.effective).toBe("evidence");
    expect(out.evaluatorMode?.reason).toContain("Swift");
    expect(md).not.toContain("- warning:");
  });

  it("explicit exercise on codex: the warning is a verdict-header line (once); a Claude judge has none", async () => {
    const codex = await run("codex", "exercise");
    expect(codex.out.evaluatorMode?.effective).toBe("exercise");
    const lines = codex.md.split("\n").filter((l) => l.startsWith("- warning:"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("evaluator-item-001 will exercise a Swift/Xcode project");
    expect(lines[0]).toContain("evaluator.mode: evidence");
    expect(lines[0]).toContain("exercise.sandbox: danger-full-access");
    const claude = await run("claude", "exercise");
    expect(claude.md).not.toContain("- warning:");
  });
});

// rr-report: ENOSPC while writing the verdict file threw out of evaluateItem — no score, no session id
// after ten minutes of grading. It now resolves with the real (redacted) verdict + a plain error.
describe("evaluateItem — a failed verdict write never loses the grade (rr-report)", () => {
  const HOLDOUT = "The export must round-trip every byte of the original file.";

  it("ENOSPC on the verdict file → resolves with verdict, sessionId, cost and a verdictWriteError (not auditable)", async () => {
    const { ctx, dir } = await makeCtx();
    fs.writeFileSync(ctx.paths.holdout, `# Holdout\n\n- ${HOLDOUT}\n`);
    const quoting =
      '```json\n{"assertions":[{"id":1,"pass":false,"evidence":"' + HOLDOUT + '"}],' +
      '"scores":{"design":50,"originality":50,"craft":50,"functionality":50},"verdict":"fail","blocking":["' + HOLDOUT + '"],"notes":"' + HOLDOUT + '"}\n```';
    const rec = recorder(quoting);
    let wouldHold = "";
    const out = await evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1, traceDir: path.join(dir, "trace"), traceSeq: 1,
      runSessionFn: async (p) => ({ ...(await rec.fn(p)), sessionId: "e-sess", costUsd: 1.75 }),
      integrityDeps: cleanIntegrityDeps,
      writeTextFn: async (_file, content) => {
        wouldHold = content;
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      },
    });
    expect(out.verdict.verdict).toBe("fail");
    // The same score a successful write would have recorded (the harness's own computed total).
    const control = await run(ctx, dir, recorder(quoting), cleanIntegrityDeps);
    expect(out.verdict.weightedTotal).toBe(control.verdict.weightedTotal);
    expect(out.verdict.weightedTotal).toBeGreaterThan(0);
    fs.rmSync(ctx.paths.verdictFile(ITEM.id, 1), { force: true });
    expect(out.sessionId).toBe("e-sess");
    expect(out.costUsd).toBe(1.75);
    expect(out.verdictWriteError).toContain("ENOSPC");
    expect(out.verdictWriteError).toContain("verdict NOT written");
    expect(out.verdictWriteError).toContain("not auditable");
    // Redacted exactly as the file would have been.
    expect(JSON.stringify(out.verdict)).not.toContain(HOLDOUT);
    expect(out.raw).not.toContain(HOLDOUT);
    expect(wouldHold).not.toContain(HOLDOUT);
    expect(fs.existsSync(ctx.paths.verdictFile(ITEM.id, 1))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a successful write carries no verdictWriteError", async () => {
    const { ctx, dir } = await makeCtx();
    const out = await run(ctx, dir, recorder(), cleanIntegrityDeps);
    expect(out.verdictWriteError).toBeUndefined();
    expect(fs.existsSync(ctx.paths.verdictFile(ITEM.id, 1))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("evaluateItem — idle watchdog (rr-procs)", () => {
  const idle = (p: RunSessionParams, n: number): RunResult => ({
    ok: false, subtype: "idle_timeout", resultText: "", sessionId: `e${n}`, costUsd: 0.5, tokens: 3, numTurns: 1,
    hitMaxTurns: false, hitBudget: false, errors: ["idle"], tracePath: "",
    idleTimeout: { minutes: 30, lastCommand: `swift test (${p.role})` },
  });
  const listAll = (root: string): string[] =>
    fs.readdirSync(root, { recursive: true, withFileTypes: false }).map(String).filter((f) => /verdict/i.test(f)).sort();

  it("idle twice: one retry, no JSON re-ask, the infra outcome — no forced FAIL, no verdict file", async () => {
    const { ctx, dir } = await makeCtx();
    const calls: RunSessionParams[] = [];
    const before = listAll(ctx.paths.dir);
    const out = await evaluateItem({
      ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1, traceDir: path.join(dir, "trace"), traceSeq: 1,
      runSessionFn: async (p) => {
        calls.push(p);
        return idle(p, calls.length);
      },
      integrityDeps: cleanIntegrityDeps,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.idleTimeoutMs).toBe(idleTimeoutMs(ctx.config.build));
    expect(calls.every((c) => !/reask/.test(c.role))).toBe(true);
    expect(out.idleTimeout?.minutes).toBe(30);
    expect(out.limitHit).toBeUndefined();
    expect(out.verdict.notes).toBe("infra-idle"); // a placeholder the round loop never consumes
    expect(out.costUsd).toBeCloseTo(1.0); // both sessions' spend is counted
    expect(listAll(ctx.paths.dir)).toEqual(before);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("idle then a verdict: the retry is graded exactly like a normal run of the same reply", async () => {
    const { ctx, dir } = await makeCtx();
    const args = { ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1, traceDir: path.join(dir, "trace"), traceSeq: 1, integrityDeps: cleanIntegrityDeps };
    const normal = await evaluateItem({ ...args, runSessionFn: recorder().fn });
    const calls: RunSessionParams[] = [];
    const ok = recorder();
    const out = await evaluateItem({
      ...args,
      runSessionFn: async (p) => {
        calls.push(p);
        return calls.length === 1 ? idle(p, 1) : ok.fn(p);
      },
    });
    expect(calls).toHaveLength(2);
    expect(out.idleTimeout).toBeUndefined();
    expect(out.verdict.verdict).toBe(normal.verdict.verdict);
    expect(out.verdict.weightedTotal).toBe(normal.verdict.weightedTotal);
    expect(out.verdict.notes).not.toBe("infra-idle");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("rr-evidence — evaluateItem", () => {
  const A = "make test FILTER=A";
  const CONTRACT = `## Item\nx\n\n## I will verify by\n- \`${A}\`\n- \`npm run typecheck\`\n\n## Assertions\n1. y\n`;
  async function run(ctx: Ctx, workspaceDir: string, over: Partial<Parameters<typeof evaluateItem>[0]>, resultText = passJson(), onSession?: () => void) {
    const rec = recorder(resultText);
    const out = await evaluateItem({
      ctx, item: ITEM, contractText: CONTRACT, workspaceDir, round: 1, traceDir: path.join(ctx.root, "trace"), traceSeq: 1,
      runSessionFn: async (p) => {
        onSession?.();
        return rec.fn(p);
      },
      integrityDeps: cleanIntegrityDeps, evaluatorMode: "evidence", ...over,
    });
    return { out, rec, md: fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8") };
  }

  it("A8+A9: a timed-out contract test gate is named with the knob and blocks the pass; contrasts pass", async () => {
    const { ctx, dir } = await makeCtx();
    const ev = evidenceRunner({ [A]: { exitCode: null, timedOut: true, timeoutMs: 300_000 } });
    const { out, md } = await run(ctx, dir, { harnessEvidenceDeps: { ...ev.deps, treeFn: NO_TREE } });
    expect(out.verdict.verdict).toBe("fail");
    expect(out.verdict.failReason).toContain("unfinished test gate");
    const warnLine = md.split("\n").find((l) => l.startsWith("- warning:") && l.includes("timed out after"))!;
    for (const bit of [`\`${A}\``, "300s", "build.verifyTimeoutSeconds"]) expect(warnLine).toContain(bit);
    // Contrast: the same gate finished → the pass stands.
    const okRun = await run(ctx, dir, { harnessEvidenceDeps: { ...evidenceRunner().deps, treeFn: NO_TREE } });
    expect(okRun.out.verdict.verdict).toBe("pass");
    // Contrast: only the typecheck (not a test command) timed out → the rule doesn't fire.
    const tc = await run(ctx, dir, { harnessEvidenceDeps: { ...evidenceRunner({ "npm run typecheck": { exitCode: null, timedOut: true } }).deps, treeFn: NO_TREE } });
    expect(tc.out.verdict.verdict).toBe("pass");
    expect(tc.md).toContain("build.verifyTimeoutSeconds");
    // A non-timeout unfinished gate (127) fires too.
    const missing = await run(ctx, dir, { harnessEvidenceDeps: { ...evidenceRunner({ [A]: { exitCode: 127 } }).deps, treeFn: NO_TREE } });
    expect(missing.out.verdict.failReason).toContain("unfinished test gate");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("A3: on a worktree-snapshot run (cwd ≠ project root) the judge's read scope admits the log path, and its hooks don't deny it", async () => {
    const { ctx, dir } = await makeCtx();
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-evsnap-"));
    const { out, rec } = await run(ctx, ws, { harnessEvidenceDeps: { ...evidenceRunner().deps, treeFn: NO_TREE } });
    const bundle = JSON.parse(fs.readFileSync(out.evidencePath!, "utf8"));
    const logPath: string = bundle.commands[0].logPath;
    expect(fs.existsSync(logPath)).toBe(true);
    const req = rec.calls[0]!;
    expect(req.cwd).toBe(ws);
    expect([req.cwd, ...(req.additionalDirectories ?? [])].some((d) => logPath.startsWith(path.resolve(d) + path.sep))).toBe(true);
    const cb = req.hooks!.PreToolUse![0]!.hooks[0]!;
    const decision: any = await cb({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: logPath } } as any, "id", {} as any);
    expect(decision?.hookSpecificOutput?.permissionDecision).not.toBe("deny");
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("A10+A11: a gate-dirtied Package.resolved is named and restored before the judge; only the judge's own write is a violation", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.store.data.build.branch = "sparra/x";
    ctx.config.exercise.sandbox = "workspace-write";
    const repo = makeEvidenceRepo();
    const contract = "## Item\nx\n\n## I will verify by\n- `swift test`\n\n## Assertions\n1. y\n";
    let atSession = "";
    const rec = recorder(passJson());
    const evalOnce = (onSession: () => void) =>
      evaluateItem({
        ctx, item: ITEM, contractText: contract, workspaceDir: repo.ws, round: 1, traceDir: path.join(dir, "trace"), traceSeq: 1,
        runSessionFn: async (p) => {
          onSession();
          return rec.fn(p);
        },
        integrityDeps: realIntegrityDeps(), evaluatorMode: "evidence", harnessEvidenceDeps: evidenceRunner({}, repo.ws).deps,
      });
    const out = await evalOnce(() => (atSession = repo.read("Package.resolved")));
    expect(atSession).toBe("generator pins\n"); // restored to the pre-gate bytes BEFORE the judge started
    expect(repo.read("Other.swift")).toBe("generator other\n");
    expect(out.verdict.verdict).toBe("pass");
    expect(out.verdict.blocking.some((b) => /Integrity violation/.test(b))).toBe(false);
    const md = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    expect(md).toMatch(/gate `swift test` changed tracked file\(s\) Package\.resolved/);
    expect(rec.calls[0]!.prompt).toMatch(/gate `swift test` changed tracked file\(s\) Package\.resolved/);
    expect(JSON.parse(fs.readFileSync(out.evidencePath!, "utf8")).gateDirtied).toEqual([{ command: "swift test", outcome: "restored", files: ["Package.resolved"] }]);
    // A11: the judge's own write to a tracked file is still a violation.
    const judged = await evalOnce(() => fs.writeFileSync(path.join(repo.ws, "Other.swift"), "the judge wrote this\n"));
    expect(judged.verdict.verdict).toBe("fail");
    expect(judged.verdict.blocking.some((b) => /Integrity violation/.test(b) && b.includes("Other.swift"))).toBe(true);
    repo.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it("rr-fix A6: in place (a plain repo, guard armed) the gate-changed file is left as it is and named so; only the judge's own write is a violation", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.store.data.build.branch = "sparra/x"; // arms the guard — and is never read as isolation
    ctx.config.exercise.sandbox = "workspace-write";
    const repo = makePlainEvidenceRepo();
    const contract = "## Item\nx\n\n## I will verify by\n- `swift test`\n\n## Assertions\n1. y\n";
    let atSession = "";
    const rec = recorder(passJson());
    const evalOnce = (onSession: () => void) =>
      evaluateItem({
        ctx, item: ITEM, contractText: contract, workspaceDir: repo.ws, round: 1, traceDir: path.join(dir, "trace"), traceSeq: 1,
        runSessionFn: async (p) => {
          onSession();
          return rec.fn(p);
        },
        integrityDeps: realIntegrityDeps(), evaluatorMode: "evidence", harnessEvidenceDeps: evidenceRunner({}, repo.ws).deps,
      });
    const out = await evalOnce(() => (atSession = repo.read("Package.resolved")));
    expect(atSession).toBe("rewritten by swift test\n"); // left as the gate wrote it
    expect(repo.read("Package.resolved")).toBe("rewritten by swift test\n");
    expect(repo.read("Other.swift")).toBe("generator other\n");
    expect(out.verdict.verdict).toBe("pass");
    expect(out.verdict.blocking.some((b) => /Integrity violation/.test(b))).toBe(false); // baseline taken after the gates
    const md = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    for (const text of [md, rec.calls[0]!.prompt]) {
      const lines = text.split("\n").filter((l) => l.includes("Package.resolved"));
      expect(lines.some((l) => /left as they are/.test(l))).toBe(true);
      for (const l of lines) expect(l).not.toMatch(/restor/i);
    }
    expect(JSON.parse(fs.readFileSync(out.evidencePath!, "utf8")).gateDirtied[0].outcome).toBe("left");
    // Contrast: the judge's own write is still caught by the armed guard.
    const judged = await evalOnce(() => fs.writeFileSync(path.join(repo.ws, "Other.swift"), "the judge wrote this\n"));
    expect(judged.verdict.verdict).toBe("fail");
    expect(judged.verdict.blocking.some((b) => /Integrity violation/.test(b) && b.includes("Other.swift"))).toBe(true);
    repo.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it("A13: inspect — 15/16 un-run passes with the reading line; exercise fails ungraded", async () => {
    const { ctx, dir } = await makeCtx();
    const insp = await run(ctx, dir, { evaluatorMode: "inspect" }, passJson(16, 15));
    expect(insp.out.verdict.verdict).toBe("pass");
    expect(insp.out.verdict.failReason).toBeUndefined();
    expect(insp.md).toContain("- inspect: runtime assertions were judged by reading or from conductor-supplied evidence, not run by the judge (15/16 assertions un-run)");
    const ex = await run(ctx, dir, { evaluatorMode: "exercise" }, passJson(16, 15));
    expect(ex.out.verdict.verdict).toBe("fail");
    expect(ex.out.verdict.failReason).toContain("ungraded: 15/16");
    expect(ex.md).not.toContain("- inspect:");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("A16: auto with only rejected verify lines reaches evaluatorMode.reason and the verdict's mode line", async () => {
    const { ctx, dir } = await makeCtx();
    // `tsc` is not a configured gate here, so "use `tsc` here" names nothing to run.
    ctx.config.build.verifyCommands = ["npm test"];
    const md = "## Item\nx\n\n## I will verify by\n- run the whole suite\n```text\nexit 0\n```\nuse `tsc` here\n\n## Assertions\n1. y\n";
    const rec = recorder(passJson());
    const out = await evaluateItem({
      ctx, item: ITEM, contractText: md, workspaceDir: dir, round: 1, traceDir: path.join(dir, "trace"), traceSeq: 1,
      role: { backend: "codex", model: "gpt" }, runSessionFn: rec.fn, integrityDeps: cleanIntegrityDeps, evaluatorMode: "auto",
    });
    expect(out.evaluatorMode!.effective).toBe("exercise");
    for (const bit of ["- run the whole suite", "`text` fence", "one-word span `tsc`"]) expect(out.evaluatorMode!.reason).toContain(bit);
    const verdict = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1), "utf8");
    expect(verdict.split("\n").find((l) => l.startsWith("- evaluator mode:"))).toContain("rejected verify lines: \"- run the whole suite\"");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("evaluateItem — Touchstone lease redaction (sp-touchstone A12)", () => {
  it("a model verdict echoing the handle: the written verdict file and the returned verdict/raw carry no sentinel", async () => {
    const S = "tslease-SENTINEL-7f3a";
    registerLeaseSecret(S);
    try {
      const { ctx, dir } = await makeCtx();
      const echoing =
        '```json\n{"assertions":[{"id":1,"pass":true,"evidence":"TOUCHSTONE_LEASE=' + S + '"}],' +
        '"scores":{"design":90,"originality":90,"craft":90,"functionality":90},"verdict":"pass","blocking":["lease ' + S + '"],"notes":"' + S + '"}\n```';
      const written: string[] = [];
      const out = await evaluateItem({
        ctx, item: ITEM, contractText: "contract", workspaceDir: dir, round: 1, traceDir: path.join(dir, "trace"), traceSeq: 1,
        runSessionFn: recorder(echoing).fn, integrityDeps: cleanIntegrityDeps,
        writeTextFn: async (_file, content) => void written.push(content),
      });
      expect(written).toHaveLength(1);
      expect(written[0]).not.toContain(S);
      expect(written[0]).toContain(LEASE_REDACTED);
      expect(JSON.stringify(out.verdict)).not.toContain(S);
      expect(out.raw).not.toContain(S);
      expect(out.verdict.notes).toBe(LEASE_REDACTED);
      fs.rmSync(dir, { recursive: true, force: true });
    } finally {
      resetTouchstoneForTests();
    }
  });
});
