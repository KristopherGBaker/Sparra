import { randomUUID } from "node:crypto";
import { appendText, exists, readText, writeText, writeTextIfAbsent } from "./util/io.ts";
import type { Paths } from "./paths.ts";

/**
 * Persistent cross-run memory, in two files written by the ONE choke point `appendLearning`:
 *  - `.sparra/memory.jsonl` — the structured record store: append-only, one versioned JSON record per
 *    line (`id`, `v`, item/kind/detail/at, plus optional repo-relative `paths`, `tags`, id-only
 *    `provenance` and `supersedes`). Never capped; malformed lines are skipped on read.
 *  - `.sparra/memory.md` — the human-facing rendered view: short one-line learnings, capped (the oldest
 *    entries collapse into a single summary line). It is also the `memory.retrieval: "recent"` source.
 * A legacy `memory.md` with no `memory.jsonl` is imported once as legacy records (idempotent).
 * `selectLearnings` retrieves only what is relevant to an item's paths, under a token budget.
 */

export type LearningKind = "pivot" | "budget_exceeded" | "passed" | "failed" | "note" | "measure";

/** Where a learning came from — trusted ids / numbers / repo-relative paths ONLY, never verdict text. */
export interface LearningProvenance {
  runId?: string;
  round?: number;
  unitId?: string;
  /** Repo-relative path of the round's verdict file (the path, never its contents). */
  verdictPath?: string;
}

export interface Learning {
  /** Work-item id this learning is about (e.g. "item-002"). */
  item: string;
  kind: LearningKind;
  /** One short sentence: what was tried / why it passed or failed. */
  detail: string;
  /** ISO timestamp; optional so callers/tests can stay deterministic. */
  at?: string;
  /** Repo-relative paths (files or directories) this learning concerns — the retrieval key. */
  paths?: string[];
  /** Categorical tags. */
  tags?: string[];
  provenance?: LearningProvenance;
  /** Record ids this learning makes obsolete (excluded from retrieval; still shown in memory.md). */
  supersedes?: string[];
}

/** Schema version stamped on every `memory.jsonl` record; a reader skips any other version. */
export const MEMORY_SCHEMA_VERSION = 1;

/** One `memory.jsonl` record: a {@link Learning} plus a stable id and schema version. */
export interface MemoryRecord extends Learning {
  id: string;
  v: number;
}

export interface MemoryCaps {
  /** Keep at most this many detailed entries; older ones collapse to a summary. */
  maxEntries: number;
  /** Hard cap on the rendered/injected text length. */
  maxChars: number;
}

export const DEFAULT_CAPS: MemoryCaps = { maxEntries: 40, maxChars: 4000 };

const HEADER = `# Sparra memory

Durable cross-run learnings — newest at the bottom. Auto-summarized when over capacity.
The autonomous roles read this at the start of each item so prior failures inform new work.
`;

const SUMMARY_PREFIX = "> older learnings summarized —";
const KINDS: LearningKind[] = ["pivot", "budget_exceeded", "passed", "failed", "note", "measure"];

type Counts = Record<LearningKind, number>;
const emptyCounts = (): Counts => ({ pivot: 0, budget_exceeded: 0, passed: 0, failed: 0, note: 0, measure: 0 });

/** Render a single learning as one compact line. */
export function formatLearning(l: Learning): string {
  const when = l.at ? l.at.slice(0, 10) : ""; // YYYY-MM-DD
  const detail = l.detail.replace(/\s+/g, " ").trim();
  return `- ${when ? `[${when}] ` : ""}${l.item} · ${l.kind.toUpperCase()}: ${detail}`;
}

function kindOf(line: string): LearningKind | null {
  const m = line.match(/·\s+([A-Z_]+):/);
  if (!m) return null;
  const k = m[1]!.toLowerCase() as LearningKind;
  return KINDS.includes(k) ? k : null;
}

function formatSummary(counts: Counts): string {
  const total = KINDS.reduce((a, k) => a + counts[k], 0);
  const parts = KINDS.map((k) => `${k}:${counts[k]}`).join(" ");
  return `${SUMMARY_PREFIX} ${parts} (total ${total})`;
}

function parseSummary(line: string): Counts {
  const c = emptyCounts();
  for (const m of line.matchAll(/(\w+):(\d+)/g)) {
    const k = m[1] as LearningKind;
    if ((KINDS as string[]).includes(k)) c[k] = Number(m[2]);
  }
  return c;
}

