import { assertionKey, normalizeAssertionId } from "./assertionId.ts";
import { redactAssertionId } from "./structuredEvidence.ts";
import type { AssertionId, ExerciseStatus } from "./types.ts";
import { DEFAULT_MAX_UNRUN_FRACTION, unrunShareFromCounts } from "./unrunShare.ts";
import type { EffectiveEvaluatorMode } from "./evaluatorMode.ts";

/** The decision inputs behind a verdict — the same ones both verdict parsers gate the pass on. */
export interface FailReasonInput {
  /** The FINAL verdict. A pass has no reason. */
  verdict: "pass" | "fail";
  /** The model's own verdict; undefined when it produced no parseable verdict. */
  modelVerdict?: "pass" | "fail";
  weightedTotal: number;
  threshold: number;
  exerciseStatus?: ExerciseStatus;
  assertionCount: number;
  unrunAssertionIds?: readonly AssertionId[];
  /** `evaluator.maxUnrunFraction` — above this un-run share the verdict is `ungraded` (default 0.5;
   *  not in `inspect`, see `evaluatorMode`). */
  maxUnrunFraction?: number;
  /** The build loop's observed-run gate demoted a pass that no `mcp__exercise__` call backed. */
  unobservedPass?: boolean;
  /** Artifact files the evaluator wrote (and the harness reverted) during the exercise. */
  integrityViolations?: number;
  /** Submodules the evaluator changed during the exercise — counted apart from artifact files. */
  integritySubmodules?: number;
  /** Ids are holdout-redacted against this (a no-op on ids the caller already redacted). */
  holdoutText?: string;
  /** The EFFECTIVE evaluator mode — in `inspect` a mostly-un-run verdict is not `ungraded`. */
  evaluatorMode?: EffectiveEvaluatorMode;
  /** The contract test gates the evidence bundle never saw finish (`unfinishedTestGates`). */
  unfinishedTestGates?: readonly string[];
  /** Role-run evaluator with conductor evidence: how many verdict assertions the judge graded from it.
   *  At least one, and every other assertion un-run ⇒ the `conductor evidence only` cause
   *  ({@link conductorEvidenceOnly}). */
  conductorEvidenceCount?: number;
}

/** fk-unrun: the verdict rests on conductor evidence ONLY — at least one of `total` assertions lifted
 *  and every other one un-run, so nothing the harness or the judge ran or read backs any of them.
 *  The ONE rule `parseVerdictDecision` (roleRun.ts) gates the pass on and {@link failReason} names. */
export function conductorEvidenceOnly(lifted: number, unrun: number, total: number): boolean {
  return total > 0 && lifted > 0 && lifted + unrun >= total;
}

/** At most this many un-run ids are named; the rest are counted. */
const MAX_IDS = 10;

/** One decimal, so a float total never renders as `83.90000000001`. */
function num(n: number): string {
  return String(Math.round(n * 10) / 10);
}

/** Normalize (an unsafe id is dropped), holdout-redact, dedupe, and cap — the `#<id>` list. */
function idList(ids: readonly AssertionId[], holdoutText: string): string {
  const seen = new Set<string>();
  const safe: AssertionId[] = [];
  for (const raw of ids) {
    const id = normalizeAssertionId(raw);
    if (id === 0 || seen.has(assertionKey(id))) continue;
    seen.add(assertionKey(id));
    safe.push(redactAssertionId(id, holdoutText));
  }
  const shown = safe.slice(0, MAX_IDS).map((id) => `#${id}`).join(", ");
  return safe.length > MAX_IDS ? `${shown} (+${safe.length - MAX_IDS} more)` : shown;
}

/**
 * Why a verdict is `fail`, as one short line computed by the HARNESS from the decision inputs —
 * assertion ids and numbers only, never assertion text, so it carries no holdout content. A model
 * `pass` the harness forced to `fail` reads as an override:
 * `overridden to fail: exercise blocked; un-run #5, #6 (model said pass, 83.9 ≥ 75)`.
 * Undefined for a pass.
 */
export function failReason(input: FailReasonInput): string | undefined {
  if (input.verdict === "pass") return undefined;
  const { modelVerdict, weightedTotal, threshold } = input;
  const unrun = input.unrunAssertionIds ?? [];
  const blocked = input.exerciseStatus === "blocked";
  const max = input.maxUnrunFraction ?? DEFAULT_MAX_UNRUN_FRACTION;
  const share = unrunShareFromCounts(new Set(unrun.map(assertionKey)).size, input.assertionCount, max, input.evaluatorMode);
  const allUnrun = share.allUnrun;
  const meets = weightedTotal >= threshold;

  const causes: string[] = [];
  if (modelVerdict === undefined) causes.push("no parseable verdict");
  else if (modelVerdict !== "pass") causes.push("model said fail");
  if (modelVerdict !== undefined && !meets) causes.push(`below threshold (${num(weightedTotal)} < ${num(threshold)})`);
  if (blocked) causes.push("exercise blocked");
  if (allUnrun) causes.push("every assertion un-run");
  // A blocked exercise already names its un-run ids; `ungraded` is the cause only when it isn't.
  else if (share.ungraded && !blocked) causes.push(`ungraded: ${share.unrun}/${share.total} assertions un-run (> ${Math.round(max * 100)}%)`);
  const ids = blocked || allUnrun ? idList(unrun, input.holdoutText ?? "") : "";
  if (ids) causes.push(`un-run ${ids}`);
  const lifted = Math.min(input.conductorEvidenceCount ?? 0, input.assertionCount);
  if (conductorEvidenceOnly(lifted, share.unrun, input.assertionCount)) {
    const rest = share.unrun > 0 ? `, ${share.unrun} un-run` : "";
    causes.push(`conductor evidence only: ${lifted}/${input.assertionCount} assertions rest on conductor evidence${rest}`);
  }
  if (input.unobservedPass) causes.push("unobserved pass (no mcp__exercise__ activity)");
  const unfinished = input.unfinishedTestGates ?? [];
  if (unfinished.length) {
    const more = unfinished.length > 3 ? ` (+${unfinished.length - 3} more)` : "";
    causes.push(`unfinished test gate: ${unfinished.slice(0, 3).join("; ")}${more}`);
  }
  const integrity: string[] = [];
  if (input.integrityViolations) integrity.push(`${input.integrityViolations} artifact file(s) reverted`);
  if (input.integritySubmodules) integrity.push(`${input.integritySubmodules} submodule(s) changed`);
  if (integrity.length) causes.push(`integrity violation (${integrity.join(", ")})`);
  if (!causes.length) causes.push("no cause recorded");

  return modelVerdict === "pass"
    ? `overridden to fail: ${causes.join("; ")} (model said pass${meets ? `, ${num(weightedTotal)} ≥ ${num(threshold)}` : ""})`
    : `fail: ${causes.join("; ")}`;
}

/** The verdict-markdown line that goes right under `- verdict:` — empty for a pass. */
export function failReasonLine(reason: string | undefined): string {
  return reason ? `- fail reason: ${reason}\n` : "";
}
