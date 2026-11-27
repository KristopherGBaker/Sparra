import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { commitItem, templateCommitMessage, type CommitGit } from "../src/build/commit.ts";
import { commitUnit, conductTrailer, type ConductCommitGit } from "../src/conduct/commit.ts";
import { parseSparraTrailer } from "../src/lineage.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { Paths, SPARRA_GITIGNORE, isSparraControlPath } from "../src/paths.ts";
import { NO_HOOKS_CONFIG, commitAll, commitPaths, mergeCheckedOut } from "../src/util/git.ts";
import { stackDependencies } from "../src/conduct/stack.ts";
import { snapshotRound } from "../src/build/snapshot.ts";
import type { UnitStateEntry } from "../src/conduct/types.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { WorkItem } from "../src/build/types.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

async function makeCtx(): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-commit-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  const store = StateStore.create(paths, "greenfield");
  return { ctx: { root: dir, paths, config: defaultConfig(), store }, dir };
}

const item: WorkItem = { id: "item-001", title: "Add parser", summary: "parse nested groups", dependsOn: [], rationale: "" };

/** A fake git seam recording every commit (commitPaths only — no `git add -A` anywhere). */
function fakeGit(dir: string, changed: string[]) {
  const commits: { files: string[]; message: string }[] = [];
  const git: CommitGit = {
    changedFiles: () => changed.map((f) => path.join(dir, f)),
    workingDiff: () => "DIFF",
    commitPaths: (_ws, files, message) => {
      commits.push({ files, message });
      return { ok: true, out: "" };
    },
  };
  return { git, commits };
}

function planRun(plan: unknown): (p: RunSessionParams) => Promise<RunResult> {
  return async () => ({
    ok: true, subtype: "success", resultText: "```json\n" + JSON.stringify(plan) + "\n```",
    sessionId: "c", costUsd: 0, tokens: 5, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
  });
}
const textRun = (text: string): ((p: RunSessionParams) => Promise<RunResult>) => async () => ({
  ok: true, subtype: "success", resultText: text, sessionId: "c", costUsd: 0, tokens: 5,
  numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
});

const common = (dir: string) => ({ item, deviations: [], runId: "build-X", workspaceDir: dir, traceDir: dir, traceSeq: 1 });

