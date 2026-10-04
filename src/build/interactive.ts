import path from "node:path";
import type { Ctx } from "../context.ts";
import type { Paths } from "../paths.ts";
import type { SparraState } from "../state.ts";
import type { Verdict } from "./types.ts";
import { redactHoldout } from "./holdout.ts";
import { assertionBullet } from "./structuredEvidence.ts";
import { ensureDir, exists, readText, writeText } from "../util/io.ts";

/**
 * Interactive ("human-in-the-loop") build support for `sparra build --step`.
 *
 * The pause model is **checkpoint-and-exit + resume-from-disk** (the same model the
 * provider-limit pause already uses): at a checkpoint the build writes a steering
 * folder under `.sparra/interactive/<run>/<item>/`, records the pause in state, and
 * exits; the human edits the files there and re-runs `sparra build` to continue.
 * Humans edit FILES, not state.json. Holdout never reaches these notes (redacted).
 */

export type Step = "contract" | "round" | "commit" | "item";
export type Decision = "continue" | "pivot" | "accept" | "abandon";
/** A `commit` checkpoint's resolution: commit the accepted item, or skip the commit. */
export type CommitDecision = "commit" | "skip";
/** An `item` checkpoint's resolution: advance to the next item, or stop the run. */
export type ItemDecision = "continue" | "stop";

/** Parse `--step=contract,round,commit,item` (or `--step round`) into a deduped list. */
export function parseSteps(raw: string | boolean | undefined): Step[] {
  if (raw === true) return ["contract", "round", "commit", "item"]; // bare --step → step through everything
  if (typeof raw !== "string") return [];
  const valid = new Set<Step>(["contract", "round", "commit", "item"]);
  return [...new Set(raw.split(",").map((s) => s.trim()).filter((s): s is Step => valid.has(s as Step)))];
}

/** The steering folder for one item's pause. */
export function pauseDir(ctx: Ctx, runId: string, itemId: string): string {
  return path.join(ctx.paths.dir, "interactive", runId, itemId);
}

/** Relative-to-root display of the pause dir (for the console hint). */
export function pauseDirRel(ctx: Ctx, runId: string, itemId: string): string {
  return path.relative(ctx.root, pauseDir(ctx, runId, itemId));
}

/** Pause at the contract checkpoint: the proposed contract is written; the human may edit
 *  the canonical contract file, then resume. */
export async function writeContractPause(
  ctx: Ctx,
  args: { runId: string; itemId: string; itemTitle: string; contractFile: string }
): Promise<void> {
  const dir = pauseDir(ctx, args.runId, args.itemId);
  await ensureDir(dir);
  await writeText(
    path.join(dir, "pause.md"),
    `# Paused at the CONTRACT for ${args.itemId} — ${args.itemTitle}\n\n` +
      `A "done" contract has been negotiated. Review and (optionally) edit it, then resume.\n\n` +
      `- **Contract file:** \`${path.relative(ctx.root, args.contractFile)}\` — edit the text under the AGREED CONTRACT marker.\n` +
      `- Do NOT paste holdout/acceptance secrets here (they're evaluator-only; a leak is rejected).\n\n` +
      `Then run \`sparra build\` to generate against it. (Delete this folder to discard the pause.)\n`
  );
}

/** Pause at a round checkpoint: write a REDACTED verdict summary + an editable decision +
 *  default feedback the next generator round will receive. */
