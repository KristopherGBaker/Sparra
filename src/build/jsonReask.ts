import { getBackend, type RunResult, type RunSessionParams } from "../sdk/session.ts";
import type { BackendCapabilities, SpendGuard, SpendProfile } from "../sdk/backend.ts";
import {
  describeSpendGuardStop,
  isPricedProfile,
  MIN_REASK_OUTPUT_TOKENS,
  REASK_MAX_MODEL_CALLS,
  reaskInputTokensUpper,
  reaskOutputCap,
  worstCaseReaskUsd,
} from "../sdk/spendGuard.ts";
import { DEFAULT_REASK_BUDGET_USD, normalizeReaskBudgetUsd } from "../config.ts";

/**
 * The shared JSON re-ask: resume a session ONCE to re-emit only the final report/verdict JSON
 * block when a run produced no parseable report but the work is (or the reply nearly was) there.
 * Both the autonomous generator (`generate.ts`) and the interactive role-runner (`roleRun.ts`)
 * build their resume request from this one place, so the report-only prompt reads identically and
 * neither copy-pastes the paragraph.
 */
export const REPORT_REASK_PROMPT =
  "Your previous reply had no parseable report JSON. Re-emit ONLY the JSON block per your instructions — nothing else.";

/**
 * The EVALUATOR's cap-death verdict re-ask prompt: a session killed by our budget/turn cap left no
 * verdict-shaped JSON at all (no block, or only incidental non-verdict JSON). Names the *verdict*
 * block specifically — the evaluator analogue of `REPORT_REASK_PROMPT` — so the tight-capped resume
 * (`roleRun.ts`'s cap-death recovery) re-emits ONLY the JSON verdict block, not more grading work.
 * Lives here so the interactive evaluator re-ask shares the one prompt paragraph and `roleRun.ts`
 * never copy-pastes a re-ask literal of its own.
 */
export const VERDICT_REASK_PROMPT =
  "Your previous reply had no parseable JSON verdict. Re-emit ONLY the JSON verdict block per your instructions — nothing else.";

/**
 * The evaluator's WRONG-SHAPE verdict re-ask: a JSON block WAS emitted but it fails `isVerdict`
 * (e.g. missing/non-object `scores`, missing `verdict`/`weightedTotal`). A generic "re-emit the
 * block" can't fix a block that was already emitted, so this NAMES the specific required fields
 * the best verdict-like candidate is missing/invalid (computed by the caller) — while still
 * instructing "re-emit ONLY the JSON block". Kept here so the paragraph lives in one place.
 */
export function verdictReaskPrompt(missingFields: string[]): string {
  const fields = missingFields.length ? missingFields.join(", ") : "scores, verdict";
  return `Your previous reply had a JSON block but of the wrong shape — the verdict is missing or has an invalid value for: ${fields}. Re-emit ONLY the JSON verdict block per your instructions, with the required field(s) present and valid — nothing else.`;
}

/** A report re-ask needs exactly ONE turn: enough to re-emit the block, not enough to re-enter
 *  work. The role-runner's cap-death re-ask pins this so a session resumed after a cap can't
 *  quietly keep building past the cap it just hit. */
export const REPORT_REASK_MAX_TURNS = 1;

/**
 * Minimum USD floor for a re-ask, independent of the dying run's own observed cost: enough to
 * cover one turn on an EXPENSIVE model. Real-world evidence (trace 2026-07-13T07-52-03): a single
 * opus turn cost $1.5775 — well above the old blind, hard-coded per-re-ask budget this helper
 * replaces (previously a flat half-dollar), so an opus re-ask died with `error_max_budget_usd`
 * before ever emitting the JSON block, making the whole cap-death recovery inert on exactly the
 * role (opus fallback) most likely to need it. This floor sits with headroom above that observed
 * cost.
 */
const REASK_MIN_BUDGET_USD = 2;

/** Headroom multiplier over the dying run's own `observedCostUsd`: a resumed turn re-emitting the
 *  same report/verdict tends to cost roughly what the dying turn cost, so give it margin rather
 *  than a bare 1x (which could clip on a session that ran slightly hotter than usual). */
