---
name: sparra-setup
description: >-
  Interactively set up or revise `.sparra/config.yaml` for the project you're in: detect the
  project and the agent CLIs on this machine, then walk role by role (planner, decomposer,
  contract generator/evaluator, generator, evaluator, reviewer, …) deciding backend, model and
  effort together, plus the evaluator mode (`auto` / `evidence` / `exercise` / `inspect`), exercise
  mechanism, verify commands, budgets, review and commit settings, then write and validate the
  config. Use when the user says "set up sparra", "configure sparra for this project", "walk me
  through the sparra config", "which models should each role use", or opens a repo with no
  `.sparra/config.yaml` and wants to start using Sparra.
---

# sparra-setup — guided config for the current project

Walk the user through `.sparra/config.yaml` one decision at a time, recommending a default for each
and saying why. The user decides; you write the file at the end.

For what a knob does, read [configure.md](../sparra/subskills/configure.md) and
`docs/configuration.md` in the Sparra repo. This skill is the order of the decisions and the
judgment for each, not a second reference.

## Ground rules

- **Ask, don't assume.** One topic per question. Use your host's question tool if it has one
  (Claude Code: AskUserQuestion), with your recommendation first and marked. Batch only choices that
  don't depend on each other.
- **Never invent model ids.** Offer only what this machine reports: `agy models` for Antigravity,
  the Claude aliases `opus | sonnet | haiku | fable`, and Codex ids found as described in §1 (or that
  the user names). If unsure whether an id exists, ask.
- **Never approve trust on the user's behalf.** Writing a command-bearing field (`build.verifyCommands`,
  `build.env`, `scriptHooks`, `format.command`, `measure.command`, `exercise.existingTestCommand`,
  `exercise.web.startCommand`, `exercise.ios.simulatorEnv`) means every `sparra` command refuses until the human runs
  `sparra trust` (review) and `sparra trust --yes`. Tell them; don't run `--yes`.
- **Keep the file minimal.** Write only what differs from the defaults or what the user will want to
  see and edit (the full `roles` block always). Don't copy retired or removed keys forward.
- Don't read `.sparra/HOLDOUT.md` or `.sparra/frozen/HOLDOUT.frozen.md`.

## 1. Survey (no questions yet)

Run these and summarize in a few lines:

- **Project root and state:** `git rev-parse --show-toplevel`; does `.sparra/config.yaml` exist?
  If so, read it: this becomes a revision of the existing choices, not a fresh setup.
- **Project kind:** greenfield or existing code, and the toolchain:
  - `package.json` scripts (`test`, `typecheck`, `build`, `lint`)
  - `Package.swift`, `Project.swift` (Tuist), `project.yml` (XcodeGen), `*.xcodeproj`
  - `pyproject.toml`, `Cargo.toml`, `go.mod`, `Makefile`
  - a web app (a dev-server script, a framework config)
- **Available backends:**
  - `claude` (this host, or the `claude` CLI)
  - `codex --version`, plus `~/.codex/auth.json` for auth
  - **Codex model ids** (Codex has no list command): read `model` and each `[profiles.*] model`
    from `~/.codex/config.toml` when present. Failing that, scan sibling projects'
    `.sparra/config.yaml` files (`../*/.sparra/config.yaml`) for codex model ids already in use and
    offer those labelled "in use elsewhere". Otherwise ask the user for the id.
  - `agy --version` and `agy models`
  - **Apple projects:** check both `command -v mobilebuildmcp` and `command -v xcodebuildmcp`
    (MobileBuildMCP installs as `mobilebuildmcp`); `exercise.ios.cli` is whichever exists,
    `mobilebuildmcp` first (`sparra init` writes it the same way)
  - a local OpenAI-compatible server only if the user mentions one
