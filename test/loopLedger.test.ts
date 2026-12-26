import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

import { runRole } from "../src/build/roleRun.ts";
import { cmdRoleRun, validateRoleRunFlags } from "../src/phases/role.ts";
import { handleRunRole, toRunRoleRequest } from "../src/mcp/runRoleServer.ts";
import { loopLedgerPath, parseLoopLedger, validateLoopRef, type LoopLedgerRecord } from "../src/loopLedger.ts";
import { loopLedgerRecord, newestGeneratorReportPath } from "../src/loopLedger.ts";
import { acceptArgv } from "./helpers/argvAcceptance.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

/**
 * The per-loop ledger (`src/loopLedger.ts`): `runRole` with `loop: { id, unit }` — from the MCP
 * `run_role` handler, the `sparra role run` / `sparra eval` CLI, or a direct call — appends ONE line
 * to `<project root>/.sparra/loop/<loopId>/ledger.jsonl`. Every run drives the REAL runner with a
 * recorder session (no live model).
 */

const sha12 = (b: string | Buffer): string => createHash("sha256").update(b).digest("hex").slice(0, 12);

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const HOLDOUT_MARK = "HOLDOUT-MARK-91c2";
const CONTRACT_MARK = "CONTRACT-MARK-4d7e";
const BRIEF_MARK = "BRIEF-MARK-0a5f";
const REPORT_MARK = "REPORT-MARK-7b3c";
const VERDICT_MARK = "VERDICT-MARK-e81d";
const RESULT_MARK = "RESULT-MARK-55aa";

const EVAL_JSON =
  '```json\n{"assertions":[{"id":1,"pass":true,"evidence":"' + VERDICT_MARK + ' ok"}],' +
  '"scores":{"design":90,"originality":80,"craft":90,"functionality":90},"verdict":"pass","blocking":[],"notes":"' + VERDICT_MARK + '"}\n```';

function recorder() {
  const calls: RunSessionParams[] = [];
  const fn = async (p: RunSessionParams): Promise<RunResult> => {
    calls.push(p);
    return {
      ok: true,
      subtype: "success",
      resultText: p.role.includes("evaluator") ? EVAL_JSON : `${RESULT_MARK} done`,
      sessionId: `sess-${calls.length}`,
      costUsd: 0.25,
      tokens: 7,
      numTurns: 1,
      hitMaxTurns: false,
      hitBudget: false,
      errors: [],
      tracePath: "",
    };
  };
  return { calls, fn };
}

async function makeCtx(dir?: string): Promise<{ ctx: Ctx; dir: string }> {
  const root = dir ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-loopledger-")));
  if (!dir) tmpDirs.push(root);
  const paths = new Paths(root);
  await paths.ensureScaffold();
  const store = StateStore.create(paths, "greenfield");
  return { ctx: { root, paths, config: defaultConfig(), store }, dir: root };
}

function ledger(root: string, loopId: string): LoopLedgerRecord[] {
  const file = loopLedgerPath(root, loopId);
  return fs.existsSync(file) ? parseLoopLedger(fs.readFileSync(file, "utf8"))! : [];
}

/** Plant a contract, brief, report and holdout, each carrying its marker string. */
function plant(root: string) {
  const contractPath = path.join(root, ".sparra", "contracts", "auth-i1.contract.md");
  fs.mkdirSync(path.dirname(contractPath), { recursive: true });
  const contract = `## Assertions\n1. login works — ${CONTRACT_MARK}\n`;
  fs.writeFileSync(contractPath, contract);
  const briefPath = path.join(root, ".sparra", "briefs", "auth-i1.md");
  fs.mkdirSync(path.dirname(briefPath), { recursive: true });
  fs.writeFileSync(briefPath, `# Brief\nbuild the login — ${BRIEF_MARK}\n`);
  const reportPath = path.join(root, "gen-report.md");
  fs.writeFileSync(reportPath, `report — ${REPORT_MARK}\n`);
  const holdoutPath = path.join(root, ".sparra", "HOLDOUT.md");
  fs.writeFileSync(holdoutPath, `# Holdout\n\n- ${HOLDOUT_MARK} the export round-trips\n`);
  return { contractPath, contract, briefPath, reportPath, holdoutPath };
}