const REASK_OBSERVED_MARGIN = 1.25;

/**
 * ABSOLUTE ceiling on a re-ask's authorized spend — the bound that makes the per-item cap mean
 * something again.
 *
 * `observedCostUsd` is a proxy for what ONE expensive turn costs, and it is a good proxy only while
 * the dying run was short. On the runs that actually need recovery it is the opposite: a run killed
 * by the budget cap has `observedCostUsd ≈ runCapUsd`, so `observed * margin` exceeded the cap, the
 * clamp returned the cap, and the re-ask was authorized to spend the WHOLE cap a second time —
 * `cap + cap`. Field evidence (2026-09-14/15): a $12-capped generator finished at $14.43 and a
 * $14-capped one at $16.78, both via the post-cap re-ask; a run that never re-asked came in under.
 * The real spend was ~one turn, but nothing in the numbers said it had to be.
 *
 * The re-ask is structurally ONE text-only turn (`reportReaskOverrides`' `tightCap`), so its budget
 * never needs to scale with the run it recovers. Bounding it makes the effective per-item ceiling
 * `cap + min(ceiling, cap)` — a number a caller can size for (see `effectiveBudgetCeilingUsd`)
 * instead of an unannounced doubling.
 *
 * The ceiling itself is the `build.reaskBudgetUsd` knob (every live call site passes it); this is
 * only its DEFAULT, kept exported for callers/tests that reason about the default. `0` = no re-ask
 * allowance. Sits above the observed opus-turn cost with headroom.
 */
export const REASK_MAX_BUDGET_USD = DEFAULT_REASK_BUDGET_USD;

/**
 * Derive the one-shot re-ask's USD budget cap from the run that just died, replacing the old
 * blind, hard-coded per-re-ask budget constant this module used to export. Both documented design
 * intents from that constant are preserved, just computed instead of hard-coded:
 *   1. **Covers one turn on an expensive model** — floored at `REASK_MIN_BUDGET_USD` (with margin
 *      over `observedCostUsd`, in case the dying run itself ran hotter than that floor), so the
 *      resumed turn isn't killed by `error_max_budget_usd` before it can emit JSON.
 *   2. **Never authorizes MORE spend than the run it's recovering from** — when `runCapUsd` is a
 *      real (positive) limit, the derived value is clamped to it. `runCapUsd <= 0` means unlimited
 *      (existing Sparra budget semantics — see `budgetExceeded`), so no clamp applies.
 *      NOTE this is a ceiling, NOT a "materially tighter than the dying run" guarantee, and
 *      deliberately so: the two intents conflict when the cap is small (a flat fraction of a $1 cap
 *      reintroduces the very `error_max_budget_usd` death this fixes).
 *   3. **Never scales with the dying run** — bounded above by `reaskCapUsd` (`build.reaskBudgetUsd`,
 *      default `REASK_MAX_BUDGET_USD`). Without that bound, a BUDGET-cap death (`observedCostUsd ≈
 *      runCapUsd`) pushed `observed * margin` past the cap and the clamp handed the re-ask the run's
 *      FULL cap, so a capped item's real ceiling was `cap + cap`. Read `effectiveBudgetCeilingUsd` for
 *      the number a caller should size for. `reaskCapUsd: 0` authorizes nothing (returns 0).
 * The authorization is ENFORCED on Claude by the spend guard `planReask` attaches — a per-call output
 * cap sized so the worst case fits, thinking off, full-price input, no compaction
 * (`src/sdk/spendGuard.ts`) — on top of `reportReaskOverrides`' `tightCap` (ONE turn, text-only, no
 * tools). One turn alone does NOT bound spend: a single resumed turn re-reads the
 * dying session's whole context, which on an expensive model can cost more than the authorization
 * (field, 2026-10-17). Don't "fix" either by shrinking the USD floor.
 * All four re-ask call sites — the autonomous generator's turn-cap recovery (`generate.ts`), the
 * interactive role-runner's writer cap-death AND evaluator verdict re-ask (`roleRun.ts`), and the
 * evaluator verdict re-ask (`evaluate.ts`) — derive their `maxBudgetUsd` through this ONE helper
 * (via `planReask`, passing `config.build.reaskBudgetUsd`) so the cap can't silently drift out of
 * sync between them; no caller should keep its own cap literal.
 */