export async function writeRoundPause(
  ctx: Ctx,
  args: {
    runId: string;
    itemId: string;
    itemTitle: string;
    round: number;
    verdict: Verdict;
    holdoutText: string;
    defaultDecision: Decision;
    defaultFeedback: string;
  }
): Promise<void> {
  const dir = pauseDir(ctx, args.runId, args.itemId);
  await ensureDir(dir);
  const v = args.verdict;
  const failed = v.assertions.filter((a) => !a.pass);
  const summary =
    `# Paused after round ${args.round} for ${args.itemId} — ${args.itemTitle}\n\n` +
    `- verdict: **${v.verdict}**  ·  weighted **${v.weightedTotal}** / ${ctx.config.rubric.passThreshold}\n` +
    `- scores: design ${v.scores.design}, originality ${v.scores.originality}, craft ${v.scores.craft}, functionality ${v.scores.functionality}\n\n` +
    `## Failed assertions (${failed.length}/${v.assertions.length})\n${failed.map(assertionBullet).join("\n") || "_none_"}\n\n` +
    `## Blocking\n${v.blocking.map((b) => `- ${b}`).join("\n") || "_none_"}\n\n## Notes\n${v.notes || "_none_"}\n\n` +
    `## Your move — edit \`decision.json\`, then run \`sparra build\`\n` +
    `- \`continue\` — patch & re-evaluate (edit \`feedback.md\` to steer the next round)\n` +
    `- \`pivot\` — discard this approach and rebuild from scratch (edit \`feedback.md\` for direction)\n` +
    `- \`accept\` — accept the item now (if overriding a FAIL, put WHY in \`reason\`; it's recorded)\n` +
    `- \`abandon\` — give up on this item\n`;
  // Everything human-facing is holdout-redacted (the evaluator may quote holdout).
  await writeText(path.join(dir, "pause.md"), redactHoldout(summary, args.holdoutText));
  await writeText(path.join(dir, "decision.json"), JSON.stringify({ decision: args.defaultDecision, reason: "" }, null, 2) + "\n");
  await writeText(path.join(dir, "feedback.md"), redactHoldout(args.defaultFeedback, args.holdoutText));
}

export interface RoundResolution {
  decision: Decision;
  reason: string;
  feedback: string;
}

/** Read the human's decision + (edited) feedback for a paused round. Defaults to `continue`
 *  if the decision file is missing/unparseable. */
export async function readRoundDecision(ctx: Ctx, runId: string, itemId: string): Promise<RoundResolution> {
  const dir = pauseDir(ctx, runId, itemId);
  let decision: Decision = "continue";
  let reason = "";
  const raw = await readText(path.join(dir, "decision.json"));
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { decision?: string; reason?: string };
      const valid: Decision[] = ["continue", "pivot", "accept", "abandon"];
      if (parsed.decision && valid.includes(parsed.decision as Decision)) decision = parsed.decision as Decision;
      reason = String(parsed.reason ?? "");
    } catch {
      /* keep defaults */
    }
  }
  const fb = exists(path.join(dir, "feedback.md")) ? (await readText(path.join(dir, "feedback.md"))) ?? "" : "";
  return { decision, reason, feedback: fb };
}

/** Pause at the commit checkpoint: the item has been accepted (status=passed) but is NOT yet
 *  committed; show the proposed commit plan and let the human `commit` or `skip`. `planText` is
 *  a summary (file paths only) the caller derives from the workspace; like every human-facing
 *  note it is holdout-redacted before it's written (a path could still echo a holdout token). */
export async function writeCommitPause(
  ctx: Ctx,
  args: { runId: string; itemId: string; itemTitle: string; planText: string; holdoutText: string }
): Promise<void> {
  const dir = pauseDir(ctx, args.runId, args.itemId);
  await ensureDir(dir);
  const summary =
    `# Paused BEFORE committing ${args.itemId} — ${args.itemTitle}\n\n` +
    `The item was accepted (it's marked **passed**) but has NOT been committed yet. ` +
    `Review the proposed commit, then edit \`decision.json\`:\n\n` +
    `- \`commit\` — commit the accepted change onto the Sparra branch (the default).\n` +
    `- \`skip\` — leave the change uncommitted (the item still counts as passed).\n\n` +
    `## Files to be committed\n${args.planText || "_no changed files detected_"}\n\n` +
    `Then run \`sparra build\` to continue.\n`;
  await writeText(path.join(dir, "pause.md"), redactHoldout(summary, args.holdoutText));
  await writeText(path.join(dir, "decision.json"), JSON.stringify({ decision: "commit" }, null, 2) + "\n");
}

/** Read the human's commit decision. Defaults to `commit` if missing/unparseable; only an
 *  explicit `"skip"` opts out of the commit. */
export async function readCommitDecision(ctx: Ctx, runId: string, itemId: string): Promise<CommitDecision> {
  const raw = await readText(path.join(pauseDir(ctx, runId, itemId), "decision.json"));
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { decision?: string };
      if (parsed.decision === "skip") return "skip";
    } catch {
      /* keep default */
    }
  }
  return "commit";
}

/** Pause at the item checkpoint: the item reached a terminal status; let the human `continue`
 *  to the next item or `stop` the run (resumable later). The note is holdout-redacted like
 *  every other human-facing pause file. */
