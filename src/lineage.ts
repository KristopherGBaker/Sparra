import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { renderAttemptLine, ATTEMPT_LEDGER_BASENAME, type AttemptLedgerRecord } from "./build/attemptLedger.ts";
import { defaultUnitWorktreeDir } from "./build/unitWorktree.ts";
import { revParse } from "./util/git.ts";
import { readBytesSync, readTextSync } from "./util/io.ts";

/**
 * `src/lineage.ts` — the ZERO-SPEND, READ-ONLY lineage join behind `sparra trace <target>`.
 *
 * Every piece of "why does this commit exist and what did it cost?" is already on disk (the commit
 * trailer, the per-round attempt ledger, the contract, the stop report, `state.json` / a conduct
 * `run.json`, the role-run `sessions.jsonl` sidecars); this module JOINS them for ONE build item or
 * conduct unit. It never writes anything and never launches a model.
 *
 * PROVABLE LINKAGE: a piece is reported only when it can be proven to belong to the requested run.
 * Run-scoped artifacts (ledger, `reports/<run>/`, a conduct `run.json` and its unit dir, trailer
 * commits) always can. Build CYCLE-GLOBAL artifacts (`workitems/items.json`, `contracts/<id>.contract.md`,
 * `frozen/PLAN.frozen.md`, `state.json` item fields) are attributed ONLY when the requested run is the
 * current `state.json build.runId` — an id reused by a later cycle never lends its newer metadata to an
 * older run. Anything unprovable is `null` and named in `missing`; nothing is invented.
 *
 * HOLDOUT WALL: the report is a typed allowlist projection — paths, ids, numbers, enums and the
 * (already-redacted) ledger `reason`. Verdict / contract / brief / trace / stop-report / holdout BODIES
 * are never read, except the contract's bytes, which are only HASHED (never retained or printed).
 *
 * CONTRACT HASH: `contract sha256:<12 hex>` — the first 12 lowercase hex chars of SHA-256 over the
 * contract file's RAW BYTES (never a decoded string, so a non-UTF-8 contract hashes stably). Build + conduct commit trailers carry it (see `contractTrailerSegment`),
 * and `trace` recomputes it from the on-disk contract to tell whether the contract changed since.
 */

// ── contract hash + trailer grammar ─────────────────────────────────────────────────────────────

/** Hex chars of the SHA-256 kept in a trailer (short, still collision-safe for one repo's contracts). */
export const CONTRACT_HASH_LEN = 12;

/** The short contract-content hash: first {@link CONTRACT_HASH_LEN} lowercase hex of SHA-256(content). */
export function contractHashOf(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex").slice(0, CONTRACT_HASH_LEN);
}

/** Reads a contract's raw bytes (a string is hashed as its UTF-8 bytes), or null when unreadable — the
 *  seam commit paths inject in tests. */
export type ReadContract = (file: string) => string | Uint8Array | null;

/** The trailer segment ` · contract sha256:<hash>` for `file`, or "" when there is no path or the
 *  contract can't be read (an unreadable contract never gets an invented hash). */
export function contractTrailerSegment(file: string | undefined, read: ReadContract = readBytesSync): string {
  if (!file) return "";
  const bytes = read(file);
  return bytes === null ? "" : ` · contract sha256:${contractHashOf(bytes)}`;
}

/** Matches any Sparra provenance trailer line (build or conduct, any id). */
const TRAILER_LINE_RE = /^\s*Sparra-(?:Item|Unit):/;

/** Remove every Sparra provenance trailer line from an (agent-authored) message so the harness can
 *  append exactly one, enriched trailer. */
export function stripSparraTrailers(message: string): string {
  return message
    .split("\n")
    .filter((l) => !TRAILER_LINE_RE.test(l))
    .join("\n")
    .trim();
}