function splitMemory(text: string): { summary: string | null; entries: string[] } {
  let summary: string | null = null;
  const entries: string[] = [];
  for (const ln of text.split("\n")) {
    if (ln.startsWith(SUMMARY_PREFIX)) summary = ln;
    else if (ln.startsWith("- ")) entries.push(ln);
  }
  return { summary, entries };
}

function render(entries: string[], summaryLine: string | null): string {
  const body = [summaryLine, ...entries].filter(Boolean).join("\n");
  return `${HEADER}\n${body}\n`;
}

/**
 * Enforce the caps: collapse oldest entries into a (possibly pre-existing) summary
 * line, by entry count first and then by total character length. Pure.
 */
export function capEntries(
  entries: string[],
  existingSummary: string | null,
  caps: MemoryCaps
): { keptEntries: string[]; summaryLine: string | null } {
  const counts = existingSummary ? parseSummary(existingSummary) : emptyCounts();
  let collapsed = !!existingSummary;
  let kept = entries;

  if (entries.length > caps.maxEntries) {
    const overflow = entries.slice(0, entries.length - caps.maxEntries);
    kept = entries.slice(entries.length - caps.maxEntries);
    for (const ln of overflow) {
      const k = kindOf(ln);
      if (k) counts[k] += 1;
    }
    collapsed = true;
  }

  let summaryLine = collapsed ? formatSummary(counts) : null;
  while (kept.length > 1 && render(kept, summaryLine).length > caps.maxChars) {
    const dropped = kept.shift()!;
    const k = kindOf(dropped);
    if (k) counts[k] += 1;
    summaryLine = formatSummary(counts);
  }

  return { keptEntries: kept, summaryLine };
}

// ── Structured record store (memory.jsonl) ──

/** In-process serialization per record store, so a migration and an append (or two appends) never
 *  interleave. Cross-process safety of the one-time migration rides on an exclusive create. */
const storeLocks = new Map<string, Promise<void>>();
function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = storeLocks.get(key) ?? Promise.resolve();
  const run = prev.then(fn);
  const tail = run.then(
    () => {},
    () => {}
  );
  storeLocks.set(key, tail);
  void tail.then(() => {
    if (storeLocks.get(key) === tail) storeLocks.delete(key);
  });
  return run;
}

const isNonEmptyString = (x: unknown): x is string => typeof x === "string" && x.length > 0;

/** A repo-relative path: non-empty, not absolute (no leading `/` or `\`, no `X:` drive), no `..` segment. */
function isRepoRelativePath(x: unknown): x is string {
  if (!isNonEmptyString(x)) return false;
  if (x.startsWith("/") || x.startsWith("\\") || /^[A-Za-z]:/.test(x)) return false;
  return !x.split(/[\\/]/).includes("..");
}

const isStringArray = (x: unknown, each: (s: unknown) => boolean): x is string[] => Array.isArray(x) && x.every(each);

const PROVENANCE_KEYS = new Set(["runId", "round", "unitId", "verdictPath"]);

function validProvenance(x: unknown): x is LearningProvenance {
  if (x === null || typeof x !== "object" || Array.isArray(x)) return false;
  for (const [k, v] of Object.entries(x as Record<string, unknown>)) {
    if (!PROVENANCE_KEYS.has(k)) return false;
    if ((k === "runId" || k === "unitId") && !isNonEmptyString(v)) return false;
    if (k === "round" && !(Number.isInteger(v) && (v as number) >= 0)) return false;
    if (k === "verdictPath" && !isRepoRelativePath(v)) return false;
  }
  return true;
}

/** Validate one parsed JSONL value as a {@link MemoryRecord}; null (skip the line) when ANY required
 *  field is missing/wrong or ANY present optional field is malformed. Returns only the known fields. */
