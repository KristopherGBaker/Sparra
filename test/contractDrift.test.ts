import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

import { runRole, type RoleRunResult } from "../src/build/roleRun.ts";
import { cmdRoleRun } from "../src/phases/role.ts";
import { buildRunRolePayload, handleRunRole } from "../src/mcp/runRoleServer.ts";
import { CONTRACT_DRIFT_HINT, loopLedgerPath, newestGeneratorRecord, parseLoopLedger, type ContractDrift, type LoopLedgerRecord } from "../src/loopLedger.ts";
import { PARENT_SAFE_FIELDS, toParentSummary } from "../conductors/core/summary.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

/**
 * fk-contract: a contract edited while its generator ran is REPORTED (`contractDrift`), never acted
 * on. Every run drives the REAL runner with an injected recorder session (no live model); the
 * "conductor edit" is the fake session rewriting the contract file mid-run, or the test between runs.
 */

const sha12 = (b: string | Buffer): string => createHash("sha256").update(b).digest("hex").slice(0, 12);

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const OLD_MARK = "OLD-CONTRACT-MARK-3f1a";
const NEW_MARK = "NEW-CONTRACT-MARK-9c2e";
const CONTRACT_A = `## Assertions\n1. login works — ${OLD_MARK}\n`;
const CONTRACT_B = `## Assertions\n1. login works and logs out — ${NEW_MARK}\n`;
const LOOP = { id: "drift-loop", unit: "auth-i1" };

const EVAL_JSON =
  '```json\n{"assertions":[{"id":1,"pass":false,"evidence":"no logout"}],' +
  '"scores":{"design":60,"originality":60,"craft":60,"functionality":40},"verdict":"fail","blocking":["logout missing"],"notes":"n"}\n```';

/** A recorder session; `during` runs inside the session (the mid-run conductor edit). */
function recorder(during?: () => void) {
  const calls: RunSessionParams[] = [];
  const fn = async (p: RunSessionParams): Promise<RunResult> => {
    calls.push(p);
    during?.();
    return {
      ok: true,
      subtype: "success",
      resultText: p.role.includes("evaluator") ? EVAL_JSON : "done",
      sessionId: `sess-${calls.length}`,
      costUsd: 0.1,
      tokens: 3,
      numTurns: 1,
      hitMaxTurns: false,
      hitBudget: false,
      errors: [],
      tracePath: "",
    };
  };
  return { calls, fn };
}

async function makeCtx(): Promise<{ ctx: Ctx; dir: string; contractPath: string }> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-contractdrift-")));
  tmpDirs.push(root);
  const paths = new Paths(root);
  await paths.ensureScaffold();
  const store = StateStore.create(paths, "greenfield");
  const contractPath = path.join(root, ".sparra", "contracts", "auth-i1.contract.md");
  fs.mkdirSync(path.dirname(contractPath), { recursive: true });
  fs.writeFileSync(contractPath, CONTRACT_A);
  return { ctx: { root, paths, config: defaultConfig(), store }, dir: root, contractPath };
}

function ledger(root: string, loopId = LOOP.id): LoopLedgerRecord[] {
  const file = loopLedgerPath(root, loopId);
  return fs.existsSync(file) ? parseLoopLedger(fs.readFileSync(file, "utf8"))! : [];
}