/** A parsed provenance trailer. `hashAtCommit` is null for an older, hashless trailer. */
export interface SparraTrailer {
  kind: "build-item" | "conduct-unit";
  id: string;
  runId: string;
  score?: number;
  hashAtCommit: string | null;
}

const TRAILER_RE = /^\s*Sparra-(Item|Unit):\s*(\S+)\s+·\s+(build|conduct)\s+(\S+)((?:\s+·\s+.*)?)\s*$/;

/**
 * Parse the LAST Sparra provenance trailer in a commit message:
 *   `Sparra-Item: <id> · build <runId>[ · contract sha256:<hex>]`
 *   `Sparra-Unit: <id> · conduct <runId>[ · score N][ · contract sha256:<hex>]`
 * Old trailers (no `contract` segment) parse with `hashAtCommit: null`. Returns null when the message
 * carries no well-formed trailer (or a build/conduct kind mismatch).
 */
export function parseSparraTrailer(message: string): SparraTrailer | null {
  const lines = message.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = TRAILER_RE.exec(lines[i]!);
    if (!m) continue;
    const [, label, id, loop, runId, rest] = m;
    if ((label === "Item") !== (loop === "build")) continue;
    const out: SparraTrailer = {
      kind: label === "Item" ? "build-item" : "conduct-unit",
      id: id!,
      runId: runId!,
      hashAtCommit: null,
    };
    for (const seg of (rest ?? "").split("·").map((s) => s.trim()).filter(Boolean)) {
      const score = /^score\s+(-?\d+(?:\.\d+)?)$/.exec(seg);
      if (score) out.score = Number(score[1]);
      const hash = /^contract\s+sha256:([0-9a-f]{6,64})$/.exec(seg);
      if (hash) out.hashAtCommit = hash[1]!;
    }
    return out;
  }
  return null;
}

/** The fixed trailer prefix every commit of `(kind, id, runId)` carries (used to find its commits). */
export function trailerPrefix(kind: SparraTrailer["kind"], id: string, runId: string): string {
  return kind === "build-item" ? `Sparra-Item: ${id} · build ${runId}` : `Sparra-Unit: ${id} · conduct ${runId}`;
}

// ── injectable seams ─────────────────────────────────────────────────────────────────────────────

export interface LineageGit {
  /** Resolve a commit-ish to its full sha, or null. */
  revParse(root: string, ref: string): string | null;
  /** The full message of `sha`, or null. */
  commitMessage(root: string, sha: string): string | null;
  /** Commits (newest-first) whose message has a trailer LINE starting with `fixedString` at a segment
   *  boundary (end of line or ` · `) — so `… build run-1` never matches `… build run-10`. */
  logGrep(root: string, fixedString: string): { sha: string; subject: string }[];
}

export interface LineageFs {
  readText(p: string): string | null;
  /** Raw bytes — only ever used to HASH the contract (never retained or printed). */
  readBytes(p: string): Uint8Array | null;
  exists(p: string): boolean;
  listDir(p: string): string[];
  realpath(p: string): string | null;
}

export interface LineageDeps {
  git: LineageGit;
  fs: LineageFs;
}