export function reaskBudgetUsd(observedCostUsd: number, runCapUsd: number, reaskCapUsd: number = REASK_MAX_BUDGET_USD): number {
  const ceiling = normalizeReaskBudgetUsd(reaskCapUsd, { silent: true });
  if (ceiling === 0) return 0; // no re-ask allowance: the cap is absolute
  const observed = Number.isFinite(observedCostUsd) && observedCostUsd > 0 ? observedCostUsd : 0;
  const desired = Math.min(
    Math.max(REASK_MIN_BUDGET_USD, observed * REASK_OBSERVED_MARGIN),
    ceiling // never scales with the dying run — one turn is one turn
  );
  return runCapUsd > 0 ? Math.min(desired, runCapUsd) : desired;
}

/**
 * The per-item ceiling a caller should actually size for: the cap PLUS the one-shot re-ask that can
 * follow a cap death. The cap alone is a pre-re-ask ceiling — the harness stops *working* the item
 * at the cap, then spends one more hard-bounded turn to recover the report/verdict the cap-death
 * forfeited. A caller that must not exceed a hard number sets `maxBudgetUsdPerItem` such that THIS
 * is the number, or sets `build.reaskBudgetUsd: 0` (or `build.jsonReask: false`) and accepts losing
 * capped-run reports. `runCapUsd <= 0` is unlimited (existing Sparra semantics), so the ceiling is
 * unlimited too (0).
 */
export function effectiveBudgetCeilingUsd(runCapUsd: number, reaskCapUsd: number = REASK_MAX_BUDGET_USD): number {
  if (runCapUsd <= 0) return 0; // unlimited
  return runCapUsd + reaskBudgetUsd(runCapUsd, runCapUsd, reaskCapUsd);
}

/** Format a USD figure the way the budget logs do (2dp, no trailing noise). */
const usd = (n: number): string => `$${n.toFixed(2)}`;

/** Spend within this of the authorization is "within it" (the figures print at 2dp). */
const USD_EPSILON = 0.005;

/**
 * The one line that makes a post-cap overage self-explaining wherever a re-ask recovers a report or
 * verdict. Two field runs ($12 cap → $14.43, $14 cap → $16.78) looked like the cap simply failing to
 * hold; the spend was real and legitimate — a recovery turn charged after the cap stopped the work —
 * but nothing in the output said so, so it read as a broken guard on a paid role.
 *
 * `spentUsd` must be the re-ask's OWN spend (`settleReask`), never a resumed session's carried-over
 * total. Every sentence stays true: when the spend somehow exceeds the authorization (the guard is an
 * estimate) the note says so instead of advertising a ceiling this call already broke.
 * Returns "" when there is no cap to overshoot (`runCapUsd <= 0` = unlimited).
 */
export function reaskOverageNote(
  spentUsd: number,
  authorizedUsd: number,
  runCapUsd: number,
  reaskCapUsd: number = REASK_MAX_BUDGET_USD
): string {
  if (runCapUsd <= 0) return "";
  const spent = Number.isFinite(spentUsd) && spentUsd > 0 ? spentUsd : 0;
  const ceiling = effectiveBudgetCeilingUsd(runCapUsd, reaskCapUsd);
  if (spent > authorizedUsd + USD_EPSILON) {
    return (
      ` The re-ask spent ${usd(spent)} — OVER its ${usd(authorizedUsd)} authorization (the bound's assumed pricing range ` +
      `or the CLI's call count didn't hold for this turn) — AFTER the ${usd(runCapUsd)} cap, so this call exceeded its ${usd(ceiling)} ceiling ` +
      `(set build.reaskBudgetUsd: 0 or build.jsonReask: false to make the cap absolute).`
    );
  }
  return (
    ` The re-ask spent ${usd(spent)} (authorized ≤ ${usd(authorizedUsd)}) AFTER the ${usd(runCapUsd)} cap: ` +
    `the per-item cap is a PRE-re-ask ceiling, so size for ${usd(ceiling)} ` +
    `(set build.reaskBudgetUsd: 0 or build.jsonReask: false to make the cap absolute and forfeit capped-run reports).`
  );
}

