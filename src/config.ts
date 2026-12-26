import { isDeepStrictEqual } from "node:util";
import YAML from "yaml";
import { readText, writeText, exists } from "./util/io.ts";
import type { Paths } from "./paths.ts";
import { warn } from "./util/log.ts";
import { deniedBuildEnvKeyReason } from "./build/env.ts";
import { DEFAULT_SIMULATOR_ENV, SIMULATOR_UDID_ENV, simulatorEntryProblem, TOUCHSTONE_WAIT_DEVICE_ENV } from "./build/simulatorPool.ts";
import { TOUCHSTONE_LEASE_ENV, TOUCHSTONE_SETTINGS } from "./build/touchstoneLease.ts";
import { deriveVerifyCommands, detectIosCli, type DerivedVerifyCommand } from "./detect.ts";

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
   * this (they are always read-only). "danger-full-access" is honored ONLY when the writer's own
   * workspace is a separate git worktree (the build worktree, or a role-run's linked/unit worktree);
   * otherwise (in-place, main checkout, greenfield-no-git, a stale `build.branch`) it is downgraded
   * to "workspace-write" with a loud warning (the worktree is the only safety boundary).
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

export const EXERCISE_MECHANISMS = ["cli", "web", "ios", "computer-use", "custom"] as const;
export type ExerciseMechanism = (typeof EXERCISE_MECHANISMS)[number];

/** Validate a per-call `exerciseMechanism` / `--exercise-mechanism` value. THROWS on anything else
 *  (a bare flag, an unknown name), so a bad value fails before any backend call. */
export function parseExerciseMechanism(raw: unknown, label = "exerciseMechanism"): ExerciseMechanism {
  if (typeof raw === "string" && (EXERCISE_MECHANISMS as readonly string[]).includes(raw)) return raw as ExerciseMechanism;
  throw new Error(`${label} must be one of: ${EXERCISE_MECHANISMS.join(", ")} (got ${JSON.stringify(raw)})`);
}

/** HOW the evaluator obtains its evidence (`evaluator.mode`); `auto` resolves per attempt
 *  (`resolveEvaluatorMode`, `src/build/evaluatorMode.ts`). The mode never changes what "done" means. */
export const EVALUATOR_MODES = ["inspect", "evidence", "exercise", "auto"] as const;
export type EvaluatorMode = (typeof EVALUATOR_MODES)[number];

/** Validate `evaluator.mode` / a per-call `evaluatorMode` / `--evaluator-mode` value. THROWS on anything
 *  else (a bare flag, null, "", an unknown name), so a bad value fails before any backend call. */
export function parseEvaluatorMode(raw: unknown, label = "evaluatorMode"): EvaluatorMode {
  if (typeof raw === "string" && (EVALUATOR_MODES as readonly string[]).includes(raw)) return raw as EvaluatorMode;
  throw new Error(`${label} must be one of: ${EVALUATOR_MODES.join(", ")} (got ${JSON.stringify(raw)})`);
}

export type DeviationStrictness = "strict" | "moderate" | "free";
export type GitStrategy = "worktree" | "branch" | "inplace";
export type PermissionPreset = "auto" | "acceptEdits" | "plan" | "safe-auto" | "default" | "bypass";

/**
 * Harness lifecycle points a user script may hook. NOT to be confused with `src/sdk/hooks.ts`,
 * the unrelated Claude Agent SDK per-tool-call permission decider — different concept, kept
 * under the distinct `scriptHooks` name to avoid colliding with it. (The run/unit/decision events
 * fired only from the removed `sparra conduct`; they are {@link REMOVED_CONFIG_KEYS} now.)
 */
export type ScriptHookEvent = "onPhaseStart" | "onPhaseEnd";

/**
 * One hook: either a bare command string (argv-tokenized on whitespace, no shell), or an object
 * with the same `run` command plus optional gating/timeout/cwd overrides.
 */
export type ScriptHookSpec =
  | string
  | {
      /** The command; argv-tokenized on whitespace, no shell. */
      run: string;
      /** Only meaningful on the "before" event (onPhaseStart): a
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
    /** Authors the conventional commit(s) for an accepted item (when `git.agentCommits`).
     *  A small, well-bounded task — defaults to a cheap model. Read-only: it emits a commit
     *  PLAN; the harness executes it. */
    committer: RoleConfig;
    reflector: RoleConfig;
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
     *   enabled → default true; set false to skip the dep-dir COPY (e.g. you copy deps yourself).
     *             It gates the copy only — submodule init is the separate `submodules` knob below.
     *   dirs    → which top-level dirs to copy; default ["node_modules"].
     */
    provisionDeps: {
      enabled: boolean;
      dirs: string[];
      /**
       * Initialize git submodules in the worktree (a bare `git worktree add` leaves every submodule
       * folder EMPTY) at the commits the superproject pins, recursively — offline first, cloning
       * from the source checkout's own module repos, falling back to a normal fetch only when the
       * pinned commit isn't available locally. Acts only on a tree with a `.gitmodules`. INDEPENDENT
       * of `enabled`: turning the dep copy off still initializes submodules. Default true.
       */
      submodules: boolean;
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
  };

  pivot: {
    /** Discard & restart an item from scratch if it stays below `PIVOT_THRESHOLD`
     *  (src/build/pivot.ts) on the SAME criterion for `N` consecutive rounds (GAN-style). */
    N: number;
  };

  contract: {
    /** Max gen↔eval ping-pong rounds before forcing convergence. */
    maxNegotiationRounds: number;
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
     * replace inherited env whenever env is provided. Security-relevant keys (PATH, NODE_OPTIONS,
     * LD_/DYLD_/GIT_/…, *_API_KEY/*_TOKEN, proxies) are rejected at load (`deniedBuildEnvKeyReason`).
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
     * an unattended build survive a subscription window closing. Off by default (opt-in; an
     * unattended build can then sleep for hours). The wait bounds are fixed constants in
     * src/build/autoRestart.ts: one wait ≤ 6h, a 300s recheck, 20 wait cycles per run.
     */
    autoRestart: {
      enabled: boolean;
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
     * Per-command timeout (seconds, positive integer; default 300) for every harness run of a
     * verify command: the contract verify-probe, the flakiness rerun gate (and its load pass),
     * the evidence bundle, the verified baseline and `measure`. Raise it for slow suites
     * (Swift/Xcode). A run killed at this bound is reported as a TIMEOUT ("timed out after Ns"),
     * never as a failing exit. One knob, not per-command: `verifyCommands` stays a `string[]` of
     * allowlist prefixes (trust hash, init derivation, executor opt-in all consume it as such).
     */
    verifyTimeoutSeconds: number;
    /**
     * Run-level idle limit (minutes, non-negative integer; default 30; 0 disables): an autonomous
     * role session that delivers NO backend event (init, text, tool call, result) for this long is
     * aborted and returns `ok: false` with an `idleTimeout` marker. That is an infrastructure outcome
     * — never a verdict, a generator fault or a usage limit. A running tool call can legitimately be
     * silent for a whole verify command, so the effective limit is floored at
     * `verifyTimeoutSeconds + 60s` (see `idleTimeoutMs`). Interactive planning is never watched.
     */
    idleTimeoutMinutes: number;
    /**
     * Concurrent-LOAD flakiness rerun (no model). After a PASSING verdict the flakiness rerun gate
     * re-runs the contract's verify commands `FLAKINESS_RERUNS` (2, src/phases/build.ts) times;
     * when this is on, the gate ADDS ≥1 further pass of each verify command executed while a
     * bounded, self-terminating background CPU-load process runs concurrently — it does NOT
     * replace or drop the quiet-determinism reruns. This deterministically surfaces a suite that
     * only times out under machine load (e.g. a test that fires a live network/SDK call, visible
     * only as a load-dependent hang): a command that fails/times out under load is classified
     * flaky/failing exactly as a mixed/nonzero quiet rerun. Off → a NO-OP (no load process is
     * spawned). Off by default so Sparra's own CI is unaffected; projects with load-sensitive
     * gates opt in. See docs/build-loop.md.
     */
    flakinessLoadRerun: boolean;
    /**
     * Run gates one at a time on this machine. When on, every gate the RUNNER runs for a grade (the
     * evidence bundle's commands + reruns, the verified baseline, the flakiness rerun gate) holds one
     * user-level, machine-wide slot while that one command runs (src/build/gateSlot.ts). The wait is
     * bounded and never counts toward the gate's timeout. Commands a model runs in its own session are
     * not covered. Off by default → nothing is created, read or waited for. See docs/configuration.md.
     */
    serialGates: boolean;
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
     * (e.g. "prettier --write {file}"). Empty → auto-detect the formatter by file type
     * (existing repos also read CODEBASE_MAP.md, e.g. swiftformat/swiftlint for iOS).
     */
    command: string;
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
     *   simulators  the simulator POOL (names or UDIDs, default []): each generator/evaluator run
     *             reserves one for its whole life so parallel runs never share a device
     *             (src/build/simulatorPool.ts). Empty → no pool, behavior unchanged.
     *   simulatorEnv the variable the reserved simulator's NAME is handed over in (default
     *             "SIMULATOR"; the UDID always goes in SIMULATOR_UDID). Command-bearing (trust).
     *   touchstone "auto" (default): when Touchstone (>= 2026.52.6) is installed, a reservation also
     *             boots a shut-down simulator through it and holds an exclusive Touchstone lease,
     *             handed over in TOUCHSTONE_LEASE (src/build/touchstoneLease.ts). "off" → the pool
     *             alone. Never a path or command; not command-bearing.
     * iOS (Simulator) guidance always carries the visual-verification recipe (src/sdk/exercise.ts).
     */
    ios: { cli: string; scheme: string; simulator: string; platform: "ios" | "macos"; simulators?: string[]; simulatorEnv?: string; touchstone?: "auto" | "off" };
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
    /**
     * HOW the evaluator obtains its evidence: `exercise` (it runs the gates itself — the classic
     * path), `evidence` (the harness runs the contract's verify commands, a failing gate once more, and injects the
     * `[HARNESS EVIDENCE]` bundle; the judge doesn't re-run them), `inspect` (read-only: no execution,
     * runtime-only assertions go un-run) or `auto` (default: `exercise` on a backend hosting the
     * in-process exercise MCP, for a web/ios/computer-use mechanism, or when there is nothing for the
     * harness to run; else `evidence`) — except that an OS-sandboxed judge (Codex) on a Swift/Xcode
     * project without `exercise.sandbox: danger-full-access` gets `evidence` whenever there are
     * commands to run (its sandbox can't build SwiftPM/Xcode). Not command-bearing.
     */
    mode: EvaluatorMode;
    /**
     * The largest share of a verdict's assertions that may be un-run (`unrunAssertionIds`) and still
     * be graded, in [0, 1] (default 0.5). ABOVE it the verdict can't be `pass`: the harness forces
     * `fail` with an `ungraded: N/M assertions un-run (> P%)` reason, and the build loop treats the
     * round as inconclusive (environment, not the artifact), like an all-un-run one. `1` keeps only
     * the all-un-run rule. `inspect` is exempt from it (all-un-run still applies). Not command-bearing.
     */
    maxUnrunFraction: number;
    /**
     * Point the evaluator's home-directory env (`HOME`, `CFFIXED_USER_HOME` on macOS,
     * `CLAUDE_CONFIG_DIR`, `XDG_{CONFIG,DATA,CACHE,STATE}_HOME`) into its throwaway session scratch, for
     * the runner's evidence gates and exercise tool always, and for the session itself on Codex
     * (Claude/agy: gates only, reported). Default `false`; a per-run `scratchHome` wins. See
     * `src/build/scratchHome.ts`. Not command-bearing: it only redirects env values of commands that
     * already run.
     */
    scratchHome: boolean;
    /**
     * Paths watched around every evaluator run (evidence gates included) by a bounded metadata
     * snapshot; a change is reported in the verdict file and envelope, never reverted and never
     * flips the verdict. `~` is the real home. Per-run `guardPaths` are added. Default `[]`. See
     * `src/build/guardPaths.ts`. Not command-bearing: it runs no command, only `lstat`/`readdir`.
     */
    guardPaths: string[];
  };

  batch: { K: number };

  /**
   * Subfolder (relative to the project root) for the human-facing docs Sparra
   * manages — PLAN.md, CODEBASE_MAP.md, CHANGELOG.md, HOLDOUT.md. "" keeps them
   * at the root (default); e.g. "docs" puts them under docs/. Set at
   * `sparra init --docs <dir>`. (.sparra/ machinery is unaffected.)
   */
  docsDir: string;

  /**
   * User-configurable external scripts run at phase boundaries (`onPhaseStart`/`onPhaseEnd`). Opt-in default `{}` — an absent/empty
   * `scriptHooks` key is a strict no-op (config-less behavior unchanged). See
   * `src/scriptHooks.ts` (`runScriptHooks`) and docs/configuration.md.
   */
  scriptHooks: ScriptHooks;

  /** Cross-run memory retrieval (`src/memory.ts`). */
  memory: MemoryConfig;

  /** Per-session `sprj-*` scratch lifecycle (`src/util/scratch.ts`). */
  scratch: {
    /** Keep each session's scratch folder after it ends (debugging). Default false; the
     *  `SPARRA_KEEP_SCRATCH=1` env var does the same. */
    keep: boolean;
  };

  /** Disk-space preflight before a sandboxed role session launches. 0 disables a check. */
  disk: {
    /** Warn when free space (GB) on the temp or workspace volume is below this. Default 50. */
    warnFreeGb: number;
    /** Refuse to launch below this many free GB. Default 10. */
    minFreeGb: number;
  };
}

/** `memory` — how the roles' PRIOR LEARNINGS are retrieved (see `src/memory.ts`). */
export interface MemoryConfig {
  /**
   * `"recent"` (default): inject the most recent memory.md text — byte-identical to before.
   * `"relevant"`: rank `.sparra/memory.jsonl` records by path overlap with the item's
   * `relevantPaths` (then same item, then recency), drop superseded ones, fill to
   * `RELEVANT_TOKEN_BUDGET` (src/memory.ts).
   */
  retrieval: "recent" | "relevant";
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
  if (bad.length > 0) warn(`memory: invalid ${bad.join(", ")} — using defaults for ${bad.length === 1 ? "it" : "them"}.`);
  return out;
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
      committer: role("haiku", "low"),
      reflector: role("opus", "high"),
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
      provisionDeps: { enabled: true, dirs: ["node_modules"], submodules: true, swiftPackages: true },
      // Off by default (opt-in): a config-less run cuts its workspace from local HEAD unchanged.
      pullBeforeWork: false,
    },
    rubric: {
      weights: { design: 0.25, originality: 0.15, craft: 0.3, functionality: 0.3 },
      passThreshold: 75,
    },
    pivot: { N: 3 },
    // maxNegotiationRounds 6: meaty items (foundational data models, etc.) often still have
    // genuine evaluator objections open at 4 → force-agree with real gaps. Contract rounds are
    // cheap text (no build); 6 lets the negotiation actually converge before the expensive build.
    contract: { maxNegotiationRounds: 6 },
    // Start closed: a real per-item USD budget by default; set to 0 to opt out.
    // maxTokensPerItem defaults to off (the USD cap is the default bound); set it
    // for a direct token ceiling, which is the meaningful lever on a subscription.
    build: {
      maxItems: 12,
      jsonReask: true,
      maxRoundsPerItem: 6,
      maxTurnsPerSession: 60,
      // Quality escalation is off by default; pair a >0 value with roles.generator.escalation.
      escalateAfterRounds: 0,
      maxBudgetUsdPerItem: 5,
      maxTokensPerItem: 0,
      // Run-level caps (total USD per runId; item/run active wall-clock minutes) — off by default.
      maxBudgetUsdPerRun: 0,
      maxWallClockMinutesPerItem: 0,
      maxWallClockMinutesPerRun: 0,
      // Off by default: opting in lets an unattended build sleep for hours waiting out a limit.
      autoRestart: { enabled: false },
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
      // 5 minutes — EXEC_TIMEOUT_MS (src/build/exec.ts); slow suites raise it.
      verifyTimeoutSeconds: 300,
      // 30 minutes of total backend silence — well past a default 300 s verify; see idleTimeoutMs.
      idleTimeoutMinutes: 30,
      // Off by default so Sparra's own CI is unaffected; opting in adds a concurrent-CPU-load
      // rerun so a suite that only times out under machine load is caught deterministically.
      flakinessLoadRerun: false,
      // Off by default: opting in serializes the runner's gates across role-runs on this machine.
      serialGates: false,
      // Off by default: opting in appends one distilled, transferable technique note per item terminal.
      distillTechnique: false,
      // On by default: a failed/over-budget item ends holding its BEST round's code, not its last.
      roundSnapshots: true,
    },
    format: { enabled: true, command: "" },
    // Off by default: measure runs the project's OWN QA harness after accept (signal, non-blocking).
    measure: { enabled: false, command: "", baselineFile: "", regressionThreshold: 0.05, defaultGoal: "min" },
    exercise: {
      mechanism: "cli",
      runExistingTests: true,
      sandbox: "workspace-write",
      existingTestCommand: "",
      customRecipe: "",
      web: { startCommand: "", baseUrl: "http://localhost:3000" },
      // simulator: "" → auto-discover; platform: "macos" for a Mac app; simulators: [] → no pool
      ios: { cli: "xcodebuildmcp", scheme: "", simulator: "", platform: "ios", simulators: [], simulatorEnv: DEFAULT_SIMULATOR_ENV, touchstone: "auto" },
    },
    deviation: { strictness: "moderate" },
    review: { enabled: false, blockOn: "high" },
    // Off by default: opting in re-grades a PASS with a second evaluator on a different backend/model.
    evaluator: {
      secondOpinion: { enabled: false },
      mode: "auto",
      maxUnrunFraction: 0.5,
      // Off by default: a scratch home changes what the judge's tools see (npm cache, git identity…).
      scratchHome: false,
      guardPaths: [],
    },
    batch: { K: 3 },
    docsDir: "",
    scriptHooks: {},
    // "recent" = today's most-recent memory.md injection, byte-identical; "relevant" opts into retrieval.
    memory: { retrieval: "recent" },
    scratch: { keep: false },
    disk: { warnFreeGb: 50, minFreeGb: 10 },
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

/** Load + validate the config WITHOUT the trust gate — real-work callers use `loadCtx`/`loadCtxForRole`. */
export async function loadConfig(paths: Paths): Promise<SparraConfig> {
  return configFromParsed(await readConfigSource(paths), paths.config);
}

/**
 * The parsed `.sparra/config.yaml` exactly as written (no defaults merged), or `undefined` when the
 * file is absent/empty. Read ONCE by the trust-gated loaders (`src/context.ts`) so the bytes that
 * are trust-checked (`src/trust.ts`) are the bytes that get merged — no check/use race.
 */
export async function readConfigSource(paths: Paths): Promise<unknown> {
  if (!exists(paths.config)) return undefined;
  const raw = await readText(paths.config);
  if (!raw) return undefined;
  try {
    return YAML.parse(raw) ?? undefined;
  } catch (e) {
    throw new Error(`Could not parse ${paths.config}: ${(e as Error).message}`);
  }
}

/** Validate a parsed config file (see `readConfigSource`) and merge it over the defaults. */
export function configFromParsed(parsed: unknown, configPath: string): SparraConfig {
  const def = defaultConfig();
  if (parsed === undefined) return def;
  // Removed keys are dropped FIRST, so a removed scriptHooks event is warned about, not rejected as
  // unknown. The trust hash (`src/trust.ts`) is computed over `parsed` as written, never this copy.
  const current = withoutRemovedConfig(parsed, configPath);
  validateBuildEnv(current, configPath);
  validateScriptHooks(current, configPath);
  validateEvaluatorModeKnob(current);
  validateMaxUnrunFractionKnob(current, configPath);
  validateEvaluatorHomeKnobs(current, configPath);
  validateSerialGatesKnob(current, configPath);
  validateVerifyTimeoutKnob(current, configPath);
  validateIdleTimeoutKnob(current, configPath);
  validateSimulatorPoolKnobs(current, configPath);
  return deepMerge(def, current);
}

/**
 * `exercise.ios.simulators` / `exercise.ios.simulatorEnv`, checked on the raw value. Pool entries
 * reach a Makefile's shell, so each must match the conservative entry charset (no quotes, `$`,
 * backticks, `;`, `,` or newlines). The name variable must be a plain identifier that `build.env`
 * could set (the one denylist, `deniedBuildEnvKeyReason`) and not one of the fixed hand-over keys.
 * `exercise.ios.touchstone` is `auto` or `off` only.
 */
function validateSimulatorPoolKnobs(parsed: unknown, configPath: string): void {
  if (!isMap(parsed) || !isMap(parsed.exercise) || !isMap(parsed.exercise.ios)) return;
  const ios = parsed.exercise.ios;
  if ("simulators" in ios) {
    const v = ios.simulators;
    if (!Array.isArray(v)) {
      throw new Error(`${configPath}: exercise.ios.simulators must be a list of simulator names or UDIDs, got ${JSON.stringify(v ?? null)}`);
    }
    v.forEach((entry, i) => {
      const problem = simulatorEntryProblem(entry);
      if (problem) throw new Error(`${configPath}: exercise.ios.simulators[${i}] ${JSON.stringify(entry)} ${problem}`);
    });
  }
  if ("simulatorEnv" in ios) {
    const key = ios.simulatorEnv;
    if (typeof key !== "string" || key === "") {
      throw new Error(`${configPath}: exercise.ios.simulatorEnv must be a non-empty environment variable name, got ${JSON.stringify(key ?? null)}`);
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`${configPath}: exercise.ios.simulatorEnv ${JSON.stringify(key)} must be a plain identifier (letters, digits, '_')`);
    }
    const denied = deniedBuildEnvKeyReason(key);
    if (denied) throw new Error(`${configPath}: exercise.ios.simulatorEnv ${key} ${denied} — it cannot carry the simulator name`);
    const fixed = [SIMULATOR_UDID_ENV, TOUCHSTONE_WAIT_DEVICE_ENV, TOUCHSTONE_LEASE_ENV].find((k) => k === key.toUpperCase());
    if (fixed) throw new Error(`${configPath}: exercise.ios.simulatorEnv must not be ${fixed} — Sparra sets that variable itself`);
  }
  if ("touchstone" in ios && !(TOUCHSTONE_SETTINGS as readonly unknown[]).includes(ios.touchstone)) {
    throw new Error(
      `${configPath}: exercise.ios.touchstone must be "auto" or "off", got ${JSON.stringify(ios.touchstone ?? null)} — ` +
        `never a path or command (Sparra finds Touchstone itself)`
    );
  }
}

/** `build.idleTimeoutMinutes`, when written, must be a non-negative integer (0 disables). */
function validateIdleTimeoutKnob(parsed: unknown, configPath: string): void {
  if (!isMap(parsed) || !isMap(parsed.build) || !("idleTimeoutMinutes" in parsed.build)) return;
  const v = parsed.build.idleTimeoutMinutes;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
    throw new Error(`${configPath}: build.idleTimeoutMinutes must be a non-negative integer (minutes; 0 disables), got ${JSON.stringify(v)}`);
  }
}

