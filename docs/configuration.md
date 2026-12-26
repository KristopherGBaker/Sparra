# Configuration

Every knob lives in **`.sparra/config.yaml`** (seeded on `init` with mode-aware defaults; edit and re-run any phase — changes are picked up live). Models accept SDK aliases (`opus` · `sonnet` · `haiku` · `fable`) or full model ids. Anything you omit inherits the default. For a guided, role-by-role walkthrough that writes this file for the project you're in, use the **`sparra-setup`** skill (`skills/sparra-setup/`).

> **Zero-setup standalone surfaces.** `sparra eval`, `sparra role run`, and the MCP `run_role` tool work in a repo with **no `.sparra/`** — they fall back to the built-in defaults (this same `defaultConfig` + the built-in role prompts) with an in-memory greenfield store, so `sparra init` is **not** required for an ad-hoc cross-model eval/role-run. Run `init` only to customize (per-role backends, rubric, edited prompts) or to drive the full `plan → freeze → build` loop. An existing `.sparra/config.yaml` is always honored unchanged.

```yaml
roles:                        # per role: { backend?, model, effort?, baseUrl?, apiKey?, skills?, sandbox? }  (backend defaults to "claude")
  orienter:          { model: sonnet, effort: high }
  planner:           { model: opus,   effort: high }
  decomposer:        { model: sonnet, effort: high }   # plan → work items (a planning act)
  prototyper:        { model: sonnet, effort: medium }
  contractGenerator: { model: sonnet, effort: high }
  contractEvaluator: { model: opus,   effort: high }
  generator:         { model: sonnet, effort: high }
  evaluator:         { model: opus,   effort: high }
  reviewer:          { model: opus,   effort: high }   # code-review gate (opt-in; see `review`)
  committer:         { model: haiku,  effort: low }    # authors commit(s) when git.agentCommits=agent
  reflector:         { model: opus,   effort: high }
  # Cross-backend example: generator: { backend: codex, model: gpt-5-codex }
  # Hybrid (local for trivial/sensitive items, cloud for the hard ones):
  #   generator:      { backend: codex, model: gpt-5-codex }
  #   generatorLocal: { backend: codex, model: qwen3.5-9b, baseUrl: http://localhost:1234/v1 }  # LM Studio
  # Fallback model when the primary's backend is rate/usage-limited (needs build.autoRestart;
  # an auth failure / expired login never falls back):
  #   generator: { backend: codex, model: gpt-5-codex, fallback: { backend: claude, model: opus } }
  # QUALITY escalation — a stronger role the generator switches to after build.escalateAfterRounds
  # FAILED rounds on an item (quality-triggered, vs the limit-triggered fallback above):
  #   generator: { model: sonnet, escalation: { model: opus, effort: high } }
  # Widen a Codex WRITE role's native sandbox for toolchains the default profile blocks (xcodebuild):
  #   generator: { backend: codex, model: gpt-5-codex, sandbox: danger-full-access }  # needs a worktree


permission:
  mode: auto                  # auto (default) | acceptEdits | plan ; never bypassPermissions
  denyBashContains: ["rm -rf /", "git push", "shutdown", "mkfs", ":(){", "curl | sh", "sudo "]

git:
  strategy: worktree          # worktree | branch | inplace
  branchPrefix: "sparra/"
  autoCommit: false           # true → commit each accepted item, ONLY on the Sparra
                              # worktree/branch (never your main branch / in-place);
                              # every harness commit is hookless and never includes a
                              # .sparra/ control file (see "Repo-content trust" below)
  agentCommits: agent         # agent → the `committer` role splits the diff into atomic
                              # conventional commit(s), harness executes (model never runs
                              # git), one Sparra-Item trailer appended (carries the item's
                              # contract hash: `contract sha256:<12-hex>`), sweep + template fallback.
                              # template → one deterministic commit from item title/summary.
  provisionDeps:              # copy the repo's deps into the worktree so verify/eval can run there
    enabled: true             # false → skip the dep-dir COPY (e.g. you copy node_modules yourself);
                              #   submodule init is the separate `submodules` knob
    dirs: ["node_modules"]    # top-level dirs to copy (copy-on-write where supported, never symlinked)
    submodules: true          # init the worktree's git submodules (empty after `git worktree add`) at
                              #   the pinned commits, recursively — offline first from your checkout's
                              #   module repos, network fallback; independent of `enabled`
    swiftPackages: true       # SwiftPM package? prewarm `swift package resolve` into the durable
                              #   worktree-local cache so an offline swift build/test runs as-shipped
                              #   (non-fatal no-op off-knob / non-Swift / in-place)
  pullBeforeWork: false       # true → before build/prototype cut a FRESH workspace from
                              #   local HEAD, fast-forward-only sync the current branch with its
                              #   upstream (`git pull --ff-only`), so a stale local clone doesn't
                              #   silently build on stale code. Skipped (non-fatal note, no
                              #   fetch/pull attempted) with no repo, no commits, a detached HEAD,
                              #   or no upstream configured; a failed pull (offline, diverged)
                              #   never blocks the run. Never pushes, never touches another branch.
                              #   Applies to build's fresh worktree/branch (not resume, not
                              #   --workspace-override) and `prototype`'s worktree.
                              #   Default false (opt-in; today's behavior unchanged).

rubric:
  weights: { design: 0.25, originality: 0.15, craft: 0.3, functionality: 0.3 }
  passThreshold: 75           # (calibration refs are always read; functionality is always capped by
                              #   the assertion outcomes — see "Retired settings")

pivot:
  N: 3                        # GAN restart after N rounds below 50 (fixed) on one criterion; the
                              #   workspace reset on a pivot is always on but only fires under the
                              #   ownership gates in build-loop.md

contract:
  maxNegotiationRounds: 6     # (assertion range 6–20 and the verify-probe are fixed in code). The
                              #   verify-probe's executor is allowlist-by-default: unknown tools are rejected, and
                              #   npm/yarn/pnpm/bun run ONLY as test / run <script> / run-script <script>
                              #   (npm version, npm install, a bare yarn are unsafe pre-spawn; so are
                              #   cargo publish, go clean, mvn deploy, …) — declare anything else in
                              #   build.verifyCommands to opt in

build:
  maxItems: 12                # cap on how many work items a decomposition may produce; extra
                              #   items are clamped (head kept, with a warning); 0 = no cap
  jsonReask: true             # on an unparseable generator report / evaluator verdict, re-ask
                              # once (≤ $4, 1 turn) — spent ON TOP of the cap after a cap death
                              #   ONCE on the same session ("re-emit ONLY the JSON block") before
                              #   the usual fallback (degraded report / forced FAIL). Also recovers
                              #   a forfeited report on a CAP death (autonomous + interactive): a
                              #   writer that hit OUR budget cap OR the turn cap with work landed but
                              #   no parseable report gets one tight (1-turn), text-only report-only
                              #   re-ask before the conductor steps in — the cap state (hitBudget /
                              #   hitMaxTurns) stays set, so recovery never masks the cap
  maxRoundsPerItem: 6
  maxTurnsPerSession: 60
  escalateAfterRounds: 0      # quality escalation: after this many FAILED rounds on an item, switch
                              #   its generator to roles.<generator>.escalation for the remaining
                              #   rounds (blocked/limit-retried rounds don't count); 0 = off
  maxBudgetUsdPerItem: 5      # notional USD cap (tokens × list price); 0 = no cap
                              # PRE-re-ask: a cap death may add one bounded recovery turn (≤ $4)
  maxTokensPerItem: 0         # direct token ceiling — the lever on a subscription/Codex; 0 = no cap
  maxBudgetUsdPerRun: 0       # TOTAL USD across all items of one run (resumes count prior spend of
                              #   the same runId); trips → run stops, untouched items stay pending;
                              #   0 = no cap
  maxWallClockMinutesPerItem: 0 # ACTIVE minutes on one item (contract + rounds + post-accept;
                              #   autoRestart waits count); behaves like the per-item USD cap; 0 = off
  maxWallClockMinutesPerRun: 0  # ACTIVE minutes for one runId (cumulative across resumes, idle gap
                              #   excluded, reset on a new runId; autoRestart waits count); 0 = off
  autoRestart:                # wait out (or fall back from) a provider rate/usage limit
    enabled: false            # off by default; on → an unattended build can sleep for hours
                              #   (one wait ≤ 6h, a 300s recheck, 20 waits per run — fixed)
  env: {}                     # string env vars injected into build SDK sessions, evaluator
                              #   run_command spawns, and verify/measure command spawns; merged
                              #   over process.env, so PATH/auth vars survive and build.env wins.
                              #   Security-relevant keys (PATH, HOME, NODE_OPTIONS, LD_*/DYLD_*/GIT_*,
                              #   *_API_KEY/*_TOKEN, proxies, …) are rejected at load — see the denylist below
  skills: []                  # agent skills for the builder roles, e.g. ["xcodebuildmcp-cli" (or "mobilebuildmcp-cli"), "swiftui-design"]
                              # (per-role override: roles.<role>.skills)
  verifyCommands:             # commands the GENERATOR may self-run (typecheck/test/build) to stop
    [npm test, tsc, ...]      #   writing blind — auto-approved on a worktree boundary, or in-place via
                              #   (`sparra init` derives verifyCommands from the project root: Makefile
                              #   targets, package.json scripts (npm/pnpm/yarn by lockfile), Package.swift,
                              #   Cargo.toml, go.mod, pytest config; the generic list only if none derive)
                              #   run_role `allowVerify` / `--verify`; [] disables. Also the explicit
                              #   opt-in for the harness executor's argv[0] allowlist (probe/rerun gate,
                              #   AND the evaluator's `baselineCommand` allowlist — see below):
                              #   unknown tools are rejected by default; a prefix match here allows them.
                              #   PIPE SPLIT / ENV-PREFIX: the harness EXECUTOR (probe/rerun/preflight/
                              #   measure) spawns argv with no shell and rejects EVERY pipe AND every
                              #   leading env-var assignment (`npm test | tail` and `TMPDIR=/x npm test`
                              #   are both unsafe there). The generator's self-verify Bash ALLOW-HOOK
                              #   provides three narrow carve-outs:
                              #   (1) A leading LITERAL env-var assignment (`KEY=VALUE …`) is stripped
                              #   and the core is re-checked against the allowlist — so
                              #   `TMPDIR=/tmp/sprj-x npm test` and `LANG=C LC_ALL=C npm run typecheck`
                              #   are granted. KEY must be a valid identifier; VALUE (after stripping
                              #   one optional matched quote pair) must be metacharacter-free (no $,
                              #   backtick, ;|&<>\, unmatched quote, or whitespace). Multiple
                              #   assignments are allowed; an empty value (KEY=) is valid.
                              #   (2) A read-only output-shaping filter pipe AFTER an allowlisted
                              #   command (`npm test 2>&1 | tail -5`) — the left stage is re-checked
                              #   for forbidden tokens so nothing launders behind the prefix, and each
                              #   filter stage is arg-validated (no file read/write).
                              #   (3) A `|`, `;` or `&` INSIDE one fully-quoted argument
                              #   (`make test FILTER='a|b'`): each quoted span must be a whole word
                              #   ('…', "…", KEY='…' or KEY="…"), balanced, nothing glued after it, and
                              #   a "…" span holds no $, backtick or \; only those three chars inside
                              #   the quotes are masked, then the full rule + allowlist re-check.
                              #   (1) and (2) compose: `TMPDIR=/x npm test | tail -20` strips the prefix then
                              #   routes the core through the filter-pipe check. See build-loop.md.
                              # `baselineCommand` (per-call CLI/MCP flag, not a config key) — evaluator-
                              #   only, opt-in: `run_role baselineCommand=<cmd>` / `sparra eval/role run
                              #   --baseline-command <cmd>`. Requires `evalBaseRef`. The RUNNER (not the
                              #   generator) runs the allowlisted command at the base ref SHA in a
                              #   throwaway DETACHED worktree, captures output (capped 10 KB), and injects
                              #   a runner-owned `[VERIFIED BASELINE @ <sha>]` block the evaluator trusts
                              #   over any prose carveout. The command must prefix-match a
                              #   `build.verifyCommands` entry (no shell expansion, no pipes). Infra
                              #   failures → UNAVAILABLE note; eval proceeds. See docs/role-runner.md.
  verifyTimeoutSeconds: 300   # per-command timeout (positive integer, default 300) for every harness
                              #   verify run: probe, rerun gate (+ load pass), evidence, baseline, measure.
                              #   A killed run is reported as "timed out after Ns", never a failing exit.
                              #   Single knob: verifyCommands stays a string[] of allowlist prefixes.
                              #   Each run is its own process group: a timeout ends the whole group
                              #   (SIGTERM, 2 s grace, SIGKILL), as do leftovers of a normal exit.
  idleTimeoutMinutes: 30      # run-level idle limit (non-negative integer, default 30; 0 disables):
                              #   an autonomous role session with NO backend event (init/text/tool/
                              #   result) for this long is aborted → `ok: false` + `idleTimeout`
                              #   {minutes, lastActivity?, lastCommand?}. One warning line at half the
                              #   limit. Floored at verifyTimeoutSeconds + 60s (a running verify is
                              #   legitimately silent). Infrastructure, never a verdict / limit /
                              #   writer fault; read-only roles retry once, writers never. Interactive
                              #   planning is not watched. Not command-bearing (no trust re-prompt).
  flakinessLoadRerun: false   # the rerun gate (always on) re-runs a PASSING round's contract verify
                              #   commands twice; ANY non-ok result demotes the pass (FLAKY /
                              #   failing-as-shipped / UNSAFE). Off by default. When on, the gate ADDS
                              #   >=1 further pass of each command run while a bounded, self-terminating
                              #   background CPU-load process runs concurrently — IN ADDITION to (not
                              #   replacing) the quiet reruns — so a suite that only times out under
                              #   machine load (e.g. a test firing a live network/SDK call, visible only
                              #   as a load-dependent hang) is classified flaky/failing deterministically
                              #   instead of by luck of ambient load. NO-OP when
                              #   this knob is off (no load process spawned). Off keeps Sparra's own CI
                              #   unaffected; opt in for load-sensitive gates
  serialGates: false          # run gates one at a time on this machine. When on, every gate the
                              #   RUNNER runs for a grade (evidence-bundle commands + their rerun,
                              #   verified baselines, the flakiness rerun gate incl. its load pass)
                              #   holds ONE user-level, machine-wide slot while that one command runs
                              #   — across repos and processes, per command (two grades interleave).
                              #   The wait never counts toward the gate's timeout and is bounded at
                              #   10 min: then the gate runs anyway with a warning and a bundle note
                              #   (a stuck slot never fails a grade). Evidence entries record
                              #   `slotWaitSeconds`. Slot dir: SPARRA_GATE_SLOT_DIR, else
                              #   $XDG_STATE_HOME or ~/.local/state, then sparra/gate-slot/. A dead
                              #   holder is taken over; a gated command gets SPARRA_GATE_SLOT_HELD=1 so
                              #   a nested Sparra never waits on its parent. NOT covered: commands a
                              #   model runs in its own session (generator/evaluator Bash), the
                              #   exercise tool, the contract probe and measure. Must be true/false.
                              #   Off → nothing is created, read or waited for. Not command-bearing
  distillTechnique: false     # on item terminal (pass OR fail) distill ONE transferable TECHNIQUE —
                              #   what FIXED (or was tried on) the item — from the item's durable round
                              #   history (last report + attempt ledger) and append it to memory.md (and memory.jsonl) as a
                              #   marked (`technique:`), holdout-redacted `note`, within the existing
                              #   memory caps. Deterministic (no model call), never the score/bookkeeping,
                              #   once per item across resume; false (default) = no distilled-technique note appended
  roundSnapshots: true        # best-round ratchet: snapshot the full workspace after every evaluated round
                              #   to a hidden ref refs/sparra/snapshots/<run>/<item>/r<N> (HEAD/branch/
                              #   index/worktree untouched) and, when an item ends failed (rounds
                              #   exhausted) or budget_exceeded, restore the BEST round's snapshot
                              #   (ownership-gated like the pivot reset, minus git.autoCommit) — the item
                              #   ends holding its best attempt, not its last. Refs are pruned once an
                              #   accepted item is committed, and by `sparra clean --yes` / `finish
                              #   --teardown`. false = no snapshots, no refs, no restore. See build-loop.md
  extraReadDirs: []           # extra dirs the build may READ (e.g. ["~/.cache/models"]) — for big
                              # assets you don't want in git; pre-stage once, no commit, no network.
                              # Sibling path deps: every Sparra worktree (run/build, prototype, unit,
                              # eval, baseline, measure) is a sibling of the repo dir, so a relative
                              # `../Kits/...` dependency resolves there too — add each sibling to extraReadDirs
                              # (e.g. ["../Kits"]) so the sandboxed roles can read it

