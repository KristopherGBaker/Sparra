import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describeRealBin } from "./helpers/judgeEnv.ts";
import { loadCtxForRole } from "../src/context.ts";
import { parse } from "../src/util/args.ts";
import { cmdTrace, parseTraceArgs } from "../src/phases/trace.ts";
import { cmdLoop, parseLoopArgs, type LoopCmdDeps } from "../src/phases/loop.ts";
import {
  loopTrailerLine,
  parseSparraTrailer,
  realLineageFs,
  stripSparraTrailers,
  type LineageDeps,
  type LineageGit,
  type TraceReport,
} from "../src/lineage.ts";

/**
 * Loop-unit lineage: the `Sparra-Unit: <unit> · loop <loopId>` trailer grammar, the zero-spend
 * `sparra loop trailer` command, and `sparra trace` over a loop ledger. Fixtures are fresh `mkdtemp`
 * dirs driven through the CLI's own parse → command path with a FAKE git (no subprocess, no model);
 * one `describeRealBin` block spawns the real CLI with a git that records any call.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(here, "..", "bin", "sparra.mjs");
const sha12 = (s: string | Uint8Array): string => createHash("sha256").update(s).digest("hex").slice(0, 12);

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function fixture(): string {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-looptrace-")));
  tmpDirs.push(parent);
  const root = path.join(parent, "repo");
  fs.mkdirSync(root);
  return root;
}

function put(root: string, rel: string, content: string | Uint8Array): string {
  const p = path.isAbsolute(rel) ? rel : path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

const jsonl = (recs: unknown[]): string => recs.map((r) => JSON.stringify(r)).join("\n") + "\n";

const MARK = "BODY-CANARY-3f9e";
const CONTRACT = `## Assertions\n1. login works ${MARK}\n`;

function run(over: Record<string, unknown>): Record<string, unknown> {
  return { v: 1, at: "2026-11-30T00:00:00.000Z", loop: "auth-batch", unit: "auth-i1", role: "generator", backend: "claude", model: "opus", sessionId: "s1", ok: true, costUsd: 0.5, ...over };
}

/** A loop dir with a plan + a ledger: contract-generator → generator → evaluator for auth-i1, plus another unit. */
function loopFixture(root: string, loopId = "auth-batch") {
  const contractPath = put(root, ".sparra/contracts/auth-i1.contract.md", CONTRACT);
  const verdictPath = put(root, ".sparra/verdicts/role-run-evaluator-x.verdict.md", `${MARK} verdict\n`);
  const critiquePath = put(root, ".sparra/critiques/role-run-contract-evaluator-x.critique.md", `${MARK} critique\n`);
  put(root, `.sparra/briefs/auth-i1.md`, `${MARK} brief\n`);
  const plan = put(root, `.sparra/loop/${loopId}/PLAN.md`, `# Auth\n\n${MARK}\n`);
  const recs = [
    run({ loop: loopId, role: "contract-evaluator", backend: "codex", model: "gpt-5.5", sessionId: "s-ce", costUsd: 0.1, critiquePath, contractPath, contractHash: sha12(CONTRACT) }),
    run({ loop: loopId, role: "generator", sessionId: "s-gen", costUsd: 1.25, contractPath, contractHash: sha12(CONTRACT) }),
    run({ loop: loopId, unit: "auth-i2", role: "generator", sessionId: "s-other", costUsd: 9 }),
    run({ loop: loopId, role: "evaluator", backend: "codex", model: "gpt-5.5", sessionId: "s-eval", costUsd: 0.4, verdictPath, contractPath, contractHash: sha12(CONTRACT), pass: true, score: 92.5, sameModelGrade: false }),
  ];
  const ledger = put(root, `.sparra/loop/${loopId}/ledger.jsonl`, jsonl(recs));
  return { contractPath, verdictPath, critiquePath, plan, ledger };
}