const LOOP = { id: "auth-batch", unit: "auth-i1" };

// ── assertion 1: the write ───────────────────────────────────────────────────────────────────────

describe("loop ledger — one line per role-run under the project root (A1)", () => {
  it("an evaluator role-run with a contract writes exactly one line with every field", async () => {
    const { ctx, dir } = await makeCtx();
    const { contractPath, contract, holdoutPath } = plant(dir);
    const rec = recorder();
    const res = await runRole({
      ctx, roleKind: "evaluator", brief: "Grade it.", contractPath, holdoutPath,
      crossModelBaseline: { backend: "codex", model: "gpt-x" }, loop: LOOP, runSessionFn: rec.fn,
    });
    expect(res.ok).toBe(true);
    const lines = fs.readFileSync(path.join(dir, ".sparra", "loop", "auth-batch", "ledger.jsonl"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const r = JSON.parse(lines[0]!) as LoopLedgerRecord;
    expect(r).toMatchObject({
      v: 1, loop: "auth-batch", unit: "auth-i1", role: "evaluator",
      backend: res.backend, model: res.model, sessionId: res.sessionId, ok: true, costUsd: res.costUsd,
      verdictPath: res.verdictPath, contractPath, contractHash: sha12(contract),
      pass: true, score: res.verdict!.weightedTotal, sameModelGrade: false,
    });
    expect(res.verdictPath).toBeTruthy();
    expect(Number.isNaN(Date.parse(r.at))).toBe(false);
  });

  it("a contract-evaluator records its critique path; a contract-generator its out path; a generator no grade", async () => {
    const { ctx, dir } = await makeCtx();
    const { contractPath, briefPath } = plant(dir);
    const ce = await runRole({ ctx, roleKind: "contract-evaluator", briefPath, contractPath, loop: LOOP, runSessionFn: recorder().fn });
    const gen = await runRole({ ctx, roleKind: "generator", briefPath, contractPath, loop: LOOP, runSessionFn: recorder().fn });
    const recs = ledger(dir, "auth-batch");
    expect(recs.map((r) => r.role)).toEqual(["contract-evaluator", "generator"]);
    expect(recs[0]!.critiquePath).toBe(ce.critiquePath);
    expect(ce.critiquePath).toBeTruthy();
    expect(recs[1]!.sessionId).toBe(gen.sessionId);
    expect("pass" in recs[1]!).toBe(false);
    expect("score" in recs[1]!).toBe(false);
    expect("sameModelGrade" in recs[1]!).toBe(false);
  });

  it("no `loop` → no ledger line (and no .sparra/loop dir)", async () => {
    const { ctx, dir } = await makeCtx();
    const { contractPath, holdoutPath } = plant(dir);
    await runRole({ ctx, roleKind: "evaluator", brief: "Grade it.", contractPath, holdoutPath, runSessionFn: recorder().fn });
    await runRole({ ctx, roleKind: "generator", brief: "build", runSessionFn: recorder().fn });
    expect(fs.existsSync(path.join(dir, ".sparra", "loop"))).toBe(false);
  });

  it("a failing ledger write (injected throw OR a real fs error) keeps the outcome and adds exactly ONE ledger error", async () => {
    const { ctx, dir } = await makeCtx();
    const { contractPath, holdoutPath } = plant(dir);
    const strip = (r: Record<string, unknown>) => {
      const { traceDir: _t, verdictPath: _v, errors: _e, ...rest } = r;
      return rest;
    };
    const base = await runRole({ ctx, roleKind: "evaluator", brief: "Grade it.", contractPath, holdoutPath, runSessionFn: recorder().fn });
    const injected = await runRole({
      ctx, roleKind: "evaluator", brief: "Grade it.", contractPath, holdoutPath, loop: LOOP, runSessionFn: recorder().fn,
      loopLedgerAppendFn: () => {
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      },
    });
    // Deliberately updated (rr-report): everything but `errors` equals the no-loop run, and `errors`
    // gains exactly the ledger entry — naming the ledger and the code — instead of staying silent.
    expect(strip(injected as never)).toEqual(strip(base as never));
    const added = injected.errors.filter((e) => !base.errors.includes(e));
    expect(added).toHaveLength(1);
    expect(injected.errors).toHaveLength(base.errors.length + 1);
    expect(added[0]).toMatch(/loop ledger NOT written/);
    expect(added[0]).toContain("ENOSPC");
    expect(added[0]).toContain(loopLedgerPath(dir, LOOP.id));
    // A real failure: the loop dir path is a regular FILE, so mkdir/append fail with ENOTDIR/EEXIST.
    fs.mkdirSync(path.join(dir, ".sparra", "loop"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".sparra", "loop", "blocked"), "not a dir");
    const real = await runRole({
      ctx, roleKind: "evaluator", brief: "Grade it.", contractPath, holdoutPath, loop: { id: "blocked", unit: "u1" }, runSessionFn: recorder().fn,
    });
    expect(strip(real as never)).toEqual(strip(base as never));
    const realAdded = real.errors.filter((e) => !base.errors.includes(e));
    expect(realAdded).toHaveLength(1);
    expect(realAdded[0]).toMatch(/loop ledger NOT written .*\((ENOTDIR|EEXIST)\)/);
    expect(fs.readFileSync(path.join(dir, ".sparra", "loop", "blocked"), "utf8")).toBe("not a dir");
  });

  it("CLI: a failing ledger write does not change the exit code", async () => {
    const { ctx, dir } = await makeCtx();
    fs.mkdirSync(path.join(dir, ".sparra", "loop"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".sparra", "loop", "blocked"), "x");
    const prev = process.exitCode;
    process.exitCode = undefined;
    const run = (req: Parameters<typeof runRole>[0]) => runRole({ ...req, runSessionFn: recorder().fn });
    await cmdRoleRun(ctx, { kind: "generator", "brief-text": "build", loop: "blocked", "loop-unit": "u1" }, run, async () => {});
    const code = process.exitCode;
    process.exitCode = prev;
    expect(code).toBeUndefined();
  });
});

// ── worktree runs land in the PROJECT root ledger ────────────────────────────────────────────────

describe("loop ledger — worktree runs write under the project root (A1)", () => {
  const GIT_IT = { timeout: 30_000 };
  const g = (dir: string, args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });

  async function repoCtx(): Promise<{ ctx: Ctx; dir: string }> {
    const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-loopwt-")));
    tmpDirs.push(parent);
    const dir = path.join(parent, "repo");
    fs.mkdirSync(dir);
    g(dir, ["init", "-q"]);
    fs.writeFileSync(path.join(dir, "base.txt"), "base\n");
    fs.writeFileSync(path.join(dir, ".gitignore"), ".sparra/\n");
    g(dir, ["add", "-A"]);
    g(dir, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base"]);
    return makeCtx(dir);
  }
  const fakeProvision = () => vi.fn(() => ({ copied: [], skipped: [], failed: [], pruned: [], unprovisioned: [] }));

  it("unitWorktree generator: one line in <root>/.sparra/loop, none in the worktree", GIT_IT, async () => {
    const { ctx, dir } = await repoCtx();
    const rec = recorder();
    const res = await runRole({ ctx, roleKind: "generator", brief: "build", unitWorktree: "auth-i1", loop: LOOP, runSessionFn: rec.fn, provisionFn: fakeProvision() });
    expect(res.unitWorktree?.dir).toBeTruthy();
    expect(path.resolve(rec.calls[0]!.cwd!)).not.toBe(dir);
    const recs = ledger(dir, "auth-batch");
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ role: "generator", unit: "auth-i1", sessionId: res.sessionId });
    expect(fs.existsSync(path.join(res.unitWorktree!.dir, ".sparra", "loop"))).toBe(false);
    g(dir, ["worktree", "remove", "--force", res.unitWorktree!.dir]);
  });

  it("worktree evaluator (temp WIP snapshot): one line in <root>/.sparra/loop", GIT_IT, async () => {
    const { ctx, dir } = await repoCtx();
    const rec = recorder();
    const res = await runRole({ ctx, roleKind: "evaluator", brief: "Grade it.", useWorktree: true, loop: LOOP, runSessionFn: rec.fn, provisionFn: fakeProvision() });
    expect(path.resolve(rec.calls[0]!.cwd!)).not.toBe(dir);
    const recs = ledger(dir, "auth-batch");
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ role: "evaluator", pass: true, verdictPath: res.verdictPath });
  });
});

