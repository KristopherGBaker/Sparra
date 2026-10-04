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
import { defaultUnitWorktreeDir } from "../src/build/unitWorktree.ts";
import {
  contractHashOf,
  hasTrailerLine,
  realLineageFs,
  type LineageDeps,
  type LineageGit,
  type TraceReport,
} from "../src/lineage.ts";

/**
 * `sparra trace` — the zero-spend, read-only lineage join (`src/lineage.ts` + `src/phases/trace.ts`).
 * Every test builds a FRESH `mkdtemp` fixture and drives the command through its imported seams with a
 * FAKE git (no subprocess, no model). Exactly one `describeRealBin` block spawns the real CLI.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(here, "..", "bin", "sparra.mjs");
const sha12 = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 12);

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A fresh fixture: `<parent>/repo` is the project root, so unit-worktree siblings stay inside `<parent>`. */
function fixture(): string {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-trace-")));
  tmpDirs.push(parent);
  const root = path.join(parent, "repo");
  fs.mkdirSync(root);
  return root;
}

function put(root: string, rel: string, content: string): string {
  const p = path.isAbsolute(rel) ? rel : path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

const jsonl = (recs: unknown[]): string => recs.map((r) => JSON.stringify(r)).join("\n") + "\n";

function ledgerRec(round: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    attemptId: `a${round}`,
    parentAttemptId: round === 1 ? null : `a${round - 1}`,
    lineage: 0,
    round,
    kind: round === 1 ? "initial" : "patch",
    decision: "continue-patch",
    score: 70 + round,
    verdict: "fail",
    verdictPath: null,
    reason: `round ${round} reason`,
    cost: round * 0.1,
    at: `2026-10-0${round}T00:00:00.000Z`,
    ...over,
  };
}

interface FakeGitSpec {
  refs?: Record<string, string>;
  messages?: Record<string, string>;
  grep?: Record<string, { sha: string; subject: string }[]>;
}

/** A fake git seam with a call log (every method is a read). */
function fakeGit(spec: FakeGitSpec = {}): { git: LineageGit; calls: { op: string; arg: string }[] } {
  const calls: { op: string; arg: string }[] = [];
  const git: LineageGit = {
    revParse: (_root, ref) => {
      calls.push({ op: "revParse", arg: ref });
      return spec.refs?.[ref] ?? null;
    },
    commitMessage: (_root, sha) => {
      calls.push({ op: "commitMessage", arg: sha });
      return spec.messages?.[sha] ?? null;
    },
    logGrep: (_root, fixed) => {
      calls.push({ op: "logGrep", arg: fixed });
      return spec.grep?.[fixed] ?? [];
    },
  };
  return { git, calls };
}

interface RunOut {
  code: number;
  stdout: string;
  stderr: string;
}

/** Drive `sparra trace <argv…>` through the CLI's own parse → parseTraceArgs → cmdTrace path. */
async function trace(root: string, argv: string[], lineage: LineageDeps): Promise<RunOut> {
  const { positionals, flags } = parse(["trace", ...argv]);
  const ctx = await loadCtxForRole(root, { deferAutoProbe: true });
  let stdout = "";
  let stderr = "";
  const prev = process.exitCode;
  const code = await cmdTrace(ctx, parseTraceArgs(positionals, flags), {
    lineage,
    stdout: (s) => (stdout += s),
    stderr: (s) => (stderr += s + "\n"),
  });
  process.exitCode = prev;
  return { code, stdout, stderr };
}

