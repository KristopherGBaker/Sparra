import type { RoleKind, RoleRunResult } from "./build/roleRun.ts";
import { matchMarkerLine, type MarkerMatch } from "./util/extract.ts";

/** The marker a `contract-evaluator` emits in its critique to signal the contract is
 *  agreed. Single source of truth: the build-loop negotiator and the envelope builder both use it,
 *  so a conductor reads the structured {@link RunRolePayload.contractAgreed} boolean instead of
 *  re-parsing prose. */
export const CONTRACT_AGREED_MARKER = "CONTRACT: AGREED";

/**
 * The caveated form. A contract judge that accepts the contract *provided* specific build-time
 * requirements are met is AGREEING — it is not asking for another revision. Before this existed the
 * runner matched only the bare marker, so a critique ending `CONTRACT: AGREED WITH CAVEATS` (with
 * two precisely specified requirements) was reported as `contractAgreed: false`, and a conductor
 * keying off that flag re-opened negotiation on a contract the evaluator had already accepted.
 */
export const CONTRACT_AGREED_WITH_CAVEATS_MARKER = "CONTRACT: AGREED WITH CAVEATS";

/** Agreement is three-state: a caveated agreement is neither a plain agreement nor a rejection. */
export type ContractStatus = "agreed" | "agreed-with-caveats" | "rejected";

export interface ContractAgreement {
  status: ContractStatus;
  /** The requirements attached to a caveated agreement, in the judge's own words (list items
   *  following the marker line). Empty for the other two states. They are REQUIREMENTS ON THE BUILD:
   *  dropping them turns "agreed provided X" into a silent "agreed". */
  caveats: string[];
}

/** How many list items after the marker count as caveats, and how long each may be. */
const MAX_CAVEATS = 10;
const MAX_CAVEAT_LEN = 400;

/**
 * Classify a contract judge's critique WITHOUT re-parsing prose at every call site: the build-loop
 * negotiator, the MCP payload and the `--json` CLI all read this one function.
 *
 * Caveats are the list items ({@link MAX_CAVEATS} max) immediately following the marker line — the
 * form the contract-evaluator prompt asks for. Prose after the marker is not mined for requirements:
 * a judge that writes its conditions as a paragraph yields `agreed-with-caveats` with an empty list,
 * which still beats reporting a flat rejection.
 */
/** The shared marker rule ({@link matchMarkerLine} — the same one `hasMarker` uses), case-insensitive. */
function markerMatch(line: string, marker: string): MarkerMatch | null {
  return matchMarkerLine(line, marker, { ignoreCase: true });
}

function isMarker(line: string, marker: string): boolean {
  return markerMatch(line, marker) !== null;
}

/** Either form's match on `line`, the caveated form first (it contains the bare one). */
function agreementMatch(line: string): MarkerMatch | null {
  return markerMatch(line, CONTRACT_AGREED_WITH_CAVEATS_MARKER) ?? markerMatch(line, CONTRACT_AGREED_MARKER);
}

/** True when `line` is, on its OWN, an agreement marker in EITHER form — the decoration-tolerant
 *  own-line match (`**CONTRACT: AGREED**`, `> CONTRACT: AGREED.`, …; a backtick-quoted marker is
 *  NOT one, so it is never stripped and never read as agreement). A marker closing a sentence is
 *  NOT a marker line: the line also carries text that must never be treated as marker. */
export function isContractAgreementMarkerLine(line: string): boolean {
  return agreementMatch(line)?.form === "own-line";
}

/**
 * Strip the TRAILING agreement marker — either form, plus the blank lines around it — from a
 * contract-GENERATOR's draft. Only the contract-evaluator can agree; a drafter that signs its own
 * draft `CONTRACT: AGREED` was read as agreement by conductors and worker summaries. Only the final
 * marker line(s) go: a marker quoted anywhere above the last non-marker line is left byte-identical.
 * A marker CLOSING the last line after a sentence (`Ships as described. CONTRACT: AGREED.`) loses
 * only the marker: the sentence before it is contract text and is never deleted.
 */