// ── assertion 2: no content leaks ────────────────────────────────────────────────────────────────

describe("loop ledger — paths and metadata only (A2)", () => {
  it("an evaluator run with holdout + marker-bearing contract/brief/report leaks no text and no holdout path", async () => {
    const { ctx, dir } = await makeCtx();
    const { contractPath, briefPath, reportPath, holdoutPath } = plant(dir);
    const res = await runRole({ ctx, roleKind: "evaluator", briefPath, contractPath, reportPath, holdoutPath, loop: LOOP, runSessionFn: recorder().fn });
    // Positive control: the run really saw the markers (the verdict file holds the evaluator's text).
    expect(fs.readFileSync(res.verdictPath!, "utf8")).toContain(VERDICT_MARK);
    const line = fs.readFileSync(loopLedgerPath(dir, "auth-batch"), "utf8");
    for (const mark of [HOLDOUT_MARK, CONTRACT_MARK, BRIEF_MARK, REPORT_MARK, VERDICT_MARK, RESULT_MARK]) expect(line).not.toContain(mark);
    expect(line).not.toContain(holdoutPath);
    expect(line).not.toMatch(/HOLDOUT/i);
    expect(line).not.toContain(briefPath);
    expect(line).not.toContain(reportPath);
    expect(line).toContain(contractPath);
    // Only allowlisted keys.
    const allowed = new Set(["v", "at", "loop", "unit", "role", "backend", "model", "sessionId", "ok", "costUsd", "verdictPath", "critiquePath", "outPath", "contractPath", "contractHash", "pass", "score", "sameModelGrade", "evaluatorMode"]);
    for (const k of Object.keys(JSON.parse(line))) expect(allowed.has(k), k).toBe(true);
  });

  it("a generator's result text never reaches the ledger", async () => {
    const { ctx, dir } = await makeCtx();
    await runRole({ ctx, roleKind: "generator", brief: `build ${BRIEF_MARK}`, loop: LOOP, runSessionFn: recorder().fn });
    const line = fs.readFileSync(loopLedgerPath(dir, "auth-batch"), "utf8");
    expect(line).not.toContain(RESULT_MARK);
    expect(line).not.toContain(BRIEF_MARK);
  });
});