function toRecord(o: unknown): MemoryRecord | null {
  if (o === null || typeof o !== "object" || Array.isArray(o)) return null;
  const r = o as Record<string, unknown>;
  if (!isNonEmptyString(r.id) || r.v !== MEMORY_SCHEMA_VERSION || !isNonEmptyString(r.item)) return null;
  if (!KINDS.includes(r.kind as LearningKind) || typeof r.detail !== "string") return null;
  if (r.at !== undefined && !isNonEmptyString(r.at)) return null;
  if (r.paths !== undefined && !isStringArray(r.paths, isRepoRelativePath)) return null;
  if (r.tags !== undefined && !isStringArray(r.tags, (s) => typeof s === "string")) return null;
  if (r.supersedes !== undefined && !isStringArray(r.supersedes, isNonEmptyString)) return null;
  if (r.provenance !== undefined && !validProvenance(r.provenance)) return null;
  return {
    id: r.id,
    v: r.v,
    item: r.item,
    kind: r.kind as LearningKind,
    detail: r.detail,
    ...(r.at !== undefined ? { at: r.at as string } : {}),
    ...(r.paths !== undefined ? { paths: [...(r.paths as string[])] } : {}),
    ...(r.tags !== undefined ? { tags: [...(r.tags as string[])] } : {}),
    ...(r.provenance !== undefined ? { provenance: { ...(r.provenance as LearningProvenance) } } : {}),
    ...(r.supersedes !== undefined ? { supersedes: [...(r.supersedes as string[])] } : {}),
  };
}

function parseRecords(text: string): MemoryRecord[] {
  const out: MemoryRecord[] = [];
  for (const ln of text.split("\n")) {
    if (!ln.trim()) continue;
    try {
      const rec = toRecord(JSON.parse(ln));
      if (rec) out.push(rec);
    } catch {
      // a malformed line is skipped, never fatal
    }
  }
  return out;
}

/** Build a record from a caller's {@link Learning}, keeping only the VALID optional metadata (an
 *  invalid piece is dropped, never written) so every written line survives `readRecords`. */
function newRecord(l: Learning): MemoryRecord {
  const rec: MemoryRecord = { id: randomUUID(), v: MEMORY_SCHEMA_VERSION, item: l.item, kind: l.kind, detail: l.detail };
  if (isNonEmptyString(l.at)) rec.at = l.at;
  const paths = (l.paths ?? []).filter(isRepoRelativePath);
  if (paths.length) rec.paths = paths;
  const tags = (l.tags ?? []).filter((t) => typeof t === "string");
  if (tags.length) rec.tags = tags;
  if (l.provenance) {
    const prov: LearningProvenance = {};
    if (isNonEmptyString(l.provenance.runId)) prov.runId = l.provenance.runId;
    if (Number.isInteger(l.provenance.round) && l.provenance.round! >= 0) prov.round = l.provenance.round;
    if (isNonEmptyString(l.provenance.unitId)) prov.unitId = l.provenance.unitId;
    if (isRepoRelativePath(l.provenance.verdictPath)) prov.verdictPath = l.provenance.verdictPath;
    if (Object.keys(prov).length) rec.provenance = prov;
  }
  const supersedes = (l.supersedes ?? []).filter(isNonEmptyString);
  if (supersedes.length) rec.supersedes = supersedes;
  return rec;
}

const LEGACY_LINE = /^- (?:\[(\d{4}-\d{2}-\d{2})\] )?(.+?) · ([A-Z_]+): ?(.*)$/;

/** Parse one legacy memory.md entry line (the `formatLearning` format) back into a record. */
function parseLegacyLine(line: string): MemoryRecord | null {
  const m = line.match(LEGACY_LINE);
  if (!m) return null;
  const kind = m[3]!.toLowerCase() as LearningKind;
  if (!KINDS.includes(kind)) return null;
  return newRecord({ item: m[2]!, kind, detail: m[4] ?? "", ...(m[1] ? { at: m[1] } : {}) });
}

/**
 * One-time import of a legacy memory.md into memory.jsonl: runs only when memory.jsonl is ABSENT and
 * memory.md has entry lines. The summary line stays in memory.md (it holds counts, not records). The
 * file is created with an exclusive create, so a repeat (or a racing process) never duplicates.
 */
