import path from "node:path";

/**
 * The ONE validator for model-produced / hand-edited work-item and conduct-unit ids.
 *
 * An id is joined into on-disk paths (`.sparra/contracts/<id>.contract.md`, verdict/review/stop-report
 * files, `.sparra/runs/<run>/<id>/attempts.jsonl`, conduct's `<runDir>/<id>/`), so it must be a single
 * safe path segment — never `..`, a separator, or an absolute path. Default-deny allowlist: starts with
 * an alphanumeric, then `[A-Za-z0-9._-]`, at most {@link SAFE_ID_MAX} chars, and no `..` anywhere.
 * Anything else (a non-string, `""`, `.`, `..`, `a/b`, `../../x`, an over-long id) is replaced by a
 * collision-free positional fallback (`item-NNN` / `unit-NNN`) in {@link assignSafeIds}.
 */
export const SAFE_ID_MAX = 64;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** True when `id` is a string that is safe to use as a single path segment. */
export function isSafeId(id: unknown): id is string {
  return typeof id === "string" && id.length <= SAFE_ID_MAX && SAFE_ID_RE.test(id) && !id.includes("..");
}

export interface SafeIdAssignment {
  /** The final id per input entry (same order/length as the input). */
  ids: string[];
  /** Each entry's `dependsOn` with remapped references rewritten (non-string refs dropped). */
  dependsOn: string[][];
  /** One line per replaced id / dropped reference, naming it. */
  warnings: string[];
}

/** The raw-id key a `dependsOn` reference could have used for an entry (strings verbatim, numbers stringified). */
function rawKey(id: unknown): string | undefined {
  if (typeof id === "string") return id;
  if (typeof id === "number" && Number.isFinite(id)) return String(id);
  return undefined;
}

/**
 * Validate every entry's id and assign a fallback `<prefix>-NNN` to each unsafe one. A fallback starts
 * at the entry's 1-based position and skips any id already in use (a valid id in the same list, or an
 * earlier fallback), so it never equals another id. A `dependsOn` reference naming a replaced raw id
 * follows the remap (the FIRST entry with that raw id, matching depGraph's keep-first duplicate rule);
 * a reference that is not a raw id but would now bind to a fresh fallback is dropped, so a remap never
 * invents an edge. Other unknown references pass through for depGraph to report. Pure.
 */
export function assignSafeIds(
  entries: ReadonlyArray<{ id?: unknown; dependsOn?: unknown }>,
  prefix: "item" | "unit"
): SafeIdAssignment {
  const warnings: string[] = [];
  const used = new Set<string>();
  for (const e of entries) if (isSafeId(e.id)) used.add(e.id);
  const validRaw = new Set(used);

  const remap = new Map<string, string>();
  const fallbacks = new Set<string>();
  const ids = entries.map((e, i) => {
    if (isSafeId(e.id)) return e.id;
    let n = i + 1;
    let candidate = `${prefix}-${String(n).padStart(3, "0")}`;
    while (used.has(candidate)) candidate = `${prefix}-${String(++n).padStart(3, "0")}`;
    used.add(candidate);
    fallbacks.add(candidate);
    const key = rawKey(e.id);
    if (key !== undefined && !validRaw.has(key) && !remap.has(key)) remap.set(key, candidate);
    warnings.push(`unsafe ${prefix} id ${JSON.stringify(e.id ?? null)} replaced with "${candidate}".`);
    return candidate;
  });

  const dependsOn = entries.map((e, i) => {
    const raw = Array.isArray(e.dependsOn) ? e.dependsOn : [];
    const out: string[] = [];
    for (const d of raw) {
      const key = rawKey(d);
      if (key === undefined) continue;
      if (validRaw.has(key)) out.push(key);
      else if (remap.has(key)) out.push(remap.get(key)!);
      else if (fallbacks.has(key)) warnings.push(`${ids[i]}: dropped dependency "${key}" — it names no input id (only a generated fallback).`);
      else out.push(key);
    }
    return out;
  });
  return { ids, dependsOn, warnings };
}

/**
 * Defense-in-depth for every id-joining path helper: join `segments` under `base` and THROW unless
 * each segment is one plain path component (no separator, NUL, `.` or `..`) and the result lies
 * strictly inside `base`. A validated id always passes; this only fires when an unvalidated value
 * reached a path sink.
 */
export function containedJoin(base: string, ...segments: string[]): string {
  const out = path.join(base, ...segments);
  const rel = path.relative(base, out);
  const badSegment = segments.some((s) => !s || s === "." || s === ".." || /[/\\\0]/.test(s));
  if (badSegment || !rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`refusing a path outside ${base}: ${JSON.stringify(segments.join("/"))} is not a single safe segment`);
  }
  return out;
}