format:
  enabled: true               # master switch; false → no formatting at all
  command: ""                 # "" → auto-detect (prettier; existing repos detect from CODEBASE_MAP.md).
                              #   A non-empty command is an explicit opt-in and ALWAYS runs (e.g.
                              #   "sh -c 'swiftformat {file}; swiftlint --fix --path {file}'").
                              #   An auto-detected formatter only runs when the tool's config is
                              #   discoverable (see notes)

measure:                                     # post-accept QA harness (opt-in; a SIGNAL, never a gate)
  enabled: false              # off by default; a config-less run is unaffected
  command: ""                 # a SINGLE argv command that prints a JSON `metrics` object on stdout
                              #   (e.g. "npm run qa:metrics") — no pipe/&&-chain (it runs no-shell,
                              #   same safe executor as build.verifyCommands; its value is the argv[0]
                              #   allowlist opt-in). See the metric-emission contract below.
  baselineFile: ""            # "" → .sparra/measure/baseline.json (always under the MAIN repo .sparra,
                              #   so it survives an isolated worktree build)
  regressionThreshold: 0.05   # flag a metric regressed when it worsens (per its goal) by > 5%
  defaultGoal: min            # goal for a bare-number metric with no explicit goal (min = lower better)

exercise:
  mechanism: cli              # cli | web | ios | computer-use | custom (a role-run may override it per call: --exercise-mechanism / run_role exerciseMechanism)
  runExistingTests: true
  sandbox: workspace-write    # read-only | workspace-write | danger-full-access — Codex evaluator's EXERCISE sandbox
                              #   (danger-full-access: opt-in, linked-worktree-gated, for an iOS/macOS gate Seatbelt denies outright)
  existingTestCommand: ""      # auto-detected from CODEBASE_MAP.md if empty; an evaluator role-run may override it per-run (--existing-test-command / run_role existingTestCommand; "" = none)
  customRecipe: ""
  web: { startCommand: "", baseUrl: "http://localhost:3000" }
  ios: { cli: "xcodebuildmcp", scheme: "", simulator: "", platform: "ios" }   # cli: the default xcodebuildmcp resolves to mobilebuildmcp (MobileBuildMCP's install name) when only that is on PATH; another value is used as written; "" → raw xcrun/xcodebuild; `sparra init` writes the one it finds for an Apple project. platform: "macos" runs the .app on the host + verifies via XCUITest; iOS guidance always carries the screenshot + animation contact-sheet recipe (see docs/ios.md)

deviation: { strictness: moderate }        # strict | moderate | free (defaulted by mode)

review:                                    # opt-in agent code-review gate (off by default)
  enabled: false
  blockOn: high                            # high (security/correctness/dead-code) | all | none

evaluator:
  mode: auto                               # inspect | evidence | exercise | auto — HOW the evaluator gets its evidence (see below;
                                           #   a role-run may override it per call: --evaluator-mode / run_role evaluatorMode)
  maxUnrunFraction: 0.5                    # [0, 1]; ABOVE this un-run share a verdict is `ungraded` → fail (see below; `inspect` exempt)
  secondOpinion: { enabled: false }        # opt-in second evaluator on a PASS (see below)
  scratchHome: false                       # judge's HOME/XDG/CLAUDE_CONFIG_DIR in its throwaway scratch (see below; per run: --scratch-home / run_role scratchHome)
  guardPaths: []                           # paths watched around each evaluator run, e.g. ["~/.claude/skills"] (see below; per run: --guard-path / run_role guardPaths)

batch: { K: 3 }

memory:                                    # cross-run memory retrieval (`memory.jsonl`; see docs/build-loop.md "Cross-run memory")
  retrieval: recent                        # recent (default) = inject the most recent memory.md text, byte-identical to before
                                           #   relevant = rank memory.jsonl records by path overlap with the item's relevantPaths
                                           #   (exact > directory prefix > same item > recency), dropping superseded ones,
                                           #   within a fixed 1000-token budget

scratch:                                   # per-session role scratch (sprj-<8hex> in the temp dir; see "Role scratch & disk space")
  keep: false                              # true = keep each session's scratch after it ends (debugging); same as SPARRA_KEEP_SCRATCH=1

disk:                                      # free-space preflight before a sandboxed role session launches (0 disables a check)
  warnFreeGb: 50                           # warn below this many free GB on the temp or workspace volume
  minFreeGb: 10                            # refuse to launch below this

