/**
 * Robust JSON extraction from noisy LLM output. Real agent transcripts (especially
 * an evaluator that runs many commands) contain dozens of ``` fences and incidental
 * JSON snippets, so "grab the last fenced block" is unreliable. We collect ALL
 * parseable JSON values (from fenced blocks AND a string-aware balanced scan) and
 * let callers pick by shape.
 */

function tryParse<T>(s: string): T | null {
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
}

/** Every parseable JSON object/array found in the text, in source order. */
export function extractAllJson(text: string): unknown[] {
  const out: unknown[] = [];

  // 1) Fenced ``` blocks (with or without a language tag).
  for (const m of text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
    const parsed = tryParse(m[1]!.trim());
    if (parsed !== null && typeof parsed === "object") out.push(parsed);
  }

  // 2) String-aware balanced scan for top-level { } and [ ] regions. Tracks string
  //    literals/escapes so braces inside strings don't throw off the balance.
  for (let i = 0; i < text.length; i++) {
    const open = text[i];
    if (open !== "{" && open !== "[") continue;
    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === open) depth++;
      else if (c === close) {
        depth--;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end > i) {
      const parsed = tryParse(text.slice(i, end + 1));
      if (parsed !== null && typeof parsed === "object") {
        out.push(parsed);
        i = end; // skip past this region
      }
    }
  }

  return out;
}

/** The last parseable JSON value (back-compat default). */
export function extractJson<T = unknown>(text: string): T | null {
  const all = extractAllJson(text);
  return all.length ? (all[all.length - 1] as T) : null;
}

/** The last parseable JSON value that matches a shape predicate (e.g. a verdict). */
export function extractJsonWhere<T = unknown>(text: string, pred: (v: any) => boolean): T | null {
  const all = extractAllJson(text);
  for (let i = all.length - 1; i >= 0; i--) {
    if (pred(all[i])) return all[i] as T;
  }
  return null;
}

/** How a line carries a marker: alone on it (`own-line`), or closing it after a completed sentence
 *  (`closing`). `start` is the offset where the marker part begins (after the sentence's punctuation),
 *  so a caller can strip just the marker and keep the sentence. */
export interface MarkerMatch {
  form: "own-line" | "closing";
  start: number;
}

/**
 * THE marker rule — one function behind both `hasMarker` (build-loop negotiation) and the envelope's
 * `parseContractAgreement`. A false agreement is worse than a false rejection, so it is narrow:
 *
 *  - `own-line`: the marker alone on its line, tolerant of the decoration an evaluator adds around an
 *    otherwise-clean marker (leading list/quote/emphasis, trailing whitespace/punctuation/emphasis):
 *    `CONTRACT: AGREED.`, `**CONTRACT: AGREED**`, `> CONTRACT: AGREED.`. Backticks are NOT
 *    decoration: they QUOTE the marker (a judge citing the token it would emit), so a backtick-wrapped
 *    marker is refused even alone on its line, with or without a list/quote prefix or emphasis.
 *  - `closing`: the marker CLOSES the line right after a completed sentence — only whitespace or
 *    emphasis between the sentence's `.`/`!`/`?` and the marker, only terminal punctuation/emphasis
 *    after it: `I found no gap in revision 3. **CONTRACT: AGREED.**` (read as a rejection before).
 *
 * Refused: a negated, quoted (backticks/quotation marks), conditional or mid-sentence mention, one
 * after a colon or comma, and one followed by words — `not CONTRACT: AGREED yet`, `Not CONTRACT:
 * AGREED.`, ``The marker is `CONTRACT: AGREED`.``, `CONTRACT: AGREED, pending fixes`.
 */
export function matchMarkerLine(line: string, marker: string, opts: { ignoreCase?: boolean } = {}): MarkerMatch | null {
  const esc = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const flags = opts.ignoreCase ? "i" : "";
  // No backtick in either class: a backtick quotes the marker, it does not decorate it.
  const lead = "[\\s>#*_-]*"; // leading whitespace / list / quote / emphasis decoration
  const trail = "[\\s.!?,;:*_)\\]]*"; // trailing whitespace / punctuation / closing emphasis
  if (new RegExp("^" + lead + esc + trail + "$", flags).test(line)) return { form: "own-line", start: 0 };
  // Closing form: no quote/backtick/comma may touch the marker, and the text before it must END a
  // sentence. The lazy prefix keeps the first marker occurrence that closes the line.
  const closing = new RegExp("^(.*?[.!?])([\\s*_]*" + esc + "[\\s.!?*_]*)$", flags).exec(line);
  if (closing && /[^\s>#*_`.!?-]/.test(closing[1]!) && !NEGATION_SENTENCE.test(lastSentence(closing[1]!))) {
    return { form: "closing", start: closing[1]!.length };
  }
  return null;
}

/** A sentence that is ONLY a refusal ("Not yet.", "No!", "**Never.**") — a marker after it is a
 *  negation, not an agreement, even though it technically closes the line after a sentence. */
const NEGATION_SENTENCE = /^(?:not(?: yet| quite| really| agreed| ready)?|no(?:pe| way)?|never|rejected|disagree)[.!?]+$/i;

/** The last sentence of `prefix` (which ends in `.`/`!`/`?`), stripped of emphasis decoration. */
function lastSentence(prefix: string): string {
  const body = prefix.replace(/[.!?]+$/, "");
  const start = Math.max(body.lastIndexOf("."), body.lastIndexOf("!"), body.lastIndexOf("?")) + 1;
  return prefix.slice(start).replace(/[\s>#*_`-]/g, " ").trim().replace(/\s+/g, " ");
}

/**
 * Does the model output contain an explicit agreement marker that closes a line — alone on it, or
 * right after a completed sentence? See {@link matchMarkerLine} for the one shared rule.
 */
export function hasMarker(text: string, marker: string): boolean {
  return (text ?? "").split(/\r?\n/).some((line) => matchMarkerLine(line, marker) !== null);
}
