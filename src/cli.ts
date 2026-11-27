import process from "node:process";
import { fileURLToPath } from "node:url";
import { loadCtx, loadCtxForRole, autoProbeCtx } from "./context.ts";
import type { Mode } from "./state.ts";
import { banner, color, err, info } from "./util/log.ts";
import { cmdInit } from "./phases/init.ts";
import { cmdOrient } from "./phases/orient.ts";
import { cmdPlan } from "./phases/plan.ts";
import { cmdSnapshot, cmdFreeze } from "./phases/freeze.ts";
import { cmdPrototype, cmdLogFinding } from "./phases/prototype.ts";
import { cmdBuild } from "./phases/build.ts";
import { parseSteps } from "./build/interactive.ts";
import { cmdReflect, type ShippedSeams } from "./phases/reflect.ts";
import { validateReflectModeFlags, type RatchetSeams } from "./phases/reflectRatchet.ts";
import { cmdBatch } from "./phases/batch.ts";
import { cmdStatus } from "./phases/status.ts";
import { cmdNew } from "./phases/new.ts";
import { cmdFinish } from "./phases/finish.ts";
import { cmdClean } from "./phases/clean.ts";
import { cmdPrompts } from "./phases/prompts.ts";
import { cmdRoleRun, cmdRoleRemoveWorktree, evalAliasFlags } from "./phases/role.ts";
import {
  cmdConduct,
  cmdConductDecide,
  cmdConductList,
  cmdConductResume,
  cmdConductStatus,
  parseConductReport,
} from "./phases/conduct.ts";
import { cmdMeasure } from "./phases/measure.ts";
import { cmdTrace, parseTraceArgs } from "./phases/trace.ts";
import { promptDrift, summarizePromptDrift } from "./prompts.ts";
import { parse } from "./util/args.ts";
import { startupScratchSweep } from "./util/scratch.ts";
import { cmdGc } from "./phases/gc.ts";
import { cmdWorktreePrune } from "./phases/worktree.ts";
import { cmdTrust } from "./phases/trust.ts";
import { withPhaseHooks, type PhaseHooksDeps } from "./phaseHooks.ts";