// ── assertion 3: id safety ───────────────────────────────────────────────────────────────────────

const UNSAFE = ["../x", "a/b", "", "x".repeat(65), "..", ".hidden", "a..b", "-flag", "a\\b", "a b"];

describe("loop ledger — unsafe ids fail before any backend call (A3)", () => {
  it("runRole rejects every unsafe loop id and unit id; the session is never invoked; nothing is written", async () => {
    const { ctx, dir } = await makeCtx();
    for (const bad of UNSAFE) {
      for (const loop of [{ id: bad, unit: "u1" }, { id: "l1", unit: bad }]) {
        const rec = recorder();
        await expect(runRole({ ctx, roleKind: "generator", brief: "build", loop, runSessionFn: rec.fn }), JSON.stringify(loop)).rejects.toThrow(/not a safe id/);
        expect(rec.calls).toHaveLength(0);
      }
    }
    expect(fs.existsSync(path.join(dir, ".sparra", "loop"))).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(dir), "x"))).toBe(false);
  });

  it("a 64-char id is the limit (accepted); non-string ids are rejected", () => {
    expect(validateLoopRef({ id: "x".repeat(64), unit: "simp-i1" })).toEqual({ id: "x".repeat(64), unit: "simp-i1" });
    expect(() => validateLoopRef({ id: 3, unit: "u1" })).toThrow(/not a safe id/);
    expect(() => validateLoopRef({ id: "l", unit: null })).toThrow(/not a safe id/);
    expect(() => validateLoopRef("l1")).toThrow(/expected \{ id, unit \}/);
    expect(validateLoopRef(undefined)).toBeUndefined();
  });

  it("MCP run_role: an unsafe id fails pre-launch — no auto-probe, no runRole, no session", async () => {
    const { ctx, dir } = await makeCtx();
    let probed = 0;
    let ran = 0;
    for (const bad of UNSAFE) {
      const res = await handleRunRole(dir, { roleKind: "generator", brief: "build", loop: { id: bad, unit: "u1" } }, undefined, {
        loadCtxFn: (async () => ctx) as never,
        autoProbeFn: async () => void probed++,
        runRoleFn: (async () => void ran++) as never,
      });
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toMatch(/run_role failed: loop: loop id .* is not a safe id/);
    }
    expect(probed).toBe(0);
    expect(ran).toBe(0);
  });

  it("CLI: an unsafe --loop/--loop-unit exits 1 before the probe or the runner", async () => {
    const { ctx } = await makeCtx();
    for (const flags of [{ loop: "../x", "loop-unit": "u1" }, { loop: "l1", "loop-unit": "a/b" }, { loop: "l1" }, { "loop-unit": "u1" }, { loop: true, "loop-unit": "u1" }]) {
      let probed = 0;
      let ran = 0;
      const prev = process.exitCode;
      process.exitCode = undefined;
      await cmdRoleRun(ctx, { kind: "generator", "brief-text": "build", ...flags } as never, (async () => void ran++) as never, async () => void probed++);
      const code = process.exitCode;
      process.exitCode = prev;
      expect(code, JSON.stringify(flags)).toBe(1);
      expect(probed).toBe(0);
      expect(ran).toBe(0);
    }
  });

  it("loopLedgerPath / validateLoopRef: every ledger path is containedJoin-built (throws on escape)", () => {
    expect(() => loopLedgerPath("/r", "../x")).toThrow(/refusing a path outside/);
    expect(() => loopLedgerPath("/r", "a/b")).toThrow(/refusing a path outside/);
    expect(loopLedgerPath("/r", "l1")).toBe(path.join("/r", ".sparra", "loop", "l1", "ledger.jsonl"));
  });
});