function plantLine(root: string, rec: Partial<LoopLedgerRecord>): void {
  const file = loopLedgerPath(root, LOOP.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = { v: 1, at: new Date().toISOString(), loop: LOOP.id, unit: LOOP.unit, backend: "claude", model: "m", sessionId: "s", ok: true, costUsd: 0, ...rec };
  fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
}

/** Lines of the persisted verdict naming BOTH hashes (the drift line). */
function driftLines(verdictPath: string, a: string, b: string): string[] {
  return fs.readFileSync(verdictPath, "utf8").split("\n").filter((l) => l.includes(a) && l.includes(b));
}

const evaluate = (ctx: Ctx, contractPath: string | undefined, extra: Record<string, unknown> = {}) =>
  runRole({ ctx, roleKind: "evaluator", brief: "Grade it.", ...(contractPath ? { contractPath } : {}), loop: LOOP, runSessionFn: recorder().fn, ...extra });

// ── assertion 1 + 2: the generator's read hash and the generator-end report ─────────────────────

describe("fk-contract — the generator records what it read (A1, A2)", () => {
  it("a mid-session edit: contractReadHash = the text given, contractHash = the bytes after; generator-end contractDrift", async () => {
    const { ctx, dir, contractPath } = await makeCtx();
    const rec = recorder(() => fs.writeFileSync(contractPath, CONTRACT_B));
    const res = await runRole({ ctx, roleKind: "generator", brief: "build", contractPath, loop: LOOP, runSessionFn: rec.fn });
    // The role really received contract A.
    expect(rec.calls[0]!.prompt).toContain(OLD_MARK);
    const [line] = ledger(dir);
    expect(line!.role).toBe("generator");
    expect(line!.contractReadHash).toBe(sha12(CONTRACT_A));
    expect(line!.contractHash).toBe(sha12(CONTRACT_B));
    expect(line!.contractReadHash).not.toBe(line!.contractHash);
    expect(res.contractDrift).toEqual({
      stage: "generator-end",
      contractPath: path.resolve(contractPath),
      readHash: sha12(CONTRACT_A),
      currentHash: sha12(CONTRACT_B),
      hint: CONTRACT_DRIFT_HINT,
    });
    expect(res.contractDrift!.hint).toContain("addendum");
    expect(res.contractDrift!.hint).toMatch(/restore the contract/);
  });

  it("no edit during the session → no contractDrift (the read hash is still recorded)", async () => {
    const { ctx, dir, contractPath } = await makeCtx();
    const res = await runRole({ ctx, roleKind: "generator", brief: "build", contractPath, loop: LOOP, runSessionFn: recorder().fn });
    expect(res).not.toHaveProperty("contractDrift");
    const [line] = ledger(dir);
    expect(line!.contractReadHash).toBe(sha12(CONTRACT_A));
    expect(line!.contractHash).toBe(sha12(CONTRACT_A));
  });

  it("a NON-loop generator with a mid-session edit also gets generator-end contractDrift (and writes no ledger)", async () => {
    const { ctx, dir, contractPath } = await makeCtx();
    const res = await runRole({ ctx, roleKind: "generator", brief: "build", contractPath, runSessionFn: recorder(() => fs.writeFileSync(contractPath, CONTRACT_B)).fn });
    expect(res.contractDrift?.stage).toBe("generator-end");
    expect(res.contractDrift?.readHash).toBe(sha12(CONTRACT_A));
    expect(res.contractDrift?.currentHash).toBe(sha12(CONTRACT_B));
    expect(fs.existsSync(path.join(dir, ".sparra", "loop"))).toBe(false);
  });

  it("deleted during the session → no contractDrift, no post-run contractHash; contractReadHash still = what was read", async () => {
    const { ctx, dir, contractPath } = await makeCtx();
    const res = await runRole({ ctx, roleKind: "generator", brief: "build", contractPath, loop: LOOP, runSessionFn: recorder(() => fs.rmSync(contractPath)).fn });
    expect(res).not.toHaveProperty("contractDrift");
    const [line] = ledger(dir);
    expect(line).not.toHaveProperty("contractHash");
    expect(line!.contractReadHash).toBe(sha12(CONTRACT_A));
  });

  it("unreadable after the session (a directory now) → no contractDrift, no post-run contractHash", async () => {
    const { ctx, dir, contractPath } = await makeCtx();
    const swap = () => {
      fs.rmSync(contractPath);
      fs.mkdirSync(contractPath);
    };
    const res = await runRole({ ctx, roleKind: "generator", brief: "build", contractPath, loop: LOOP, runSessionFn: recorder(swap).fn });
    expect(res).not.toHaveProperty("contractDrift");
    const [line] = ledger(dir);
    expect(line).not.toHaveProperty("contractHash");
    expect(line!.contractReadHash).toBe(sha12(CONTRACT_A));
  });

  it("missing or empty BEFORE the session → neither contractReadHash nor contractDrift, even if the file appears mid-run", async () => {
    for (const before of ["missing", "empty"] as const) {
      const { ctx, dir, contractPath } = await makeCtx();
      if (before === "missing") fs.rmSync(contractPath);
      else fs.writeFileSync(contractPath, "");
      const res = await runRole({ ctx, roleKind: "generator", brief: "build", contractPath, loop: LOOP, runSessionFn: recorder(() => fs.writeFileSync(contractPath, CONTRACT_B)).fn });
      expect(res, before).not.toHaveProperty("contractDrift");
      expect(res, before).not.toHaveProperty("contractReadHash");
      const [line] = ledger(dir);
      expect(line, before).not.toHaveProperty("contractReadHash");
    }
  });
});

// ── assertion 3 + 4 + 5: the grade-time report ─────────────────────────────────────────────────

describe("fk-contract — the evaluator compares with the unit's newest generator read (A3–A5)", () => {
  it("generator read A, conductor wrote B, evaluator grades B → grade contractDrift + ONE verdict line", async () => {
    const { ctx, contractPath } = await makeCtx();
    await runRole({ ctx, roleKind: "generator", brief: "build", contractPath, loop: LOOP, runSessionFn: recorder().fn });
    fs.writeFileSync(contractPath, CONTRACT_B);
    const res = await evaluate(ctx, contractPath);
    expect(res.contractDrift).toEqual({
      stage: "grade",
      contractPath: path.resolve(contractPath),
      readHash: sha12(CONTRACT_A),
      currentHash: sha12(CONTRACT_B),
      hint: CONTRACT_DRIFT_HINT,
    });
    expect(res.contractDrift!.hint).toContain("addendum");
    expect(res.contractDrift!.hint).toMatch(/restore the contract/);
    expect(driftLines(res.verdictPath!, sha12(CONTRACT_A), sha12(CONTRACT_B))).toHaveLength(1);
  });

  it("a RELATIVE contract path on both runs compares by its resolved path", async () => {
    const { ctx, contractPath } = await makeCtx();
    const rel = path.relative(process.cwd(), contractPath);
    expect(path.isAbsolute(rel)).toBe(false);
    await runRole({ ctx, roleKind: "generator", brief: "build", contractPath: rel, loop: LOOP, runSessionFn: recorder().fn });
    fs.writeFileSync(contractPath, CONTRACT_B);
    const res = await evaluate(ctx, rel);
    expect(res.contractDrift).toMatchObject({ stage: "grade", contractPath, readHash: sha12(CONTRACT_A), currentHash: sha12(CONTRACT_B) });
  });

  it("a same-unit evaluator/reviewer line AFTER the generator record (a prior grade round) still reports with the same hashes", async () => {
    const { ctx, dir, contractPath } = await makeCtx();
    await runRole({ ctx, roleKind: "generator", brief: "build", contractPath, loop: LOOP, runSessionFn: recorder().fn });
    await evaluate(ctx, contractPath); // round 1, no drift yet
    await runRole({ ctx, roleKind: "reviewer", brief: "review", contractPath, loop: LOOP, runSessionFn: recorder().fn });
    fs.writeFileSync(contractPath, CONTRACT_B);
    const res = await evaluate(ctx, contractPath);
    expect(ledger(dir).map((r) => r.role)).toEqual(["generator", "evaluator", "reviewer", "evaluator"]);
    expect(res.contractDrift).toMatchObject({ stage: "grade", readHash: sha12(CONTRACT_A), currentHash: sha12(CONTRACT_B) });
    expect(driftLines(res.verdictPath!, sha12(CONTRACT_A), sha12(CONTRACT_B))).toHaveLength(1);
  });

  it("the drift changes nothing about the grade: verdict, weightedTotal, blocking, failReason and the CLI exit code match", async () => {
    const drifted = await makeCtx();
    await runRole({ ctx: drifted.ctx, roleKind: "generator", brief: "build", contractPath: drifted.contractPath, loop: LOOP, runSessionFn: recorder().fn });
    fs.writeFileSync(drifted.contractPath, CONTRACT_B);
    const clean = await makeCtx();
    fs.writeFileSync(clean.contractPath, CONTRACT_B);
    await runRole({ ctx: clean.ctx, roleKind: "generator", brief: "build", contractPath: clean.contractPath, loop: LOOP, runSessionFn: recorder().fn });

    const a = await evaluate(drifted.ctx, drifted.contractPath);
    const b = await evaluate(clean.ctx, clean.contractPath);
    expect(a.contractDrift?.stage).toBe("grade");
    expect(b).not.toHaveProperty("contractDrift");
    for (const k of ["verdict", "weightedTotal", "blocking", "failReason", "assertions"] as const) expect(a.verdict![k], k).toEqual(b.verdict![k]);
    expect(a.ok).toBe(b.ok);

    // The CLI exit code: same for both (and the drifted CLI run really did report drift).
    const seen: Array<string | undefined> = [];
    const exitOf = async (ctx: Ctx, contractPath: string) => {
      const prior = process.exitCode;
      process.exitCode = undefined;
      const run = async (req: Parameters<typeof runRole>[0]) => {
        const res = await runRole({ ...req, runSessionFn: recorder().fn });
        seen.push(res.contractDrift?.stage);
        return res;
      };
      await cmdRoleRun(ctx, { kind: "evaluator", contract: contractPath, loop: LOOP.id, "loop-unit": LOOP.unit }, run, async () => {});
      const code = process.exitCode;
      process.exitCode = prior;
      return code;
    };
    expect(await exitOf(drifted.ctx, drifted.contractPath)).toBe(await exitOf(clean.ctx, clean.contractPath));
    expect(seen).toEqual(["grade", undefined]);
  });

  it("generator 1 read A, contract became B, generator 2 read B, evaluator grades B → nothing (newest generator only)", async () => {
    const { ctx, contractPath } = await makeCtx();
    await runRole({ ctx, roleKind: "generator", brief: "build", contractPath, loop: LOOP, runSessionFn: recorder().fn });
    fs.writeFileSync(contractPath, CONTRACT_B);
    await runRole({ ctx, roleKind: "generator", brief: "build again", contractPath, loop: LOOP, runSessionFn: recorder().fn });
    const res = await evaluate(ctx, contractPath);
    expect(res).not.toHaveProperty("contractDrift");
    expect(driftLines(res.verdictPath!, sha12(CONTRACT_A), sha12(CONTRACT_B))).toHaveLength(0);
    expect(fs.readFileSync(res.verdictPath!, "utf8")).not.toMatch(/contract drift/i);
  });
});

// ── assertion 6: silent cases ──────────────────────────────────────────────────────────────────

describe("fk-contract — silent cases (A6)", () => {
  const expectSilent = (res: RoleRunResult) => {
    expect(res).not.toHaveProperty("contractDrift");
    expect(res.verdictPath).toBeTruthy();
    expect(fs.readFileSync(res.verdictPath!, "utf8")).not.toMatch(/contract drift/i);
  };

  it("(a) no generator record for the unit — and another unit's mismatching generator line triggers nothing", async () => {
    const { ctx, contractPath } = await makeCtx();
    plantLine(ctx.root, { unit: "other-unit", role: "generator", contractPath: path.resolve(contractPath), contractReadHash: sha12(CONTRACT_B) });
    plantLine(ctx.root, { unit: "other-unit", role: "evaluator", contractPath: path.resolve(contractPath), contractHash: sha12(CONTRACT_B) });
    expectSilent(await evaluate(ctx, contractPath));
  });

  it("(b) the newest generator record lacks contractReadHash (old format) — an EARLIER mismatching one is not a fallback", async () => {
    const { ctx, contractPath } = await makeCtx();
    plantLine(ctx.root, { role: "generator", contractPath: path.resolve(contractPath), contractReadHash: sha12(CONTRACT_B) });
    plantLine(ctx.root, { role: "generator", contractPath: path.resolve(contractPath), contractHash: sha12(CONTRACT_B) });
    expectSilent(await evaluate(ctx, contractPath));
  });

  it("(c) the newest generator record names another contract path — an EARLIER one for this path is not a fallback", async () => {
    const { ctx, contractPath } = await makeCtx();
    plantLine(ctx.root, { role: "generator", contractPath: path.resolve(contractPath), contractReadHash: sha12(CONTRACT_B) });
    plantLine(ctx.root, { role: "generator", contractPath: path.join(ctx.root, ".sparra", "contracts", "other.contract.md"), contractReadHash: sha12(CONTRACT_B) });
    expectSilent(await evaluate(ctx, contractPath));
  });

  it("(c') an evaluator with no contract path reports nothing", async () => {
    const { ctx, contractPath } = await makeCtx();
    plantLine(ctx.root, { role: "generator", contractPath: path.resolve(contractPath), contractReadHash: sha12(CONTRACT_B) });
    expectSilent(await evaluate(ctx, undefined));
  });

  it("(c'') a generator given INLINE contract text (no path) records its read hash but reports nothing, and its line never matches", async () => {
    const { ctx, dir, contractPath } = await makeCtx();
    const gen = await runRole({ ctx, roleKind: "generator", brief: "build", contract: CONTRACT_B, loop: LOOP, runSessionFn: recorder().fn });
    expect(gen).not.toHaveProperty("contractDrift");
    const [line] = ledger(dir);
    expect(line!.contractReadHash).toBe(sha12(CONTRACT_B));
    expect(line).not.toHaveProperty("contractPath");
    expectSilent(await evaluate(ctx, contractPath));
  });

  it("(d) no loop → nothing", async () => {
    const { ctx, contractPath } = await makeCtx();
    plantLine(ctx.root, { role: "generator", contractPath: path.resolve(contractPath), contractReadHash: sha12(CONTRACT_B) });
    expectSilent(await runRole({ ctx, roleKind: "evaluator", brief: "Grade it.", contractPath, runSessionFn: recorder().fn }));
  });

  it("(e) an unchanged contract → nothing", async () => {
    const { ctx, contractPath } = await makeCtx();
    await runRole({ ctx, roleKind: "generator", brief: "build", contractPath, loop: LOOP, runSessionFn: recorder().fn });
    expectSilent(await evaluate(ctx, contractPath));
  });

  it("newestGeneratorRecord stops at the unit's newest generator line, skipping other roles and units", () => {
    const recs = [
      { unit: "u", role: "generator", sessionId: "g1" },
      { unit: "u", role: "generator", sessionId: "g2" },
      { unit: "u", role: "evaluator", sessionId: "e1" },
      { unit: "x", role: "generator", sessionId: "gx" },
    ] as LoopLedgerRecord[];
    expect(newestGeneratorRecord(recs, "u")?.sessionId).toBe("g2");
    expect(newestGeneratorRecord(recs, "none")).toBeNull();
  });
});

// ── assertion 7 + 8: generator-only field, no text leaks ────────────────────────────────────────

describe("fk-contract — generator-only ledger field, no contract text anywhere (A7, A8)", () => {
  it("only the generator line carries contractReadHash; its keys are all allowlisted", async () => {
    const { ctx, dir, contractPath } = await makeCtx();
    await runRole({ ctx, roleKind: "contract-evaluator", contractPath, loop: LOOP, runSessionFn: recorder().fn });
    await runRole({ ctx, roleKind: "contract-generator", brief: "draft", contractPath, loop: LOOP, runSessionFn: recorder().fn });
    fs.writeFileSync(contractPath, CONTRACT_A); // keep A for the generator
    await runRole({ ctx, roleKind: "generator", brief: "build", contractPath, loop: LOOP, runSessionFn: recorder().fn });
    await evaluate(ctx, contractPath);
    await runRole({ ctx, roleKind: "reviewer", brief: "review", contractPath, loop: LOOP, runSessionFn: recorder().fn });
    const recs = ledger(dir);
    expect(recs.map((r) => r.role)).toEqual(["contract-evaluator", "contract-generator", "generator", "evaluator", "reviewer"]);
    for (const r of recs.filter((x) => x.role !== "generator")) expect(r, r.role).not.toHaveProperty("contractReadHash");
    const gen = recs.find((r) => r.role === "generator")!;
    expect(gen.contractReadHash).toBe(sha12(CONTRACT_A));
    const allowed = new Set([
      "v", "at", "loop", "unit", "role", "backend", "model", "sessionId", "ok", "costUsd",
      "outPath", "generatorReportPath", "addendum", "addendumSha256", "contractPath", "contractHash", "contractReadHash",
    ]);
    for (const k of Object.keys(gen)) expect(allowed.has(k), k).toBe(true);
  });

  it("neither contract's marker reaches the ledger, either drift field, the verdict drift line or the parent summary", async () => {
    const { ctx, dir, contractPath } = await makeCtx();
    const gen = await runRole({ ctx, roleKind: "generator", brief: "build", contractPath, loop: LOOP, runSessionFn: recorder(() => fs.writeFileSync(contractPath, CONTRACT_B)).fn });
    const ev = await evaluate(ctx, contractPath, {});
    // Positive control: the grade-time comparison saw B against the read A.
    expect(ev.contractDrift?.stage).toBe("grade");
    const surfaces = [
      fs.readFileSync(loopLedgerPath(dir, LOOP.id), "utf8"),
      JSON.stringify(gen.contractDrift),
      JSON.stringify(ev.contractDrift),
      driftLines(ev.verdictPath!, sha12(CONTRACT_A), sha12(CONTRACT_B)).join("\n"),
      JSON.stringify(toParentSummary(buildRunRolePayload(gen, 75))),
      JSON.stringify(toParentSummary(buildRunRolePayload(ev, 75))),
    ];
    for (const s of surfaces) {
      expect(s.length).toBeGreaterThan(0);
      for (const mark of [OLD_MARK, NEW_MARK]) expect(s).not.toContain(mark);
    }
    expect(gen.contractDrift!.hint).toBe(CONTRACT_DRIFT_HINT);
    expect(ev.contractDrift!.hint).toBe(CONTRACT_DRIFT_HINT);
  });
});

// ── assertion 9 + 10: MCP, --json, human output, parent summary ─────────────────────────────────

const DRIFT_GEN: ContractDrift = { stage: "generator-end", contractPath: "/p/.sparra/contracts/u.contract.md", readHash: "aaaaaaaaaaaa", currentHash: "bbbbbbbbbbbb", hint: CONTRACT_DRIFT_HINT };
const DRIFT_GRADE: ContractDrift = { ...DRIFT_GEN, stage: "grade" };

function fakeResult(kind: "generator" | "evaluator", drift?: ContractDrift): RoleRunResult {
  return {
    ok: true, roleKind: kind, backend: "claude", model: "opus", resultText: "done", traceDir: "/t/", sessionId: "s",
    costUsd: 0, tokens: 1, errors: [],
    ...(kind === "evaluator" ? { verdict: { verdict: "fail", weightedTotal: 40, blocking: ["b"], assertions: [] } as never, verdictPath: "/v.md" } : { contractReadHash: "aaaaaaaaaaaa" }),
    ...(drift ? { contractDrift: drift } : {}),
  };
}

async function captureStdout(fn: () => Promise<unknown>): Promise<string> {
  let out = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    return true;
  });
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return out;
}

