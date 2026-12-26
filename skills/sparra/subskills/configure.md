# Configuring Sparra

The full per-knob reference for `.sparra/config.yaml`. `SKILL.md` keeps only a short "knobs that matter most" digest with pointers here —
this is the deep-detail companion, read it when you need the exact knob semantics, not just the
headline. See also `docs/configuration.md` (every knob, `.sparra/` layout, resuming).

- [Configuring (`.sparra/config.yaml`)](#configuring-sparraconfigyaml)

## Configuring (`.sparra/config.yaml`)

Seeded on `init`; edit and re-run (picked up live). Full knob list: `docs/configuration.md`.

- **`roles.<role>: { backend?, model, effort?, baseUrl?, apiKey?, skills?, sandbox? }`** — `backend`
  defaults to `claude`; set `codex` to run that role on Codex. `baseUrl` points a codex role at a
  local OpenAI-compatible endpoint (LM Studio/Ollama). `sandbox` (`workspace-write` default |
  `danger-full-access`) widens a **write** role's Codex OS sandbox for native toolchains (e.g.
  `xcodebuild`); full access is honored **only when the writer's own workspace is a separate git
  worktree** (the build worktree, or a role-run's unit worktree), else downgraded with a loud warning
  — a stale `build.branch` in `state.json` grants nothing. Roles: orienter, planner, **decomposer**,
  prototyper, contractGenerator, contractEvaluator, generator, evaluator, **evaluatorSecond**, **reviewer**, reflector.
- **`roles.generatorLocal`** + work-item **`gen: "local"`** — hybrid builds: tagged items build on
  a local model, the rest on `generator`. Decomposer tags trivial items when `generatorLocal` is set;
  edit tags in `items.json`. See `docs/backends.md`.
- **Work-item `relevantPaths`** — optional array of repo-relative files the decomposer names as most
  relevant to an item; the generator/contract-generator then prefer the CODEBASE_MAP section(s)
  covering those seams (plus a listing of the files) over a blind head-slice of the map. Paths only —
  no file bodies. Omitted → the head-slice (unchanged). Editable in `items.json`. See `docs/build-loop.md`.
- **`build.maxBudgetUsdPerItem` / `maxTokensPerItem`** — per-item caps (the USD
  cap is **pre-re-ask**: a capped run may add one ≤ $4 recovery turn — size for `cap + min($4, cap)`);
  crossing USD/tokens halts the item `BUDGET_EXCEEDED`; the build proceeds unless a run cap also
  tripped. `0` = no cap.
  When cost reports zero/unknown (Codex, a subscription) `maxTokensPerItem` is the only bound — the
  old `zeroCostTokenCap` fallback was retired. The standalone role surfaces override the USD cap per call:
  `run_role`'s `maxBudgetUsd` / `role run`/`eval`'s `--budget <usd>` (omit = config cap;
  `0` = unlimited).
- **`build.maxBudgetUsdPerRun` / `maxWallClockMinutesPerItem` / `maxWallClockMinutesPerRun`** —
  run-level caps, all default `0` (off). `maxBudgetUsdPerRun` = total USD across one run's items
  (resumes count the same runId's prior spend). The wall-clock caps count ACTIVE minutes (idle gap
  between processes excluded; cumulative across resumes; the run total resets on a new runId) and
  INCLUDE autoRestart provider-limit waits. Checked at every budget checkpoint incl. contract
  negotiation, a passing grade and post-accept reconcile/measure/commit. Item wall-clock behaves like
  the per-item USD cap (post-accept trip: item stays passed, warned + noted). A RUN cap halts the
  in-flight item (or, post-accept, leaves it passed with steps pending), keeps untouched items
  `pending`, outranks any interactive pause, prints `BUILD STOPPED — run cap`, writes
  `.sparra/reports/<run>/run.stop.md`; raise the cap and `sparra build` resumes.
- **`build.maxTurnsPerSession`** — the per-session turn cap (default 60). `role run`/`eval`'s
  `--max-turns <n>` and MCP `run_role`'s `maxTurns` both override it per call (positive integer;
  omit/invalid = config default — no `0` = unlimited). So an MCP conductor can pre-size a
  verify-heavy role's turns up front instead of relying on the default plus resume-on-`hitMaxTurns`.
