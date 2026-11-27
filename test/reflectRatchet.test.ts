import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig, type ReflectRatchetConfig } from "../src/config.ts";
import { DEFAULT_PROMPTS } from "../src/prompts.ts";
import { applyReflection } from "../src/phases/reflect.ts";
import {
  defaultMaterializeReplayRepo,
  isCaseCorrect,
  replayGoldCase,
  validateReflectModeFlags,
  type GoldCase,
  type MaterializeResult,
  type RatchetReport,
  type RatchetSeams,
} from "../src/phases/reflectRatchet.ts";
import { evaluateItem } from "../src/build/evaluate.ts";
import { renderRetiredHoldouts } from "../src/build/holdout.ts";
import { dispatchPhase } from "../src/cli.ts";
import { parse } from "../src/util/args.ts";
import type { Ctx } from "../src/context.ts";
import type { HookConfig } from "../src/sdk/hooks.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";
import type { WorkItem } from "../src/build/types.ts";

const CUR = "CUR_SENT_7c1";
const CAND = "CAND_SENT_9f4";
const STAMP = "reflect-20261005-120000";
const sha = (n: number): string => n.toString(16).padStart(40, "a");

const tmpDirs: string[] = [];
const mkTmp = (prefix: string): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// ───────────────────────────── fixtures ─────────────────────────────

async function makeCtx(ratchet: Partial<ReflectRatchetConfig> = {}, root?: string): Promise<Ctx> {
  const dir = root ?? mkTmp("sparra-ratchet-");
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  const store = StateStore.create(paths, "existing");
  store.data.autoSupported = false; // no live permission probe
  const config = defaultConfig();
  config.exercise.requireObservedRun = false; // fake sessions never drive the exercise MCP
  Object.assign(config.reflect.ratchet, { enabled: true, maxBudgetUsd: 100 }, ratchet);
  fs.mkdirSync(paths.prompts, { recursive: true });
  fs.writeFileSync(paths.promptFile("evaluator"), `You are the evaluator. ${CUR}\n`);
  fs.writeFileSync(paths.promptFile("generator"), "You are the generator. GEN_LIVE\n");
  return { root: dir, paths, config, store };
}

function seedCandidates(ctx: Ctx, cands: Record<string, string>): string {
  const stamp = path.join(ctx.paths.reflect, STAMP);
  fs.mkdirSync(path.join(stamp, "candidates"), { recursive: true });
  for (const [role, text] of Object.entries(cands)) fs.writeFileSync(path.join(stamp, "candidates", `${role}.md`), text);
  return stamp;
}

function goldPath(ctx: Ctx, id = ""): string {
  return path.join(ctx.paths.calibration, "gold", id);
}

function writeCase(ctx: Ctx, id: string, fields: Record<string, unknown> = {}, opts: { contract?: string | null; raw?: string } = {}): string {
  const dir = goldPath(ctx, id);
  fs.mkdirSync(dir, { recursive: true });
  if (opts.contract !== null) fs.writeFileSync(path.join(dir, "contract.md"), opts.contract ?? `# Contract\nCASE:${id}\n1. it works\n`);
  const body = opts.raw ?? JSON.stringify({ role: "evaluator", contract: "contract.md", ref: sha(1), expect: "pass", ...fields });
  fs.writeFileSync(path.join(dir, "case.json"), body);
  return dir;
}

function verdictText(verdict: "pass" | "fail", failed: (string | number)[] = []): string {
  const ids: (string | number)[] = [1, 2, 3, ...failed.filter((f) => ![1, 2, 3].includes(f as number))];
  const assertions = ids.map((id) => ({ id, pass: !failed.some((f) => String(f) === String(id)), evidence: "e" }));
  return (
    "```json\n" +
    JSON.stringify({ assertions, scores: { design: 90, originality: 90, craft: 90, functionality: 90 }, verdict, blocking: [], notes: "" }) +
    "\n```"
  );
}

function result(over: Partial<RunResult> = {}): RunResult {
  return {
    ok: true, subtype: "success", resultText: "", sessionId: "s", costUsd: 0, tokens: 0, numTurns: 1,
    hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "", ...over,
  };
}

interface Seen {
  req: RunSessionParams;
  cand: boolean;
  caseId: string;
}

type Plan = (s: Seen) => { verdict: "pass" | "fail"; failed?: (string | number)[]; cost?: number } | RunResult;

/** A fake evaluator session: the verdict is decided by `plan` from the case id + which template it carries. */
function fakeSession(plan: Plan, onCall?: (s: Seen) => void) {
  const calls: Seen[] = [];
  const fn = async (req: RunSessionParams): Promise<RunResult> => {
    const s: Seen = { req, cand: req.systemPrompt.includes(CAND), caseId: /CASE:(\S+)/.exec(req.prompt)?.[1] ?? "" };
    calls.push(s);
    onCall?.(s);
    const p = plan(s);
    if ("subtype" in p) return p;
    return result({ resultText: verdictText(p.verdict, p.failed), costUsd: p.cost ?? 0 });
  };
  return { calls, fn };
}

const throwingSession = async (): Promise<RunResult> => {
  throw new Error("no session may run here");
};