// ── the MCP + CLI surfaces thread `loop` end-to-end ──────────────────────────────────────────────

describe("loop ledger — MCP and CLI surfaces (A1, A5)", () => {
  it("toRunRoleRequest forwards `loop`; omits it when absent", async () => {
    const { ctx } = await makeCtx();
    expect(toRunRoleRequest(ctx, { roleKind: "generator", brief: "b", loop: LOOP }).loop).toEqual(LOOP);
    expect("loop" in toRunRoleRequest(ctx, { roleKind: "generator", brief: "b" })).toBe(false);
  });

  it("MCP handleRunRole with `loop` → the real runner writes one ledger line; the payload is unchanged", async () => {
    const { ctx, dir } = await makeCtx();
    const deps = (rec: ReturnType<typeof recorder>) => ({
      loadCtxFn: (async () => ctx) as never,
      autoProbeFn: async () => {},
      runRoleFn: ((req: Parameters<typeof runRole>[0]) => runRole({ ...req, runSessionFn: rec.fn })) as never,
    });
    const withLoop = await handleRunRole(dir, { roleKind: "generator", brief: "build", loop: LOOP }, undefined, deps(recorder()));
    const without = await handleRunRole(dir, { roleKind: "generator", brief: "build" }, undefined, deps(recorder()));
    expect(withLoop.isError).toBeUndefined();
    expect(ledger(dir, "auth-batch")).toHaveLength(1);
    const keys = (r: typeof withLoop) => Object.keys(JSON.parse(r.content[0]!.text)).sort();
    expect(keys(withLoop)).toEqual(keys(without));
    expect(withLoop.content[0]!.text).not.toContain("auth-batch");
  });

  it("CLI `role run --loop --loop-unit` and the `eval` alias each write one ledger line", async () => {
    const { ctx, dir } = await makeCtx();
    const run = (req: Parameters<typeof runRole>[0]) => runRole({ ...req, runSessionFn: recorder().fn });
    await cmdRoleRun(ctx, { kind: "generator", "brief-text": "build", loop: "cli-loop", "loop-unit": "simp-i1" }, run, async () => {});
    await cmdRoleRun(ctx, { kind: "evaluator", loop: "cli-loop", "loop-unit": "simp-i1" }, run, async () => {});
    expect(ledger(dir, "cli-loop").map((r) => [r.role, r.unit])).toEqual([["generator", "simp-i1"], ["evaluator", "simp-i1"]]);
  });

  it("argv acceptance: --loop/--loop-unit pass validateRoleRunFlags on `role run` and `eval`; partial/unsafe are rejected", async () => {
    const root = (await makeCtx()).dir;
    for (const argv of [
      ["role", "run", "--kind", "generator", "--brief-text", "x", "--loop", "auth-batch", "--loop-unit", "auth-i1", "--json"],
      ["eval", root, "--loop", "auth-batch", "--loop-unit", "U3", "--json"],
    ]) {
      const res = acceptArgv(argv, { root });
      expect(res.accepted, `${argv.join(" ")}: ${res.reason}`).toBe(true);
    }
    const bad = [
      [["role", "run", "--kind", "generator", "--brief-text", "x", "--loop", "auth-batch"], /go together/],
      [["eval", root, "--loop-unit", "u1"], /go together/],
      [["role", "run", "--kind", "generator", "--brief-text", "x", "--loop", "../x", "--loop-unit", "u1"], /not a safe id/],
      [["eval", root, "--loop", "l1", "--loop-unit", "a/b"], /not a safe id/],
    ] as const;
    for (const [argv, why] of bad) {
      const res = acceptArgv([...argv], { root });
      expect(res.accepted, argv.join(" ")).toBe(false);
      expect(res.reason).toMatch(why);
    }
    const { ctx } = await makeCtx();
    expect(validateRoleRunFlags(ctx, { kind: "evaluator", loop: "l1", "loop-unit": "u1" }).loop).toEqual({ id: "l1", unit: "u1" });
  });
});