/** The bounded re-ask's request caps: `reportReaskOverrides`' `tightCap`. */
export interface ReaskTightCap {
  maxBudgetUsd: number;
  /** The structural bound the backend enforces (per-call output cap sized to the authorization). */
  spendGuard?: SpendGuard;
}

/**
 * Whether (and how) a post-cap re-ask may run — decided BEFORE any resumed session starts:
 *   • `off`  — `build.reaskBudgetUsd: 0`: no re-ask allowance, exactly like `build.jsonReask: false`
 *              (no session, no cut-short flag — the operator chose an absolute cap). Every backend.
 *   • `skip` — a USD-priced backend whose re-ask can't be kept within the authorization: it can't
 *              guard a turn (`capabilities.spendGuard`), or even a `MIN_REASK_OUTPUT_TOKENS` output cap
 *              leaves a worst case above it (`reaskOutputCap`). The caller reports `reaskCutShort`.
 *   • `run`  — resume with `tightCap`. On a spend-guarding backend it carries the guard with the
 *              output cap N that makes the worst case ≤ the authorization by construction. On a
 *              backend that reports NO USD (`capabilities.cost !== "usd"`, i.e. Codex) the USD overspend
 *              this bound exists for can't be measured or occur in Sparra's accounting, so the re-ask
 *              runs as before — one text-only, read-only turn, UNMETERED in USD (`unmetered: true`).
 * When the dying run left no priced profile the plan still runs with an un-priced guard: the backend
 * itself refuses it (`spendGuardStop.reason: "unpriced"`) without starting a session.
 */
export type ReaskPlan =
  | { kind: "off" }
  | { kind: "skip"; authorizedUsd: number; reason: string }
  | { kind: "run"; authorizedUsd: number; tightCap: ReaskTightCap; unmetered?: boolean };

export function planReask(opts: {
  observedCostUsd: number;
  runCapUsd: number;
  /** `config.build.reaskBudgetUsd`. */
  reaskCapUsd: number;
  /** The backend the re-ask would resume on (default "claude", like `runSession`). */
  backend?: string;
  /** The dying run's `spendProfile`. */
  profile?: SpendProfile;
}): ReaskPlan {
  const authorizedUsd = reaskBudgetUsd(opts.observedCostUsd, opts.runCapUsd, opts.reaskCapUsd);
  if (authorizedUsd <= 0) return { kind: "off" };
  const backend = opts.backend ?? "claude";
  const caps = backendCapabilities(backend);
  if (caps && caps.spendGuard !== true && caps.cost !== "usd") {
    return { kind: "run", authorizedUsd, unmetered: true, tightCap: { maxBudgetUsd: authorizedUsd } };
  }
  if (caps?.spendGuard !== true) {
    return {
      kind: "skip",
      authorizedUsd,
      reason: `backend "${backend}" bills in USD but cannot bound a single turn's spend to the ${usd(authorizedUsd)} authorization, so the re-ask was skipped rather than run unbounded`,
    };
  }
  if (!isPricedProfile(opts.profile)) {
    // The backend refuses an unpriced guard itself (no session); kept on this path so that refusal
    // is the backend's call and is reported from its own result.
    return { kind: "run", authorizedUsd, tightCap: { maxBudgetUsd: authorizedUsd, spendGuard: { limitUsd: authorizedUsd } } };
  }
  const maxOutputTokens = reaskOutputCap(opts.profile, authorizedUsd);
  if (maxOutputTokens === undefined) {
    const worst = worstCaseReaskUsd(opts.profile, MIN_REASK_OUTPUT_TOKENS);
    return {
      kind: "skip",
      authorizedUsd,
      reason: `worst-case cost ${usd(worst)} of re-reading the dying session's ~${Math.round(reaskInputTokensUpper(opts.profile))}-token context (up to ${REASK_MAX_MODEL_CALLS} requests at full input price, even with a ${MIN_REASK_OUTPUT_TOKENS}-token output cap) exceeds the ${usd(authorizedUsd)} re-ask authorization (build.reaskBudgetUsd), so the re-ask was skipped`,
    };
  }
  return {
    kind: "run",
    authorizedUsd,
    tightCap: { maxBudgetUsd: authorizedUsd, spendGuard: { limitUsd: authorizedUsd, profile: opts.profile, maxOutputTokens } },
  };
}