/** Fake replay-repo + git seams: no git, every 40-hex ref resolves, trees are holdout-free. */
function fakeRepo(over: Partial<RatchetSeams> = {}) {
  const materialized: { src: string; ref: string; dir: string }[] = [];
  const removed: string[] = [];
  const seams: RatchetSeams = {
    resolveRef: (_root, ref) => (/^[0-9a-f]{40}$/.test(ref) ? ref : null),
    listRefTree: () => ["src/a.ts"],
    materializeReplayRepo: (src, ref, dir) => {
      materialized.push({ src, ref, dir });
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
      git(dir, "init", "-q"); // a real (empty-history) repo, so the integrity guard's git calls stay quiet
      return { ok: true, out: "" };
    },
    removeReplayRepo: (dir) => {
      removed.push(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    },
    ...over,
  };
  return { materialized, removed, seams };
}

const readReport = (stamp: string, role = "evaluator"): RatchetReport =>
  JSON.parse(fs.readFileSync(path.join(stamp, "ratchet", `${role}.json`), "utf8"));

/** Capture stdout+stderr (the logger is silenced under vitest unless SPARRA_LOG_IN_TESTS is set). */
async function captured<T>(fn: () => Promise<T>): Promise<{ text: string; result: T }> {
  const prior = process.env.SPARRA_LOG_IN_TESTS;
  process.env.SPARRA_LOG_IN_TESTS = "1";
  let buf = "";
  const grab = (chunk: string | Uint8Array) => {
    buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    return true;
  };
  const out = vi.spyOn(process.stdout, "write").mockImplementation(grab as never);
  const errOut = vi.spyOn(process.stderr, "write").mockImplementation(grab as never);
  try {
    const result = await fn();
    return { text: buf, result };
  } finally {
    out.mockRestore();
    errOut.mockRestore();
    if (prior === undefined) delete process.env.SPARRA_LOG_IN_TESTS;
    else process.env.SPARRA_LOG_IN_TESTS = prior;
  }
}

const live = (ctx: Ctx, role = "evaluator") => fs.readFileSync(ctx.paths.promptFile(role), "utf8");

async function hookDenies(hooks: HookConfig | undefined, tool_name: string, tool_input: unknown): Promise<boolean> {
  for (const matcher of hooks?.PreToolUse ?? []) {
    for (const cb of matcher.hooks) {
      const out: any = await cb({ hook_event_name: "PreToolUse", tool_name, tool_input } as any, "id", {} as any);
      if (out?.hookSpecificOutput?.permissionDecision === "deny") return true;
    }
  }
  return false;
}

// ── real git ──

const GIT_ENV = (() => {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  return {
    ...env,
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
})();
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
const gitStatus = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { env: GIT_ENV, encoding: "utf8" });

function initRepo(): string {
  const dir = mkTmp("sparra-ratchet-src-");
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

/** Write files (path → content; `{ link }` → symlink) and commit them; returns the commit sha. */
function commit(repo: string, files: Record<string, string | { link: string } | null>, msg = "c"): string {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    if (content === null) {
      git(repo, "rm", "-q", "-r", "--cached", "--ignore-unmatch", rel);
      fs.rmSync(abs, { recursive: true, force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.rmSync(abs, { force: true });
    if (typeof content === "string") fs.writeFileSync(abs, content);
    else fs.symlinkSync(content.link, abs);
    git(repo, "add", "-f", rel);
  }
  git(repo, "commit", "-q", "--allow-empty", "-m", msg);
  return git(repo, "rev-parse", "HEAD");
}

function walkFiles(dir: string, skipGit = true): string[] {
  const out: string[] = [];
  const step = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, e.name);
      if (skipGit && d === dir && e.name === ".git") continue;
      if (e.isDirectory()) step(abs);
      else out.push(abs);
    }
  };
  step(dir);
  return out;
}

// ───────────────────────────── A19 config ─────────────────────────────

describe("A19 config defaults", () => {
  it("ratchet is off by default, gates the evaluator, and has positive caps", () => {
    const r = defaultConfig().reflect.ratchet;
    expect(r.enabled).toBe(false);
    expect(r.roles).toEqual(["evaluator"]);
    expect(typeof r.maxBudgetUsd).toBe("number");
    expect(r.maxBudgetUsd).toBeGreaterThan(0);
    expect(r.maxCases).toBeGreaterThan(0);
  });
});

// ───────────────────────────── A4 disabled ─────────────────────────────

describe("A4 disabled = byte-identical apply", () => {
  it("applies every candidate with backups, never replays, writes no ratchet dir", async () => {
    const ctx = await makeCtx({ enabled: false });
    writeCase(ctx, "c1");
    const priorEval = live(ctx);
    const priorGen = live(ctx, "generator");
    const stamp = seedCandidates(ctx, { evaluator: `EVAL ${CAND}\n`, generator: "GEN CANDIDATE\n" });
    const repo = fakeRepo();
    await applyReflection(ctx, { runSessionFn: throwingSession, ...repo.seams });
    expect(live(ctx)).toBe(`EVAL ${CAND}\n`);
    expect(live(ctx, "generator")).toBe("GEN CANDIDATE\n");
    expect(fs.readFileSync(path.join(stamp, "backup", "evaluator.md"), "utf8")).toBe(priorEval);
    expect(fs.readFileSync(path.join(stamp, "backup", "generator.md"), "utf8")).toBe(priorGen);
    expect(fs.existsSync(path.join(stamp, "ratchet"))).toBe(false);
    expect(repo.materialized).toHaveLength(0);
  });

  it("contrast: enabled with zero gold cases leaves evaluator.md unchanged", async () => {
    const ctx = await makeCtx({ enabled: true });
    const prior = live(ctx);
    seedCandidates(ctx, { evaluator: `EVAL ${CAND}\n`, generator: "GEN CANDIDATE\n" });
    await applyReflection(ctx, { runSessionFn: throwingSession, ...fakeRepo().seams });
    expect(live(ctx)).toBe(prior);
  });
});

// ───────────────────────────── A5 / A6 / A18 promotion ─────────────────────────────

describe("A5/A6/A18 override seam + promotion", () => {
  it("replays each template without writing it, promotes a strictly-better candidate, and records the report", async () => {
    const ctx = await makeCtx();
    const original = live(ctx);
    writeCase(ctx, "c1", { expect: "fail", failed: ["2"] });
    writeCase(ctx, "c2", { expect: "pass", ref: sha(2) });
    const stamp = seedCandidates(ctx, { evaluator: `You are the evaluator. ${CAND}\n` });
    const liveDuring: string[] = [];
    // current: says pass on c1 (wrong), pass on c2 (right); candidate: fails c1 on #2 (right), pass c2 (right)
    const s = fakeSession(
      ({ cand, caseId }) => (caseId === "c1" && cand ? { verdict: "fail", failed: [2] } : { verdict: "pass" }),
      () => liveDuring.push(live(ctx)),
    );
    const { text } = await captured(() => applyReflection(ctx, { runSessionFn: s.fn, ...fakeRepo().seams }));

    // A5: distinct sentinels reach the right replays; the live file is untouched during replay.
    const cands = s.calls.filter((c) => c.cand);
    const curs = s.calls.filter((c) => !c.cand);
    expect(cands).toHaveLength(2);
    expect(curs).toHaveLength(2);
    for (const c of cands) expect(c.req.systemPrompt).toContain(CAND);
    for (const c of curs) {
      expect(c.req.systemPrompt).toContain(CUR);
      expect(c.req.systemPrompt).not.toContain(CAND);
    }
    expect(liveDuring.every((t) => t === original)).toBe(true);

    // A6: promoted.
    expect(live(ctx)).toBe(`You are the evaluator. ${CAND}\n`);
    expect(fs.readFileSync(path.join(stamp, "backup", "evaluator.md"), "utf8")).toBe(original);
    const r = readReport(stamp);
    expect(r.decision).toBe("promoted");
    expect(r.totals.candidateCorrect).toBeGreaterThan(r.totals.currentCorrect);
    expect(r.totals).toEqual({ cases: 2, currentCorrect: 1, candidateCorrect: 2 });

    // A18: report shape + printed one-liner.
    for (const c of r.cases) {
      expect(c).toHaveProperty("id");
      expect(c).toHaveProperty("expected");
      expect(c).toHaveProperty("current");
      expect(c).toHaveProperty("candidate");
      expect(typeof c.currentCorrect).toBe("boolean");
      expect(typeof c.candidateCorrect).toBe("boolean");
    }
    expect(r.cases.find((c) => c.id === "c1")).toMatchObject({ currentCorrect: false, candidateCorrect: true, current: { verdict: "pass" } });
    expect(typeof r.reason).toBe("string");
    expect(typeof r.costUsd).toBe("number");
    expect(text).toMatch(/ratchet · evaluator: PROMOTED/);
  });

  it("evaluateItem WITHOUT replay still loads the template through loadPrompt", async () => {
    const ctx = await makeCtx();
    const s = fakeSession(() => ({ verdict: "pass" }));
    const ws = mkTmp("sparra-ratchet-ws-");
    await evaluateItem({ ctx, item: { id: "I1", title: "t" } as WorkItem, contractText: "c", workspaceDir: ws, round: 1, traceDir: ws, traceSeq: 1, runSessionFn: s.fn });
    expect(s.calls[0]!.req.systemPrompt).toContain(CUR);
  });
});

// ───────────────────────────── A7 regression ─────────────────────────────

describe("A7 no-regression rule", () => {
  it("rejects a candidate with a higher total that regresses one case, naming it", async () => {
    const ctx = await makeCtx();
    const original = live(ctx);
    writeCase(ctx, "c1", { expect: "pass" });
    writeCase(ctx, "c2", { expect: "fail" });
    writeCase(ctx, "c3", { expect: "fail" });
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    // current: pass everywhere → right only on c1. candidate: fail everywhere → right on c2,c3, wrong on c1.
    const s = fakeSession(({ cand }) => (cand ? { verdict: "fail", failed: [1] } : { verdict: "pass" }));
    await applyReflection(ctx, { runSessionFn: s.fn, ...fakeRepo().seams });
    expect(live(ctx)).toBe(original);
    const r = readReport(stamp);
    expect(r.totals).toEqual({ cases: 3, currentCorrect: 1, candidateCorrect: 2 });
    expect(r.decision).toBe("rejected");
    expect(r.reason).toContain("c1");
  });

  it("rejects a candidate that is right on fewer cases", async () => {
    const ctx = await makeCtx();
    const original = live(ctx);
    writeCase(ctx, "c1", { expect: "pass" });
    writeCase(ctx, "c2", { expect: "pass" });
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const s = fakeSession(({ cand, caseId }) => (cand && caseId === "c2" ? { verdict: "fail", failed: [1] } : { verdict: "pass" }));
    await applyReflection(ctx, { runSessionFn: s.fn, ...fakeRepo().seams });
    expect(live(ctx)).toBe(original);
    expect(readReport(stamp).decision).toBe("rejected");
  });

  it("contrast: an equal-score candidate with no regression is promoted", async () => {
    const ctx = await makeCtx();
    writeCase(ctx, "c1", { expect: "pass" });
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const s = fakeSession(() => ({ verdict: "pass" }));
    await applyReflection(ctx, { runSessionFn: s.fn, ...fakeRepo().seams });
    expect(live(ctx)).toBe(`X ${CAND}\n`);
    expect(readReport(stamp).decision).toBe("promoted");
  });
});

// ───────────────────────────── A8 fail-closed ─────────────────────────────

describe("A8 fail-closed with zero cases", () => {
  it("refuses the evaluator (naming --gold-add) but applies the non-gated generator", async () => {
    const ctx = await makeCtx();
    const prior = live(ctx);
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n`, generator: "GEN NEW\n" });
    const { text } = await captured(() => applyReflection(ctx, { runSessionFn: throwingSession, ...fakeRepo().seams }));
    expect(live(ctx)).toBe(prior);
    expect(text).toContain("--gold-add");
    expect(live(ctx, "generator")).toBe("GEN NEW\n");
    expect(readReport(stamp).decision).toBe("refused");
  });

  it("contrast: --skip-gate applies the evaluator with a loud warning", async () => {
    const ctx = await makeCtx();
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n`, generator: "GEN NEW\n" });
    const { text } = await captured(() => applyReflection(ctx, { skipGate: true, runSessionFn: throwingSession, ...fakeRepo().seams }));
    expect(live(ctx)).toBe(`X ${CAND}\n`);
    expect(text).toMatch(/skip-gate.*gate was SKIPPED/i);
    expect(readReport(stamp).decision).toBe("skipped-gate");
  });

  it("an all-malformed case set behaves like zero cases", async () => {
    const ctx = await makeCtx();
    const prior = live(ctx);
    writeCase(ctx, "bad1", {}, { raw: "{not json" });
    writeCase(ctx, "bad2", { expect: "maybe" });
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const { text } = await captured(() => applyReflection(ctx, { runSessionFn: throwingSession, ...fakeRepo().seams }));
    expect(live(ctx)).toBe(prior);
    expect(text).toContain("--gold-add");
    const r = readReport(stamp);
    expect(r.decision).toBe("refused");
    expect(r.malformed.map((m) => m.id).sort()).toEqual(["bad1", "bad2"]);
  });
});