const HELP = `${color.bold("sparra")} — autonomous build harness on the Claude Agent SDK

${color.bold("Flow:")}  0 ORIENT → A PLAN ⇄ B PROTOTYPE → freeze → C BUILD → reflect

${color.bold("Commands")}
  init [--mode greenfield|existing] [--force] [--docs <dir>]
                                                detect project type, scaffold .sparra/ (--docs: subfolder for PLAN.md etc.); auto-trusts only the config it writes itself
  trust [--yes|--revoke]                        review the command-bearing fields of .sparra/config.yaml (scriptHooks, build.verifyCommands, build.env, format/measure/exercise commands) + their sha256 and trust status (dry run); --yes records the hash in your user trust store (SPARRA_TRUST_FILE, else $XDG_CONFIG_HOME/sparra/trust.json, else ~/.config/sparra/trust.json), --revoke removes it. Real-work commands refuse an untrusted command-bearing config
  orient [--light]                              Phase 0: map an existing codebase → CODEBASE_MAP.md
  plan                                          Phase A: collaborative planning interview (co-edit PLAN.md)
  prototype "<idea>"                            Phase B: throwaway prototype in isolation
  log-finding <FINDINGS.md>                     fold prototype findings back into PLAN.md
  snapshot                                      checkpoint PLAN.md (+ CODEBASE_MAP.md)
  freeze                                        FREEZE GATE: lock the plan as build input (your decision)
  build [--fresh] [--only <item-id>] [--step contract,round,commit,item]
                                                Phase C: autonomous generator/evaluator loop (resumable; --step pauses for human steering)
  reflect [--apply [--skip-gate]] [--run <runId>] [--traces <glob-or-dir>]
                                                self-improvement: propose/apply prompt edits from build or role-run traces (with reflect.ratchet.enabled, --apply promotes a gated role's candidate only if a gold-set replay shows no regression vs the live prompt; --skip-gate bypasses the gate with a loud warning)
  reflect --gold-add <case-id> --contract <path> --ref <commit-ish> --expect pass|fail [--failed <id,id>]
                                                ZERO-SPEND: capture a prompt-ratchet gold case (.sparra/calibration/gold/<case-id>/: case.json + contract.md, ref resolved to a full sha) from a known outcome; rejects a bad id, an existing id, an unresolvable ref, a missing contract, or any other flag
  reflect --upstream [--done <ids>] [--wontdo <ids>] [--reason "<text>"] [--clear] [--check-shipped [--commits <n>]]
                                                list harness-level findings ranked by recurrence ×N DESC (global 1-based index) in the shared inbox (~/.sparra/reflections); --done/--wontdo triage individual findings to archive/; --clear archives ALL; --check-shipped (alone, not with --done/--wontdo/--clear) lists, then judges each finding against the last --commits <n> non-merge commits (default reflect.shippedCheck.commits) via TypeSafe Jev and PRINTS a ready-to-run --done suggestion for findings a commit already fixed — never triages; sends finding + commit text to TypeSafe, needs the reflect.dedupe.apiKeyEnv key (unset → warn, skipped)
  prompts [status|sync|audit [--apply] [--source default|effective]] [--role <r>] [--dry-run]
                                                compare/sync .sparra/prompts with the built-in defaults; audit = concision review (--apply coverage-gated; --source default audits DEFAULT_PROMPTS, report-only)
  batch [-k N]                                  run N builds of the frozen plan; summarize failures
  status [--attempts]                           show phase, items, and the suggested next command (--attempts: per-round lineage ledger per item)
  new ["<title>"]                               start a fresh plan→build cycle (archives the finished one)
  finish [--pr|--merge --yes] [--teardown] [--force] [--branch <name>] [--new "<title>"]
                                                close out a cycle: land the Sparra branch (PR/ff-only), tear down, archive
  clean [--yes] [--force]                       prune stale sparra worktrees/branches + refs/sparra/snapshots refs (dry-run by default)
  gc [--yes] [--older-than <hours>] [--json]    list role scratch folders (sprj-* in the temp dir) with state + size; --yes deletes the orphans (owner pid gone, or no owner file and idle ≥ scratch.orphanAgeHours; only real dirs owned by your uid); never a live run's folder or a foreign one (a symlink / another uid's) (dry-run by default)
  worktree prune --merged [--into <ref>] [--yes]
                                                remove registered unit worktrees (--unit-worktree / run_role unitWorktree) that are clean and merged into --into, else the default branch or the HEAD of the checkout they were cut from; never forces; refuses a registry record that does not re-derive from its name + git (dry-run by default)
  role run --kind <r> [--backend b] [--model m] [--effort low|medium|high|xhigh|max] [--brief f|--brief-text s] [--contract f] [--prior-critique f]… [--prior-blocking f]… [--report f] [--holdout f] [--out f] [--workspace d] [--budget <usd>] [--max-turns <n>] [--verify] [--json] [--resume-session <id>] [--resume-backend <b>] [--worktree [--keep-worktree]] [--unit-worktree <name>] [--expected-head <sha>] [--eval-base <ref>] [--baseline-command <cmd>]
                                                run ONE role once on a chosen backend (holdout wall enforced) — the cross-model seam (--budget overrides build.maxBudgetUsdPerItem, 0 = unlimited; --max-turns overrides build.maxTurnsPerSession for this call, positive integers only — 0/invalid falls back to the config default; --verify lets an in-place generator auto-run build.verifyCommands; --worktree runs an evaluator/reviewer/contract-evaluator in a temp WIP-snapshot worktree, torn down after — --keep-worktree retains it; --unit-worktree <name> runs the GENERATOR in a PERSISTENT named per-unit worktree reused across rounds — tear down with 'role rm-worktree'; repeatable --prior-critique inlines prior-round critique files into a contract-evaluator re-critique or a contract-generator revision, .sparra/ paths OK; a contract-generator persists its produced contract to --contract (replacing an older draft there), reported on outPath; repeatable --prior-blocking inlines prior-round accepted blocking files into an evaluator re-grade so the evaluator doesn't whipsaw-bounce an accepted fix, .sparra/ paths OK; evaluator only: --report <f> inlines the generator's report (runner reads, holdout-scrubs, labels it; contents never returned, .sparra/ paths OK) — rejected for other roles; judge roles: --expected-head <sha> verifies the graded HEAD before launch, --eval-base <ref> scopes the changed-files judgment to <ref>..HEAD + WIP; evaluator only: --baseline-command <cmd> runs the allowlisted command at --eval-base's SHA in a throwaway worktree, injecting a runner-owned [VERIFIED BASELINE] the evaluator trusts over prose carveouts)
                                                Claude contract-evaluators on --worktree may auto-run configured bare verify commands through the strict allow-hook; in-place contract evaluation gets no grant
  role rm-worktree --name <name> [--force]     tear down a persistent per-unit generator worktree (--unit-worktree) — refuses a dirty tree / unmerged branch unless --force, and always refuses a registry record that does not re-derive from its name + git
  eval [dir] [--contract f] [--report f] [--backend b] [--model m] [--effort x] [--holdout f] [--out f] [--budget <usd>] [--max-turns <n>] [--json] [--worktree [--keep-worktree]] [--expected-head <sha>] [--eval-base <ref>] [--baseline-command <cmd>]
                                                grade a work-in-progress tree with a standalone evaluator (alias for: role run --kind evaluator; --report <f> inlines the generator's report — runner reads, holdout-scrubs, labels it, contents never returned; --worktree gives the exercise writable scratch in a temp worktree that mirrors your WIP; --max-turns overrides build.maxTurnsPerSession for this call, positive integers only; --expected-head <sha> aborts before launch if the graded HEAD isn't the one cited; --eval-base <ref> scopes scope/deviation judgment to <ref>..HEAD + WIP so foreign uncommitted WIP doesn't fail assertions; --baseline-command <cmd> injects a runner-owned [VERIFIED BASELINE] block at --eval-base's SHA, non-gameable)
  measure [dir] [--worktree [--keep-worktree]] [--set-baseline] [--out f]
                                                run the project's own measure.command on a tree, parse its JSON metrics, diff against the baseline (in .sparra/measure/), flag regressions — a signal, never a gate (default compare-only; --set-baseline updates the baseline; --worktree mirrors your WIP)
  conduct "<prompt>" [--max-units N] [--concurrency N] [--budget <usd>] [--max-turns <n>] [--brain <hybrid|llm>] [--auto] [--commit] [--merge] [--land] [--push] [--dry-run]  (a prompt is required UNLESS a promptless form — --resume, --status, or --list — is given)
                                                headless conductor: decompose a prompt into 1..N units, then per unit negotiate contract → generate → cross-model evaluate → decide, all through the isolated role-run machinery (works without 'sparra init'). Writes .sparra/conduct/<runId>/ (run.json + per-unit briefs/contracts); each unit generates on its own sparra/<name> worktree and by default (no --commit/--merge/--land/--push) nothing is committed, merged, landed, or pushed — the default branch and its remote are never touched — with ONE exception: units carry a validated dependsOn, a dependent starts only once its dependencies are accepted and is stacked on their work, which commits each dependency's accepted WIP onto that dependency's OWN sparra/<runId>-<id> branch (never the default branch or the merge target); a unit whose dependency ended non-accepted (or whose dependencies' work conflicts) is never run and is recorded blocked with blockedBy naming the blocker, and the run summary counts blocked units. --max-units clamps the decomposition (default 4; an edge to a dropped unit is stripped); --concurrency bounds units run at once (default 2; independent units overlap); --budget/--max-turns cap each role-run (--budget 0 = unlimited); --brain picks the conductor mode (hybrid = deterministic loop + LLM at judgment points [default], llm = brain drives turn-by-turn); --auto never parks a decision (the brain decides everything); --commit commits an ACCEPTED unit's worktree WIP onto its own sparra/<name> branch (committer role or template per git.agentCommits; the Sparra-Unit trailer carries the unit's score + conduct runId + a contract sha256 hash of the graded contract); --merge (implies --commit) integrates accepted branches into a SAFE target — a run branch sparra/<runId> when conduct started from the default branch, else the current branch, NEVER the default branch — in dependency order (a dependency before its stacked dependent), rebase+ff preferred with a merge-commit fallback, a conflict/dirty target parks as a decision, and a merged unit's worktree is torn down; --land (implies --merge; ALSO requires conduct.landToDefault: true in config — a hard error otherwise, never a silent downgrade) fast-forwards the DEFAULT branch itself to the run branch's tip, but ONLY when conduct started on the default branch, every unit landed cleanly (all accepted, no parked decision, no merge park), and the run branch truly fast-forwards the (re-resolved) default tip — never a merge commit, never --force; any miss parks a land-blocked decision and leaves the default branch untouched; run.json records landedInto on success; --push (implies --land; ALSO requires conduct.push: true in config — a hard error otherwise, never a silent downgrade) runs immediately after a SUCCESSFUL --land: a plain, non-force git push of the just-landed default branch to its configured upstream (git push has no --ff-only flag — a non-force push is inherently fast-forward-only, since git rejects a non-fast-forward remote update by default); a push failure (offline, a divergent/non-ff remote, no upstream configured) is always non-fatal — the completed land stands — and run.json records the outcome durably (pushed: ok/note) whether the push ran, failed, or no land happened this run; without --commit/--merge/--land/--push nothing is committed (save the dependency-stacking commit above), merged, landed, or pushed (report-only); --dry-run decomposes + writes briefs only (no role spend beyond the decomposer) and prints each unit's dependencies (deps=<ids> or deps=-)
  conduct --decide <runId> <seq> <answer> [--note …]
                                                answer a parked conductor decision from another terminal (or over the HTTP bridge via POST /jobs/:id/decision): writes .sparra/conduct/<runId>/decisions/<seq>.decision.json where the run's poller looks (unknown run/seq → non-zero, no spend)
  conduct --status <runId> [--attempts] [--json]  ZERO-SPEND, read-only projection of .sparra/conduct/<runId>/run.json: a header (runId, status, brain, decisions, timestamps, one-line prompt, landedInto when landed, pushed outcome when --push ran), one line per unit (id + title + outcome + blocked-by=<ids> for a blocked unit + deps=<ids> + score + cost + branch + short committedSha + mergedInto), and any still-parked decisions (seq + question + a 'conduct --decide <runId> <seq> <answer>' hint). --attempts additionally dumps each unit's per-round lineage attempt ledger (round, kind, decision, score/verdict, reason). --json emits the run.json fields (incl. each unit's dependsOn/blockedBy) + a pendingDecisions array. Paths/metadata only — never brief/contract/verdict contents. Unknown/unsafe runId → exit 1, no side effects
  conduct --list [--json]                       ZERO-SPEND list of runs under .sparra/conduct/ (newest-first by updatedAt): runId, status, accepted/total units, total cost, updatedAt; a corrupt run.json is shown 'unreadable' (never a crash); no runs → 'no conduct runs', exit 0. --json emits the rows as an array
  conduct --resume <runId> [--commit] [--merge] [--land] [--push] [--auto]
                                                reload .sparra/conduct/<runId>/run.json and CONTINUE the crashed/interrupted run IN PLACE (any prompt argument is ignored): accepted/dry-run units are skipped; pending/running/error/blocked units re-enter at the right stage (dependencies still gate them: a blocked unit runs, stacked, once its dependsOn units are accepted, else stays blocked) (an agreed/forced contract → straight to generate, no re-negotiation; else renegotiate from the persisted brief); each unit worktree is reused-or-recreated by its stable name; the SAME run.json is appended to (decision seq stays monotonic, a resumedAt timestamp is recorded). Prior parked decisions stay answerable via 'conduct --decide' and a resume re-parks anything unresolved. Composes with --commit/--merge/--land/--push (lands/pushes only the units continued this resume; --land/--push re-evaluate their clean-run/successful-land gates over the FULL persisted state, same double gates as a fresh run). Unknown runId → exit 1 naming it, no side effects; a terminal all-accepted run → no-op
  trace <target> [--json]                       ZERO-SPEND, read-only lineage for ONE build item or conduct unit: <target> is a commit-ish (its Sparra-Item/Sparra-Unit trailer names the item/unit), an item/unit id, or <id>@<runId> when the id is ambiguous across runs (ambiguity → exit 1 listing every candidate). Joins kind, run, title, plan/brief, contract path + on-disk contract hash vs the contract sha256 recorded in the commit trailer (match/mismatch/unknown), per-round ledger lineage (round, kind, decision, score, verdict, verdict path, cost), outcome, total cost, stop report, provably-attributed session ids (+backend), and the commits carrying its trailer; anything unprovable is listed as missing, never invented. Paths/metadata only — never verdict/contract/brief/trace/holdout bodies. --json emits one object. Works without 'sparra init'
  resume                                        continue whatever phase you're in, from disk
  help                                          this

${color.bold("Config:")} .sparra/config.yaml (rubric weights, pivot N/threshold, per-role models,
        permission mode, exercise mechanism, deviation strictness, git strategy, …)

${color.bold("Auth:")}  needs an Anthropic credential — set ANTHROPIC_API_KEY or log in via Claude Code.`;

