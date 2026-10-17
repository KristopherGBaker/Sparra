import YAML from "yaml";
import { readText, writeText, exists } from "./util/io.ts";
import type { Paths } from "./paths.ts";
import { warn } from "./util/log.ts";

/** Model alias accepted by the SDK ('opus' | 'sonnet' | 'haiku' | 'fable') or a full model id. */
export type ModelRef = string;

export interface RoleConfig {
  /** Which agent backend runs this role ("claude" default, "codex", …). */
  backend?: string;
  model: ModelRef;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /**
   * Point this role at an OpenAI-compatible endpoint instead of the backend's default —
   * e.g. a LOCAL model served by LM Studio (`http://localhost:1234/v1`) or Ollama. Only the
   * `codex` backend honors this today (it supplies the agent loop + tools; the model is local).
   * `model` is then the local model id; `apiKey` is usually a dummy ("lm-studio").
   */
  baseUrl?: string;
  apiKey?: string;
  /**
   * Agent skills to make available to this role. Overrides `build.skills`. Builder roles
   * (generator, prototyper) inherit `build.skills` when this is unset; other roles get
   * skills only when listed here. Names match a SKILL.md `name`/dir, or an explicit path.
   */
  skills?: string[];
  /**
   * Native OS-sandbox scope for a WRITE role on a backend that has one (Codex today; Claude
   * ignores it). Unset → "workspace-write" (the default — writes scoped to the work tree, no
   * network). "danger-full-access" lifts the sandbox so a Codex generator can run native
   * toolchains the default Seatbelt profile blocks (e.g. `xcodebuild`). Read-only roles ignore
   * this (they are always read-only). "danger-full-access" is honored ONLY when the build runs
   * on a git worktree/branch boundary; on an in-place/greenfield-no-git run it is downgraded to
   * "workspace-write" with a loud warning (the worktree is the only safety boundary).
   */
  sandbox?: "workspace-write" | "danger-full-access";
  /**
   * Fallback model for this role, used when the primary's BACKEND is in a provider limit
   * window (requires `build.autoRestart.enabled`). On a limit the loop switches to this
   * model — ideally on a DIFFERENT backend (e.g. primary gpt-5.5 on codex → fallback opus
   * on claude) — and continues immediately instead of sleeping, switching back once the
   * primary's window reopens. Chainable (a fallback may have its own `fallback`); a fallback
   * on the same, also-limited backend is skipped. Unset → the loop waits out the window.
   */
  fallback?: RoleConfig;
  /**
   * QUALITY-triggered escalation for a GENERATOR role (same shape as `fallback`, one level) —
   * distinct from `fallback`, which is LIMIT-triggered. When `build.escalateAfterRounds` > 0
   * and an item accumulates that many FAILED rounds, the build loop switches the item's
   * generator to this (stronger) role for its remaining rounds: per-item (the next item starts
   * back on the primary), one-way (no de-escalation), new session on the switch. Blocked
   * (inconclusive) and limit-retried rounds don't count toward the threshold. The escalated
   * role's own `fallback` chain still applies when its backend hits a provider limit.
   */
  escalation?: RoleConfig;
}

export type ExerciseMechanism = "cli" | "web" | "ios" | "computer-use" | "custom";
export type DeviationStrictness = "strict" | "moderate" | "free";
export type GitStrategy = "worktree" | "branch" | "inplace";
export type PermissionPreset = "auto" | "acceptEdits" | "plan" | "safe-auto" | "default" | "bypass";

/**
 * Harness lifecycle points a user script may hook. NOT to be confused with `src/sdk/hooks.ts`,
 * the unrelated Claude Agent SDK per-tool-call permission decider — different concept, kept
 * under the distinct `scriptHooks` name to avoid colliding with it.
 */
export type ScriptHookEvent =
  | "onRunStart"
  | "onRunComplete"
  | "onPhaseStart"
  | "onPhaseEnd"
  | "onUnitStart"
  | "onUnitComplete"
  | "onDecisionParked";

/**
 * One hook: either a bare command string (argv-tokenized on whitespace, no shell), or an object
 * with the same `run` command plus optional gating/timeout/cwd overrides.
 */
export type ScriptHookSpec =
  | string
  | {
      /** The command; argv-tokenized on whitespace, no shell. */
      run: string;
      /** Only meaningful on a "before" event (onRunStart/onPhaseStart/onUnitStart): a
       *  non-zero exit or timeout GATES the lifecycle step. Default false. */
      required?: boolean;
      /** Per-hook timeout override (seconds). Default falls back to the runner's constant. */
      timeoutSec?: number;
      /** Working directory for the spawn. Default is the harness's target root. */
      cwd?: string;
    };

/** Map from lifecycle event to the ordered list of hooks to run for it. Every event optional —
 *  an absent event runs no hooks. */
export type ScriptHooks = { [K in ScriptHookEvent]?: ScriptHookSpec[] };

export interface SparraConfig {
  /** Per-role models + reasoning effort. The whole point of the harness is mixing models. */
  roles: {
    orienter: RoleConfig;
    planner: RoleConfig;
    /** Breaks the frozen plan into work items — a planning/judgment act, not a build act. */
    decomposer: RoleConfig;
    prototyper: RoleConfig;
    contractGenerator: RoleConfig;
    contractEvaluator: RoleConfig;
    generator: RoleConfig;
    /**
     * Optional second generator for items tagged `gen: "local"` (hybrid builds) — e.g. a local
     * LM Studio model for trivially-simple or privacy-sensitive items, keeping the main
     * `generator` (e.g. a cloud model) for the hard ones. Unset → all items use `generator`.
     */
    generatorLocal?: RoleConfig;
    evaluator: RoleConfig;
    /**
     * Optional SECOND evaluator for the second-opinion gate (opt-in via `evaluator.secondOpinion`).
     * On a PASS verdict only, this role re-grades the SAME inputs; it MUST resolve to a different
     * effective backend+model than the actually-selected primary evaluator (else the gate no-ops —
     * a same-model second opinion is pointless). Unset → the gate is a no-op. Mirrors the
     * optional-role precedent (`generatorLocal`).
     */
    evaluatorSecond?: RoleConfig;
    /** Independent code review of the generated diff/source (opt-in via `review`). */
    reviewer: RoleConfig;
    /** Tries to refute a failed round's failing assertions before a pivot/escalation (opt-in via
     *  `build.refute`). Read-only and holdout-forbid; must differ (backend+model) from the
     *  evaluator that graded the round, else refutation is skipped. */
    refuter: RoleConfig;
    /** Authors the conventional commit(s) for an accepted item (when `git.agentCommits`).
     *  A small, well-bounded task — defaults to a cheap model. Read-only: it emits a commit
     *  PLAN; the harness executes it. */
    committer: RoleConfig;
    reflector: RoleConfig;
    /** The CONDUCTOR brain (`sparra conduct` hybrid/llm modes): consulted at judgment points and,
     *  in `llm` mode, drives the run turn-by-turn. Sees ONLY holdout-safe `ParentSummary`-derived
     *  material. Default claude/sonnet/medium; user-overridable like any role. */
    conductor: RoleConfig;
  };

  permission: {
    /**
     * Autonomous-role permission policy. A PreToolUse deny-hook ALWAYS enforces
     * work-scope + dangerous-Bash limits regardless of this value.
     *   auto       → SDK model-classifier approvals IF available on your plan,
     *                else acceptEdits. (default, recommended)
     *   acceptEdits→ auto-accept edits (deny-hook still scopes them)
     *   plan       → read/explore only, no writes
     *   bypass     → NOT allowed; Sparra refuses and uses the safe fallback
     *   safe-auto / default → legacy aliases, treated like 'auto'
     */
    mode: PermissionPreset;
    /** Bash command substrings that are always denied (by the deny-hook). */
    denyBashContains: string[];
  };