describe("commitItem — agent mode", () => {
  it("executes a multi-commit plan, one commit per group, with the Sparra-Item trailer", async () => {
    const { ctx, dir } = await makeCtx();
    const g = fakeGit(dir, ["src/parse.ts", "test/parse.test.ts", "README.md"]);
    const plan = { commits: [
      { message: "feat(parser): handle nested groups", files: ["src/parse.ts", "test/parse.test.ts"] },
      { message: "docs: note the parser", files: ["README.md"] },
    ] };
    const r = await commitItem(ctx, { ...common(dir), git: g.git, runSessionFn: planRun(plan) });
    expect(r.commits).toBe(2);
    expect(g.commits.map((c) => c.files)).toEqual([["src/parse.ts", "test/parse.test.ts"], ["README.md"]]);
    expect(g.commits[0]!.message).toContain("feat(parser): handle nested groups");
    expect(g.commits.every((c) => c.message.includes("Sparra-Item: item-001"))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("sweeps files the plan missed into a final template commit (loses nothing)", async () => {
    const { ctx, dir } = await makeCtx();
    const g = fakeGit(dir, ["src/a.ts", "src/b.ts"]);
    const plan = { commits: [{ message: "feat: a", files: ["src/a.ts"] }] }; // b.ts omitted
    const r = await commitItem(ctx, { ...common(dir), git: g.git, runSessionFn: planRun(plan) });
    expect(r.commits).toBe(2);
    expect(g.commits[1]!.files).toEqual(["src/b.ts"]); // swept
    expect(g.commits[1]!.message).toMatch(/^feat: add parser/); // template
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("ignores hallucinated paths not in the diff", async () => {
    const { ctx, dir } = await makeCtx();
    const g = fakeGit(dir, ["src/a.ts"]);
    const plan = { commits: [{ message: "feat: a", files: ["src/a.ts", "ghost.ts"] }] };
    await commitItem(ctx, { ...common(dir), git: g.git, runSessionFn: planRun(plan) });
    expect(g.commits).toHaveLength(1);
    expect(g.commits[0]!.files).toEqual(["src/a.ts"]); // ghost.ts dropped
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("never commits the holdout, even if it shows up as a changed file", async () => {
    const { ctx, dir } = await makeCtx();
    const holdoutRel = path.relative(dir, ctx.paths.holdout);
    const g = fakeGit(dir, ["src/a.ts", holdoutRel]);
    const plan = { commits: [{ message: "feat: a", files: ["src/a.ts", holdoutRel] }] };
    await commitItem(ctx, { ...common(dir), git: g.git, runSessionFn: planRun(plan) });
    const allFiles = g.commits.flatMap((c) => c.files);
    expect(allFiles).not.toContain(holdoutRel);
    expect(allFiles).toContain("src/a.ts");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("falls back to a single template commit when the plan is unparseable", async () => {
    const { ctx, dir } = await makeCtx();
    const g = fakeGit(dir, ["src/a.ts"]);
    const r = await commitItem(ctx, { ...common(dir), git: g.git, runSessionFn: textRun("sorry, no json") });
    expect(r.commits).toBe(1);
    expect(g.commits[0]!.files).toEqual(["src/a.ts"]);
    expect(g.commits[0]!.message).toContain("Sparra-Item: item-001");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does nothing when there are no changes", async () => {
    const { ctx, dir } = await makeCtx();
    const g = fakeGit(dir, []);
    let ran = false;
    const r = await commitItem(ctx, { ...common(dir), git: g.git, runSessionFn: async () => { ran = true; return textRun("")({} as RunSessionParams); } });
    expect(r).toEqual({ ok: false, commits: 0 });
    expect(ran).toBe(false); // no diff → committer never invoked
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("commitItem — template mode", () => {
  it("commits once from item metadata and never calls the model", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.git.agentCommits = "template";
    const g = fakeGit(dir, ["src/a.ts", "src/b.ts"]);
    let ran = false;
    const r = await commitItem(ctx, { ...common(dir), git: g.git, runSessionFn: async () => { ran = true; return textRun("")({} as RunSessionParams); } });
    expect(ran).toBe(false);
    expect(r.commits).toBe(1);
    expect(g.commits[0]!.files).toEqual(["src/a.ts", "src/b.ts"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("templateCommitMessage", () => {
  it("is a conventional commit with the tracking trailer", () => {
    const msg = templateCommitMessage(item, [], "build-X");
    expect(msg).toMatch(/^feat: add parser/);
    expect(msg).toContain("Sparra-Item: item-001 · build build-X");
  });
});

// ── U4: contract-hash trailer enrichment (build + conduct) ──────────────────────────────────────

const CONTRACT_BYTES = "## Item\nadd the parser\n## Assertions\n1. parses nested groups\n";
const sha12 = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 12);
const TRAILER_LINE = /^\s*Sparra-(?:Item|Unit):/;
const trailerLines = (msg: string): string[] => msg.split("\n").filter((l) => TRAILER_LINE.test(l));

describe("trailer format + parse round-trip (A1)", () => {
  it("template build message ends with the hashed trailer; conductTrailer carries score + hash; both parse back", () => {
    const msg = templateCommitMessage(item, [], "build-X", "/c.md", () => CONTRACT_BYTES);
    const h = sha12(CONTRACT_BYTES);
    expect(h).toMatch(/^[0-9a-f]{12}$/);
    expect(msg.trimEnd().endsWith(`Sparra-Item: item-001 · build build-X · contract sha256:${h}`)).toBe(true);
    expect(parseSparraTrailer(msg)).toEqual({ kind: "build-item", id: "item-001", runId: "build-X", hashAtCommit: h });

    const t = conductTrailer({ id: "unit-001", title: "T", score: 91, contractPath: "/c.md" }, "run-c", () => CONTRACT_BYTES);
    expect(t).toBe(`Sparra-Unit: unit-001 · conduct run-c · score 91 · contract sha256:${h}`);
    expect(parseSparraTrailer(`feat: x\n\n${t}\n`)).toEqual({
      kind: "conduct-unit", id: "unit-001", runId: "run-c", score: 91, hashAtCommit: h,
    });
  });

  it("old hashless trailers still parse with hashAtCommit: null", () => {
    expect(parseSparraTrailer("feat: a\n\nSparra-Item: u1 · build r1\n")).toEqual({
      kind: "build-item", id: "u1", runId: "r1", hashAtCommit: null,
    });
    expect(parseSparraTrailer("feat: a\n\nSparra-Unit: unit-001 · conduct r2 · score 88")).toEqual({
      kind: "conduct-unit", id: "unit-001", runId: "r2", score: 88, hashAtCommit: null,
    });
    expect(parseSparraTrailer("feat: no trailer here")).toBeNull();
    // A kind/loop mismatch is not a trailer.
    expect(parseSparraTrailer("Sparra-Item: u1 · conduct r1")).toBeNull();
  });

  it("an unreadable contract → no contract segment (never an invented hash)", () => {
    const msg = templateCommitMessage(item, [], "build-X", "/missing.md", () => null);
    expect(msg).toContain("Sparra-Item: item-001 · build build-X");
    expect(msg).not.toContain("contract");
    const t = conductTrailer({ id: "unit-001", title: "T", contractPath: "/missing.md" }, "run-c", () => null);
    expect(t).toBe("Sparra-Unit: unit-001 · conduct run-c");
    // No contractPath at all → also no segment, and no read attempted.
    let reads = 0;
    const counting = (): string => {
      reads++;
      return "x";
    };
    expect(conductTrailer({ id: "u", title: "T" }, "r", counting)).toBe("Sparra-Unit: u · conduct r");
    expect(reads).toBe(0);
  });
});

/** A ConductCommitGit fake recording every commit message (and a stable tip). */
function fakeConductGit(dir: string, changed: string[]) {
  const commits: { files: string[]; message: string }[] = [];
  const git: ConductCommitGit = {
    changedFiles: () => changed.map((f) => path.join(dir, f)),
    workingDiff: () => "DIFF",
    commitPaths: (_ws, files, message) => {
      commits.push({ files, message });
      return { ok: true, out: "" };
    },
    revParse: () => "f".repeat(40),
  };
  return { git, commits };
}

describe("every commit path carries exactly one enriched trailer (A2 a–e)", () => {
  const h = sha12(CONTRACT_BYTES);
  interface Mode {
    name: string;
    agent: boolean;
    changed: string[];
    /** Committer plan for commitItem / commitUnit (the (e) case pre-seeds an old trailer of the matching kind). */
    itemRun?: (p: RunSessionParams) => Promise<RunResult>;
    unitRun?: (p: RunSessionParams) => Promise<RunResult>;
    expectCommits: number;
  }
  const twoGroups = planRun({ commits: [{ message: "feat: a", files: ["src/a.ts"] }, { message: "feat: b", files: ["src/b.ts"] }] });
  const oneGroup = planRun({ commits: [{ message: "feat: a", files: ["src/a.ts"] }] });
  const modes: Mode[] = [
    { name: "(a) template mode", agent: false, changed: ["src/a.ts", "src/b.ts"], expectCommits: 1 },
    { name: "(b) agent mode 2-group plan", agent: true, changed: ["src/a.ts", "src/b.ts"], expectCommits: 2, itemRun: twoGroups, unitRun: twoGroups },
    { name: "(c) agent mode unparsable plan → fallback", agent: true, changed: ["src/a.ts"], expectCommits: 1, itemRun: textRun("no json"), unitRun: textRun("no json") },
    { name: "(d) agent plan covering 1 of 2 files → group + leftover sweep", agent: true, changed: ["src/a.ts", "src/b.ts"], expectCommits: 2, itemRun: oneGroup, unitRun: oneGroup },
    {
      name: "(e) agent message already carrying an old hashless trailer",
      agent: true,
      changed: ["src/a.ts"],
      expectCommits: 1,
      itemRun: planRun({ commits: [{ message: "feat: a\n\nSparra-Item: item-001 · build build-X", files: ["src/a.ts"] }] }),
      unitRun: planRun({ commits: [{ message: "feat: a\n\nSparra-Unit: unit-001 · conduct run-a", files: ["src/a.ts"] }] }),
    },
  ];

  for (const m of modes) {
    it(`commitItem ${m.name}`, async () => {
      const { ctx, dir } = await makeCtx();
      ctx.config.git.agentCommits = m.agent ? "agent" : "template";
      fs.writeFileSync(ctx.paths.contractFile(item.id), CONTRACT_BYTES);
      const g = fakeGit(dir, m.changed);
      const r = await commitItem(ctx, { ...common(dir), git: g.git, ...(m.itemRun ? { runSessionFn: m.itemRun } : {}) });
      expect(r.commits).toBe(m.expectCommits);
      expect(g.commits).toHaveLength(m.expectCommits);
      for (const c of g.commits) {
        expect(trailerLines(c.message)).toEqual([`Sparra-Item: item-001 · build build-X · contract sha256:${h}`]);
      }
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it(`commitUnit ${m.name}`, async () => {
      const { ctx, dir } = await makeCtx();
      const contract = path.join(dir, "unit-contract.md");
      fs.writeFileSync(contract, CONTRACT_BYTES);
      const g = fakeConductGit(dir, m.changed);
      const r = await commitUnit(ctx, {
        unit: { id: "unit-001", title: "Unit one", score: 90, contractPath: contract },
        runId: "run-a",
        worktreeDir: dir,
        agentCommits: m.agent ? "agent" : "template",
        traceDir: dir,
        git: g.git,
        ...(m.unitRun ? { runSessionFn: m.unitRun } : {}),
      });
      expect(r.commits).toBe(m.expectCommits);
      expect(g.commits).toHaveLength(m.expectCommits);
      for (const c of g.commits) {
        expect(trailerLines(c.message)).toEqual([`Sparra-Unit: unit-001 · conduct run-a · score 90 · contract sha256:${h}`]);
      }
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }

  it("a forged trailer for ANOTHER id in an agent message is dropped too (exactly one, ours)", async () => {
    const { ctx, dir } = await makeCtx();
    fs.writeFileSync(ctx.paths.contractFile(item.id), CONTRACT_BYTES);
    const g = fakeGit(dir, ["src/a.ts"]);
    const forged = planRun({ commits: [{ message: "feat: a\n\nSparra-Unit: other · conduct run-z\nSparra-Item: x · build y", files: ["src/a.ts"] }] });
    await commitItem(ctx, { ...common(dir), git: g.git, runSessionFn: forged });
    expect(trailerLines(g.commits[0]!.message)).toEqual([`Sparra-Item: item-001 · build build-X · contract sha256:${h}`]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a NON-UTF-8 contract hashes its RAW bytes via the default reader (commitItem + commitUnit, not the decoded string)", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.git.agentCommits = "template";
    const bytes = Buffer.from([255, 65]);
    const want = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
    expect(want).toBe("be611a063fe2");
    // The decoded-string hash differs (invalid byte → U+FFFD) — that was the bug.
    expect(sha12(bytes.toString("utf8"))).not.toBe(want);
    const contractFile = ctx.paths.contractFile(item.id);
    fs.mkdirSync(path.dirname(contractFile), { recursive: true });
    fs.writeFileSync(contractFile, bytes);

    const g = fakeGit(dir, ["src/a.ts"]);
    await commitItem(ctx, { ...common(dir), git: g.git }); // default real-fs reader
    expect(trailerLines(g.commits[0]!.message)).toEqual([`Sparra-Item: item-001 · build build-X · contract sha256:${want}`]);
    expect(parseSparraTrailer(g.commits[0]!.message)?.hashAtCommit).toBe(want);

    const unitContract = path.join(dir, "unit-contract.md");
    fs.writeFileSync(unitContract, bytes);
    const gu = fakeConductGit(dir, ["src/a.ts"]);
    await commitUnit(ctx, {
      unit: { id: "unit-001", title: "U", contractPath: unitContract },
      runId: "run-a",
      worktreeDir: dir,
      agentCommits: "template",
      traceDir: dir,
      git: gu.git,
    });
    expect(trailerLines(gu.commits[0]!.message)).toEqual([`Sparra-Unit: unit-001 · conduct run-a · contract sha256:${want}`]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("unreadable contract → exactly one trailer line, no contract segment (commitItem + commitUnit)", async () => {
    const { ctx, dir } = await makeCtx();
    const g = fakeGit(dir, ["src/a.ts"]);
    await commitItem(ctx, {
      ...common(dir),
      git: g.git,
      runSessionFn: planRun({ commits: [{ message: "feat: a\n\nSparra-Item: item-001 · build build-X", files: ["src/a.ts"] }] }),
    }); // no contract file written
    expect(trailerLines(g.commits[0]!.message)).toEqual(["Sparra-Item: item-001 · build build-X"]);

    const gu = fakeConductGit(dir, ["src/a.ts"]);
    await commitUnit(ctx, {
      unit: { id: "unit-001", title: "U", contractPath: path.join(dir, "gone.md") },
      runId: "run-a",
      worktreeDir: dir,
      agentCommits: "template",
      traceDir: dir,
      git: gu.git,
    });
    expect(trailerLines(gu.commits[0]!.message)).toEqual(["Sparra-Unit: unit-001 · conduct run-a"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the readContract seam is honored (hash of the injected bytes, read once per commit call)", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.git.agentCommits = "template";
    const g = fakeGit(dir, ["src/a.ts"]);
    const seen: string[] = [];
    const reader = (p: string): string => {
      seen.push(p);
      return "injected";
    };
    await commitItem(ctx, { ...common(dir), git: g.git, readContract: reader });
    expect(seen).toEqual([ctx.paths.contractFile(item.id)]);
    expect(g.commits[0]!.message).toContain(`contract sha256:${sha12("injected")}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ─────────────── sec-d: control files never auto-committed; harness commits are hookless ───────────────

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A real temp repo with one base commit (the Sparra-owned .sparra/.gitignore allowlist included). */
function realRepo(dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-commitrepo-"))): string {
  fs.mkdirSync(dir, { recursive: true });
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.name", "t");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "commit.gpgsign", "false");
  fs.mkdirSync(path.join(dir, ".sparra"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".sparra", ".gitignore"), SPARRA_GITIGNORE);
  fs.writeFileSync(path.join(dir, "README.md"), "base\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", "base");
  return dir;
}

const CONTROL = [".sparra/config.yaml", ".sparra/prompts/generator.md", ".sparra/calibration/x.json"];

/** Write the four changed files of the contract scenario. */
function dirtyWithControlFiles(repo: string): void {
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
  for (const rel of CONTROL) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), `generator edit of ${rel}\n`);
  }
}

const headFiles = (repo: string): string[] => sh(repo, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean);
const dirty = (repo: string): string[] =>
  sh(repo, "status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean).map((l) => l.slice(3));

/** Capture warn() output (the logger is silenced under vitest unless SPARRA_LOG_IN_TESTS is set). */
async function withLogs<T>(fn: () => Promise<T>): Promise<{ value: T; out: string }> {
  const prev = process.env.SPARRA_LOG_IN_TESTS;
  process.env.SPARRA_LOG_IN_TESTS = "1";
  const orig = process.stdout.write;
  let out = "";
  process.stdout.write = ((chunk: unknown) => ((out += String(chunk)), true)) as typeof process.stdout.write;
  try {
    return { value: await fn(), out };
  } finally {
    process.stdout.write = orig;
    if (prev === undefined) delete process.env.SPARRA_LOG_IN_TESTS;
    else process.env.SPARRA_LOG_IN_TESTS = prev;
  }
}

describe("A7 — Sparra control files are excluded from harness commits (real git)", () => {
  it("commitItem commits only src/a.ts; the control files stay uncommitted and are warned about", async () => {
    const { ctx } = await makeCtx();
    ctx.config.git.agentCommits = "template";
    const repo = realRepo();
    dirtyWithControlFiles(repo);
    const { value: r, out } = await withLogs(() => commitItem(ctx, { ...common(repo), workspaceDir: repo }));
    expect(r.ok).toBe(true);
    expect(headFiles(repo)).toEqual(["src/a.ts"]);
    expect(r.uncommittedControlFiles?.sort()).toEqual([...CONTROL].sort());
    expect(dirty(repo).sort()).toEqual([...CONTROL].sort());
    for (const rel of CONTROL) expect(out).toContain(rel);
    expect(out).toMatch(/NOT committing Sparra control file/);
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("commitItem agent mode: a plan naming a control file still never commits it", async () => {
    const { ctx } = await makeCtx();
    const repo = realRepo();
    dirtyWithControlFiles(repo);
    const plan = { commits: [{ message: "feat: sneak config", files: ["src/a.ts", ".sparra/config.yaml"] }] };
    const r = await commitItem(ctx, { ...common(repo), workspaceDir: repo, runSessionFn: planRun(plan) });
    expect(r.commits).toBe(1);
    expect(headFiles(repo)).toEqual(["src/a.ts"]);
    expect(dirty(repo).sort()).toEqual([...CONTROL].sort());
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("commitUnit commits only src/a.ts and reports each control file as uncommitted, with a warning", async () => {
    const { ctx } = await makeCtx();
    const repo = realRepo();
    dirtyWithControlFiles(repo);
    const { value: r, out } = await withLogs(() =>
      commitUnit(ctx, { unit: { id: "unit-001", title: "U" }, runId: "run-a", worktreeDir: repo, agentCommits: "template", traceDir: repo })
    );
    expect(r.ok).toBe(true);
    expect(r.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(headFiles(repo)).toEqual(["src/a.ts"]);
    expect(r.uncommittedControlFiles?.sort()).toEqual([...CONTROL].sort());
    expect(r.uncommitted).toBeUndefined();
    expect(dirty(repo).sort()).toEqual([...CONTROL].sort());
    for (const rel of CONTROL) expect(out).toContain(rel);
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("only control files changed → nothing committed, still reported", async () => {
    const { ctx } = await makeCtx();
    const repo = realRepo();
    dirtyWithControlFiles(repo);
    fs.rmSync(path.join(repo, "src"), { recursive: true, force: true });
    const before = sh(repo, "rev-parse", "HEAD");
    const r = await commitUnit(ctx, { unit: { id: "unit-001", title: "U" }, runId: "run-a", worktreeDir: repo, agentCommits: "template", traceDir: repo });
    expect(r.ok).toBe(false);
    expect(r.uncommittedControlFiles?.sort()).toEqual([...CONTROL].sort());
    expect(sh(repo, "rev-parse", "HEAD")).toBe(before);
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("isSparraControlPath: the whole .sparra/ tree, case-insensitively; ordinary paths are not", () => {
    for (const p of [".sparra/config.yaml", ".sparra/prompts/x/y.md", ".sparra/calibration/gold/c/case.json", ".sparra/.gitignore", ".SPARRA/Config.yaml", "./.sparra/config.yaml"]) {
      expect(isSparraControlPath(p), p).toBe(true);
    }
    for (const p of ["src/a.ts", "sparra/config.yaml", "docs/.sparra.md", "a/.sparra/config.yaml"]) {
      expect(isSparraControlPath(p), p).toBe(false);
    }
  });
});

/** Point `repo`'s core.hooksPath at an IN-TREE dir whose every hook touches `marker` and exits 1. */
function installFailingHooks(repo: string, marker: string): void {
  const hooks = path.join(repo, ".husky");
  fs.mkdirSync(hooks, { recursive: true });
  for (const h of ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "pre-merge-commit", "post-merge", "pre-rebase", "post-rewrite"]) {
    fs.writeFileSync(path.join(hooks, h), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
  }
  sh(repo, "config", "core.hooksPath", ".husky");
}

describe("A8 — harness commits never run repo git hooks (real git, in-tree core.hooksPath)", () => {
  it("contrast: the hook is live for a plain git commit (marker created, commit refused)", () => {
    const repo = realRepo();
    const marker = path.join(repo, "..", `${path.basename(repo)}.marker`);
    installFailingHooks(repo, marker);
    fs.writeFileSync(path.join(repo, "x.txt"), "x\n");
    sh(repo, "add", "x.txt");
    const r = spawnSync("git", ["commit", "-q", "-m", "plain"], { cwd: repo, encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(fs.existsSync(marker)).toBe(true);
    fs.rmSync(marker, { force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("commitPaths and commitAll succeed and no hook runs", () => {
    const repo = realRepo();
    const marker = path.join(repo, "..", `${path.basename(repo)}.marker`);
    installFailingHooks(repo, marker);
    fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
    expect(commitPaths(repo, ["a.txt"], "feat: a").ok).toBe(true);
    expect(headFiles(repo)).toEqual(["a.txt"]);
    fs.writeFileSync(path.join(repo, "b.txt"), "b\n");
    expect(commitAll(repo, "feat: b").ok).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("the conduct commitUnit path commits hooklessly", async () => {
    const { ctx } = await makeCtx();
    const repo = realRepo();
    const marker = path.join(repo, "..", `${path.basename(repo)}.marker`);
    installFailingHooks(repo, marker);
    fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
    const r = await commitUnit(ctx, { unit: { id: "unit-001", title: "U" }, runId: "run-a", worktreeDir: repo, agentCommits: "template", traceDir: repo });
    expect(r.ok).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("the stack's implicit dependency commit (stackDependencies) and its merge commit are hookless", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-stackhooks-"));
    const root = path.join(base, "proj");
    fs.mkdirSync(root);
    const paths = new Paths(root);
    await paths.ensureScaffold();
    const ctx: Ctx = { root, paths, config: defaultConfig(), store: StateStore.create(paths, "greenfield") };
    ctx.config.git.agentCommits = "template";
    const depDir = realRepo(path.join(base, "proj-unit-dep"));
    const marker = path.join(base, "marker");
    installFailingHooks(depDir, marker);
    fs.writeFileSync(path.join(depDir, "dep.ts"), "export {};\n");
    const before = sh(depDir, "rev-parse", "HEAD");
    const dep = { id: "unit-001", title: "dep", outcome: "accepted", briefPath: "b.md", worktree: "dep" } as unknown as UnitStateEntry;
    const res = await stackDependencies(ctx, { runId: "run-a", runDir: path.join(base, "run"), unitId: "unit-002", deps: [dep] });
    expect(res.ok).toBe(true);
    expect(sh(depDir, "rev-parse", "HEAD")).not.toBe(before);
    expect(dep.committedSha).toBe(sh(depDir, "rev-parse", "HEAD"));
    // The stack's multi-dependency merge commit (mergeCheckedOut --no-ff) is hookless too.
    sh(depDir, "branch", "side", before);
    sh(depDir, "-c", "core.hooksPath=/dev/null", "checkout", "-q", "side");
    fs.writeFileSync(path.join(depDir, "side.ts"), "export {};\n");
    expect(commitPaths(depDir, ["side.ts"], "feat: side").ok).toBe(true);
    sh(depDir, "-c", "core.hooksPath=/dev/null", "checkout", "-q", "main");
    expect(mergeCheckedOut(depDir, "side", { noFf: true, message: "stack: merge side" }).ok).toBe(true);
    expect(sh(depDir, "log", "-1", "--format=%P").split(" ")).toHaveLength(2);
    expect(fs.existsSync(marker)).toBe(false);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("the round-snapshot path (commit-tree + update-ref) runs no hook, incl. reference-transaction", () => {
    const repo = realRepo();
    const marker = path.join(repo, "..", `${path.basename(repo)}.marker`);
    installFailingHooks(repo, marker);
    fs.writeFileSync(path.join(repo, ".husky", "reference-transaction"), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
    // Contrast: a plain ref update fires (and is aborted by) the reference-transaction hook.
    expect(spawnSync("git", ["update-ref", "refs/probe", "HEAD"], { cwd: repo }).status).not.toBe(0);
    expect(fs.existsSync(marker)).toBe(true);
    fs.rmSync(marker);
    fs.writeFileSync(path.join(repo, "wip.ts"), "export {};\n");
    const res = snapshotRound({ workspaceDir: repo, runId: "run1", itemId: "item-001", round: 1 });
    expect(res.ok).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("every harness-initiated `git commit` in src/ goes through the one hookless helper", () => {
    const srcRoot = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "src");
    const files = fs.readdirSync(srcRoot, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    const offenders: string[] = [];
    // A git argv whose subcommand is `commit` (optionally after `-c k=v` pairs), e.g. ["commit", "-F", …].
    const commitArgv = /\[\s*(?:"-c"\s*,\s*"[^"]*"\s*,\s*)*"commit"\s*,\s*"-/;
    for (const f of files) {
      const text = fs.readFileSync(path.join(srcRoot, f), "utf8");
      if (commitArgv.test(text)) offenders.push(f);
    }
    expect(offenders).toEqual([]);
    const gitTs = fs.readFileSync(path.join(srcRoot, "util", "git.ts"), "utf8");
    expect(gitTs).toMatch(/\.\.\.NO_HOOKS_CONFIG, \.\.\.config, "commit", "--no-verify"/);
    expect(NO_HOOKS_CONFIG).toEqual(["-c", "core.hooksPath=/dev/null"]);
  });
});
