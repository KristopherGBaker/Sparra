import type { Ctx } from "../context.ts";
import { fill } from "../prompts.ts";
import { runSession } from "../sdk/session.ts";
import { idleTimeoutMs } from "../config.ts";
import type { RunResult, RunSessionParams } from "../sdk/session.ts";
import type { SessionNotStarted } from "../sdk/backend.ts";
import { contractEvaluatorGuard, readOnlyGuard } from "../sdk/guard.ts";
import { holdoutFreeCwd } from "./readscope.ts";
import { appendText, readText, writeText, exists } from "../util/io.ts";
import { detail, info, ok, warn } from "../util/log.ts";
import { readMemory, memorySection } from "../memory.ts";
import { readHoldout, assertNoHoldoutLeak, loadForbidRolePrompt, makeHoldoutReadDecider, redactHoldout } from "./holdout.ts";
import { classifyExec, extractVerifyCommands, renderExecOutcome, runVerifyCommand, verifyTimeoutMs, type CommandExecutor } from "./exec.ts";
import { buildDropGuardReport, findUncitedDrops } from "./dropGuard.ts";
import { contractModeClauses } from "./modeText.ts";
import { selectMapContext } from "./mapContext.ts";
import { normalizeOutCapture } from "./outCapture.ts";
import type { WorkItem } from "./types.ts";
import { getBackend } from "../sdk/session.ts";
import { createSandboxSessionEnv, judgeCapabilityNotesText, contractEvaluatorVerifyNoteText, withJudgeSandboxFlag } from "./judgeScratch.ts";
import { isLinkedWorktree } from "../util/git.ts";

import { parseContractAgreement, stripTrailingAgreementMarker } from "../roleEnvelope.ts";
const SECTION = "## AGREED CONTRACT";

/** The contract's assertion-count guide (an upper guide, scaled down per item), filled into both
 *  contract-role prompts by this file and `roleRun.ts` (formerly `contract.assertionMin`/`Max`). */
export const CONTRACT_ASSERTION_MIN = 6;
export const CONTRACT_ASSERTION_MAX = 20;

// Delta marker injected on round>1 evaluator calls (alongside the prior critiques). The FULL
// re-critique rule (grade only the delta, don't reopen settled ground, don't reverse without
// citing the round, style nits non-blocking) lives ONCE in the contract-evaluator's own system
// prompt (DEFAULT_PROMPTS["contract-evaluator"] in `src/prompts.ts`, "on a RE-CRITIQUE round…") —
// that prompt is loaded into this SAME session (see `roleSystemPrompt`/`evalSystem` above and
// `roleRun.ts`'s `roleSystemPrompt` call composed with `resolvePriorCritiqueBlock`'s task text), so
// restating the rule here would be a same-session duplicate. This instruction therefore carries
// only the SESSION-SPECIFIC context the prompt can't know statically: that this round IS a
// re-critique and where the labeled prior critiques are. The distinctive `RE-CRITIQUE:` marker is
// asserted by the round-shape tests. Exported so the interactive role-runner (`roleRun.ts`) reuses
// the EXACT same instruction when a conductor drives re-critique rounds via `priorCritiquePaths` —
// the two paths must not drift.
export const RE_CRITIQUE_INSTRUCTION =
  `RE-CRITIQUE: this is a revision of a contract you already critiqued — apply the re-critique rule from your instructions. Prior critiques are below, labeled by round.`;

// Accepted-blocking instruction injected on re-grade artifact evaluator rounds. The conductor
// ACCEPTED these blockings from a prior round (including any out-of-scope carve-out); a fresh
// stateless re-grade must not whipsaw-bounce an accepted fix or reverse an accepted carve-out.
// The distinctive `ACCEPTED-BLOCKING:` marker is asserted by the re-grade-shape tests. Exported
// so the interactive role-runner (`roleRun.ts`) uses the EXACT same instruction — must not drift.
export const ACCEPTED_BLOCKING_INSTRUCTION =
  `ACCEPTED-BLOCKING: a prior round raised the blockings below and the conductor ACCEPTED them (including any out-of-scope carve-out). Verify each issue remains resolved. Do NOT reverse an accepted carve-out or re-bounce an accepted fix as out-of-scope. Raise nothing new unless correctness-critical.`;