- **eval provenance (`expectedHead` / `evalBaseRef`, judge roles only)** — `run_role`'s
  `expectedHead`/`evalBaseRef` (CLI `role run`/`eval`'s `--expected-head <sha>` / `--eval-base <ref>`)
  make a judge deterministic about *what* it grades, verified **before any tokens are spent**.
  `expectedHead` aborts (naming both SHAs) if the graded HEAD — the source checkout's on a
  `worktree` run, the workspace's in place — isn't the commit the brief cites, so a judge never
  grades the wrong tree; a match injects a provenance header (on a worktree run it notes the
  workspace is a detached WIP-snapshot commit whose parent is that HEAD, so a differing in-workspace
  `git rev-parse HEAD` isn't misread as tampering). `evalBaseRef` scopes the changed-files judgment
  to `<base>..HEAD` + the source tree's WIP so a snapshot carrying another unit's uncommitted WIP
  doesn't fail SCOPE/DEVIATION assertions on foreign files — instead of relying on prose to pin
  the commit or exclude foreign WIP. Both are rejected on a writer/contract-generator.
  `baselineCommand` (evaluator-only, requires `evalBaseRef`) — the RUNNER runs the allowlisted
  command at the base ref SHA in a throwaway worktree and injects a `[VERIFIED BASELINE @ <sha>]`
  block the evaluator trusts over prose carveouts; infra failures degrade to UNAVAILABLE. See `docs/role-runner.md`.
- **`run_role` / `role run` `out` capture** — non-evaluator artifacts are normalized from the
  first markdown heading (heading-less output is trimmed + warned); evaluator `out` remains the
  harness verdict template. Every evaluator run ALSO **auto-persists** its redacted verdict to a
  uniquely-named `.sparra/verdicts/role-run-evaluator-<stamp>.verdict.md` (surfaced as `verdictPath`,
  separate from `out`/`outPath`) with no `out` needed. The verdict header now names the **ACTUAL
  post-fallback grader** (e.g. `evaluator (claude/opus — fell back from codex/gpt-5.5)`) — not
  the configured backend — so a conductor can tell a real cross-model grade from a collapsed one.
  See `docs/role-runner.md`.
- **Fallback provenance + same-model-grade signal** — pass the generator's `backend`/`model` as
  `crossModelBaseline` on the evaluator `run_role` call. The runner then sets `sameModelGrade:
  true` on the result/payload if the evaluator's actual post-fallback identity matches the
  generator (the gate collapsed), `false` if it differs, and `undefined` if the field was omitted.
  `fallbackFrom` is set when a fallback occurred (names the originally-requested evaluator role).
  See `docs/role-runner.md` → "Fallback provenance + same-model-grade warning".
- **`build.autoRestart`** + **`roles.*.fallback`** — for **unattended** builds: on a *provider*
  rate/usage limit (not your budget caps), switch to a cross-provider `fallback` model or wait
  the window out, then retry the same round (not charged against `maxRoundsPerItem`). Off by
  default. Bounded by fixed limits (one wait ≤ 6h, 20 waits per run); checkpoints before sleeping (resume via
  `sparra build`); `sparra status` shows it *paused … resumes ~HH:MM*. See `docs/build-loop.md`.
- **`build.escalateAfterRounds`** + **`roles.<generator>.escalation`** — opt-in **quality**
  escalation (vs the *limit*-triggered `fallback`): after N FAILED rounds on an item, its
  generator switches to the stronger `escalation` role for the remaining rounds — per-item,
  one-way, new session on the switch, memory note appended. Blocked and limit-retried rounds
  don't count; the escalated role's own `fallback` still applies on a limit. `0` = off (default).
- **Per-assertion feedback escalation** (always on, K fixed at 2). Once the SAME contract assertion FAILS K consecutive rounds, its next **patch**
  feedback UNCAPS that assertion's evidence and prepends a **diagnose-first** instruction naming the
  id — a register between a plain patch and a full GAN pivot. Pairs with **error-biased evidence
  truncation** (over-cap evidence keeps the error-bearing tail, not a blind head-slice). Blocked/
  ungraded (all-un-run or mostly un-run, above `evaluator.maxUnrunFraction`; `inspect` is exempt from the mostly-un-run part) rounds don't advance the streak; a pivot resets it. See `docs/build-loop.md`.
- **`exercise.mechanism`** — `cli` | `web` | `ios` | `computer-use` | `custom`. A role-run can
  override it for that call (`--exercise-mechanism <m>`, MCP `exerciseMechanism`); the mechanism's
  settings still come from this config, which is left untouched.
- **`evaluator.mode`** — `auto` (default) | `exercise` | `evidence` | `inspect`: HOW the evaluator
  obtains its evidence, never what "done" means. `evidence` has the harness run the contract's verify
  commands first (+ the named gates and the existing-suite command; a failing gate gets one rerun) and inject the `[HARNESS EVIDENCE]` bundle — the judge
  doesn't re-run them, and the bundle's status drives `exerciseStatus` and satisfies the observed-run
  gate. `inspect` is read-only (no execution, no bundle, runtime-only assertions un-run; explicit
  opt-in). `auto` resolves per attempt: `evidence` for an OS-sandboxed judge (Codex) on a Swift/Xcode
  project without `exercise.sandbox: danger-full-access` when there's a command to run; else
  `exercise` on a backend hosting the in-process exercise MCP
  (Claude), for `web`/`ios`/`computer-use`, or with nothing to run; else `evidence` (Codex, agy). Set
  `exercise` to keep a Codex judge on its native runner. Per call: `--evaluator-mode <m>` / MCP
  `evaluatorMode` (evaluator only). Unknown values fail the load; not command-bearing.
- **`evaluator.scratchHome`** (default `false`) — the judge's `HOME`, `CFFIXED_USER_HOME` (macOS),
  `CLAUDE_CONFIG_DIR` and `XDG_*_HOME` point into its throwaway scratch: the evidence gates and exercise
  tool always, the session itself on Codex only (Claude/agy: gates-only, said in `errors`). Turn it on
  when the unit's CLI writes under `~`. Per call: `--scratch-home` / MCP `scratchHome`. Must be a real
  boolean; not command-bearing. Fresh-home effects (npm cache, git identity, version managers):
  docs/configuration.md.
- **`evaluator.guardPaths`** (default `[]`) — paths (`~` = real home) watched around each evaluator run
  by a metadata snapshot; a change is reported (`guardedPathChanges`, a verdict section), never reverted.
  Per call: `--guard-path <p>` / MCP `guardPaths` (added). Not command-bearing.
- **`build.verifyCommands`** — verification commands the **generator** may self-run (auto-approved)
  to stop "writing blind" — typecheck/test/build (e.g. `npm test`, `tsc`). A Claude
  contract-evaluator receives the same strict allow-hook on an isolated autonomous or `--worktree`
  run; in-place contract evaluation receives no grant, and Codex relies on its OS sandbox. Gated to a worktree
  boundary; `[]` disables. An **in-place** `run_role` (no worktree) can opt into the SAME
  strict allow-hook with `allowVerify: true` (MCP) / `--verify` (CLI) — so the interactive
  generator self-verifies its gates and the conductor no longer has to run every gate out-of-band.
  The **generator's Bash allow-hook** accepts two extra shapes beyond a bare command (the harness
  executor still rejects both — allow-hook only): **(a)** a leading literal env-var assignment
  `KEY=VALUE <core>` (e.g. `TMPDIR=/tmp/sprj-x npm test`, `LANG=C LC_ALL=C npm run typecheck`) —
  the core is re-validated by the full safety rules; **(b)** a trailing output-shaping filter pipe
  (e.g. `npm test 2>&1 | tail -20`). Both compose freely. The harness executor (`build.verifyCommands`
  as config entries) still runs each entry as a single shell-less argv — no pipe/chain/env-prefix.
- **`build.serialGates`** — off by default (`true`/`false` only; anything else is a load error). When
  on, every gate the RUNNER runs for a grade (evidence-bundle commands + rerun, verified baselines,
  the flakiness rerun gate) holds one machine-wide slot (`SPARRA_GATE_SLOT_DIR`, else
  `~/.local/state/sparra/gate-slot/`) per command, across repos and processes — turn it on when
  parallel units on one Mac fail each other's suites under load. The wait is outside the gate's
  timeout, logs once after 30 s, and is bounded at 10 min (then the gate runs anyway, with a
  warning + bundle note); entries record `slotWaitSeconds`. Commands a model runs in its own
  session are not covered. Not command-bearing (no trust re-prompt).
- **`build.distillTechnique`** — off by default. When on, at each item terminal (pass **or** fail)
  the harness distills **one** 1–2 line transferable **technique** (what FIXED / was tried on the
  item) from the item's durable round history (last report + attempt ledger) and appends it to
  `memory.md` as a `technique:`-marked, holdout-redacted `note` — deterministic (no model call),
  **never the score/bookkeeping**, once per item across resume (dedup keys on the marker). With it
  unset, no distilled-technique note is appended — the other writer (build item outcomes) still
  writes `memory.md`.
- **`build.env`** — string env vars merged over `process.env` and injected into build SDK
  sessions, evaluator `run_command` spawns, and verify/measure command spawns. Use this for
  ordinary per-project tool settings (for example `DEVELOPER_DIR`, `CI`, a tool's own cache-dir
  var). Security-relevant keys are rejected at config load: `PATH`, `HOME`, `SHELL`, `BASH_ENV`,
  `ENV`, `NODE_OPTIONS`/`NODE_PATH`, `PYTHONPATH`/`PYTHONSTARTUP`/`RUBYOPT`/`PERL5OPT`, proxies, the
  `LD_`/`DYLD_`/`GIT_`/`ANTHROPIC_`/`OPENAI_`/`CODEX_`/`CLAUDE_`/`npm_config_`/`SPARRA_` prefixes and
  the `_BASE_URL`/`_API_KEY`/`_TOKEN` suffixes (case-insensitive). A config that sets `build.env` (or
  any command-bearing field) needs `sparra trust --yes`. Optional `.sparra/environment.md` carries
  concise environment notes for writer prompts.
- **`exercise.sandbox`** — `workspace-write` (default) | `read-only` | `danger-full-access`. The
  sandbox a **Codex** evaluator's exercise runs under on a worktree boundary: `workspace-write` lets
  `npm test`/`tsc` write the scratch they need (network off; a source-integrity guard reverts+fails
  any artifact-source write). `read-only` is the strict pre-fix behavior. `danger-full-access` is the
  opt-in for a gate Seatbelt denies OUTRIGHT rather than starving of scratch — an **iOS/macOS**
  exercise needs CoreSimulatorService XPC, which scratch can't grant, so a `workspace-write` judge
  marks those gates UN-RUN; it lifts the sandbox (guard still armed, network no longer withholdable)
  and, like `roles.*.sandbox`, is honored only when the judge's own workspace is a linked git
  worktree (a build branch alone downgrades it to `workspace-write`) — denied, you get a loud
  warning, not a silent read-only judge. **A Codex judge on a Swift/Xcode project needs
  `evaluator.mode: evidence` (the default `auto` picks it there) or this**: under `workspace-write`
  83% of exercising verdicts had un-run gates (3% with full access), and the runner warns at run
  start when a Codex judge exercises one without it, naming both fixes. The Claude evaluator exercises via the in-process runner
  regardless.
- **default writable-scratch env layer (all sandboxed build sessions)** — the **evaluator**,
  **contract-evaluator**, the **generator/writer**, AND the **contract-negotiation** sessions get a
  default env layer (`src/build/judgeScratch.ts`, `createSandboxSessionEnv`) that redirects `TMPDIR`,
  `CLANG_MODULE_CACHE_PATH`, and `SWIFTPM_CACHE_DIR` into writable **scratch**, so a read-only sandbox
  / unwritable `$HOME` no longer EPERMs *before any Sparra code runs*: Vitest's
  `node_modules/.vite-temp`/`/var/folders` temp writes, the **tsx** IPC socket **path** under
  `tmpdir/tsx-*`, and clang's `~/.cache/clang/ModuleCache`. `TMPDIR`/`CLANG_MODULE_CACHE_PATH` are a
  fresh per-run scratch (regenerable), while **`SWIFTPM_CACHE_DIR`** is a **durable, worktree-local**
  cache so an **offline** `swift build` reuses what the provisioning-time **SwiftPM prewarm** resolved
  (`git.provisionDeps.swiftPackages`, default on). Precedence:
  `process.env` → scratch defaults → `build.env` (override wins). This fixes **path writability only** —
  the sandbox still denies unix-socket `listen(2)` as **policy**. So every judge/evaluator session env
  ALSO sets **`SPARRA_JUDGE_SANDBOX=1`** (never the generator): under it every suite that spawns the
  real CLI / a tsx subprocess **vitest-SKIPS visibly** (shared `test/helpers/judgeEnv.ts`), so the full
  suite is EXPECTED green and a nonzero full-suite exit is a REAL signal (no longer UN-RUN / mixed) —
  EXCEPT the runner's own worker/reporter-RPC-timeout signature (whole files aborting on
  `Timeout calling "onTaskUpdate"`/`onCollected` with zero failing assertions = runner CPU saturation →
  UN-RUN, confirmed by an isolation re-run, never an artifact FAIL). That
  behavior + the residual capability matrix + a **KNOWN RUNNER LIMITS** note (rendered for every judge
  that runs the suite, including a no-OS-sandbox Claude judge) are surfaced up front via the injected
  **known-limits block** (`sandboxCapabilityNotes` + `runnerLimitations`). The contract-evaluator additionally
  relaxes to `workspace-write` (network off, integrity-guarded) on an isolated checkout so it can
  prove the contract's verify commands run; `--worktree` now accepts it. The read-only proposer roles
  (reviewer, contract-generator) keep the plain merged `build.env`. See
  [diagnose](diagnose.md) for the EPERM + socket-listen failure signatures.