describe("loop ledger — evaluatorMode metadata", () => {
  const evidenceDeps = {
    runCommandFn: async (_w: string, command: string) => ({ ran: true as const, command, exitCode: 0, stdout: `${RESULT_MARK} ok`, stderr: "", timedOut: false }),
    headFn: () => "abc1234",
    dirtyFn: () => false,
    nowFn: () => 0,
  };

  it("an explicit evidence evaluator run records {requested, effective} and still no text or holdout path", async () => {
    const { ctx, dir } = await makeCtx();
    const { contractPath, briefPath, holdoutPath } = plant(dir);
    fs.appendFileSync(contractPath, "\n## I will verify by\n- `npm test` → exit 0\n");
    const res = await runRole({
      ctx, roleKind: "evaluator", briefPath, contractPath, holdoutPath, loop: LOOP, runSessionFn: recorder().fn,
      evaluatorMode: "evidence", harnessEvidenceDeps: evidenceDeps,
    });
    expect(res.evaluatorMode).toEqual({ requested: "evidence", effective: "evidence" });
    const line = fs.readFileSync(loopLedgerPath(dir, "auth-batch"), "utf8");
    const [rec] = parseLoopLedger(line)!;
    expect(rec!.evaluatorMode).toEqual({ requested: "evidence", effective: "evidence" });
    for (const mark of [HOLDOUT_MARK, CONTRACT_MARK, BRIEF_MARK, VERDICT_MARK, RESULT_MARK]) expect(line).not.toContain(mark);
    expect(line).not.toContain(holdoutPath);
  });

  it("an auto run on Codex records the auto reason; a generator records none", async () => {
    const { ctx, dir } = await makeCtx();
    const { contractPath, briefPath } = plant(dir);
    fs.appendFileSync(contractPath, "\n## I will verify by\n- `npm test` → exit 0\n");
    await runRole({ ctx, roleKind: "evaluator", backend: "codex", briefPath, contractPath, loop: LOOP, runSessionFn: recorder().fn, harnessEvidenceDeps: evidenceDeps });
    await runRole({ ctx, roleKind: "generator", brief: "build", loop: LOOP, runSessionFn: recorder().fn });
    const [ev, gen] = ledger(dir, "auth-batch");
    expect(ev!.evaluatorMode).toMatchObject({ requested: "auto", effective: "evidence" });
    expect(ev!.evaluatorMode!.reason).toBeTruthy();
    expect(gen).not.toHaveProperty("evaluatorMode");
  });

  it("loopLedgerRecord rebuilds the mode from its three keys only", () => {
    const rec = loopLedgerRecord(
      LOOP,
      {},
      {
        ok: true, roleKind: "evaluator", backend: "codex", model: "m", sessionId: "s", costUsd: 0,
        evaluatorMode: { requested: "auto", effective: "evidence", reason: "r", smuggled: CONTRACT_MARK } as never,
      },
      { hash: () => "h" }
    );
    expect(rec.evaluatorMode).toEqual({ requested: "auto", effective: "evidence", reason: "r" });
    expect(JSON.stringify(rec)).not.toContain(CONTRACT_MARK);
  });
});

