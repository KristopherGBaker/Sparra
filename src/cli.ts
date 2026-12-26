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
import { cmdReflect, removedReflectFlagError } from "./phases/reflect.ts";
import { cmdBatch } from "./phases/batch.ts";
import { cmdStatus } from "./phases/status.ts";
import { cmdNew } from "./phases/new.ts";
import { cmdFinish } from "./phases/finish.ts";
import { cmdClean } from "./phases/clean.ts";
import { cmdPrompts } from "./phases/prompts.ts";
import { cmdRoleRun, cmdRoleRemoveWorktree, evalAliasFlags } from "./phases/role.ts";
import { cmdMeasure } from "./phases/measure.ts";
import { cmdTrace, parseTraceArgs } from "./phases/trace.ts";
import { cmdLoop, parseLoopArgs } from "./phases/loop.ts";
import { promptDrift, summarizePromptDrift } from "./prompts.ts";
import { parse } from "./util/args.ts";
import { startupScratchSweep } from "./util/scratch.ts";
import { cmdGc } from "./phases/gc.ts";
import { cmdWorktreePrune } from "./phases/worktree.ts";
import { cmdTrust } from "./phases/trust.ts";
import { withPhaseHooks, type PhaseHooksDeps } from "./phaseHooks.ts";

const HELP = `${color.bold("sparra")} — adversarial build harness (Claude and Codex backends)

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
  reflect [--apply] [--run <runId>] [--traces <glob-or-dir>]
                                                self-improvement: propose/apply prompt edits from build or role-run traces
  reflect --upstream [--done <ids>] [--wontdo <ids>] [--reason "<text>"] [--clear]
                                                list harness-level findings ranked by recurrence ×N DESC (global 1-based index) in the shared inbox (~/.sparra/reflections); --done/--wontdo triage individual findings to archive/; --clear archives ALL
  prompts [status|sync|audit [--apply] [--source default|effective]] [--role <r>] [--dry-run]
                                                compare/sync .sparra/prompts with the built-in defaults; audit = concision review (--apply coverage-gated; --source default audits DEFAULT_PROMPTS, report-only)
  batch [-k N]                                  run N builds of the frozen plan; summarize failures
  status [--attempts]                           show phase, items, and the suggested next command (--attempts: per-round lineage ledger per item)
  new ["<title>"]                               start a fresh plan→build cycle (archives the finished one)
  finish [--pr|--merge --yes] [--teardown] [--force] [--branch <name>] [--new "<title>"]
                                                close out a cycle: land the Sparra branch (PR/ff-only), tear down, archive
  clean [--yes] [--force]                       prune stale sparra worktrees/branches + refs/sparra/snapshots refs (dry-run by default)
  gc [--yes] [--older-than <hours>] [--json]    list role scratch folders (sprj-* in the temp dir) with state + size, and (read-only, biggest first, time-bounded) the build folders (node_modules, .build, DerivedData, build, dist, target) inside this repo's registered unit worktrees with the 'sparra role rm-worktree' command that would remove each worktree — never deleted, with or without --yes; then (own budget) the ≥ 256 MB build folders in the temp dirs (os.tmpdir(), /tmp; Xcode derived data, SwiftPM .build, or the names above; own-uid dirs only, no symlinks, sprj-* skipped) with size + modified time — not Sparra's to delete, check before removing, never deleted (--json: tempBuildDirs, tempBuildDirsPartial); --yes deletes the orphans (owner pid gone, or no owner file and idle ≥ 6h or --older-than; only real dirs owned by your uid); never a live run's folder or a foreign one (a symlink / another uid's) (dry-run by default)
  worktree prune --merged [--into <ref>] [--yes]
                                                remove registered unit worktrees (--unit-worktree / run_role unitWorktree) that are clean and merged into --into, else the default branch or the HEAD of the checkout they were cut from; keeps (with the reason) one whose submodule is dirty or off its pinned commit; never forces past a refusal; refuses a registry record that does not re-derive from its name + git (dry-run by default)
  role run --kind <r> [--backend b] [--model m] [--effort low|medium|high|xhigh|max] [--brief f|--brief-text s] [--contract f] [--prior-critique f]… [--prior-blocking f]… [--report f (in a loop: defaults to the unit's newest ledger generatorReportPath)] [--addendum <text>] [--holdout f] [--out f] [--workspace d] [--budget <usd>] [--max-turns <n>] [--verify] [--json] [--resume-session <id>] [--resume-backend <b>] [--worktree [--keep-worktree]] [--unit-worktree <name>] [--expected-head <sha>] [--eval-base <ref>] [--baseline-command <cmd>] [--baseline-failing-gates (evaluator, --eval-base + evidence mode: rerun failing evidence gates at base)] [--loop <id> --loop-unit <id>] [--exercise-mechanism cli|web|ios|computer-use|custom] [--evaluator-mode inspect|evidence|exercise|auto] [--extra-input f]… [--conductor-evidence <log>]… [--conductor-evidence-commit <sha>] [--existing-test-command <cmd>] [--scratch-home] [--guard-path <p>]…
                                                run ONE role once on a chosen backend (holdout wall enforced) — the cross-model seam (--budget overrides build.maxBudgetUsdPerItem, 0 = unlimited; --max-turns overrides build.maxTurnsPerSession for this call, positive integers only — 0/invalid falls back to the config default; --verify lets an in-place generator auto-run build.verifyCommands; --worktree runs an evaluator/reviewer/contract-evaluator in a temp WIP-snapshot worktree, torn down after — --keep-worktree retains it; --unit-worktree <name> runs the GENERATOR in a PERSISTENT named per-unit worktree reused across rounds — tear down with 'role rm-worktree'; repeatable --prior-critique inlines prior-round critique files into a contract-evaluator re-critique or a contract-generator revision, .sparra/ paths OK; a contract-generator persists its produced contract to --contract (replacing an older draft there), reported on outPath; repeatable --prior-blocking inlines prior-round accepted blocking files into an evaluator re-grade so the evaluator doesn't whipsaw-bounce an accepted fix, .sparra/ paths OK; evaluator only: --report <f> inlines the generator's report (runner reads, holdout-scrubs, labels it; contents never returned, .sparra/ paths OK) — rejected for other roles; judge roles: --expected-head <sha> verifies the graded HEAD before launch, --eval-base <ref> scopes the changed-files judgment to <ref>..HEAD + WIP; evaluator only: --baseline-command <cmd> runs the allowlisted command at --eval-base's SHA in a throwaway worktree, injecting a runner-owned [VERIFIED BASELINE] the evaluator trusts over prose carveouts)
                                                Claude contract-evaluators on --worktree may auto-run configured bare verify commands through the strict allow-hook; in-place contract evaluation gets no grant
                                                a rate/usage/session limit walks roles.<role>.fallback; an expired login does NOT (authFailure carries the fix); costUsd is this call's spend, also with --resume-session (sessionCostUsd = the session total)
                                                --loop <id> --loop-unit <id> (together; safe ids, checked before any backend call) appends one line per role-run to .sparra/loop/<id>/ledger.jsonl under the project root (role, backend/model, sessionId, ok, cost, verdict/critique/out path, generatorReportPath, contract path + sha256, pass/score, sameModelGrade, addendum/addendumSha256 — paths/metadata only; best-effort, never fails the run)
                                                --exercise-mechanism <m> sets exercise.mechanism for THIS run only (the evaluator's exerciser + guidance, the generator/reviewer Swift conventions); what the mechanism needs (web.startCommand, customRecipe, …) still comes from the trusted config; an unknown value exits 1 before any backend call
                                                --scratch-home (evaluator only, bare) turns evaluator.scratchHome on for THIS run: HOME, CFFIXED_USER_HOME (macOS), CLAUDE_CONFIG_DIR and XDG_*_HOME point into the session's throwaway scratch — for the session too on Codex (CODEX_HOME stays real), for the commands Sparra runs only on Claude/agy (said in errors); turning it off over a config true is MCP/API only. --guard-path <p> (evaluator only, repeatable; ~ = the real home) adds a path to evaluator.guardPaths: a metadata snapshot before the gates and after the session, a change reported in guardedPathChanges + the verdict file, never reverted, never flipping the verdict. Either on another role exits 1 before any backend call
                                                --evaluator-mode <m> (evaluator only) sets evaluator.mode for THIS run: exercise (the judge runs the gates), evidence (the runner runs the contract's verify commands, a failing gate once more, and the judge grades that [HARNESS EVIDENCE] bundle), inspect (read-only, nothing executed) or auto (evidence for an OS-sandboxed judge on a Swift/Xcode project without exercise.sandbox: danger-full-access; else exercise on a backend hosting the exercise MCP, else evidence; per fallback attempt); a verdict with more than evaluator.maxUnrunFraction of its assertions un-run fails as ungraded (inspect is exempt from that part); another role or an unknown value exits 1 before any backend call
                                                repeatable --extra-input <f> (any role) inlines a text file into the task as labelled reference data (≤64 KiB each, ≤256 KiB total; missing/dir/binary/over-cap exits 1 before any backend call; a non-evaluator is refused the holdout, verdicts, traces and other runner-owned .sparra/ files); a brief/contract/addendum naming an existing .sparra/ file the role can't read exits 1 before launch — pass it with --extra-input; --existing-test-command <cmd> (evaluator only) replaces exercise.existingTestCommand for THIS run, "" = no existing suite
                                                repeatable --conductor-evidence <log> (evaluator only; NOT --report, which is the generator's own claim) inlines a text log of a command the CONDUCTOR ran under "CONDUCTOR EVIDENCE (produced by the conductor, not the harness)" (the --extra-input caps on a total of its own; the holdout is refused; a bad file exits 1 before any backend call); --conductor-evidence-commit <sha> names the commit it ran at; assertions the judge grades from it count as run, not un-run (conductorEvidenceAssertionIds), but it never passes an unfinished test gate, a blocked exercise or a verdict resting wholly on it
  role rm-worktree --name <name> [--force]     tear down a persistent per-unit generator worktree (--unit-worktree) — refuses a dirty tree / unmerged branch / a submodule that is dirty or off its pinned commit unless --force, and always refuses a registry record that does not re-derive from its name + git
  eval [dir] [--contract f] [--report f (in a loop: defaults to the unit's newest ledger report)] [--addendum <text>] [--backend b] [--model m] [--effort x] [--holdout f] [--out f] [--budget <usd>] [--max-turns <n>] [--json] [--worktree [--keep-worktree]] [--expected-head <sha>] [--eval-base <ref>] [--baseline-command <cmd>] [--baseline-failing-gates (evaluator, --eval-base + evidence mode: rerun failing evidence gates at base)] [--loop <id> --loop-unit <id>] [--exercise-mechanism <m>] [--evaluator-mode <m>] [--extra-input f]… [--conductor-evidence <log>]… [--conductor-evidence-commit <sha>] [--existing-test-command <cmd>] [--scratch-home] [--guard-path <p>]…
                                                grade a work-in-progress tree with a standalone evaluator (alias for: role run --kind evaluator; --loop/--loop-unit record the run in the loop ledger as for role run; --exercise-mechanism <m> exercises THIS run via <m> instead of exercise.mechanism, as for role run; --evaluator-mode inspect|evidence|exercise|auto picks how the judge gets its evidence for THIS run, as for role run; --report <f> inlines the generator's report — runner reads, holdout-scrubs, labels it, contents never returned; --conductor-evidence <log> (repeatable) and --conductor-evidence-commit <sha> inline the conductor's own command logs for the judge, as for role run (not --report); --worktree gives the exercise writable scratch in a temp worktree that mirrors your WIP; --max-turns overrides build.maxTurnsPerSession for this call, positive integers only; --expected-head <sha> aborts before launch if the graded HEAD isn't the one cited; --eval-base <ref> scopes scope/deviation judgment to <ref>..HEAD + WIP so foreign uncommitted WIP doesn't fail assertions; --baseline-command <cmd> injects a runner-owned [VERIFIED BASELINE] block at --eval-base's SHA, non-gameable)
  measure [dir] [--worktree [--keep-worktree]] [--set-baseline] [--out f]
                                                run the project's own measure.command on a tree, parse its JSON metrics, diff against the baseline (in .sparra/measure/), flag regressions — a signal, never a gate (default compare-only; --set-baseline updates the baseline; --worktree mirrors your WIP)
  loop trailer <loop-id> <unit-id> [--contract <path>]
                                                ZERO-SPEND: print the 'Sparra-Unit: <unit> · loop <loop-id>[ · contract sha256:<hex>]' line a /sparra-loop conductor appends to a unit's commit message (hash of --contract, else of the newest contract the loop ledger recorded for the unit, else no hash segment). Never runs git, never commits; an unsafe id exits 1 with nothing on stdout
  trace <target> [--json]                       ZERO-SPEND, read-only lineage for ONE build item or loop unit: <target> is a commit-ish (its Sparra-Item trailer names the build item, a 'Sparra-Unit: … · loop <id>' trailer the loop unit; an old Sparra-Unit '· conduct' trailer from the removed 'sparra conduct' reports the commit + trailer fields only), an item/unit id, or <id>@<runId> / <unit>@<loopId> when the id is ambiguous across build runs and loops (ambiguity → exit 1 listing every candidate). A loop unit joins its loop ledger's role-runs (role, backend/model, session, ok, cost, verdict/critique path, pass/score), total cost, newest contract, the .sparra/loop/<id>/PLAN.md path and the trailer commits. Joins kind, run, title, plan, contract path + on-disk contract hash vs the contract sha256 recorded in the commit trailer (match/mismatch/unknown), per-round ledger lineage (round, kind, decision, score, verdict, verdict path, cost), outcome, total cost, stop report, provably-attributed session ids (+backend), and the commits carrying its trailer; anything unprovable is listed as missing, never invented. Paths/metadata only — never verdict/contract/brief/trace/holdout bodies. --json emits one object. Works without 'sparra init'
  resume                                        continue whatever phase you're in, from disk
  help                                          this

${color.bold("Config:")} .sparra/config.yaml (per-role backends/models, verify commands, budgets,
        exercise mechanism, deviation strictness, git strategy, …) — see docs/configuration.md

${color.bold("Auth:")}  a Claude role needs ANTHROPIC_API_KEY or a Claude Code login; a Codex role needs
        @openai/codex-sdk and a logged-in codex CLI.`;