- **`contract` / `pivot` / `rubric`** — negotiation rounds, GAN restart count `pivot.N`,
  scoring weights + pass threshold (the 6–20 assertion range and the restart score of 50 are
  fixed). A pivot always resets
  the workspace to the item-start state on a pivot (revert tracked + clean non-ignored
  untracked, never `-x`) so the fresh generator can't re-anchor on the failed attempt —
  gated to `git.autoCommit` + a recorded Sparra-OWNED branch (it must carry
  `git.branchPrefix`; a recorded `main` refuses) whose live git state matches
  (in-place runs never reset); each pivot also appends a per-item attempt ledger that fresh
  restarts see as a "PRIOR ATTEMPTS — do not repeat these approaches" section. The harness always
  caps the functionality score at `round(100 × passed/runnable-total)` when any runnable assertion failed
  (UN-RUN assertion ids are no-signal and excluded; ceiling only, noted in the verdict).
- **`measure: { enabled, command, baselineFile, regressionThreshold, defaultGoal }`** — opt-in
  **post-accept QA step** (off by default). After an item is accepted, `measure.command` (a SINGLE
  argv command — no pipe/chain; its own value is the executor argv[0]-allowlist opt-in, like
  `verifyCommands`) prints a JSON `metrics` object; Sparra parses the **last** such object (leading
  logs tolerated), diffs each metric against `baselineFile` (default `.sparra/measure/baseline.json`,
  always under the MAIN repo `.sparra` so it survives a worktree build), flags a metric regressed
  when it worsens past `regressionThreshold` per its goal (`defaultGoal` for a bare number), records
  a report under `.sparra/measure/`, and appends a `MEASURE` memory line reflect reads. **Non-blocking
  by design** — a regression is a signal, never a gate (item stays passed, commit proceeds). Runs with
  cwd = the worktree holding the artifact; guarded by a durable `acceptance.measured` flag (not part
  of `acceptanceComplete`). Standalone: `sparra measure [dir] [--worktree] [--set-baseline] [--out f]`
  (default compare-only — baseline written only with `--set-baseline`).
