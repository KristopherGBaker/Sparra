import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { renderAttemptLine, ATTEMPT_LEDGER_BASENAME, type AttemptLedgerRecord } from "./build/attemptLedger.ts";
import { LOOP_LEDGER_BASENAME, loopLedgerPath, loopPlanPath, loopsDir, parseLoopLedger, type LoopLedgerRecord } from "./loopLedger.ts";
import { revParse } from "./util/git.ts";
import { readBytesSync, readTextSync } from "./util/io.ts";
import { isSafeId } from "./util/safeId.ts";

/**
 * `src/lineage.ts` — the ZERO-SPEND, READ-ONLY lineage join behind `sparra trace <target>`.
 *
 * Every piece of "why does this commit exist and what did it cost?" is already on disk (the commit
 * trailer, the per-round attempt ledger, the contract, the stop report, `state.json`); this module
 * JOINS them for ONE build item or loop unit. It never writes anything and never launches a model.
 *
 * LOOP UNITS: a `/sparra-loop` conductor commit carries `Sparra-Unit: <unit> · loop <loopId>[ ·
 * contract sha256:<hex>]` (printed by `sparra loop trailer`); trace joins it from that loop's
 * runner-written `.sparra/loop/<loopId>/ledger.jsonl` (role-runs, cost, contract) + the plan path.
 *
 * REMOVED CONDUCT: `sparra conduct` was removed (2026-11-28). An old commit's `Sparra-Unit: … ·
 * conduct <run>` trailer still parses and traces to the commit + its trailer fields; every
 * conduct-run-derived piece is listed in `missing` — `.sparra/conduct/` is never read.
 *
 * PROVABLE LINKAGE: a piece is reported only when it can be proven to belong to the requested run.
 * Run-scoped artifacts (ledger, `reports/<run>/`, trailer commits) always can. Build CYCLE-GLOBAL artifacts (`workitems/items.json`, `contracts/<id>.contract.md`,
 * `frozen/PLAN.frozen.md`, `state.json` item fields) are attributed ONLY when the requested run is the
 * current `state.json build.runId` — an id reused by a later cycle never lends its newer metadata to an
 * older run. Anything unprovable is `null` and named in `missing`; nothing is invented.
 *
 * HOLDOUT WALL: the report is a typed allowlist projection — paths, ids, numbers, enums and the
 * (already-redacted) ledger `reason`. Verdict / contract / brief / trace / stop-report / holdout BODIES
 * are never read, except the contract's bytes, which are only HASHED (never retained or printed).
 *
 * CONTRACT HASH: `contract sha256:<12 hex>` — the first 12 lowercase hex chars of SHA-256 over the
 * contract file's RAW BYTES (never a decoded string, so a non-UTF-8 contract hashes stably). Build commit trailers carry it (see `contractTrailerSegment`),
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

/** Matches any Sparra provenance trailer line (build, loop, or an old conduct one; any id). */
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
  kind: "build-item" | "conduct-unit" | "loop-unit";
  id: string;
  runId: string;
  score?: number;
  hashAtCommit: string | null;
}

const TRAILER_RE = /^\s*Sparra-(Item|Unit):\s*(\S+)\s+·\s+(build|conduct|loop)\s+(\S+)((?:\s+·\s+.*)?)\s*$/;

/**
 * Parse the LAST Sparra provenance trailer in a commit message:
 *   `Sparra-Item: <id> · build <runId>[ · contract sha256:<hex>]`
 *   `Sparra-Unit: <unitId> · loop <loopId>[ · contract sha256:<hex>]` (a `/sparra-loop` conductor
 *   commit; printed by `sparra loop trailer`; `runId` is the loop id)
 *   `Sparra-Unit: <id> · conduct <runId>[ · score N][ · contract sha256:<hex>]` (written only by the
 *   removed `sparra conduct`; still parsed so its old commits stay traceable)
 * Old trailers (no `contract` segment) parse with `hashAtCommit: null`. Returns null when the message
 * carries no well-formed trailer (or an Item/Unit label that doesn't fit its build/conduct/loop kind).
 */