  git: {
    /** worktree (recommended for existing repos) | branch | inplace. */
    strategy: GitStrategy;
    branchPrefix: string;
    /**
     * When true, commit each accepted item — but ONLY onto the Sparra-created worktree/branch
     * (never your main branch, never an in-place tree). Default false.
     */
    autoCommit: boolean;
    /**
     * How the commit(s) are authored when `autoCommit` is on:
     *   agent    → the `committer` role reads the diff and proposes one or more atomic
     *              Conventional-Commits (split by logical change); the harness executes the
     *              plan and appends a `Sparra-Item` trailer. Falls back to `template` on
     *              failure. (default)
     *   template → one deterministic commit per item from the item's title/summary (no model).
     */
    agentCommits: "agent" | "template";
    /**
     * Auto-provision the repo's dependency dirs into the build/eval worktree so the generator's
     * verify commands and the evaluator's `npm test` can run there (a bare `git worktree` has no
     * `node_modules`). Gated to the worktree boundary (no-op in place), skippable, and a no-op when
     * the dir already exists in the worktree. Dirs are COPIED (copy-on-write where supported), never
     * symlinked — an outside-pointing link would break the workspace-write scratch sandbox.
     *   enabled → default true; set false to skip provisioning (e.g. you provision deps yourself).
     *   dirs    → which top-level dirs to copy; default ["node_modules"].
     */
    provisionDeps: {
      enabled: boolean;
      dirs: string[];
      /**
       * Prewarm a SwiftPM package's dependencies (`swift package resolve`) into a durable
       * worktree-local cache DURING provisioning, while the network is available — so a later
       * OFFLINE `swift build`/`swift test` in the throwaway worktree runs as-shipped instead of
       * failing to resolve. Default TRUE: it acts ONLY on a tree with a `Package.swift` (a non-fatal
       * no-op otherwise), so non-Swift projects see no change; default-off would leave the offline
       * build broken for normal Swift runs.
       */
      swiftPackages: boolean;
    };
    /**
     * Opt-in: before Sparra cuts a FRESH workspace from local HEAD (`build`'s worktree/branch,
     * a `conduct` run's unit worktrees, `prototype`'s worktree), fast-forward-only sync the
     * current branch with its upstream (`git pull --ff-only`) — so a stale local clone doesn't
     * silently build on stale code. Skipped (non-fatally, with a logged note) when there's no
     * git repo, no commits, a detached HEAD, or no upstream configured; a failed pull (offline,
     * diverged) never blocks the run. Only the fresh-workspace path pulls — a resumed run or an
     * explicit `workspaceOverride` does not. Default false (preserves today's behavior).
     */
    pullBeforeWork: boolean;
  };

  rubric: {
    /** Weights need not sum to 1; they are normalized at scoring time. */
    weights: { design: number; originality: number; craft: number; functionality: number };
    /** 0..100. An item round must reach this weighted score to pass. */
    passThreshold: number;
    /** Use calibration/ good-vs-slop references to anchor taste. */
    useCalibration: boolean;
    /** Cap the functionality score at round(100 × passed/total) when any contract assertion
     *  FAILED — a conservative ceiling only (never a boost), so functionality can't contradict
     *  the assertion outcomes. No assertions listed → no cap. */
    anchorFunctionality: boolean;
  };

  pivot: {
    /** Discard & restart an item from scratch if it stays below `threshold` on the
     *  SAME criterion for `N` consecutive rounds (GAN-style). */
    N: number;
    threshold: number;
    /**
     * On a pivot, also RESET the workspace to the item-start state (revert tracked changes +
     * remove non-ignored untracked files; gitignored scratch survives — `clean` without `-x`)
     * so the fresh generator can't re-anchor on the failed attempt's files. Default true, but
     * INERT unless an exact Sparra-owned anchor holds at reset time: `git.autoCommit` on
     * (HEAD == item-start), a recorded Sparra branch, and the workspace's live git state
     * matching it (see src/build/reset.ts). In-place runs never reset.
     */
    resetWorkspace: boolean;
  };

  contract: {
    /** Force this many concrete, individually-checkable assertions. */
    assertionMin: number;
    assertionMax: number;
    /** Max gen↔eval ping-pong rounds before forcing convergence. */
    maxNegotiationRounds: number;
    /**
     * Harness verify-PROBE (no model): on CONTRACT: AGREED, dry-run each command in the
     * contract's "I will verify by" section (safe executor, cwd=workspace). A USAGE error
     * (command not found / unknown flag / usage text) or an UNSAFE command (rejected by the
     * safety rules — the harness can never run it) bounces the contract back into
     * negotiation with the probe output; an expected BEHAVIORAL failure (artifact not built
     * yet) does not. Default true; false skips the probe.
     */
    probeVerifyCommands: boolean;
  };