/**
 * The genuine lifecycle phases that fire `onPhaseStart`/`onPhaseEnd` via `withPhaseHooks` (U2) —
 * the universal seam: "works for more than conduct". `init`/`help`/`status`/`prompts`/`new`/
 * `finish`/`log-finding`/`snapshot`/`clean`/`resume` and the standalone `role`/`eval`/`measure`/
 * `conduct`/`trace` branches (handled earlier in `main`, before this switch is even reached) are NOT
 * hookable phases and never fire a phase hook.
 */
export const HOOKABLE_PHASES: ReadonlySet<string> = new Set([
  "orient",
  "plan",
  "prototype",
  "freeze",
  "build",
  "reflect",
  "batch",
]);

/** Post-`loadCtx` commands that only READ state and never run a config command — they load an
 *  untrusted command-bearing config (see `src/trust.ts`) instead of refusing it. */
export const READ_ONLY_PHASE_COMMANDS: ReadonlySet<string> = new Set(["status"]);

/** Test seams `dispatchPhase` forwards to `cmdReflect`: the injected `--check-shipped` judge/factory/
 *  commit source, and the prompt-ratchet session + replay-repo/git seams. */
export type ReflectDeps = ShippedSeams & RatchetSeams;

/** The body of one hookable phase — extracted so `dispatchPhase` can wrap it with `withPhaseHooks`
 *  without duplicating the existing case logic. */