/** Headroom above `verifyTimeoutSeconds` the idle limit always keeps (one quiet verify + margin). */
export const IDLE_VERIFY_HEADROOM_MS = 60_000;

/**
 * The ONE derivation of a session's idle limit (`AgentRequest.idleTimeoutMs`) from config, used by
 * every autonomous `runSession` caller. `0` = disabled (knob 0). Otherwise the knob in ms, floored at
 * `verifyTimeoutSeconds + 60s`: a role running a verify command sees no backend event until the
 * command returns, so a limit below the verify bound would stop a healthy session.
 */
export function idleTimeoutMs(build: { idleTimeoutMinutes?: number; verifyTimeoutSeconds?: number } | undefined): number {
  const m = build?.idleTimeoutMinutes ?? defaultConfig().build.idleTimeoutMinutes;
  if (typeof m !== "number" || !(m > 0)) return 0;
  const verify = typeof build?.verifyTimeoutSeconds === "number" && build.verifyTimeoutSeconds > 0 ? build.verifyTimeoutSeconds : 300;
  return Math.max(m * 60_000, verify * 1000 + IDLE_VERIFY_HEADROOM_MS);
}

/** `build.verifyTimeoutSeconds`, when written, must be a positive integer — checked on the raw
 *  value so `0`/`"300"`/`null` throw instead of producing a 0ms (instant-kill) or NaN timeout. */
