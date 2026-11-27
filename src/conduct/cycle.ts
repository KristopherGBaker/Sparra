import type { ParentSummary, RunRoleSpec } from "../../conductors/core/index.ts";

/**
 * `src/conduct/cycle.ts` — `sparra conduct`'s per-unit cycle primitives: the CONTRACT phase
 * (`negotiateContract`: run a `contract-evaluator` until it AGREES, or rounds run out), the pure
 * per-round decision (`decideFromEvaluation`), and the deterministic generate → cross-model
 * evaluate → decide round loop (`runBuildCycle`) composed with the contract phase into `runUnit`.
 *
 * These lived in `conductors/core/{loop,contract}.ts` while the HTTP bridge `/unit` endpoint and the
 * Pi `/sparra-loop` command also consumed them; both were removed 2026-11-27 and conduct is now the
 * only consumer, so they live with it. The hybrid runner (`unitRunner.ts`) uses `negotiateContract` +
 * the {@link DecideFn} seam; the brainless `runConduct` path uses `runUnit`.
 *
 * This module never spawns a process or parses an envelope itself — it only calls the injected
 * {@link RoleRunner} (production: `conductors/core`'s `runRole`; tests: a scripted fake) and reasons
 * over the {@link ParentSummary} it returns. It therefore never reads a holdout file and never
 * carries a holdout-bearing field (`resultText`/`resultDigest`/`traceDir`) — those are already
 * redacted by `toParentSummary` before a summary ever reaches this file. Contract agreement is
 * detected SOLELY from the structured `contractAgreed` boolean; the critique prose is never read —
 * only its `outPath` is threaded forward to the next round's spec builder.
 */

/** The injected role executor. Production wires the core `runRole`; tests wire a scripted fake. */
export type RoleRunner = (spec: RunRoleSpec) => Promise<ParentSummary>;

/** Per-round context handed to a {@link BuildCycleConfig}'s spec builders, so each round can inject
 *  prior blocking feedback / a pivot signal into the role's args. */
export interface RoundContext {
  round: number;
  /** The prior round's `evaluator.blocking` lines (holdout-safe), or `[]` on round 1. */
  feedback: string[];
  /** True once `pivotAfterFailures` consecutive fails have been hit — the next round should try a
   *  different approach rather than a small revision. */
  pivoting: boolean;
  /** Prior rounds' runner-persisted redacted verdict FILE paths (never contents), in round order.
   *  `[]`/absent on round 1. An evaluator spec builder threads these forward as repeatable
   *  `--prior-blocking <path>` so a re-grade verifies settled blocking ground rather than
   *  re-litigating it. Holdout-safe: each verdict file is already holdout-redacted by the runner. */
  priorVerdictPaths?: string[];
}

/** A per-round decision function: the SAME signature as {@link decideFromEvaluation}. Injecting one
 *  lets `sparra conduct`'s judgment-strategy seam consult a pluggable strategy at the judgment point
 *  without reimplementing the round loop. Defaults to {@link decideFromEvaluation}. */
export type DecideFn = (
  evaluator: ParentSummary,
  state: { consecutiveFailures: number },
  config: { pivotAfterFailures: number; requireCrossModel: boolean },
) => Decision;

/** Config for one build cycle: how to build each round's generator/evaluator spec, and the loop's
 *  stopping/pivoting thresholds. */
export interface BuildCycleConfig {
  generatorSpec: (ctx: RoundContext) => RunRoleSpec;
  evaluatorSpec: (ctx: RoundContext) => RunRoleSpec;
  /** Max rounds before giving up. Default 5. */
  maxRounds?: number;
  /** Consecutive evaluator FAILs before pivoting instead of revising. Default 2. */
  pivotAfterFailures?: number;
  /** Reject a same-model "pass" as acceptance evidence. Default true. */
  requireCrossModel?: boolean;
  /** Injected per-round decision strategy. Defaults to {@link decideFromEvaluation} (identical
   *  behavior when omitted), so a host can supply a judgment strategy at the decision point. */
  decide?: DecideFn;
}

/** The decision made after one round's evaluation. */
export type Decision = "accept" | "revise" | "pivot" | "grade-not-independent" | "inconclusive";

/** The terminal outcome of a whole build cycle. */
export type CycleOutcome = "accepted" | "exhausted" | "grade-not-independent" | "inconclusive";

/** One round's generator/evaluator summaries and the decision reached from them. */
export interface RoundRecord {
  round: number;
  generator: ParentSummary;
  evaluator: ParentSummary;
  decision: Decision;
}

/** The full result of a build cycle. */
export interface BuildCycleResult {
  outcome: CycleOutcome;
  rounds: RoundRecord[];
  finalVerdict?: ParentSummary;
}

