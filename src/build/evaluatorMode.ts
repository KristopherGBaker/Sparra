import type { EvaluatorMode, ExerciseMechanism } from "../config.ts";

/**
 * `evaluator.mode` — HOW the judge obtains its evidence (never what "done" means). `exercise.mechanism`
 * stays HOW the artifact is driven; this picks who executes the gates:
 *   - `exercise` — the evaluator runs them itself (the classic path, byte-identical);
 *   - `evidence` — the harness runs them (`src/build/evidence.ts`; a failing gate gets one rerun) and
 *     the judge grades the bundle;
 *   - `inspect`  — read-only: nothing is executed, runtime-only assertions go un-run. The un-run SHARE
 *     rule (`evaluator.maxUnrunFraction`) does not make it ungraded, so its verdict says it judged by
 *     reading ({@link inspectReadingLine}).
 * `auto` resolves PER EVALUATOR ATTEMPT (a backend fallback re-resolves). PURE — no I/O.
 */

/** A mode the evaluator actually runs in (`auto` resolved away). */
export type EffectiveEvaluatorMode = Exclude<EvaluatorMode, "auto">;

/** What every evaluator result records: the requested mode, the one it ran in, and why (`auto` only). */
export interface EvaluatorModeResolution {
  requested: EvaluatorMode;
  effective: EffectiveEvaluatorMode;
  reason?: string;
}

/** The mechanisms whose exercise flows through a driver only the judge can operate (a browser, a
 *  simulator, a desktop) — a harness-run command bundle can't stand in for them. */
const JUDGE_DRIVEN_MECHANISMS: readonly ExerciseMechanism[] = ["web", "ios", "computer-use"];

export const AUTO_REASON_IN_PROCESS_MCP = "the evaluator backend hosts the in-process exercise MCP";
export const AUTO_REASON_NO_EVIDENCE_COMMANDS = "no evidence commands to run (no contract verify commands or existing-suite command)";
export const AUTO_REASON_NO_IN_PROCESS_MCP = "the evaluator backend has no in-process exercise MCP, so the harness runs the gates";
export const autoReasonMechanism = (mechanism: ExerciseMechanism): string => `exercise mechanism ${mechanism} is judge-driven`;
/** How many rejected verify lines the no-commands reason names before `(+K more)`. */
const AUTO_REJECT_SHOWN = 5;
const AUTO_REJECT_TEXT_CAP = 60;

/** The no-commands reason, saying WHY there was nothing to run: the verify lines the extractor
 *  rejected (up to 5, clipped, each with its reason, then `(+K more)`), or the missing section. */
export function autoReasonNoCommands(rejected: readonly { text: string; reason: string }[] = [], sectionMissing = false): string {
  if (sectionMissing) return `${AUTO_REASON_NO_EVIDENCE_COMMANDS}; the contract has no "## I will verify by" section`;
  if (!rejected.length) return AUTO_REASON_NO_EVIDENCE_COMMANDS;
  const clip = (t: string) => (t.length > AUTO_REJECT_TEXT_CAP ? `${t.slice(0, AUTO_REJECT_TEXT_CAP - 1)}…` : t);
  const shown = rejected.slice(0, AUTO_REJECT_SHOWN).map((r) => `"${clip(r.text)}" (${r.reason})`);
  const more = rejected.length > AUTO_REJECT_SHOWN ? ` (+${rejected.length - AUTO_REJECT_SHOWN} more)` : "";
  return `${AUTO_REASON_NO_EVIDENCE_COMMANDS}; rejected verify lines: ${shown.join("; ")}${more}`;
}
export const autoReasonSandboxedSwift = (sandbox: string): string =>
  `an OS-sandboxed judge can't build Swift/Xcode under the '${sandbox}' exercise sandbox, so the harness runs the gates`;

/**
 * Resolve one attempt's mode. A non-`auto` request passes through unchanged with no reason — an
 * explicit `evidence` with an empty bundle stays the user's choice. `auto`, first match wins:
 * an OS-sandboxed judge (`osSandbox`, Codex) on a Swift/Xcode project (`apple`) whose effective
 * exercise sandbox is not `danger-full-access`, with commands to run → `evidence` (SwiftPM/xcodebuild
 * can't run inside that sandbox, so an exercising judge would come back mostly UN-RUN);
 * a judge-driven mechanism → `exercise`; a backend hosting the in-process exercise MCP → `exercise`;
 * nothing for the harness to run (`evidenceCommandCount === 0`, so the bundle would be empty and
 * could only read blocked) → `exercise`, its reason naming the verify lines the extractor rejected
 * (`rejectedVerifyLines`) or the missing section (`verifySectionMissing`); otherwise → `evidence`.
 * `auto` never yields `inspect`.
 * The apple detection is passed in (`detectJudgeStack(...).apple`), so this stays I/O-free.
 */