describe("loop ledger — generator reports and addendum (fs-plumbing)", () => {
  const base = { v: 1 as const, at: "t", loop: "L", role: "generator", backend: "b", model: "m", sessionId: "s", ok: true, costUsd: 0 };

  it("newestGeneratorReportPath takes the unit's newest record WITH a report, skipping later ones without", () => {
    const records: LoopLedgerRecord[] = [
      { ...base, unit: "U", generatorReportPath: "/u-old" },
      { ...base, unit: "U", generatorReportPath: "/u-new" },
      { ...base, unit: "V", generatorReportPath: "/v" },
      { ...base, unit: "U", role: "evaluator", verdictPath: "/e" },
    ];
    expect(newestGeneratorReportPath(records, "U")).toBe("/u-new");
    expect(newestGeneratorReportPath(records, "V")).toBe("/v");
    expect(newestGeneratorReportPath(records, "W")).toBeNull();
  });

  it("records an absolute generatorReportPath and only the addendum's presence + sha256", () => {
    const rec = loopLedgerRecord(
      { id: "L", unit: "U" },
      { addendum: "ADDENDUM-TEXT-XYZ" },
      { ok: true, roleKind: "generator", backend: "b", model: "m", sessionId: "s", costUsd: 0, generatorReportPath: "rel/r.report.md" },
      { hash: () => "h" }
    );
    expect(rec.generatorReportPath).toBe(path.resolve("rel/r.report.md"));
    expect(rec.addendum).toBe(true);
    expect(rec.addendumSha256).toBe(createHash("sha256").update("ADDENDUM-TEXT-XYZ").digest("hex"));
    expect(JSON.stringify(rec)).not.toContain("ADDENDUM-TEXT-XYZ");
    const none = loopLedgerRecord({ id: "L", unit: "U" }, { addendum: "  " }, { ok: true, roleKind: "generator", backend: "b", model: "m", sessionId: "s", costUsd: 0 }, { hash: () => "h" });
    expect(none).not.toHaveProperty("addendum");
    expect(none).not.toHaveProperty("addendumSha256");
  });

  it("fk-unrun: records conductorEvidenceCount (a count, 0 included) only when the verdict carries the list", () => {
    const res = (ids?: unknown[]) => ({
      ok: true, roleKind: "evaluator", backend: "b", model: "m", sessionId: "s", costUsd: 0,
      verdict: { verdict: "pass" as const, weightedTotal: 90, ...(ids ? { conductorEvidenceAssertionIds: ids } : {}) },
    });
    const lifted = loopLedgerRecord({ id: "L", unit: "U" }, {}, res([2, 3, "redacted-0a1b2c3d"]), { hash: () => "h" });
    expect(lifted.conductorEvidenceCount).toBe(3);
    expect(JSON.stringify(lifted)).not.toContain("redacted-0a1b2c3d"); // the count, never the ids
    expect(loopLedgerRecord({ id: "L", unit: "U" }, {}, res([]), { hash: () => "h" }).conductorEvidenceCount).toBe(0);
    expect(loopLedgerRecord({ id: "L", unit: "U" }, {}, res(), { hash: () => "h" })).not.toHaveProperty("conductorEvidenceCount");
  });
});