async function runPhaseBody(
  cmd: string,
  ctx: Awaited<ReturnType<typeof loadCtx>>,
  positionals: string[],
  flags: Record<string, unknown>,
  reflectDeps: ReflectDeps = {},
): Promise<void> {
  switch (cmd) {
    case "orient":
      await cmdOrient(ctx, { light: !!flags.light });
      break;
    case "plan":
      await cmdPlan(ctx);
      break;
    case "prototype":
      await cmdPrototype(ctx, positionals.slice(1).join(" "));
      break;
    case "freeze":
      await cmdFreeze(ctx);
      break;
    case "build":
      await cmdBuild(ctx, {
        fresh: !!flags.fresh,
        only: flags.only as string | undefined,
        step: flags.step != null ? parseSteps(flags.step as string | boolean | undefined) : undefined,
      });
      break;
    case "reflect":
      await cmdReflect(ctx, {
        apply: !!flags.apply,
        run: flags.run as string | undefined,
        upstream: !!flags.upstream,
        clear: !!flags.clear,
        traces: typeof flags.traces === "string" ? flags.traces : undefined,
        done: flags.done as string | boolean | undefined,
        wontdo: flags.wontdo as string | boolean | undefined,
        reason: typeof flags.reason === "string" ? flags.reason : undefined,
        checkShipped: flags["check-shipped"] as boolean | string | undefined,
        commits: flags.commits as string | boolean | undefined,
        goldAdd: typeof flags["gold-add"] === "string" ? flags["gold-add"] : undefined,
        contract: typeof flags.contract === "string" ? flags.contract : undefined,
        ref: typeof flags.ref === "string" ? flags.ref : undefined,
        expect: typeof flags.expect === "string" ? flags.expect : undefined,
        failed: typeof flags.failed === "string" ? flags.failed : undefined,
        skipGate: !!flags["skip-gate"],
        ...reflectDeps,
      });
      break;
    case "batch":
      await cmdBatch(ctx, { k: flags.k ? Number(flags.k) : undefined });
      break;
  }
}