  build: {
    /** Max work items a decomposition may produce; more are clamped (head kept) with a
     *  warning. The prompt already asks for a coarse split — this is the code-side guard
     *  against a runaway decomposition multiplying contract/build cost. 0 = no cap. */
    maxItems: number;
    /** On an unparseable generator report / evaluator verdict JSON, re-ask ONCE (resuming the
     *  same session: "re-emit ONLY the JSON block") before the existing fallback (degraded
     *  report / forced FAIL). Skipped when the item budget is already exhausted. */
    jsonReask: boolean;
    /**
     * USD ceiling on ONE post-cap re-ask (the `jsonReask` recovery turn that follows a budget/turn
     * cap death). The re-ask runs OUTSIDE the per-call cap, so a capped call's real ceiling is
     * `cap + min(this, cap)` (`effectiveBudgetCeilingUsd`). Structurally bounded on Claude: the re-ask
     * carries a per-call output cap sized so its worst case fits the authorization, and is skipped
     * when no useful cap fits (see `src/sdk/spendGuard.ts`); on Codex (no USD reported) it is one
     * unmetered text-only turn. `0` = no re-ask allowance —
     * the cap becomes absolute and every capped re-ask is skipped. Must be a finite number ≥ 0; a
     * bad value falls back to the default (4) with a warning. Default 4.
     */
    reaskBudgetUsd: number;
    /** Max generate→evaluate rounds per work item before giving up the item. */
    maxRoundsPerItem: number;
    /** Per-SDK-session turn cap; sessions that hit it are resumed. */
    maxTurnsPerSession: number;
    /**
     * Quality-escalation threshold: after this many FAILED rounds on one item, switch that
     * item's generator to its configured `roles.<generator>.escalation` role for the remaining
     * rounds (see RoleConfig.escalation — quality-triggered, vs the limit-triggered `fallback`).
     * Blocked rounds and limit-retried rounds don't count. 0 (default) = off; escalation also
     * requires the generator role to carry an `escalation`.
     */
    escalateAfterRounds: number;
    /**
     * Per-ASSERTION escalation threshold (K). Once the SAME contract assertion FAILS this many
     * consecutive evaluated rounds, its next patch feedback ESCALATES: the harness uncaps that
     * assertion's evidence (no per-assertion cap) and prepends a diagnose-first instruction naming
     * the id ("state the root cause of #N before editing"). Other assertions stay capped. A register
     * between a plain patch and a full GAN pivot — it does not touch the pivot/blocked/un-run/review
     * branches. Blocked and all-un-run rounds don't advance assertion streaks; a pivot resets them.
     * Default 2; 0 disables escalation (feedback stays the normal patch feedback).
     */
    assertionEscalateAfter: number;
    /**
     * Per-item cumulative USD budget guard. The loop "starts closed": when an
     * item's accumulated cost crosses this cap it halts as BUDGET_EXCEEDED and — unless a
     * run cap (`maxBudgetUsdPerRun` / `maxWallClockMinutesPerRun`) tripped at the same
     * checkpoint — the build proceeds to the next item. Set to 0 to explicitly opt out (no cap).
     *
     * NOTE: total_cost_usd is a notional figure (tokens × list price). On a
     * subscription you're billed in tokens against rate limits, not USD, so this
     * cap is a proxy — use `maxTokensPerItem` for a direct token bound.
     */
    maxBudgetUsdPerItem: number;
    /**
     * Per-item cumulative TOKEN budget guard (input+output+cache, summed across
     * models). The direct lever for subscription accounts. Same semantics as the
     * USD cap: crossing it halts the item as BUDGET_EXCEEDED. 0 = no cap.
     */
    maxTokensPerItem: number;
    /**
     * Fallback TOKEN ceiling used only when the USD cap is active, reported cost stays
     * zero/unknown, and `maxTokensPerItem` is off. Same convention: 0 = no fallback cap.
     */
    zeroCostTokenCap: number;
    /**
     * Run-level cumulative USD budget: the total spend across ALL items of one `sparra build`
     * run (summed from the persisted per-item `costUsd`, so a resumed run counts the prior spend
     * of the same runId). Checked at every per-item budget checkpoint; when it trips, the item in
     * flight halts BUDGET_EXCEEDED (or, if already accepted, stays passed), the remaining items
     * stay pending, and the run STOPS with `.sparra/reports/<runId>/run.stop.md`. Raise it and
     * re-run `sparra build` to resume. 0 = no cap (default).
     */
    maxBudgetUsdPerRun: number;
    /**
     * Per-item ACTIVE wall-clock cap in minutes (contract negotiation, rounds, and post-accept
     * work; cumulative across resumes). Behaves like `maxBudgetUsdPerItem`: crossing it before
     * acceptance halts the item BUDGET_EXCEEDED; crossing it during post-accept work keeps the
     * accepted item passed and records the trip. Time spent waiting out a provider limit
     * (`autoRestart`) COUNTS. 0 = no cap (default).
     */
    maxWallClockMinutesPerItem: number;
    /**
     * Run-level ACTIVE wall-clock cap in minutes for one runId — cumulative across resumes, the
     * idle gap between processes NOT counted, reset when a new runId is minted (`--fresh` / first
     * run). Time spent waiting out a provider limit (`autoRestart`) COUNTS. Trips like
     * `maxBudgetUsdPerRun` (the run stops; remaining items stay pending). 0 = no cap (default).
     */
    maxWallClockMinutesPerRun: number;
    /**
     * Environment variables injected into build execution surfaces: agent SDK sessions,
     * evaluator exercise commands, and harness verify/measure commands. Values must be strings.
     * The runner merges these over process.env before passing env to SDKs/spawns because the SDKs
     * replace inherited env whenever env is provided.
     */
    env: Record<string, string>;
    /**
     * Agent skills made available to the builder roles (generator, prototyper) by default.
     * Claude loads them natively (as a scoped local plugin, settingSources stays []); Codex
     * gets their SKILL.md inlined into the input. Per-role `roles.<role>.skills` overrides.
     */
    skills: string[];
    /**
     * Auto-restart on a provider rate/usage/session limit. When the generator or evaluator
     * hits a real provider limit (vs. our own per-item caps), the loop WAITS for the window
     * to reopen and retries the same round instead of burning it. The "heartbeat" that lets
     * an unattended build survive a subscription window closing.
     *   enabled     off by default (opt-in; an unattended build can then sleep for hours).
     *   maxWaitSec  cap on a SINGLE wait. Default 21600 (6h) — long enough to wait out a
     *               Claude 5-hour plan window in one sleep. A longer window → wait the cap,
     *               retry, and (if still limited) wait again, counting against maxRestarts.
     *   pollSec     when the backend gives no reset time (e.g. Codex), recheck cadence.
     *   maxRestarts total wait cycles per run before giving up and stopping (resumable: just
     *               re-run `sparra build`). The hard stop so a stuck limit can't loop forever.
     */
    autoRestart: {
      enabled: boolean;
      maxWaitSec: number;
      pollSec: number;
      maxRestarts: number;
    };
    /**
     * Extra directories the build may READ beyond the work dir (+ repo root) — added to the
     * generator's and evaluator's `additionalDirectories`. For large assets you don't want in
     * git: pre-stage them once (e.g. a face-recognition model in `~/.cache/…`) and list the dir
     * here so the sandboxed build can read it without committing it or opening network. Paths may
     * be absolute, `~`-prefixed, or relative to the repo root. (Codex grants read+write to these
     * within its sandbox; Claude read with writes still gated — treat as read-only intent.)
     */
    extraReadDirs: string[];
    /**
     * Verification commands the GENERATOR may self-run (auto-approved) before finishing, so it
     * stops "writing blind" — typecheck/test/build. A Bash command is auto-approved only when it
     * starts with one of these AND contains no command-chaining/redirect/network/mutation/commit
     * (so `npm test`/`tsc --noEmit` run, but `npm test && rm -rf x`, `curl …`, `git commit` do
     * not). Auto-approval is GATED to a git worktree/branch boundary (the same wall as Codex
     * full-access), OR to an in-place `run_role` that opts in via `allowVerify` / `--verify`.
     * Codex confines these to its workspace-write sandbox
     * (no network); Claude has no OS sandbox, so for Claude these run with the worktree + "never
     * commit to main" + the disqualifier list as the only guarantees (like the evaluator's
     * exercise). Set to `[]` to disable generator self-verification. These prefixes are ALSO
     * the explicit opt-in past the harness executor's argv[0] allowlist AND its subcommand
     * safety (contract verify-probe + flakiness rerun gate, src/build/exec.ts): unknown tools
     * are rejected by default, and package managers run only as test / run <script> /
     * run-script <script> (npm version, cargo publish, … are unsafe) — declaring a command
     * here lets the harness run it.
     */
    verifyCommands: string[];
    /**
     * Flakiness RERUN gate (no model): after a PASSING verdict, the harness re-runs the
     * contract's verify commands this many times. ANY non-ok result demotes the pass to a
     * failed round with the command + output as blocking feedback — mixed exits = FLAKY,
     * deterministic nonzero = failing-as-shipped, UNSAFE (safety-rule-rejected, never ran)
     * demotes the same way; only all-runs-exit-0 keeps the pass. Default 2; 0 = off.
     */
    flakinessReruns: number;
    /**
     * Concurrent-LOAD flakiness rerun (no model): when on AND the flakiness gate itself runs
     * (`flakinessReruns >= 1`), the rerun gate ADDS ≥1 further pass of each verify command executed
     * while a bounded, self-terminating background CPU-load process runs concurrently — it does NOT
     * replace or drop the quiet-determinism reruns. This deterministically surfaces a suite that
     * only times out under machine load (e.g. a test that fires a live network/SDK call, visible
     * only as a load-dependent hang): a command that fails/times out under load is classified
     * flaky/failing exactly as a mixed/nonzero quiet rerun. When `flakinessReruns` is 0 (gate off)
     * OR this knob is off, it is a NO-OP (no load process is spawned). Off by default so Sparra's
     * own CI is unaffected; projects with load-sensitive gates opt in. See docs/build-loop.md.
     */
    flakinessLoadRerun: boolean;
    /**
     * Pre-evaluator PREFLIGHT gate (no model): after each generation and BEFORE the adversarial
     * evaluator, run the contract's OWN "I will verify by" commands once via the safe executor.
     * On a deterministic BEHAVIORAL failure (a command ran, exited nonzero, and is not a broken/
     * usage or unsafe command) the round SKIPS the evaluator and bounces straight back to the
     * generator with the (holdout-redacted) command output — so a generation that fails its own
     * gates never costs a full evaluator session. Capped at ONE bounce before an evaluator round
     * must run (so preflight can never loop the item without the evaluator weighing in). usage/
     * unsafe/all-green outcomes fall through to the evaluator unchanged. Off by default — with the
     * knob unset a round makes zero preflight executor calls and evaluates exactly as today.
     */
    preflightVerify: boolean;
    /**
     * On item terminal (pass or fail) distill ONE transferable TECHNIQUE — what FIXED (or was tried
     * on) the item — from the item's durable round history and append it to memory.md as a marked,
     * holdout-redacted `note` learning, within the existing memory caps. Deterministic (no model
     * call), never the score/bookkeeping, once per item across resume. Off by default — with the
     * knob unset no distilled-technique note is appended (other writers — build item outcomes and
     * `sparra conduct` unit learnings — still write memory). See
     * `memory.distillTechnique` / docs/build-loop.md.
     */
    distillTechnique: boolean;
    /**
     * Best-round ratchet: snapshot the full workspace after every evaluated round to a hidden ref
     * (`refs/sparra/snapshots/<runId>/<itemId>/r<N>` — HEAD/branch/index/worktree untouched) and, on
     * a terminal non-pass (`failed` rounds-exhausted or `budget_exceeded`), restore the workspace to
     * the BEST round's snapshot (ownership-gated like the pivot reset). On by default; `false`
     * disables it entirely (no snapshots, no refs, no restore). See docs/build-loop.md.
     */
    roundSnapshots: boolean;
    /**
     * Refute-the-fail (`src/build/refute.ts`): before a failed round's evaluator verdict moves the
     * GAN pivot or the assertion-escalation register, a DIFFERENT-model, read-only `roles.refuter`
     * session tries to refute each failing assertion. A refuted id is no-signal for the streaks only
     * — the verdict, scores and the generator's feedback are unchanged. Off by default.
     */
    refute: RefuteConfig;
  };