describe("sp-pool — the ledger record carries the simulator fields, rebuilt from named keys", () => {
  const base = { ok: true, roleKind: "generator", backend: "claude", model: "opus", sessionId: "s", costUsd: 1 };
  const hash = () => "sha256:x";
  it("simulator + simulatorUnavailable ride the record; extra keys are dropped; absent stays absent", () => {
    const sim = loopLedgerRecord({ id: "L", unit: "u" }, {}, { ...base, simulator: { name: "iPhone 16e", udid: "U1", waitSeconds: 3, extra: "x" } as never }, { hash });
    expect(sim.simulator).toEqual({ name: "iPhone 16e", udid: "U1", waitSeconds: 3 });
    const gone = loopLedgerRecord(
      { id: "L", unit: "u" },
      {},
      { ...base, ok: false, simulatorUnavailable: { waitedSeconds: 1800, holders: [{ name: "iPhone 16e", udid: "U1", pid: 42, role: "evaluator", createdAt: "t" } as never] } },
      { hash }
    );
    expect(gone.simulatorUnavailable).toEqual({ waitedSeconds: 1800, holders: [{ name: "iPhone 16e", udid: "U1", pid: 42, role: "evaluator" }] });
    const none = loopLedgerRecord({ id: "L", unit: "u" }, {}, base, { hash });
    expect(none).not.toHaveProperty("simulator");
    expect(none).not.toHaveProperty("simulatorUnavailable");
  });

  it("sp-touchstone: the Touchstone booleans/code ride the record (never a handle); a Touchstone holder keeps its client", () => {
    const t = { lease: true, booted: true, leaseLost: true, problem: "x", handle: "tslease-SENTINEL-7f3a" };
    const rec = loopLedgerRecord({ id: "L", unit: "u" }, {}, { ...base, simulator: { name: "iPhone 16e", udid: "U1", waitSeconds: 0, touchstone: t } as never }, { hash });
    expect(rec.simulator).toEqual({ name: "iPhone 16e", udid: "U1", waitSeconds: 0, touchstone: { lease: true, booted: true, leaseLost: true, problem: "x" } });
    expect(JSON.stringify(rec)).not.toContain("SENTINEL");
    const busy = loopLedgerRecord(
      { id: "L", unit: "u" },
      {},
      { ...base, ok: false, simulatorUnavailable: { waitedSeconds: 60, holders: [{ name: "iPhone 16e", udid: "U1", client: "another Touchstone client (device_busy)" }] } },
      { hash }
    );
    expect(busy.simulatorUnavailable!.holders[0]).toEqual({ name: "iPhone 16e", udid: "U1", client: "another Touchstone client (device_busy)" });
  });
});