export function parseSparraTrailer(message: string): SparraTrailer | null {
  const lines = message.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = TRAILER_RE.exec(lines[i]!);
    if (!m) continue;
    const [, label, id, loop, runId, rest] = m;
    if ((label === "Item") !== (loop === "build")) continue;
    const out: SparraTrailer = {
      kind: label === "Item" ? "build-item" : loop === "loop" ? "loop-unit" : "conduct-unit",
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
  if (kind === "build-item") return `Sparra-Item: ${id} · build ${runId}`;
  return kind === "loop-unit" ? `Sparra-Unit: ${id} · loop ${runId}` : `Sparra-Unit: ${id} · conduct ${runId}`;
}

/** The conductor-commit trailer line `sparra loop trailer` prints: the loop-unit prefix plus the
 *  contract segment when a contract hash is known. */
export function loopTrailerLine(loopId: string, unitId: string, contractHash: string | null): string {
  return `${trailerPrefix("loop-unit", unitId, loopId)}${contractHash ? ` · contract sha256:${contractHash}` : ""}`;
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

function readState(root: string, deps: LineageDeps): BuildStateView | undefined {
  const s = parseJson<BuildStateView>(deps.fs.readText(sparraLayout(root).state));
  return s && s !== "corrupt" && typeof s === "object" ? s : undefined;
}

/** Every discovered build item and loop unit carrying `id` (a loop unit: a record for `id` in a
 *  `.sparra/loop/<loopId>/ledger.jsonl`). A conduct unit is reachable only through its old commit's
 *  trailer — `.sparra/conduct/` is never read. */
export function discoverCandidates(root: string, id: string, deps: LineageDeps): TraceCandidate[] {
  const L = sparraLayout(root);
  const out: TraceCandidate[] = [];
  const add = (c: TraceCandidate): void => {
    if (!out.some((o) => o.kind === c.kind && o.runId === c.runId && o.id === c.id)) out.push(c);
  };
  if (!isSafeSegment(id)) return out;
  for (const run of deps.fs.listDir(L.runs).sort()) {
    if (isSafeSegment(run) && deps.fs.exists(path.join(L.runs, run, id))) add({ kind: "build-item", id, runId: run });
  }
  const state = readState(root, deps);
  const curRun = state?.build?.runId;
  if (curRun && isSafeSegment(curRun) && state?.build?.items && Object.hasOwn(state.build.items, id)) {
    add({ kind: "build-item", id, runId: curRun });
  }
  if (isSafeId(id)) {
    for (const loopId of deps.fs.listDir(loopsDir(root)).sort()) {
      if (!isSafeId(loopId)) continue;
      const records = parseLoopLedger(deps.fs.readText(loopLedgerPath(root, loopId)));
      if (records?.some((r) => r.unit === id)) add({ kind: "loop-unit", id, runId: loopId });
    }
  }
  return out;
}

/** `<id>@<runId> (build item)` — the ambiguity-listing form. */
export function describeCandidate(c: TraceCandidate): string {
  return `${c.id}@${c.runId} (${KIND_LABEL[c.kind]})`;
}

const KIND_LABEL: Record<SparraTrailer["kind"], string> = { "build-item": "build item", "conduct-unit": "conduct unit", "loop-unit": "loop unit" };

/**
 * Resolve a `trace` target. Closed, order-pinned rules:
 *  1. `<id>@<runId>` (`<unit>@<loopId>` for a loop unit) with BOTH sides safe segments and `<id>` a discovered candidate in `<runId>` →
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
      const inRun = discoverCandidates(root, id, deps).filter((c) => c.runId === runId);
      if (inRun.length === 1) return { kind: "ok", candidate: inRun[0]!, resolvedVia: "id@run" };
      if (inRun.length > 1) return { kind: "ambiguous", candidates: inRun };
    }
  }

  if (isSafeSegment(input)) {
    const found = discoverCandidates(root, input, deps);
    if (found.length === 1) return { kind: "ok", candidate: found[0]!, resolvedVia: "id" };
    if (found.length > 1) return { kind: "ambiguous", candidates: found };
  }

  // A leading `-` would read as a git option, never a revision — refuse it before git sees it.
  const sha = input.startsWith("-") ? null : deps.git.revParse(root, input);
  if (!sha) {
    return { kind: "error", error: `trace: "${input}" is not a known build item or commit (nor a loop unit in a .sparra/loop/*/ledger.jsonl)` };
  }
  const message = deps.git.commitMessage(root, sha);
  const trailer = message === null ? null : parseSparraTrailer(message);
  if (!trailer) {
    return { kind: "error", error: `trace: commit ${sha.slice(0, 12)} ("${input}") carries no Sparra-Item/Sparra-Unit trailer` };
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
  source: "state.json" | "sessions.jsonl" | "loop-ledger";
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
  /** An old conduct trailer's `score N` — set only for a `conduct-unit` whose trailer carries one. */
  score?: number;
  /** A `loop-unit`'s role-runs from its loop ledger, oldest first (set only for that kind). */
  roleRuns?: TraceLoopRoleRun[];
}

/** One loop-ledger role-run, projected onto an allowlist (paths, ids, numbers, booleans). */
export interface TraceLoopRoleRun {
  at: string | null;
  role: string | null;
  backend: string | null;
  model: string | null;
  sessionId: string | null;
  ok: boolean | null;
  costUsd: number | null;
  verdictPath: string | null;
  critiquePath: string | null;
  outPath: string | null;
  contractPath: string | null;
  pass: boolean | null;
  score: number | null;
  sameModelGrade: boolean | null;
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
  else if (candidate.kind === "loop-unit") joinLoop(report, root, deps);
  else joinRemovedConduct(report, args.resolution.trailer);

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

const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);

function projectLoopRun(r: LoopLedgerRecord): TraceLoopRoleRun {
  return {
    at: str(r.at),
    role: str(r.role),
    backend: str(r.backend),
    model: str(r.model),
    sessionId: str(r.sessionId),
    ok: bool(r.ok),
    costUsd: num(r.costUsd),
    verdictPath: str(r.verdictPath),
    critiquePath: str(r.critiquePath),
    outPath: str(r.outPath),
    contractPath: str(r.contractPath),
    pass: bool(r.pass),
    score: num(r.score),
    sameModelGrade: bool(r.sameModelGrade),
  };
}

/** A `/sparra-loop` unit: its role-runs, cost, sessions and newest contract from the loop's ledger,
 *  plus the plan path. Records are projected (never spread), and no body but the contract's bytes
 *  (hashed) is read — the plan is only checked for existence. */
function joinLoop(report: TraceReport, root: string, deps: LineageDeps): void {
  const { id, runId: loopId, missing } = report;
  report.roleRuns = [];
  if (!isSafeId(id) || !isSafeId(loopId)) {
    missing.push(`artifacts: unit "${id}" / loop "${loopId}" is not a safe id — no on-disk artifact read`);
    return;
  }
  const ledgerPath = loopLedgerPath(root, loopId);
  const all = parseLoopLedger(deps.fs.readText(ledgerPath));
  const mine = (all ?? []).filter((r) => r.unit === id);
  report.roleRuns = mine.map(projectLoopRun);
  if (all === null) missing.push(`roleRuns: no loop ledger at ${ledgerPath}`);
  else if (!mine.length) missing.push(`roleRuns: no role-run for unit ${id} in ${ledgerPath}`);

  const plan = loopPlanPath(root, loopId);
  if (deps.fs.exists(plan)) report.planRef = plan;
  else missing.push(`planRef: no plan at ${plan}`);

  for (const run of report.roleRuns) {
    if (run.sessionId) {
      report.sessions.push({ sessionId: run.sessionId, backend: run.backend, role: run.role ?? "?", source: "loop-ledger", recordPath: ledgerPath });
    }
  }
  const costs = report.roleRuns.map((r) => r.costUsd).filter((c): c is number => c !== null);
  report.totalCost = costs.length ? costs.reduce((a, b) => a + b, 0) : null;
  if (report.totalCost === null) missing.push("totalCost: no recorded cost");

  const contractPath = [...report.roleRuns].reverse().find((r) => r.contractPath)?.contractPath ?? null;
  if (contractPath) {
    report.contract.path = contractPath;
    report.contract.hashOnDisk = hashFile(contractPath, deps);
    if (report.contract.hashOnDisk === null) missing.push(`contract: recorded contract ${contractPath} is not readable`);
  } else missing.push(`contract: no contract path recorded for unit ${id} in the loop ledger`);

  missing.push("title: a loop unit's title lives in its plan (not read)");
  missing.push("briefPath: the loop ledger records no brief");
  missing.push("outcome: a loop unit's outcome lives in its plan (see each role-run's ok/pass)");
  missing.push("stopReportPath: loop units have no stop report");
  missing.push(`rounds: loop units have no build attempt ledger (see roleRuns, from ${LOOP_LEDGER_BASENAME})`);
}

/** The note every conduct-derived `missing` entry carries. */
export const CONDUCT_REMOVED_NOTE = "`sparra conduct` was removed (2026-11-28) — its .sparra/conduct/ run artifacts are not read";

/** An old `Sparra-Unit` conduct commit: the commit + trailer fields only (id, run, score, contract
 *  hash). Every conduct-run-derived piece goes in `missing`; nothing under `.sparra/conduct/` is read. */
function joinRemovedConduct(report: TraceReport, trailer: SparraTrailer | undefined): void {
  if (trailer?.score !== undefined) report.score = trailer.score;
  report.missing.push(`conduct: ${CONDUCT_REMOVED_NOTE}; only the commit and its trailer are reported`);
  for (const field of ["title", "briefPath", "contract", "rounds", "outcome", "totalCost", "stopReportPath", "sessions"]) {
    report.missing.push(`${field}: conduct-run-derived — ${CONDUCT_REMOVED_NOTE}`);
  }
}

// ── rendering ────────────────────────────────────────────────────────────────────────────────────

const MISSING = "(missing)";

/** Compact human view. Paths/metadata only — every field comes from the allowlisted report. */
export function renderTraceReport(r: TraceReport): string {
  const kind = r.kind === "conduct-unit" ? "conduct unit — sparra conduct removed" : KIND_LABEL[r.kind];
  const lines: string[] = [];
  lines.push(`${r.id}@${r.runId} (${kind}) — via ${r.target.resolvedVia} "${r.target.input}"`);
  if (r.score !== undefined) lines.push(`  score:    ${r.score} (from the commit trailer)`);
  lines.push(`  title:    ${r.title ?? MISSING}`);
  const items = r.kind === "build-item" && r.planRef ? ` (items: ${path.join(path.dirname(path.dirname(r.planRef)), "workitems", "items.json")})` : "";
  lines.push(`  plan:     ${r.planRef ?? MISSING}${items}`);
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
  if (r.roleRuns) {
    lines.push(`  role-runs (${r.roleRuns.length}):`);
    for (const x of r.roleRuns) {
      const grade = x.pass === null ? "" : ` ${x.pass ? "pass" : "fail"}${x.score !== null ? ` ${x.score}` : ""}`;
      const same = x.sameModelGrade ? " SAME-MODEL" : "";
      const cost = x.costUsd !== null ? ` $${x.costUsd.toFixed(2)}` : "";
      const ok = x.ok === null ? "?" : x.ok ? "ok" : "not ok";
      lines.push(`    ${x.at ?? "?"} ${x.role ?? "?"} ${x.backend ?? "?"}/${x.model ?? "?"} ${x.sessionId ?? "?"} ${ok}${cost}${grade}${same}`);
      for (const [label, p] of [["verdict", x.verdictPath], ["critique", x.critiquePath], ["out", x.outPath], ["contract", x.contractPath]] as const) {
        if (p) lines.push(`      ${label}: ${p}`);
      }
    }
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