function gitRead(root: string, args: string[]): string | null {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

/** True when `message` has a line that starts with `prefix` followed by end-of-line or ` · `. */
export function hasTrailerLine(message: string, prefix: string): boolean {
  return message.split("\n").some((l) => {
    const t = l.trim();
    return t === prefix || t.startsWith(`${prefix} · `);
  });
}

export const realLineageGit: LineageGit = {
  revParse: (root, ref) => revParse(root, ref),
  commitMessage: (root, sha) => gitRead(root, ["log", "-1", "--format=%B", sha, "--"]),
  logGrep: (root, fixedString) => {
    // Record/field separators keep multi-line bodies parseable; read-only (`git log` never writes).
    const out = gitRead(root, ["log", "--all", "-F", `--grep=${fixedString}`, "--format=%H%x1f%s%x1f%B%x1e"]);
    if (out === null) return [];
    const hits: { sha: string; subject: string }[] = [];
    for (const rec of out.split("\x1e")) {
      const [sha, subject, body] = rec.replace(/^\n/, "").split("\x1f");
      if (!sha || !/^[0-9a-f]{40,64}$/.test(sha.trim())) continue;
      if (!hasTrailerLine(body ?? "", fixedString)) continue;
      hits.push({ sha: sha.trim(), subject: (subject ?? "").trim() });
    }
    return hits;
  },
};

export const realLineageFs: LineageFs = {
  readText: (p) => readTextSync(p),
  readBytes: (p) => readBytesSync(p),
  exists: (p) => fs.existsSync(p),
  listDir: (p) => {
    try {
      return fs.readdirSync(p);
    } catch {
      return [];
    }
  },
  realpath: (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return null;
    }
  },
};

export const realLineageDeps: LineageDeps = { git: realLineageGit, fs: realLineageFs };

// ── target resolution ────────────────────────────────────────────────────────────────────────────

/** An opaque single path segment: no separators, no traversal, no leading `-`/`.`. */
export function isSafeSegment(s: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s);
}

export interface TraceCandidate {
  kind: SparraTrailer["kind"];
  id: string;
  runId: string;
}

export type TraceResolution =
  | { kind: "ok"; candidate: TraceCandidate; resolvedVia: "id" | "id@run" | "commit"; trailer?: SparraTrailer; sha?: string }
  | { kind: "ambiguous"; candidates: TraceCandidate[] }
  | { kind: "error"; error: string };

/** The `.sparra` layout `trace` reads (mirrors `Paths`; kept local so the join needs no Ctx). */
function sparraLayout(root: string) {
  const dir = path.join(root, ".sparra");
  return {
    dir,
    state: path.join(dir, "state.json"),
    runs: path.join(dir, "runs"),
    conduct: path.join(dir, "conduct"),
    traces: path.join(dir, "traces"),
    reports: path.join(dir, "reports"),
    items: path.join(dir, "workitems", "items.json"),
    frozenPlan: path.join(dir, "frozen", "PLAN.frozen.md"),
    contract: (id: string) => path.join(dir, "contracts", `${id}.contract.md`),
  };
}

function parseJson<T>(text: string | null): T | undefined | "corrupt" {
  if (text === null) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return "corrupt";
  }
}

interface BuildStateView {
  build?: {
    runId?: string;
    items?: Record<string, { status?: string; costUsd?: number; generatorSessionId?: string; generatorBackend?: string }>;
  };
}

interface UnitView {
  id?: string;
  title?: string;
  outcome?: string;
  briefPath?: string;
  contractPath?: string;
  cost?: number;
  stopReport?: string;
  worktree?: string;
}

interface RunView {
  units?: UnitView[];
}

function readState(root: string, deps: LineageDeps): BuildStateView | undefined {
  const s = parseJson<BuildStateView>(deps.fs.readText(sparraLayout(root).state));
  return s && s !== "corrupt" && typeof s === "object" ? s : undefined;
}

/** A conduct run's `run.json`: parsed, `undefined` when absent, `"corrupt"` when it won't parse. */
function readRunJson(root: string, runId: string, deps: LineageDeps): RunView | undefined | "corrupt" {
  if (!isSafeSegment(runId)) return undefined;
  const r = parseJson<RunView>(deps.fs.readText(path.join(sparraLayout(root).conduct, runId, "run.json")));
  if (r === "corrupt") return "corrupt";
  if (r === undefined) return undefined;
  return typeof r === "object" && r !== null ? r : "corrupt";
}

/** Every discovered build item / conduct unit carrying `id`, plus the conduct runs whose run.json
 *  could not be read (so a resolution failure can name them). */