  format: {
    /**
     * Run a formatter/linter on each file the generator writes (a PostToolUse hook),
     * so formatting problems are fixed BEFORE the evaluator exercises the artifact and
     * never cost an evaluator round. A missing formatter is a no-op + warning, never a
     * build failure.
     */
    enabled: boolean;
    /**
     * Explicit formatter command. Use the `{file}` placeholder for the touched path
     * (e.g. "prettier --write {file}"). Empty → auto-detect (see `autodetect`).
     */
    command: string;
    /**
     * Auto-detect the formatter when `command` is empty: greenfield defaults to a
     * prettier-style formatter by file type; existing repos detect from CODEBASE_MAP.md
     * (e.g. swiftformat/swiftlint for iOS).
     */
    autodetect: boolean;
  };

  /**
   * Post-accept MEASURE step (opt-in). After an item is accepted, run the project's OWN
   * measurement/QA harness, parse structured metrics, diff them against a stored baseline, and
   * flag regressions. NON-BLOCKING by design: measure is a *signal* — it records an artifact +
   * a memory line and feeds reflect, but NEVER blocks the commit or reopens the item. Also a
   * standalone `sparra measure [dir]`. See docs/build-loop.md for the metric-emission contract.
   */
  measure: {
    /** Off by default; a config-less run is unaffected. */
    enabled: boolean;
    /**
     * The measurement command Sparra runs. Executed via the SAME no-shell, argv-tokenized safe
     * executor as `build.verifyCommands` (its own value is the explicit opt-in past the argv[0]
     * allowlist), so it must be a SINGLE argv command (e.g. `npm run qa:metrics`), NOT a pipe or
     * `&&`-chain. It prints a JSON object with a `metrics` field on stdout (see build-loop.md).
     */
    command: string;
    /** Baseline JSON path (relative to the repo root). Empty → `<.sparra>/measure/baseline.json`.
     *  Always read/written from the MAIN repo `.sparra` so it survives an isolated worktree build. */
    baselineFile: string;
    /** A metric is flagged regressed when it worsens (per its goal direction) by MORE than this
     *  fraction of the baseline (default 0.05 = 5%). A change within ±threshold is not a regression. */
    regressionThreshold: number;
    /** Goal direction for a bare-number metric with no explicit `goal` ("min" = lower is better). */
    defaultGoal: "min" | "max";
  };

  exercise: {
    /** How the evaluator actually EXERCISES the artifact (not a diff reader). */
    mechanism: ExerciseMechanism;
    /** On existing projects, also run the repo's own test suite; new failures = hard fail. */
    runExistingTests: boolean;
    /** Observed-run gate: demote a PASS verdict to FAIL when the harness observed ZERO
     *  mcp__exercise__ activity (`exerciseStatus() === "none"`) — an unobserved pass rests on
     *  pure self-report. Applies to mechanisms `cli` and `web`, where run_command/http_request
     *  ARE the exercise path; `ios`/`computer-use`/`custom` are exempt (exercising there
     *  legitimately flows through tools the classifier can't see). `false` opts out. */
    requireObservedRun: boolean;
    /** Sandbox the evaluator's EXERCISE runs under on a backend with a native OS sandbox (Codex).
     *  "workspace-write" (default) lets the exercise write the scratch that test/build tools need
     *  (e.g. node_modules/.vite-temp, tsc/test caches) so `npm test`/`tsc` actually run; a
     *  runner-level source-integrity guard reverts + FAILS any write the evaluator makes to the
     *  artifact surface, and network stays off — so the evaluator still cannot mutate the code it
     *  grades or reach the network. "read-only" forces Codex's strict no-write sandbox (the pre-fix
     *  behavior; exercising tools that need scratch will EPERM). "danger-full-access" lifts the OS
     *  sandbox for a gate Seatbelt blocks OUTRIGHT rather than merely starving of scratch — an
     *  iOS/macOS exercise needs CoreSimulatorService XPC, which writable scratch cannot grant; the
     *  integrity guard still reverts artifact writes, but network can NO LONGER be withheld, so the
     *  isolated checkout is the only boundary. Only relaxed on a worktree/branch boundary (the
     *  integrity guard needs git to revert); in-place runs stay read-only. The Claude evaluator
     *  exercises via the in-process runner regardless of this. */
    sandbox: "read-only" | "workspace-write" | "danger-full-access";
    /** Command Sparra runs to detect/run the existing suite (auto-detected if empty). */
    existingTestCommand: string;
    /** For mechanism: custom — a shell recipe the evaluator may invoke. */
    customRecipe: string;
    /** For mechanism: web — base URL / start command. */
    web: { startCommand: string; baseUrl: string };
    /**
     * For mechanism: ios — Apple-platform build/run/UI-automation.
     *   cli       the executable to drive (default "xcodebuildmcp"; preferred over
     *             raw xcodebuild/xcrun/simctl). Empty → use raw Apple tooling.
     *   scheme    the Xcode scheme to build/run.
     *   simulator the simulator name (e.g. "iPhone 16"). (iOS only.)
     *   platform  "ios" (Simulator: simctl/ui-automation screenshots) or "macos" (no
     *             simulator — build & run the .app on the host; UI is observed/driven via an
     *             XCUITest target run with `macos test` + xcresult screenshots, plus
     *             screencapture). Default "ios".
     *   visual    (iOS only, default true) inject the VISUAL-VERIFICATION recipe into the
     *             evaluator guidance: capture a Simulator screenshot AND — for animations —
     *             a `recordVideo`→ffmpeg contact sheet the multimodal evaluator READS, plus
     *             the `#if DEBUG` launch-arg deterministic-reach convention and the honest
     *             statement of what the Simulator can/can't prove. Off → the pre-recipe
     *             iOS guidance (byte-identical to before the knob existed).
     */
    ios: { cli: string; scheme: string; simulator: string; platform: "ios" | "macos"; visual: boolean };
  };

