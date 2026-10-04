import { truncateEvidence } from "./feedback.ts";
import { holdoutLines, redactHoldout } from "./holdout.ts";
import type { Verdict } from "./types.ts";

/**
 * Structured evidence on verdict assertions (U6) — the single choke point both verdict paths
 * (interactive `parseVerdict` in roleRun.ts, autonomous `evaluate.ts`) parse, redact and render
 * through.
 *
 * Beyond the required free-text `evidence`, a FAILED (or un-run) assertion may carry `expected`
 * (what the contract required), `actual` (what was observed), `repro` (the exact command/steps
 * that show the failure) and `files` (relevant paths, optionally `path:line`) — so the generator
 * reads what was expected, what happened and how to reproduce it instead of reverse-engineering
 * them from prose. All optional: an absent field is OMITTED from the assertion object (never set
 * to `undefined`), so a verdict without them renders byte-identically to before.
 */

export type VerdictAssertion = Verdict["assertions"][number];
type StructuredEvidence = Pick<VerdictAssertion, "expected" | "actual" | "repro" | "files">;

/** Per-field char cap on each structured STRING field (parse time). */
export const STRUCTURED_FIELD_MAX_CHARS = 2000;
/** `files`: at most this many entries survive parsing… */
export const STRUCTURED_FILES_MAX = 20;
/** …each capped at this many chars. */
export const STRUCTURED_FILE_MAX_CHARS = 300;

const STRING_FIELDS = ["expected", "actual", "repro"] as const;

/** Parse + sanitize the structured fields off a raw (model-authored) assertion object. Wrong types
 *  and empty/whitespace-only values are DROPPED, strings are capped, `files` is filtered to
 *  non-empty strings and bounded — never throws, whatever `raw` is. */
export function structuredEvidenceFrom(raw: unknown): StructuredEvidence {
  const out: StructuredEvidence = {};
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;
  for (const key of STRING_FIELDS) {
    const v = r[key];
    if (typeof v === "string" && v.trim()) out[key] = v.slice(0, STRUCTURED_FIELD_MAX_CHARS);
  }
  if (Array.isArray(r.files)) {
    const files = r.files
      .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
      .slice(0, STRUCTURED_FILES_MAX)
      .map((f) => f.slice(0, STRUCTURED_FILE_MAX_CHARS));
    if (files.length) out.files = files;
  }
  return out;
}

/** A parse-capped value can end mid-way through a holdout line, leaving a FRAGMENT that full-line
 *  redaction can't match. When the raw value hit its cap (`wasCapped`, judged BEFORE redaction
 *  changes its length), redact a trailing prefix (≥ 8 chars) of any holdout line. Uncapped values
 *  are returned unchanged. */
function redactCappedTail(value: string, wasCapped: boolean, holdoutText: string): string {
  if (!wasCapped) return value;
  for (const line of holdoutLines(holdoutText)) {
    for (let k = Math.min(line.length - 1, value.length); k >= 8; k--) {
      if (value.endsWith(line.slice(0, k))) return value.slice(0, value.length - k) + "[redacted: holdout]";
    }
  }
  return value;
}

/** Rebuild an assertion to the EXACT schema (id, pass, evidence + the structured fields actually
 *  present — no spread, so no stray model-authored key survives), holdout-redacting evidence and
 *  every structured field, including each `files` entry. Each field's redaction sits on its own
 *  tagged line so a mutation test can knock out exactly one field's redaction. */
export function redactAssertion(a: VerdictAssertion, holdoutText: string): VerdictAssertion {
  const h = holdoutText;
  const S = STRUCTURED_FIELD_MAX_CHARS;
  const F = STRUCTURED_FILE_MAX_CHARS;
  return {
    id: a.id,
    pass: a.pass,
    evidence: redactHoldout(String(a.evidence ?? ""), h), // redact:evidence
    ...(a.expected !== undefined ? { expected: redactCappedTail(redactHoldout(a.expected, h), a.expected.length >= S, h) } : {}), // redact:expected
    ...(a.actual !== undefined ? { actual: redactCappedTail(redactHoldout(a.actual, h), a.actual.length >= S, h) } : {}), // redact:actual
    ...(a.repro !== undefined ? { repro: redactCappedTail(redactHoldout(a.repro, h), a.repro.length >= S, h) } : {}), // redact:repro
    ...(a.files !== undefined ? { files: collapseIfJoinLeaks(a.files.map((f) => redactCappedTail(redactHoldout(f, h), f.length >= F, h)), (s) => redactHoldout(s, h)) } : {}), // redact:files
  };
}

/** `files` renders JOINED (`a, b`), so a holdout line containing `, ` split across two entries
 *  would escape per-entry redaction yet reassemble on render. If redacting the joined form changes
 *  it, collapse to that single redacted entry. */
function collapseIfJoinLeaks(files: string[], redact: (s: string) => string): string[] {
  const joined = files.join(", ");
  const redacted = redact(joined);
  return redacted === joined ? files : [redacted];
}

/** Sub-line labels in their fixed render order. */
const SUB_FIELDS = ["expected", "actual", "repro", "files"] as const;

/**
 * Render an assertion BLOCK: element 0 is the (possibly truncated) evidence text — the caller
 * composes its own `#id: ` / `- #id: ` prefix, placeholder and suffix around it — followed by one
 * indented sub-line per PRESENT structured field, in fixed order (`  expected: …`, `  actual: …`,
 * `  repro: …`, `  files: a, b`).
 *
 * `budget` bounds the block's TOTAL retained content (evidence + each sub-line's value, `files` as
 * the joined `a, b` string; labels, prefix and `TRUNCATION_MARKER` don't count). Allocation is
 * max-min fair (water-fill): values that fit their fair share are kept whole, the rest split what
 * remains via `truncateEvidence`. With no structured field the evidence gets the whole budget —
 * exactly `truncateEvidence(evidence, budget)`. `undefined` = uncapped (verbatim).
 */
export function structuredEvidenceLines(a: VerdictAssertion, budget: number | undefined): string[] {
  const labels: string[] = ["evidence"];
  const values: string[] = [a.evidence ?? ""];
  for (const key of SUB_FIELDS) {
    const v = key === "files" ? a.files?.join(", ") : a[key];
    if (v === undefined) continue;
    labels.push(key);
    values.push(v);
  }
  const rendered = budget === undefined ? values : waterFill(values, budget);
  return rendered.map((v, i) => (i === 0 ? v : `  ${labels[i]}: ${v}`));
}

/** A persisted-markdown bullet (verdict files, interactive `pause.md`): `- #id: evidence` plus any
 *  structured sub-lines, UNCAPPED — exactly the old single-line bullet when none are set. */
export function assertionBullet(a: VerdictAssertion): string {
  const [evidence, ...sub] = structuredEvidenceLines(a, undefined);
  return [`- #${a.id}: ${evidence}`, ...sub].join("\n");
}

/** Max-min fair truncation of `values` to a total kept length ≤ `budget`. */
function waterFill(values: string[], budget: number): string[] {
  const shares = new Map<number, number>();
  const order = values.map((v, i) => ({ i, len: v.length })).sort((x, y) => x.len - y.len);
  let remaining = Math.max(0, budget);
  order.forEach(({ i, len }, n) => {
    const share = Math.min(len, Math.floor(remaining / (order.length - n)));
    shares.set(i, share);
    remaining -= share;
  });
  return values.map((v, i) => truncateEvidence(v, shares.get(i) ?? 0));
}