export function discoverCandidates(
  root: string,
  id: string,
  deps: LineageDeps,
): { candidates: TraceCandidate[]; corruptRuns: string[] } {
  const L = sparraLayout(root);
  const out: TraceCandidate[] = [];
  const corruptRuns: string[] = [];
  const add = (c: TraceCandidate): void => {
    if (!out.some((o) => o.kind === c.kind && o.runId === c.runId && o.id === c.id)) out.push(c);
  };
  if (!isSafeSegment(id)) return { candidates: out, corruptRuns };
  for (const run of deps.fs.listDir(L.runs).sort()) {
    if (isSafeSegment(run) && deps.fs.exists(path.join(L.runs, run, id))) add({ kind: "build-item", id, runId: run });
  }
  const state = readState(root, deps);
  const curRun = state?.build?.runId;
  if (curRun && isSafeSegment(curRun) && state?.build?.items && Object.hasOwn(state.build.items, id)) {
    add({ kind: "build-item", id, runId: curRun });
  }
  for (const run of deps.fs.listDir(L.conduct).sort()) {
    if (!isSafeSegment(run)) continue;
    const rj = readRunJson(root, run, deps);
    if (rj === "corrupt") {
      corruptRuns.push(run);
      continue;
    }
    if (rj && Array.isArray(rj.units) && rj.units.some((u) => u && u.id === id)) add({ kind: "conduct-unit", id, runId: run });
  }
  return { candidates: out, corruptRuns };
}

/** `<id>@<runId> (build item|conduct unit)` — the ambiguity-listing form. */
export function describeCandidate(c: TraceCandidate): string {
  return `${c.id}@${c.runId} (${c.kind === "build-item" ? "build item" : "conduct unit"})`;
}

/**
 * Resolve a `trace` target. Closed, order-pinned rules:
 *  1. `<id>@<runId>` with BOTH sides safe segments and `<id>` a discovered candidate in `<runId>` →
 *     that candidate. Otherwise `@` is not a qualifier (`HEAD@{1}`, `main@{upstream}` reach git).
 *  2. A safe segment matching ≥1 discovered id → exactly one: that; more: `ambiguous`.
 *  3. Else a commit-ish → `revParse` → `commitMessage` → `parseSparraTrailer`.
 */
export function resolveTraceTarget(root: string, input: string, deps: LineageDeps = realLineageDeps): TraceResolution {
  const at = input.indexOf("@");
  if (at > 0) {
    const id = input.slice(0, at);
    const runId = input.slice(at + 1);
    if (isSafeSegment(id) && isSafeSegment(runId)) {
      const { candidates } = discoverCandidates(root, id, deps);
      const inRun = candidates.filter((c) => c.runId === runId);
      if (inRun.length === 1) return { kind: "ok", candidate: inRun[0]!, resolvedVia: "id@run" };
      if (inRun.length > 1) return { kind: "ambiguous", candidates: inRun };
      if (readRunJson(root, runId, deps) === "corrupt") {
        return {
          kind: "error",
          error: `trace: run.json for conduct run "${runId}" is unreadable (${path.join(sparraLayout(root).conduct, runId, "run.json")})`,
        };
      }
    }
  }

  let corruptRuns: string[] = [];
  if (isSafeSegment(input)) {
    const found = discoverCandidates(root, input, deps);
    corruptRuns = found.corruptRuns;
    if (found.candidates.length === 1) return { kind: "ok", candidate: found.candidates[0]!, resolvedVia: "id" };
    if (found.candidates.length > 1) return { kind: "ambiguous", candidates: found.candidates };
  }

  const note = corruptRuns.length
    ? ` (note: unreadable run.json in conduct run(s): ${corruptRuns.join(", ")})`
    : "";
  // A leading `-` would read as a git option, never a revision — refuse it before git sees it.
  const sha = input.startsWith("-") ? null : deps.git.revParse(root, input);
  if (!sha) {
    return { kind: "error", error: `trace: "${input}" is not a known build item, conduct unit, or commit${note}` };
  }
  const message = deps.git.commitMessage(root, sha);
  const trailer = message === null ? null : parseSparraTrailer(message);
  if (!trailer) {
    return { kind: "error", error: `trace: commit ${sha.slice(0, 12)} ("${input}") carries no Sparra-Item/Sparra-Unit trailer${note}` };
  }
  if (trailer.kind === "conduct-unit" && readRunJson(root, trailer.runId, deps) === "corrupt") {
    return {
      kind: "error",
      error: `trace: run.json for conduct run "${trailer.runId}" is unreadable (${path.join(sparraLayout(root).conduct, trailer.runId, "run.json")})`,
    };
  }
  return {
    kind: "ok",
    candidate: { kind: trailer.kind, id: trailer.id, runId: trailer.runId },
    resolvedVia: "commit",
    trailer,
    sha,
  };
}