function validateVerifyTimeoutKnob(parsed: unknown, configPath: string): void {
  if (!isMap(parsed) || !isMap(parsed.build) || !("verifyTimeoutSeconds" in parsed.build)) return;
  const v = parsed.build.verifyTimeoutSeconds;
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
    throw new Error(`${configPath}: build.verifyTimeoutSeconds must be a positive integer (seconds), got ${JSON.stringify(v)}`);
  }
}

/** `evaluator.mode`, when written, must be a known mode — checked on the raw value, so `null`/`""`
 *  throw instead of silently falling back to the default in the merge. */
function validateEvaluatorModeKnob(parsed: unknown): void {
  if (!isMap(parsed) || !isMap(parsed.evaluator) || !("mode" in parsed.evaluator)) return;
  parseEvaluatorMode(parsed.evaluator.mode, "evaluator.mode");
}

/** `evaluator.maxUnrunFraction`, when written, must be a finite number in [0, 1] — checked on the raw
 *  value, so `null`/`"0.5"`/`.nan` throw instead of silently disabling (or always tripping) the rule. */
function validateMaxUnrunFractionKnob(parsed: unknown, configPath: string): void {
  if (!isMap(parsed) || !isMap(parsed.evaluator) || !("maxUnrunFraction" in parsed.evaluator)) return;
  const v = parsed.evaluator.maxUnrunFraction;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
    throw new Error(`${configPath}: evaluator.maxUnrunFraction must be a number in [0, 1], got ${typeof v === "number" ? String(v) : JSON.stringify(v)}`);
  }
}