// Retired-holdout instruction injected on re-grade rounds (build-loop AND interactive) when a prior
// round RETIRED a holdout as CONTRACT-CONTRADICTED — the cited contract clause directly contradicts
// the holdout, so the harness removed it from artifact grading. Mirrors the ACCEPTED-BLOCKING
// no-whipsaw rule: a fresh stateless re-grade must not re-raise a settled retirement. The
// distinctive `RETIRED-HOLDOUT:` marker is asserted by the threading tests. Single-sourced here and
// imported by BOTH re-grade paths (`evaluate.ts`/`build.ts` autonomous, `roleRun.ts` interactive) —
// must not drift, exactly like ACCEPTED_BLOCKING_INSTRUCTION.
export const RETIRED_HOLDOUT_INSTRUCTION =
  `RETIRED-HOLDOUT: a prior round flagged the holdout(s) below as CONTRACT-CONTRADICTED and the harness RETIRED them (the cited contract clause directly contradicts the holdout). Do NOT re-raise a retired holdout as blocking or re-fail the artifact over it — the retirement is settled, like an accepted carve-out. Verify only that the carve-out is not being abused (the cited clause still stands in the contract); raise nothing new on the retired holdout.`;

export interface ContractResult {
  text: string;
  agreed: boolean;
  tracesUsed: number;
  /** Set when a negotiation session was never started (pre-spend backend refusal): `agreed` is
   *  false, no AGREED section was written, and the caller must not build on `text`. */
  sessionNotStarted?: SessionNotStarted;
}

/**
 * Generator proposes a "done" contract; adversarial evaluator critiques; iterate
 * until the evaluator agrees or rounds run out. The full negotiation is persisted
 * to contracts/<id>.contract.md (so it's resumable and auditable). The final
 * agreed contract is the spec the generator/evaluator grade against.
 */