interface FakeGitSpec {
  refs?: Record<string, string>;
  messages?: Record<string, string>;
  grep?: Record<string, { sha: string; subject: string }[]>;
}
function fakeGit(spec: FakeGitSpec = {}): { git: LineageGit; calls: { op: string; arg: string }[] } {
  const calls: { op: string; arg: string }[] = [];
  return {
    calls,
    git: {
      revParse: (_r, ref) => (calls.push({ op: "revParse", arg: ref }), spec.refs?.[ref] ?? null),
      commitMessage: (_r, sha) => (calls.push({ op: "commitMessage", arg: sha }), spec.messages?.[sha] ?? null),
      logGrep: (_r, fixed) => (calls.push({ op: "logGrep", arg: fixed }), spec.grep?.[fixed] ?? []),
    },
  };
}
const deps = (git: LineageGit, fsOver: Partial<LineageDeps["fs"]> = {}): LineageDeps => ({ git, fs: { ...realLineageFs, ...fsOver } });

async function trace(root: string, argv: string[], lineage: LineageDeps) {
  const { positionals, flags } = parse(["trace", ...argv]);
  const ctx = await loadCtxForRole(root, { deferAutoProbe: true, allowUntrusted: true });
  let stdout = "";
  let stderr = "";
  const prev = process.exitCode;
  const code = await cmdTrace(ctx, parseTraceArgs(positionals, flags), { lineage, stdout: (s) => (stdout += s), stderr: (s) => (stderr += s + "\n") });
  process.exitCode = prev;
  return { code, stdout, stderr };
}
async function traceJson(root: string, target: string, lineage: LineageDeps): Promise<TraceReport> {
  const r = await trace(root, [target, "--json"], lineage);
  expect(r.code, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as TraceReport;
}

// ── assertion 6: trailer grammar ─────────────────────────────────────────────────────────────────

describe("loop trailer grammar (A6)", () => {
  it("parses Sparra-Unit · loop with and without the contract segment as a loop-unit", () => {
    expect(parseSparraTrailer("feat: x\n\nSparra-Unit: simp-i1 · loop simp-batch")).toEqual({ kind: "loop-unit", id: "simp-i1", runId: "simp-batch", hashAtCommit: null });
    expect(parseSparraTrailer("feat: x\n\nSparra-Unit: U3 · loop l1 · contract sha256:0123456789ab\n")).toEqual({ kind: "loop-unit", id: "U3", runId: "l1", hashAtCommit: "0123456789ab" });
  });

  it("the build and old conduct forms still parse exactly as before; a label/kind mismatch is not a trailer", () => {
    expect(parseSparraTrailer("x\n\nSparra-Item: u1 · build run-1 · contract sha256:0123456789ab")).toEqual({ kind: "build-item", id: "u1", runId: "run-1", hashAtCommit: "0123456789ab" });
    expect(parseSparraTrailer("x\n\nSparra-Unit: u1 · conduct run-c · score 90")).toEqual({ kind: "conduct-unit", id: "u1", runId: "run-c", score: 90, hashAtCommit: null });
    expect(parseSparraTrailer("x\n\nSparra-Item: u1 · loop l1")).toBeNull();
    expect(parseSparraTrailer("x\n\nSparra-Unit: u1 · build run-1")).toBeNull();
    expect(parseSparraTrailer("x\n\nSparra-Unit: u1 · loops l1")).toBeNull();
  });

  it("the LAST trailer wins; stripSparraTrailers strips the loop form too", () => {
    const msg = "feat: x\n\nbody\n\nSparra-Item: u1 · build run-1\nSparra-Unit: auth-i1 · loop auth-batch · contract sha256:0123456789ab";
    expect(parseSparraTrailer(msg)?.kind).toBe("loop-unit");
    expect(stripSparraTrailers(msg)).toBe("feat: x\n\nbody");
    expect(stripSparraTrailers("a\n  Sparra-Unit: u · loop l")).toBe("a");
  });

  it("loopTrailerLine round-trips through the parser", () => {
    const line = loopTrailerLine("auth-batch", "auth-i1", "0123456789ab");
    expect(line).toBe("Sparra-Unit: auth-i1 · loop auth-batch · contract sha256:0123456789ab");
    expect(parseSparraTrailer(`x\n\n${line}`)).toEqual({ kind: "loop-unit", id: "auth-i1", runId: "auth-batch", hashAtCommit: "0123456789ab" });
    expect(loopTrailerLine("l", "u", null)).toBe("Sparra-Unit: u · loop l");
  });
});

// ── assertion 7: the trailer command ─────────────────────────────────────────────────────────────

function loopCmd(root: string, argv: string[], over: LoopCmdDeps = {}) {
  const { positionals, flags } = parse(["loop", ...argv]);
  let stdout = "";
  let stderr = "";
  const reads: string[] = [];
  const prev = process.exitCode;
  const code = cmdLoop(root, parseLoopArgs(positionals, flags), {
    readText: (p) => (reads.push(p), realLineageFs.readText(p)),
    readBytes: (p) => (reads.push(p), realLineageFs.readBytes(p)),
    stdout: (s) => (stdout += s),
    stderr: (s) => (stderr += s + "\n"),
    ...over,
  });
  process.exitCode = prev;
  return { code, stdout, stderr, reads };
}

describe("sparra loop trailer (A7)", () => {
  it("--contract <path>: exactly one line, hash = contractHashOf(file bytes) (raw bytes, non-UTF-8 too)", () => {
    const root = fixture();
    const bytes = Buffer.from([255, 65, 10]);
    const c = put(root, "c.md", bytes);
    const r = loopCmd(root, ["trailer", "auth-batch", "auth-i1", "--contract", c]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`Sparra-Unit: auth-i1 · loop auth-batch · contract sha256:${sha12(bytes)}\n`);
    expect(r.stdout.split("\n").filter(Boolean)).toHaveLength(1);
  });

  it("no --contract: the newest contract path the ledger recorded for THAT unit", () => {
    const root = fixture();
    const older = put(root, "older.md", "old contract\n");
    const newer = put(root, "newer.md", "new contract\n");
    const otherUnit = put(root, "other.md", "other unit's contract\n");
    put(root, ".sparra/loop/l1/ledger.jsonl", jsonl([
      run({ loop: "l1", unit: "u1", contractPath: older }),
      run({ loop: "l1", unit: "u1", contractPath: newer }),
      run({ loop: "l1", unit: "u1" }),
      run({ loop: "l1", unit: "u2", contractPath: otherUnit }),
    ]));
    const r = loopCmd(root, ["trailer", "l1", "u1"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`Sparra-Unit: u1 · loop l1 · contract sha256:${sha12("new contract\n")}\n`);
  });

  it("no ledger, no recorded contract, or an unreadable recorded contract → no hash segment", () => {
    const root = fixture();
    expect(loopCmd(root, ["trailer", "l1", "u1"]).stdout).toBe("Sparra-Unit: u1 · loop l1\n");
    put(root, ".sparra/loop/l2/ledger.jsonl", jsonl([run({ loop: "l2", unit: "u1" })]) + '{"torn');
    expect(loopCmd(root, ["trailer", "l2", "u1"]).stdout).toBe("Sparra-Unit: u1 · loop l2\n");
    put(root, ".sparra/loop/l3/ledger.jsonl", jsonl([run({ loop: "l3", unit: "u1", contractPath: path.join(root, "gone.md") })]));
    const r = loopCmd(root, ["trailer", "l3", "u1"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("Sparra-Unit: u1 · loop l3\n");
  });

  it("an unsafe loop or unit id exits non-zero with NOTHING on stdout and no read", () => {
    const root = fixture();
    for (const [l, u] of [["../x", "u1"], ["l1", "a/b"], ["l1", "x".repeat(65)], ["a..b", "u1"], ["l1", ".u"]]) {
      const r = loopCmd(root, ["trailer", l!, u!]);
      expect(r.code, `${l} ${u}`).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toMatch(/not a safe id/);
      expect(r.reads).toEqual([]);
    }
  });

  it("usage errors and an unreadable --contract exit 1 with nothing on stdout", () => {
    const root = fixture();
    for (const argv of [[], ["trailer"], ["trailer", "l1"], ["trailer", "l1", "u1", "x"], ["show", "l1", "u1"], ["trailer", "l1", "u1", "--json"], ["trailer", "l1", "u1", "--contract"], ["trailer", "l1", "u1", "--contract", path.join(root, "nope.md")]]) {
      const r = loopCmd(root, argv);
      expect(r.code, argv.join(" ")).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr.length).toBeGreaterThan(0);
    }
  });

  it("reads only the ledger (and the one contract it hashes) through the injected seams — no git seam exists", () => {
    const root = fixture();
    const c = put(root, "c.md", "x");
    put(root, ".sparra/loop/l1/ledger.jsonl", jsonl([run({ loop: "l1", unit: "u1", contractPath: c })]));
    const r = loopCmd(root, ["trailer", "l1", "u1"]);
    expect(r.reads).toEqual([path.join(root, ".sparra", "loop", "l1", "ledger.jsonl"), c]);
    expect(fs.readdirSync(path.join(root, ".sparra", "loop", "l1"))).toEqual(["ledger.jsonl"]); // nothing written
  });
});

// ── assertion 8: trace over a loop ledger ────────────────────────────────────────────────────────

describe("trace — loop units (A8)", () => {
  const S1 = "a".repeat(40);
  const S2 = "b".repeat(40);
  const PREFIX = "Sparra-Unit: auth-i1 · loop auth-batch";
  const commitGit = (hash: string | null) =>
    fakeGit({
      refs: { HEAD: S1 },
      messages: { [S1]: `feat: login\n\n${PREFIX}${hash ? ` · contract sha256:${hash}` : ""}\n`, [S2]: `fix: login\n\n${PREFIX}\n` },
      grep: { [PREFIX]: [{ sha: S1, subject: "feat: login" }, { sha: S2, subject: "fix: login" }] },
    });

  it("resolves a commit with a loop trailer and joins the ledger: role-runs, cost, contract match, plan, sessions, commits", async () => {
    const root = fixture();
    const { contractPath, verdictPath, critiquePath, plan, ledger } = loopFixture(root);
    const r = await traceJson(root, "HEAD", deps(commitGit(sha12(CONTRACT)).git));
    expect(r.kind).toBe("loop-unit");
    expect(r.id).toBe("auth-i1");
    expect(r.runId).toBe("auth-batch");
    expect(r.target).toEqual({ input: "HEAD", resolvedVia: "commit" });
    expect(r.roleRuns!.map((x) => [x.role, x.backend, x.model, x.sessionId, x.ok, x.costUsd, x.pass, x.score])).toEqual([
      ["contract-evaluator", "codex", "gpt-5.5", "s-ce", true, 0.1, null, null],
      ["generator", "claude", "opus", "s-gen", true, 1.25, null, null],
      ["evaluator", "codex", "gpt-5.5", "s-eval", true, 0.4, true, 92.5],
    ]);
    expect(r.roleRuns![0]!.critiquePath).toBe(critiquePath);
    expect(r.roleRuns![2]!.verdictPath).toBe(verdictPath);
    expect(r.totalCost).toBeCloseTo(1.75, 10); // the other unit's $9 is not counted
    expect(r.contract).toEqual({ path: contractPath, hashOnDisk: sha12(CONTRACT), hashAtCommit: sha12(CONTRACT), match: "match" });
    expect(r.planRef).toBe(plan);
    expect(r.sessions.map((s) => [s.role, s.sessionId, s.source, s.recordPath])).toEqual([
      ["contract-evaluator", "s-ce", "loop-ledger", ledger],
      ["generator", "s-gen", "loop-ledger", ledger],
      ["evaluator", "s-eval", "loop-ledger", ledger],
    ]);
    expect(r.commits).toEqual([{ sha: S1, subject: "feat: login" }, { sha: S2, subject: "fix: login" }]);
    for (const field of ["title", "briefPath", "outcome", "stopReportPath"]) expect(r.missing.some((m) => m.startsWith(`${field}:`)), field).toBe(true);
    expect(r.title).toBeNull();
    expect(r.outcome).toBeNull();
  });

  it("contract mismatch (edited on disk) and unknown (hashless trailer)", async () => {
    const root = fixture();
    const { contractPath } = loopFixture(root);
    fs.writeFileSync(contractPath, CONTRACT.replace("login", "logon"));
    const mis = await traceJson(root, "HEAD", deps(commitGit(sha12(CONTRACT)).git));
    expect(mis.contract.match).toBe("mismatch");
    const unk = await traceJson(root, "HEAD", deps(commitGit(null).git));
    expect(unk.contract.hashAtCommit).toBeNull();
    expect(unk.contract.match).toBe("unknown");
  });

  it("a bare unit id found in exactly one loop ledger resolves; hashAtCommit comes from the newest trailer commit", async () => {
    const root = fixture();
    loopFixture(root);
    const r = await traceJson(root, "auth-i1", deps(commitGit(sha12(CONTRACT)).git));
    expect(r.target).toEqual({ input: "auth-i1", resolvedVia: "id" });
    expect(r.kind).toBe("loop-unit");
    expect(r.runId).toBe("auth-batch");
    expect(r.contract.match).toBe("match");
  });

  it("an id in two loops → exit 1 listing both; <unit>@<loopId> resolves each", async () => {
    const root = fixture();
    loopFixture(root, "auth-batch");
    loopFixture(root, "auth-redo");
    const amb = await trace(root, ["auth-i1"], deps(fakeGit().git));
    expect(amb.code).toBe(1);
    expect(amb.stdout).toBe("");
    expect(amb.stderr).toContain("auth-i1@auth-batch (loop unit)");
    expect(amb.stderr).toContain("auth-i1@auth-redo (loop unit)");
    const r = await traceJson(root, "auth-i1@auth-redo", deps(fakeGit().git));
    expect(r.target.resolvedVia).toBe("id@run");
    expect(r.runId).toBe("auth-redo");
    expect(r.planRef).toBe(path.join(root, ".sparra", "loop", "auth-redo", "PLAN.md"));
  });

  it("an id in a loop AND a build run → exit 1 listing both kinds", async () => {
    const root = fixture();
    loopFixture(root);
    put(root, ".sparra/runs/run-1/auth-i1/attempts.jsonl", jsonl([{ attemptId: "a1", round: 1 }]));
    const amb = await trace(root, ["auth-i1"], deps(fakeGit().git));
    expect(amb.code).toBe(1);
    expect(amb.stderr).toContain("auth-i1@run-1 (build item)");
    expect(amb.stderr).toContain("auth-i1@auth-batch (loop unit)");
    expect((await traceJson(root, "auth-i1@auth-batch", deps(fakeGit().git))).kind).toBe("loop-unit");
    expect((await traceJson(root, "auth-i1@run-1", deps(fakeGit().git))).kind).toBe("build-item");
  });

  it("missing pieces are listed, not invented: no ledger, no plan, no commits", async () => {
    const root = fixture();
    const s = "c".repeat(40);
    const { git } = fakeGit({ refs: { HEAD: s }, messages: { [s]: "x\n\nSparra-Unit: u9 · loop gone-loop" } });
    const r = await traceJson(root, "HEAD", deps(git));
    expect(r.kind).toBe("loop-unit");
    expect(r.roleRuns).toEqual([]);
    expect(r.totalCost).toBeNull();
    expect(r.planRef).toBeNull();
    expect(r.contract).toEqual({ path: null, hashOnDisk: null, hashAtCommit: null, match: "unknown" });
    for (const field of ["roleRuns", "planRef", "totalCost", "contract", "commits"]) expect(r.missing.some((m) => m.startsWith(`${field}:`)), field).toBe(true);
    expect(fs.existsSync(path.join(root, ".sparra"))).toBe(false); // read-only
  });

  it("a trailer naming an unsafe unit/loop id reads no loop artifact", async () => {
    const root = fixture();
    loopFixture(root);
    const s = "d".repeat(40);
    const reads: string[] = [];
    const spy = { readText: (p: string) => (reads.push(p), realLineageFs.readText(p)), exists: (p: string) => (reads.push(p), realLineageFs.exists(p)), readBytes: (p: string) => (reads.push(p), realLineageFs.readBytes(p)) };
    const { git } = fakeGit({ refs: { HEAD: s }, messages: { [s]: "x\n\nSparra-Unit: a..b · loop auth-batch" } });
    const r = await traceJson(root, "HEAD", deps(git, spy));
    expect(r.missing.some((m) => m.startsWith("artifacts:"))).toBe(true);
    expect(r.roleRuns).toEqual([]);
    // Only target discovery (for the literal "HEAD") reads the ledgers; nothing is built from the
    // trailer's unsafe id — no plan probe, no contract hash.
    const loopReads = reads.filter((p) => p.includes(`${path.sep}loop${path.sep}`));
    for (const p of loopReads) expect(p.endsWith("ledger.jsonl"), p).toBe(true);
    expect(reads.some((p) => p.endsWith("PLAN.md") || p.endsWith(".contract.md"))).toBe(false);
  });

  it("no verdict/contract/brief/plan body in text or --json output; only JSON/JSONL + the hashed contract are read", async () => {
    const root = fixture();
    const { contractPath, verdictPath, plan } = loopFixture(root);
    for (const argv of [["HEAD"], ["HEAD", "--json"], ["auth-i1"], ["auth-i1", "--json"]]) {
      const reads: string[] = [];
      const spy = { readText: (p: string) => (reads.push(p), realLineageFs.readText(p)), readBytes: (p: string) => (reads.push(p), realLineageFs.readBytes(p)) };
      const r = await trace(root, argv, deps(commitGit(sha12(CONTRACT)).git, spy));
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout + r.stderr).not.toContain(MARK);
      expect(r.stdout).toContain(verdictPath); // positive control: the paths ARE reported
      expect(r.stdout).toContain(contractPath);
      expect(r.stdout).toContain(plan);
      for (const p of reads.filter((x) => !x.endsWith(".json") && !x.endsWith(".jsonl"))) expect(p).toBe(contractPath);
    }
  });

  it("the human view names the loop unit, each role-run, total cost, plan and commits", async () => {
    const root = fixture();
    const { verdictPath, critiquePath, plan } = loopFixture(root);
    const r = await trace(root, ["HEAD"], deps(commitGit(sha12(CONTRACT)).git));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("auth-i1@auth-batch (loop unit) — via commit");
    expect(r.stdout).toContain("role-runs (3):");
    expect(r.stdout).toMatch(/evaluator codex\/gpt-5\.5 s-eval ok \$0\.40 pass 92\.5/);
    expect(r.stdout).toContain(`verdict: ${verdictPath}`);
    expect(r.stdout).toContain(`critique: ${critiquePath}`);
    expect(r.stdout).toContain(`plan:     ${plan}`);
    expect(r.stdout).toContain("total cost: $1.75");
    expect(r.stdout).toContain("[match]");
    expect(r.stdout).toContain(`${S1.slice(0, 12)} feat: login`);
  });
});

// ── real CLI: `loop trailer` never spawns git ────────────────────────────────────────────────────

describeRealBin("loop trailer — real CLI (a recording fake git on PATH)", () => {
  it("prints one trailer line from the ledger and never invokes git", { timeout: 60_000 }, () => {
    const root = fixture();
    const fakeBin = path.join(path.dirname(root), "fakebin");
    const marker = path.join(path.dirname(root), "git-was-called");
    put(root, path.join(fakeBin, "git"), `#!/bin/sh\necho "$@" >> "${marker}"\nexit 1\n`);
    fs.chmodSync(path.join(fakeBin, "git"), 0o755);
    const c = put(root, ".sparra/contracts/u1.contract.md", CONTRACT);
    put(root, ".sparra/loop/l1/ledger.jsonl", jsonl([run({ loop: "l1", unit: "u1", contractPath: c })]));
    const env = { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}` } as NodeJS.ProcessEnv;
    delete env.VITEST; // the phase logger is silenced under vitest — the child must print
    const ok = spawnSync(process.execPath, [BIN, "loop", "trailer", "l1", "u1"], { cwd: root, encoding: "utf8", env, timeout: 50_000 });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toBe(`Sparra-Unit: u1 · loop l1 · contract sha256:${sha12(CONTRACT)}\n`);
    const bad = spawnSync(process.execPath, [BIN, "loop", "trailer", "../x", "u1"], { cwd: root, encoding: "utf8", env, timeout: 50_000 });
    expect(bad.status).not.toBe(0);
    expect(bad.stdout).toBe("");
    expect(fs.existsSync(marker)).toBe(false);
  });
});