/** `evaluator.scratchHome` must be a real boolean (a string `"false"` must not read as on) and
 *  `evaluator.guardPaths` a list of non-empty strings — checked on the raw value, before the merge. */
function validateEvaluatorHomeKnobs(parsed: unknown, configPath: string): void {
  if (!isMap(parsed) || !isMap(parsed.evaluator)) return;
  const ev = parsed.evaluator;
  if ("scratchHome" in ev && typeof ev.scratchHome !== "boolean") {
    throw new Error(`${configPath}: evaluator.scratchHome must be true or false, got ${JSON.stringify(ev.scratchHome)}`);
  }
  if ("guardPaths" in ev) {
    const v = ev.guardPaths;
    if (!Array.isArray(v) || v.some((p) => typeof p !== "string" || !p.trim())) {
      throw new Error(`${configPath}: evaluator.guardPaths must be a list of non-empty paths, got ${JSON.stringify(v)}`);
    }
  }
}

/** `build.serialGates` must be a real boolean, like `evaluator.scratchHome`: a string `"false"`, `1`
 *  or `null` must never read as on — checked on the raw value, before the merge. */
function validateSerialGatesKnob(parsed: unknown, configPath: string): void {
  if (!isMap(parsed) || !isMap(parsed.build) || !("serialGates" in parsed.build)) return;
  const v = parsed.build.serialGates;
  if (typeof v !== "boolean") throw new Error(`${configPath}: build.serialGates must be true or false, got ${JSON.stringify(v)}`);
}