- **`review: { enabled, blockOn }`** — opt-in **code-review gate** (off by default). After
  an item passes the evaluator (and the optional second-opinion gate), a `reviewer` role reads
  the diff for what the exerciser can't see (security, dead/vestigial code, conventions).
  `blockOn`: `high` (security/correctness/dead-code) | `all` | `none`. Best on a backend ≠ the
  generator's.
- **`evaluator.secondOpinion: { enabled }`** + **`roles.evaluatorSecond`** — opt-in
  **second-opinion gate** (off by default). On a **PASS verdict only** (bounded cost), a second
  evaluator on a **different backend/model** re-grades the same inputs; a real `fail` demotes the
  accept to a failed round with merged, holdout-redacted blocking. NO-OP with a warning when
  `evaluatorSecond` is unset or resolves to the same effective backend+model as the
  actually-selected primary evaluator (after fallback). A limit/empty/blocked/ungraded (all-un-run, or mostly un-run except in `inspect`) second
  grade never demotes (accept proceeds). Stops a lenient primary evaluator laundering slop.
- **`git.autoCommit`** — when true, each accepted item is one **conventional commit** onto
  the Sparra worktree/branch (never your main branch; never in-place). Default false. Harness
  commits run no repo git hook (`-c core.hooksPath=/dev/null` + `--no-verify`) and never include
  the holdout or a `.sparra/` control file (`config.yaml`, `prompts/**`, `calibration/**` — left
  uncommitted, with a warning naming each).