/** Capability lookup; undefined for an unregistered backend id (treated as unable to guard). */
function backendCapabilities(id: string): BackendCapabilities | undefined {
  try {
    return getBackend(id).capabilities;
  } catch {
    return undefined;
  }
}

/**
 * The re-ask's OWN spend. Per the installed `sdk.d.ts` (`total_cost_usd`), "a resumed or forked session
 * continues from the total its transcript saved, when it has one" — so a resumed re-ask's `costUsd` can
 * include the dying run's whole spend. Adding it to the run's total double-counts, and quoting it as
 * the re-ask's spend overstates it (the likely source of the field's "$8.35 (authorized ≤ $4.00)").
 * The backend's own streamed estimate (`streamedCostUsd`, which never carries totals over) decides
 * which reading is right: if `costUsd − priorCostUsd` is the closer match, the total was carried.
 * Without a streamed estimate `costUsd` is returned unchanged (the conservative, larger reading).
 */
export function reaskSpentUsd(retry: Pick<RunResult, "costUsd" | "streamedCostUsd">, priorCostUsd: number): number {
  const reported = Number.isFinite(retry.costUsd) && retry.costUsd > 0 ? retry.costUsd : 0;
  const streamed = retry.streamedCostUsd;
  if (streamed === undefined || !Number.isFinite(streamed)) return reported;
  const prior = Number.isFinite(priorCostUsd) && priorCostUsd > 0 ? priorCostUsd : 0;
  if (prior > 0 && reported >= prior && Math.abs(reported - prior - streamed) < Math.abs(reported - streamed)) {
    return reported - prior;
  }
  return reported;
}

/**
 * Settle a re-ask that ran: its own spend (`reaskSpentUsd`) and, when it was cut short by the spend
 * guard (refused/aborted) or died on its own budget cap, why. "No usable block" is the caller's call
 * (report vs verdict shape) — use `cutShort ?? noBlockReason` there.
 */
export function settleReask(retry: RunResult, priorCostUsd: number): { spentUsd: number; cutShort?: string } {
  const spentUsd = reaskSpentUsd(retry, priorCostUsd);
  if (retry.spendGuardStop) return { spentUsd, cutShort: describeSpendGuardStop(retry.spendGuardStop) };
  if (retry.hitBudget) return { spentUsd, cutShort: "the re-ask hit its own budget cap (error_max_budget_usd) before emitting a block" };
  return { spentUsd };
}

/**
 * The `errors` line for a cut-short re-ask. Says recovery did NOT happen, why, and that the cap
 * telemetry stands — so nobody reads the missing report/verdict as a grading or building failure.
 */
export function reaskCutShortLine(label: string, what: "report" | "verdict", reason: string): string {
  return (
    `${label}: ${what} recovery CUT SHORT — the one-shot re-ask (build.jsonReask) recovered no ${what}: ${reason}. ` +
    `The cap telemetry above stands; resume the session with a larger budget, or raise build.reaskBudgetUsd.`
  );
}