/**
 * Route ONE post-`loadCtx` command: hookable phases (`HOOKABLE_PHASES`) go through `withPhaseHooks`
 * (onPhaseStart gate → phase body → onPhaseEnd best-effort); every other command runs exactly as
 * before, unhooked. Exported + deps-injectable (`deps.runScriptHooksFn`) so tests can drive real
 * routing without a real spawn or a real phase body running behind a gate failure.
 */
export async function dispatchPhase(
  cmd: string,
  ctx: Awaited<ReturnType<typeof loadCtx>>,
  positionals: string[],
  flags: Record<string, unknown>,
  deps: PhaseHooksDeps & ReflectDeps = {},
): Promise<void> {
  if (HOOKABLE_PHASES.has(cmd)) {
    if (cmd === "reflect") {
      // The closed `--gold-add` / `--skip-gate` flag rules run BEFORE any phase hook, write, or session.
      try {
        validateReflectModeFlags(flags);
      } catch (e) {
        err((e as Error).message);
        process.exitCode = 1;
        return;
      }
    }
    const { shippedJudge, shippedClientFactory, commitSource, runSessionFn, materializeReplayRepo, removeReplayRepo, resolveRef, listRefTree } = deps;
    const reflectDeps: ReflectDeps = {
      shippedJudge,
      shippedClientFactory,
      commitSource,
      runSessionFn,
      materializeReplayRepo,
      removeReplayRepo,
      resolveRef,
      listRefTree,
    };
    const result = await withPhaseHooks(cmd, ctx, () => runPhaseBody(cmd, ctx, positionals, flags, reflectDeps), deps);
    if (!result.ok) {
      const gf = result.gateFailure;
      err(
        `phase "${cmd}" aborted — required onPhaseStart script hook failed` +
          (gf ? `: \`${gf.command}\` exited ${gf.exitCode ?? "?"}${gf.timedOut ? " (timed out)" : ""}` : ""),
      );
      process.exitCode = 1;
    }
    return;
  }

  switch (cmd) {
    case "log-finding":
      await cmdLogFinding(ctx, positionals[1]);
      break;
    case "snapshot":
      await cmdSnapshot(ctx);
      break;
    case "status":
      cmdStatus(ctx, { attempts: !!flags.attempts });
      break;
    case "prompts":
      await cmdPrompts(ctx, positionals.slice(1), flags);
      break;
    case "new":
      await cmdNew(ctx, positionals.slice(1).join(" "));
      break;
    case "finish":
      await cmdFinish(ctx, {
        pr: !!flags.pr,
        merge: !!flags.merge,
        yes: !!flags.yes,
        teardown: !!flags.teardown,
        force: !!flags.force,
        branch: typeof flags.branch === "string" ? flags.branch : undefined,
        new: flags.new === undefined ? undefined : typeof flags.new === "string" ? flags.new : "",
      });
      break;
    case "clean":
      await cmdClean(ctx, { yes: !!flags.yes, force: !!flags.force });
      break;
    case "resume":
      await resume(ctx);
      break;
    default:
      err(`Unknown command: ${cmd}`);
      process.stdout.write("\n" + HELP + "\n");
      process.exitCode = 1;
  }
}