- **Sparra itself:** `command -v sparra` (in the Sparra repo, `npm link` puts it on PATH). If `.sparra/` is absent, ask before
  running `sparra init` (add `--docs <dir>` if they keep planning docs elsewhere). `init` writes a
  minimal config (verify commands derived from the project's files) and trusts the config it wrote.

## 2. How Sparra will be used

Ask first, since it shapes everything after:

- **Driving:** autonomous `sparra build`, interactive `/sparra-loop`, or both.
- **Spend model:** pay-per-token API (USD caps are meaningful) or subscriptions (Codex/agy report
  tokens, not dollars, so a token cap is the real bound).
- **Model families:** which they want to use at all. Cross-family judging is the core idea, so if
  only one family is available, say plainly that grades will be same-family.

## 3. Roles

Walk the roles in this order. For each one, decide backend + model + effort in a single question,
offering a recommended pick. Group the cheap supporting roles into one question if the user
prefers.

| Group | Roles | Guidance |
|---|---|---|
| Plan | `orienter`, `planner`, `decomposer`, `prototyper` | Planning is collaborative; keep `planner`/`decomposer` on a strong model. `orienter` and `prototyper` can be cheaper. |
| Contract | `contractGenerator`, `contractEvaluator` | Contract critique is token-heavy. Put `contractEvaluator` on a different family from the generator at lower effort; save the strongest judge for the artifact. |
| Build | `generator`, `evaluator` | The central split: **the evaluator must be a different family from the generator.** Strongest available models here. |
| Gates | `reviewer`, `evaluatorSecond` (optional) | `reviewer` on a third family if available, else different from the generator. `evaluatorSecond` only if the second-opinion gate is on (§5), and different from `evaluator`. |
| Housekeeping | `committer`, `reflector` | `committer` cheap (or `git.agentCommits: template`, no model). `reflector` strong. |

Per-role extras, offered only when relevant:

- **Effort:** `low | medium | high | xhigh | max`. On `agy`, a model id with an effort suffix
  (`…-high`, `…-medium`) must be given the **matching** `effort`, or the run is refused before any
  model call. Codex judges: `medium` is usually enough.
- **`fallback`** (limit-triggered backup, ideally another family) for unattended builds; pairs with
  `build.autoRestart`.
- **`escalation`** + `build.escalateAfterRounds` on the generator: switch to a stronger model after N
  failed rounds.
- **`generatorLocal`** + `baseUrl` for a local model on trivial items.
- **`sandbox: danger-full-access`** on a Codex *writer* only for native toolchains (Xcode); it is
  honored only in a linked worktree.

## 4. Evaluator: mode and exercise

`evaluator.mode` sets how the judge gets its evidence. It never changes what "done" means.

| Mode | What the judge does | Recommend when |
|---|---|---|
| `auto` (default) | Picks per attempt: `evidence` for a Codex (OS-sandboxed) judge on Swift/Xcode without `danger-full-access` when there's a command to run; else `exercise` on Claude, for `web`/`ios`/`computer-use`, or when the contract has no commands to run; otherwise `evidence` | Almost always. It also adapts after a backend fallback. |
| `evidence` | The harness runs the contract's verify commands first, then the named gates and the existing suite, unsandboxed (a failing gate gets one rerun; fail-then-pass is FLAKY), and hands the judge a `[HARNESS EVIDENCE]` bundle; the judge grades from it plus the code and may probe further | Pin it for a Codex/agy judge on a CLI/library project if you want it regardless of `auto`. |
| `exercise` | The judge runs everything itself | A Claude judge, or a Codex judge whose sandbox can run the suite. Not a Codex judge on Swift/Xcode unless `exercise.sandbox: danger-full-access` in a linked worktree — prefer `evaluator.mode: evidence` there. |
| `inspect` | Read-only, runs nothing; runtime-only assertions come back un-run | Docs/config-only work or a quick pre-screen. Explicit opt-in only. |

Then, in order:

1. **`exercise.mechanism`** (detected from §1): `cli` for libraries/CLIs/services with tests, `web`
   for a browser app (set `exercise.web.startCommand` + `baseUrl`), `ios` for Apple platforms (set
   `exercise.ios.scheme`, `simulator`, `platform`; see `docs/ios.md`; when iOS units run in
   parallel, set a pool of uniquely named simulators in `exercise.ios.simulators` — about 10 GB
   each, two or so on a 32 GB Mac — and keep `simulatorEnv: SIMULATOR` unless the Makefile uses
   another variable; with Touchstone ≥ 2026.52.6 installed, leave `exercise.ios.touchstone: auto`
   so each reservation also holds a Touchstone lease, and suggest a `touchstone.project` alias per
   pool simulator with `simulator.slim: standard` for 3–4 slim simulators instead; `off` = the pool
   alone), `computer-use` for desktop UI,
   `custom` with a `customRecipe`.
2. **Codex judge on Swift/Xcode:** recommend `evaluator.mode: evidence` (the harness runs the gates
   outside the judge sandbox), or `exercise.sandbox: danger-full-access` in a linked worktree.
3. **Existing projects:** keep `exercise.runExistingTests: true`; set `exercise.existingTestCommand`
   only if auto-detection would pick the wrong command (command-bearing).

## 5. Gates, budgets and git

One question each, with a recommendation:

- **`build.verifyTimeoutSeconds`:** raise it (default 300) for slow suites, e.g. Swift/Xcode.
- **`build.verifyCommands`:** the project's real gates from §1 as separate bare entries (`npm test`,
  `npm run typecheck`, `swift test`, …). No `&&`, pipes or env prefixes. These feed the generator's
  self-verify and the evidence bundle. Command-bearing.
- **Sibling path deps** (e.g. a Package.swift depending on `../Kits/...`): every Sparra worktree is a sibling of the repo, so `../sibling` paths resolve; add each one to `build.extraReadDirs` so sandboxed roles can read it.
- **Budgets:**
  - API: `build.maxBudgetUsdPerItem` (default 5; raise for big items), optionally `maxBudgetUsdPerRun`.
  - Subscription: `build.maxTokensPerItem`.
  - `build.maxTurnsPerSession` (default 60; raise for verify-heavy generators).
- **`review.enabled`** + `blockOn` (`high` recommended): an extra diff review after a pass.
- **`evaluator.secondOpinion.enabled`:** a second family re-grades passes only. Worth it when the
  primary judge is lenient or same-family.
- **`git.autoCommit`:** one commit per accepted item on the Sparra branch (never on main). Recommend
  on for `sparra build`; irrelevant for `/sparra-loop`, where the conductor commits.
- **`deviation.strictness`:** `free` for greenfield, `moderate` for existing (the `init` defaults).

## 6. Write, validate, hand off

1. Show the proposed YAML (or, for an existing file, only the changed keys) and get a yes.
2. Write `.sparra/config.yaml`, keeping its header comment.
3. Validate with `sparra status`. It loads the config and names any bad value (for example
   `evaluator.mode must be one of …`) without spending anything. Fix and re-run until clean.
4. If any command-bearing field changed, ask the user to run `sparra trust` to review, then
   `sparra trust --yes`. Nothing runs until they do.
5. Finish with a short table of role → backend/model/effort, the evaluator mode and mechanism, and
   the next step: `sparra plan` → `sparra freeze` → `sparra build`, or `/sparra-loop` for an
   interactive build.