// ── report ───────────────────────────────────────────────────────────────────────────────────────

export interface TraceSession {
  sessionId: string;
  backend: string | null;
  role: string;
  source: "state.json" | "sessions.jsonl";
  recordPath?: string;
}

export interface TraceReport {
  kind: SparraTrailer["kind"];
  id: string;
  runId: string;
  target: { input: string; resolvedVia: "id" | "id@run" | "commit" };
  title: string | null;
  planRef: string | null;
  briefPath: string | null;
  contract: { path: string | null; hashOnDisk: string | null; hashAtCommit: string | null; match: "match" | "mismatch" | "unknown" };
  rounds: AttemptLedgerRecord[];
  outcome: string | null;
  totalCost: number | null;
  stopReportPath: string | null;
  sessions: TraceSession[];
  commits: { sha: string; subject: string }[];
  missing: string[];
}

/** Tolerant ledger read through the fs seam (same semantics as `readAttemptLedger`: a missing file is
 *  `null`, a torn trailing line is skipped). Records are already redacted at write time. */
function readLedger(file: string, deps: LineageDeps): AttemptLedgerRecord[] | null {
  const text = deps.fs.readText(file);
  if (text === null) return null;
  const out: AttemptLedgerRecord[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const rec = JSON.parse(t) as AttemptLedgerRecord;
      if (rec && typeof rec === "object") out.push(rec);
    } catch {
      // torn trailing line (crash mid-append) — skipped, never fatal
    }
  }
  return out;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

function lastLedgerCost(rounds: AttemptLedgerRecord[]): number | null {
  for (let i = rounds.length - 1; i >= 0; i--) {
    const c = num(rounds[i]!.cost);
    if (c !== null) return c;
  }
  return null;
}

/** Hash the on-disk contract (bytes hashed, never retained). */
function hashFile(file: string, deps: LineageDeps): string | null {
  const bytes = deps.fs.readBytes(file);
  return bytes === null ? null : contractHashOf(bytes);
}

function matchOf(onDisk: string | null, atCommit: string | null): TraceReport["contract"]["match"] {
  if (!onDisk || !atCommit) return "unknown";
  return onDisk === atCommit ? "match" : "mismatch";
}

/** Every role-run `sessions.jsonl` record whose cwd realpath-equals `dir` (provable unit attribution). */
function sessionsInDir(root: string, dir: string, deps: LineageDeps): TraceSession[] {
  const target = deps.fs.realpath(dir);
  if (!target) return [];
  const tracesDir = sparraLayout(root).traces;
  const out: TraceSession[] = [];
  for (const name of deps.fs.listDir(tracesDir).sort()) {
    if (!name.startsWith("role-run-") || !isSafeSegment(name)) continue;
    const recordPath = path.join(tracesDir, name, "sessions.jsonl");
    const text = deps.fs.readText(recordPath);
    if (text === null) continue;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let r: { sessionId?: unknown; backend?: unknown; role?: unknown; cwd?: unknown };
      try {
        r = JSON.parse(line);
      } catch {
        continue;
      }
      const sessionId = str(r?.sessionId);
      const cwd = str(r?.cwd);
      if (!sessionId || !cwd || deps.fs.realpath(cwd) !== target) continue;
      out.push({ sessionId, backend: str(r.backend), role: str(r.role) ?? "unknown", source: "sessions.jsonl", recordPath });
    }
  }
  return out;
}