describe("fk-contract — the envelope surfaces (A9, A10)", () => {
  it("MCP handleRunRole carries contractDrift on the worker (generator) and verdict (evaluator) branches; no contractReadHash", async () => {
    const { ctx, dir, contractPath } = await makeCtx();
    const deps = (during?: () => void) => ({
      loadCtxFn: (async () => ctx) as never,
      autoProbeFn: async () => {},
      runRoleFn: ((req: Parameters<typeof runRole>[0]) => runRole({ ...req, runSessionFn: recorder(during).fn })) as never,
    });
    const gen = await handleRunRole(dir, { roleKind: "generator", brief: "build", contractPath, loop: LOOP }, undefined, deps(() => fs.writeFileSync(contractPath, CONTRACT_B)));
    const genPayload = JSON.parse(gen.content[0]!.text);
    expect(genPayload.contractDrift).toMatchObject({ stage: "generator-end", readHash: sha12(CONTRACT_A), currentHash: sha12(CONTRACT_B) });
    expect(gen.content[0]!.text).not.toContain("contractReadHash");
    const ev = await handleRunRole(dir, { roleKind: "evaluator", contractPath, loop: LOOP }, undefined, deps());
    const evPayload = JSON.parse(ev.content[0]!.text);
    expect(evPayload.verdict).toBe("fail");
    expect(evPayload.contractDrift).toMatchObject({ stage: "grade", readHash: sha12(CONTRACT_A), currentHash: sha12(CONTRACT_B) });
    expect(ev.content[0]!.text).not.toContain("contractReadHash");
  });

  it("CLI --json carries contractDrift on both branches; no contractReadHash", async () => {
    const { ctx } = await makeCtx();
    for (const [kind, drift] of [["generator", DRIFT_GEN], ["evaluator", DRIFT_GRADE]] as const) {
      const fakeRun = (async () => fakeResult(kind, drift)) as never;
      const out = await captureStdout(() => cmdRoleRun(ctx, { kind, json: true, ...(kind === "generator" ? { "brief-text": "build" } : {}) }, fakeRun, async () => {}));
      const parsed = JSON.parse(out);
      expect(parsed.contractDrift, kind).toEqual(drift);
      expect(out, kind).not.toContain("contractReadHash");
    }
  });

  it("buildRunRolePayload: contractDrift forwarded on both branches and kept by toParentSummary; contractReadHash never", () => {
    const worker = buildRunRolePayload(fakeResult("generator", DRIFT_GEN), 75);
    const verdict = buildRunRolePayload(fakeResult("evaluator", DRIFT_GRADE), 75);
    expect(worker.contractDrift).toEqual(DRIFT_GEN);
    expect(verdict.contractDrift).toEqual(DRIFT_GRADE);
    for (const p of [worker, verdict]) {
      expect(p).not.toHaveProperty("contractReadHash");
      expect(toParentSummary(p).contractDrift).toEqual(p.contractDrift);
    }
    expect(PARENT_SAFE_FIELDS).toContain("contractDrift");
    for (const kind of ["generator", "evaluator"] as const) expect(buildRunRolePayload(fakeResult(kind), 75)).not.toHaveProperty("contractDrift");
  });

  it("CLI human output: one warning line with both hashes and the hint; none without contractDrift", async () => {
    const { ctx } = await makeCtx();
    const prior = process.env.SPARRA_LOG_IN_TESTS;
    process.env.SPARRA_LOG_IN_TESTS = "1";
    try {
      for (const [kind, drift] of [["generator", DRIFT_GEN], ["evaluator", DRIFT_GRADE]] as const) {
        const withDrift = await captureStdout(() => cmdRoleRun(ctx, { kind, ...(kind === "generator" ? { "brief-text": "build" } : {}) }, (async () => fakeResult(kind, drift)) as never, async () => {}));
        const lines = withDrift.split("\n").filter((l) => l.includes(drift.readHash) && l.includes(drift.currentHash));
        expect(lines, kind).toHaveLength(1);
        expect(lines[0]).toContain(CONTRACT_DRIFT_HINT);
        const without = await captureStdout(() => cmdRoleRun(ctx, { kind, ...(kind === "generator" ? { "brief-text": "build" } : {}) }, (async () => fakeResult(kind)) as never, async () => {}));
        expect(without, kind).not.toMatch(/contractDrift/);
        expect(without, kind).not.toContain(CONTRACT_DRIFT_HINT);
      }
    } finally {
      if (prior === undefined) delete process.env.SPARRA_LOG_IN_TESTS;
      else process.env.SPARRA_LOG_IN_TESTS = prior;
    }
  });
});