/**
 * Session-request overrides for the one-shot report re-ask: resume the dying session with the
 * report-only prompt. Spread over the caller's base request. `tightCap` (used by all four re-ask
 * call sites — the autonomous generator's turn-cap recovery, the interactive role-runner's
 * budget/turn-cap recovery for both writer and evaluator, and the evaluator verdict re-ask)
 * additionally PINS the re-ask to one turn + a `reaskBudgetUsd`-derived USD cap, carries the
 * `planReask` spend guard (the bound that holds INSIDE the turn) plus `effort: "low"` (a spend
 * reducer), AND makes the resumed turn genuinely TEXT-ONLY so it can only re-emit the report — it
 * can't re-enter work:
 *   • `tools: []` — the Claude backend maps `req.tools → options.tools`; an empty array means NO
 *     built-in tools are available, so nothing (Write/Edit/Bash) can be induced or invoked.
 *   • `permissionMode: "default"` (NOT "plan") — plan mode was dropped because plan mode's own
 *     system prompt induces the model to Write a plan file; the read-only sandbox then BLOCKS that
 *     Write and the single turn is consumed → error_max_turns with no JSON. Tool-stripping is the
 *     correct write-block for the Claude path; plan mode is no longer needed.
 *   • `readOnly: true` — keeps the Codex read-only sandbox intent (Codex ignores `tools`/
 *     `permissionMode` but reads `readOnly` for its sandbox mode).
 *   • `hooks: undefined` — present so it wins over an inherited writer `hooks`.
 *   • `mcpServers: undefined`, `allowedTools: undefined` — a text-only re-emit needs no MCP tools;
 *     clearing these prevents any inherited tool-enabling fields from reaching the resumed turn.
 * Spread AFTER `commonReq`, these win. No `tightCap` → exactly `{role, prompt, resume}` (the
 * autonomous generator's own clean-end no-JSON path — the run ended normally, so re-entering a
 * turn without the tight cap is fine — is the one re-ask path that omits `tightCap`; every other
 * caller, including `evaluate.ts`'s verdict re-ask, passes it).
 *
 * `prompt` overrides the default report-only prompt — the interactive EVALUATOR cap-death re-ask
 * passes `VERDICT_REASK_PROMPT`, and both it and the `evaluate.ts` verdict re-ask pass a
 * field-targeted `verdictReaskPrompt(...)` on a wrong-shape block (re-emit the verdict, not a
 * generator report), so every writer and evaluator resume shares this ONE overrides builder and
 * every re-ask *prompt-building* literal stays here (or in the caller's own no-JSON verdict prompt,
 * which pre-dates this module and is intentionally a separate short literal). Defaults to
 * `REPORT_REASK_PROMPT` (writer/generator path unchanged).
 */
export function reportReaskOverrides(opts: {
  role: string;
  sessionId: string;
  tightCap?: ReaskTightCap;
  prompt?: string;
}): Partial<RunSessionParams> {
  return {
    role: opts.role,
    prompt: opts.prompt ?? REPORT_REASK_PROMPT,
    resume: opts.sessionId,
    ...(opts.tightCap
      ? {
          maxTurns: REPORT_REASK_MAX_TURNS,
          maxBudgetUsd: opts.tightCap.maxBudgetUsd,
          // The HARD bound (spend-guarding backends): a per-call output cap sized so the worst case fits
          // the authorization (`maxBudgetUsd` alone is only checked once the turn's spend accrues) —
          // plus `effort: "low"`, a spend reducer, not a bound. Unguarded (Codex) re-asks keep the
          // role's effort exactly as before.
          ...(opts.tightCap.spendGuard ? { spendGuard: opts.tightCap.spendGuard, effort: "low" as const } : {}),
          // Strip all tool surface: empty tools array → nothing can be invoked on the Claude
          // path; cleared MCP/allowedTools so no inherited writer tool-enablers leak through.
          tools: [] as string[],
          mcpServers: undefined,
          allowedTools: undefined,
          // Use default permission mode (not plan — plan mode's own prompt invites a plan-file
          // Write that the sandbox then blocks, burning the single turn with no JSON emitted).
          permissionMode: "default" as const,
          // Read-only sandbox for Codex; cleared hooks so the Claude backend derives RO hooks.
          readOnly: true,
          hooks: undefined,
        }
      : {}),
  };
}