export function stripTrailingAgreementMarker(text: string): { text: string; stripped: boolean } {
  const lines = (text ?? "").split(/\r?\n/);
  let end = lines.length;
  let stripped = false;
  for (;;) {
    let i = end;
    while (i > 0 && lines[i - 1]!.trim() === "") i--;
    const m = i > 0 ? agreementMatch(lines[i - 1]!) : null;
    if (m?.form === "own-line") {
      end = i - 1;
      stripped = true;
    } else {
      if (m?.form === "closing") {
        lines[i - 1] = lines[i - 1]!.slice(0, m.start).trimEnd();
        end = i;
        stripped = true;
      }
      break;
    }
  }
  if (!stripped) return { text, stripped: false };
  while (end > 0 && lines[end - 1]!.trim() === "") end--;
  return { text: lines.slice(0, end).join("\n"), stripped: true };
}

/** Longest quoted line in {@link contractMarkerWarning}. */
const MARKER_WARNING_LINE_MAX = 300;

/**
 * The first line that MENTIONS either marker when the critique still parsed as `rejected` — so a
 * conductor sees WHY an apparent agreement was refused (negated, quoted, conditional, mid-sentence)
 * instead of a bare `contractAgreed: false`. Trimmed, ≤{@link MARKER_WARNING_LINE_MAX} chars; the
 * caller holdout-redacts it. `undefined` when the text agrees or never mentions a marker.
 */
export function contractMarkerMention(text: string): string | undefined {
  if (parseContractAgreement(text).status !== "rejected") return undefined;
  const line = (text ?? "").split(/\r?\n/).find((l) => l.toUpperCase().includes(CONTRACT_AGREED_MARKER));
  return line === undefined ? undefined : line.trim().slice(0, MARKER_WARNING_LINE_MAX);
}

export function parseContractAgreement(text: string): ContractAgreement {
  const lines = (text ?? "").split(/\r?\n/);
  const at = lines.findIndex((l) => isMarker(l, CONTRACT_AGREED_WITH_CAVEATS_MARKER));
  if (at !== -1) {
    const caveats: string[] = [];
    for (const line of lines.slice(at + 1)) {
      const item = /^\s*(?:[-*•]|\d+[.)])\s+(.*\S)\s*$/.exec(line);
      if (item) caveats.push(item[1]!.slice(0, MAX_CAVEAT_LEN));
      else if (line.trim() !== "") break; // a non-list, non-blank line ends the list
      if (caveats.length >= MAX_CAVEATS) break;
    }
    return { status: "agreed-with-caveats", caveats };
  }
  return { status: lines.some((l) => isMarker(l, CONTRACT_AGREED_MARKER)) ? "agreed" : "rejected", caveats: [] };
}

/**
 * The canonical, holdout-safe **runner ↔ conductor contract**.
 *
 * This is the single source of truth for the JSON envelope that BOTH surfaces emit:
 *   - the MCP `run_role` tool (`src/mcp/runRoleServer.ts`), and
 *   - the `sparra role run … --json` / `sparra eval … --json` CLI (`src/phases/role.ts`).
 *
 * Any **conductor host** (Claude Code, the HTTP bridge, a script) consumes this envelope
 * and nothing else — the raw role transcript, full verdict dump, and evaluator trace never cross
 * this boundary. Conductor cores (`conductors/**`) import these types so their parent-summary
 * projection stays in lockstep with what the runner actually emits.
 *
 * Holdout-bearing / raw fields carried here for NON-evaluator roles only: `resultText`,
 * `resultDigest`, `traceDir`. The evaluator payload omits them (its raw output/trace can quote
 * holdout evidence). A conductor's parent-summary projection MUST drop all three regardless of role.
 */