// ───────────────────────────── A9 cost cap ─────────────────────────────

describe("A9 cost cap", () => {
  const fixture = async (cap: number) => {
    const ctx = await makeCtx({ maxBudgetUsd: cap });
    const prior = live(ctx);
    for (const id of ["c1", "c2", "c3"]) writeCase(ctx, id, { expect: "pass" });
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const s = fakeSession(() => ({ verdict: "pass", cost: 1 }));
    await applyReflection(ctx, { runSessionFn: s.fn, ...fakeRepo().seams });
    return { ctx, prior, stamp, s };
  };

  it("aborts once cumulative spend crosses the cap, promoting nothing", async () => {
    const { ctx, prior, stamp, s } = await fixture(3);
    expect(live(ctx)).toBe(prior);
    const r = readReport(stamp);
    expect(r.decision).toBe("aborted");
    expect(r.reason).toMatch(/budget/i);
    expect(r.costUsd).toBeGreaterThanOrEqual(3);
    expect(s.calls.length).toBeLessThan(6);
    // each session's budget is the remaining cap
    expect(s.calls.map((c) => c.req.maxBudgetUsd)).toEqual([3, 2, 1]);
  });

  it("contrast: the identical fixture with a large cap is promoted", async () => {
    const { ctx, stamp, s } = await fixture(100);
    expect(live(ctx)).toBe(`X ${CAND}\n`);
    expect(readReport(stamp).decision).toBe("promoted");
    expect(s.calls).toHaveLength(6);
  });
});

// ───────────────────────────── A10 session error / limit ─────────────────────────────

describe("A10 session error or limit aborts", () => {
  for (const [label, bad] of [
    ["error", result({ ok: false, subtype: "error_during_execution", errors: ["boom"] })],
    ["limit", result({ ok: false, subtype: "error", limitHit: { kind: "rate", message: "slow down" } as never })],
  ] as const) {
    it(`a ${label} on one replay → aborted though the candidate was right elsewhere`, async () => {
      const ctx = await makeCtx();
      const prior = live(ctx);
      writeCase(ctx, "c1", { expect: "fail" });
      writeCase(ctx, "c2", { expect: "fail" });
      const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
      const s = fakeSession(({ cand, caseId }) => (cand && caseId === "c2" ? bad : cand ? { verdict: "fail", failed: [1] } : { verdict: "pass" }));
      await applyReflection(ctx, { runSessionFn: s.fn, ...fakeRepo().seams });
      expect(live(ctx)).toBe(prior);
      expect(readReport(stamp).decision).toBe("aborted");
    });
  }
});

// ───────────────────────────── A11 replay repos ─────────────────────────────

describe("A11 replay repos: one per replay, always removed", () => {
  it("materializes twice per case into distinct tmp dirs, sessions run there, all removed", async () => {
    const ctx = await makeCtx();
    writeCase(ctx, "c1", { expect: "pass", ref: sha(1) });
    writeCase(ctx, "c2", { expect: "pass", ref: sha(2) });
    seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const repo = fakeRepo();
    const s = fakeSession(() => ({ verdict: "pass" }));
    await applyReflection(ctx, { runSessionFn: s.fn, ...repo.seams });
    expect(repo.materialized).toHaveLength(4);
    const tmp = fs.realpathSync(os.tmpdir());
    for (const [i, ref] of [sha(1), sha(1), sha(2), sha(2)].entries()) {
      const m = repo.materialized[i]!;
      expect(m.src).toBe(ctx.root);
      expect(m.ref).toBe(ref);
      expect(fs.realpathSync(path.dirname(m.dir))).toBe(tmp);
    }
    expect(repo.materialized[0]!.dir).not.toBe(repo.materialized[1]!.dir);
    expect(repo.materialized[2]!.dir).not.toBe(repo.materialized[3]!.dir);
    expect(s.calls.map((c) => c.req.cwd)).toEqual(repo.materialized.map((m) => m.dir));
    expect(repo.removed.sort()).toEqual(repo.materialized.map((m) => m.dir).sort());
    for (const m of repo.materialized) expect(fs.existsSync(m.dir)).toBe(false);
  });

  it("a session that throws mid-gate → every materialized dir removed, nothing promoted", async () => {
    const ctx = await makeCtx();
    const prior = live(ctx);
    writeCase(ctx, "c1", { expect: "pass" });
    writeCase(ctx, "c2", { expect: "pass" });
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const repo = fakeRepo();
    let n = 0;
    const fn = async (req: RunSessionParams): Promise<RunResult> => {
      if (++n === 3) throw new Error("session exploded");
      return result({ resultText: verdictText("pass") });
    };
    await applyReflection(ctx, { runSessionFn: fn, ...repo.seams });
    expect(live(ctx)).toBe(prior);
    expect(repo.materialized).toHaveLength(3);
    expect(repo.removed.sort()).toEqual(repo.materialized.map((m) => m.dir).sort());
    expect(readReport(stamp).decision).toBe("aborted");
  });

  for (const mode of ["ok:false", "throws"] as const) {
    it(`a materializer that ${mode} → aborted, no session, no exception`, async () => {
      const ctx = await makeCtx();
      const prior = live(ctx);
      writeCase(ctx, "c1", { expect: "pass" });
      const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
      const dirs: string[] = [];
      const repo = fakeRepo({
        materializeReplayRepo: (_s, _r, dir): MaterializeResult => {
          dirs.push(dir);
          if (mode === "throws") throw new Error("tar exploded");
          return { ok: false, out: "archive failed" };
        },
      });
      const s = fakeSession(() => ({ verdict: "pass" }));
      await expect(applyReflection(ctx, { runSessionFn: s.fn, ...repo.seams })).resolves.toBeUndefined();
      expect(s.calls).toHaveLength(0);
      expect(live(ctx)).toBe(prior);
      expect(readReport(stamp).decision).toBe("aborted");
      for (const d of dirs) expect(fs.existsSync(d)).toBe(false);
    });
  }

  it("the real default materializer reproduces the OLDER commit, not HEAD or the working tree", () => {
    const src = initRepo();
    const older = commit(src, { "src/a.ts": "OLD\n" });
    commit(src, { "src/a.ts": "NEW\n" });
    fs.writeFileSync(path.join(src, "src", "a.ts"), "WORKTREE\n");
    const dir = path.join(mkTmp("sparra-ratchet-mat-"), "replay");
    const r = defaultMaterializeReplayRepo(src, older, dir);
    expect(r).toEqual({ ok: true, out: "" });
    expect(fs.readFileSync(path.join(dir, "src", "a.ts"), "utf8")).toBe("OLD\n");
  });
});