/** A removed key, addressed by a dotted path of any depth (`build.refute`). */
export interface RemovedConfigKey {
  path: string;
  /** True for the value the old init template wrote (the user never chose it, and the feature was
   *  off): the key is then dropped SILENTLY instead of named in the warning. */
  silentIf: (value: unknown) => boolean;
}

/** A removed block the template wrote with `enabled: false`. A block turning the feature ON warns. */
const disabledBlock = (value: unknown): boolean => isMap(value) && value.enabled === false;
const equalTo = (expected: unknown) => (value: unknown): boolean => isDeepStrictEqual(value, expected);

/** A removed block with `enabled: false` and every other key it carries at the value an old init
 *  template wrote (`template`) — anything else is a value the user chose, so it warns. */
const disabledTemplateBlock = (template: Record<string, unknown>) => (value: unknown): boolean =>
  disabledBlock(value) &&
  Object.entries(value as Record<string, unknown>).every(([k, v]) => k === "enabled" || (k in template && isDeepStrictEqual(v, template[k])));
/** The TypeSafe Jev blocks (`evaluator.envBlockJudge`, `reflect.dedupe`), as `sparra init` wrote them. */
const JEV_TEMPLATE = { model: "jev-1.13.0", apiKeyEnv: "TYPESAFE_API_KEY" };

