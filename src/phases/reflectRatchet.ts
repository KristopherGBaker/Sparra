/**
 * Prompt ratchet: a regression gate on `sparra reflect --apply`.
 *
 * When `reflect.ratchet.enabled` is on, each gated role's candidate prompt AND the current effective
 * prompt are replayed over a committed gold set (`calibration/gold/<case-id>/` under the project's
 * Sparra dir: a `case.json` naming the role, contract, artifact ref, and known outcome). The candidate
 * is promoted only if it gets no case wrong that the current prompt gets right AND is correct on at
 * least as many cases. Everything fails CLOSED for promotion: zero cases, the cost cap, a session
 * error/limit, or a replay-repo materialization/containment failure all leave the live prompt as-is.
 *
 * Each replay runs in its own throwaway STANDALONE repo (`git archive <ref>` → sanitized → `git init` +
 * one commit): no shared object store, no history, no link back to the source repo, the gold set and
 * every `HOLDOUT.md` deleted, and no symlink resolving outside it. Only `evaluator` is replay-supported.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import type { Ctx } from "../context.ts";
import { defaultConfig, type ReflectRatchetConfig } from "../config.ts";
import { evaluateItem } from "../build/evaluate.ts";
import { assertionKey, normalizeAssertionId } from "../build/assertionId.ts";
import type { WorkItem } from "../build/types.ts";
import { loadPrompt } from "../prompts.ts";
import { runSession, type RunResult, type RunSessionParams } from "../sdk/session.ts";
import { ensureDir, writeText } from "../util/io.ts";
import { color, detail, info, ok, warn } from "../util/log.ts";

/** The only role the gate can replay today; other gated roles fail closed as `unsupported`. */
export const REPLAY_SUPPORTED_ROLE = "evaluator";

/** Gold case ids: a plain name — no `/`, no `..`, no leading dot. */
const CASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHA_RE = /^[0-9a-f]{40}$/;
/** Where the gold set lives, relative to a repo root (deleted from every replay repo). */
const GOLD_REL = path.join(".sparra", "calibration", "gold");

/** The neutral work item every replay grades (no case id, no expected outcome). */
const REPLAY_ITEM: WorkItem = {
  id: "replay",
  title: "Gold replay",
  summary: "",
  dependsOn: [],
  rationale: "",
} as WorkItem;

export type GoldExpect = "pass" | "fail";

export interface GoldCase {
  id: string;
  dir: string;
  role: string;
  contractPath: string;
  /** The resolved 40-hex commit sha of the artifact. */
  ref: string;
  expect: GoldExpect;
  failed?: string[];
}

export interface GoldIssue {
  id: string;
  reason: string;
}

export interface GoldLoad {
  cases: GoldCase[];
  malformed: GoldIssue[];
  rejected: GoldIssue[];
}

export interface MaterializeResult {
  ok: boolean;
  out: string;
}

/** Injectable seams (tests); production leaves all unset. */
export interface RatchetSeams {
  runSessionFn?: (p: RunSessionParams) => Promise<RunResult>;
  /** Build a sanitized standalone replay repo of `ref` (from repo `src`) in `dir`. */
  materializeReplayRepo?: (src: string, ref: string, dir: string) => MaterializeResult | Promise<MaterializeResult>;
  /** Remove a replay repo dir (always called in `finally`). */
  removeReplayRepo?: (dir: string) => void | Promise<void>;
  /** Resolve a commit-ish in `root` to its full sha, or null. */
  resolveRef?: (root: string, ref: string) => string | null;
  /** List every path in `sha`'s tree, or null when it can't be listed. */
  listRefTree?: (root: string, sha: string) => string[] | null;
}

// ───────────────────────────── git + fs helpers ─────────────────────────────

/** The parent env minus every `GIT_*` override, so a replay git never targets another repo. */
function cleanGitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  return { ...env, ...extra };
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = cleanGitEnv()): SpawnSyncReturns<string> {
  return spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
}