export async function writeItemPause(
  ctx: Ctx,
  args: { runId: string; itemId: string; itemTitle: string; status: string; holdoutText: string }
): Promise<void> {
  const dir = pauseDir(ctx, args.runId, args.itemId);
  await ensureDir(dir);
  const summary =
    `# Paused AFTER ${args.itemId} — ${args.itemTitle}\n\n` +
    `The item finished with status **${args.status}**. Decide whether to keep going, then edit \`decision.json\`:\n\n` +
    `- \`continue\` — move on to the next work item (the default).\n` +
    `- \`stop\` — end the run here; a later \`sparra build\` resumes from the NEXT item.\n\n` +
    `Then run \`sparra build\` to continue.\n`;
  await writeText(path.join(dir, "pause.md"), redactHoldout(summary, args.holdoutText));
  await writeText(path.join(dir, "decision.json"), JSON.stringify({ decision: "continue" }, null, 2) + "\n");
}

/** Read the human's item-gate decision. Defaults to `continue` if missing/unparseable; only an
 *  explicit `"stop"` ends the run. */
export async function readItemDecision(ctx: Ctx, runId: string, itemId: string): Promise<ItemDecision> {
  const raw = await readText(path.join(pauseDir(ctx, runId, itemId), "decision.json"));
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { decision?: string };
      if (parsed.decision === "stop") return "stop";
    } catch {
      /* keep default */
    }
  }
  return "continue";
}

// ── Pure decision plumbing (drive a pause programmatically, without a text editor) ──
// A front-end or conductor (e.g. the /sparra-loop skill) can record a decision here instead of
// hand-editing the steering files. These mirror the file contract the resume path in build.ts reads
// (decision.json + feedback.md), so a programmatically-recorded decision round-trips through
// readRoundDecision / readCommitDecision / readItemDecision exactly like a hand-edited one. Feedback
// written here is still leak-checked by build.ts on resume (this layer doesn't bypass that wall).

/** The pause kinds and the decisions each one accepts (the menu a driver offers + the validation
 *  wall for `applyDecision`). `contract` is a no-op `resume` — the human edits the contract file
 *  in their editor; resuming just acknowledges it. */
export const PAUSE_DECISIONS: Record<Step, readonly string[]> = {
  contract: ["resume"],
  round: ["continue", "pivot", "accept", "abandon"],
  commit: ["commit", "skip"],
  item: ["continue", "stop"],
};

/** A `Paths`-based pause dir (the `Ctx`-based `pauseDir` is unchanged for the build orchestration;
 *  a programmatic driver may only have `Paths` in hand). */
function pauseDirOf(paths: Paths, runId: string, itemId: string): string {
  return path.join(paths.dir, "interactive", runId, itemId);
}

/** The active interactive checkpoint a build is paused at, or null when it isn't paused. Pure. */
export function activePause(state: SparraState | null | undefined): { kind: Step; itemId: string; round: number } | null {
  return state?.build.paused ?? null;
}

/** The already-redacted, human-facing pause summary (`pause.md`) for display by a driver. Returns
 *  "" if the pause folder/file is missing. Shown verbatim — it is holdout-redacted at
 *  write time, so no holdout reaches it. */
export async function readPauseSummary(paths: Paths, runId: string, itemId: string): Promise<string> {
  return (await readText(path.join(pauseDirOf(paths, runId, itemId), "pause.md"))) ?? "";
}

export interface DecisionInput {
  /** The pause kind, so the decision is validated against the right allowed set. */
  kind: Step;
  decision: string;
  reason?: string;
  feedback?: string;
}

/** Record a human's decision for a pause exactly the way the resume path expects: write
 *  `decision.json` (`{ decision, reason }`) and, when `feedback` is given, `feedback.md`. Throws on
 *  a decision not allowed for the kind. Round-trips with the matching `read*Decision`. */
export async function applyDecision(paths: Paths, runId: string, itemId: string, input: DecisionInput): Promise<void> {
  const allowed = PAUSE_DECISIONS[input.kind];
  if (!allowed || !allowed.includes(input.decision)) {
    throw new Error(
      `Invalid decision "${input.decision}" for a ${input.kind} pause — expected one of: ${allowed?.join(", ") ?? "(unknown kind)"}.`
    );
  }
  const dir = pauseDirOf(paths, runId, itemId);
  await ensureDir(dir);
  await writeText(path.join(dir, "decision.json"), JSON.stringify({ decision: input.decision, reason: input.reason ?? "" }, null, 2) + "\n");
  if (input.feedback != null) await writeText(path.join(dir, "feedback.md"), input.feedback);
}