async function migrateLegacy(paths: Paths): Promise<void> {
  if (exists(paths.memoryRecords)) return;
  const text = await readText(paths.memory);
  if (!text) return;
  const { entries } = splitMemory(text);
  if (entries.length === 0) return;
  const records = entries.map(parseLegacyLine).filter((r): r is MemoryRecord => r !== null);
  await writeTextIfAbsent(paths.memoryRecords, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
}

async function readRecordsUnlocked(paths: Paths): Promise<MemoryRecord[]> {
  await migrateLegacy(paths);
  return parseRecords((await readText(paths.memoryRecords)) ?? "");
}

/** Read every valid record from memory.jsonl (file order, oldest first), migrating a legacy memory.md
 *  first. Malformed lines are skipped. Never throws — an unreadable store reads as empty. */
export async function readRecords(paths: Paths): Promise<MemoryRecord[]> {
  try {
    return await serialized(paths.memoryRecords, () => readRecordsUnlocked(paths));
  } catch {
    return [];
  }
}

/** Kinds a same-run `passed` makes obsolete for its item. */
const SUPERSEDED_BY_PASS: ReadonlySet<LearningKind> = new Set(["failed", "pivot", "budget_exceeded"]);

async function appendRecord(paths: Paths, l: Learning): Promise<void> {
  const prior = await readRecordsUnlocked(paths);
  const rec = newRecord(l);
  const runId = rec.provenance?.runId;
  if (rec.kind === "passed" && runId && l.supersedes === undefined) {
    const ids = prior
      .filter((r) => r.item === rec.item && r.provenance?.runId === runId && SUPERSEDED_BY_PASS.has(r.kind))
      .map((r) => r.id);
    if (ids.length) rec.supersedes = ids;
  }
  await appendText(paths.memoryRecords, `${JSON.stringify(rec)}\n`);
}

/**
 * Append a learning: one versioned record to memory.jsonl, then re-render memory.md exactly as before
 * (same header, line format, caps and summary collapse). A same-run `passed` (with `provenance.runId`
 * and no explicit `supersedes`) supersedes that item's same-run failed/pivot/budget_exceeded records.
 * Never throws — each file is best-effort on its own.
 */
export async function appendLearning(paths: Paths, l: Learning, caps: MemoryCaps = DEFAULT_CAPS): Promise<void> {
  try {
    await serialized(paths.memoryRecords, async () => {
      try {
        // FIRST: the migration must read memory.md before this learning's line lands in it.
        await appendRecord(paths, l);
      } catch {
        // the record store is best-effort; the rendered view below still updates
      }
      try {
        const text = (await readText(paths.memory)) ?? "";
        const { summary, entries } = splitMemory(text);
        entries.push(formatLearning(l));
        const { keptEntries, summaryLine } = capEntries(entries, summary, caps);
        await writeText(paths.memory, render(keptEntries, summaryLine));
      } catch {
        // memory is best-effort; never break the build over it
      }
    });
  } catch {
    // never throws
  }
}

// ── Retrieval ──

const normPath = (p: string): string => p.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");

/** True when `dir` is a directory prefix of `file` at a `/` boundary (`src/build` ⊂ `src/build/x.ts`,
 *  never `src/building/x.ts`). */
const isDirPrefix = (dir: string, file: string): boolean => dir.length > 0 && file.startsWith(`${dir}/`);

/** Rank tier: 3 = exact path, 2 = directory-prefix path (either direction), 1 = same item, 0 = none. */
function tierOf(r: MemoryRecord, item: string | undefined, query: string[]): number {
  let tier = item !== undefined && r.item === item ? 1 : 0;
  for (const rp of (r.paths ?? []).map(normPath)) {
    for (const qp of query) {
      if (rp === qp) return 3;
      if (isDirPrefix(rp, qp) || isDirPrefix(qp, rp)) tier = 2;
    }
  }
  return tier;
}

/** Token budget (chars/4) for the `memory.retrieval: relevant` selection (formerly `memory.tokenBudget`). */
export const RELEVANT_TOKEN_BUDGET = 1000;

export interface SelectLearningsOptions {
  /** The item at hand — same-item records rank above unrelated ones. */
  item?: string;
  /** The item's repo-relative paths (files or directories). */
  paths?: string[];
  /** Budget for the `renderLearnings` text, in tokens (chars/4, rounded up). */
  tokenBudget: number;
}

/**
 * Pure retrieval: drop superseded records, rank the rest (exact path > directory-prefix path > same
 * item > none; newest `at` first within a tier, later-appended first on a tie), then walk that order
 * adding each record whose addition keeps `ceil(renderLearnings(selected).length / 4) ≤ tokenBudget`
 * (a record that doesn't fit is skipped, the walk continues). Returns the selection best-first. With
 * no item and no paths this is pure recency. Never throws.
 */
export function selectLearnings(records: MemoryRecord[], opts: SelectLearningsOptions): MemoryRecord[] {
  const superseded = new Set(records.flatMap((r) => r.supersedes ?? []));
  const query = (opts.paths ?? []).filter((p) => typeof p === "string").map(normPath).filter(Boolean);
  const ranked = records
    .map((r, i) => ({ r, i, tier: tierOf(r, opts.item, query), at: r.at ?? "" }))
    .filter((x) => !superseded.has(x.r.id))
    .sort((a, b) => b.tier - a.tier || (a.at < b.at ? 1 : a.at > b.at ? -1 : 0) || b.i - a.i);
  const selected: MemoryRecord[] = [];
  // renderLearnings' length is order-independent: Σ line lengths + one "\n" between lines.
  let chars = 0;
  for (const { r } of ranked) {
    const next = chars + (selected.length ? 1 : 0) + formatLearning(r).length;
    if (Math.ceil(next / 4) > opts.tokenBudget) continue;
    selected.push(r);
    chars = next;
  }
  return selected;
}

/** Render records as memory.md-format lines, oldest→newest (by `at`; stable), joined with "\n". */
export function renderLearnings(records: MemoryRecord[]): string {
  return [...records]
    .sort((a, b) => ((a.at ?? "") < (b.at ?? "") ? -1 : (a.at ?? "") > (b.at ?? "") ? 1 : 0))
    .map(formatLearning)
    .join("\n");
}

/**
 * True when memory.md already holds a learning of `kind` for `item`. The acceptance finisher
 * uses this as an idempotency guard: `appendLearning` is append-only (not idempotent), so a
 * crash AFTER the write but BEFORE its durable flag saves would otherwise re-append a duplicate
 * on resume. Checking the file (not the flag) makes the memory step exactly-once even when the
 * flag-save is lost. Reads the live entries (post-summary-collapse), so a recent passed line is
 * always seen.
 */
export async function hasLearning(paths: Paths, item: string, kind: LearningKind): Promise<boolean> {
  const text = await readText(paths.memory);
  if (!text) return false;
  const needle = `${item} · ${kind.toUpperCase()}:`;
  return splitMemory(text).entries.some((ln) => ln.includes(needle));
}

/**
 * Distinguishing marker every distilled-technique `note` line begins with, so its once-only dedup
 * can key on THIS (not the `note` kind, which the abandonment/blocked/escalation/inconclusive
 * learnings also use). Read this in memory.md as `… · NOTE: technique: <what fixed it>`.
 */
export const TECHNIQUE_MARKER = "technique:";
/** Hard char cap on a distilled technique detail (marker included). Small — it's one transferable line. */
export const TECHNIQUE_CAP = 200;

/** Durable item state the pure distiller reads — item id, terminal status, last report, attempt ledger. */
export interface TechniqueInput {
  item: string;
  status: "passed" | "failed";
  lastReport?: string;
  attempts?: { round: number; approach: string; failure: string }[];
}

// A whole sentence that is pure bookkeeping (score/cost/round tally) — never transferable, dropped.
const BOOKKEEPING_SENTENCE = /\b(scored?|accepted in round|budget|spent|pivot)\b|\$\s*\d/i;
// Residual score/cost tokens scrubbed from a surviving sentence, defensively (the token "score" and
// any score-adjacent number never leak, but legitimate non-score numbers — "2 passes", an API name — stay).
const SCORE_TOKENS: RegExp[] = [
  /\bscored?\b[^.;\n]*?\b\d+\b/gi, // "scored 87", "score of 87"
  /\bscored?\b/gi,
  /\$\s*\d[\d,]*(?:\.\d+)?/g, // "$0.41"
];
// Substrings that hint a sentence describes HOW something was fixed/built (a transferable technique),
// used only to RANK candidate sentences so the salient one survives the 2-line cap.
const TECHNIQUE_HINTS = [
  "fix", "use", "add", "seed", "annotat", "guard", "wrap", "mock", "stub", "apply", "await",
  "order", "before", "after", "inject", "actor", "cap", "redact", "dedup", "key", "escape",
  "handle", "ensure", "call", "assert", "pattern", "approach", "replace", "strip", "match",
  "parse", "race", "timeout", "flag", "hook", "gate", "await", "isolate", "reset",
];

const sentencesOf = (text: string): string[] =>
  text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

const hintScore = (s: string): number => {
  const lc = s.toLowerCase();
  return TECHNIQUE_HINTS.reduce((n, h) => n + (lc.includes(h) ? 1 : 0), 0);
};

const scrubScore = (s: string): string => {
  let out = s;
  for (const re of SCORE_TOKENS) out = out.replace(re, "");
  return out.replace(/\s{2,}/g, " ").replace(/\s+([.;,])/g, "$1").trim();
};

/**
 * Pure, deterministic technique distiller: from ONLY durable item state (id, terminal status, the
 * generator's last report, the attempt ledger) return a single 1–2-line transferable TECHNIQUE — what
 * FIXED (or was tried on) the item — marked with `TECHNIQUE_MARKER` and capped to `TECHNIQUE_CAP`, or
 * `null` when there's nothing to distill (empty/absent report AND no attempts, or only bookkeeping).
 * No model call, no randomness, no clock — identical input always yields an identical string. The
 * output never carries the token "score", bookkeeping phrasing, or a score-adjacent number, but does
 * NOT strip legitimate non-score numbers (an API name, "2 passes").
 */
export function distillTechnique(input: TechniqueInput): string | null {
  // Both durable fields feed the distiller: the last report first, then each recorded attempt's
  // approach/failure — so a FAILED item with an empty report still distills from its history.
  const sources: string[] = [];
  if (input.lastReport?.trim()) sources.push(input.lastReport);
  for (const a of input.attempts ?? []) {
    if (a.approach?.trim()) sources.push(a.approach);
    else if (a.failure?.trim()) sources.push(a.failure);
  }
  if (sources.length === 0) return null;

  const candidates = sentencesOf(sources.join(" ")).filter((s) => !BOOKKEEPING_SENTENCE.test(s));
  if (candidates.length === 0) return null;

  // Rank by technique-hint density (stable index tie-break for determinism), keep the top 2, then
  // restore their original order so the line reads naturally and preserves the distinctive terms.
  const ranked = candidates
    .map((s, i) => ({ s, i, score: hintScore(s) }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, 2)
    .sort((a, b) => a.i - b.i)
    .map((x) => x.s);

  const body = scrubScore(ranked.join(" "));
  if (!body) return null;
  const detail = `${TECHNIQUE_MARKER} ${body}`;
  return detail.length > TECHNIQUE_CAP ? detail.slice(0, TECHNIQUE_CAP).trimEnd() : detail;
}

/**
 * True when memory.md already holds a live entry that contains EVERY one of `needles` (a generic,
 * file-based dedup guard). The conduct cross-unit learning writer keys on this — e.g. `runId + unitId +
 * outcome` for a terminal line — so a resume replaying the same transition never double-appends, while
 * two different runs (distinct runId needle) always both append. File-based (not a flag), so it holds
 * across a crash. Reads the live entries (post-summary-collapse). Never throws — an unreadable/absent
 * file returns `false` (treat as "not present", let the append proceed).
 */
export async function hasLearningLine(paths: Paths, needles: string[]): Promise<boolean> {
  try {
    const text = await readText(paths.memory);
    if (!text) return false;
    return splitMemory(text).entries.some((ln) => needles.every((n) => ln.includes(n)));
  } catch {
    return false;
  }
}

/**
 * True when memory.md already holds a distilled-technique `note` (a `TECHNIQUE_MARKER` line) for
 * `item`. The terminal distillation uses this as its once-only idempotency guard — keyed on the
 * MARKER, not `hasLearning(item, "note")`, which would collide with the other `note` learnings and
 * let an unrelated note suppress the technique (or a resume double-append it). File-based, so it
 * holds even when a durable flag save was lost to a crash.
 */
export async function hasTechniqueNote(paths: Paths, item: string): Promise<boolean> {
  const text = await readText(paths.memory);
  if (!text) return false;
  const needle = `${item} · NOTE:`;
  return splitMemory(text).entries.some((ln) => ln.includes(needle) && ln.includes(TECHNIQUE_MARKER));
}

/** Read memory.md back as injectable text (most-recent-first cap by chars). Returns "" if empty. */
export async function readMemory(paths: Paths, caps: MemoryCaps = DEFAULT_CAPS): Promise<string> {
  const text = await readText(paths.memory);
  if (!text) return "";
  const { summary, entries } = splitMemory(text);
  const lines = [summary, ...entries].filter(Boolean) as string[];
  if (lines.length === 0) return "";
  let out = lines.join("\n");
  if (out.length > caps.maxChars) out = out.slice(out.length - caps.maxChars);
  return out;
}

/**
 * Wrap memory text as a prompt section for the autonomous roles. Pure, so the
 * prompt-assembly is testable. Returns "" when there is nothing to inject.
 */
export function memorySection(memoryText: string): string {
  if (!memoryText.trim()) return "";
  return `\nPRIOR LEARNINGS (durable memory from earlier items/runs — heed these; do not repeat past mistakes):\n---\n${memoryText.trim()}\n---\n`;
}