/** The error for the removed `sparra conduct` command (any form, any flags). */
export const REMOVED_CONDUCT_ERROR =
  "conduct: `sparra conduct` was removed (2026-11-28) and is no longer supported — drive the loop " +
  "interactively with the /sparra-loop skill, or run the autonomous loop with `sparra build`.";

/**
 * The genuine lifecycle phases that fire `onPhaseStart`/`onPhaseEnd` via `withPhaseHooks` (U2) —
 * the universal seam. `init`/`help`/`status`/`prompts`/`new`/
 * `finish`/`log-finding`/`snapshot`/`clean`/`resume` and the standalone `role`/`eval`/`measure`/
 * `trace` branches (handled earlier in `main`, before this switch is even reached) are NOT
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

/** The body of one hookable phase — extracted so `dispatchPhase` can wrap it with `withPhaseHooks`
 *  without duplicating the existing case logic. */
async function runPhaseBody(
  cmd: string,
  ctx: Awaited<ReturnType<typeof loadCtx>>,
  positionals: string[],
  flags: Record<string, unknown>,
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
  deps: PhaseHooksDeps = {},
): Promise<void> {
  if (HOOKABLE_PHASES.has(cmd)) {
    // A removed reflect flag fails BEFORE any phase hook, write, or session (the parser itself
    // accepts any flag, so without this it would be silently ignored).
    const removed = cmd === "reflect" ? removedReflectFlagError(flags) : null;
    if (removed) {
      err(removed);
      process.exitCode = 1;
      return;
    }
    const result = await withPhaseHooks(cmd, ctx, () => runPhaseBody(cmd, ctx, positionals, flags), deps);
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

  // `conduct` was removed (2026-11-28): every form, with any flags, exits 1 before any context load,
  // scratch sweep, session, worktree or file write.
  if (cmd === "conduct") {
    err(REMOVED_CONDUCT_ERROR);
    process.exitCode = 1;
    return;
  }
  // `trace` is a STANDALONE, zero-spend, read-only lineage surface — like `role`/`eval` it works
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
    cmdGc(gcCtx.config, {
      yes: flags.yes === true,
      olderThanHours: older,
      json: flags.json === true,
      ...(typeof flags.root === "string" ? { root: gcCtx.root } : {}),
      unitWorktrees: gcCtx.store.data.build.unitWorktrees,
    });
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

  // `loop trailer` is zero-spend: it prints one commit trailer line from the loop ledger and never
  // loads a context, runs git or launches a model (works without `sparra init`).
  if (cmd === "loop") {
    cmdLoop(root, parseLoopArgs(positionals, flags));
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