/** An empty leftover block (`conduct:` with nothing under it once its known keys are dropped). */
const emptyBlock = (value: unknown): boolean => value === null || (isMap(value) && Object.keys(value).length === 0);
/** A removed COMMAND-BEARING key: never dropped silently. */
const never = (): boolean => false;

/**
 * Config keys whose features were removed (2026-11-27; the whole `sparra conduct` section,
 * `roles.conductor`, the conduct-only `scriptHooks` events and the TypeSafe Jev blocks
 * `evaluator.envBlockJudge` + `reflect.dedupe` 2026-11-28). Existing project configs
 * still carry them, so they load and are dropped before the merge; one at its template value is
 * dropped silently, any other is named in the ONE warning. Entries apply in order, so the `conduct.*`
 * / `reflect.*` keys go first and the trailing `conduct` / `reflect` entry sees only what is left
 * (silent when nothing is). The
 * `scriptHooks.*` events ARE command-bearing, so they always warn; the trust hash (`src/trust.ts`) is
 * computed over the config as written, so dropping them here never changes it.
 */
export const REMOVED_CONFIG_KEYS: readonly RemovedConfigKey[] = [
  { path: "conduct.shadowJudge", silentIf: disabledBlock },
  // `llm` was the brain removed first (2026-11-27); both values are template-era, so both are silent.
  { path: "conduct.brain", silentIf: (v) => v === "hybrid" || v === "llm" },
  { path: "conduct.decisions", silentIf: equalTo({ surface: "park-timeout", timeoutSec: 1800 }) },
  { path: "conduct.landToDefault", silentIf: equalTo(false) },
  { path: "conduct.push", silentIf: equalTo(false) },
  { path: "conduct", silentIf: emptyBlock },
  { path: "reflect.shippedCheck", silentIf: equalTo({ commits: 30, threshold: 0.8, concurrency: 8 }) },
  { path: "reflect.ratchet", silentIf: disabledBlock },
  // Template values include the band/concurrency knobs `sparra init` wrote before simp-g1 retired them.
  {
    path: "reflect.dedupe",
    silentIf: disabledTemplateBlock({ ...JEV_TEMPLATE, autoThreshold: 0.9, suggestThreshold: 0.5, maxSuggestions: 3, concurrency: 8 }),
  },
  // `reflect` held only removed blocks; once they are dropped, an empty leftover is silent.
  { path: "reflect", silentIf: emptyBlock },
  {
    path: "evaluator.envBlockJudge",
    silentIf: disabledTemplateBlock({ ...JEV_TEMPLATE, autoNoul: 0.8, autoConfidence: 0.8, suspectNoul: 0.5, concurrency: 4, timeoutMs: 8000 }),
  },
  { path: "build.refute", silentIf: disabledBlock },
  { path: "build.preflightVerify", silentIf: equalTo(false) },
  { path: "roles.refuter", silentIf: equalTo({ model: "sonnet", effort: "high" }) },
  { path: "roles.conductor", silentIf: equalTo({ model: "sonnet", effort: "medium" }) },
  // Fired only by `sparra conduct` (`sparra build` fires none of them — only onPhaseStart/onPhaseEnd).
  { path: "scriptHooks.onRunStart", silentIf: never },
  { path: "scriptHooks.onRunComplete", silentIf: never },
  { path: "scriptHooks.onUnitStart", silentIf: never },
  { path: "scriptHooks.onUnitComplete", silentIf: never },
  { path: "scriptHooks.onDecisionParked", silentIf: never },
];