- **`git.pullBeforeWork`** — opt-in (default false). When true, **before** `build`/
  `prototype` cut a **fresh** workspace from local HEAD, Sparra fast-forward-only syncs the
  current branch with its upstream (`git pull --ff-only`) — so a stale local clone doesn't
  silently build on stale code. Non-fatal: skipped (with a logged note) when there's no repo,
  no commits, a detached HEAD, or no upstream; a failed pull (offline, diverged) never blocks
  the run. Never on a resumed run, never with `--workspace-override`.
- **`git.provisionDeps.submodules`** — default true. Every worktree Sparra creates (build, eval
  `--worktree`, `unitWorktree`, `measure --worktree`, verified baseline) gets its **git submodules
  initialized** at the pinned commits, recursively (`git worktree add` leaves them empty) — offline
  first from your checkout's own module repos, normal fetch only when the pinned commit isn't local.
  **Independent of `git.provisionDeps.enabled`** (which gates only the dep-dir copy): set
  `submodules: false` to opt out. No `.gitmodules` → no change; failures warn, never abort.
- **`build.skills` / `roles.<role>.skills`** — **agent skills** (SKILL.md) for roles.
  Builder roles (generator, prototyper) inherit `build.skills`; others (e.g. evaluator) opt
  in via their own list. Resolved from repo `skills/`, `~/.claude/skills`, `~/.agents/skills`.
  A skill whose `SKILL.md` or any file in its dir is a symlink resolving outside the skill dir is
  rejected with a warning (nothing outside is ever inlined or copied).