const DEFAULT_MAX_ROUNDS = 5;
const DEFAULT_PIVOT_AFTER_FAILURES = 2;
const DEFAULT_REQUIRE_CROSS_MODEL = true;

/**
 * PURE decision function: given one evaluator {@link ParentSummary} and the running
 * `consecutiveFailures` count, decide what to do next. Never touches I/O.
 *
 * Order of checks (per the cross-model gate first): a `sameModelGrade === true` evaluation is
 * rejected as acceptance evidence EVEN IF `verdict === "pass"` — a same-model grader collapsing the
 * gate is not a pass, it's a configuration problem the caller must fix with a distinct grader.
 */
export function decideFromEvaluation(
  evaluator: ParentSummary,
  state: { consecutiveFailures: number },
  config: { pivotAfterFailures: number; requireCrossModel: boolean },
): Decision {
  if (config.requireCrossModel && evaluator.sameModelGrade === true) {
    return "grade-not-independent";
  }
  if (evaluator.verdict === "pass") {
    return "accept";
  }
  if (evaluator.verdict === "fail") {
    return state.consecutiveFailures + 1 >= config.pivotAfterFailures ? "pivot" : "revise";
  }
  // null/undefined verdict — abnormal (e.g. the role errored before producing a verdict).
  return "inconclusive";
}

/**
 * Run one build cycle: generate → evaluate → decide, up to `config.maxRounds`. Orchestrates ONLY
 * via `deps.runRole` — never spawns a process or parses an envelope itself; the injected runner
 * (core `runRole`, or a test fake) is the sole boundary that ever touches a raw payload.
 */
export async function runBuildCycle(
  deps: { runRole: RoleRunner },
  config: BuildCycleConfig,
): Promise<BuildCycleResult> {
  const maxRounds = config.maxRounds ?? DEFAULT_MAX_ROUNDS;
  const pivotAfterFailures = config.pivotAfterFailures ?? DEFAULT_PIVOT_AFTER_FAILURES;
  const requireCrossModel = config.requireCrossModel ?? DEFAULT_REQUIRE_CROSS_MODEL;
  const decide = config.decide ?? decideFromEvaluation;

  const rounds: RoundRecord[] = [];
  let round = 1;
  let consecutiveFailures = 0;
  let feedback: string[] = [];
  let pivoting = false;
  let lastEvaluator: ParentSummary | undefined;
  // Each graded round's persisted verdict path, threaded forward as the NEXT round's evaluator
  // `--prior-blocking` (settled-ground re-grade). Paths only — never contents.
  const priorVerdictPaths: string[] = [];

  while (round <= maxRounds) {
    const ctx: RoundContext = { round, feedback, pivoting, priorVerdictPaths: [...priorVerdictPaths] };
    const generator = await deps.runRole(config.generatorSpec(ctx));
    const evaluator = await deps.runRole(config.evaluatorSpec(ctx));
    lastEvaluator = evaluator;
    if (evaluator.verdictPath) priorVerdictPaths.push(evaluator.verdictPath);

    const decision = decide(
      evaluator,
      { consecutiveFailures },
      { pivotAfterFailures, requireCrossModel },
    );
    rounds.push({ round, generator, evaluator, decision });

    if (decision === "accept") {
      return { outcome: "accepted", rounds, finalVerdict: evaluator };
    }
    if (decision === "grade-not-independent") {
      return { outcome: "grade-not-independent", rounds, finalVerdict: evaluator };
    }
    if (decision === "inconclusive") {
      return { outcome: "inconclusive", rounds, finalVerdict: evaluator };
    }
    if (decision === "revise") {
      consecutiveFailures++;
      feedback = evaluator.blocking ?? [];
      pivoting = false;
      round++;
      continue;
    }
    // decision === "pivot"
    consecutiveFailures = 0;
    feedback = evaluator.blocking ?? [];
    pivoting = true;
    round++;
  }

  return { outcome: "exhausted", rounds, finalVerdict: lastEvaluator };
}

/** Per-round context handed to a {@link ContractNegotiationConfig.contractEvaluatorSpec}, so each
 *  round can add `--prior-critique <path>` args for the prior rounds' critiques. */
export interface ContractRoundContext {
  round: number;
  /** Paths (never contents) of prior rounds' non-agreed critiques, in round order. `[]` on round 1. */
  priorCritiquePaths: string[];
}

/** Config for one contract negotiation: how to build each round's `contract-evaluator` spec, and
 *  the loop's stopping threshold. */