/**
 * Knobs retired into constants (2026-11-28) — internal tuning no project ever changed — each with
 * the value now fixed in code (its former default; the constant lives next to the code that uses
 * it). A config still carrying one loads: at the fixed value (the init template wrote it) it is
 * dropped silently, at any other value it is dropped and named in the ONE warning with the fixed
 * value now used. None is command-bearing.
 */
export const RETIRED_CONFIG_KNOBS: readonly { path: string; value: boolean | number }[] = [
  { path: "rubric.useCalibration", value: true },
  { path: "rubric.anchorFunctionality", value: true },
  { path: "pivot.threshold", value: 50 },
  { path: "pivot.resetWorkspace", value: true },
  { path: "contract.assertionMin", value: 6 },
  { path: "contract.assertionMax", value: 20 },
  { path: "contract.probeVerifyCommands", value: true },
  { path: "build.assertionEscalateAfter", value: 2 },
  { path: "build.zeroCostTokenCap", value: 0 },
  { path: "build.flakinessReruns", value: 2 },
  { path: "build.autoRestart.maxWaitSec", value: 21600 },
  { path: "build.autoRestart.pollSec", value: 300 },
  { path: "build.autoRestart.maxRestarts", value: 20 },
  { path: "exercise.requireObservedRun", value: true },
  { path: "exercise.ios.visual", value: true },
  { path: "scratch.orphanAgeHours", value: 6 },
  { path: "scratch.sweepOnStart", value: true },
  { path: "memory.tokenBudget", value: 1000 },
  { path: "format.autodetect", value: true },
];