export interface RunRolePayload {
  roleKind: RoleKind;
  backend: string;
  model: string;
  sessionId?: string;
  ok: boolean;
  verdict?: NonNullable<RoleRunResult["verdict"]>["verdict"] | null;
  /** Evaluator `fail` only: why, as one harness-computed line over assertion ids (normalized and
   *  holdout-redacted) and numbers — e.g. `overridden to fail: exercise blocked; un-run #5, #6
   *  (model said pass, 83.9 ≥ 75)`. Never assertion text, so it is holdout-safe. Absent on a pass. */
  failReason?: string;
  weightedTotal?: number;
  passThreshold?: number;
  blocking?: NonNullable<RoleRunResult["verdict"]>["blocking"];
  failedAssertions?: NonNullable<RoleRunResult["verdict"]>["assertions"];
  /** Evaluator only, whenever the conductor supplied `conductorEvidence`: the assertion ids (normalized,
   *  holdout-redacted) the judge graded from the conductor's own logs — counted as run, not un-run. `[]`
   *  when none were. Absent without evidence. Ids only, never log text. */
  conductorEvidenceAssertionIds?: NonNullable<NonNullable<RoleRunResult["verdict"]>["conductorEvidenceAssertionIds"]>;
  resultText?: string;
  resultDigest?: string;
  verdictPath?: string;
  /** Evaluator only, when the final attempt ran in `evidence` mode: the runner-owned evidence bundle
   *  (the gates the harness ran in the graded workspace, a failing one rerun once) persisted as JSON under
   *  `.sparra/evidence/`. Holdout-safe (a path; commands come from the contract/config only). */
  evidencePath?: string;
  /** Evaluator only, whenever the final attempt graded from the evidence bundle (also when its write
   *  failed): how many bundle entries ran to an exit code. 0 ⇒ `errors` carries the "evidence mode
   *  observed no gate" lines. Holdout-safe (a number). */
  gatesObserved?: number;
  /** Evaluator only: HOW the final attempt obtained its evidence — the `requested` mode (`evaluator.mode`
   *  or the per-call override), the `effective` one it ran in, and why `auto` chose it (`reason`).
   *  Holdout-safe (mode names + a fixed reason line). */
  evaluatorMode?: RoleRunResult["evaluatorMode"];
  /** Evaluator only, whenever `scratchHome` was on: `{ session: "isolated" | "gates-only", gates:
   *  "isolated", backend, note? }` for the attempt that ran. `gates-only` (Claude/agy) also puts a line
   *  in `errors`. Holdout-safe (fixed strings + a backend id). */
  scratchHome?: RoleRunResult["scratchHome"];
  /** Evaluator only, when a `guardPaths` entry changed during the run (gates included):
   *  `[{ path, change: created|removed|modified|entries-changed, paths?, truncated? }]`. Paths only —
   *  never contents. Reported, not acted on: the verdict is unchanged and nothing was reverted. */
  guardedPathChanges?: RoleRunResult["guardedPathChanges"];
  /** `contract-evaluator` only: where the runner auto-persisted this critique. The loop threads a
   *  prior round's critique into the next by PATH (`priorCritiquePaths`), so a conductor can pass
   *  this straight back without having asked for `out`. Holdout-safe (a path). */
  critiquePath?: string;
  /** `reviewer` only: where the runner auto-persisted the (holdout-redacted) review findings, under
   *  `.sparra/reviews/`. Holdout-safe (a path). */
  reviewPath?: string;
  /** `generator` only: where the runner auto-persisted this run's final report, under
   *  `.sparra/gen-reports/`. In a loop, the next evaluator run for the unit picks it up as its
   *  `reportPath` automatically. Holdout-safe (a path). */
  generatorReportPath?: string;
  /** Evaluator only: where the inlined generator report came from — `explicit` (the caller's
   *  `reportPath`) or `loop-ledger` (the unit's newest recorded `generatorReportPath`). Absent when no
   *  report was inlined. */
  reportPathSource?: RoleRunResult["reportPathSource"];
  /** `contract-generator` only: the draft ended with a self-applied `CONTRACT: AGREED` marker, which
   *  the runner removed before persisting (only the contract-evaluator can agree). Absent otherwise. */
  selfAgreementStripped?: boolean;
  outPath?: string;
  traceDir?: string;
  filesChanged?: number;
  sameModelGrade?: boolean;
  fallbackFrom?: RoleRunResult["fallbackFrom"];
  limitHit?: RoleRunResult["limitHit"];
  /** The run stopped on an `auth` limit (expired/missing login): `{ backend, model, hint }`. The
   *  fallback chain is NOT walked for it — fix the login per `hint` (also in `errors`) and re-run.
   *  Holdout-safe (ids + a fixed per-backend remediation line). */
  authFailure?: RoleRunResult["authFailure"];
  /** The idle watchdog stopped the session (`build.idleTimeoutMinutes`): `{ minutes, lastActivity?,
   *  lastCommand? }`. INFRASTRUCTURE — never a verdict, a limit or a writer fault; a read-only role was
   *  already retried once, a writer never is. Strings ≤200 chars, holdout-redacted for a judge. */
  idleTimeout?: RoleRunResult["idleTimeout"];
  /** The backend refused to START the session, before any spend: `{ kind: "mcp_isolation" |
   *  "backend_unavailable", reason }`, where `reason` is the backend's own error line (also in
   *  `errors`). INFRASTRUCTURE — never a verdict, a limit or a writer fault; no re-ask, no fallback,
   *  no verdict file. `ok` is false. Fix the named cause and re-run. */
  sessionNotStarted?: RoleRunResult["sessionNotStarted"];
  /** The pool simulator the run held (`exercise.ios.simulators`): `{ name, udid, waitSeconds }`. */
  simulator?: RoleRunResult["simulator"];
  /** The wait for a pool simulator expired: `{ waitedSeconds, holders }`. An ENVIRONMENT outcome —
   *  no session ran, nothing was spent, never a verdict. Re-run once a simulator is free. */
  simulatorUnavailable?: RoleRunResult["simulatorUnavailable"];
  hitBudget?: boolean;
  /** THIS run's own spend reached the active USD cap (a resumed session's earlier runs never count).
   *  Telemetry; `hitBudget` is the "backend stopped on the cap" signal. */
  budgetExceeded?: boolean;
  /** How the session ended per the backend: terminal/stop reason, refusal, the permission-denial
   *  count (`permissionDenials`) and WHICH calls were refused (`permissionDenied: [{ tool, input }]`,
   *  all up to 10, else the first 5 + a `"<N> refusals omitted"` gap marker + the last 5; input ≤100
   *  chars, holdout-redacted). */
  endReason?: RoleRunResult["endReason"];
  hitMaxTurns?: boolean;
  emptyCompletion?: boolean;
  noProgress?: boolean;
  verifyGateWarning?: string;
  /** The unit worktree is missing a path the brief/contract names that exists only as uncommitted
   *  work in the source tree — generator and judge would see different trees. Advisory. */
  wipGapWarning?: RoleRunResult["wipGapWarning"];
  /** F1 telemetry: how many `.sparra` references in the conductor-authored brief were neutralized to
   *  the inlined-contract marker on a worktree remap (fenced/inline code spans are exempt, so a QUOTED
   *  `.sparra` reference is preserved and NOT counted). Present (>0) only when a substitution
   *  occurred; absent for an in-place run or a brief with no `.sparra` prose. Holdout-safe (a count). */
  remapCount?: number;
  /** Every result: the absolute path of the `.sparra/config.yaml` that applied, or `"defaults"`.
   *  Holdout-safe (a path). */
  configPath?: string;
  /** `workspace` is in a DIFFERENT git repo with its own `.sparra/config.yaml`, which was NOT applied
   *  (`errors` says so). Holdout-safe (a path). */
  workspaceConfigPath?: string;
  /** contract-evaluator in a loop given no `priorCritiquePaths` while the ledger holds critiques for
   *  the unit: `{ priorCritiquePaths, note }` — absolute paths in ledger order + one fixed note. */
  priorCritiqueHint?: RoleRunResult["priorCritiqueHint"];
  /** The contract file differs from the text the generator read: `{ stage: "generator-end" | "grade",
   *  contractPath, readHash, currentHash, hint }` — at a generator's end, or when a loop evaluator grades
   *  against a contract the unit's newest generator did not read (the grade is unchanged). `hint` is
   *  fixed text: another generator round with the changed clauses in `addendum`, or restore the
   *  contract. Holdout-safe (a path, two hashes, fixed text — never contract text). */
  contractDrift?: RoleRunResult["contractDrift"];
  /** Self-verifying writer: the contract verify lines NOT admitted to the allow-hook, with why. Full
   *  envelope only — the parent summary carries {@link verifyAllowRefusedCount}. */
  verifyAllowRefused?: RoleRunResult["verifyAllowRefused"];
  /** How many contract verify lines were refused the writer's allow-hook (set when > 0). A count. */
  verifyAllowRefusedCount?: number;
  /** `contract-evaluator` role only: true when the judge AGREED — including a caveated agreement,
   *  which is agreement with requirements attached, not a rejection. False when it did not agree;
   *  absent for every other role. Lets a conductor detect agreement from a structured field instead
   *  of the holdout-dropped `resultText`. Read {@link contractStatus} to tell the two agreement
   *  forms apart, and {@link caveats} for what was attached. */
  contractAgreed?: boolean;
  /** `contract-evaluator` role only: the three-state form of {@link contractAgreed}, so "agreed,
   *  with these requirements" is representable without parsing prose. */
  contractStatus?: ContractStatus;
  /** `contract-evaluator` role only: the requirements attached to a caveated agreement. These bind
   *  the BUILD — a conductor that proceeds must carry them into the contract, not drop them. */
  caveats?: string[];
  /** `contract-generator` / `contract-evaluator`: "I will verify by" lines the harness executor would
   *  refuse (static lint — `unsafeExecReason` with `build.verifyCommands`, no spawn). On a
   *  contract-evaluator a non-empty list DOWNGRADES an agreement to `contractStatus: "rejected"`. */
  verifyLint?: RoleRunResult["verifyLint"];
  /** Writer only: files changed but the outcome has no completion report, even after the one bounded
   *  report re-ask (or with `build.jsonReask` off). `errors` names it. Resume for the report or read
   *  the diff — the work landed. */
  reportMissing?: boolean;
  /** Any role: the final text ends by asking or waiting for the user (`?`, "waiting for your go",
   *  "You asked me to stop…"). Nobody answers a headless role. Holdout-safe (a flag). */
  awaitingUser?: boolean;
  /** `contract-evaluator` only: the critique MENTIONS an agreement marker but parsed as rejected
   *  (negated, quoted, conditional, mid-sentence…) — the first such line, trimmed, ≤300 chars,
   *  holdout-redacted. Absent on an agreement or when no marker is mentioned. */
  contractMarkerWarning?: string;
  /** Set when `limitHit` is set and the run has a session id: `{ resumeSessionId, resumeBackend,
   *  cliArgs, resetAt? }` — `cliArgs` are the exact `sparra role run` flags to add, the ids the MCP
   *  `run_role` args; `resetAt` (ISO) comes from `limitHit.resetAt` when known. Holdout-safe (ids). */
  resumeHint?: RoleRunResult["resumeHint"];
  /** The guard refused one or more of the role's READ attempts, so its artifact was produced without
   *  an input it went looking for. A conductor should treat this as "check inputs/permissions"
   *  BEFORE reading the artifact as a considered answer — a denied role reconstructs and emits
   *  something plausible rather than stopping. Absent when nothing was refused. */
  degraded?: RoleRunResult["degraded"];
  /** The refused reads behind `degraded` — tool + target PATH only, never file content. */
  deniedInputs?: RoleRunResult["deniedInputs"];
  unitWorktree?: RoleRunResult["unitWorktree"];
  /** The Sparra code that produced this envelope: `<package version>+<short HEAD>`. The `sparra-run`
   *  MCP server imports `src/**` once at launch and `tsx` does not hot-reload, so a fix landed on
   *  disk does NOT reach an already-running server. Compare this against
   *  `git -C <sparra> rev-parse --short HEAD`; a mismatch means restart the server, not that the fix
   *  is wrong. Holdout-safe (a version string about the runner, not the project). */
  runnerVersion?: string;
  /** MCP only: set on EVERY result while the running `sparra-run` server's build differs from its
   *  install checkout's current version+HEAD — restart the server. Absent when current / not git. */
  staleServer?: { running: string; installed: string; hint: string };
  promptDrift?: PromptDriftNote;
  errors: string[];
  /** THIS run's tokens — on a resumed session too (see `sessionTokens`). */
  tokens: number;
  /** THIS run's spend — on a resumed session too, where the backend may report the session's running
   *  total; that total is `sessionCostUsd`. */
  costUsd: number;
  /** Resumed runs only: the session's cumulative cost across the original and every resumed run.
   *  Absent on a fresh run (it would equal `costUsd`). */
  sessionCostUsd?: number;
  /** Resumed runs only: the session's cumulative tokens. */
  sessionTokens?: number;
}

/** Holdout-safe prompt-drift note for the MCP payload: role names + the one-line note ONLY (never a
 *  prompt body, never holdout). `null` when there's nothing actionable to surface. */
export interface PromptDriftNote {
  stale: string[];
  conflict: string[];
  note: string;
  /** Per-STALE-role "what changed" (line counts + first differing line, truncated) — prompt text
   *  only. A role whose prompt file is missing on disk has no entry. */
  changes?: Array<{ role: string; added: number; removed: number; firstDiff: { line: number; project: string; default: string } | null }>;
}