export async function negotiateContract(
  ctx: Ctx,
  item: WorkItem,
  traceDir: string,
  traceSeqStart: number,
  /** Prior learnings to inject (the build loop's per-item read: recent memory.md text, or
   *  path-ranked memory.jsonl records under `memory.retrieval: "relevant"`). When omitted, falls
   *  back to reading memory.md. */
  priorLearnings?: string,
  /** The worktree for an isolated build, else `ctx.root`; selects a holdout-free cwd. */
  workspaceDir?: string,
  /** Injectable for tests; defaults to the real SDK session (mirrors generateItem). */
  runSessionFn?: (p: RunSessionParams) => Promise<RunResult>,
  /** Injectable no-model executor for the verify-probe; defaults to the real safe executor. */
  executor?: CommandExecutor
): Promise<ContractResult> {
  const file = ctx.paths.contractFile(item.id);
  const run = runSessionFn ?? runSession;
  const exec = executor ?? runVerifyCommand;
  const wtDir = workspaceDir ?? ctx.root;
  const cwd = holdoutFreeCwd(ctx, wtDir);
  // Writable-scratch session env for the contract-negotiation sessions (redirect TMPDIR / clang
  // cache into a fresh per-run scratch, SWIFTPM_CACHE_DIR at the DURABLE worktree-local cache keyed
  // on the build worktree) — so a verify command the negotiation dry-checks against a Swift package
  // runs AS SHIPPED, matching the generator/evaluator of the same worktree. `build.env` still wins.
  const sessionEnv = () => createSandboxSessionEnv(ctx.config, wtDir, { unitWorktrees: ctx.store?.data?.build?.unitWorktrees });
  // The contract-EVALUATOR is a sandboxed judge: layer SPARRA_JUDGE_SANDBOX=1 onto its session env
  // (and the harness verify-probe env it drives) so socket-dependent real-bin/tsx suites vitest-SKIP
  // and the full suite is expected green. The contract-GENERATOR keeps the plain scratch env (no flag).
  const judgeSessionEnv = () => withJudgeSandboxFlag(sessionEnv());

  // Resume: if a contract was already agreed, reuse it. A human may have edited it
  // (interactive contract steering), so leak-check the reused text here — fail clearly
  // now rather than later when the generator's own guard catches it.
  const prior = await readText(file);
  if (prior && prior.includes(SECTION)) {
    info(`Contract for ${item.id} already agreed — reusing.`);
    const reused = prior.split(SECTION)[1]!.trim();
    assertNoHoldoutLeak("contract (reused/edited)", reused, await readHoldout(ctx));
    return { text: reused, agreed: true, tracesUsed: 0 };
  }

  const genRole = ctx.config.roles.contractGenerator;
  const evalRole = ctx.config.roles.contractEvaluator;
  const evalBackend = getBackend(evalRole.backend);
  const evaluatorVerifyCommands =
    evalBackend.capabilities.hooks && wtDir !== ctx.root && isLinkedWorktree(wtDir)
      ? ctx.config.build.verifyCommands
      : [];
  const vars = {
    MODE: ctx.store.data.mode,
    ASSERTION_MIN: String(CONTRACT_ASSERTION_MIN),
    ASSERTION_MAX: String(CONTRACT_ASSERTION_MAX),
    MODE_CLAUSES: contractModeClauses(ctx),
  };
  const genSystem = fill(await loadForbidRolePrompt(ctx, "contract-generator"), vars);
  const evalSystem = fill(await loadForbidRolePrompt(ctx, "contract-evaluator"), vars);

  // KNOWN-limits block for the contract-evaluator. A no-OS-sandbox Claude backend gets no
  // sandbox-policy rows but still receives the KNOWN RUNNER LIMITS note (the vitest worker/reporter-RPC
  // CPU-saturation flake). The contract-evaluator runs read-only — so a sandboxed Codex judge is
  // additionally told up front that e.g. unix-domain-socket LISTEN is policy-denied even with a
  // writable TMPDIR, so any verify command it dry-checks that needs a socket listener is UN-RUN, not re-proved.
  const evalCapabilityNotes =
    judgeCapabilityNotesText({
      backendId: evalRole.backend ?? "claude",
      hasOsSandbox: evalBackend.capabilities.sandbox,
      sandboxMode: "read-only",
      scratchEnabled: false,
      workspaceDir: cwd,
    }) + contractEvaluatorVerifyNoteText(evaluatorVerifyCommands);

  const plan = (await readText(ctx.paths.frozenPlan)) ?? "";
  const map = await readText(ctx.paths.frozenMap);
  const memory = memorySection(priorLearnings ?? (await readMemory(ctx.paths)));
  const holdout = await readHoldout(ctx); // for the leak guard only — never injected here

  await writeText(
    file,
    `# Contract — ${item.id}: ${item.title}\n\n> Negotiated between generator and adversarial evaluator. The AGREED CONTRACT at the bottom is the spec.\n\n**Item summary:** ${item.summary}\n\n`
  );

  let proposal = "";
  let critique = "";
  let seq = traceSeqStart;
  let agreed = false;
  const maxRounds = ctx.config.contract.maxNegotiationRounds;
  // Every prior round's FINAL critique text (incl. harness reports appended below), labeled by
  // round. Carried into round>1 evaluator calls so a fresh session sees what it already said and
  // grades only the delta instead of relitigating settled points (see RE_CRITIQUE_INSTRUCTION).
  const priorCritiques: string[] = [];
  // A session the backend refused to start is not a proposal or a critique: stop negotiating now and
  // write NO AGREED section (a forced empty contract would be built and reused on resume) — the
  // build loop stops resumably (its warning carries the reason) and the next `sparra build`
  // renegotiates from scratch.
  const notStarted = async (who: string, round: number, sns: SessionNotStarted): Promise<ContractResult> => {
    await appendText(file, `### Round ${round} — ${who} session not started\n\n_${sns.reason}_\n\n`);
    return { text: proposal, agreed: false, tracesUsed: seq - traceSeqStart, sessionNotStarted: sns };
  };

  for (let round = 1; round <= maxRounds; round++) {
    info(`Contract ${item.id}: round ${round}/${maxRounds}`);

    // Round>1 revisions PATCH the standing contract — every prior assertion survives verbatim
    // unless a critique point names it (the drop guard below enforces this runner-side).
    const prevProposal = proposal;
    const answeredCritique = critique;
    const genTask = `Work item ${item.id}: ${item.title}\n${item.summary}\n\nFROZEN PLAN (prior):\n---\n${plan.slice(0, 5000)}\n---\n${map ? `CODEBASE_MAP (conform to this):\n---\n${selectMapContext(map, item.relevantPaths, 4000)}\n---\n` : ""}${memory}${round > 1 ? `\nThe evaluator critiqued your previous proposal. PATCH it — REVISE to address every point, but keep every existing assertion/scope item VERBATIM unless a critique point names it (or its section); don't rewrite from the critique. End with a short list of dropped/changed assertions, each tied to the critique point that justifies it, or "none dropped".\n\nPREVIOUS PROPOSAL:\n${proposal}\n\nEVALUATOR CRITIQUE:\n${critique}\n` : ""}\nPropose the contract now.`;

    assertNoHoldoutLeak("contract-generator", genTask, holdout);
    const genRes = await run({
      role: "contract-generator",
      idleTimeoutMs: idleTimeoutMs(ctx.config.build),
      prompt: genTask,
      systemPrompt: genSystem,
      backend: genRole.backend,
      model: genRole.model,
      effort: genRole.effort,
      cwd,
      tools: ["Read", "Glob", "Grep"],
      env: sessionEnv(),
      // Forbid role: run in a holdout-free cwd (worktree when isolated; else ctx.root). Deny-decider
      // tracks THAT cwd as defense-in-depth on hooks-aware backends.
      ...readOnlyGuard(ctx, { extraDeny: [makeHoldoutReadDecider(ctx, cwd)] }),
      maxTurns: ctx.config.build.maxTurnsPerSession,
      traceDir,
      traceSeq: seq++,
    });
    if (genRes.sessionNotStarted) return notStarted("contract-generator", round, genRes.sessionNotStarted);
    // Agreement is read ONLY from the critique below, so a drafter's self-applied trailing
    // `CONTRACT: AGREED` can't decide the round — but it would still ride into the evaluator's
    // PROPOSED CONTRACT and the final AGREED CONTRACT section as an apparent sign-off. Strip it here.
    const drafted = stripTrailingAgreementMarker(normalizeOutCapture(genRes.resultText).text.trim());
    if (drafted.stripped) warn(`Contract ${item.id} round ${round}: stripped the generator's self-applied agreement marker (only the evaluator agrees).`);
    proposal = drafted.text;
    await appendText(file, `### Round ${round} — proposal\n\n${proposal}\n\n`);

    // Runner-side assertion-DROP guard (round>1): a revision must PATCH, not rewrite from the
    // critique. An assertion that vanished old→new WITHOUT the answered critique naming it is an
    // UNCITED DROP (the lossy-revision bug). Build a holdout-redacted report (like the verify-probe)
    // that feeds forward into the next generator round — and voids a same-round agreement below.
    let dropReport = "";
    if (round > 1) {
      const dropped = findUncitedDrops(prevProposal, proposal, answeredCritique);
      if (dropped.length > 0) {
        dropReport = buildDropGuardReport(dropped, holdout);
        await appendText(file, `### Round ${round} — drop-guard (harness)\n\n${dropReport}\n\n`);
        warn(`Contract ${item.id}: drop-guard found ${dropped.length} uncited assertion drop(s) — re-opening negotiation.\n${dropped.map((d) => `  - ${d}`).join("\n")}`);
      }
    }

    // Round>1 is a RE-critique: carry every prior round's finalized critique (labeled by round,
    // harness reports included) plus the delta instruction, so the evaluator verifies resolution
    // instead of re-reviewing from scratch. Round 1 keeps the full-scope adversarial framing —
    // that's where every blocking issue belongs.
    if (round > 1) priorCritiques.push(`--- Round ${round - 1} critique ---\n${critique}`);
    const reCritiqueBlock =
      round > 1 ? `${RE_CRITIQUE_INSTRUCTION}\n\nPRIOR CRITIQUES (verify each is resolved):\n${priorCritiques.join("\n\n")}\n\n` : "";
    const evalTask = `Critique this proposed "done" contract for ${item.id}. Be adversarial.\n${memory}\n${evalCapabilityNotes}${reCritiqueBlock}PROPOSED CONTRACT:\n${proposal}`;
    assertNoHoldoutLeak("contract-evaluator", evalTask, holdout);
    const evalRes = await run({
      role: "contract-evaluator",
      idleTimeoutMs: idleTimeoutMs(ctx.config.build),
      prompt: evalTask,
      systemPrompt: evalSystem,
      backend: evalRole.backend,
      model: evalRole.model,
      effort: evalRole.effort,
      cwd,
      // Bash is only added to the base tool set when this boundary actually has configured verify
      // commands to run — otherwise the allow-hook wired below can never fire: `Options.tools` is
      // the base set of available built-in tools, so without this the model literally cannot invoke
      // Bash on the autonomous negotiation path.
      tools: evaluatorVerifyCommands.length > 0 ? ["Read", "Glob", "Grep", "Bash"] : ["Read", "Glob", "Grep"],
      env: judgeSessionEnv(),
      // Forbid role: run in a holdout-free cwd (worktree when isolated; else ctx.root). Deny-decider
      // tracks THAT cwd as defense-in-depth on hooks-aware backends.
      ...contractEvaluatorGuard(ctx, evaluatorVerifyCommands, { extraDeny: [makeHoldoutReadDecider(ctx, cwd)] }),
      maxTurns: ctx.config.build.maxTurnsPerSession,
      traceDir,
      traceSeq: seq++,
    });
    if (evalRes.sessionNotStarted) return notStarted("contract-evaluator", round, evalRes.sessionNotStarted);
    critique = evalRes.resultText.trim();
    await appendText(file, `### Round ${round} — critique\n\n${critique}\n\n`);

    // Three-state: a judge that accepts the contract PROVIDED specific requirements are met has
    // AGREED — treating that as "not agreed" spends another negotiation round (and, for an
    // interactive conductor keying off the flag, loops) on a contract already accepted.
    const agreement = parseContractAgreement(critique);
    if (agreement.status !== "rejected") {
      // Harness verify-PROBE (no model): dry-run the agreed contract's verify commands. Two
      // outcomes re-open negotiation with the probe output: a USAGE error (broken as written:
      // not found / unknown flag / usage text) and an UNSAFE command (rejected by the safety
      // rules, never spawned — the harness can never run it, so it's broken-as-shipped too).
      // A BEHAVIORAL failure is expected pre-build and does not bounce; neither does a TIMEOUT
      // (a slow suite under `build.verifyTimeoutSeconds` says nothing about the command as written).
      const brokenCommands: string[] = [];
      for (const cmd of extractVerifyCommands(proposal, { root: workspaceDir ?? ctx.root, gates: ctx.config.build.verifyCommands })) {
        // build.verifyCommands = the explicit opt-in past the executor's argv[0] allowlist.
        const o = await exec(workspaceDir ?? ctx.root, cmd, {
          allowPrefixes: ctx.config.build.verifyCommands,
          env: judgeSessionEnv(),
          timeoutMs: verifyTimeoutMs(ctx.config.build),
        });
        if (!o.ran || classifyExec(o) === "usage") brokenCommands.push(renderExecOutcome(o));
      }
      if (brokenCommands.length === 0) {
        // Drop guard composes with the (clean) probe: an uncited assertion drop this round voids
        // the agreement and re-opens negotiation, same as a probe bounce.
        if (dropReport) {
          critique = `${critique}\n\n${dropReport}`;
          await appendText(file, `### Round ${round} — drop-guard bounce\n\n_Agreement voided: uncited assertion drop(s) in this revision — negotiation re-opened._\n\n`);
          warn(`Contract ${item.id}: agreement voided by the drop-guard — re-opening negotiation.`);
          continue;
        }
        agreed = true;
        // A caveated agreement's requirements bind the BUILD. Fold them into the contract text the
        // generator implements and the evaluator grades — otherwise "agreed provided X" silently
        // becomes "agreed", which is the same shape of quiet loss as a dropped assertion.
        if (agreement.caveats.length) {
          proposal = `${proposal}\n\n## Agreed caveats (evaluator requirements)\n\n${agreement.caveats
            .map((c) => `- ${c}`)
            .join("\n")}\n`;
          await appendText(
            file,
            `### Round ${round} — agreed WITH CAVEATS\n\n${agreement.caveats.map((c) => `- ${c}`).join("\n")}\n\n`
          );
        }
        ok(
          `Contract ${item.id} agreed in round ${round}${
            agreement.caveats.length ? ` with ${agreement.caveats.length} caveat(s) folded in` : ""
          }.`
        );
        break;
      }
      // Probe output flows into the next generator round's critique context — redact holdout
      // first (the existing redaction path), same wall as every other generator-visible text.
      const probeReport = redactHoldout(
        `HARNESS VERIFY-PROBE: the agreement is void — these "I will verify by" commands are broken AS WRITTEN (a usage error, or unsafe for the harness executor — single self-contained commands only: no chaining/redirect/network/mutation/commit; not a not-built-yet failure). Replace them with commands the harness can actually run, checked against the real surface (flags/subcommands/paths):\n${brokenCommands.map((e) => `- ${e}`).join("\n")}`,
        holdout
      );
      // A drop this round rides along with the probe bounce (both feed the next generator round).
      critique = `${critique}\n\n${probeReport}${dropReport ? `\n\n${dropReport}` : ""}`;
      await appendText(file, `### Round ${round} — verify-probe (harness)\n\n${probeReport}\n\n`);
      warn(`Contract ${item.id}: verify-probe found ${brokenCommands.length} broken verify command(s) — re-opening negotiation.`);
      continue;
    }
    // Not agreed: the drop-guard report (if any) rides along with the critique into the next round.
    if (dropReport) critique = `${critique}\n\n${dropReport}`;
    detail("evaluator not satisfied; generator will revise.");
  }

  if (!agreed) warn(`Contract ${item.id} not fully agreed after ${maxRounds} rounds — proceeding with the strongest proposal.`);
  await appendText(file, `${SECTION}\n\n${proposal}\n\n_${agreed ? "Agreed by evaluator." : "Forced after max rounds (not fully agreed)."}_\n`);

  return { text: proposal, agreed, tracesUsed: seq - traceSeqStart };
}
