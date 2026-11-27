import type { AssertionId } from "./types.ts";

const INTEGER_LITERAL_RE = /^[+-]?\d+$/;

/** The only shape a NON-integer id may take: a short label (`6b`, `H4`, `A-12`, `R2.1`). The id is
 *  evaluator-authored and rendered as `#<id>:` into generator feedback, verdict files, the attempt
 *  ledger, stop reports and the MCP payload, so free text here would be a holdout channel that
 *  bypasses every field redaction — anything longer, or with spaces/`:`/other punctuation, is never
 *  kept verbatim. */
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,32}$/;

/** Is `id` a string label that may be kept and rendered verbatim? */
export function isSafeAssertionId(id: string): boolean {
  return SAFE_ID_RE.test(id);
}

/**
 * Canonicalize a model-emitted assertion id. Evaluators emit plain integers (`7`), numeric
 * strings (`"7"`), and sub-assertion / holdout labels (`"6b"`, `"H4"`). Integers (number or
 * integer-literal string) become a NUMBER; a short safe label (`SAFE_ID_RE`) is kept verbatim; any
 * OTHER non-empty string (too long, spaces, `:`…) is replaced by `position` — a stable positional id
 * the caller picks (`verdictAssertionIds`: the 1-based index, or the next integer free of every other
 * id in the verdict) — and is never kept as raw text (`0` when the caller has no position). Anything unusable (missing, null, empty, NaN, non-integer number, object) → `0`,
 * preserving the historical `?? 0` fallback for a missing id.
 */
export function normalizeAssertionId(raw: unknown, position?: number): AssertionId {
  if (typeof raw === "number") return Number.isInteger(raw) ? raw : 0;
  if (typeof raw !== "string") return 0;
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  if (INTEGER_LITERAL_RE.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isSafeInteger(n)) return n;
  }
  return isSafeAssertionId(trimmed) ? trimmed : (position ?? 0);
}

/** Normalize a parsed verdict's assertion ids together — the ONE place a positional fallback is
 *  assigned (both verdict parsers call it, so feedback, verdict files and the MCP payload all see the
 *  same ids). An unsafe id gets its 1-based index when that is FREE, else the next unused integer
 *  above it: a fallback never equals (by `assertionKey`) any kept id in the same verdict, nor another
 *  fallback, so `assertionKeySet` never collapses two assertions. Deterministic for a given verdict.
 *  `resolve` maps an id that REFERENCES one of these assertions (an un-run id list entry) to the same
 *  normalized id — so an unsafe raw id listed as un-run still lands on its assertion's fallback id
 *  instead of being dropped. */
export function verdictAssertionIds(rawIds: readonly unknown[]): { ids: AssertionId[]; resolve: (raw: unknown) => AssertionId } {
  // NaN marks "unsafe, needs a fallback" (no real id normalizes to NaN); every kept id is reserved first.
  const kept = rawIds.map((raw) => normalizeAssertionId(raw, NaN));
  const taken = new Set(kept.filter((id) => !(typeof id === "number" && Number.isNaN(id))).map(assertionKey));
  const ids = kept.map((id, i) => {
    if (!(typeof id === "number" && Number.isNaN(id))) return id;
    let fallback = i + 1;
    while (taken.has(assertionKey(fallback))) fallback++;
    taken.add(assertionKey(fallback));
    return fallback;
  });
  const byRaw = new Map<string, AssertionId>();
  rawIds.forEach((raw, i) => {
    if (typeof raw === "string" && !byRaw.has(raw.trim())) byRaw.set(raw.trim(), ids[i]!);
  });
  const resolve = (raw: unknown): AssertionId => {
    const hit = typeof raw === "string" ? byRaw.get(raw.trim()) : undefined;
    return hit !== undefined ? hit : normalizeAssertionId(raw);
  };
  return { ids, resolve };
}

/** The ONE comparison key for an assertion id — two ids are the same assertion iff keys match. */
export function assertionKey(id: AssertionId): string {
  return String(id);
}

/** Set of keys for a list of ids — the by-key stand-in for `new Set(ids)` membership tests. */
export function assertionKeySet(ids: readonly AssertionId[] | undefined): Set<string> {
  return new Set((ids ?? []).map(assertionKey));
}

/** Normalize + dedupe (by key) a model-emitted un-run id list, dropping `0` and negative numbers
 *  (no usable id) while keeping safe string ids. `resolve` (from `verdictAssertionIds`) maps an
 *  unsafe raw id onto its assertion's positional id; without it an unsafe id is dropped. */
export function normalizeUnrunIds(arr: unknown, resolve: (raw: unknown) => AssertionId = normalizeAssertionId): AssertionId[] {
  if (!Array.isArray(arr)) return [];
  const seen = new Set<string>();
  const out: AssertionId[] = [];
  for (const raw of arr) {
    const id = resolve(raw);
    if (typeof id === "number" && id <= 0) continue;
    const key = assertionKey(id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(id);
  }
  return out;
}