/**
 * The CLI entry (`bin/sparra.mjs` → `main`): parse argv and route ONE command. Exported so tests can
 * drive the real routing — including the config trust gate every real-work command passes through
 * `loadCtx` / `loadCtxForRole` — in-process. Errors propagate (the entry-point wrapper reports them).
 */
export async function runCli(argv: string[]): Promise<void> {
  const { positionals, flags } = parse(argv);
  const cmd = positionals[0] ?? "help";
  const root = (flags.root as string) || process.cwd();

  if (cmd === "help" || flags.help) {
    process.stdout.write(HELP + "\n");
    return;
  }

  // `trust` reviews/approves the command-bearing config itself — it must work on an UNTRUSTED
  // config, so it never goes through the gated loaders (and never runs a config command).
  if (cmd === "trust") {
    await cmdTrust(root, { yes: flags.yes === true, revoke: flags.revoke === true });
    return;
  }

  if (cmd === "init") {
    await cmdInit(root, {
      mode: flags.mode as Mode | undefined,
      force: !!flags.force,
      docs: typeof flags.docs === "string" ? flags.docs : undefined,
    });
    return;
  }

  // Standalone role-runner surfaces work WITHOUT `sparra init`: they resolve a
  // config-less, default-backed context (existing `.sparra/` is still honored).
  if (cmd === "role" || cmd === "eval" || cmd === "measure") {
    // DEFER the auto-permission probe (a live SDK query): a `role run`/`eval` request that fails
    // eval-provenance validation (a bad `--expected-head`/`--eval-base`) must abort with ZERO model
    // tokens, so the probe runs only AFTER validation (inside `cmdRoleRun`). Other subcommands
    // (`measure`, `role rm-worktree`) have no such gate, so they probe right here — unchanged.
    const roleCtx = await loadCtxForRole(root, { deferAutoProbe: true });
    if (cmd !== "measure") startupScratchSweep(roleCtx.config.scratch);
    // Surface a newer-default (`stale`) / conflicting prompt once on the standalone role-runner
    // path, so a fresh `sparra eval` / `role run` / `measure` learns an adoptable default exists
    // (the build phase already does this via the same summarizer). Quiet when non-actionable.
    const roleDrift = summarizePromptDrift(await promptDrift(roleCtx.paths));
    if (roleDrift.actionable && roleDrift.line) {
      const line = `Note: ${roleDrift.line}.`;
      if (flags.json === true) process.stderr.write(`› ${line}\n`);
      else info(line);
    }
    if (cmd === "role") {
      // `role run`/`eval` run the probe INSIDE cmdRoleRun (after provenance validation); the other
      // subcommands have no request gate, so probe here to preserve prior behavior.
      if (positionals[1] === "run") await cmdRoleRun(roleCtx, flags);
      else if (positionals[1] === "rm-worktree") {
        await autoProbeCtx(roleCtx);
        await cmdRoleRemoveWorktree(roleCtx, flags);
      } else {
        err(`Unknown role subcommand: ${positionals[1] ?? "(none)"} (try: role run, role rm-worktree)`);
        process.exitCode = 1;
      }
    } else if (cmd === "measure") {
      await autoProbeCtx(roleCtx);
      // `sparra measure [dir] [--worktree] [--set-baseline] [--out f]` — run the project's own
      // measurement harness on a tree and diff against the stored baseline (mirrors `eval --worktree`).
      await cmdMeasure(roleCtx, {
        dir: typeof flags.dir === "string" ? flags.dir : positionals[1],
        worktree: flags.worktree === true,
        keepWorktree: flags["keep-worktree"] === true,
        setBaseline: flags["set-baseline"] === true,
        out: typeof flags.out === "string" ? flags.out : undefined,
      });
    } else {
      // alias: `sparra eval [dir] [--contract f] [--holdout f] [--backend b] [--out f]`
      // — a standalone evaluator on a WIP tree (defaults the brief). The alias→flags mapping lives in
      // `evalAliasFlags` (role.ts) so the argv-acceptance seam normalizes `eval` exactly as the bin does.
      await cmdRoleRun(roleCtx, evalAliasFlags(positionals, flags));
    }
    return;
  }

  // `conduct` is a STANDALONE conductor surface — like `role`/`eval` it works WITHOUT `sparra init`,
  // resolving a config-less, default-backed context. Route through `loadCtxForRole` (deferring the
  // live-SDK auto-permission probe until AFTER flag validation, inside `cmdConduct`, so a malformed
  // invocation spends zero tokens and creates no run dir).
  if (cmd === "conduct") {
    // `--status <runId>` / `--list` are ZERO-SPEND, read-only reporting surfaces. Classify FIRST (a
    // pure check) so an illegal combo — a prompt alongside them, or `--status` with `--list`/
    // `--resume`/`--decide` — is rejected with exit 1 and no side effects BEFORE any other routing.
    const report = parseConductReport(positionals, flags);
    if (report.kind === "usage-error") {
      err(report.error);
      process.exitCode = 1;
      return;
    }
    // The read-only reports never run a config command, so they work on an untrusted config; every
    // other conduct form (a run, --resume, --decide) is trust-gated at load.
    const readOnly = report.kind === "status" || report.kind === "list";
    const conductCtx = await loadCtxForRole(root, { deferAutoProbe: true, allowUntrusted: readOnly });
    startupScratchSweep(conductCtx.config.scratch);
    if (report.kind === "status") {
      await cmdConductStatus(conductCtx, report.runId, { json: report.json, attempts: report.attempts });
      return;
    }
    if (report.kind === "list") {
      await cmdConductList(conductCtx, { json: report.json });
      return;
    }
    // `--decide <runId> <seq> <answer> [--note …]` answers a parked decision (no model spend).
    if (flags.decide !== undefined) {
      const runId = typeof flags.decide === "string" ? flags.decide : (positionals[1] ?? "");
      const seq = typeof flags.decide === "string" ? (positionals[1] ?? "") : (positionals[2] ?? "");
      const answer = typeof flags.decide === "string" ? (positionals[2] ?? "") : (positionals[3] ?? "");
      const note = typeof flags.note === "string" ? flags.note : undefined;
      await cmdConductDecide(conductCtx, runId, seq, answer, note);
      return;
    }
    // `--resume <runId>` reloads and CONTINUES a persisted run in place (the prompt is optional and
    // ignored). An unknown runId exits 1 with zero side effects.
    if (flags.resume !== undefined) {
      const runId = typeof flags.resume === "string" ? flags.resume : (positionals[1] ?? "");
      await cmdConductResume(conductCtx, runId, flags);
      return;
    }
    await cmdConduct(conductCtx, positionals.slice(1).join(" "), flags);
    return;
  }

  // `trace` is a STANDALONE, zero-spend, read-only lineage surface — like `conduct --status` it works
  // WITHOUT `sparra init` (config-less context; the auto-probe is deferred and never run: no model,
  // no writes). The closed argument rule is enforced inside `cmdTrace` (usage error → exit 1).
  // `gc` / `worktree prune` are zero-spend housekeeping surfaces that work without `sparra init`.
  // These read-only surfaces run no config command, so their dry-runs (and `trace`) work on an
  // UNTRUSTED config; a mutating `--yes` stays trust-gated (fail closed).
  if (cmd === "gc") {
    const gcCtx = await loadCtxForRole(root, { deferAutoProbe: true, allowUntrusted: flags.yes !== true });
    const older = typeof flags["older-than"] === "string" ? Number(flags["older-than"]) : undefined;
    if (older !== undefined && !(Number.isFinite(older) && older >= 0)) {
      err("--older-than takes a number of hours (>= 0)");
      process.exitCode = 1;
      return;
    }
    cmdGc(gcCtx.config, { yes: flags.yes === true, olderThanHours: older, json: flags.json === true });
    return;
  }
  if (cmd === "worktree") {
    const wtCtx = await loadCtxForRole(root, { deferAutoProbe: true, allowUntrusted: flags.yes !== true });
    if (positionals[1] !== "prune" || flags.merged !== true) {
      err("usage: sparra worktree prune --merged [--into <ref>] [--yes]");
      process.exitCode = 1;
      return;
    }
    await cmdWorktreePrune(wtCtx, { yes: flags.yes === true, into: typeof flags.into === "string" ? flags.into : undefined });
    return;
  }

  if (cmd === "trace") {
    const traceCtx = await loadCtxForRole(root, { deferAutoProbe: true, allowUntrusted: true });
    await cmdTrace(traceCtx, parseTraceArgs(positionals, flags));
    return;
  }

  // All other commands need an initialized project — and a TRUSTED config, except read-only `status`.
  const ctx = await loadCtx(root, { allowUntrusted: READ_ONLY_PHASE_COMMANDS.has(cmd) });
  if (cmd === "build" || cmd === "batch" || cmd === "resume") startupScratchSweep(ctx.config.scratch);

  await dispatchPhase(cmd, ctx, positionals, flags);
}

async function resume(ctx: Awaited<ReturnType<typeof loadCtx>>): Promise<void> {
  const phase = ctx.store.data.phase;
  banner(`resume (phase: ${phase})`);
  switch (phase) {
    case "orient":
      await cmdOrient(ctx, {});
      break;
    case "plan":
    case "prototype":
      await cmdPlan(ctx);
      break;
    case "frozen":
    case "build":
      await cmdBuild(ctx, {});
      break;
    default:
      info("Nothing in progress. Run `sparra status` to see options.");
      cmdStatus(ctx);
  }
}

// Entry-point guard: `bin/sparra.mjs` runs this file directly via tsx (`process.argv[1]` is this
// file's own path), so `runCli()` fires. A test module IMPORTING `cli.ts` for its exported helpers
// (`HOOKABLE_PHASES`, `dispatchPhase`, `runCli`) does so under a different entry point (vitest's
// runner), so this comparison is false there and `runCli()` never auto-runs — no argv parsing /
// process.exit side effects just from importing.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((e) => {
    err((e as Error).message ?? String(e));
    if (process.env.SPARRA_DEBUG) console.error(e);
    process.exitCode = 1;
  });
}
