import { ensureDir, writeText } from "./util/io.ts";
import { warn as defaultWarn } from "./util/log.ts";
import path from "node:path";
import type { AssertionId } from "./build/types.ts";

/**
 * `src/stopReport.ts` — structured stop reports for every TERMINAL NON-PASS outcome.
 *
 * When a build item or a conduct unit stops without accepting (budget exhausted, rounds exhausted,
 * blocked/inconclusive, human/conductor abandon, error), we do NOT reduce that to a status enum and
 * one memory line. Instead we write a human-readable Markdown artifact that states, plainly: WHY it
 * stopped (which cap tripped + its configured value, or rounds exhausted, or the error), the best
 * score achieved and in which round, which round's code the workspace now holds (the build loop's
 * best-round ratchet may have restored an earlier round), rounds/pivots/spend, where the work lives and whether anything
 * is committed, the unresolved blocking items + genuinely-failed assertions from the MOST RECENT
 * redacted verdict (with a pointer to it), and a mechanical next action.
 *
 * Holdout safety: the caller sources content ONLY from harness-owned redacted material — Verdict
 * fields already redacted by `src/build/evaluate.ts` / the runner, redacted `ParentSummary` fields,
 * and state counters. Never raw evaluator output, traces, or holdout text.
 *
 * A RUN-cap stop (`build.maxBudgetUsdPerRun` / `build.maxWallClockMinutesPerRun`) additionally writes a
 * run-level summary (`renderRunStopReport` / `writeRunStopReport` → `reports/<runId>/run.stop.md`).
 *
 * Best-effort: {@link writeStopReport} never throws to its caller and never mutates the underlying
 * outcome. A write failure warns (naming the failed path) and reports `written: false`, so no caller
 * ever falsely claims the artifact exists.
 */

/** A scalar fact that may be genuinely UNKNOWN — rendered as the literal `unknown`, never omitted. */
export type MaybeNumber = number | "unknown";
/** A tri-state fact (yes / no / not-determinable) — rendered explicitly, never silently dropped. */
export type MaybeBool = boolean | "unknown";

export interface StopReportArtifact {
  /** The isolated worktree the work lives in, when building isolated; absent = in-place. */
  worktree?: string;
  /** The `sparra/<name>` branch the work is on, when building isolated. */
  branch?: string;
  /** Whether any of the work was committed. */
  committed: MaybeBool;
  /** Whether the working tree still holds uncommitted work. */
  uncommitted: MaybeBool;
}

export interface StopReportInput {
  scope: "build" | "conduct";
  /** Item id (build) or unit id (conduct). */
  id: string;
  /** The terminal non-pass outcome (`budget_exceeded`, `failed`, `inconclusive`, `abandoned`,
   *  `exhausted`, `error`, …). */
  outcome: string;
  /** The concrete stop reason: which cap tripped + its configured value / rounds exhausted with the
   *  max-round value / blocked exercise / human abandon / error string. Caller-composed. */
  reason: string;
  /** Best weighted score achieved across all evaluated rounds. */
  bestScore: MaybeNumber;
  /** The round in which the best score was achieved. */
  bestRound: MaybeNumber;
  /** The round whose code the workspace holds NOW (build: after the best-round ratchet's terminal
   *  restore — not necessarily the last round). Conduct passes `unknown`. */
  workspaceRound: MaybeNumber;
  /** Optional qualifier rendered after the workspace round (restored-from ref, unevaluated, refused/failed restore). */
  workspaceNote?: string;
  /** Rounds used. */
  rounds: number;
  /** Pivots used. */
  pivots: number;
  /** Accumulated USD spend. */
  costUsd: MaybeNumber;
  /** Accumulated tokens spent. */
  tokensUsed: MaybeNumber;
  artifact: StopReportArtifact;
  /** Redacted `blocking[]` bullets from the MOST RECENT verdict. */
  blocking: string[];
  /** Genuinely-failed assertions (UN-RUN excluded upstream) from the MOST RECENT verdict. */
  failedAssertions: { id: AssertionId; evidence: string }[];
  /** Path to the most recent verdict file (holdout-redacted on disk), or `unknown`/`false` when none. */
  verdictPath: string | "unknown" | false;
  /** Suggested next action, derived mechanically from the tripped limit. */
  nextAction: string;
}