// ───────────────────────────── A12 holdout wall ─────────────────────────────

describe("A12 holdout wall", () => {
  it("rejects holdout-bearing cases (dir file / key) before materializing; replays the sibling", async () => {
    const ctx = await makeCtx();
    const d1 = writeCase(ctx, "h1", { expect: "pass" });
    fs.writeFileSync(path.join(d1, "HOLDOUT.md"), "secret");
    writeCase(ctx, "h2", { expect: "pass", holdout: "secret", ref: sha(2) });
    writeCase(ctx, "ok1", { expect: "pass", ref: sha(3) });
    fs.mkdirSync(path.dirname(ctx.paths.frozenHoldout), { recursive: true });
    fs.writeFileSync(ctx.paths.frozenHoldout, "- HSENT_31 must hold\n");
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const repo = fakeRepo();
    const s = fakeSession(() => ({ verdict: "pass" }));
    await applyReflection(ctx, { runSessionFn: s.fn, ...repo.seams });
    const r = readReport(stamp);
    expect(r.rejected.map((x) => x.id).sort()).toEqual(["h1", "h2"]);
    expect(repo.materialized.map((m) => m.ref)).toEqual([sha(3), sha(3)]);
    expect(r.cases.map((c) => c.id)).toEqual(["ok1"]);
    for (const c of s.calls) {
      expect(c.req.systemPrompt).not.toContain("HSENT_31");
      expect(c.req.prompt).not.toContain("HSENT_31");
    }
  });

  it("rejects a case whose ref tree holds docs/HOLDOUT.md (real git), before any materialize/session", async () => {
    const src = initRepo();
    const clean = commit(src, { "src/a.ts": "A\n" });
    const dirty = commit(src, { "docs/HOLDOUT.md": "HSENT2\n" });
    const ctx = await makeCtx({}, src);
    writeCase(ctx, "dirty", { expect: "pass", ref: dirty });
    writeCase(ctx, "clean", { expect: "pass", ref: clean });
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const materialized: string[] = [];
    const s = fakeSession(() => ({ verdict: "pass" }));
    await applyReflection(ctx, {
      runSessionFn: s.fn,
      materializeReplayRepo: (_s, ref, dir) => {
        materialized.push(ref);
        git(dir, "init", "-q");
        return { ok: true, out: "" };
      },
    });
    const r = readReport(stamp);
    expect(r.rejected).toEqual([expect.objectContaining({ id: "dirty", reason: expect.stringContaining("docs/HOLDOUT.md") })]);
    expect(materialized).toEqual([clean, clean]);
    expect(s.calls.every((c) => c.caseId === "clean")).toBe(true);
  });
});

// ───────────────────────────── A13 / A14 ─────────────────────────────

describe("A13 malformed cases skipped; A14 maxCases", () => {
  it("reports each malformed case with a reason and still replays the valid one", async () => {
    const ctx = await makeCtx();
    writeCase(ctx, "m-json", {}, { raw: "{oops" });
    writeCase(ctx, "m-expect", { expect: "maybe" });
    writeCase(ctx, "m-contract", { expect: "pass" }, { contract: null });
    writeCase(ctx, "m-ref", { expect: "pass", ref: "f".repeat(40) });
    writeCase(ctx, "valid", { expect: "pass" });
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const repo = fakeRepo({ resolveRef: (_r, ref) => (ref === sha(1) ? ref : null) });
    const s = fakeSession(() => ({ verdict: "pass" }));
    await expect(applyReflection(ctx, { runSessionFn: s.fn, ...repo.seams })).resolves.toBeUndefined();
    const r = readReport(stamp);
    const reasons = Object.fromEntries(r.malformed.map((m) => [m.id, m.reason]));
    expect(Object.keys(reasons).sort()).toEqual(["m-contract", "m-expect", "m-json", "m-ref"]);
    expect(reasons["m-json"]).toMatch(/JSON/);
    expect(reasons["m-expect"]).toMatch(/expect/);
    expect(reasons["m-contract"]).toMatch(/contract/);
    expect(reasons["m-ref"]).toMatch(/resolve/);
    expect(r.cases.map((c) => c.id)).toEqual(["valid"]);
    expect(r.decision).toBe("promoted");
  });

  it("maxCases: 2 of 3 → exactly the two lowest ids are replayed", async () => {
    const ctx = await makeCtx({ maxCases: 2 });
    for (const id of ["b", "c", "a"]) writeCase(ctx, id, { expect: "pass" });
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const s = fakeSession(() => ({ verdict: "pass" }));
    await applyReflection(ctx, { runSessionFn: s.fn, ...fakeRepo().seams });
    const r = readReport(stamp);
    expect(r.cases.map((c) => c.id)).toEqual(["a", "b"]);
    expect(r.skipped.map((c) => c.id)).toEqual(["c"]);
    expect(new Set(s.calls.map((c) => c.caseId))).toEqual(new Set(["a", "b"]));
  });
});

// ───────────────────────────── A15 --failed rule ─────────────────────────────

describe("A15 --failed correctness", () => {
  it("unit: verdict match AND every known failing id must be among the failed (string/int normalized)", () => {
    const gc = { expect: "fail" as const, failed: ["3"] };
    expect(isCaseCorrect(gc, { verdict: "fail", failed: ["1"] })).toBe(false);
    expect(isCaseCorrect(gc, { verdict: "fail", failed: ["3"] })).toBe(true);
    expect(isCaseCorrect(gc, { verdict: "pass", failed: [] })).toBe(false);
    expect(isCaseCorrect({ expect: "fail", failed: [3 as unknown as string] }, { verdict: "fail", failed: ["3"] })).toBe(true);
  });

  it("through the gate: fail on #1 (3 passed) is wrong; fail on integer 3 is right", async () => {
    const ctx = await makeCtx();
    writeCase(ctx, "f1", { expect: "fail", failed: ["3"] });
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const s = fakeSession(({ cand }) => (cand ? { verdict: "fail", failed: [3] } : { verdict: "fail", failed: [1] }));
    await applyReflection(ctx, { runSessionFn: s.fn, ...fakeRepo().seams });
    const r = readReport(stamp);
    expect(r.cases[0]).toMatchObject({ currentCorrect: false, candidateCorrect: true });
    expect(r.decision).toBe("promoted");
  });
});