function isMap(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const ABSENT = Symbol("absent");

/** The value at `segs` (a dotted path split), or `ABSENT` when a segment is missing or not a map. */
function valueAt(obj: unknown, segs: readonly string[]): unknown {
  let cur = obj;
  for (const seg of segs) {
    if (!isMap(cur) || !(seg in cur)) return ABSENT;
    cur = cur[seg];
  }
  return cur;
}

/** A copy of `obj` without the key at `segs` (present — see `valueAt`); each map on the path is
 *  copied, so the parsed source (the trust-checked bytes) is never mutated. */
function withoutPath(obj: Record<string, unknown>, segs: readonly string[]): Record<string, unknown> {
  const [head, ...rest] = segs as [string, ...string[]];
  if (rest.length === 0) {
    const { [head]: _dropped, ...kept } = obj;
    return kept;
  }
  return { ...obj, [head]: withoutPath(obj[head] as Record<string, unknown>, rest) };
}

const shown = (value: unknown): string => (isMap(value) || Array.isArray(value) ? JSON.stringify(value) : String(value));

/** `parsed` without any {@link REMOVED_CONFIG_KEYS} or {@link RETIRED_CONFIG_KNOBS} — the ONE place
 *  old config shapes are handled; warns once naming every dropped entry the user actually chose. */
function withoutRemovedConfig(parsed: unknown, configPath: string): unknown {
  if (!isMap(parsed)) return parsed;
  let out = parsed;
  const keys: string[] = [];
  const retired: string[] = [];
  for (const { path, silentIf } of REMOVED_CONFIG_KEYS) {
    const segs = path.split(".");
    const value = valueAt(out, segs);
    if (value === ABSENT) continue;
    out = withoutPath(out, segs);
    if (!silentIf(value)) keys.push(path);
  }
  for (const { path, value: fixed } of RETIRED_CONFIG_KNOBS) {
    const segs = path.split(".");
    const value = valueAt(out, segs);
    if (value === ABSENT) continue;
    out = withoutPath(out, segs);
    if (!isDeepStrictEqual(value, fixed)) retired.push(`${path}: ${shown(value)} (fixed at ${shown(fixed)})`);
  }
  const parts = [
    ...(keys.length > 0 ? [`removed config keys ignored: ${keys.join(", ")}`] : []),
    ...(retired.length > 0 ? [`retired config knobs ignored: ${retired.join(", ")}`] : []),
  ];
  if (parts.length > 0) warn(`${configPath}: ${parts.join("; ")} — delete them from the config.`);
  return out;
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
    const denied = deniedBuildEnvKeyReason(key);
    if (denied) {
      throw new Error(
        `Invalid ${configPath}: build.env.${key} ${denied} — it cannot be set via build.env (it would override Sparra's own process environment)`
      );
    }
  }
}

/** Closed set of allowed `scriptHooks` event names — the single source of truth for validation. */
const SCRIPT_HOOK_EVENTS: readonly ScriptHookEvent[] = ["onPhaseStart", "onPhaseEnd"];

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
  docsDir = "",
  derived: { verifyCommands?: DerivedVerifyCommand[]; iosCli?: string } = {}
): Promise<void> {
  if (exists(paths.config)) return;
  // Only the settings a user is expected to edit, each at its default (`roles` in full so the model
  // split is visible). Everything else keeps its `defaultConfig()` value without being written, so
  // loading this file yields `defaultConfig()` plus the mode-dependent deviation and the docsDir.
  // Two project-derived exceptions: `build.verifyCommands` (from the root's Makefile/package.json/
  // manifests; the generic default list only when nothing derives) and, for an Apple project with
  // the CLI installed, `exercise.ios.cli`. Callers that already derived them pass them in.
  const def = defaultConfig();
  const verifyCommands = (derived.verifyCommands ?? deriveVerifyCommands(paths.root)).map((e) => e.command);
  const iosCli = "iosCli" in derived ? derived.iosCli : detectIosCli(paths.root);
  const cfg = {
    roles: def.roles,
    build: {
      verifyCommands: verifyCommands.length ? verifyCommands : def.build.verifyCommands,
      maxBudgetUsdPerItem: def.build.maxBudgetUsdPerItem,
      maxTurnsPerSession: def.build.maxTurnsPerSession,
    },
    exercise: { mechanism: def.exercise.mechanism, ...(iosCli ? { ios: { cli: iosCli } } : {}) },
    // Deviation default depends on mode.
    deviation: { strictness: mode === "greenfield" ? "free" : "moderate" },
    review: { enabled: def.review.enabled },
    git: { autoCommit: def.git.autoCommit },
    ...(docsDir ? { docsDir } : {}),
  };
  const header = `# Sparra configuration — the settings you are most likely to edit.
# Every other knob has a default; see docs/configuration.md for the full reference.
# Models accept SDK aliases: opus | sonnet | haiku | fable (or a full model id).
# Detected mode: ${mode}.  Edit and re-run any phase; changes are picked up live.
`;
  await writeText(paths.config, header + "\n" + YAML.stringify(cfg));
}