export interface BuildTraceArgs {
  root: string;
  input: string;
  resolution: Extract<TraceResolution, { kind: "ok" }>;
  deps?: LineageDeps;
}

/** The trailer hash recorded at commit time: the resolving commit's, else the newest trailer commit's. */
function hashAtCommitFor(args: BuildTraceArgs, commits: { sha: string }[], deps: LineageDeps): string | null {
  if (args.resolution.trailer) return args.resolution.trailer.hashAtCommit;
  const newest = commits[0];
  if (!newest) return null;
  const msg = deps.git.commitMessage(args.root, newest.sha);
  const t = msg === null ? null : parseSparraTrailer(msg);
  return t && t.id === args.resolution.candidate.id && t.runId === args.resolution.candidate.runId ? t.hashAtCommit : null;
}

/** Join every on-disk piece for the resolved target into one report. Read-only; never throws on a
 *  missing/torn artifact (it becomes `null` + a `missing` entry). */
export function buildTraceReport(args: BuildTraceArgs): TraceReport {
  const deps = args.deps ?? realLineageDeps;
  const { root } = args;
  const { candidate, resolvedVia } = args.resolution;
  const { id, runId } = candidate;
  const L = sparraLayout(root);
  const missing: string[] = [];

  const commits = deps.git.logGrep(root, trailerPrefix(candidate.kind, id, runId));
  if (!commits.length) missing.push(`commits: no commit carries "${trailerPrefix(candidate.kind, id, runId)}"`);
  const hashAtCommit = hashAtCommitFor(args, commits, deps);

  const report: TraceReport = {
    kind: candidate.kind,
    id,
    runId,
    target: { input: args.input, resolvedVia },
    title: null,
    planRef: null,
    briefPath: null,
    contract: { path: null, hashOnDisk: null, hashAtCommit, match: "unknown" },
    rounds: [],
    outcome: null,
    totalCost: null,
    stopReportPath: null,
    sessions: [],
    commits,
    missing,
  };

  if (!isSafeSegment(id) || !isSafeSegment(runId)) {
    // A trailer is free text: an id/runId that isn't a single safe segment never builds a path.
    missing.push(`artifacts: id "${id}" / run "${runId}" is not a safe path segment — no on-disk artifact read`);
  } else if (candidate.kind === "build-item") joinBuild(report, root, L, deps);
  else joinConduct(report, root, L, deps);

  report.contract.match = matchOf(report.contract.hashOnDisk, report.contract.hashAtCommit);
  if (report.contract.hashAtCommit === null) {
    missing.push("contract.hashAtCommit: no trailer with a contract hash (older commit, or no commit yet)");
  }
  return report;
}