- **`build.extraReadDirs`** — extra dirs the build (generator + evaluator) may READ (added to
  `additionalDirectories`). For big assets you don't want in git (e.g. a model): pre-stage once,
  list the dir, no commit/network. Absolute, `~`, or repo-relative.
- **Removed keys (2026-11-27)** — `conduct.shadowJudge`, `reflect.shippedCheck`, `reflect.ratchet`,
  `build.refute`, `build.preflightVerify`, `roles.refuter`. A config still carrying them loads; the keys
  are dropped with ONE `removed config keys ignored: …` warning naming them (never part of the trust
  hash) — silently when the block is the template's `enabled: false`. Suggest deleting them.
- **Removed (2026-11-28)** — the `conduct` section, `roles.conductor` and the conduct hook events
  (`onRunStart`/`onRunComplete`/`onUnitStart`/`onUnitComplete`/`onDecisionParked`) load with the one
  removed-config warning; `sparra conduct` exits 1, pointing to `/sparra-loop` or `sparra build`.
- **Removed (2026-11-28)** — the TypeSafe Jev blocks `evaluator.envBlockJudge` and `reflect.dedupe`.
  At the template values (`enabled: false`, `model: jev-1.13.0`, `apiKeyEnv: TYPESAFE_API_KEY`, the
  old fixed band knobs) they drop silently; `enabled: true` or any other value is named in the one
  warning. Suggest deleting them; `TYPESAFE_API_KEY` is no longer read.
- **Retired knobs (2026-11-28)** — 28 never-tuned knobs are now fixed constants (list + values in
  `docs/configuration.md` → Retired settings). An old config carrying one at its fixed value loads
  silently; a different value is dropped and named in the same one warning. `sparra init` now writes
  a minimal config (roles, verify commands, per-item budget/turns, mechanism, strictness, review,
  autoCommit). It derives the verify commands from the project's root files (Makefile targets,
  package.json scripts via npm/pnpm/yarn, Package.swift, Cargo.toml, go.mod, pytest config), with
  the generic default list as the fallback when nothing derives, and for an Apple project writes
  `exercise.ios.cli` (`mobilebuildmcp`, else `xcodebuildmcp`, when one is on PATH).
- **`scriptHooks`** — user-configurable **external scripts** at harness lifecycle points
  (`onPhaseStart`/`onPhaseEnd`). `{}` (default) = no hooks, byte-identical to today. A config that sets hooks
  runs nothing until its hash is approved with `sparra trust --yes`. Each hook is a bare
  command string or `{run, required?, timeoutSec?, cwd?}` — argv-tokenized, no shell. The before-event
  (`onPhaseStart`) can GATE on a `required: true` hook's non-zero
  exit/timeout (stops remaining hooks for that event); the after-event is best-effort (warn only,
  never gate). Hooks get `SPARRA_HOOK_*` env vars for present context fields plus the full context
  as one JSON line on stdin. Both fire around every hookable phase (`orient`/`plan`/`prototype`/
  `freeze`/`build`/`reflect`/`batch`). See `docs/configuration.md` → "Script hooks", `docs/phases.md`.