function within(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

const isHoldoutName = (p: string): boolean => path.basename(p).toLowerCase() === "holdout.md";

/** Every entry under `dir` (lstat — links are never followed), excluding `.git` at the top. */
function walkEntries(dir: string, visit: (abs: string, entry: fs.Dirent) => void): void {
  const step = (d: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const abs = path.join(d, e.name);
      if (d === dir && e.name === ".git") continue;
      visit(abs, e);
      if (e.isDirectory() && !e.isSymbolicLink()) step(abs);
    }
  };
  step(dir);
}

function holdoutPaths(dir: string): string[] {
  const out: string[] = [];
  walkEntries(dir, (abs) => {
    if (isHoldoutName(abs)) out.push(abs);
  });
  return out;
}

/** The first symlink under `dir` that does not resolve to a path inside `dir` (dangling counts). */
export function escapingSymlink(dir: string): string | null {
  const rootReal = fs.realpathSync(dir);
  let bad: string | null = null;
  walkEntries(dir, (abs, e) => {
    if (bad || !e.isSymbolicLink()) return;
    let real: string;
    try {
      real = fs.realpathSync(abs);
    } catch {
      bad = abs;
      return;
    }
    if (!within(real, rootReal)) bad = abs;
  });
  return bad;
}

/** Why a materialized replay dir is not sanitized ("" when it is): the gold set or a holdout file. */
function sanitizationProblem(dir: string): string {
  if (fs.existsSync(path.join(dir, GOLD_REL))) return `replay repo still contains ${GOLD_REL}`;
  const holdouts = holdoutPaths(dir);
  if (holdouts.length) return `replay repo still contains ${path.relative(dir, holdouts[0]!)}`;
  return "";
}

/** Resolve `ref` in `root` to a full 40-hex commit sha (null when it does not resolve). */
export function defaultResolveRef(root: string, ref: string): string | null {
  if (!ref || ref.startsWith("-")) return null;
  const r = git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  const sha = r.status === 0 ? r.stdout.trim() : "";
  return SHA_RE.test(sha) ? sha : null;
}

/** Every path in `sha`'s tree (`git ls-tree -r --name-only`), or null when it can't be listed. */
export function defaultListRefTree(root: string, sha: string): string[] | null {
  const r = git(root, ["ls-tree", "-r", "-z", "--name-only", sha]);
  if (r.status !== 0) return null;
  return r.stdout.split("\0").filter(Boolean);
}