function joinBuild(report: TraceReport, root: string, L: ReturnType<typeof sparraLayout>, deps: LineageDeps): void {
  const { id, runId, missing } = report;
  // Run-scoped: ledger + stop report (id/runId are safe segments — checked by the caller).
  const ledgerPath = path.join(L.runs, runId, id, ATTEMPT_LEDGER_BASENAME);
  const rounds = readLedger(ledgerPath, deps);
  report.rounds = rounds ?? [];
  if (rounds === null) missing.push(`rounds: no attempt ledger at ${ledgerPath}`);
  const stop = path.join(L.reports, runId, `${id}.stop.md`);
  if (deps.fs.exists(stop)) report.stopReportPath = stop;
  else missing.push(`stopReportPath: no stop report at ${stop}`);
  missing.push("briefPath: build items have no brief (the work item lives in the frozen plan)");

  // Cycle-global: attributed only when this IS the current build run.
  const stateText = deps.fs.readText(L.state);
  const state = readState(root, deps);
  const current = !!state && state.build?.runId === runId;
  const notCurrent = (field: string, artifact: string): void => {
    missing.push(
      stateText === null || !state
        ? `${field}: state.json ${stateText === null ? "not found" : "unreadable"} — cannot attribute ${artifact} (cycle-global) to run ${runId}`
        : `${field}: run ${runId} is not the current build run (${artifact} is cycle-global)`,
    );
  };

  if (current) {
    const items = parseJson<{ id?: unknown; title?: unknown }[]>(deps.fs.readText(L.items));
    const item = Array.isArray(items) ? items.find((w) => w && w.id === id) : undefined;
    report.title = str(item?.title);
    if (report.title === null) missing.push(`title: item ${id} not found in ${L.items}`);
    if (deps.fs.exists(L.frozenPlan)) report.planRef = L.frozenPlan;
    else missing.push(`planRef: no frozen plan at ${L.frozenPlan}`);
    const contractFile = L.contract(id);
    if (deps.fs.exists(contractFile)) {
      report.contract.path = contractFile;
      report.contract.hashOnDisk = hashFile(contractFile, deps);
    } else missing.push(`contract: no contract at ${contractFile}`);
    const it = state!.build?.items?.[id];
    report.outcome = str(it?.status);
    if (report.outcome === null) missing.push(`outcome: item ${id} not in state.json`);
    report.totalCost = num(it?.costUsd);
    const sid = str(it?.generatorSessionId);
    if (sid) report.sessions.push({ sessionId: sid, backend: str(it?.generatorBackend), role: "generator", source: "state.json" });
  } else {
    notCurrent("title", "workitems/items.json");
    notCurrent("planRef", "frozen/PLAN.frozen.md");
    notCurrent("contract", `contracts/${id}.contract.md`);
    notCurrent("outcome", "state.json");
    notCurrent("sessions", "state.json");
  }
  if (report.totalCost === null) report.totalCost = lastLedgerCost(report.rounds);
  if (report.totalCost === null) missing.push("totalCost: no recorded cost");
  missing.push("sessions: only the generator session is recorded per item");
}

function joinConduct(report: TraceReport, root: string, L: ReturnType<typeof sparraLayout>, deps: LineageDeps): void {
  const { id, runId, missing } = report;
  const runDir = path.join(L.conduct, runId);
  const runJson = path.join(runDir, "run.json");
  const rj = readRunJson(root, runId, deps);
  const entry = rj && rj !== "corrupt" && Array.isArray(rj.units) ? rj.units.find((u) => u && u.id === id) : undefined;
  if (rj === undefined) missing.push(`run.json: not found at ${runJson}`);
  else if (rj === "corrupt") missing.push(`run.json: unreadable at ${runJson}`);
  else if (!entry) missing.push(`unit: ${id} not listed in ${runJson}`);

  // Run-scoped ledger.
  const ledgerPath = path.join(runDir, id, ATTEMPT_LEDGER_BASENAME);
  const rounds = readLedger(ledgerPath, deps);
  report.rounds = rounds ?? [];
  if (rounds === null) missing.push(`rounds: no attempt ledger at ${ledgerPath}`);

  report.title = str(entry?.title);
  if (entry && report.title === null) missing.push("title: unit entry has no title");
  report.briefPath = str(entry?.briefPath);
  report.planRef = report.briefPath;
  if (report.briefPath === null) missing.push("briefPath: no brief recorded for the unit");

  const contractPath = str(entry?.contractPath);
  if (contractPath && deps.fs.exists(contractPath)) {
    report.contract.path = contractPath;
    report.contract.hashOnDisk = hashFile(contractPath, deps);
  } else {
    missing.push(contractPath ? `contract: ${contractPath} not found on disk` : "contract: no contract recorded for the unit");
  }

  report.outcome = str(entry?.outcome);
  if (report.outcome === null) missing.push("outcome: no outcome recorded for the unit");
  report.totalCost = num(entry?.cost) ?? lastLedgerCost(report.rounds);
  if (report.totalCost === null) missing.push("totalCost: no recorded cost");

  const recorded = str(entry?.stopReport);
  const fallback = path.join(runDir, id, "stop.md");
  if (recorded && deps.fs.exists(recorded)) report.stopReportPath = recorded;
  else if (deps.fs.exists(fallback)) report.stopReportPath = fallback;
  else missing.push(recorded ? `stopReportPath: recorded ${recorded} no longer exists` : `stopReportPath: no stop report at ${fallback}`);

  const worktree = str(entry?.worktree);
  if (!worktree || !isSafeSegment(worktree)) {
    missing.push("sessions: no unit worktree recorded — generator/evaluator sessions not attributable");
  } else {
    const wtDir = defaultUnitWorktreeDir(root, worktree);
    if (deps.fs.realpath(wtDir) === null) {
      missing.push(`sessions: unit worktree ${wtDir} no longer exists — generator/evaluator sessions not attributable`);
    } else {
      report.sessions = sessionsInDir(root, wtDir, deps);
    }
  }
  missing.push("sessions: contract-generator/contract-evaluator roles run at the repo root — not attributable from on-disk records");
}