scriptHooks: {}                            # user scripts at lifecycle points; {} = no hooks (default). See "Script hooks" below.
```

## Retired settings (2026-11-28)

`sparra init` now writes a minimal config: `roles`, `build.verifyCommands` / `maxBudgetUsdPerItem` / `maxTurnsPerSession`, `exercise.mechanism`, `deviation.strictness`, `review.enabled`, `git.autoCommit` (and `docsDir` when set). `build.verifyCommands` is derived from the project's root files (the generic default list only when nothing derives), and for an Apple project `exercise.ios.cli` is written with the CLI found on PATH (`mobilebuildmcp`, else `xcodebuildmcp`; omitted when neither). Every other knob keeps its default.

These knobs were never changed by any project and are now fixed in code (they are no longer in the reference above). Fixed values: `rubric.useCalibration` true, `rubric.anchorFunctionality` true, `pivot.threshold` 50, `pivot.resetWorkspace` true, `contract.assertionMin` 6, `contract.assertionMax` 20, `contract.probeVerifyCommands` true, `build.assertionEscalateAfter` 2, `build.zeroCostTokenCap` 0 (the zero-cost fallback cap was deleted; `build.maxTokensPerItem` replaces it — set it to bound an item that reports `costUsd: 0`, e.g. on Codex or a subscription), `build.flakinessReruns` 2, `build.autoRestart.maxWaitSec` 21600, `.pollSec` 300, `.maxRestarts` 20, `exercise.requireObservedRun` true, `exercise.ios.visual` true, `scratch.orphanAgeHours` 6 (`sparra gc --older-than` still overrides), `scratch.sweepOnStart` true, `memory.tokenBudget` 1000, `format.autodetect` true.

**Load rule.** An old config carrying one still loads and the key is dropped. At its fixed value (the old template wrote it) it is dropped silently. At any other value it is named in the one removed/retired-config warning with the fixed value now used. The 2026-11-27 removed blocks follow the same rule: `enabled: false` (or the exact template value) is silent, and a block turning the feature on warns. None of these keys is command-bearing, so the trust hash is unchanged.

## Notes on a few knobs
- **`roles.*.backend`** — `claude` (default) or `codex`. See [backends](backends.md). Decomposition reads best on Claude; keep `decomposer` there if you put the builder on Codex.
- **`roles.*.baseUrl` / `roles.*.apiKey`** — point a role at an OpenAI-compatible endpoint instead of the backend default — a hosted aggregator like **OpenRouter** (any model it fronts, with a real key) or a **local** server like LM Studio (`http://localhost:1234/v1`) / Ollama (key is a dummy). Only the **`codex`** backend honors it (Codex supplies the agent loop + tools; only the model is swapped). `model` is then that endpoint's model id. Keep a real key out of a committed `.sparra/config.yaml`. See [backends — OpenAI-compatible endpoints](backends.md#openai-compatible-endpoints-openrouter-lm-studio-ollama).
- **`roles.*.sandbox`** — `workspace-write` (default) | `danger-full-access`, for a **write** role on the **`codex`** backend (Claude has no OS sandbox and ignores it). `workspace-write` scopes writes to the work tree with no network; `danger-full-access` lifts the sandbox so a Codex generator can run native toolchains the default Seatbelt profile blocks — e.g. `xcodebuild`. **Read-only roles ignore this — they are always `read-only`.** **Safety:** `danger-full-access` is honored **only when the writer's own workspace is a separate git worktree** — the build loop's worktree (`git.strategy: worktree`; a linked worktree that is not the project root) or, for a role-run, a linked worktree such as a `--unit-worktree` tree. Otherwise (in-place, an in-place `branch` strategy, the main checkout, greenfield-no-git) it is downgraded to `workspace-write` with a loud warning (the worktree is the only safety boundary, since Codex runs with no interception hooks); a stale `build.branch` in `state.json` grants nothing. See [backends — per-role sandbox](backends.md#per-role-sandbox-codex--the-worktree-safety-gate).
- **`roles.generatorLocal`** — an optional **second generator** for **hybrid builds**. Work items the decomposer tags `gen: "local"` (trivially-simple or privacy-sensitive) build on `generatorLocal`; everything else uses `generator`. Unset → all items use `generator`. You can add/remove the `gen` tag per item in `.sparra/workitems/items.json` before building (the decomposer only proposes it, and only when `generatorLocal` is configured).
- **`permission.mode`** — `auto` uses the SDK's model-classifier approvals when available on your plan, else `acceptEdits`; either way a deny-hook (Claude) / sandbox (Codex) enforces scope. `bypassPermissions` is refused. The interactive role-runner surfaces (`run_role`, `sparra role run`, `sparra eval`) probe `auto` availability the same way the build phase does — cached in `state.autoSupported` when a real `.sparra/state.json` exists (memory-only, no litter, on a config-less repo) — so interactive writer roles get the richer permission mode.
- **Removed keys (2026-11-27)** — `conduct.shadowJudge`, `reflect.shippedCheck`, `reflect.ratchet`, `build.refute`, `build.preflightVerify` and `roles.refuter` no longer exist. A config that still carries any of them loads normally: the keys are dropped before the merge and one warning (`removed config keys ignored: …`) names the ones present. None of them is command-bearing, so they never affect the [`sparra trust`](#repo-content-trust-sparra-trust) hash. Delete them at your convenience.
- **Removed with `sparra conduct` (2026-11-28)** — the whole `conduct` section (`brain`, `decisions`, `landToDefault`, `push`), `roles.conductor`, and the conduct-only `scriptHooks` events `onRunStart`/`onRunComplete`/`onUnitStart`/`onUnitComplete`/`onDecisionParked` (`sparra build` fired none of them). They go through the same `REMOVED_CONFIG_KEYS` mechanism: at the old template values (`brain: hybrid` — or the earlier-removed `llm` — `decisions: {surface: park-timeout, timeoutSec: 1800}`, `landToDefault: false`, `push: false`, `roles.conductor: {model: sonnet, effort: medium}`) they drop silently; any other value is named in the one warning. The hook events are command-bearing, so they are **always** named. The trust hash is computed over the config as written, so it is unchanged and an already-trusted config stays trusted.
- **Removed: the TypeSafe Jev judgments (2026-11-28)** — `evaluator.envBlockJudge` (the "likely environment-blocked" annotation of failed assertions) and `reflect.dedupe` (semantic recurrence matching for the upstream inbox), whole blocks, with the `@typesafe-ai/sdk` dependency and the `envBlockedAssertionIds` role-run field. Only one project ever enabled them, and no verdict or inbox entry shows they did anything. They go through the same `REMOVED_CONFIG_KEYS` mechanism: a block at its old template value (`enabled: false`, and any other key at what `sparra init` wrote — `model: jev-1.13.0`, `apiKeyEnv: TYPESAFE_API_KEY`, and the band/concurrency/timeout knobs that were fixed in code on 2026-11-28) drops silently, as does the `reflect` section once it is empty; `enabled: true` or any other value is named in the one warning. Neither is command-bearing, so the trust hash is unchanged. `TYPESAFE_API_KEY` is no longer read. Old verdict files that carry an `envBlock` field or a `## Likely environment-blocked (Jev, informational)` section still load; nothing reads them. Upstream-inbox recurrence is the exact `RECURRENCE-OF` tag only.
- **`measure`** — the post-accept **measurement/QA step** (see [build-loop](build-loop.md#measure)). After an item is accepted it runs `measure.command`, parses structured metrics from stdout, diffs them against a stored baseline, flags regressions, records an artifact under `.sparra/measure/`, and appends a memory line that reflect reads. It is **non-blocking by design** — a regression is a *signal*, never a gate: the item stays `passed` and the commit proceeds regardless. Also a standalone `sparra measure [dir] [--worktree] [--set-baseline] [--out f]` (default **compare-only** — the baseline is written only with `--set-baseline` or the build loop's own accept). **Metric-emission contract:** `measure.command` prints a JSON object on stdout (tolerant of leading log lines — Sparra parses the **LAST** top-level JSON object that carries a `metrics` field):
  ```json
  { "metrics": { "p50_ms": 12.3, "accuracy": { "value": 0.94, "goal": "max", "unit": "ratio" } } }
  ```
  A **bare number** uses `measure.defaultGoal`; an **object** metric declares its own `goal` (`min`|`max`) and optional `unit`. **Regression rule:** `goal:"min"` regresses when `(current-baseline)/baseline > regressionThreshold`; `goal:"max"` when `(baseline-current)/baseline > regressionThreshold`. A metric **absent from the baseline** (or whose baseline value is `0`) is `isNew` — recorded, never a regression. **Unparseable / no-metrics stdout** (or a non-zero exit / unsafe command) is a non-fatal note and does **not** overwrite the baseline. Because the command runs no-shell, `measure.command` must be a single argv invocation (`npm run qa:metrics`), not a pipe/chain.
- **`format`** — the PostToolUse formatter that runs on each file the generator writes. Two escape hatches frame the behavior: a **non-empty `command`** is an explicit opt-in and **always** runs (with `{file}` substituted, else the path appended); `enabled: false` disables everything. When `command` is empty, Sparra picks a formatter by file type **but only auto-applies one whose config is discoverable for that project** — otherwise stock rules would reindent a repo that doesn't format that way and churn diffs. Concretely for Swift: an autodetected **swiftformat** runs only when a `.swiftformat` config is found by walking **up** from the written file's directory to (and including) the workspace root (its own dir or a true ancestor — never an unrelated sibling subtree). With no such config (including a brand-new greenfield project), no swiftformat is run — set `format.command` to opt in explicitly. (`swiftlint --fix` is a linter, not a reformatter, and is not config-gated.)
- **`git.provisionDeps`** — a `git worktree` is a bare checkout with **no `node_modules`**, so the generator's verify commands and the evaluator's `npm test` couldn't run there. With this on (default), Sparra **copies** the listed dep dirs from the repo into the worktree once, after it's created — a **copy-on-write** clone where the filesystem supports it (cheap), **never a symlink** (an outside-pointing link would break the workspace-write scratch sandbox). It's a no-op for in-place runs, when the dir already exists in the worktree, or when a dir is itself a symlink (a pnpm/monorepo hoist is skipped, not copied); a copy failure is non-fatal (warn + continue). This applies both to the build loop's worktree **and** to a standalone `sparra eval`/`role run` whose workspace is a linked git worktree — so a worktree eval gets its deps without a manual `npm install`. Set `enabled: false` if you copy dep dirs yourself — it turns off the **copy only**; submodules are still initialized (see `submodules` below). **Path-bound module caches are discarded from the copy**: a `ModuleCache` / `ModuleCache.noindex` directory inside a copied dep dir (e.g. `.build/<triple>/debug/ModuleCache`) holds precompiled modules carrying **absolute paths from where they were built**, so at the worktree's new path they resolve to nothing and the first build dies on `error: missing required module 'SwiftShims'` — after a clean lint, which reads as if the generator broke the source. The prune is **cache-only and copy-only**: `.build` itself, and the dependency checkout inside it that cannot be re-fetched offline, are never touched, and the source tree is never modified. After copying, Sparra **warns** about any Node package in the worktree (the root or up to two levels down) whose `package.json` declares dependencies but still has no `node_modules`, naming the `dirs` entry to add — or, when the main checkout lacks that `node_modules` too, saying to install it there first. A judge's network is off, so it cannot install them itself and those gates come back UN-RUN.
  - **`submodules`** (default `true`) — `git worktree add` never initializes submodules: the folder exists but is **empty** (`git submodule status` shows `-<sha>`), so a project that vendors code as a submodule doesn't build in a Sparra worktree. During the same provisioning step — on every worktree Sparra creates: the build worktree, a `--worktree` eval/judge snapshot, a `unitWorktree`, `sparra measure --worktree`, and the verified-baseline worktree — Sparra does the equivalent of `git submodule update --init --recursive` at the commits the superproject **pins** (never a branch tip). **Offline first:** each submodule is cloned from **your checkout's own module repo** (`<checkout>/<path>`, else `.git/modules/<name>`) when that repo has the pinned commit, so no network is needed; only when the commit isn't available locally does it fall back to the normal fetch from the `.gitmodules` URL (provisioning runs before the sandboxed judge, while the network is still up) — the summary records `local` vs `network` per path. `.gitmodules` can't widen what Sparra does: the local file transport (`protocol.file.allow`) is allowed only for the module repo Sparra derived itself, never for a `.gitmodules` URL (a `file://` URL there needs your own git config to allow it); every update forces `update=checkout`, so an `update = !command` never runs (git itself refuses such a `.gitmodules`); and every override is a per-invocation `-c`, so nothing lands in the shared `.git/config` beyond what `git submodule init` records. An empty folder counts as **not** provisioned; an already-populated submodule is left alone (a second provision clones nothing). A failure is warned (`provision: submodule <path> failed to initialize (non-fatal)`) and recorded, never aborting the build. **Independent of `enabled`**: `enabled: false` still initializes submodules — set `submodules: false` to opt out. A project without a `.gitmodules` sees no change (no extra git call).
  - **`swiftPackages`** (default `true`) — during the same provisioning step, if the source tree is a **SwiftPM package** (`Package.swift` present), Sparra runs a `swift package resolve` **prewarm** — while the network is still available — into the **durable, worktree-local SwiftPM cache** (`SWIFTPM_CACHE_DIR`, see the scratch env layer above) that the generator/evaluator/contract sessions of that worktree consume, so a later **offline** `swift build`/`swift test` in the throwaway worktree reuses the resolved dependencies instead of failing to resolve. It's a **non-fatal no-op** when the knob is off, on a non-Swift project (no `Package.swift`), or in-place; a prewarm failure is warned + recorded, never aborting provisioning. Non-Swift projects see no behavior change. Set `false` to skip the prewarm.
- **`contract`** — the assertion range is an *upper guide*, scaled down for small items; the evaluator rejects padding and over-specification. See [build loop](build-loop.md).
- **`build` budgets** — start-closed; crossing the USD **or** token cap halts an item as `BUDGET_EXCEEDED` and the run proceeds to the next item unless a run cap (`maxBudgetUsdPerRun` / `maxWallClockMinutesPerRun`) also tripped. `total_cost_usd` is notional on a subscription — use `maxTokensPerItem` there; it is the only token bound for an item that reports zero/unknown cost (e.g. Codex, `costUsd: 0`). A generator session that **dies on the per-role USD cap mid-work** (`hitBudget` — the SDK enforces the cap only at turn boundaries, so a turn can overshoot before it trips) is treated as **unfinished, not gradable**: the autonomous round loop short-circuits **before** the evaluator — resuming the same session next round when per-item headroom remains (the bounce gives the round slot back, writes no ledger record, and never counts as a behavioral fail) or taking the `BUDGET_EXCEEDED` halt when the item budget is exhausted. The dead session's spend still accrues, so repeated budget deaths terminate only via `BUDGET_EXCEEDED`, never a rounds-exhausted `failed`. See [build loop](build-loop.md#bounded-by-default-budgets).
- **run-level budgets** (all default `0` = off; existing configs load unchanged) — `build.maxBudgetUsdPerRun` caps the **total** USD of one `sparra build` run, summed from the persisted per-item `costUsd` (so a resumed run counts the earlier spend of the same runId; a new runId starts at $0). `build.maxWallClockMinutesPerItem` / `build.maxWallClockMinutesPerRun` cap **active** elapsed minutes — measured only while a `sparra build` process is working (the idle gap between a stop and the resume is **not** counted), cumulative across resumes, and the run total resets when a new runId is minted (`--fresh` / first run). **Time spent waiting out a provider limit under `build.autoRestart` counts** toward both wall-clock caps (decided: a stuck provider must not be able to hold a run open past its cap). All three are checked at the same checkpoints as the per-item budget — after every cost/time-producing step including contract negotiation, a passing grade, and post-accept reconcile/measure/commit. An item wall-clock trip behaves like the per-item USD cap (pre-accept → item `BUDGET_EXCEEDED`, run continues; post-accept → item stays `passed`, the trip is warned + noted in memory). A **run** cap trip halts the in-flight item through the per-item halt path (or, post-accept, leaves it `passed` with its remaining acceptance steps for the resume), leaves every untouched item `pending`, stops before any interactive pause (item gate / commit gate), prints `BUILD STOPPED — run cap`, and writes `.sparra/reports/<run>/run.stop.md`. Raise the cap and re-run `sparra build` to resume. See [build loop](build-loop.md#bounded-by-default-budgets).
- **the per-item cap is a PRE-re-ask ceiling** — when a cap death forfeits the report/verdict, `build.jsonReask` resumes the dead session for **one** tightly-bounded recovery turn (text-only, no tools, ≤ **$4** — `REASK_MAX_BUDGET_USD` in `src/build/jsonReask.ts`), and that turn is charged **after** the cap already stopped the work. So the number to size for is **`maxBudgetUsdPerItem + min($4, cap)`**, not the cap alone; the recovery turn's spend still accrues truthfully to the item's reported `costUsd`, and the recovery log line names what it spent, what it was authorized, and the resulting ceiling. Previously the re-ask derived its budget from the dying run's own cost — which on a *budget*-cap death is ≈ the cap — so it was authorized to spend the **whole cap a second time** (field: a $12 cap finishing at $14.43, a $14 cap at $16.78). Set `build.jsonReask: false` to make the cap absolute and accept losing the report of any capped run.
- **per-call budget override (role-runner)** — the standalone role surfaces take a one-off USD cap that overrides `build.maxBudgetUsdPerItem` **for that single call**: the MCP `run_role` tool accepts an optional numeric `maxBudgetUsd`, and `sparra role run` / `sparra eval` accept `--budget <usd>`. Omit it to use the configured per-item cap (unchanged behavior). `0` means **unlimited** (same convention as `maxBudgetUsdPerItem`) and is preserved as `0` end-to-end — e.g. `sparra eval ./wt --budget 0` runs uncapped, `--budget 25` caps that run at $25.
- **per-call turn-cap override (role-runner CLI only)** — `sparra role run` / `sparra eval` accept `--max-turns <n>`, overriding `build.maxTurnsPerSession` for that single call, exactly mirroring `--budget`'s CLI shape. It **diverges** from `--budget` in one way: only a **positive integer** (`n >= 1`) is accepted — `0`, negative, fractional, or non-numeric input falls back to the configured `build.maxTurnsPerSession` rather than being preserved as an "unlimited" sentinel, since an unbounded turn cap has no natural stopping point. The MCP `run_role` tool takes the same override as `maxTurns`.
- **`--worktree` / `--keep-worktree` (role-runner)** — `sparra eval --worktree` (and `role run --worktree` for the **read-only judge roles — evaluator, reviewer, and contract-evaluator**) runs the role in a **temporary linked git worktree** snapshotted from the selected workspace's **current WIP** (uncommitted tracked edits, untracked non-ignored files, tracked deletions — the snapshot goes through a throwaway index, so your real index/HEAD/tree are never touched). Because the workspace *is* a linked worktree, the existing paths apply unchanged: deps are provisioned (dep dirs copied, submodules initialized) per `git.provisionDeps`, the exercise/verify probe gets **writable scratch** per `exercise.sandbox` (no in-place EPERM on `node_modules/.vite-temp` etc.), and the source-integrity guard still reverts any judge write to the tracked source (a submodule is judged by commit + dirty state; a judge initializing an empty one at its pinned commit is not a write). The worktree (detached; no branch/ref is created) is **removed after the run**, even on error — teardown is scoped to the temp dir only, never your main tree; `--keep-worktree` retains it for inspection and prints its path. A **writer/generator is rejected** with a clear message (it gets its build worktree via the full loop). Without `--worktree`, in-place eval behavior is unchanged.
- **`build.autoRestart`** — the "heartbeat" for **unattended** builds: when the generator or evaluator hits a real **provider** rate/usage/session limit (vs. your own budget caps), the loop either switches to a configured **`fallback`** model or **waits** for the window to reopen, then retries the **same** round — instead of burning it. Off by default (opting in lets a build sleep for hours). State is checkpointed before each wait, so a kill mid-wait still resumes from disk; `sparra status` shows a paused build as *waiting until …*. After 20 wait cycles (fixed) it stops cleanly — re-run `sparra build` to resume. See [build loop](build-loop.md#auto-restart--model-fallback-on-provider-limits).
- **`roles.*.fallback`** — a backup `RoleConfig` (model/backend/effort/…) used when the primary role's **backend** is in a limit window (requires `build.autoRestart.enabled`). Best pointed at a **different provider** (e.g. primary `gpt-5-codex` on Codex → fallback `opus` on Claude): on a limit the loop switches models and keeps going with **no wait**, switching back once the primary's window reopens. Chainable (a fallback may have its own `fallback`); a fallback on the same, also-limited backend is skipped. Limits are keyed by backend because a plan window (e.g. Claude's 5-hour) is account-wide across that provider's models. **An `auth` limit (expired/missing login) never uses the fallback** — not in the build loop (it waits and retries the same backend, bounded by the 20-wait limit), not in `run_role`/`sparra role run` (the chain stops and the result carries `authFailure` with the fix: `codex logout && codex login`, or re-authenticate Claude Code / check `ANTHROPIC_API_KEY`). A login doesn't fix itself, and a different model would hide it. The interactive role-runner walks the same `fallback` chain on rate/usage/session limits without needing `build.autoRestart`.
- **`roles.generator.escalation`** + **`build.escalateAfterRounds`** — opt-in **quality escalation**, distinct from `fallback`: `fallback` is *limit*-triggered (the backend is in a provider limit window), `escalation` is *quality*-triggered (the evaluator keeps failing the item). With `escalateAfterRounds: N` (> 0) and an `escalation` RoleConfig on the generator role (or on `generatorLocal` for `gen: "local"` items — each role escalates via its **own** `escalation`, or never), an item that accumulates **N FAILED rounds** switches its generator to the escalation role for the item's **remaining rounds** — per-item (the next item starts back on the primary), one level, one-way (no de-escalation), with a **new session** on the switch (round feedback carries the context; same rule as a backend change). Blocked (inconclusive) rounds and limit-retried rounds don't count toward N. The switch is logged and appended to memory as a note. Limit handling is unchanged: when the escalated role's backend hits a limit, **its** `fallback` chain applies exactly as today, and a limit-fallback round doesn't advance the counter. Default `0` (off). See [build loop](build-loop.md).
- **`exercise.sandbox`** — `workspace-write` (default) | `read-only` | `danger-full-access`. The sandbox the **Codex evaluator** EXERCISES under (Claude exercises via an in-process runner and ignores this). It applies in `exercise` and `evidence` modes (an `evidence` judge may still probe); an `inspect` judge is always `read-only`. `workspace-write` lets the exercise write the scratch test/build tools need (e.g. `node_modules/.vite-temp`, tsc/test caches) so `npm test`/`tsc` actually run, with **network off**; a runner-level **source-integrity guard** reverts + **fails** any write the evaluator makes to the artifact surface (tracked + new non-ignored files, and any git submodule by its commit + dirty state — initializing one at its pinned commit is not a write), so it still can't mutate the code it grades. `danger-full-access` is the **opt-in** mode for a gate the OS sandbox denies *outright* rather than merely starving of scratch — an **iOS/macOS** exercise needs **CoreSimulatorService XPC** (`simctl boot`/`install`/`launch`), which no amount of writable scratch grants, so a `workspace-write` judge reports those gates **UN-RUN**. For a Codex judge on a Swift/Xcode project the first choice is usually **`evaluator.mode: evidence`** (the harness runs the gates outside the judge sandbox — `auto` already picks it there); `danger-full-access` in a linked worktree is the alternative when the judge must drive the Simulator itself (see [ios → Codex judge on Swift](ios.md#codex-judge-on-swift-what-works)). It lifts the sandbox entirely: the integrity guard still reverts artifact writes, but **network can no longer be withheld**, making the isolated checkout the only boundary — so treat it as you would `roles.*.sandbox: danger-full-access`. `workspace-write` is only relaxed on an **isolated-checkout boundary** — a Sparra build branch (`state.build.branch`) **or a linked git worktree** (so a standalone `sparra eval`/`run_role` on a worktree gets scratch without editing `state.json`); `danger-full-access` needs the judge's own workspace to be a **linked git worktree** (git ground truth — a build branch alone, possibly stale, downgrades it to `workspace-write`). A plain in-place run on the main worktree stays `read-only`, and a **denied** `danger-full-access` says so with a **loud warning** rather than silently grading an un-run gate. `read-only` forces Codex's strict no-write sandbox (the pre-fix behavior — exercising tools that need scratch will `EPERM`). See [backends](backends.md#per-role-sandbox-codex--the-worktree-safety-gate) and, for the iOS case, [docs/ios.md](ios.md). **Swift/Xcode projects:** when a Codex judge is about to exercise one (a `Package.swift`, `project.yml`, `*.xcodeproj` or `*.xcworkspace` within two directory levels, or `exercise.mechanism: ios`) without `danger-full-access`, Sparra warns at run start that its build/test gates will likely be UN-RUN. Across past runs, 83% of such verdicts under `workspace-write` had un-run gates, against 3% under `danger-full-access`.
- **`evaluator.mode`** — `auto` (default) | `exercise` | `evidence` | `inspect`: **how the evaluator obtains its evidence**, never what "done" means (`exercise.mechanism` is how the artifact is driven). `exercise` — the evaluator runs the gates itself. `evidence` — the **harness** runs the contract's `## I will verify by` commands first (plus the gates the section names and the existing-suite command; a failing gate gets one rerun, fail-then-pass is FLAKY) in the graded workspace and injects the `[HARNESS EVIDENCE]` bundle (persisted under `.sparra/evidence/`); the evaluator judges from it plus the code/diff without re-running what it covers, and the bundle's status sets the exercise status. `inspect` — read-only: no execution, no bundle, no exercise tool, never the relaxed exercise sandbox; assertions needing runtime proof come back un-run (explicit opt-in only). `auto` resolves **per evaluator attempt** (a fallback re-resolves): first, an **OS-sandboxed judge (Codex) on a Swift/Xcode project** (a `Package.swift`/`.xcodeproj`/`.xcworkspace`/`project.yml` marker) whose effective `exercise.sandbox` is not `danger-full-access` gets `evidence` whenever there is a command to run — its sandbox can't build SwiftPM/Xcode, so an exercising judge would come back mostly un-run (reason `an OS-sandboxed judge can't build Swift/Xcode under the '<mode>' exercise sandbox…`); otherwise `exercise` on a backend hosting the in-process exercise MCP (Claude), for a `web`/`ios`/`computer-use` mechanism, or when the bundle would be empty; otherwise `evidence` (Codex, agy). An explicit `exercise` on such a judge logs a one-line warning (also in the role-run `errors` and the verdict header as `- warning:`) recommending `evaluator.mode: evidence` or `exercise.sandbox: danger-full-access` in a linked worktree. An unknown value fails the config load. **Per-call override (role-runner):** `sparra role run --kind evaluator` / `sparra eval --evaluator-mode <m>` and MCP `run_role` `evaluatorMode`; rejected before any backend call for another role. Not command-bearing (the trust hash is unchanged). Every evaluator result records `{ requested, effective, reason }` (verdict `- evaluator mode:` line, envelope `evaluatorMode`, loop ledger). See [build loop — evaluator modes](build-loop.md#evaluator-modes).
- **`evaluator.maxUnrunFraction`** — a number in `[0, 1]`, default **`0.5`**: the largest share of a verdict's assertions that may be un-run (`unrunAssertionIds`) and still be graded. When the share is **above** it (strict `>`: 12/24 at `0.5` still grades, 13/24 doesn't), the verdict can't be `pass` — the harness forces `fail` with the fail reason `ungraded: <unrun>/<total> assertions un-run (> <P>%)` (e.g. `overridden to fail: ungraded: 22/24 assertions un-run (> 50%) (model said pass, 80.1 ≥ 75)`), in both the build loop and `run_role`/`sparra eval`, and the build loop treats the round as **inconclusive** (no failed round, no streak, no pivot — like an all-un-run round; a mostly-un-run second opinion counts as no second opinion). **`inspect` is exempt** from this mostly-un-run part (it executes nothing by design; its verdict carries a `- inspect:` line saying it judged by reading or from conductor-supplied evidence); all-un-run stays ungraded in every mode. `1` keeps only the all-un-run rule (its `every assertion un-run` text is unchanged); `0` fails any un-run assertion. Anything else (`-0.1`, `1.5`, `"0.5"`, `null`, `.nan`) fails the config load naming the key. Not command-bearing (the trust hash is unchanged). See [build loop](build-loop.md).
- **Observed-run gate** (always on; an observed `evidence` bundle satisfies it, `inspect` is exempt). A PASS verdict where the harness observed **zero** `mcp__exercise__` activity (`run_command`/`http_request` never used — `exerciseStatus` classified as "none") rests on pure self-report, so it is **demoted to fail** with a blocking note telling the evaluator to run gating commands via `run_command`. Applies only to mechanisms **`cli`** and **`web`**, where those tools ARE the exercise path; `ios`/`computer-use`/`custom` are exempt (exercising there legitimately flows through tools the classifier can't see). Failing verdicts are untouched. **Backend-aware:** the gate fires only when the eval backend can host the in-process exercise MCP server (`BackendCapabilities.inProcessMcp` — Claude). On a backend without it (Codex), the `mcp__exercise__*` tools are never attached, so **zero** `mcp__exercise__` activity is EXPECTED and does **not** demote an otherwise-passing verdict (under `auto` that evaluator grades the harness evidence bundle; in explicit `exercise` mode it exercises via its native runner and self-reports `exerciseStatus`). **Mode-aware:** in `evidence` mode an evidence bundle that observed runs (`ran`/`mixed`) satisfies the gate on any backend (a `blocked` bundle already fails the pass), and an `inspect` judge is exempt — it executes nothing by design. A `cli`/`web` project that cannot route its exercise through the tools uses `exercise.mechanism: custom`. See [build loop](build-loop.md#exercisers) and [backends](backends.md).
- **`exercise.mechanism`** — how the evaluator exercises the artifact (`cli` | `web` | `ios` | `computer-use` | `custom`); `ios` also turns on the generator/reviewer Swift conventions. **Per-call override (role-runner only):** `sparra role run` / `sparra eval --exercise-mechanism <m>` and the MCP `run_role` `exerciseMechanism` field set it for that one role-run, so a loop over a mixed repo (a CLI and an iOS app) needn't edit this file between units. Only the mechanism changes: what it needs (`exercise.web.startCommand`, `customRecipe`, `exercise.ios.*`) still comes from this trust-gated config, and the file and loaded config are untouched. `sparra build` always uses the config value. See [role runner](role-runner.md).
- **`exercise.ios`** — full Apple-platform guide in [docs/ios.md](ios.md) (XcodeGen and Tuist projects are both detected).
- **`exercise.ios.simulators`** — default **`[]`** (no pool, behavior unchanged): simulators you already have, by exact name or UDID. Each generator/evaluator role-run (role runner and `sparra build`; not contract roles, reviewers, an `inspect` evaluator or `platform: macos`) reserves one for its whole life — session, gates, reruns, baselines, exercise tool, fallbacks and re-asks — so parallel runs never share a device. Resolved through `xcrun simctl list devices available --json`; a missing, ambiguous or name-sharing entry is refused with the candidates' UDIDs (pool names must be unique: xcodebuild's `name=` destination matches names only). Entries must match `[A-Za-z0-9 ._()-]`, no leading/trailing space. When all are held the run waits up to **30 min** before any spend (no idle-watchdog trip), then fails as an environment problem naming the holders (`simulatorUnavailable`). Reservations live in a user-level dir: `SPARRA_SIMULATOR_RESERVATIONS_DIR`, else `$XDG_STATE_HOME` or `~/.local/state`, then `sparra/simulators/`. **Not command-bearing:** inert, charset-validated data that must match a real simulator on this Mac; Sparra executes no part of it. See [docs/ios.md](ios.md#simulator-pool-parallel-runs).
- **`exercise.ios.simulatorEnv`** — default **`SIMULATOR`**: the variable the reserved simulator's NAME is handed over in (the UDID always goes in `SIMULATOR_UDID`, plus `TOUCHSTONE_WAIT_DEVICE=10m` unless already set); these win over `build.env`. Must be a plain identifier that `build.env` could set (the same denylist) and not `SIMULATOR_UDID`/`TOUCHSTONE_WAIT_DEVICE`/`TOUCHSTONE_LEASE`. **Command-bearing** (in the trust hash): it picks a variable injected into every gate and session, so e.g. `XCODE_XCCONFIG_FILE` pointed at a repo file named like a simulator could change what xcodebuild runs.
- **`exercise.ios.touchstone`** — default **`auto`**, or **`off`** (anything else — a path, a command, `true` — is a load error naming the knob). With a non-empty pool and Touchstone ≥ 2026.52.6 installed (`touchstone` on `PATH`, else `/Applications/Touchstone.app/Contents/Helpers/touchstone`), each reservation also boots a shut-down pool simulator through `touchstone boot` (with `--project <workspace>` when the workspace has a `touchstone.project`) and holds an exclusive Touchstone lease for the run's life, handed over in **`TOUCHSTONE_LEASE`** (a bearer secret, redacted from everything Sparra writes). `device_busy` counts the simulator as held (30 s cooldown); any other failure warns once and the run keeps the reservation alone; a lost lease is reported as `simulator.touchstone.leaseLost`. `off`, a missing or older Touchstone, or an empty pool → exactly the pool's behaviour. **Not command-bearing.** Env override: **`SPARRA_TOUCHSTONE_DISCOVERY=off`** disables the `PATH`/app-bundle lookup (vitest's shared setup sets it so no test ever finds a real Touchstone). See [docs/ios.md](ios.md#touchstone-leases-on-a-pool-simulator).
- **iOS visual verification** — (iOS only, always on) the **visual-verification recipe** is injected into the evaluator's iOS guidance so the multimodal grader can put *eyes* on Simulator-runnable UI/animation: a static **screenshot** chain (boot → build with a `DerivedData/`-named `-derivedDataPath` + `CODE_SIGNING_ALLOWED=NO` → `simctl install`/`launch <args>` → `simctl io … screenshot` → Read the PNG + an accessibility-hierarchy dump) **and** an **animation** chain (`simctl io … recordVideo --codec=h264` → `ffmpeg … -vf "fps=N,scale=W:-2,tile=CxR"` → Read ONE contact sheet, judged start→mid→end, coarse-then-dense two-pass). It also carries the `#if DEBUG` launch-arg deterministic-reach convention, the **honest boundary** the evidence must state (geometry/layout/nav/transition-shape are proven; motion feel, jank, 120 Hz, gesture interruptibility, and GPU/ML paths are **not**), and **UN-RUN** semantics (Simulator/`ffmpeg` unavailable → the affected visual gates are environment-blocked, never failed and never passed via a weaker fallback). Needs **`ffmpeg`** for the animation contact sheet. Full flow in [docs/ios.md](ios.md#visual-verification-screenshots--animation-contact-sheets).
- **`review`** — an optional agent code-review gate after the behavioral evaluator passes (a second lens for code quality the exerciser can't see). Off by default; see [build loop](build-loop.md#code-review-optional). Best with `roles.reviewer.backend` set to a *different* family than the generator.
- **`evaluator.scratchHome`** (default `false`; per run `run_role` `scratchHome` — `false` overrides a
  config `true`, MCP/API only — or the bare CLI `--scratch-home`, which can only turn it on). Points
  `HOME`, `CFFIXED_USER_HOME` (macOS — Foundation ignores `HOME` alone), `CLAUDE_CONFIG_DIR` and
  `XDG_{CONFIG,DATA,CACHE,STATE}_HOME` at an empty `tmp/home` inside the evaluator session's `sprj-*`
  scratch (same lifetime and cleanup; nothing is copied in). Every command the RUNNER spawns gets it —
  evidence gates, failing-gate reruns, the exercise tool's `run_command`; the session itself only on
  Codex (`CODEX_HOME` stays real). Claude/agy are gates-only and say so (see docs/backends.md). Evaluator
  only (`run_role`, `role run --kind evaluator`, `eval`, the `sparra build` evaluator from config); any
  other role refuses it. A standalone `--baseline-command` runs before the session scratch exists, so it
  gets a scratch home of its own, deleted right after. `HOME` stays on the `build.env` denylist, and the layer is applied after `build.env`. Not
  command-bearing (it only redirects env values of commands that already run). **Known effects** of a
  fresh home on the judge's tools: an empty npm cache (slower installs, `npm ci` may reach the network),
  no git identity or global git config (`git commit` in a probe fails without `-c user.name=…`), version
  managers that live under `~` (nvm, rbenv, pyenv, asdf, mise) and their shims can't find their
  installs, simulators and CoreSimulator still use the real home, and a cold SwiftPM cache makes the
  first Swift gate slower. Not covered at all: `getpwuid` lookups, the Keychain, and writes through an
  absolute path — use `guardPaths` for those.
- **`evaluator.guardPaths`** (default `[]`; per run `run_role` `guardPaths` / repeatable `--guard-path`,
  added to the config list). A bounded metadata snapshot (existence, entry names, size, mtime; depth 4,
  2,000 entries; symlinks recorded, never followed; no contents read) of each path before the evidence
  gates and after the session. A change is reported as `guardedPathChanges` in the envelope and a
  `## Guarded paths changed` section in the verdict file — it never flips the verdict (another program
  may have made it) and nothing is reverted. `~` is the runner's REAL home, also under `scratchHome`.
  Evaluator only; not command-bearing (no command runs).
- **`evaluator.secondOpinion`** + **`roles.evaluatorSecond`** — an optional **second-opinion gate** on accepts (off by default). The evaluator is otherwise the *sole* quality gate, so a lenient mid-tier evaluator can quietly launder slop. When `evaluator.secondOpinion.enabled` is on, **only on a PASS verdict** (bounded cost), a second evaluator (`roles.evaluatorSecond`) on a **different backend/model** re-grades the *same* inputs; if it produces a real `fail` the accept is **demoted** to a failed round whose feedback carries the second opinion's merged, **holdout-redacted** blocking (marked as a second-opinion disagreement), and the generator patches again. **Independence guard:** the gate is a **no-op with a warning** when `evaluatorSecond` is unset **or** resolves to the *same* effective backend+model as the *actually-selected* primary evaluator (i.e. after fallback resolution) — a same-model second opinion is pointless. **Bounded / laundering-proof:** it runs only on a primary PASS and demotes **only on a real fail** — a second grade that hit a provider **limit** / **empty completion**, or whose exercise was **blocked** / was **ungraded** (all assertions un-run, or more than `evaluator.maxUnrunFraction` of them; `inspect` is exempt from the latter), is treated as *no second opinion* (accept proceeds), while a garbled, non-empty, non-limit completion that couldn't be parsed normalizes to `fail` and demotes (fail-closed). Its cost folds into the item budget like the review gate's. Best with `roles.evaluatorSecond.backend` on a *different* family than `roles.evaluator`. See [build loop](build-loop.md#second-opinion-gate-optional).
- **`build.skills` / `roles.*.skills`** — agent skills (SKILL.md) made available to a role. Builder roles (`generator`, `prototyper`) inherit `build.skills`; other roles (e.g. `evaluator`) opt in via their own `roles.<role>.skills`. Resolved from the repo's `skills/`, `~/.claude/skills`, or `~/.agents/skills` (or an explicit path). See [backends — skills](backends.md#skills). Example: `roles.evaluator.skills: ["xcodebuildmcp-cli"]` (or `["mobilebuildmcp-cli"]`) to give the iOS grader your build/run skill.
- **`docsDir`** — subfolder (relative to the repo root) for the human-facing docs Sparra manages — `PLAN.md`, `CODEBASE_MAP.md`, `CHANGELOG.md`, `HOLDOUT.md`. `""` (default) keeps them at the root; e.g. `docs` puts them under `docs/` to keep the root uncluttered. Set it at `sparra init --docs <dir>` (it's baked into `config.yaml`); `.sparra/` machinery stays put regardless.
- **Contract-evaluator verification boundary** — a Claude contract-evaluator may auto-run configured bare `build.verifyCommands` only on an isolated autonomous worktree or `role run --kind contract-evaluator --worktree`. It uses the shared strict allow-hook; chains, redirects, network/install commands, mutations, and non-allowlisted commands are not granted. In-place contract evaluation gets no grant, and Codex relies on its OS sandbox rather than hooks.
- **`build.verifyCommands`** — verification commands the **generator** may self-run (auto-approved) before finishing, so it stops "writing blind" — typecheck/test/build (e.g. `npm test`, `tsc`, `swift test`). A Bash command is auto-approved only when it **starts with** one of these **and** contains no command-chaining (`&&`/`;`/`|`), redirect, network install, mutation, or commit — so `npm test`/`tsc --noEmit` run but `npm test && rm -rf x`, `curl …`, `npm install`, `git commit` do not. Auto-approval is **deterministically enabled on any git worktree/branch boundary**: (1) the full autonomous build loop's `build.branch` (the Sparra-managed branch), and (2) a **linked git worktree** — which includes both a `unitWorktree` persistent per-unit generator tree and a `sparra eval --worktree` snapshot. On all boundary cases the allow-hook (`allowVerifyBash`) is used directly — no dependency on the `autoSupported` probe. An **in-place** `run_role` with no worktree/branch opts in separately via `allowVerify: true` / `sparra role run --verify` (generator only) — same strict allow-hook, just dropping the boundary precondition. **`unitWorktree` generators get self-verify automatically** (no `allowVerify` needed) because their workspace IS a linked worktree. **Codex** confines these to its workspace-write sandbox (no network); **Claude** has no OS sandbox, so for Claude these run with the worktree + "never commit to main" + the disqualifier list as the only guarantees (the same residual as the evaluator's exercise). Set to `[]` to disable generator self-verification. See [build loop](build-loop.md#generate). Two caveats on the generator self-verify surface (`run_role` / `sparra role run --kind generator --verify` — NOT `sparra eval`, the evaluator alias, where `--verify` is a no-op): **(a) each `verifyCommands` entry must be a single, directly matchable command** — chained/subshell forms (`(cd X && swift test)`, `a && b`) and multi-stage pipes (`a | b | c`) never match as a config entry, because the harness executor prefix-matches one bare command and any chain/pipe/redirect token disqualifies it for the no-shell executor; list `swift test` itself and point the role's workspace at the right directory instead. (The generator's call-time Bash allow-hook does support a leading literal env-var assignment and/or a trailing output-shaping filter pipe, as described above — that flexibility is allow-hook-only and does NOT affect what you write in `build.verifyCommands`.) **(b) a config-less ad-hoc run falls back to the DEFAULT `verifyCommands`** (npm/tsc/vitest/swift/cargo/go/pytest/make defaults), so a project with its own gates (`make seed`, a custom script) must declare them in `.sparra/config.yaml` `build.verifyCommands` before the generator can self-verify them.
- **`build.env`** — a string map of environment variables injected into the build's real execution surfaces: agent SDK sessions, evaluator `mcp__exercise__run_command` spawns, and the harness verify/measure command executor. Values must be strings; `FOO: 1`, booleans, objects, and null are rejected at config load with the key named. Sparra merges this map over `process.env` before injection because both shipped SDKs replace inherited env when an env object is supplied; `PATH`, auth variables, and other process env entries are always preserved — a key on the [`build.env` denylist](#buildenv-denylist) is rejected at config load, so it can never override them. Ordinary keys (`DEVELOPER_DIR`, `CI`, `TMPDIR`, …) work as before. Empty/missing `env` preserves prior behavior. `build.env` is a command-bearing field: a config that sets it needs [`sparra trust`](#repo-content-trust-sparra-trust).
- **default writable-scratch env layer (all sandboxed build sessions)** — the **evaluator**, the **contract-evaluator**, the **generator/writer**, and the **contract-negotiation** sessions run under a native sandbox / an unwritable `$HOME`, which EPERMs otherwise-innocent tooling *before any Sparra code runs*: Vitest's `node_modules/.vite-temp` + `/var/folders` temp writes, the tsx launcher's IPC socket **path** under `os.tmpdir()`, and clang's `~/.cache/clang/ModuleCache`. (The redirect fixes the socket *path*'s writability only — the sandbox still denies unix-socket `listen(2)` as **policy**; so the judge/evaluator sessions ALSO set **`SPARRA_JUDGE_SANDBOX=1`**, under which every real-CLI/tsx-subprocess suite vitest-SKIPS visibly (shared `test/helpers/judgeEnv.ts`), leaving the full suite EXPECTED green and a nonzero exit a REAL signal — no longer UN-RUN / mixed (EXCEPT the runner's own worker/reporter-RPC-timeout signature: whole files aborting on `Timeout calling "onTaskUpdate"`/`onCollected` with zero failing assertions is runner CPU saturation → UN-RUN, confirmed by an isolation re-run, never an artifact FAIL — see [backends → KNOWN RUNNER LIMITS](backends.md#known-runner-limits-cpu-saturation-flake)); see [backends → known-capability matrix](backends.md#known-sandbox-capability-matrix-surfaced-to-the-judge).) So for those sessions Sparra injects a **default env layer** (`src/build/judgeScratch.ts`, `createSandboxSessionEnv`) that redirects `TMPDIR`, `CLANG_MODULE_CACHE_PATH`, and `SWIFTPM_CACHE_DIR`. `TMPDIR` + `CLANG_MODULE_CACHE_PATH` point at a fresh **per-run writable scratch dir** (`<tmp>/sprj-<hex>/…`, regenerable), while **`SWIFTPM_CACHE_DIR`** points at a **durable, worktree-local** cache (`<tmp>/sparra-swiftpm/<hash>`, keyed on the workspace) so an **offline** `swift build` reuses what the provisioning-time **SwiftPM prewarm** (`git.provisionDeps.swiftPackages`) resolved. **Precedence** (lowest→highest): `process.env` → the scratch defaults → your `build.env` — so a `build.env` override of any of those keys still wins, unrelated process env is preserved, and (unlike `build.env`, which can be empty) the scratch keys always reach the SDK. Reviewer/contract-generator roles are untouched (they get the plain merged `build.env`, no scratch keys added). This is independent of `exercise.sandbox`: it only redirects temp/cache roots, it never widens write scope over the tracked source. See [backends](backends.md#per-role-sandbox-codex--the-worktree-safety-gate).
- **`build.extraReadDirs`** — extra directories the build (generator **and** evaluator) may **read**, beyond the work dir and repo root — added to each backend's `additionalDirectories`. For large assets you don't want in git: pre-stage them once (e.g. a face-recognition model under `~/.cache/…`) and list the dir here, so the sandboxed build reads it **without committing it or opening network**. Paths may be absolute, `~`-prefixed, or relative to the repo root. (Codex grants read+write to these within its sandbox; Claude grants read with writes still gated — treat as read-only intent.)

### Which config a role-run used (`configPath`)

Every `run_role` / `role run --json` result carries `configPath`: the absolute path of the `.sparra/config.yaml`
that was loaded, or `"defaults"` when there was none. A role-run always uses the config of the project root it was
started from. When its `workspace` is in a *different* git repo (compared by `git rev-parse --git-common-dir`, so a
linked worktree of the project counts as the same repo) that has its own `.sparra/config.yaml`, that file is NOT
applied: the result also carries `workspaceConfigPath` plus a warning and an `errors` line saying so. Start the run
from that repo's root to use its config.

### Per-run existing-suite override (`existingTestCommand`)

An evaluator role-run can replace `exercise.existingTestCommand` for one run: `--existing-test-command "<cmd>"`
(CLI `role run --kind evaluator` / `eval`) or `existingTestCommand` (MCP `run_role`). It feeds both the harness
evidence bundle and the judge's EXISTING TEST SUITE line; `""` runs no existing suite. A non-empty value runs even
when the project is not in `existing` mode or `runExistingTests` is off, and must pass the same rule as a contract
verify line (a known runner or a `build.verifyCommands` entry, no chaining/redirect, no `.sparra/` operand) or the
run is refused before any backend call. The config file and the loaded config are not changed.

## Role scratch & disk space (`scratch`, `disk`)

Every sandboxed role session (generator, contract negotiation, evaluator, contract-evaluator) gets
its own scratch root `$TMPDIR/sprj-<8hex>/` with `tmp/` (the session's `TMPDIR`),
`tmp/clang-module-cache/` (inside `TMPDIR`, which Codex's `workspace-write` sandbox makes writable)
and `swiftpm/`. A Swift build inside a role writes 10–40 GB there, and an
isolated `make verify` copy a contract asks for (`cp -R … "$(mktemp -d)"`) lands there too.

- **Deleted when the session ends** — success, failure, limit, cancel or throw (`runSession`'s
  `finally`), and on process exit / SIGINT / SIGTERM / SIGHUP. Nothing Sparra keeps reads from it:
  traces, verdicts and reports live under `.sparra/`. Keep it with `scratch.keep: true` or
  `SPARRA_KEEP_SCRATCH=1`.
- **Owned** — `.sparra-owner.json` at the root records the creating pid + host. A `kill -9` leaves an
  orphan; the startup sweep (always on unless `scratch.keep`) and `sparra gc` delete folders whose owner pid
  is gone, and owner-less folders (from an older Sparra) once idle 6h (`gc --older-than` overrides). A folder
  whose owner is running is never touched. New scratch roots are created mode `0700`.
- **Only your own folders can be orphans** — the temp dir is shared, so a `sprj-<8hex>` name proves
  nothing. A folder counts as `orphan` (deletable) only when it is a real directory (lstat — not a
  symlink), owned by the current uid, and its owner file, if present, is a regular file owned by the
  current uid. Anything else is reported as **`foreign`** — a symlink, another user's folder, or a
  symlinked / other-uid owner file — and is **never deleted** by the startup sweep or `sparra gc`
  (gc lists it with size 0 and does not walk it). Remove a foreign entry by hand if it is yours.
- **Roles may clean up** — a Claude role's `rm -rf "$TMPDIR"/<name>` (operands strictly inside its
  scratch `TMPDIR`, no chaining) is auto-approved instead of going to the permission classifier.
  Grammar: `rm` with only `-r`/`-R`/`-f` flags, each operand `$TMPDIR/<rel>` (also `"$TMPDIR"/…`,
  `"$TMPDIR/…"`, `${TMPDIR}/…`) or an absolute path under the scratch dir. `<rel>` uses only
  `[A-Za-z0-9._+*@-/]` (a trailing glob such as `m10-verify.*` is fine) and has **no** `.`/`..`
  segment and **no** segment that starts with `.` and carries a glob character (`.*`, `.?`, `.[a-z]*`
  — under bash 3.2 / `sh` a `.*` segment matches `..` and would climb out of the scratch). The bare
  scratch root (`$TMPDIR/*`) is never approved. Anything else falls back to the permission mode.
- **`sparra gc [--yes] [--older-than <hours>] [--json]`** lists every scratch with its state and size;
  dry-run by default. It also lists, read-only and biggest first, the build folders (`node_modules`,
  `.build`, `DerivedData`, `build`, `dist`, `target`) inside this repo's registered unit worktrees, with
  the `sparra role rm-worktree --name <n>` command that would remove each worktree. gc never deletes
  them, with or without `--yes`. A matched folder holding any git-tracked file (a source `src/build`)
  is source, not build output: skipped and not searched further (one bounded `git ls-files` per
  worktree); when git can't answer, that worktree's `build`/`dist`/`target` matches are skipped and
  `node_modules`/`.build`/`DerivedData` kept. Measuring is time-bounded (`partial` when the budget runs out) and never
  follows a symlink; `--json` carries `buildDirs`, `buildDirsPartial` and `removeCommands`.
  gc then also lists, read-only and biggest first with size and last-modified time, the **temp-dir
  build folders**: folders directly in `os.tmpdir()` or `/tmp` (realpath'd, scanned once each), or one
  level below a folder there, of at least **256 MB** (`TEMP_BUILD_DIR_MIN_BYTES`). They are recognised
  by content — Xcode derived data (a `Build/` dir plus a `ModuleCache.noindex/` dir or an `info.plist`
  file; kind `xcode-derived-data`), SwiftPM (named `.build`, or a `workspace-state.json` file next to a
  `checkouts/` or `repositories/` dir; `swiftpm`) — or by the names above (`name`); a matched folder is
  not searched further. Only real directories owned by your uid count (no symlink is followed, markers
  included), and `sprj-*` scratch is skipped. **These are not Sparra's to delete**: nothing proves what
  made them, so gc never deletes them (with or without `--yes`) and prints no command — check what made
  one before removing it. The scan has its own 5 s budget (after the worktree listing, which keeps
  its own), the real bound. It looks at the direct entries of every root first (those matches are
  sized next), then the second level, one folder from each root in turn. Per root it looks at up to
  50,000 direct entries and 200,000 second-level ones, at most 50,000 in any one folder, so on a
  crowded temp dir the time budget is what can stop the search, not an entry cap. Past any bound (time, an entry cap, 50 rows) the listing says
  `PARTIAL`: some folders may be missing and sizes may be lower bounds. `--json` carries `tempBuildDirs` (`dir`, `kind`, `sizeBytes`,
  `mtimeMs`, `partial?`) and `tempBuildDirsPartial`. `SPARRA_TEMP_BUILD_DIRS_ROOTS` replaces the roots
  (a `:`-separated list) or turns the scan off (`off`; the test setup does this).
- **Disk preflight** — before a session launches, free space on the temp and workspace volumes is
  checked: below `disk.warnFreeGb` it warns, below `disk.minFreeGb` the role is refused. Only then (an
  `ok` check measures nothing) the message names the three biggest unit-worktree build folders with
  their sizes and the `rm-worktree` command, names the biggest temp-dir build folder (size + path, as
  not Sparra's to delete — check before removing it; measured under the temp scan's own budget),
  mentions `sparra gc --yes` only when gc's orphan scan has something to reclaim, and points at
  `sparra worktree prune --merged --yes`.

Unit worktrees (`--unit-worktree` / `run_role` `unitWorktree`) are the other large consumer (10–14 GB
each with `.build`). Remove one after its unit merges with `remove_unit_worktree` /
`sparra role rm-worktree`, or all merged ones with `sparra worktree prune --merged [--into <ref>] [--yes]`.
A unit counts as merged into the default branch, the HEAD of the checkout it was cut from (an
integration branch), or `--into`. A `state.json` registry record that does not re-derive from its
name and git (branch `sparra/<name>`, a source that is a real git repo's top level, the name-derived
sibling of that source as dir, and that source's `git worktree list` showing the dir as a linked
worktree on that branch) is refused and never removed — see [phases](phases.md).

## Repo-content trust (`sparra trust`)
`.sparra/config.yaml` is git-tracked, so a cloned repo or a PR branch can carry config that Sparra
would run **as you, with your full environment**. Sparra therefore treats repo content as untrusted
input until you approve it:

- **The trust gate (`src/trust.ts`).** These **command-bearing fields** are hashed — a canonical
  sha256 over their values **as written in the file** (never the merged defaults; key order and YAML
  layout don't matter): `scriptHooks`, `build.verifyCommands`, `build.env`, `format.command`,
  `measure.command`, `exercise.existingTestCommand`, `exercise.web.startCommand`,
  `exercise.ios.simulatorEnv` (it names a variable injected into every gate and session; the pool
  list `exercise.ios.simulators` is inert, charset-checked data that must match a real simulator, so
  it is not hashed). A field counts only
  when it carries something (a blank string, `[]`, `{}`, or a `scriptHooks` map whose events are all
  empty does not). A file that sets **none** of them needs no trust — behavior is unchanged, and the
  defaults' own `verifyCommands` don't count. Otherwise every command that loads the config for real
  work — every phase (`orient`/`plan`/`build`/…), `role run`, `eval`, `measure`, the MCP `run_role` / `remove_unit_worktree` tools, `gc --yes` and
  `worktree prune --yes` — refuses with `config not trusted: … sets command-bearing field(s) … Review
  it with \`sparra trust\` …` unless the hash is in your trust store. The one enforcement point is
  `loadCtx` / `loadCtxForRole` (`src/context.ts`), before any hook, command, probe or session runs.
- **Read-only surfaces keep working untrusted** and run no config command: `status`, `trace`, `gc`
  and `worktree prune` (dry runs), `trust`, `help` / `--help`.
- **The store** lives outside the repo: `$SPARRA_TRUST_FILE` if set, else
  `$XDG_CONFIG_HOME/sparra/trust.json`, else `~/.config/sparra/trust.json` (written `0600`). It is
  keyed by **hash**, not path — the same approved config in a unit/build worktree or a second clone
  is trusted too. A corrupt store trusts nothing (fail closed) and is never overwritten.
- **`sparra trust`** prints the command-bearing fields with their values, the hash, and whether it is
  trusted (a dry run — writes nothing). `sparra trust --yes` records the hash; `sparra trust --revoke`
  removes it. **Any edit to a command-bearing value changes the hash and needs re-trust**; editing
  any other knob (e.g. `build.maxRoundsPerItem`) does not.
- **`sparra init`** auto-trusts only a config **it writes itself** (it writes
  `build.verifyCommands` — derived from the project's files, or the default list — so their hash is recorded). It never trusts a pre-existing config — `init`
  in a clone leaves a command-bearing config untrusted and tells you to run `sparra trust`.

### `build.env` denylist
`validateBuildEnv` rejects, with a config error naming the key, any `build.env` key (matched
case-insensitively; the one shared list is `deniedBuildEnvKeyReason` in `src/build/env.ts`) that is:
`PATH`, `HOME`, `SHELL`, `BASH_ENV`, `ENV`, `NODE_OPTIONS`, `NODE_PATH`, `PYTHONPATH`, `PYTHONSTARTUP`,
`RUBYOPT`, `PERL5OPT`; prefixed `LD_`, `DYLD_`, `GIT_`, `ANTHROPIC_`, `OPENAI_`, `CODEX_`, `CLAUDE_`,
`npm_config_` or `SPARRA_`; suffixed `_BASE_URL`, `_API_KEY` or `_TOKEN`; a proxy variable
(`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, any case); or not a valid name (empty, or
containing `=`). Ordinary keys such as `DEVELOPER_DIR`, `CI` or `TMPDIR` still work.

### Harness commits: hookless, and never the control files
- **Hookless.** Every commit Sparra itself makes — `git.autoCommit` (`commitItem`),
  commits and rebases, the best-round snapshot refs (`commit-tree` + `update-ref`, so not even a
  `reference-transaction` hook fires) — runs with
  `-c core.hooksPath=/dev/null` (and `--no-verify` on commits/merges) through the one helper
  (`hooklessCommit` / `NO_HOOKS_CONFIG` in `src/util/git.ts`), so a `pre-commit`/`commit-msg`/
  `post-commit` hook resolved via `core.hooksPath` (e.g. a generator-writable husky dir) never runs
  as you. Your own `git commit`s are unaffected.
- **Control files are never auto-committed.** `commitItem` and `commitUnit` exclude every path under
  `.sparra/` — the tracked control files `config.yaml`, `prompts/**`, `calibration/**` (and its
  `.gitignore`) — exactly like the holdout. A generator's edit to one is left **uncommitted** in the
  worktree, reported (`uncommittedControlFiles`) with a warning naming each path, so you decide. `reflect --apply` writes
  prompts and never commits, so it is unaffected.
- **Symlinks in repo content are not followed out.** A skill whose `SKILL.md`, or any file in its
  dir, is a symlink resolving outside the skill dir (or a repo skill dir that links out of the repo)
  is rejected with a warning, and the skill plugin copy never dereferences links (escaping ones are
  skipped) — each file is read only after the check (`src/util/symlink.ts`).

## Script hooks (`scriptHooks`)
User-configurable **external scripts** run at harness lifecycle points. `{}` (default) — a config
without a `scriptHooks` key, or with it empty — runs zero hooks and is byte-identical to today.
This is the config surface + runner (`src/scriptHooks.ts`). The fire points are
`onPhaseStart`/`onPhaseEnd` around any hookable CLI phase (`orient`, `plan`, `prototype`, `freeze`,
`build`, `reflect`, `batch`) — see [docs/phases.md](phases.md#script-hooks-fire-points). The
run/unit/decision events (`onRunStart`/`onRunComplete`/`onUnitStart`/`onUnitComplete`/
`onDecisionParked`) fired only from `sparra conduct` and were removed with it (2026-11-28): a config
naming one loads, the event is dropped, and it is always named in the one removed-config warning (see the
"Removed with `sparra conduct`" entry above). Do not confuse this with `src/sdk/hooks.ts`, the
unrelated Claude Agent SDK per-tool-call permission decider — different concept, kept under the
distinct `scriptHooks` name to avoid colliding with it. Also distinct from the HTTP **bridge's own
events log** (a separate, bridge-owned feature built elsewhere — see docs/http-bridge.md) —
`scriptHooks` runs YOUR scripts; the bridge events log just records what happened.

```yaml
scriptHooks:
  onPhaseStart:
    - "notify-send 'Sparra phase starting'"      # plain string spec: argv-tokenized, no shell
    - run: ./scripts/preflight.sh
      required: true                              # a non-zero exit/timeout GATES the phase (before-event only)
      timeoutSec: 60
      cwd: /path/to/project
  onPhaseEnd:
    - "./scripts/notify-done.sh"                  # after-event: best-effort, never gates
```

**Events** (exactly these two — an unknown name is rejected at config load; a removed conduct-only
event is dropped with the one warning instead):
- **Before-event** — `onPhaseStart`. Awaited; a `required: true` hook
  that exits non-zero or times out **stops the rest of that event's hooks** and gates the phase (the
  phase body does not run). A non-required failure only warns and continues.
- **After-event** — `onPhaseEnd`. Every hook
  is awaited and run regardless of prior failures; a failure (even `required: true`) only logs a
  warning and never gates — gating a lifecycle step that has already completed is meaningless.

**Hook spec** — either a bare command **string** (argv-tokenized on whitespace, **no shell** — no
`&&`/`;`/`|`/redirects/expansion) or an object:
- `run` (string, required) — the command.
- `required` (boolean, default `false`) — only meaningful on a before-event; see above.
- `timeoutSec` (number) — per-hook timeout override; default reuses the harness executor's
  `EXEC_TIMEOUT_MS` magnitude (5 minutes).
- `cwd` (string) — spawn working directory. Precedence: `spec.cwd` > the lifecycle context's `root`
  > `process.cwd()`.

**Env vars + stdin contract** — each hook gets the parent environment plus `SPARRA_HOOK_EVENT`
always, and — only when the corresponding context field is present for that call —
`SPARRA_HOOK_PHASE`, `SPARRA_HOOK_ROOT`, `SPARRA_HOOK_RUN_ID`, `SPARRA_HOOK_RUN_DIR`,
`SPARRA_HOOK_UNIT`, `SPARRA_HOOK_STATUS`, `SPARRA_HOOK_DECISION_SEQ`, `SPARRA_HOOK_DECISION_KIND`.
The full lifecycle context is ALSO written to the hook's **stdin** as one JSON line (then stdin is
closed) — this is the only place `question` (parked-decision text) appears; it is deliberately never
put in an env var. A hook that doesn't read stdin is unaffected. Output (stdout+stderr) is captured
but capped (reusing the harness executor's `EXEC_OUTPUT_CAP` magnitude) so a chatty hook can never
balloon memory.

**Safety** — hooks are **not** routed through the harness verify executor's argv[0] allowlist
(`build.verifyCommands`'s safety rules); the protections applied are: the
[trust gate](#repo-content-trust-sparra-trust) (a config that sets `scriptHooks` runs nothing until
its hash is approved with `sparra trust --yes`, so a cloned repo's hooks never run unreviewed), no
shell, a per-hook timeout, and the output cap.

## On-disk artifacts
The filesystem is the source of truth and the only shared state — inspectable, diffable, resumable.

The human-facing docs sit at the project root by default; set **`docsDir`** (or
`sparra init --docs <dir>`) to tuck them into a subfolder like `docs/` and keep the
root clean. `.sparra/` machinery is unaffected.

```
your-project/
├─ CODEBASE_MAP.md     # Phase 0 (existing only)   ┐
├─ PLAN.md             # the living plan (Phase A)  │ at the root, or under
├─ HOLDOUT.md          # evaluator-only (isolation) │ docsDir/ when set
├─ CHANGELOG.md        # every deviation            ┘
├─ prototypes/         # throwaway prototypes (greenfield)
└─ .sparra/
   ├─ config.yaml      # every knob
   ├─ state.json       # phase machine + per-item status/cost/tokens + session ids (resume) + persistent unit-worktree registry (name→dir/branch/src) + `build.activeBuild` {pid,startedAt} while a `sparra build` runs
   ├─ memory.md        # human-facing view of the cross-run learnings (capped); the `memory.retrieval: recent` source
   ├─ memory.jsonl     # structured learning records (append-only, uncapped; ids/paths/provenance); the `relevant` source
   ├─ environment.md   # optional user/reflect-authored environment notes injected into writer prompts
   ├─ frozen/          # PLAN.frozen.md, CODEBASE_MAP.frozen.md, HOLDOUT.frozen.md (build input)
   ├─ snapshots/       # timestamped PLAN/MAP checkpoints
   ├─ workitems/       # decomposition (items.json)
   ├─ critiques/       # auto-persisted contract-evaluator critiques (thread back via priorCritiquePaths)
   ├─ reviews/         # build-loop reviews (<item>.rN.review.md) + role-run reviewer findings
   │                   #   (role-run-reviewer-<stamp>.review.md → `reviewPath`)
   ├─ gen-reports/     # each role-run generator's final report (→ `generatorReportPath`); a loop
   │                   #   evaluator with no reportPath defaults to the unit's newest one
   ├─ briefs/          # unit BRIEFS — the input a conductor hands a role (`--brief <file>`)
   ├─ contracts/       # negotiated "done" contracts
   ├─ verdicts/        # evaluator scores + assertion pass/fail with evidence (holdout-redacted).
   │  ├─ <run>/<item>.rN.verdict.md         #   autonomous build runs — RUN-SCOPED subdir so reused
   │  │                #   item ids never clobber a prior run; a resumed run reuses its own subdir
   │  └─ role-run-<role>-<stamp>.verdict.md #   interactive/loop role-runs auto-persist here (no `out`
   │                   #   needed) under a unique name, so `sparra reflect` gets evaluator evidence
   ├─ evidence/        # HARNESS EVIDENCE bundles (JSON): the gates the runner ran in the graded
   │  ├─ <run>/<item>.rN.evidence.json      #   workspace for an evaluator (exit codes, timeouts,
   │  ├─ <run>/<item>.rN.cmdK.log           #   refusals, failure-aware excerpts, reruns, gate-dirtied
   │  ├─ <run>/<item>.rN.cmdK.rerun.log     #   files — restored only in a linked worktree, else left
   │  │                #   as they are: `gateDirtied[].outcome`); beside each JSON, every command's FULL output
   │  │                #   log (cmdK = its 1-based slot; .rerun = its one rerun), capped at 2,000,000
   │  │                #   chars (EVIDENCE_LOG_CAP; over it: head + end around a truncation marker);
   │  │                #   evaluator-only like the bundle (forbid roles are denied .sparra/)
   │  └─ role-run-<role>-<stamp>.evidence.json #   (+ its .cmdK.log files). Written when the
   │                   #   evaluator ran in `evidence` mode (evaluator.mode; `auto` on Codex/agy)
   ├─ interactive/<run>/<item>/  # human-in-the-loop steering folders (`build --step`):
   │                   #   pause.md (redacted), decision.json, feedback.md — see build-loop.md
   ├─ reports/<run>/<item>.stop.md  # STOP REPORT — a terminal non-pass BUILD item's structured
   │                   #   halt record (stop reason + tripped cap/value, best score+round, which
   │                   #   round's code the workspace holds after the best-round ratchet, spend,
   │                   #   artifact location, unresolved blocking + failed assertions, next action).
   │                   #   Holdout-safe (redacted Verdict fields only); absent for accepted items.
   ├─ reports/<run>/run.stop.md  # RUN STOP SUMMARY — written when a run cap (maxBudgetUsdPerRun /
   │                   #   maxWallClockMinutesPerRun) stopped the build: cap + value, checkpoint,
   │                   #   total spend + active wall-clock, completed / halted / untouched (pending)
   │                   #   / other terminal items, next action.
   ├─ proposals/       # out-of-scope changes logged for you (brownfield)
   ├─ prompts/         # editable role system prompts (reflect diffs these); seeded from the
   │  ├─ <role>.md     #   built-in defaults at init — can go stale as Sparra improves. Compare/
   │  └─ .baseline.json#   adopt with `sparra prompts status` / `sparra prompts sync`. Tighten with
   │                   #   `sparra prompts audit` (review files land in prompts/audit/<role>.md).
   │                   #   .baseline.json records the default hash last seeded/synced per role, so
   │                   #   drift is classified 3-way (stale/local/conflict) — a dotfile, not a role.
   ├─ calibration/     # good/ vs slop/ reference samples the evaluator always reads
   ├─ reflect/         # proposed prompt diffs awaiting approval (+ a run's upstream.md = harness findings)
   ├─ measure/         # post-accept QA metrics: baseline.json + rendered per-run regression reports
   ├─ traces/<run>/    # full transcripts per role, as markdown
   │  └─ session-costs.jsonl  # (traces/ root) role-run + build-loop generator sessions' running
   │                   #   cost/token totals, so a resumed run counts its own `costUsd` (numbers + ids only)
   ├─ runs/            # batch summaries + per-item ATTEMPT LEDGER:
   │  └─ <run>/<item>/attempts.jsonl  # append-only per-round record (round, kind initial/patch/pivot,
   │                   #   decision, score/verdict, redacted reason, cost, lineage, snapshotRef +
   │                   #   the terminal record's best-round `restore`) — reconstructable
   │                   #   attempt history; inspect with `sparra status --attempts`
   ├─ loop/            # /sparra-loop conductor loops — ONE dir per loop (a feature or batch of
   │  └─ <loop-id>/    #   units); a project accumulates many, a resumed loop reuses its own:
   │     ├─ PLAN.md    #   written by the conductor: title, units table, standing rules, Handoff
   │     └─ ledger.jsonl #  written by the runner: one line per role-run given `loop`/`--loop`
   │                   #   (role, backend/model, session, ok, cost, verdict/critique/out path,
   │                   #   contract path + hash, pass/score) — paths/metadata only; read by
   │                   #   `sparra loop trailer`, `sparra trace` and the companion mod
   └─ cycles/<n-slug>/ # archived past plan→build cycles (PLAN, HOLDOUT, contracts, verdicts, …) — see `sparra new` / `sparra finish`
```

**Git refs (outside `.sparra/`).** The best-round ratchet (`build.roundSnapshots`) stores one commit
per evaluated round under the hidden, Sparra-owned ref namespace
**`refs/sparra/snapshots/<runId>/<itemId>/r<N>`** — in the repo's shared ref store (visible from every
worktree), never on a branch, never pushed by a plain `git push`. List them with
`git for-each-ref refs/sparra/snapshots`; read one with `git show <ref>:<path>`. They are pruned per
item once it is committed, and wholesale by `sparra clean --yes` / `sparra finish --teardown`; Sparra
never writes or deletes any ref outside this namespace.

### Durable vs. volatile `.sparra/` (sharing config across machines)

`sparra init` writes a **Sparra-owned nested `.sparra/.gitignore`** — a **fail-closed allowlist**:
it ignores everything under `.sparra/` and then re-includes only the **durable** set, so the
machine-local and holdout-bearing rest (and *any future dir*) stays ignored by construction. It is
written **only when absent** — a `.sparra/.gitignore` you have edited is never overwritten.

| | Rides git (durable, shareable) | Stays local / never committed (volatile) |
|---|---|---|
| **Contents** | `.gitignore`, `config.yaml`, `prompts/` (incl. `.baseline.json`), `calibration/` | `state.json` (machine-local absolute paths), `environment.md`, `memory.md`, `memory.jsonl`, `frozen/` (holds `HOLDOUT.frozen.md`), `traces/`, `verdicts/`, `runs/`, `loop/`, `conduct/`, `reflect/`, `cycles/`, `snapshots/`, `briefs/`, `contracts/`, `critiques/`, `evidence/`, `reviews/`, `gen-reports/`, `proposals/`, `workitems/`, `measure/`, and **any future dir** |
| **Why** | role/model config + prompt overrides + taste samples are the same everywhere | absolute paths, per-machine toolchain, and every **holdout-derived** artifact must not travel |

**Working across machines.** Commit the human-facing docs (`CODEBASE_MAP.md`, `PLAN.md`,
`CHANGELOG.md`) plus the durable `.sparra/` set, and a second machine picks up your config with no
`sparra init` reconfiguration. To opt in, **drop any top-level `.sparra/` ignore line** in your
project's root `.gitignore` (Sparra never edits your top-level `.gitignore`); the nested allowlist
then keeps the volatile set ignored on its own. **Never commit `HOLDOUT.md`** — it is evaluator-only,
and `sparra finish` **refuses to land** while a tracked `HOLDOUT.md` would ride into a PR/merge.

Beyond the per-project `.sparra/`, reflect keeps a **user-level inbox** for findings about *Sparra
itself* — `~/.sparra/reflections/` (override the root with the **`SPARRA_HOME`** env var). Each
`sparra reflect` that surfaces a harness-level finding drops a uniquely-named file there, with each
finding under its own `###` heading. From the Sparra repo, `sparra reflect --upstream` lists every
finding **ranked by recurrence** — a finding that recurs across runs bumps a `×N` counter instead of
duplicating, and higher `×N` sorts first — each with a global 1-based index; triage them individually
with `--done <ids>` / `--wontdo <ids>`
(comma-separated indices from the listing; optional `--reason "<text>"`), which moves each marked
finding to `archive/<file>` under a disposition marker and leaves the un-triaged ones to resurface next
run. `--upstream --clear` (no triage flags) archives ALL inbox files at once.
See [phases](phases.md).

`memory.md`, `memory.jsonl`, `CHANGELOG.md`, `CODEBASE_MAP.md`, `config.yaml`, `calibration/`, and `prompts/`
persist across cycles; the rest of the working set is archived per cycle by `sparra new` (or
`sparra finish`). Each `cycles/<n-slug>/` now also includes the cycle's archived **`HOLDOUT.md`**
(moved out of the live tree so a stale per-cycle holdout never bleeds into the next cycle).

## Prompt drift (`sparra prompts status` / `sync`)
`init` snapshots the defaults to `.sparra/prompts/<role>.md`, and `.baseline.json` records the hash
of the default text last seeded/synced per role. `sparra prompts status` classifies each role
**three ways** against the current default using that baseline:

- **`same`** — disk matches the current default (nothing to adopt).
- **`stale`** — disk still matches its baseline but the default moved past it (a newer default is
  available; **safe to adopt** — you never edited it).
- **`local`** — you (or `reflect`) edited it; the default is unchanged (no update available).
- **`conflict`** — both your copy AND the default moved (adopting would discard your edit).
- **`drifted`** — drifted but with **no baseline entry** (a legacy project inited before baselines):
  unclassifiable, never guessed.
- **`missing`** — the file is absent.

`sync` respects that classification so it never silently clobbers a local edit:

- `sparra prompts sync` (no flags) → adopts **`stale` only** (the safe ones); `local`/`conflict`/
  `drifted` roles are left on disk and reported as skipped (force them explicitly).
- `sparra prompts sync --role <r>` → force-overwrites that one role regardless of state (DISCARDS
  local edits).
- `sparra prompts sync --all` → overwrites every non-`same` role (strong discard warning).

Any sync refreshes `.baseline.json` for the roles it writes, so an immediate re-`status` reads
`same`. A newer-default (`stale`) prompt is also surfaced once on the **build** and **role-runner /
`sparra eval` / `sparra-loop`** paths (see [build-loop](build-loop.md) / [phases](phases.md)).

## Auditing prompt conciseness & readability (`sparra prompts audit`)
`reflect` APPENDS to role prompts, so the built-in defaults ratchet up over cycles. `sparra prompts
audit [--role <r>] [--apply] [--backend b] [--model m] [--effort e]` checks whether each prompt's
wording can be **lower-redundancy and more readable without losing any rule** — cut duplication and
padding (not structure), then format what remains for fast parsing by humans and models (one idea per
bullet/line, blank lines between distinct rules). Conciseness here means low redundancy, not terseness.

- Per role it resolves the EFFECTIVE prompt (on-disk `.sparra/prompts/<role>.md` if present, else
  the built-in default), runs the read-only `prompt-auditor` on that text, and writes a review to
  `.sparra/prompts/audit/<role>.md` with size before→after (chars + approx tokens), a per-rule
  coverage report (where each rule is `preservedIn` the tightened text, or `dropped`),
  `droppedNothing`, and the tightened proposal. With no `--role` it audits every role.
- The auditor run defaults to the `reflector` role's backend/model/effort (no new config key);
  `--backend`/`--model`/`--effort` override it.
- **`--apply` is FAIL-CLOSED behind a coverage cross-check** (the harness verifies coverage; it does
  not trust the model's flag): a prompt is overwritten ONLY when `droppedNothing === true` AND the
  tightened text is non-empty AND `coverage` is a non-empty array with NO `dropped` entry. Any other
  shape (false/missing `droppedNothing`, unparseable JSON, empty tightened, empty coverage, or a
  dropped rule) is SKIPPED, leaving the prompt byte-identical. Without `--apply` it is report-only.
- **Plus an INDEPENDENT verifier pass (on `--apply` only).** The coverage cross-check trusts the
  auditor's OWN enumeration of the original's rules — so a rule the auditor simply MISSES (never
  lists) looks fully covered, and `--apply` could silently drop it. To close that gap, once the
  coverage guard passes, a SEPARATE read-only `prompt-audit-verifier` run is given the ORIGINAL and
  the TIGHTENED text and INDEPENDENTLY re-enumerates the original's rules (NOT from the auditor's
  coverage), returning `{ "complete": boolean, "missing": [{"rule"}] }`. The prompt is overwritten
  ONLY if the verifier reports `complete: true` with an empty `missing`; otherwise (incomplete,
  missing rules, or unparseable) it is SKIPPED with a distinct "verifier flagged N missing rule(s)"
  reason and left byte-identical. The verifier runs ONCE per applied role; report-only and
  `--source default` never invoke it. Its outcome is recorded in the per-role review file.
- Safety: the audit operates ONLY on role-prompt text — it injects no holdout/memory/plan and the
  auditor is read-only (the prompt is passed inline; it has no Write/Edit/Bash tools).

## Resuming
`sparra resume` continues whatever phase you're in, purely from `.sparra/state.json` + the artifacts. Re-run `sparra build` to resume an interrupted build — passed items are skipped; `BUDGET_EXCEEDED`/`abandoned` items are skipped too.