export interface ContractNegotiationConfig {
  contractEvaluatorSpec: (ctx: ContractRoundContext) => RunRoleSpec;
  /** OPTIONAL `contract-generator` spec. When present, each round FIRST drafts/revises the proposed
   *  contract via this spec (threading the same `priorCritiquePaths` so a round>1 revision sees the
   *  prior rounds' critiques), THEN critiques it with `contractEvaluatorSpec`. When omitted the
   *  behavior is unchanged — the evaluator critiques a pre-existing contract file, as before. */
  contractGeneratorSpec?: (ctx: ContractRoundContext) => RunRoleSpec;
  /** Max rounds before giving up. Default 3. */
  maxRounds?: number;
}

/** One round's contract-evaluator summary and whether it signalled agreement. */
export interface ContractRoundRecord {
  round: number;
  /** The round's `contract-generator` summary, when a `contractGeneratorSpec` was configured. Its
   *  `outPath` (never contents) locates the drafted proposal the host may finalize. */
  generator?: ParentSummary;
  evaluator: ParentSummary;
  agreed: boolean;
}

/** The full result of a contract negotiation. */
export interface ContractNegotiationResult {
  agreed: boolean;
  rounds: ContractRoundRecord[];
  /** Paths of every non-agreed round's critique, in round order (the same list threaded into the
   *  final round's `ContractRoundContext`). */
  critiquePaths: string[];
}

const DEFAULT_CONTRACT_MAX_ROUNDS = 3;

/**
 * Run the CONTRACT phase: call `config.contractEvaluatorSpec` via `deps.runRole` up to
 * `config.maxRounds` (default 3), detecting agreement from `evaluator.contractAgreed === true`.
 * Each non-agreed round's `outPath` (if present) is threaded forward as the next round's
 * `priorCritiquePaths` — the critique FILE is never read here.
 */
export async function negotiateContract(
  deps: { runRole: RoleRunner },
  config: ContractNegotiationConfig,
): Promise<ContractNegotiationResult> {
  const maxRounds = config.maxRounds ?? DEFAULT_CONTRACT_MAX_ROUNDS;
  const rounds: ContractRoundRecord[] = [];
  const priorCritiquePaths: string[] = [];

  for (let round = 1; round <= maxRounds; round++) {
    const ctx: ContractRoundContext = { round, priorCritiquePaths: [...priorCritiquePaths] };
    // Optional generator phase: draft/revise the proposal FIRST, threading the same prior critiques.
    const generator = config.contractGeneratorSpec
      ? await deps.runRole(config.contractGeneratorSpec(ctx))
      : undefined;
    const evaluator = await deps.runRole(config.contractEvaluatorSpec(ctx));
    const agreed = evaluator.contractAgreed === true;
    rounds.push({ round, ...(generator ? { generator } : {}), evaluator, agreed });

    if (agreed) {
      return { agreed: true, rounds, critiquePaths: priorCritiquePaths };
    }
    // Only the EVALUATOR's critique path threads forward — never the generator's proposal path.
    if (evaluator.outPath) {
      priorCritiquePaths.push(evaluator.outPath);
    }
  }

  return { agreed: false, rounds, critiquePaths: priorCritiquePaths };
}

/** Config for a full unit: negotiate the contract, then (if agreed, or `proceedIfNotAgreed`) run
 *  the existing generate → evaluate → decide build cycle over it. */
export interface RunUnitConfig extends BuildCycleConfig {
  contract: ContractNegotiationConfig;
  /** Proceed to `runBuildCycle` even when the contract negotiation was not agreed (rounds
   *  exhausted). Default false — the caller may still choose to proceed with the strongest
   *  proposal, but only by explicit opt-in. */
  proceedIfNotAgreed?: boolean;
}

/** The terminal outcome of a full unit run: either the contract phase stopped it
 *  (`"contract-not-agreed"`) or it mirrors the underlying build cycle's outcome. */
export type UnitOutcome = CycleOutcome | "contract-not-agreed";

/** The full result of a unit run. */
export interface RunUnitResult {
  outcome: UnitOutcome;
  contract: ContractNegotiationResult;
  cycle?: BuildCycleResult;
}

/**
 * Run a full unit: negotiate the contract, then — only if agreed (or `config.proceedIfNotAgreed`)
 * — run the existing `runBuildCycle` over `config`. Reuses `runBuildCycle` rather than
 * reimplementing the generate → evaluate → decide loop.
 */
export async function runUnit(
  deps: { runRole: RoleRunner },
  config: RunUnitConfig,
): Promise<RunUnitResult> {
  const contract = await negotiateContract(deps, config.contract);

  if (!contract.agreed && !config.proceedIfNotAgreed) {
    return { outcome: "contract-not-agreed", contract };
  }

  const cycle = await runBuildCycle(deps, config);
  return { outcome: cycle.outcome, contract, cycle };
}