export function resolveEvaluatorMode(input: {
  requested: EvaluatorMode;
  inProcessMcp: boolean;
  mechanism: ExerciseMechanism;
  evidenceCommandCount: number;
  /** The judge backend has a native OS sandbox (`capabilities.sandbox`). Omitted → false. */
  osSandbox?: boolean;
  /** The judge's effective exercise sandbox (`exerciseSandboxMode`). */
  exerciseSandbox?: string;
  /** The workspace is a Swift/Xcode project. Omitted → false. */
  apple?: boolean;
  /** The verify lines that gave no command (`assembleEvidencePlan(...).rejected`) — named in the
   *  no-commands reason. */
  rejectedVerifyLines?: readonly { text: string; reason: string }[];
  /** The contract has no `## I will verify by` section. */
  verifySectionMissing?: boolean;
}): EvaluatorModeResolution {
  const { requested, inProcessMcp, mechanism, evidenceCommandCount } = input;
  if (requested !== "auto") return { requested, effective: requested };
  if (input.osSandbox && input.apple && input.exerciseSandbox !== "danger-full-access" && evidenceCommandCount > 0) {
    return { requested, effective: "evidence", reason: autoReasonSandboxedSwift(input.exerciseSandbox ?? "read-only") };
  }
  if (JUDGE_DRIVEN_MECHANISMS.includes(mechanism)) return { requested, effective: "exercise", reason: autoReasonMechanism(mechanism) };
  if (inProcessMcp) return { requested, effective: "exercise", reason: AUTO_REASON_IN_PROCESS_MCP };
  if (evidenceCommandCount === 0) {
    return { requested, effective: "exercise", reason: autoReasonNoCommands(input.rejectedVerifyLines, input.verifySectionMissing) };
  }
  return { requested, effective: "evidence", reason: AUTO_REASON_NO_IN_PROCESS_MCP };
}

/**
 * The evaluator prompt's `{{EVALUATOR_MODE}}` clause, appended to PROCESS step 1. It redirects that
 * step rather than restating the grading rules; `exercise` adds nothing (the prompt is unchanged).
 */
export function evaluatorModeClause(mode: EffectiveEvaluatorMode): string {
  if (mode === "evidence") {
    return (
      "\n   EVIDENCE MODE replaces this step: the harness already ran those gates — the [HARNESS EVIDENCE] block in your task; a failing " +
      "gate ran once more (its `rerun`), and FLAKY (failed, then passed) is not a pass. " +
      "Judge from it plus the code/diff; do NOT re-run a gate it covers. You MAY run extra targeted adversarial probes; " +
      "one your environment blocks goes in `notes` — never a FAIL, never by itself a blocked verdict (the bundle sets exerciseStatus)."
    );
  }
  if (mode === "inspect") {
    return (
      "\n   INSPECT MODE replaces this step: read-only — judge from the diff, code, contract and generator report; execute NOTHING " +
      "(no commands, tests or builds). An assertion that needs runtime proof you can't establish by reading goes in `unrunAssertionIds`."
    );
  }
  return "";
}

/** The evaluator task's closing instruction. `exercise` keeps the classic line, byte-identical. */
export function evaluatorTaskInstruction(mode: EffectiveEvaluatorMode): string {
  const head =
    mode === "evidence"
      ? "Judge the artifact from the harness evidence and the code"
      : mode === "inspect"
        ? "Inspect the artifact read-only (execute nothing)"
        : "Exercise the artifact for real";
  return `${head}, check every assertion with evidence, score the rubric, and emit the JSON verdict exactly as specified in your instructions.`;
}

/** The verdict-markdown line an `inspect` verdict carries (both verdict writers): its runtime
 *  assertions were judged by reading or from conductor-supplied evidence, never run here. "" for
 *  any other mode. */
export function inspectReadingLine(mode: EffectiveEvaluatorMode | undefined, unrun: number, total: number): string {
  if (mode !== "inspect") return "";
  return `- inspect: runtime assertions were judged by reading or from conductor-supplied evidence, not run by the judge (${unrun}/${total} assertions un-run)\n`;
}

/** The verdict-markdown line recording the mode (both verdict writers). */
export function evaluatorModeLine(m: EvaluatorModeResolution): string {
  return `- evaluator mode: **${m.effective}** (requested ${m.requested}${m.reason ? ` — ${m.reason}` : ""})\n`;
}