  deviation: {
    /**
     * strict   → no deviation beyond the literal contract.
     * moderate → may improve within the current item's scope; out-of-scope → proposal.
     * free     → may depart from the plan when it genuinely improves the product.
     * (Defaults are set by mode: greenfield→free, existing→moderate.)
     */
    strictness: DeviationStrictness;
  };

  /**
   * Optional agent CODE REVIEW gate, run on the diff/source after an item passes the
   * behavioral evaluator. A second, independent lens (best on a different backend than the
   * generator) for code quality the exerciser can't see — dead code, security, structure,
   * convention conformance. Off by default; it costs another role per item.
   */
  review: {
    enabled: boolean;
    /** Which finding severities block acceptance: "high" (blocking-severity only) |
     *  "all" (advisory too) | "none" (purely advisory — never blocks). */
    blockOn: "high" | "all" | "none";
  };

  /**
   * Optional SECOND-OPINION gate on accepts. The evaluator is otherwise the sole quality gate —
   * a lenient mid-tier evaluator can quietly launder slop. When enabled, on a PASS verdict ONLY
   * (bounded cost) a second evaluator (`roles.evaluatorSecond`) on a DIFFERENT backend/model
   * re-grades the SAME inputs; if it produces a real `fail` the accept is demoted to a failed
   * round with merged, holdout-redacted blocking. No-op (with a warning) when `evaluatorSecond`
   * is unset or resolves to the same effective backend+model as the actually-selected primary
   * evaluator. Off by default; it costs another evaluator role per PASS.
   */
  evaluator: {
    secondOpinion: {
      enabled: boolean;
    };
    /** Opt-in Jev "couldn't run vs ran-and-failed" annotation of FAILED assertions. */
    envBlockJudge: EnvBlockJudgeConfig;
  };

  batch: { K: number };

  /**
   * The `sparra conduct` conductor-intelligence knobs (U2): the brain mode + the decision engine.
   */
  conduct: {
    /**
     * Conductor brain mode:
     *   hybrid → the deterministic loop runs, and the LLM conductor (`roles.conductor`) is consulted
     *            at the five judgment points (contract non-convergence, unit exhaustion, cross-model
     *            gate collapse, budget/limit recovery, borderline accept). (default)
     *   llm    → the conductor brain drives turn-by-turn (run role / revise / pivot / escalate /
     *            finalize / accept / abandon / surface-to-human) until the run completes or budgets
     *            exhaust.
     * CLI `--brain <hybrid|llm>` overrides this per run.
     */
    brain: "hybrid" | "llm";
    /** The decision engine: how a judgment point surfaces to a human (or resolves itself). */
    decisions: {
      /**
       * park         → write `<seq>.request.json` and WAIT for `<seq>.decision.json` (or a TTY answer).
       * park-timeout → park, but after `timeoutSec` the brain (or the deterministic policy when the
       *                brain is unavailable) decides and records the rationale. (default)
       * auto         → never park; the brain decides everything (CLI `--auto` forces this per run).
       */
      surface: "park" | "park-timeout" | "auto";
      /** Seconds a parked decision waits before auto-resolving under `park-timeout`. Default 1800. */
      timeoutSec: number;
    };
    /**
     * Opt-in DOUBLE GATE for `sparra conduct --land`: even with `--land` on the CLI, landing to the
     * repo's DEFAULT branch is refused (a hard, actionable error naming this knob) unless it is also
     * `true` here. `--land` (implies `--merge`, which implies `--commit`) fast-forwards the default
     * branch to the accepted run branch's tip, but ONLY when the run started on the default branch,
     * the run is FULLY clean (every unit terminal ACCEPTED, no unresolved parked decision, no unit's
     * merge-to-run-branch parked), and the run branch is a TRUE fast-forward of the (re-resolved)
     * default tip — any miss parks a `land-blocked` decision instead of ever touching the default
     * branch. Never a merge commit, never `--force`. `--land` itself never pushes anywhere — pushing
     * the now-landed default branch to its upstream is the separate opt-in below (`push`). Default
     * `false` — today's behavior (`--merge` stops at the run/feature branch) is unchanged unless you
     * opt in HERE **and** pass `--land`.
     */
    landToDefault: boolean;
    /**
     * Opt-in DOUBLE GATE for `sparra conduct --push`: even with `--push` on the CLI (which implies
     * `--land`, which implies `--merge`/`--commit`), pushing the landed default branch to its
     * configured upstream is refused (a hard, actionable error naming this knob) unless it is also
     * `true` here. After a SUCCESSFUL `--land`, a plain, non-force `git push` (never `--force`, no
     * `--ff-only` — git rejects a non-fast-forward update by default) advances the default branch's
     * remote to the just-landed tip. A push failure (offline, a divergent/non-ff remote, no upstream
     * configured) is always NON-FATAL — the completed land is never rolled back — and `run.json`
     * records the outcome (`pushed`) durably either way. Default `false` — today's behavior (`--land`
     * stops at a local fast-forward) is unchanged unless you opt in HERE **and** pass `--push`.
     */
    push: boolean;
    /** Opt-in SHADOW-MODE Jev judgment recorded next to each decision (never decides anything). */
    shadowJudge: ShadowJudgeConfig;
    /**
     * A declared bound (positive integer) on concurrent `sparra-role` workers for the INTERACTIVE
     * `/sparra-loop` host. Read ONLY by the `sparra-loop-discipline` Claude Code mod (mods/): once
     * the workers in flight reach it (`1` = strictly serial, e.g. to save model limits) its
     * under-scheduling tripwire stays silent. Absent (the default) → the tripwire is unconditional.
     * `sparra conduct` itself never reads it — the headless conductor's parallelism is its
     * `--concurrency` flag.
     */
    maxConcurrentRoles?: number;
  };
  /**
   * Subfolder (relative to the project root) for the human-facing docs Sparra
   * manages — PLAN.md, CODEBASE_MAP.md, CHANGELOG.md, HOLDOUT.md. "" keeps them
   * at the root (default); e.g. "docs" puts them under docs/. Set at
   * `sparra init --docs <dir>`. (.sparra/ machinery is unaffected.)
   */
  docsDir: string;

  /**
   * User-configurable external scripts run at harness lifecycle points (whole run, phase
   * boundaries, per-unit, decision-parked). Opt-in default `{}` — an absent/empty
   * `scriptHooks` key is a strict no-op (config-less behavior unchanged). See
   * `src/scriptHooks.ts` (`runScriptHooks`) and docs/configuration.md.
   */
  scriptHooks: ScriptHooks;

  /** Cross-run memory retrieval (`src/memory.ts`). */
  memory: MemoryConfig;

  /** `reflect` phase knobs. */
  reflect: {
    /** Opt-in semantic recurrence matching for the upstream (harness-level) inbox. */
    dedupe: ReflectDedupeConfig;
    /** `sparra reflect --upstream --check-shipped`: flag inbox findings a recent commit already fixed. */
    shippedCheck: ReflectShippedCheckConfig;
    /** Prompt ratchet: gate `reflect --apply` on a gold-set replay (`src/phases/reflectRatchet.ts`). */
    ratchet: ReflectRatchetConfig;
  };
}