function num(v: MaybeNumber): string {
  return typeof v === "number" ? String(v) : "unknown";
}

function money(v: MaybeNumber): string {
  return typeof v === "number" ? `$${v.toFixed(3)}` : "unknown";
}

function yesNo(v: MaybeBool): string {
  // A KNOWN boolean renders as the literal `true`/`false` (explicit fact); only a genuinely
  // undeterminable value renders `unknown` — never a silent omission.
  return v === "unknown" ? "unknown" : v ? "true" : "false";
}

function renderArtifact(a: StopReportArtifact): string {
  // Every fact is rendered EXPLICITLY — a missing worktree/branch is stated ("in-place" / "unknown"),
  // never silently omitted, so a reader can distinguish "no isolated worktree" from "we didn't record it".
  const worktree = a.worktree ? `\`${a.worktree}\`` : "in-place (no isolated worktree)";
  const branch = a.branch ? `\`${a.branch}\`` : "unknown";
  return [
    `- **Worktree:** ${worktree}`,
    `- **Branch:** ${branch}`,
    `- **Committed:** ${yesNo(a.committed)}`,
    `- **Uncommitted work:** ${yesNo(a.uncommitted)}`,
  ].join("\n");
}

/** Render a stop report to Markdown. Pure — no I/O, no clock. */
export function renderStopReport(input: StopReportInput): string {
  const blocking = input.blocking.length
    ? input.blocking.map((b) => `- ${b}`).join("\n")
    : "_none reported_";
  const failed = input.failedAssertions.length
    ? input.failedAssertions.map((a) => `- #${a.id}: ${a.evidence}`).join("\n")
    : "_none_";
  const verdict =
    input.verdictPath === false || input.verdictPath === "unknown"
      ? input.verdictPath === false
        ? "_none_"
        : "unknown"
      : `\`${input.verdictPath}\``;

  return (
    `# Stop report — ${input.id} (${input.scope})\n\n` +
    `- **Outcome:** ${input.outcome}\n` +
    `- **Reason for stopping:** ${input.reason}\n` +
    `- **Best score:** ${num(input.bestScore)} (round ${num(input.bestRound)})\n` +
    `- **Workspace holds:** round ${num(input.workspaceRound)}${input.workspaceNote ? ` (${input.workspaceNote})` : ""}\n` +
    `- **Rounds used:** ${input.rounds}\n` +
    `- **Pivots used:** ${input.pivots}\n` +
    `- **Spend:** ${money(input.costUsd)} / ${num(input.tokensUsed)} tokens\n\n` +
    `## Artifact state\n${renderArtifact(input.artifact)}\n\n` +
    `## Unresolved blocking items\n${blocking}\n\n` +
    `## Failed assertions (most recent verdict)\n${failed}\n\n` +
    `**Most recent verdict:** ${verdict}\n\n` +
    `## Suggested next action\n${input.nextAction}\n`
  );
}

export interface WriteStopReportOptions {
  /** Absolute path to write the report to. */
  filePath: string;
  input: StopReportInput;
  /** Warn channel (default: the phase logger). Injected in tests. */
  warn?: (msg: string) => void;
  /** File writer (default: ensure-dir + writeText). Injected so tests can force a write failure. */
  writeFile?: (filePath: string, content: string) => Promise<void>;
}

async function defaultWriteFile(filePath: string, content: string): Promise<void> {
  await ensureDir(path.dirname(filePath));
  await writeText(filePath, content);
}

/**
 * Write a stop report, best-effort. NEVER throws to the caller and NEVER alters the surrounding
 * outcome. Returns `{ written: true, path }` on success; on ANY failure it warns (naming the failed
 * path) and returns `{ written: false }` — so no caller can falsely claim the artifact exists.
 */
export async function writeStopReport(
  opts: WriteStopReportOptions,
): Promise<{ written: boolean; path?: string }> {
  const warnFn = opts.warn ?? defaultWarn;
  try {
    const content = renderStopReport(opts.input);
    await (opts.writeFile ?? defaultWriteFile)(opts.filePath, content);
    return { written: true, path: opts.filePath };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    warnFn(`stop report NOT written for ${opts.input.id} at ${opts.filePath}: ${msg}`);
    return { written: false };
  }
}

// ── Run-level stop summary ────────────────────────────────────────────────────────────────────────