// ── rendering ────────────────────────────────────────────────────────────────────────────────────

const MISSING = "(missing)";

/** Compact human view. Paths/metadata only — every field comes from the allowlisted report. */
export function renderTraceReport(r: TraceReport): string {
  const kind = r.kind === "build-item" ? "build item" : "conduct unit";
  const lines: string[] = [];
  lines.push(`${r.id}@${r.runId} (${kind}) — via ${r.target.resolvedVia} "${r.target.input}"`);
  lines.push(`  title:    ${r.title ?? MISSING}`);
  const items = r.kind === "build-item" && r.planRef ? ` (items: ${path.join(path.dirname(path.dirname(r.planRef)), "workitems", "items.json")})` : "";
  lines.push(`  plan:     ${r.planRef ?? MISSING}${items}`);
  if (r.kind === "conduct-unit") lines.push(`  brief:    ${r.briefPath ?? MISSING}`);
  const c = r.contract;
  lines.push(
    `  contract: ${c.path ?? MISSING} — on disk ${c.hashOnDisk ? `sha256:${c.hashOnDisk}` : "—"}, ` +
      `at commit ${c.hashAtCommit ? `sha256:${c.hashAtCommit}` : "—"} [${c.match}]`,
  );
  lines.push(`  rounds (${r.rounds.length}):`);
  for (const rec of r.rounds) {
    lines.push(`    ${renderAttemptLine(rec)}`);
    if (rec.verdictPath) lines.push(`      verdict: ${rec.verdictPath}`);
  }
  lines.push(`  outcome:  ${r.outcome ?? MISSING}   total cost: ${r.totalCost !== null ? `$${r.totalCost.toFixed(2)}` : MISSING}`);
  lines.push(`  stop report: ${r.stopReportPath ?? "—"}`);
  lines.push(`  sessions (${r.sessions.length}):`);
  for (const s of r.sessions) {
    lines.push(`    ${s.role} ${s.backend ?? "?"} ${s.sessionId} [${s.source}${s.recordPath ? ` ${s.recordPath}` : ""}]`);
  }
  lines.push(`  commits (${r.commits.length}):`);
  for (const cm of r.commits) lines.push(`    ${cm.sha.slice(0, 12)} ${cm.subject}`);
  if (r.missing.length) {
    lines.push(`  missing (${r.missing.length}):`);
    for (const m of r.missing) lines.push(`    - ${m}`);
  }
  return lines.join("\n");
}