/**
 * Prompt ratchet (`src/phases/reflectRatchet.ts`): when enabled, `sparra reflect --apply` replays each
 * gated role's candidate AND current prompt over the committed gold set (`calibration/gold/<case-id>/`
 * under the project's Sparra dir) and promotes the candidate only when it regresses no case.
 * Off → `reflect --apply` is byte-identical to before.
 */
export interface ReflectRatchetConfig {
  /** Opt-in. Off → candidates apply unconditionally (with a backup), exactly as before. */
  enabled: boolean;
  /** Roles whose candidates are gated. Only `evaluator` is replay-supported; others fail closed. */
  roles: string[];
  /** Total USD cap across every replay session of one gate run; hitting it promotes nothing. */
  maxBudgetUsd: number;
  /** Max gold cases replayed per gated role (lowest ids first). */
  maxCases: number;
}

/**
 * Knobs for the explicit `--check-shipped` check (`src/phases/reflectShipped.ts`). The model and API
 * key come from `reflect.dedupe`; the flag itself is the consent to send inbox finding text and
 * commit messages to TypeSafe, so `reflect.dedupe.enabled` is NOT required.
 */
export interface ReflectShippedCheckConfig {
  /** Most recent non-merge commits of the repo sparra runs in that each live finding is judged against. */
  commits: number;
  /** Noul score ≥ this (and choice `fixes`) makes a "likely shipped" suggestion. */
  threshold: number;
  /** Max concurrent pair-judge requests. */
  concurrency: number;
}

/**
 * Semantic dedupe of routed harness findings against the live upstream inbox via TypeSafe's Jev
 * model (`src/phases/reflectDedupe.ts`). Enabling it SENDS holdout-redacted finding text to TypeSafe.
 */
export interface ReflectDedupeConfig {
  /** Opt-in. Off → exact `RECURRENCE-OF` routing only, byte-identical to before. */
  enabled: boolean;
  /** Pinned Jev version ID (not the moving `jev-latest` alias). */
  model: string;
  /** NAME of the env var holding the TypeSafe API key — never the key itself. */
  apiKeyEnv: string;
  /** Noul score ≥ this (and relation `same_defect`) auto-merges into the live finding. */
  autoThreshold: number;
  /** Noul score ≥ this (below auto) surfaces a `POSSIBLE-RECURRENCE-OF:` suggestion. */
  suggestThreshold: number;
  /** Max suggestion lines per new finding. */
  maxSuggestions: number;
  /** Max concurrent pair-judge requests. */
  concurrency: number;
}

/**
 * Shadow-mode TypeSafe Jev judgment on `sparra conduct` decisions (`src/conduct/shadowJudge.ts`).
 * At every judgment point Jev is also asked, and its answer is RECORDED beside the real resolution in
 * `run.json` (`shadow`) — it never changes or fails a decision. Enabling it SENDS the holdout-safe
 * `DecisionRequest` (kind, question, scalar context) to TypeSafe.
 */
export interface ShadowJudgeConfig {
  /** Opt-in. Off → no client is built and `run.json` carries no `shadow` key. */
  enabled: boolean;
  /** Pinned Jev version ID (not the moving `jev-latest` alias). */
  model: string;
  /** NAME of the env var holding the TypeSafe API key — never the key itself. */
  apiKeyEnv: string;
  /** How long (ms) to wait for the shadow AFTER the real resolution is known. */
  timeoutMs: number;
}

/**
 * TypeSafe Jev annotation of failed assertions that likely COULD NOT EXECUTE in the grader's
 * environment (`src/build/envBlockJudge.ts`). It never changes a verdict; an `auto`-band assertion
 * only stops advancing the pivot streaks. Enabling it SENDS the holdout-redacted evidence of each
 * failed assertion (`#<id>: <evidence>`, ≤1500 chars) to TypeSafe — nothing else.
 */
export interface EnvBlockJudgeConfig {
  /** Opt-in. Off → no client is built, no `envBlock` field, every artifact byte-identical. */
  enabled: boolean;
  /** Pinned Jev version ID (not the moving `jev-latest` alias). */
  model: string;
  /** NAME of the env var holding the TypeSafe API key — never the key itself. */
  apiKeyEnv: string;
  /** Auto band: noul ≥ this AND choice `environment_blocked` AND confidence ≥ `autoConfidence`. */
  autoNoul: number;
  autoConfidence: number;
  /** Suspect band: noul ≥ this and not auto (informational only). Must be ≤ `autoNoul`. */
  suspectNoul: number;
  /** Max concurrent requests per verdict. */
  concurrency: number;
  /** Whole-classification budget (ms) per verdict. */
  timeoutMs: number;
}

/** `memory` — how the roles' PRIOR LEARNINGS are retrieved (see `src/memory.ts`). */
export interface MemoryConfig {
  /**
   * `"recent"` (default): inject the most recent memory.md text — byte-identical to before.
   * `"relevant"`: rank `.sparra/memory.jsonl` records by path overlap with the item's
   * `relevantPaths` (then same item, then recency), drop superseded ones, fill to `tokenBudget`.
   */
  retrieval: "recent" | "relevant";
  /** Token budget (chars/4) for the `"relevant"` selection's rendered lines. */
  tokenBudget: number;
}

/**
 * Sanitize a possibly-hand-edited `memory` block: every bad value falls back to its default and ONE
 * `warn` names them all. Never throws.
 */
export function normalizeMemoryConfig(cfg: Partial<MemoryConfig> | null | undefined): MemoryConfig {
  const def = defaultConfig().memory;
  const src = (cfg && typeof cfg === "object" ? cfg : {}) as Record<string, unknown>;
  const out: MemoryConfig = { ...def };
  const bad: string[] = [];
  if (src.retrieval !== undefined) {
    if (src.retrieval === "recent" || src.retrieval === "relevant") out.retrieval = src.retrieval;
    else bad.push("retrieval");
  }
  if (src.tokenBudget !== undefined) {
    if (typeof src.tokenBudget === "number" && Number.isFinite(src.tokenBudget) && src.tokenBudget > 0) out.tokenBudget = src.tokenBudget;
    else bad.push("tokenBudget");
  }
  if (bad.length > 0) warn(`memory: invalid ${bad.join(", ")} — using defaults for ${bad.length === 1 ? "it" : "them"}.`);
  return out;
}

/** `build.refute` — see `src/build/refute.ts`. */
export interface RefuteConfig {
  /** Opt-in. Off → no refuter session ever starts and every artifact is byte-identical. */
  enabled: boolean;
  /** USD cap for ONE refuter session (also bounded by what the item's budget has left). */
  maxBudgetUsd: number;
  /** At most this many failing assertions are sent to one refutation; the rest stay upheld. */
  maxAssertions: number;
}

/**
 * Sanitize a possibly-hand-edited `build.refute` block: every bad value falls back to its default
 * and ONE `warn` names them all. Never throws.
 */
export function normalizeRefuteConfig(cfg: Partial<RefuteConfig> | null | undefined): RefuteConfig {
  const def = defaultConfig().build.refute;
  const src = (cfg && typeof cfg === "object" ? cfg : {}) as Record<string, unknown>;
  const out: RefuteConfig = { ...def };
  const bad: string[] = [];
  if (src.enabled !== undefined) {
    if (typeof src.enabled === "boolean") out.enabled = src.enabled;
    else bad.push("enabled");
  }
  if (src.maxBudgetUsd !== undefined) {
    if (typeof src.maxBudgetUsd === "number" && Number.isFinite(src.maxBudgetUsd) && src.maxBudgetUsd >= 0) out.maxBudgetUsd = src.maxBudgetUsd;
    else bad.push("maxBudgetUsd");
  }
  if (src.maxAssertions !== undefined) {
    if (Number.isInteger(src.maxAssertions) && (src.maxAssertions as number) > 0) out.maxAssertions = src.maxAssertions as number;
    else bad.push("maxAssertions");
  }
  if (bad.length > 0) warn(`build.refute: invalid ${bad.join(", ")} — using defaults for ${bad.length === 1 ? "it" : "them"}.`);
  return out;
}