export function defaultRemoveReplayRepo(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** Fixed identity + date so the replay commit carries nothing machine- or source-specific. */
const REPLAY_COMMIT_ENV = {
  GIT_AUTHOR_NAME: "sparra-replay",
  GIT_AUTHOR_EMAIL: "replay@sparra.invalid",
  GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "sparra-replay",
  GIT_COMMITTER_EMAIL: "replay@sparra.invalid",
  GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
};

/**
 * Production replay-repo materializer. Extracts `git archive <ref>` of `src` into `dir`, deletes the
 * gold set and every `holdout.md` (case-insensitive), rejects any symlink that does not resolve inside
 * `dir`, then `git init`s ONE commit of the sanitized tree — no remote, no alternates, no commondir,
 * no history. Any failure removes `dir` and returns `{ ok: false }` naming the cause.
 */
export function defaultMaterializeReplayRepo(src: string, ref: string, dir: string): MaterializeResult {
  const fail = (out: string): MaterializeResult => {
    fs.rmSync(dir, { recursive: true, force: true });
    return { ok: false, out };
  };
  if (!ref || ref.startsWith("-")) return fail(`invalid ref ${JSON.stringify(ref)}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tarFile = path.join(os.tmpdir(), `sparra-replay-${randomUUID().slice(0, 8)}.tar`);
    try {
      const a = git(src, ["archive", "--format=tar", "-o", tarFile, ref]);
      if (a.status !== 0) return fail(`git archive ${ref} failed: ${(a.stderr || "").trim()}`);
      const t = spawnSync("tar", ["-xf", tarFile, "-C", dir], { encoding: "utf8" });
      if (t.status !== 0) return fail(`extracting ${ref} failed: ${(t.stderr || "").trim()}`);
    } finally {
      fs.rmSync(tarFile, { force: true });
    }

    fs.rmSync(path.join(dir, GOLD_REL), { recursive: true, force: true });
    for (const p of holdoutPaths(dir)) fs.rmSync(p, { recursive: true, force: true });

    const escaping = escapingSymlink(dir);
    if (escaping) return fail(`symlink ${path.relative(dir, escaping)} does not resolve inside the replay repo — refusing to replay`);

    const env = cleanGitEnv(REPLAY_COMMIT_ENV);
    const steps: string[][] = [
      ["init", "-q", "--template="],
      ["add", "-A", "-f"],
      ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "--allow-empty", "-m", "sparra prompt-ratchet replay"],
    ];
    for (const args of steps) {
      const r = git(dir, args, env);
      if (r.status !== 0) return fail(`git ${args.find((a) => !a.startsWith("-") && !a.includes("=")) ?? args[0]} failed: ${(r.stderr || "").trim()}`);
    }
    return { ok: true, out: "" };
  } catch (e) {
    return fail(`materializing ${ref} threw: ${(e as Error).message}`);
  }
}

// ───────────────────────────── config ─────────────────────────────

/** Sanitize a possibly-hand-edited `reflect.ratchet` block: bad values → defaults, ONE `warn`. Never throws. */
export function normalizeRatchetConfig(cfg: Partial<ReflectRatchetConfig> | null | undefined): ReflectRatchetConfig {
  const def = defaultConfig().reflect.ratchet;
  const out: ReflectRatchetConfig = { ...def, roles: [...def.roles] };
  const src = (cfg && typeof cfg === "object" ? cfg : {}) as Record<string, unknown>;
  const bad: string[] = [];
  if (src.enabled !== undefined) {
    if (typeof src.enabled === "boolean") out.enabled = src.enabled;
    else bad.push("enabled");
  }
  if (src.roles !== undefined) {
    if (Array.isArray(src.roles) && src.roles.every((r) => typeof r === "string" && r.trim())) out.roles = src.roles.map((r) => (r as string).trim());
    else bad.push("roles");
  }
  if (src.maxBudgetUsd !== undefined) {
    if (typeof src.maxBudgetUsd === "number" && Number.isFinite(src.maxBudgetUsd) && src.maxBudgetUsd > 0) out.maxBudgetUsd = src.maxBudgetUsd;
    else bad.push("maxBudgetUsd");
  }
  if (src.maxCases !== undefined) {
    if (typeof src.maxCases === "number" && Number.isInteger(src.maxCases) && src.maxCases >= 1) out.maxCases = src.maxCases;
    else bad.push("maxCases");
  }
  if (bad.length > 0) warn(`reflect.ratchet: invalid ${bad.join(", ")} — using defaults for ${bad.length === 1 ? "it" : "them"}.`);
  return out;
}

// ───────────────────────────── gold set ─────────────────────────────

export function goldDir(ctx: Ctx): string {
  return path.join(ctx.paths.calibration, "gold");
}

/**
 * Load + validate every gold case for the given gated roles. Malformed cases (bad JSON, a missing or
 * invalid field, a role that isn't gated, a missing contract, an unresolvable ref) and holdout-bearing
 * ones (a `HOLDOUT.md` in the case dir, a `holdout` key, or a `holdout.md` anywhere in the ref's tree)
 * are reported and skipped — never thrown. Valid cases come back sorted by id.
 */
export function loadGoldCases(ctx: Ctx, gatedRoles: readonly string[], seams: RatchetSeams = {}): GoldLoad {
  const resolveRef = seams.resolveRef ?? defaultResolveRef;
  const listTree = seams.listRefTree ?? defaultListRefTree;
  const out: GoldLoad = { cases: [], malformed: [], rejected: [] };
  let names: string[];
  try {
    names = fs
      .readdirSync(goldDir(ctx), { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
  } catch {
    return out;
  }
  for (const id of names) {
    const malformed = (reason: string) => out.malformed.push({ id, reason });
    const rejected = (reason: string) => out.rejected.push({ id, reason });
    if (!CASE_ID_RE.test(id)) {
      malformed("invalid case id");
      continue;
    }
    const dir = path.join(goldDir(ctx), id);
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      /* unreadable → reported below as missing case.json */
    }
    if (entries.some(isHoldoutName)) {
      rejected("case dir contains a HOLDOUT.md (gold cases may not carry a holdout)");
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(dir, "case.json"), "utf8"));
    } catch (e) {
      malformed(`case.json unreadable or not JSON (${(e as Error).message.split("\n")[0]})`);
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      malformed("case.json is not an object");
      continue;
    }
    const c = raw as Record<string, unknown>;
    if ("holdout" in c) {
      rejected("case.json carries a holdout (gold cases may not carry a holdout)");
      continue;
    }
    if (typeof c.role !== "string" || !gatedRoles.includes(c.role)) {
      malformed(`role ${JSON.stringify(c.role)} is not a gated role (${gatedRoles.join(", ")})`);
      continue;
    }
    if (c.expect !== "pass" && c.expect !== "fail") {
      malformed(`expect must be "pass" or "fail" (got ${JSON.stringify(c.expect)})`);
      continue;
    }
    let failed: string[] | undefined;
    if (c.failed !== undefined) {
      if (!Array.isArray(c.failed) || !c.failed.every((x) => (typeof x === "string" && x.trim()) || typeof x === "number")) {
        malformed("failed must be an array of assertion ids");
        continue;
      }
      if (c.expect === "pass" && c.failed.length) {
        malformed("failed ids given for an expect: pass case");
        continue;
      }
      failed = c.failed.map((x) => String(x).trim());
    }
    if (typeof c.contract !== "string" || !c.contract || path.isAbsolute(c.contract) || !within(path.resolve(dir, c.contract), dir)) {
      malformed("contract must name a file inside the case dir");
      continue;
    }
    const contractPath = path.resolve(dir, c.contract);
    if (!fs.existsSync(contractPath) || !fs.statSync(contractPath).isFile()) {
      malformed(`contract file ${c.contract} is missing`);
      continue;
    }
    if (typeof c.ref !== "string" || !SHA_RE.test(c.ref)) {
      malformed("ref must be a 40-hex commit sha");
      continue;
    }
    if (resolveRef(ctx.root, c.ref) !== c.ref) {
      malformed(`ref ${c.ref} does not resolve in this repo`);
      continue;
    }
    const tree = listTree(ctx.root, c.ref);
    if (!tree) {
      malformed(`could not list the tree of ref ${c.ref}`);
      continue;
    }
    const holdoutInTree = tree.find(isHoldoutName);
    if (holdoutInTree) {
      rejected(`ref ${c.ref.slice(0, 12)} contains ${holdoutInTree} (gold cases may not carry a holdout)`);
      continue;
    }
    out.cases.push({ id, dir, role: c.role, contractPath, ref: c.ref, expect: c.expect, ...(failed ? { failed } : {}) });
  }
  return out;
}

/** Parse `--failed 2,4` into trimmed, non-empty ids. Throws on an empty list. */
function parseFailedIds(raw: string): string[] {
  const ids = raw.split(",").map((s) => s.trim());
  if (!ids.length || ids.some((s) => !s)) throw new Error(`--failed needs comma-separated assertion ids (e.g. --failed 2,4)`);
  return ids;
}

/**
 * `sparra reflect --gold-add <case-id> --contract <path> --ref <commit-ish> --expect pass|fail
 * [--failed <id,id>]`: capture one gold case. Zero-spend (no model session, ever). Every check runs
 * BEFORE any write; on success writes `case.json` (ref = the resolved full sha) + a copy of the contract.
 */
export async function addGoldCase(
  ctx: Ctx,
  opts: { id: string; contract: string; ref: string; expect: string; failed?: string },
  seams: RatchetSeams = {},
): Promise<string> {
  const resolveRef = seams.resolveRef ?? defaultResolveRef;
  const listTree = seams.listRefTree ?? defaultListRefTree;
  const { id } = opts;
  if (!CASE_ID_RE.test(id)) throw new Error(`invalid gold case id ${JSON.stringify(id)} (letters, digits, '.', '_', '-'; no '/' or '..')`);
  const dir = path.join(goldDir(ctx), id);
  if (fs.existsSync(dir)) throw new Error(`gold case ${id} already exists (${path.relative(ctx.root, dir)}) — pick another id`);
  if (opts.expect !== "pass" && opts.expect !== "fail") throw new Error(`--expect must be pass or fail (got ${JSON.stringify(opts.expect)})`);
  const failed = opts.failed !== undefined ? parseFailedIds(opts.failed) : undefined;
  if (failed && opts.expect === "pass") throw new Error("--failed is only valid with --expect fail");
  const contractSrc = path.resolve(ctx.root, opts.contract);
  if (!fs.existsSync(contractSrc) || !fs.statSync(contractSrc).isFile()) throw new Error(`--contract ${opts.contract} does not exist`);
  const sha = resolveRef(ctx.root, opts.ref);
  if (!sha) throw new Error(`--ref ${opts.ref} does not resolve to a commit in this repo`);
  const holdoutInTree = (listTree(ctx.root, sha) ?? []).find(isHoldoutName);
  if (holdoutInTree) throw new Error(`--ref ${opts.ref} contains ${holdoutInTree} — gold cases may not carry a holdout`);

  const contract = fs.readFileSync(contractSrc);
  await ensureDir(dir);
  fs.writeFileSync(path.join(dir, "contract.md"), contract);
  const caseJson = { role: REPLAY_SUPPORTED_ROLE, contract: "contract.md", ref: sha, expect: opts.expect, ...(failed ? { failed } : {}) };
  await writeText(path.join(dir, "case.json"), JSON.stringify(caseJson, null, 2) + "\n");
  ok(`gold case ${id} → ${path.relative(ctx.root, dir)} (ref ${sha.slice(0, 12)}, expect ${opts.expect}${failed ? `, failed ${failed.join(",")}` : ""})`);
  return dir;
}

// ───────────────────────────── flag validation ─────────────────────────────

/** Flags `--gold-add` accepts (`root` is the global CLI flag). */
const GOLD_ADD_FLAGS = new Set(["gold-add", "contract", "ref", "expect", "failed", "root"]);
const GOLD_ONLY_FLAGS = ["contract", "ref", "expect", "failed"] as const;

/**
 * Validate the ratchet's reflect flags against the RAW parsed flag record. `--gold-add` is a closed
 * mode (every other key — including unknown ones — is rejected); its companions are invalid without
 * it; `--skip-gate` needs `--apply`. Other reflect modes keep their existing tolerance. Throws.
 */
export function validateReflectModeFlags(flags: Record<string, unknown>): void {
  const has = (k: string) => flags[k] !== undefined;
  if (has("gold-add")) {
    const extra = Object.keys(flags).filter((k) => !GOLD_ADD_FLAGS.has(k));
    if (extra.length) throw new Error(`--gold-add takes only --contract, --ref, --expect and --failed (got ${extra.map((k) => `--${k}`).join(", ")})`);
    for (const k of ["gold-add", "contract", "ref", "expect"]) {
      if (typeof flags[k] !== "string" || !(flags[k] as string).trim()) throw new Error(`--gold-add requires --${k === "gold-add" ? "gold-add <case-id>" : `${k} <value>`}`);
    }
    if (has("failed") && typeof flags.failed !== "string") throw new Error("--failed requires comma-separated assertion ids (e.g. --failed 2,4)");
  } else {
    const stray = GOLD_ONLY_FLAGS.filter(has);
    if (stray.length) throw new Error(`${stray.map((k) => `--${k}`).join(", ")} ${stray.length === 1 ? "is" : "are"} only valid with --gold-add`);
  }
  if (has("skip-gate") && !flags.apply) throw new Error("--skip-gate is only valid with --apply");
}

// ───────────────────────────── replay ─────────────────────────────

export interface ReplayVerdict {
  verdict: "pass" | "fail";
  failed: string[];
}

export interface ReplayOutcome {
  result?: ReplayVerdict;
  error?: string;
  /** True when the error was the cost cap (a session hit its budget). */
  budgetHit?: boolean;
  costUsd: number;
}

/** Is a replayed verdict correct for the case? Verdict must match; known failing ids must be among the failed. */
export function isCaseCorrect(goldCase: Pick<GoldCase, "expect" | "failed">, result: ReplayVerdict): boolean {
  if (result.verdict !== goldCase.expect) return false;
  if (!goldCase.failed?.length) return true;
  const failed = new Set(result.failed.map((id) => assertionKey(normalizeAssertionId(id))));
  return goldCase.failed.every((id) => failed.has(assertionKey(normalizeAssertionId(id))));
}

/**
 * Replay ONE gold case with ONE evaluator template in its own fresh replay repo: create a temp dir
 * under `os.tmpdir()`, materialize the case's ref into it, re-check it is sanitized, grade it through
 * `evaluateItem({ replay })`, and ALWAYS remove the dir. Never throws — failures come back as `error`.
 */
export async function replayGoldCase(args: {
  ctx: Ctx;
  goldCase: GoldCase;
  template: string;
  outDir: string;
  maxBudgetUsd: number;
  seams?: RatchetSeams;
}): Promise<ReplayOutcome> {
  const { ctx, goldCase, template, outDir, maxBudgetUsd } = args;
  const seams = args.seams ?? {};
  const materialize = seams.materializeReplayRepo ?? defaultMaterializeReplayRepo;
  const remove = seams.removeReplayRepo ?? defaultRemoveReplayRepo;
  const run = seams.runSessionFn ?? runSession;
  const results: RunResult[] = [];
  let dir: string | undefined;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-replay-"));
    let mat: MaterializeResult;
    try {
      mat = await materialize(ctx.root, goldCase.ref, dir);
    } catch (e) {
      return { error: `replay repo materialization threw: ${(e as Error).message}`, costUsd: 0 };
    }
    if (!mat.ok) return { error: `replay repo materialization failed: ${mat.out}`, costUsd: 0 };
    const problem = sanitizationProblem(dir);
    if (problem) return { error: `replay repo not sanitized: ${problem}`, costUsd: 0 };

    const contractText = fs.readFileSync(goldCase.contractPath, "utf8");
    const recording = async (p: RunSessionParams): Promise<RunResult> => {
      const r = await run(p);
      results.push(r);
      return r;
    };
    let output;
    try {
      output = await evaluateItem({
        ctx,
        item: REPLAY_ITEM,
        contractText,
        workspaceDir: dir,
        round: 1,
        traceDir: path.join(outDir, "trace"),
        traceSeq: 1,
        maxBudgetUsd,
        role: ctx.config.roles.evaluator,
        runSessionFn: recording,
        replay: { template, outDir, cwd: dir },
      });
    } catch (e) {
      const costUsd = results.reduce((s, r) => s + (Number.isFinite(r.costUsd) ? r.costUsd : 0), 0);
      return { error: `replay session threw: ${(e as Error).message}`, costUsd };
    }
    const costUsd = output.costUsd;
    const bad = results.find((r) => !r.ok || r.limitHit || r.emptyCompletion || r.hitBudget);
    if (bad || output.limitHit) {
      const why = bad?.hitBudget
        ? "session hit its budget"
        : (bad?.limitHit ?? output.limitHit)
          ? `provider limit (${(bad?.limitHit ?? output.limitHit)!.kind})`
          : bad?.emptyCompletion
            ? "empty completion"
            : `session error (${bad?.subtype ?? "unknown"}${bad?.errors.length ? `: ${bad.errors[0]}` : ""})`;
      return { error: why, budgetHit: !!bad?.hitBudget, costUsd };
    }
    const failed = output.verdict.assertions.filter((a) => a.pass === false).map((a) => assertionKey(a.id));
    return { result: { verdict: output.verdict.verdict, failed }, costUsd };
  } catch (e) {
    return { error: `replay failed: ${(e as Error).message}`, costUsd: 0 };
  } finally {
    if (dir) {
      try {
        await remove(dir);
      } catch (e) {
        warn(`prompt ratchet: could not remove replay repo ${dir}: ${(e as Error).message}`);
      }
    }
  }
}

// ───────────────────────────── the gate ─────────────────────────────

export type RatchetDecision = "promoted" | "rejected" | "refused" | "aborted" | "unsupported" | "skipped-gate";

export interface RatchetCaseRecord {
  id: string;
  expected: { verdict: GoldExpect; failed?: string[] };
  current: ReplayVerdict | { error: string } | null;
  candidate: ReplayVerdict | { error: string } | null;
  currentCorrect: boolean | null;
  candidateCorrect: boolean | null;
}

export interface RatchetReport {
  role: string;
  decision: RatchetDecision;
  reason: string;
  costUsd: number;
  maxBudgetUsd: number;
  totals: { cases: number; currentCorrect: number; candidateCorrect: number };
  cases: RatchetCaseRecord[];
  skipped: GoldIssue[];
  malformed: GoldIssue[];
  rejected: GoldIssue[];
}

/** Shared cost ledger for ONE gate run (the cap spans every replay session of every role). */
interface Spend {
  spent: number;
  cap: number;
}

async function gateRole(
  ctx: Ctx,
  role: string,
  candidate: string,
  load: GoldLoad,
  cfg: ReflectRatchetConfig,
  spend: Spend,
  stampDir: string,
  seams: RatchetSeams,
): Promise<RatchetReport> {
  const all = load.cases.filter((c) => c.role === role);
  const cases = all.slice(0, cfg.maxCases);
  const report: RatchetReport = {
    role,
    decision: "aborted",
    reason: "",
    costUsd: 0,
    maxBudgetUsd: cfg.maxBudgetUsd,
    totals: { cases: 0, currentCorrect: 0, candidateCorrect: 0 },
    cases: [],
    skipped: all.slice(cfg.maxCases).map((c) => ({ id: c.id, reason: `over maxCases (${cfg.maxCases})` })),
    malformed: load.malformed,
    rejected: load.rejected,
  };
  if (cases.length === 0) {
    report.decision = "refused";
    report.reason =
      `no valid gold cases for ${role} — add some with \`sparra reflect --gold-add <case-id> --contract <path> --ref <commit-ish> --expect pass|fail\`` +
      ` (or bypass with \`sparra reflect --apply --skip-gate\`)`;
    return report;
  }
  // The baseline is the EFFECTIVE live prompt: the disk file, else the built-in default.
  const current = await loadPrompt(ctx.paths, role);
  const abort = (reason: string) => {
    report.decision = "aborted";
    report.reason = reason;
    return report;
  };
  const budgetReason = () => `replay budget cap $${spend.cap.toFixed(2)} reached ($${spend.spent.toFixed(2)} spent) — nothing promoted`;

  for (const gc of cases) {
    const rec: RatchetCaseRecord = {
      id: gc.id,
      expected: { verdict: gc.expect, ...(gc.failed ? { failed: gc.failed } : {}) },
      current: null,
      candidate: null,
      currentCorrect: null,
      candidateCorrect: null,
    };
    report.cases.push(rec);
    for (const label of ["current", "candidate"] as const) {
      if (spend.spent >= spend.cap) return abort(budgetReason());
      const outcome = await replayGoldCase({
        ctx,
        goldCase: gc,
        template: label === "current" ? current : candidate,
        outDir: path.join(stampDir, "ratchet", role, gc.id, label),
        maxBudgetUsd: spend.cap - spend.spent,
        seams,
      });
      spend.spent += outcome.costUsd;
      report.costUsd += outcome.costUsd;
      if (outcome.error) {
        rec[label] = { error: outcome.error };
        return abort(outcome.budgetHit ? budgetReason() : `case ${gc.id} (${label} prompt): ${outcome.error} — nothing promoted`);
      }
      const correct = isCaseCorrect(gc, outcome.result!);
      rec[label] = outcome.result!;
      if (label === "current") rec.currentCorrect = correct;
      else rec.candidateCorrect = correct;
      if (spend.spent >= spend.cap) return abort(budgetReason());
    }
    report.totals.cases++;
    if (rec.currentCorrect) report.totals.currentCorrect++;
    if (rec.candidateCorrect) report.totals.candidateCorrect++;
  }

  const regressed = report.cases.filter((c) => c.currentCorrect && !c.candidateCorrect).map((c) => c.id);
  const { currentCorrect: cur, candidateCorrect: cand } = report.totals;
  if (regressed.length) {
    report.decision = "rejected";
    report.reason = `candidate regresses case(s) the current prompt gets right: ${regressed.join(", ")}`;
  } else if (cand < cur) {
    report.decision = "rejected";
    report.reason = `candidate is correct on fewer cases (${cand}/${report.totals.cases}) than the current prompt (${cur}/${report.totals.cases})`;
  } else {
    report.decision = "promoted";
    report.reason = `candidate correct on ${cand}/${report.totals.cases} (current ${cur}/${report.totals.cases}) with no regressed case`;
  }
  return report;
}

async function writeReport(stampDir: string, report: RatchetReport): Promise<string> {
  const file = path.join(stampDir, "ratchet", `${report.role}.json`);
  await writeText(file, JSON.stringify(report, null, 2) + "\n");
  return file;
}

function summarize(ctx: Ctx, report: RatchetReport, file: string): void {
  const t = report.totals;
  const line =
    `ratchet · ${report.role}: ${report.decision.toUpperCase()} — current ${t.currentCorrect}/${t.cases}, candidate ${t.candidateCorrect}/${t.cases}, ` +
    `$${report.costUsd.toFixed(2)} (${path.relative(ctx.root, file)})`;
  if (report.decision === "promoted" || report.decision === "skipped-gate") ok(line);
  else warn(line);
  if (report.reason) detail(report.reason);
}

/**
 * Run the ratchet over the candidates of ONE `reflect --apply`. Returns the roles whose candidate may
 * be written (non-gated roles, promoted roles, and — with `skipGate` — every gated role). Writes a
 * report per gated role under `<stamp>/ratchet/`. Never throws: an unexpected failure aborts that role.
 */
export async function gateCandidates(
  ctx: Ctx,
  args: {
    stampDir: string;
    candidates: { role: string; text: string }[];
    cfg: ReflectRatchetConfig;
    skipGate?: boolean;
    seams?: RatchetSeams;
  },
): Promise<Set<string>> {
  const { stampDir, cfg } = args;
  const seams = args.seams ?? {};
  const allowed = new Set<string>();
  const spend: Spend = { spent: 0, cap: cfg.maxBudgetUsd };
  let load: GoldLoad | undefined;
  const empty = (role: string, decision: RatchetDecision, reason: string): RatchetReport => ({
    role,
    decision,
    reason,
    costUsd: 0,
    maxBudgetUsd: cfg.maxBudgetUsd,
    totals: { cases: 0, currentCorrect: 0, candidateCorrect: 0 },
    cases: [],
    skipped: [],
    malformed: load?.malformed ?? [],
    rejected: load?.rejected ?? [],
  });

  for (const { role, text } of args.candidates) {
    if (!cfg.roles.includes(role)) {
      allowed.add(role);
      continue;
    }
    let report: RatchetReport;
    if (args.skipGate) {
      warn(`⚠ --skip-gate: the prompt-ratchet gate was SKIPPED — applying the ${role} candidate WITHOUT replaying it over the gold set.`);
      report = empty(role, "skipped-gate", "--skip-gate: applied without replay");
      allowed.add(role);
    } else if (role !== REPLAY_SUPPORTED_ROLE) {
      warn(`reflect.ratchet gates ${role}, but only ${REPLAY_SUPPORTED_ROLE} is replay-supported — the ${role} candidate is NOT applied (pass --skip-gate to apply it anyway).`);
      report = empty(role, "unsupported", `only ${REPLAY_SUPPORTED_ROLE} is replay-supported; ${role} candidate not applied`);
    } else {
      try {
        load ??= loadGoldCases(ctx, cfg.roles, seams);
        for (const m of load.malformed) warn(`gold case ${m.id} skipped (malformed): ${m.reason}`);
        for (const r of load.rejected) warn(`gold case ${r.id} rejected: ${r.reason}`);
        report = await gateRole(ctx, role, text, load, cfg, spend, stampDir, seams);
      } catch (e) {
        report = empty(role, "aborted", `gate failed: ${(e as Error).message} — nothing promoted`);
      }
      if (report.decision === "promoted") allowed.add(role);
      else if (report.decision === "refused") warn(`${role} candidate NOT promoted: ${report.reason}`);
      else info(`${role} candidate ${color.bold("not promoted")} — the live prompt is unchanged.`);
    }
    const file = await writeReport(stampDir, report);
    summarize(ctx, report, file);
  }
  return allowed;
}