async function traceJson(root: string, target: string, lineage: LineageDeps): Promise<TraceReport> {
  const r = await trace(root, [target, "--json"], lineage);
  expect(r.code, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as TraceReport;
}

const deps = (git: LineageGit, fsOver: Partial<LineageDeps["fs"]> = {}): LineageDeps => ({
  git,
  fs: { ...realLineageFs, ...fsOver },
});

// ── build-item fixture (A7) ─────────────────────────────────────────────────────────────────────

const CONTRACT = "## Item\nparser\n## Assertions\n1. nested groups parse\n";

function buildFixture(root: string, opts: { runId?: string; stateRun?: string } = {}): void {
  const runId = opts.runId ?? "run-1";
  put(
    root,
    ".sparra/state.json",
    JSON.stringify({
      version: 1,
      mode: "existing",
      phase: "build",
      createdAt: "x",
      updatedAt: "x",
      planning: { turns: 0 },
      freeze: {},
      build: {
        runId: opts.stateRun ?? runId,
        items: {
          u1: { status: "passed", round: 3, pivots: 0, criterionFailStreak: {}, costUsd: 1.23, generatorSessionId: "s-gen", generatorBackend: "codex" },
        },
      },
    }),
  );
  put(root, ".sparra/workitems/items.json", JSON.stringify([{ id: "u1", title: "Add the parser", summary: "s", dependsOn: [], rationale: "" }]));
  put(root, ".sparra/frozen/PLAN.frozen.md", "# plan\n");
  put(root, ".sparra/contracts/u1.contract.md", CONTRACT);
  put(
    root,
    `.sparra/runs/${runId}/u1/attempts.jsonl`,
    jsonl([
      ledgerRec(1, { verdictPath: path.join(root, `.sparra/verdicts/${runId}/u1.r1.verdict.md`) }),
      ledgerRec(2, { verdictPath: path.join(root, `.sparra/verdicts/${runId}/u1.r2.verdict.md`) }),
      ledgerRec(3, { decision: "accept", verdict: "pass", score: 91, cost: 1.2, verdictPath: path.join(root, `.sparra/verdicts/${runId}/u1.r3.verdict.md`) }),
    ]),
  );
}

describe("trace — build-item join (A7)", () => {
  it("joins state.json + items.json + frozen plan + contract + 3-round ledger; stop report absent → missing", async () => {
    const root = fixture();
    buildFixture(root);
    const { git } = fakeGit();
    const r = await traceJson(root, "u1", deps(git));
    expect(r.kind).toBe("build-item");
    expect(r.id).toBe("u1");
    expect(r.runId).toBe("run-1");
    expect(r.target).toEqual({ input: "u1", resolvedVia: "id" });
    expect(r.title).toBe("Add the parser");
    expect(r.planRef).toBe(path.join(root, ".sparra/frozen/PLAN.frozen.md"));
    const ledger = fs
      .readFileSync(path.join(root, ".sparra/runs/run-1/u1/attempts.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(r.rounds).toEqual(ledger);
    expect(r.rounds.map((x) => [x.attemptId, x.parentAttemptId, x.lineage, x.reason])).toEqual([
      ["a1", null, 0, "round 1 reason"],
      ["a2", "a1", 0, "round 2 reason"],
      ["a3", "a2", 0, "round 3 reason"],
    ]);
    expect(r.outcome).toBe("passed");
    expect(r.totalCost).toBe(1.23);
    expect(r.stopReportPath).toBeNull();
    expect(r.missing.some((m) => m.startsWith("stopReportPath"))).toBe(true);
    expect(r.sessions).toEqual([{ sessionId: "s-gen", backend: "codex", role: "generator", source: "state.json" }]);
    expect(r.contract.path).toBe(path.join(root, ".sparra/contracts/u1.contract.md"));
    expect(r.contract.hashOnDisk).toBe(sha12(CONTRACT));
    expect(r.missing).toContain("sessions: only the generator session is recorded per item");
  });

  it("the human view is compact and names the pieces (and the items.json path)", async () => {
    const root = fixture();
    buildFixture(root);
    put(root, ".sparra/reports/run-1/u1.stop.md", "stop body\n");
    const r = await trace(root, ["u1"], deps(fakeGit().git));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("u1@run-1 (build item)");
    expect(r.stdout).toContain("Add the parser");
    expect(r.stdout).toContain(path.join(root, ".sparra/workitems/items.json"));
    expect(r.stdout).toContain("r3 patch");
    expect(r.stdout).toContain(path.join(root, ".sparra/reports/run-1/u1.stop.md"));
    expect(r.stdout).toContain("generator codex s-gen");
    expect(r.stdout).not.toContain("stop body");
  });
});

// ── contract match (A3) ─────────────────────────────────────────────────────────────────────────

describe("trace — contract match discriminates (A3)", () => {
  function withCommit(contractAtCommit: string, segment = true) {
    const h = sha12(contractAtCommit);
    const msg = `feat: x\n\nSparra-Item: u1 · build run-1${segment ? ` · contract sha256:${h}` : ""}\n`;
    return { h, ...fakeGit({ refs: { HEAD: "a".repeat(40) }, messages: { ["a".repeat(40)]: msg } }) };
  }

  it("(a) on-disk contract byte-identical to the committed one → match", async () => {
    const root = fixture();
    buildFixture(root);
    const { h, git } = withCommit(CONTRACT);
    const r = await traceJson(root, "HEAD", deps(git));
    expect(r.contract).toEqual({ path: path.join(root, ".sparra/contracts/u1.contract.md"), hashOnDisk: h, hashAtCommit: h, match: "match" });
  });

  it("(b) on-disk contract edited by ONE character (a distinct file) → mismatch", async () => {
    const root = fixture();
    buildFixture(root);
    const edited = CONTRACT.replace("nested", "nestex");
    expect(edited).not.toBe(CONTRACT);
    put(root, ".sparra/contracts/u1.contract.md", edited);
    const { h, git } = withCommit(CONTRACT);
    const r = await traceJson(root, "HEAD", deps(git));
    expect(r.contract.match).toBe("mismatch");
    expect(r.contract.hashAtCommit).toBe(h);
    expect(r.contract.hashOnDisk).toBe(sha12(edited));
    expect(r.contract.hashOnDisk).not.toBe(r.contract.hashAtCommit);
  });

  it("(c) trailer without a contract segment OR contract file missing → unknown", async () => {
    const root = fixture();
    buildFixture(root);
    const noSeg = withCommit(CONTRACT, false);
    const r1 = await traceJson(root, "HEAD", deps(noSeg.git));
    expect(r1.contract.hashAtCommit).toBeNull();
    expect(r1.contract.match).toBe("unknown");

    fs.rmSync(path.join(root, ".sparra/contracts/u1.contract.md"));
    const withSeg = withCommit(CONTRACT);
    const r2 = await traceJson(root, "HEAD", deps(withSeg.git));
    expect(r2.contract.path).toBeNull();
    expect(r2.contract.hashAtCommit).toBe(withSeg.h);
    expect(r2.contract.match).toBe("unknown");
  });

  it("(d) a NON-UTF-8 contract hashes its RAW bytes: hashOnDisk == hashAtCommit == sha256(bytes) → match", async () => {
    const root = fixture();
    buildFixture(root);
    const bytes = Buffer.from([255, 65]);
    fs.writeFileSync(path.join(root, ".sparra/contracts/u1.contract.md"), bytes);
    const want = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
    expect(want).toBe("be611a063fe2");
    const s = "c".repeat(40);
    const { git } = fakeGit({ refs: { HEAD: s }, messages: { [s]: `feat\n\nSparra-Item: u1 · build run-1 · contract sha256:${want}\n` } });
    const r = await traceJson(root, "HEAD", deps(git));
    expect(r.contract.hashOnDisk).toBe(want);
    expect(r.contract.hashAtCommit).toBe(want);
    expect(r.contract.match).toBe("match");
    expect(contractHashOf(bytes)).toBe(want);
  });

  it("id-resolved: hashAtCommit comes from the newest trailer commit's message", async () => {
    const root = fixture();
    buildFixture(root);
    const sha = "b".repeat(40);
    const { git } = fakeGit({
      messages: { [sha]: `feat\n\nSparra-Item: u1 · build run-1 · contract sha256:${sha12(CONTRACT)}` },
      grep: { "Sparra-Item: u1 · build run-1": [{ sha, subject: "feat" }] },
    });
    const r = await traceJson(root, "u1", deps(git));
    expect(r.contract.match).toBe("match");
    expect(r.commits).toEqual([{ sha, subject: "feat" }]);
  });
});

// ── commit-ish resolution (A4) ──────────────────────────────────────────────────────────────────

describe("trace — commit-ish resolution + git-syntax safety (A4)", () => {
  it("abc123 / HEAD / feature-x resolve via the trailer; commits lists every logGrep sha in order", async () => {
    const root = fixture();
    buildFixture(root);
    const s1 = "1".repeat(40);
    const s2 = "2".repeat(40);
    const { git, calls } = fakeGit({
      refs: { abc123: s1, HEAD: s1, "feature-x": s1 },
      messages: { [s1]: "feat: a\n\nSparra-Item: u1 · build run-1\n", [s2]: "fix\n\nSparra-Item: u1 · build run-1\n" },
      grep: { "Sparra-Item: u1 · build run-1": [{ sha: s1, subject: "feat: a" }, { sha: s2, subject: "fix" }] },
    });
    for (const t of ["abc123", "HEAD", "feature-x"]) {
      const r = await traceJson(root, t, deps(git));
      expect(r.kind).toBe("build-item");
      expect(r.id).toBe("u1");
      expect(r.runId).toBe("run-1");
      expect(r.target).toEqual({ input: t, resolvedVia: "commit" });
      expect(r.commits.map((c) => c.sha)).toEqual([s1, s2]);
    }
    expect(calls.filter((c) => c.op === "revParse").map((c) => c.arg)).toEqual(["abc123", "HEAD", "feature-x"]);
  });

  it("HEAD@{1} reaches revParse LITERALLY (never split as id@run)", async () => {
    const root = fixture();
    buildFixture(root);
    const s = "3".repeat(40);
    const { git, calls } = fakeGit({ refs: { "HEAD@{1}": s }, messages: { [s]: "x\n\nSparra-Item: u1 · build run-1" } });
    const r = await traceJson(root, "HEAD@{1}", deps(git));
    expect(r.target.resolvedVia).toBe("commit");
    expect(calls.find((c) => c.op === "revParse")?.arg).toBe("HEAD@{1}");
  });

  it("u1@../x is not a qualifier (unsafe segment) → falls to git → unresolvable → exit 1", async () => {
    const root = fixture();
    buildFixture(root);
    const { git, calls } = fakeGit();
    const r = await trace(root, ["u1@../x"], deps(git));
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("u1@../x");
    expect(calls).toEqual([{ op: "revParse", arg: "u1@../x" }]);
  });

  it("a commit without a Sparra trailer → exit 1 naming the target", async () => {
    const root = fixture();
    const s = "4".repeat(40);
    const { git } = fakeGit({ refs: { HEAD: s }, messages: { [s]: "chore: nothing to see\n" } });
    const r = await trace(root, ["HEAD"], deps(git));
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("HEAD");
    expect(r.stderr).toContain("trailer");
  });

  it("a trailer naming an UNSAFE id/runId reads no on-disk artifact (no traversal via commit text)", async () => {
    const root = fixture();
    buildFixture(root);
    const s = "8".repeat(40);
    const reads: string[] = [];
    const { git } = fakeGit({ refs: { HEAD: s }, messages: { [s]: "x\n\nSparra-Item: ../../u1 · build run-1" } });
    const spy = { readText: (p: string) => (reads.push(p), realLineageFs.readText(p)), exists: (p: string) => (reads.push(p), realLineageFs.exists(p)) };
    const r = await traceJson(root, "HEAD", deps(git, spy));
    expect(r.id).toBe("../../u1");
    expect(r.title).toBeNull();
    expect(r.contract.path).toBeNull();
    expect(r.missing.some((m) => m.startsWith("artifacts:"))).toBe(true);
    // Only target-discovery probes (for the literal "HEAD") touched disk — nothing built from the trailer id.
    for (const p of reads) {
      expect(p.startsWith(path.join(root, ".sparra"))).toBe(true);
      expect(path.normalize(p)).toBe(p);
      expect(path.relative(root, p)).not.toMatch(/contracts|items\.json|attempts\.jsonl|reports|frozen/);
    }
  });

  it("a target with a leading '-' never reaches git (no option injection)", async () => {
    const root = fixture();
    const { git, calls } = fakeGit({ refs: { "-x": "9".repeat(40) } });
    const { positionals, flags } = parse(["trace", "-x"]);
    const ctx = await loadCtxForRole(root, { deferAutoProbe: true });
    let stderr = "";
    const prev = process.exitCode;
    const code = await cmdTrace(ctx, parseTraceArgs(positionals, flags), { lineage: deps(git), stdout: () => {}, stderr: (s) => (stderr += s) });
    process.exitCode = prev;
    expect(code).toBe(1);
    expect(stderr).toContain("-x");
    expect(calls).toEqual([]);
  });

  it("hasTrailerLine: a segment boundary — run-1 never matches run-10", () => {
    expect(hasTrailerLine("x\n\nSparra-Item: u1 · build run-1", "Sparra-Item: u1 · build run-1")).toBe(true);
    expect(hasTrailerLine("x\n\nSparra-Item: u1 · build run-1 · contract sha256:0123456789ab", "Sparra-Item: u1 · build run-1")).toBe(true);
    expect(hasTrailerLine("x\n\nSparra-Item: u1 · build run-10", "Sparra-Item: u1 · build run-1")).toBe(false);
  });
});

// ── id resolution + ambiguity (A5) ──────────────────────────────────────────────────────────────

describe("trace — id resolution + ambiguity (A5)", () => {
  it("u1 in two build runs → exit 1 listing both; u1@run-2 resolves", async () => {
    const root = fixture();
    put(root, ".sparra/runs/run-1/u1/attempts.jsonl", jsonl([ledgerRec(1)]));
    put(root, ".sparra/runs/run-2/u1/attempts.jsonl", jsonl([ledgerRec(1)]));
    const { git } = fakeGit();
    const amb = await trace(root, ["u1"], deps(git));
    expect(amb.code).toBe(1);
    expect(amb.stdout).toBe("");
    expect(amb.stderr).toContain("u1@run-1 (build item)");
    expect(amb.stderr).toContain("u1@run-2 (build item)");

    const r = await traceJson(root, "u1@run-2", deps(git));
    expect(r.runId).toBe("run-2");
    expect(r.target.resolvedVia).toBe("id@run");
  });

  it("an id that is a build item in one run AND a conduct unit in another → ambiguous, both kinds listed", async () => {
    const root = fixture();
    put(root, ".sparra/runs/run-1/u1/attempts.jsonl", jsonl([ledgerRec(1)]));
    put(root, ".sparra/conduct/run-c/run.json", JSON.stringify({ runId: "run-c", units: [{ id: "u1", title: "t", outcome: "accepted", briefPath: "/b" }] }));
    const amb = await trace(root, ["u1"], deps(fakeGit().git));
    expect(amb.code).toBe(1);
    expect(amb.stderr).toContain("u1@run-1 (build item)");
    expect(amb.stderr).toContain("u1@run-c (conduct unit)");
    const r = await traceJson(root, "u1@run-c", deps(fakeGit().git));
    expect(r.kind).toBe("conduct-unit");
  });

  it("u1@run-9 (no such run) → falls to git → exit 1 naming the target", async () => {
    const root = fixture();
    put(root, ".sparra/runs/run-1/u1/attempts.jsonl", jsonl([ledgerRec(1)]));
    const { git, calls } = fakeGit();
    const r = await trace(root, ["u1@run-9"], deps(git));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("u1@run-9");
    expect(calls).toEqual([{ op: "revParse", arg: "u1@run-9" }]);
  });
});

// ── reused id: never borrow newer metadata (A6) ─────────────────────────────────────────────────

describe("trace — a reused id never borrows newer metadata (A6)", () => {
  it("u1@run-2 (current) gets cycle-global fields; u1@run-1 gets only its own run-scoped ledger", async () => {
    const root = fixture();
    buildFixture(root, { runId: "run-2" });
    put(root, ".sparra/workitems/items.json", JSON.stringify([{ id: "u1", title: "New title" }]));
    put(root, ".sparra/runs/run-1/u1/attempts.jsonl", jsonl([ledgerRec(1, { reason: "old run reason", cost: 0.05 })]));
    const { git } = fakeGit();

    const cur = await traceJson(root, "u1@run-2", deps(git));
    expect(cur.title).toBe("New title");
    expect(cur.contract.path).not.toBeNull();
    expect(cur.outcome).toBe("passed");
    expect(cur.totalCost).toBe(1.23);
    expect(cur.sessions).toHaveLength(1);

    const old = await traceJson(root, "u1@run-1", deps(git));
    expect(old.rounds).toEqual([ledgerRec(1, { reason: "old run reason", cost: 0.05 })]);
    expect(old.title).toBeNull();
    expect(old.contract.path).toBeNull();
    expect(old.contract.hashOnDisk).toBeNull();
    expect(old.contract.match).toBe("unknown");
    expect(old.outcome).toBeNull();
    expect(old.sessions).toEqual([]);
    expect(old.planRef).toBeNull();
    for (const field of ["title", "contract", "outcome"]) {
      expect(old.missing.some((m) => m.startsWith(`${field}:`) && m.includes("run run-1 is not the current build run"))).toBe(true);
    }
    // The run-1 report falls back to its OWN ledger cost — never state.json's run-2 cost.
    expect(old.totalCost).toBe(0.05);
    const s = JSON.stringify(old);
    expect(s).not.toContain("New title");
    expect(s).not.toContain("s-gen");
    expect(s).not.toContain("1.23");
  });
});

// ── conduct-unit join + session attribution (A8) ────────────────────────────────────────────────

function conductFixture(root: string): { w1: string; w2: string; runDir: string } {
  const runDir = path.join(root, ".sparra/conduct/run-a");
  const w1 = defaultUnitWorktreeDir(root, "w1");
  const w2 = defaultUnitWorktreeDir(root, "w2");
  fs.mkdirSync(w1, { recursive: true });
  fs.mkdirSync(w2, { recursive: true });
  const brief = put(root, ".sparra/conduct/run-a/unit-001/brief.md", "brief body\n");
  const contract = put(root, ".sparra/conduct/run-a/unit-001/contract.md", CONTRACT);
  const stop = put(root, ".sparra/conduct/run-a/unit-001/stop.md", "stop body\n");
  put(
    root,
    ".sparra/conduct/run-a/run.json",
    JSON.stringify({
      runId: "run-a",
      prompt: "p",
      status: "completed",
      units: [
        {
          id: "unit-001", title: "Unit one", outcome: "exhausted", cost: 0.5, briefPath: brief, contractPath: contract,
          stopReport: stop, worktree: "w1", branch: "sparra/w1", committedSha: "c".repeat(40),
        },
        { id: "unit-002", title: "Unit two", outcome: "accepted", briefPath: path.join(runDir, "unit-002/brief.md"), worktree: "w2" },
      ],
    }),
  );
  put(root, ".sparra/conduct/run-a/unit-001/attempts.jsonl", jsonl([ledgerRec(1), ledgerRec(2, { decision: "abandon" })]));
  // A symlink to w1 (the generator's recorded cwd goes through it → realpath must resolve it).
  const link = path.join(path.dirname(root), "w1-link");
  fs.symlinkSync(w1, link);
  const rec = (sessionId: string, role: string, backend: string, cwd: string) =>
    jsonl([{ role, backend, model: "m", sessionId, traceSeq: 0, cwd, startedAt: "t" }]);
  put(root, ".sparra/traces/role-run-generator-A/sessions.jsonl", rec("gen-A", "role-run-generator", "codex", link));
  put(root, ".sparra/traces/role-run-evaluator-A/sessions.jsonl", rec("eval-A", "role-run-evaluator", "claude", w1));
  put(root, ".sparra/traces/role-run-generator-B/sessions.jsonl", rec("gen-B", "role-run-generator", "codex", w2));
  put(root, ".sparra/traces/role-run-evaluator-B/sessions.jsonl", rec("eval-B", "role-run-evaluator", "claude", w2));
  put(root, ".sparra/traces/role-run-contract-generator-C/sessions.jsonl", rec("cg-C", "role-run-contract-generator", "claude", root));
  put(root, ".sparra/traces/role-run-contract-evaluator-C/sessions.jsonl", rec("ce-C", "role-run-contract-evaluator", "codex", root));
  put(root, ".sparra/traces/role-run-evaluator-Z/sessions.jsonl", rec("eval-Z", "role-run-evaluator", "claude", root));
  return { w1, w2, runDir };
}

const NOTE = "sessions: contract-generator/contract-evaluator roles run at the repo root — not attributable from on-disk records";

describe("trace — conduct-unit join + concurrent-unit session attribution (A8)", () => {
  it("unit-001 gets exactly w1's generator + evaluator sessions; unit-002 exactly w2's; root-cwd records never", async () => {
    const root = fixture();
    conductFixture(root);
    const { git } = fakeGit();
    const r = await traceJson(root, "unit-001@run-a", deps(git));
    expect(r.kind).toBe("conduct-unit");
    expect(r.title).toBe("Unit one");
    expect(r.briefPath).toBe(path.join(root, ".sparra/conduct/run-a/unit-001/brief.md"));
    expect(r.planRef).toBe(r.briefPath);
    expect(r.stopReportPath).toBe(path.join(root, ".sparra/conduct/run-a/unit-001/stop.md"));
    expect(r.outcome).toBe("exhausted");
    expect(r.totalCost).toBe(0.5);
    expect(r.rounds).toHaveLength(2);
    expect(r.contract.hashOnDisk).toBe(sha12(CONTRACT));
    expect(r.sessions).toEqual([
      {
        sessionId: "eval-A", backend: "claude", role: "role-run-evaluator", source: "sessions.jsonl",
        recordPath: path.join(root, ".sparra/traces/role-run-evaluator-A/sessions.jsonl"),
      },
      {
        sessionId: "gen-A", backend: "codex", role: "role-run-generator", source: "sessions.jsonl",
        recordPath: path.join(root, ".sparra/traces/role-run-generator-A/sessions.jsonl"),
      },
    ]);
    expect(r.missing).toContain(NOTE);
    const note = r.missing.find((m) => m.startsWith("sessions: contract-generator"))!;
    expect(note.replace(/contract-evaluator/g, "")).not.toMatch(/evaluator/);

    const r2 = await traceJson(root, "unit-002", deps(git));
    expect(r2.sessions.map((s) => s.sessionId).sort()).toEqual(["eval-B", "gen-B"]);
    for (const rep of [r, r2]) {
      const ids = rep.sessions.map((s) => s.sessionId);
      for (const never of ["cg-C", "ce-C", "eval-Z"]) expect(ids).not.toContain(never);
    }
  });

  it("worktree gone → sessions [] with a missing note (never a guess)", async () => {
    const root = fixture();
    const { w1 } = conductFixture(root);
    fs.rmSync(w1, { recursive: true, force: true });
    const r = await traceJson(root, "unit-001", deps(fakeGit().git));
    expect(r.sessions).toEqual([]);
    expect(r.missing.some((m) => m.startsWith("sessions: unit worktree"))).toBe(true);
  });
});

// ── never crashes on missing/torn pieces (A9) ───────────────────────────────────────────────────

describe("trace — missing/torn pieces never crash or fabricate (A9)", () => {
  it("(a) ledger absent → rounds [], named in missing; totalCost null not 0", async () => {
    const root = fixture();
    put(root, ".sparra/conduct/run-a/run.json", JSON.stringify({ units: [{ id: "unit-001", title: "t", outcome: "pending", briefPath: "/nope" }] }));
    const r = await traceJson(root, "unit-001", deps(fakeGit().git));
    expect(r.rounds).toEqual([]);
    expect(r.missing.some((m) => m.startsWith("rounds:"))).toBe(true);
    expect(r.totalCost).toBeNull();
    expect(r.missing.some((m) => m.startsWith("totalCost:"))).toBe(true);
  });

  it("(b) a torn trailing ledger line is skipped", async () => {
    const root = fixture();
    put(root, ".sparra/runs/run-1/u1/attempts.jsonl", jsonl([ledgerRec(1)]) + '{"attemptId":"a2","rou');
    const r = await traceJson(root, "u1", deps(fakeGit().git));
    expect(r.rounds).toEqual([ledgerRec(1)]);
  });

  it("(c) run.json corrupt JSON → exit 1, stderr names run.json", async () => {
    const root = fixture();
    put(root, ".sparra/conduct/run-a/run.json", "{ not json");
    for (const t of ["unit-001@run-a", "unit-001"]) {
      const r = await trace(root, [t, "--json"], deps(fakeGit().git));
      expect(r.code).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("run.json");
    }
    // …and via a trailer naming that run.
    const s = "5".repeat(40);
    const viaCommit = await trace(root, ["HEAD"], deps(fakeGit({ refs: { HEAD: s }, messages: { [s]: "x\n\nSparra-Unit: unit-001 · conduct run-a" } }).git));
    expect(viaCommit.code).toBe(1);
    expect(viaCommit.stderr).toContain("run.json");
  });

  it("(d) state.json absent → build cycle-global fields null + missing (ledger still joined)", async () => {
    const root = fixture();
    put(root, ".sparra/runs/run-1/u1/attempts.jsonl", jsonl([ledgerRec(1, { cost: 0.3 })]));
    const r = await traceJson(root, "u1", deps(fakeGit().git));
    expect(r.title).toBeNull();
    expect(r.outcome).toBeNull();
    expect(r.contract.path).toBeNull();
    expect(r.rounds).toHaveLength(1);
    expect(r.totalCost).toBe(0.3);
    expect(r.missing.some((m) => m.startsWith("title:") && m.includes("state.json not found"))).toBe(true);
  });

  it("(e) no .sparra dir at all, trailer-bearing commit → exit 0, everything null + missing", async () => {
    const root = fixture();
    const s = "6".repeat(40);
    for (const msg of ["x\n\nSparra-Item: u9 · build run-z · contract sha256:0123456789ab", "x\n\nSparra-Unit: u9 · conduct run-z · score 80"]) {
      const { git } = fakeGit({ refs: { HEAD: s }, messages: { [s]: msg } });
      const r = await traceJson(root, "HEAD", deps(git));
      expect(r.id).toBe("u9");
      expect(r.title).toBeNull();
      expect(r.outcome).toBeNull();
      expect(r.totalCost).toBeNull();
      expect(r.stopReportPath).toBeNull();
      expect(r.rounds).toEqual([]);
      expect(r.sessions).toEqual([]);
      expect(r.contract.match).toBe("unknown");
      expect(r.missing.length).toBeGreaterThan(3);
    }
    expect(fs.existsSync(path.join(root, ".sparra"))).toBe(false); // read-only: nothing scaffolded
  });

  it("(f) entry.stopReport set but deleted → stopReportPath null + missing", async () => {
    const root = fixture();
    conductFixture(root);
    fs.rmSync(path.join(root, ".sparra/conduct/run-a/unit-001/stop.md"));
    const r = await traceJson(root, "unit-001", deps(fakeGit().git));
    expect(r.stopReportPath).toBeNull();
    expect(r.missing.some((m) => m.startsWith("stopReportPath:") && m.includes("no longer exists"))).toBe(true);
  });
});

// ── holdout wall (A10) ──────────────────────────────────────────────────────────────────────────

const CANARY = "HOLDOUT-CANARY-7f3a";

describe("trace — holdout wall: paths/metadata only (A10)", () => {
  function plant(root: string): { contractPaths: string[]; verdictPaths: string[] } {
    buildFixture(root);
    conductFixture(root);
    const buildContract = put(root, ".sparra/contracts/u1.contract.md", `${CONTRACT}${CANARY}\n`);
    const unitContract = put(root, ".sparra/conduct/run-a/unit-001/contract.md", `${CONTRACT}${CANARY}\n`);
    const bv = put(root, ".sparra/verdicts/run-1/u1.r1.verdict.md", `${CANARY} verdict body\n`);
    const cv = put(root, ".sparra/conduct/run-a/unit-001/round-1.verdict.md", `${CANARY} verdict body\n`);
    put(root, ".sparra/runs/run-1/u1/attempts.jsonl", jsonl([ledgerRec(1, { verdictPath: bv, reason: "redacted-reason-ok" })]));
    put(root, ".sparra/conduct/run-a/unit-001/attempts.jsonl", jsonl([ledgerRec(1, { verdictPath: cv, reason: "redacted-reason-ok" })]));
    put(root, ".sparra/conduct/run-a/unit-001/brief.md", `${CANARY} brief\n`);
    put(root, ".sparra/traces/run-1/01-evaluator.md", `${CANARY} trace\n`);
    put(root, ".sparra/traces/run-a/01-evaluator.md", `${CANARY} trace\n`);
    put(root, "HOLDOUT.md", `${CANARY} holdout\n`);
    put(root, ".sparra/reports/run-1/u1.stop.md", `${CANARY} stop\n`);
    put(root, ".sparra/conduct/run-a/unit-001/stop.md", `${CANARY} stop\n`);
    return { contractPaths: [buildContract, unitContract], verdictPaths: [bv, cv] };
  }

  it("canary absent from human AND --json output for build AND conduct; paths + reason present (positive control)", async () => {
    const root = fixture();
    const { contractPaths, verdictPaths } = plant(root);
    const cases: [string, number][] = [["u1", 0], ["unit-001", 1]];
    for (const [target, i] of cases) {
      for (const argv of [[target], [target, "--json"]]) {
        const r = await trace(root, argv, deps(fakeGit().git));
        expect(r.code).toBe(0);
        expect(r.stdout + r.stderr).not.toContain(CANARY);
        const out = argv.includes("--json") ? JSON.stringify(JSON.parse(r.stdout)) : r.stdout;
        expect(out).toContain(verdictPaths[i]!);
        expect(out).toContain(contractPaths[i]!);
        expect(out).toContain("redacted-reason-ok");
      }
    }
  });

  it("mutation guard: the ONLY non-JSON/JSONL file read is the contract (hash) — never a verdict/brief/trace/stop/HOLDOUT body", async () => {
    const root = fixture();
    const { contractPaths } = plant(root);
    for (const target of ["u1", "unit-001"]) {
      const reads: string[] = [];
      const spyFs = {
        readText: (p: string) => {
          reads.push(p);
          return realLineageFs.readText(p);
        },
        readBytes: (p: string) => {
          reads.push(p);
          return realLineageFs.readBytes(p);
        },
      };
      const r = await trace(root, [target, "--json"], deps(fakeGit().git, spyFs));
      expect(r.code).toBe(0);
      const bodies = reads.filter((p) => !p.endsWith(".json") && !p.endsWith(".jsonl"));
      expect(bodies.length).toBeGreaterThan(0); // the contract WAS hashed…
      for (const p of bodies) expect(contractPaths).toContain(p); // …and nothing else was read
    }
  });
});

// ── zero-spend, read-only (A11) ─────────────────────────────────────────────────────────────────

function manifest(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name);
      const st = fs.lstatSync(p);
      if (st.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = st.isSymbolicLink() ? `link:${fs.readlinkSync(p)}` : createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

describe("trace — zero-spend, read-only (A11)", () => {
  it("the .sparra tree is byte-identical after human + --json traces; git calls are reads only", async () => {
    const root = fixture();
    buildFixture(root);
    conductFixture(root);
    const s = "7".repeat(40);
    const { git, calls } = fakeGit({
      refs: { HEAD: s },
      messages: { [s]: "x\n\nSparra-Unit: unit-001 · conduct run-a · contract sha256:0123456789ab" },
      grep: { "Sparra-Unit: unit-001 · conduct run-a": [{ sha: s, subject: "x" }] },
    });
    const before = manifest(path.dirname(root));
    for (const argv of [["HEAD"], ["HEAD", "--json"], ["u1"], ["u1", "--json"], ["unit-002@run-a", "--json"]]) {
      expect((await trace(root, argv, deps(git))).code).toBe(0);
    }
    expect(manifest(path.dirname(root))).toEqual(before);
    expect(new Set(calls.map((c) => c.op))).toEqual(new Set(["revParse", "commitMessage", "logGrep"]));
  });
});

// ── CLI wiring + closed argument rule (A12) ─────────────────────────────────────────────────────

describe("trace — closed argument rule (A12)", () => {
  const P = (argv: string[]) => {
    const { positionals, flags } = parse(["trace", ...argv]);
    return parseTraceArgs(positionals, flags);
  };

  it("accepts exactly one target with an optional bare --json", () => {
    expect(P(["HEAD"])).toEqual({ kind: "ok", target: "HEAD", json: false });
    expect(P(["HEAD", "--json"])).toEqual({ kind: "ok", target: "HEAD", json: true });
  });

  it("no target, two positionals, any other flag, or a valued --json → usage-error", () => {
    for (const argv of [[], ["a", "b"], ["HEAD", "--attempts"], ["HEAD", "--run", "x"], ["HEAD", "--foo"], ["--json", "HEAD"], ["HEAD", "--root", "/x"]]) {
      expect(P(argv).kind, JSON.stringify(argv)).toBe("usage-error");
    }
  });

  it("cmdTrace exits 1 with usage on stderr (stdout empty, no git touched)", async () => {
    const root = fixture();
    for (const argv of [[], ["a", "b"], ["HEAD", "--attempts"]]) {
      const { git, calls } = fakeGit();
      const r = await trace(root, argv, deps(git));
      expect(r.code).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("usage: sparra trace");
      expect(calls).toEqual([]);
    }
  });

  it("the help text registers the command (source of truth)", () => {
    const cli = fs.readFileSync(path.resolve(here, "..", "src", "cli.ts"), "utf8");
    const line = cli.split("\n").find((l) => l.includes("trace <target> [--json]"));
    expect(line).toBeDefined();
    expect(line).toMatch(/ZERO-SPEND/i);
    expect(line).toMatch(/read-only/);
    expect(cli).toMatch(/if \(cmd === "trace"\)/);
  });

  it("contractHashOf is the first 12 hex of sha256", () => {
    expect(contractHashOf("abc")).toBe(createHash("sha256").update("abc").digest("hex").slice(0, 12));
  });
});

// ── the ONE real-bin smoke (spawns the real CLI; skipped visibly under the judge sandbox) ────────

describeRealBin("trace — real CLI smoke (bare git repo, no .sparra)", () => {
  it("trace HEAD --json joins a conduct trailer; an unknown target exits 1", { timeout: 60_000 }, () => {
    const d = fixture();
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } as NodeJS.ProcessEnv;
    delete env.VITEST; // the phase logger is silenced under vitest — the child must print
    const git = (args: string[]) => spawnSync("git", args, { cwd: d, encoding: "utf8", env });
    expect(git(["init", "-q"]).status).toBe(0);
    expect(
      git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "feat: x", "-m",
        "Sparra-Unit: unit-001 · conduct run-z · score 90 · contract sha256:0123456789ab"]).status,
    ).toBe(0);
    const ok = spawnSync(process.execPath, [BIN, "trace", "HEAD", "--json"], { cwd: d, encoding: "utf8", env, timeout: 50_000 });
    expect(ok.status, ok.stderr).toBe(0);
    const r = JSON.parse(ok.stdout) as TraceReport;
    expect(r.kind).toBe("conduct-unit");
    expect(r.id).toBe("unit-001");
    expect(r.runId).toBe("run-z");
    expect(r.contract.hashAtCommit).toBe("0123456789ab");
    expect(r.contract.match).toBe("unknown");
    expect(r.commits).toHaveLength(1);
    expect(r.missing.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(d, ".sparra"))).toBe(false);

    const bad = spawnSync(process.execPath, [BIN, "trace", "no-such-thing-xyz"], { cwd: d, encoding: "utf8", env, timeout: 50_000 });
    expect(bad.status).toBe(1);
  });
});