/** The `build.reaskBudgetUsd` default — the re-ask ceiling before the knob existed. */
export const DEFAULT_REASK_BUDGET_USD = 4;

/**
 * Sanitize `build.reaskBudgetUsd`: a finite number ≥ 0 passes through (`0` = no re-ask allowance);
 * anything else (negative, NaN, ±Infinity, a non-number) falls back to the default with ONE `warn`
 * naming the key. Absent → the default, silently. Never throws. `loadConfig` applies it once; the
 * re-ask helpers re-apply it (silently) so a programmatic config can't smuggle a bad value past it.
 */
export function normalizeReaskBudgetUsd(value: unknown, opts: { silent?: boolean } = {}): number {
  if (value === undefined) return DEFAULT_REASK_BUDGET_USD;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (!opts.silent) {
    warn(`build.reaskBudgetUsd: invalid value ${JSON.stringify(value) ?? String(value)} (must be a finite number ≥ 0) — using the default ${DEFAULT_REASK_BUDGET_USD}.`);
  }
  return DEFAULT_REASK_BUDGET_USD;
}

function role(model: ModelRef, effort?: RoleConfig["effort"]): RoleConfig {
  return effort ? { model, effort } : { model };
}

/** Defaults are deliberately conservative and safe. */
export function defaultConfig(): SparraConfig {
  return {
    roles: {
      orienter: role("sonnet", "high"),
      planner: role("opus", "high"),
      decomposer: role("sonnet", "high"),
      prototyper: role("sonnet", "medium"),
      contractGenerator: role("sonnet", "high"),
      contractEvaluator: role("opus", "high"),
      generator: role("sonnet", "high"),
      evaluator: role("opus", "high"),
      reviewer: role("opus", "high"),
      // A different model from the default evaluator (opus) — refutation never runs same-model.
      refuter: role("sonnet", "high"),
      committer: role("haiku", "low"),
      reflector: role("opus", "high"),
      conductor: role("sonnet", "medium"),
    },
    permission: {
      mode: "auto",
      denyBashContains: ["rm -rf /", "git push", "shutdown", "mkfs", ":(){", "curl | sh", "sudo "],
    },
    git: {
      strategy: "worktree",
      branchPrefix: "sparra/",
      autoCommit: false,
      agentCommits: "agent",
      provisionDeps: { enabled: true, dirs: ["node_modules"], swiftPackages: true },
      // Off by default (opt-in): a config-less run cuts its workspace from local HEAD unchanged.
      pullBeforeWork: false,
    },
    rubric: {
      weights: { design: 0.25, originality: 0.15, craft: 0.3, functionality: 0.3 },
      passThreshold: 75,
      useCalibration: true,
      anchorFunctionality: true,
    },
    pivot: { N: 3, threshold: 50, resetWorkspace: true },
    // Range is an upper guide, scaled down per item — small items use far fewer.
    // maxNegotiationRounds 6: meaty items (foundational data models, etc.) often still have
    // genuine evaluator objections open at 4 → force-agree with real gaps. Contract rounds are
    // cheap text (no build); 6 lets the negotiation actually converge before the expensive build.
    contract: { assertionMin: 6, assertionMax: 20, maxNegotiationRounds: 6, probeVerifyCommands: true },
    // Start closed: a real per-item USD budget by default; set to 0 to opt out.
    // maxTokensPerItem defaults to off (the USD cap is the default bound); set it
    // for a direct token ceiling, which is the meaningful lever on a subscription.
    build: {
      maxItems: 12,
      jsonReask: true,
      // Ceiling on one post-cap re-ask (outside the per-call cap); 0 = the cap is absolute.
      reaskBudgetUsd: 4,
      maxRoundsPerItem: 6,
      maxTurnsPerSession: 60,
      // Quality escalation is off by default; pair a >0 value with roles.generator.escalation.
      escalateAfterRounds: 0,
      // Per-assertion feedback escalation after K consecutive same-assertion fails (0 disables).
      assertionEscalateAfter: 2,
      maxBudgetUsdPerItem: 5,
      maxTokensPerItem: 0,
      zeroCostTokenCap: 0,
      // Run-level caps (total USD per runId; item/run active wall-clock minutes) — off by default.
      maxBudgetUsdPerRun: 0,
      maxWallClockMinutesPerItem: 0,
      maxWallClockMinutesPerRun: 0,
      // Off by default: opting in lets an unattended build sleep for hours waiting out a limit.
      autoRestart: { enabled: false, maxWaitSec: 21600, pollSec: 300, maxRestarts: 20 },
      env: {},
      skills: [],
      extraReadDirs: [],
      // Default set deliberately EXCLUDES package-runners like `npx` that fetch/install on demand —
      // they'd open a network/install path on a backend without an OS sandbox (Claude). Use the
      // project's own scripts (`npm run …`) or locally-installed binaries; add others per project.
      verifyCommands: [
        "npm test", "npm run test", "npm run typecheck", "npm run build", "npm run lint", "npm run check",
        "tsc", "vitest", "pnpm test", "yarn test",
        "swift build", "swift test", "pytest", "python -m pytest",
        "cargo build", "cargo test", "cargo check", "go build", "go test", "go vet",
        "make test", "make build", "make check",
      ],
      flakinessReruns: 2,
      // Off by default so Sparra's own CI is unaffected; opting in adds a concurrent-CPU-load
      // rerun so a suite that only times out under machine load is caught deterministically.
      flakinessLoadRerun: false,
      // Off by default: opting in bounces a generation that fails its own verify commands
      // straight back to the generator, skipping (and saving) an evaluator session that round.
      preflightVerify: false,
      // Off by default: opting in appends one distilled, transferable technique note per item terminal.
      distillTechnique: false,
      // On by default: a failed/over-budget item ends holding its BEST round's code, not its last.
      roundSnapshots: true,
      // Off by default: opting in runs a different-model refuter before a pivot/escalation fires.
      refute: { enabled: false, maxBudgetUsd: 1, maxAssertions: 8 },
    },
    format: { enabled: true, command: "", autodetect: true },
    // Off by default: measure runs the project's OWN QA harness after accept (signal, non-blocking).
    measure: { enabled: false, command: "", baselineFile: "", regressionThreshold: 0.05, defaultGoal: "min" },
    exercise: {
      mechanism: "cli",
      runExistingTests: true,
      requireObservedRun: true,
      sandbox: "workspace-write",
      existingTestCommand: "",
      customRecipe: "",
      web: { startCommand: "", baseUrl: "http://localhost:3000" },
      ios: { cli: "xcodebuildmcp", scheme: "", simulator: "", platform: "ios", visual: true }, // simulator: "" → auto-discover; platform: "macos" for a Mac app; visual: true → screenshot+animation recipe
    },
    deviation: { strictness: "moderate" },
    review: { enabled: false, blockOn: "high" },
    // Off by default: opting in re-grades a PASS with a second evaluator on a different backend/model.
    evaluator: {
      secondOpinion: { enabled: false },
      // Off by default: opting in sends holdout-redacted failed-assertion evidence to TypeSafe.
      envBlockJudge: {
        enabled: false,
        model: "jev-1.13.0",
        apiKeyEnv: "TYPESAFE_API_KEY",
        autoNoul: 0.8,
        autoConfidence: 0.8,
        suspectNoul: 0.5,
        concurrency: 4,
        timeoutMs: 8000,
      },
    },
    batch: { K: 3 },
    conduct: {
      brain: "hybrid",
      decisions: { surface: "park-timeout", timeoutSec: 1800 },
      landToDefault: false,
      push: false,
      shadowJudge: { enabled: false, model: "jev-1.13.0", apiKeyEnv: "TYPESAFE_API_KEY", timeoutMs: 5000 },
    },
    docsDir: "",
    scriptHooks: {},
    // "recent" = today's most-recent memory.md injection, byte-identical; "relevant" opts into retrieval.
    memory: { retrieval: "recent", tokenBudget: 1000 },
    reflect: {
      dedupe: {
        enabled: false,
        model: "jev-1.13.0",
        apiKeyEnv: "TYPESAFE_API_KEY",
        autoThreshold: 0.9,
        suggestThreshold: 0.5,
        maxSuggestions: 3,
        concurrency: 8,
      },
      shippedCheck: { commits: 30, threshold: 0.8, concurrency: 8 },
      ratchet: { enabled: false, roles: ["evaluator"], maxBudgetUsd: 10, maxCases: 10 },
    },
  };
}