/** A completed (passed) item in the run stop summary. `pendingSteps` is set only for the item the run
 *  stopped AFTER accepting (a run cap tripped during its post-accept work): the acceptance steps a
 *  resume still has to finish (e.g. `commit`, `memory`). */
export interface RunStopCompletedItem {
  id: string;
  pendingSteps?: string[];
}

export interface RunStopReportInput {
  runId: string;
  /** The run cap knob that stopped the build (`build.maxBudgetUsdPerRun` / `build.maxWallClockMinutesPerRun`). */
  cap: string;
  /** Its configured value (USD or minutes). */
  capValue: number;
  /** The checkpoint phase it tripped at (`generate`, `evaluate`, `post-accept:measure`, …). */
  haltedAt: string;
  /** Total run spend (USD) and active wall-clock (ms) — from persisted state, cumulative across resumes. */
  spentUsd: number;
  elapsedMs: number;
  completed: RunStopCompletedItem[];
  /** The item halted `budget_exceeded` by the run cap (absent when the run stopped after accepting one). */
  halted?: { id: string; stopReportPath?: string };
  /** Items never started — still `pending`, resumable. */
  untouched: string[];
  /** Other terminal non-pass items (`failed` / `blocked` / `abandoned` / an earlier `budget_exceeded`). */
  otherTerminal: { id: string; status: string }[];
  nextAction: string;
}

/** Whole minutes for a summary line (`7m`); non-finite → `0m`. */
export function formatMinutes(ms: number): string {
  return `${Number.isFinite(ms) ? Math.round(Math.max(0, ms) / 60_000) : 0}m`;
}

function capValueText(cap: string, value: number): string {
  return cap.includes("Usd") ? `$${value}` : `${value} min`;
}

/** Render the run stop summary to Markdown. Pure — no I/O, no clock. */
export function renderRunStopReport(input: RunStopReportInput): string {
  const list = (lines: string[]) => (lines.length ? lines.join("\n") : "_none_");
  const completed = list(
    input.completed.map((c) =>
      c.pendingSteps
        ? `- ${c.id} — passed; the run stopped after accepting it (acceptance steps still pending: ${c.pendingSteps.join(", ") || "none"} — \`sparra build\` finishes them)`
        : `- ${c.id}`
    )
  );
  const halted = input.halted
    ? `- ${input.halted.id} — budget_exceeded${input.halted.stopReportPath ? ` (stop report: \`${input.halted.stopReportPath}\`)` : ""}`
    : "_none — the run stopped after accepting an item (see Completed)_";
  return (
    `# Run stop report — ${input.runId}\n\n` +
    `- **Stopped by run cap:** ${input.cap} = ${capValueText(input.cap, input.capValue)}\n` +
    `- **Tripped at checkpoint:** ${input.haltedAt}\n` +
    `- **Total spend:** $${(Number.isFinite(input.spentUsd) ? input.spentUsd : 0).toFixed(3)}\n` +
    `- **Total active wall-clock:** ${formatMinutes(input.elapsedMs)}\n\n` +
    `## Completed (passed)\n${completed}\n\n` +
    `## Halted item\n${halted}\n\n` +
    `## Untouched (pending — resumable)\n${list(input.untouched.map((id) => `- ${id}`))}\n\n` +
    `## Other terminal items\n${list(input.otherTerminal.map((o) => `- ${o.id} — ${o.status}`))}\n\n` +
    `## Next action\n${input.nextAction}\n`
  );
}

export interface WriteRunStopReportOptions {
  filePath: string;
  input: RunStopReportInput;
  warn?: (msg: string) => void;
  writeFile?: (filePath: string, content: string) => Promise<void>;
}

/** Write the run stop summary, best-effort — same never-throw contract as {@link writeStopReport}. */
export async function writeRunStopReport(
  opts: WriteRunStopReportOptions,
): Promise<{ written: boolean; path?: string }> {
  const warnFn = opts.warn ?? defaultWarn;
  try {
    await (opts.writeFile ?? defaultWriteFile)(opts.filePath, renderRunStopReport(opts.input));
    return { written: true, path: opts.filePath };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    warnFn(`run stop report NOT written for ${opts.input.runId} at ${opts.filePath}: ${msg}`);
    return { written: false };
  }
}