// ───────────────────────────── A16 / A17 / A25 capture via the CLI ─────────────────────────────

describe("capture via the real parser + dispatch", () => {
  const setup = async () => {
    const src = initRepo();
    const head = commit(src, { "src/a.ts": "A\n" });
    const ctx = await makeCtx({}, src);
    const contract = path.join(mkTmp("sparra-ratchet-contract-"), "c.md");
    fs.writeFileSync(contract, "# Contract\n1. x\n2. y\n");
    const hooks = vi.fn(async () => ({ ok: true, ran: 0 }));
    const dispatch = async (argv: string[]) => {
      const { positionals, flags } = parse(argv);
      return dispatchPhase(positionals[0]!, ctx, positionals, flags, { runScriptHooksFn: hooks as never, runSessionFn: throwingSession });
    };
    return { src, head, ctx, contract, hooks, dispatch };
  };

  it("A16 --gold-add writes case.json (full sha) + a byte-equal contract.md, zero spend", async () => {
    const { head, ctx, contract, dispatch } = await setup();
    await dispatch(["reflect", "--gold-add", "c1", "--contract", contract, "--ref", "HEAD", "--expect", "fail", "--failed", "2,4"]);
    const dir = goldPath(ctx, "c1");
    const c = JSON.parse(fs.readFileSync(path.join(dir, "case.json"), "utf8"));
    expect(c.ref).toBe(head);
    expect(c.ref).toMatch(/^[0-9a-f]{40}$/);
    expect(c).toMatchObject({ role: "evaluator", contract: "contract.md", expect: "fail", failed: ["2", "4"] });
    expect(fs.readFileSync(path.join(dir, "contract.md"))).toEqual(fs.readFileSync(contract));
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("A17 every rejection writes nothing", async () => {
    const { ctx, contract, dispatch } = await setup();
    await dispatch(["reflect", "--gold-add", "keep", "--contract", contract, "--ref", "HEAD", "--expect", "pass"]);
    const keepJson = fs.readFileSync(path.join(goldPath(ctx, "keep"), "case.json"), "utf8");
    const valid = (id: string) => ["--gold-add", id, "--contract", contract, "--ref", "HEAD", "--expect", "fail"];
    const bads: [string, string[]][] = [
      ["r1", ["reflect", "--gold-add", "r1", "--contract", contract, "--ref", "nope-no-such-ref", "--expect", "fail"]],
      ["r2", ["reflect", "--gold-add", "r2", "--contract", contract + ".missing", "--ref", "HEAD", "--expect", "fail"]],
      ["../x", ["reflect", "--gold-add", "../x", "--contract", contract, "--ref", "HEAD", "--expect", "fail"]],
      ["keep", ["reflect", "--gold-add", "keep", "--contract", contract, "--ref", "HEAD", "--expect", "fail"]],
      ["r4", ["reflect", "--gold-add", "r4", "--contract", contract, "--ref", "HEAD", "--expect", "maybe"]],
      ["r5", ["reflect", "--gold-add", "r5", "--contract", contract, "--ref", "HEAD", "--expect", "pass", "--failed", "1"]],
      ["r6", ["reflect", ...valid("r6"), "--apply"]],
      ["r7", ["reflect", ...valid("r7"), "--upstream"]],
      ["r8", ["reflect", ...valid("r8"), "--bogus"]],
      ["r9", ["reflect", ...valid("r9"), "--traces", "x"]],
      ["r10", ["reflect", "--ref", "HEAD"]],
      ["r11", ["reflect", "--skip-gate"]],
    ];
    for (const [id, argv] of bads) {
      process.exitCode = 0;
      let threw = false;
      await dispatch(argv).catch(() => (threw = true));
      expect(threw || (process.exitCode ?? 0) !== 0, argv.join(" ")).toBe(true);
      if (id === "keep") expect(fs.readFileSync(path.join(goldPath(ctx, "keep"), "case.json"), "utf8")).toBe(keepJson);
      else expect(fs.existsSync(path.resolve(goldPath(ctx), id)), argv.join(" ")).toBe(false);
    }
    expect(fs.existsSync(path.resolve(goldPath(ctx), "..", "x"))).toBe(false);
  });

  it("A25 the closed rule runs before hooks; contrast: a valid set fires the hook and writes", async () => {
    const { ctx, contract, hooks, dispatch } = await setup();
    const argv = ["reflect", "--gold-add", "c3", "--contract", contract, "--ref", "HEAD", "--expect", "fail"];
    await dispatch([...argv, "--bogus"]);
    expect(hooks).not.toHaveBeenCalled();
    expect(fs.existsSync(goldPath(ctx, "c3"))).toBe(false);
    expect(process.exitCode).not.toBe(0);
    process.exitCode = 0;
    await dispatch(argv);
    expect(hooks).toHaveBeenCalled();
    expect(fs.existsSync(path.join(goldPath(ctx, "c3"), "case.json"))).toBe(true);
  });

  it("validateReflectModeFlags: other reflect modes keep their tolerance", () => {
    expect(() => validateReflectModeFlags({ apply: true, "skip-gate": true })).not.toThrow();
    expect(() => validateReflectModeFlags({ upstream: true, bogus: true })).not.toThrow();
    expect(() => validateReflectModeFlags({ expect: "pass" })).toThrow(/--gold-add/);
    expect(() => validateReflectModeFlags({ "gold-add": true, contract: "c", ref: "HEAD", expect: "pass" })).toThrow(/gold-add/);
  });
});

// ───────────────────────────── A22 isolation ─────────────────────────────

describe("A22 replay isolation", () => {
  it("replay prompts carry no holdout/memory/gold/retirement/root; the guard walls the root, holdout, gold", async () => {
    const ctx = await makeCtx();
    fs.mkdirSync(path.dirname(ctx.paths.frozenHoldout), { recursive: true });
    fs.writeFileSync(ctx.paths.frozenHoldout, "- HSENT must hold\n");
    fs.writeFileSync(ctx.paths.memory, "- [2026-10-05] x · NOTE: MSENT learning\n");
    writeCase(ctx, "c1", { expect: "pass", note: "GSENT" });
    const verdict1 = ctx.paths.verdictFile("replay", 1);
    fs.mkdirSync(path.dirname(verdict1), { recursive: true });
    fs.writeFileSync(verdict1, `# Verdict\n\n${renderRetiredHoldouts([{ holdoutId: "abc123def456", contractClause: "a distinctive contract clause here", reason: "r" }])}`);
    const snapshot = () => Object.fromEntries(walkFiles(ctx.paths.verdicts).map((f) => [f, fs.readFileSync(f, "utf8")]));
    const before = snapshot();
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const s = fakeSession(() => ({ verdict: "pass" }));
    await applyReflection(ctx, { runSessionFn: s.fn, ...fakeRepo().seams });
    expect(readReport(stamp).decision).toBe("promoted");
    expect(s.calls).toHaveLength(2);
    const rootReal = fs.realpathSync(ctx.root);
    for (const { req } of s.calls) {
      for (const text of [req.systemPrompt, req.prompt]) {
        for (const sent of ["HSENT", "MSENT", "GSENT", "RETIRED HOLDOUTS", ctx.root, rootReal]) expect(text).not.toContain(sent);
      }
      for (const d of req.additionalDirectories ?? []) expect(path.relative(ctx.root, d).startsWith("..")).toBe(true);
      const cwd = req.cwd;
      expect(await hookDenies(req.hooks, "Read", { file_path: path.join(ctx.root, ".sparra/frozen/HOLDOUT.md") })).toBe(true);
      expect(await hookDenies(req.hooks, "Read", { file_path: path.join(ctx.root, ".sparra/calibration/gold/x/case.json") })).toBe(true);
      expect(await hookDenies(req.hooks, "Read", { file_path: path.join(cwd, "sub/holdout.md") })).toBe(true);
      expect(await hookDenies(req.hooks, "Bash", { command: `cat ${path.join(ctx.root, ".sparra/frozen/HOLDOUT.md")}` })).toBe(true);
      expect(await hookDenies(req.hooks, "Read", { file_path: path.join(cwd, "src/a.ts") })).toBe(false);
    }
    expect(snapshot()).toEqual(before);

    // Contrast: the same evaluateItem WITHOUT replay does carry the holdout, memory, and retirement.
    const plain = fakeSession(() => ({ verdict: "pass" }));
    const ws = mkTmp("sparra-ratchet-ws-");
    await evaluateItem({ ctx, item: { id: "replay", title: "Gold replay" } as WorkItem, contractText: "c", workspaceDir: ws, round: 2, traceDir: ws, traceSeq: 1, runSessionFn: plain.fn });
    const p = plain.calls[0]!.req;
    expect(p.prompt).toContain("HSENT");
    expect(p.prompt).toContain("MSENT");
    expect(p.prompt).toContain("RETIRED HOLDOUTS");
  });

  it("Codex half: the real replay repo is sanitized on disk AND in git, with no link to the source", async () => {
    const src = initRepo();
    const ref = commit(src, {
      "src/a.ts": "export const a = 'A_CONTENT';\n",
      ".sparra/calibration/gold/x/case.json": '{"note":"GSENT"}\n',
      "docs/HOLDOUT.md": "HSENT2\n",
    });
    expect(git(src, "show", `${ref}:.sparra/calibration/gold/x/case.json`)).toContain("GSENT");
    expect(git(src, "show", `${ref}:docs/HOLDOUT.md`)).toContain("HSENT2");
    const ctx = await makeCtx({}, src);
    ctx.config.roles.evaluator = { ...ctx.config.roles.evaluator, backend: "codex" };
    const caseDir = writeCase(ctx, "x", { expect: "pass", ref });
    const gc: GoldCase = { id: "x", dir: caseDir, role: "evaluator", contractPath: path.join(caseDir, "contract.md"), ref, expect: "pass" };
    const srcReal = fs.realpathSync(src);
    const facts: Record<string, unknown> = {};
    let seenCwd = "";
    const fn = async (req: RunSessionParams): Promise<RunResult> => {
      const cwd = req.cwd;
      seenCwd = cwd;
      const files = walkFiles(cwd);
      const g = (...a: string[]) => gitStatus(cwd, ...a);
      facts.goldExists = fs.existsSync(path.join(cwd, ".sparra/calibration/gold"));
      facts.sentinelFiles = files.filter((f) => /GSENT|HSENT2/.test(fs.readFileSync(f, "latin1")));
      facts.holdoutFiles = files.filter((f) => path.basename(f).toLowerCase() === "holdout.md");
      facts.aTs = fs.readFileSync(path.join(cwd, "src/a.ts"), "utf8");
      facts.gitIsDir = fs.statSync(path.join(cwd, ".git")).isDirectory();
      facts.revs = g("rev-list", "--all").stdout.trim().split("\n").filter(Boolean).length;
      facts.commonDirIsOwn =
        fs.realpathSync(g("rev-parse", "--path-format=absolute", "--git-common-dir").stdout.trim()) === fs.realpathSync(path.join(cwd, ".git"));
      facts.remote = g("remote").stdout.trim();
      facts.alternates = fs.existsSync(path.join(cwd, ".git/objects/info/alternates"));
      facts.commondirFile = fs.existsSync(path.join(cwd, ".git/commondir"));
      facts.showGold = g("show", "HEAD:.sparra/calibration/gold/x/case.json").status;
      facts.showHoldout = g("show", "HEAD:docs/HOLDOUT.md").status;
      facts.hasSourceCommit = g("cat-file", "-e", ref).status;
      const allObjects = spawnSync("git", ["-C", cwd, "cat-file", "--batch-all-objects", "--batch"], { env: GIT_ENV, encoding: "latin1", maxBuffer: 1 << 26 }).stdout;
      facts.objectSentinel = /GSENT|HSENT2/.test(allObjects);
      facts.objectCount = allObjects.length;
      const meta = walkFiles(path.join(cwd, ".git"), false).filter((f) => {
        const rel = path.relative(path.join(cwd, ".git"), f);
        return rel === "config" || rel === "HEAD" || rel === "description" || rel === "packed-refs" || rel.startsWith("refs") || rel.startsWith("logs");
      });
      facts.metaCount = meta.length;
      facts.metaWithSource = meta.filter((f) => {
        const t = fs.readFileSync(f, "utf8");
        return t.includes(src) || t.includes(srcReal);
      });
      return result({ resultText: verdictText("pass") });
    };
    const out = await replayGoldCase({ ctx, goldCase: gc, template: `T ${CAND}`, outDir: path.join(mkTmp("sparra-ratchet-out-"), "o"), maxBudgetUsd: 5, seams: { runSessionFn: fn } });
    expect(out.error).toBeUndefined();
    expect(out.result?.verdict).toBe("pass");
    expect(facts).toMatchObject({
      goldExists: false,
      sentinelFiles: [],
      holdoutFiles: [],
      aTs: "export const a = 'A_CONTENT';\n",
      gitIsDir: true,
      revs: 1,
      commonDirIsOwn: true,
      remote: "",
      alternates: false,
      commondirFile: false,
      objectSentinel: false,
      metaWithSource: [],
    });
    expect(facts.showGold).not.toBe(0);
    expect(facts.showHoldout).not.toBe(0);
    expect(facts.hasSourceCommit).not.toBe(0);
    expect(facts.objectCount as number).toBeGreaterThan(0);
    expect(facts.metaCount as number).toBeGreaterThan(0);
    expect(seenCwd).not.toBe("");
    expect(fs.existsSync(seenCwd)).toBe(false); // removed after the replay
  });
});

// ───────────────────────────── A23 effective current prompt ─────────────────────────────

describe("A23 effective current prompt", () => {
  const defaultLine = DEFAULT_PROMPTS.evaluator!.split("\n").find((l) => l.length > 40 && !l.includes("{{"))!;

  it("absent live file → the current replay uses DEFAULT_PROMPTS.evaluator; promotion backs up ''", async () => {
    const ctx = await makeCtx();
    fs.rmSync(ctx.paths.promptFile("evaluator"));
    writeCase(ctx, "c1", { expect: "fail" });
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const s = fakeSession(({ cand }) => (cand ? { verdict: "fail", failed: [1] } : { verdict: "pass" }));
    await applyReflection(ctx, { runSessionFn: s.fn, ...fakeRepo().seams });
    const cur = s.calls.find((c) => !c.cand)!;
    expect(cur.req.systemPrompt.length).toBeGreaterThan(100);
    expect(cur.req.systemPrompt).toContain(defaultLine);
    expect(readReport(stamp).decision).toBe("promoted");
    expect(live(ctx)).toBe(`X ${CAND}\n`);
    expect(fs.readFileSync(path.join(stamp, "backup", "evaluator.md"), "utf8")).toBe("");
  });

  it("present live file → the current replay carries its sentinel instead", async () => {
    const ctx = await makeCtx();
    writeCase(ctx, "c1", { expect: "pass" });
    seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const s = fakeSession(() => ({ verdict: "pass" }));
    await applyReflection(ctx, { runSessionFn: s.fn, ...fakeRepo().seams });
    const cur = s.calls.find((c) => !c.cand)!;
    expect(cur.req.systemPrompt).toContain(CUR);
    expect(cur.req.systemPrompt).not.toContain(defaultLine);
  });
});

// ───────────────────────────── A24 unsupported role ─────────────────────────────

describe("A24 unsupported gated role fails closed", () => {
  it("a gated generator is not applied, warned about, and reported unsupported", async () => {
    const ctx = await makeCtx({ roles: ["evaluator", "generator"] });
    const priorGen = live(ctx, "generator");
    writeCase(ctx, "c1", { expect: "pass" });
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n`, generator: "GEN_CAND_SENT\n" });
    const s = fakeSession(() => ({ verdict: "pass" }));
    const { text } = await captured(() => applyReflection(ctx, { runSessionFn: s.fn, ...fakeRepo().seams }));
    expect(live(ctx, "generator")).toBe(priorGen);
    expect(text).toMatch(/gates generator, but only evaluator is replay-supported/);
    expect(readReport(stamp, "generator").decision).toBe("unsupported");
    expect(s.calls.length).toBeGreaterThan(0);
    for (const c of s.calls) {
      expect(c.req.systemPrompt).not.toContain("GEN_CAND_SENT");
      expect(c.req.prompt).not.toContain("GEN_CAND_SENT");
    }
  });

  it("contrast: roles [evaluator] applies the generator candidate as today", async () => {
    const ctx = await makeCtx({ roles: ["evaluator"] });
    writeCase(ctx, "c1", { expect: "pass" });
    seedCandidates(ctx, { evaluator: `X ${CAND}\n`, generator: "GEN_CAND_SENT\n" });
    const s = fakeSession(() => ({ verdict: "pass" }));
    await applyReflection(ctx, { runSessionFn: s.fn, ...fakeRepo().seams });
    expect(live(ctx, "generator")).toBe("GEN_CAND_SENT\n");
  });
});

// ───────────────────────────── A26 pristine state ─────────────────────────────

describe("A26 pristine state per replay (real materializer + remover)", () => {
  it("state written by the current replay is invisible to the candidate replay; both dirs removed; no worktree", async () => {
    const src = initRepo();
    const ref = commit(src, { ".gitignore": ".exercise-state\nnode_modules/\n", "src/a.ts": "A\n" });
    const ctx = await makeCtx({}, src);
    writeCase(ctx, "c1", { expect: "pass", ref });
    seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const seen: { cwd: string; cand: boolean; sawState: boolean; sawCache: boolean; ownWrite?: string }[] = [];
    const s = fakeSession(
      () => ({ verdict: "pass" }),
      ({ req, cand }) => {
        const state = path.join(req.cwd, ".exercise-state");
        const cache = path.join(req.cwd, "node_modules/.cache/x.bin");
        const rec = { cwd: req.cwd, cand, sawState: fs.existsSync(state), sawCache: fs.existsSync(cache) } as (typeof seen)[number];
        if (!cand) {
          fs.writeFileSync(state, "XSENT");
          fs.mkdirSync(path.dirname(cache), { recursive: true });
          fs.writeFileSync(cache, "cache");
          rec.ownWrite = fs.readFileSync(state, "utf8");
        }
        seen.push(rec);
      },
    );
    await applyReflection(ctx, { runSessionFn: s.fn });
    expect(seen).toHaveLength(2);
    const [first, second] = seen as [(typeof seen)[number], (typeof seen)[number]];
    expect(first.cand).toBe(false);
    expect(first.ownWrite).toBe("XSENT");
    expect(second.cand).toBe(true);
    expect(second.cwd).not.toBe(first.cwd);
    expect(second.sawState).toBe(false);
    expect(second.sawCache).toBe(false);
    expect(fs.existsSync(first.cwd)).toBe(false);
    expect(fs.existsSync(second.cwd)).toBe(false);
    expect(git(src, "worktree", "list").split("\n")).toHaveLength(1);
  });
});

// ───────────────────────────── A27 symlink containment ─────────────────────────────

describe("A27 symlink containment (real git, real materializer)", () => {
  const harmful = (src: string) => {
    const goldFile = path.join(src, ".sparra/calibration/gold/x/case.json");
    fs.mkdirSync(path.dirname(goldFile), { recursive: true });
    fs.writeFileSync(goldFile, '{"note":"GSENT"}\n');
    const base = commit(src, { "src/a.ts": "A\n" });
    const refs = {
      "escape-abs": commit(src, { "escape-abs": { link: goldFile } }),
      "escape-rel": commit(src, { "escape-abs": null, "escape-rel": { link: "../../outside.txt" } }),
      "src/dangling": commit(src, { "escape-rel": null, "src/dangling": { link: "missing-target" } }),
    };
    return { base, refs };
  };

  it("the materializer rejects each escaping/dangling link, naming it, and removes the dir", () => {
    const src = initRepo();
    const { refs } = harmful(src);
    for (const [link, ref] of Object.entries(refs)) {
      const outer = mkTmp("sparra-ratchet-sym-");
      fs.writeFileSync(path.join(outer, "outside.txt"), "OSENT\n");
      const dir = path.join(outer, "B", "replay"); // ../../outside.txt from here → <outer>/outside.txt (exists)
      const r = defaultMaterializeReplayRepo(src, ref, dir);
      expect(r.ok, link).toBe(false);
      expect(r.out, link).toContain(link);
      expect(fs.existsSync(dir), link).toBe(false);
    }
  });

  it("through applyReflection each harmful ref aborts the gate with no session", async () => {
    const src = initRepo();
    const { refs } = harmful(src);
    for (const [link, ref] of Object.entries(refs)) {
      const ctx = await makeCtx({}, src);
      fs.rmSync(goldPath(ctx), { recursive: true, force: true });
      fs.rmSync(path.join(ctx.paths.reflect), { recursive: true, force: true });
      const prior = live(ctx);
      writeCase(ctx, "c1", { expect: "pass", ref });
      const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
      const s = fakeSession(() => ({ verdict: "pass" }));
      await expect(applyReflection(ctx, { runSessionFn: s.fn }), link).resolves.toBeUndefined();
      expect(s.calls, link).toHaveLength(0);
      expect(live(ctx), link).toBe(prior);
      const r = readReport(stamp);
      expect(r.decision, link).toBe("aborted");
      expect(r.reason, link).toContain(link);
    }
  });

  it("contrast: an internal relative link is kept and a session runs there", async () => {
    const src = initRepo();
    const ref = commit(src, { "src/a.ts": "ASENT\n", "src/link-in": { link: "a.ts" } });
    const ctx = await makeCtx({}, src);
    writeCase(ctx, "c1", { expect: "pass", ref });
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const seen: { cwd: string; isLink: boolean; text: string }[] = [];
    const s = fakeSession(
      () => ({ verdict: "pass" }),
      ({ req }) => {
        const p = path.join(req.cwd, "src/link-in");
        seen.push({ cwd: req.cwd, isLink: fs.lstatSync(p).isSymbolicLink(), text: fs.readFileSync(p, "utf8") });
      },
    );
    await applyReflection(ctx, { runSessionFn: s.fn });
    expect(seen).toHaveLength(2);
    for (const x of seen) expect(x).toMatchObject({ isLink: true, text: "ASENT\n" });
    expect(readReport(stamp).decision).toBe("promoted");
    // direct: ok:true
    const dir = path.join(mkTmp("sparra-ratchet-sym-ok-"), "r");
    expect(defaultMaterializeReplayRepo(src, ref, dir).ok).toBe(true);
  });
});

// ───────────────────────────── sec-d: gold-case symlinks, hookless replay commit ─────────────────────────────

describe("sec-d — a gold case's case.json / contract.md symlink is rejected and its target never read", () => {
  const SECRET = "GOLD_OUTSIDE_SECRET_5d2e";

  /** An outside dir (sibling of the repo) holding a detectable file. */
  function outsideFile(name: string, content: string): string {
    const f = path.join(mkTmp("sparra-gold-outside-"), name);
    fs.writeFileSync(f, content);
    return f;
  }

  /** Every readFileSync target (realpath'd when it exists), to prove the outside file is never read. */
  function readSpy(): { reads: string[] } {
    const reads: string[] = [];
    const orig = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation(((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof p === "string") {
        try {
          reads.push(fs.realpathSync(p));
        } catch {
          reads.push(p);
        }
      }
      return (orig as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readFileSync);
    return { reads };
  }

  it("case.json symlinked outside → rejected; the outside JSON (a would-be-valid case) is never parsed", async () => {
    const ctx = await makeCtx();
    const outside = outsideFile("case.json", JSON.stringify({ role: "evaluator", contract: "contract.md", ref: sha(1), expect: "pass", note: SECRET }));
    const dir = goldPath(ctx, "linked");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "contract.md"), "# Contract\nCASE:linked\n1. it works\n");
    fs.symlinkSync(outside, path.join(dir, "case.json"));
    writeCase(ctx, "valid", { expect: "pass" });
    const spy = readSpy();
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const s = fakeSession(() => ({ verdict: "pass" }));
    await applyReflection(ctx, { runSessionFn: s.fn, ...fakeRepo().seams });
    const r = readReport(stamp);
    expect(r.cases.map((c) => c.id)).toEqual(["valid"]);
    expect(r.rejected).toEqual([expect.objectContaining({ id: "linked", reason: expect.stringMatching(/case\.json refused: .*symlink/) })]);
    // The spy is live (it saw the valid case's reads) — and never the outside target.
    expect(spy.reads).toContain(fs.realpathSync(path.join(goldPath(ctx, "valid"), "case.json")));
    expect(spy.reads).not.toContain(fs.realpathSync(outside));
    expect(s.calls.every((c) => !c.req.prompt.includes(SECRET) && !c.req.systemPrompt.includes(SECRET))).toBe(true);
  });

  it("contract.md symlinked outside (or via a symlinked subdir) → rejected; no replay prompt carries the outside content", async () => {
    const ctx = await makeCtx();
    const outside = outsideFile("contract.md", `# Contract\nCASE:leak\n${SECRET}\n`);
    const d1 = writeCase(ctx, "leak", { expect: "pass" }, { contract: null });
    fs.symlinkSync(outside, path.join(d1, "contract.md"));
    const d2 = writeCase(ctx, "subleak", { expect: "pass", contract: "sub/contract.md" }, { contract: null });
    fs.symlinkSync(path.dirname(outside), path.join(d2, "sub"));
    writeCase(ctx, "valid", { expect: "pass" });
    const spy = readSpy();
    const stamp = seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    const s = fakeSession(() => ({ verdict: "pass" }));
    await applyReflection(ctx, { runSessionFn: s.fn, ...fakeRepo().seams });
    const r = readReport(stamp);
    expect(r.cases.map((c) => c.id)).toEqual(["valid"]);
    expect(r.rejected.map((x) => x.id).sort()).toEqual(["leak", "subleak"]);
    expect(r.rejected.every((x) => /contract refused/.test(x.reason))).toBe(true);
    expect(spy.reads).toContain(fs.realpathSync(path.join(goldPath(ctx, "valid"), "contract.md")));
    expect(spy.reads).not.toContain(fs.realpathSync(outside));
    expect(s.calls.length).toBeGreaterThan(0);
    expect(s.calls.every((c) => !c.req.prompt.includes(SECRET))).toBe(true);
  });

  it("replayGoldCase re-checks at read time: a contract swapped for an outside symlink after load is refused unread", async () => {
    const ctx = await makeCtx();
    const outside = outsideFile("contract.md", `# Contract\n${SECRET}\n`);
    const dir = writeCase(ctx, "swap", { expect: "pass" });
    fs.rmSync(path.join(dir, "contract.md"));
    fs.symlinkSync(outside, path.join(dir, "contract.md"));
    const goldCase: GoldCase = { id: "swap", dir, role: "evaluator", contractPath: path.join(dir, "contract.md"), ref: sha(1), expect: "pass" };
    const s = fakeSession(() => ({ verdict: "pass" }));
    const out = await replayGoldCase({ ctx, goldCase, template: "T", outDir: mkTmp("sparra-gold-out-"), maxBudgetUsd: 1, seams: { ...fakeRepo().seams, runSessionFn: s.fn } });
    expect(out.error).toMatch(/gold case contract refused: .*symlink/);
    expect(s.calls).toHaveLength(0);
  });
});

describe("sec-d — the replay repo's commit never runs a git hook (global core.hooksPath)", () => {
  it("defaultMaterializeReplayRepo commits through the hookless helper even when ~/.gitconfig sets core.hooksPath", () => {
    const src = mkTmp("sparra-ratchet-hooksrc-");
    git(src, "init", "-q");
    fs.writeFileSync(path.join(src, "a.txt"), "a\n");
    git(src, "add", "-A");
    git(src, "commit", "-q", "-m", "base");
    const ref = git(src, "rev-parse", "HEAD");

    const home = mkTmp("sparra-ratchet-home-");
    const hooks = path.join(home, "hooks");
    const marker = path.join(home, "marker");
    fs.mkdirSync(hooks);
    for (const h of ["pre-commit", "commit-msg", "post-commit", "prepare-commit-msg"]) {
      fs.writeFileSync(path.join(hooks, h), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
    }
    fs.writeFileSync(path.join(home, ".gitconfig"), `[core]\n\thooksPath = ${hooks}\n[user]\n\tname = t\n\temail = t@t\n`);
    const prevHome = process.env.HOME;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = home;
    delete process.env.XDG_CONFIG_HOME;
    try {
      // Contrast: with this HOME a plain commit in a fresh repo DOES run the hook.
      const probe = mkTmp("sparra-ratchet-hookprobe-");
      const env = { ...process.env };
      for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
      spawnSync("git", ["init", "-q"], { cwd: probe, env });
      const plain = spawnSync("git", ["commit", "-q", "--allow-empty", "-m", "x"], { cwd: probe, env, encoding: "utf8" });
      expect(plain.status).not.toBe(0);
      expect(fs.existsSync(marker)).toBe(true);
      fs.rmSync(marker);

      const dir = path.join(mkTmp("sparra-ratchet-hookreplay-"), "r");
      const res = defaultMaterializeReplayRepo(src, ref, dir);
      expect(res).toEqual({ ok: true, out: "" });
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      process.env.HOME = prevHome;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
    }
  });
});

describe("sec-d — reflect --apply's deliberate prompt write still works (it writes, it does not commit)", () => {
  it("in a real git repo the applied prompt is written and no commit is created", async () => {
    const root = mkTmp("sparra-ratchet-applygit-");
    git(root, "init", "-q");
    fs.writeFileSync(path.join(root, "README.md"), "x\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    const head = git(root, "rev-parse", "HEAD");
    const ctx = await makeCtx({}, root);
    seedCandidates(ctx, { evaluator: `X ${CAND}\n` });
    await captured(() => applyReflection(ctx, { skipGate: true, runSessionFn: throwingSession, ...fakeRepo().seams }));
    expect(live(ctx)).toBe(`X ${CAND}\n`);
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
  });
});