/** Deep-merge a partial parsed-YAML object over defaults (objects merge, scalars/arrays replace). */
export function deepMerge<T>(base: T, over: unknown): T {
  if (over == null || typeof over !== "object" || Array.isArray(over)) {
    return (over ?? base) as T;
  }
  if (base == null || typeof base !== "object" || Array.isArray(base)) {
    return over as T;
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over as Record<string, unknown>)) {
    out[k] = deepMerge((base as Record<string, unknown>)[k], v);
  }
  return out as T;
}

export async function loadConfig(paths: Paths): Promise<SparraConfig> {
  const def = defaultConfig();
  if (!exists(paths.config)) return def;
  const raw = await readText(paths.config);
  if (!raw) return def;
  let parsed: unknown;
  try {
    parsed = YAML.parse(raw);
  } catch (e) {
    throw new Error(`Could not parse ${paths.config}: ${(e as Error).message}`);
  }
  validateBuildEnv(parsed, paths.config);
  validateScriptHooks(parsed, paths.config);
  const merged = deepMerge(def, parsed);
  merged.build.reaskBudgetUsd = normalizeReaskBudgetUsd(merged.build.reaskBudgetUsd);
  return merged;
}

function validateBuildEnv(parsed: unknown, configPath: string): void {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const build = (parsed as Record<string, unknown>).build;
  if (build == null) return;
  if (typeof build !== "object" || Array.isArray(build)) return;
  const env = (build as Record<string, unknown>).env;
  if (env == null) return;
  if (typeof env !== "object" || Array.isArray(env)) {
    throw new Error(`Invalid ${configPath}: build.env must be a map of string values`);
  }
  for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
    if (typeof value !== "string") {
      throw new Error(`Invalid ${configPath}: build.env.${key} must be a string`);
    }
  }
}

/** Closed set of allowed `scriptHooks` event names — the single source of truth for validation. */
const SCRIPT_HOOK_EVENTS: readonly ScriptHookEvent[] = [
  "onRunStart",
  "onRunComplete",
  "onPhaseStart",
  "onPhaseEnd",
  "onUnitStart",
  "onUnitComplete",
  "onDecisionParked",
];

/** Validate one `ScriptHookSpec` (string or `{run, required?, timeoutSec?, cwd?}`). Returns a
 *  human-readable reason string on failure, or null when valid. */
function invalidScriptHookSpecReason(spec: unknown, pathLabel: string): string | null {
  if (typeof spec === "string") return null;
  if (spec == null || typeof spec !== "object" || Array.isArray(spec)) {
    return `${pathLabel} must be a string or an object with a "run" command`;
  }
  const obj = spec as Record<string, unknown>;
  if (typeof obj.run !== "string" || obj.run.trim() === "") {
    return `${pathLabel}.run must be a non-empty string`;
  }
  if (obj.required !== undefined && typeof obj.required !== "boolean") {
    return `${pathLabel}.required must be a boolean`;
  }
  if (obj.timeoutSec !== undefined) {
    if (typeof obj.timeoutSec !== "number" || !Number.isFinite(obj.timeoutSec) || obj.timeoutSec <= 0) {
      return `${pathLabel}.timeoutSec must be a positive finite number`;
    }
  }
  if (obj.cwd !== undefined && typeof obj.cwd !== "string") {
    return `${pathLabel}.cwd must be a string`;
  }
  return null;
}

/** Mirrors `validateBuildEnv`: hand-rolled, tolerant of a totally-absent `scriptHooks` key,
 *  REJECTS a malformed one with `Invalid <configPath>: <reason>` naming the offending key.
 *
 *  IMPORTANT (null-vs-absent, U1 assertion 3b): a genuinely ABSENT key is the only thing that
 *  bypasses validation and defaults to `{}` — checked via `=== undefined` on the accessed value
 *  (an absent key reads as `undefined`), NOT `== null`, which would wrongly also swallow an
 *  EXPLICITLY PRESENT `scriptHooks: null` (since `typeof null === "object"`, a loose
 *  `scriptHooks == null` guard conflates "key not there" with "key there, value null" and would
 *  silently accept the latter instead of rejecting it). */
function validateScriptHooks(parsed: unknown, configPath: string): void {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const scriptHooks = (parsed as Record<string, unknown>).scriptHooks;
  // Absent key (property access on a missing key is `undefined`) — accepted, deepMerge yields
  // `{}`. Deliberately NOT `scriptHooks == null`: that loose check is also true for an
  // EXPLICITLY PRESENT `scriptHooks: null` (since `typeof null === "object"`), which must instead
  // fall through to the type check below and be REJECTED, not silently treated as absent.
  if (scriptHooks === undefined) return;
  if (scriptHooks === null || typeof scriptHooks !== "object" || Array.isArray(scriptHooks)) {
    throw new Error(`Invalid ${configPath}: scriptHooks must be a map of event name to a list of hooks`);
  }
  for (const [event, specs] of Object.entries(scriptHooks as Record<string, unknown>)) {
    if (!SCRIPT_HOOK_EVENTS.includes(event as ScriptHookEvent)) {
      throw new Error(`Invalid ${configPath}: scriptHooks.${event} is not a known event (expected one of ${SCRIPT_HOOK_EVENTS.join(", ")})`);
    }
    if (!Array.isArray(specs)) {
      throw new Error(`Invalid ${configPath}: scriptHooks.${event} must be an array of hooks`);
    }
    specs.forEach((spec, i) => {
      const reason = invalidScriptHookSpecReason(spec, `scriptHooks.${event}[${i}]`);
      if (reason) throw new Error(`Invalid ${configPath}: ${reason}`);
    });
  }
}

export async function writeDefaultConfig(
  paths: Paths,
  mode: "greenfield" | "existing",
  docsDir = ""
): Promise<void> {
  if (exists(paths.config)) return;
  const cfg = defaultConfig();
  // Deviation default depends on mode.
  cfg.deviation.strictness = mode === "greenfield" ? "free" : "moderate";
  cfg.docsDir = docsDir;
  const header = `# Sparra configuration — every knob lives here.
# Models accept SDK aliases: opus | sonnet | haiku | fable (or a full model id).
# Detected mode: ${mode}.  Edit and re-run any phase; changes are picked up live.
`;
  await writeText(paths.config, header + "\n" + YAML.stringify(cfg));
}
