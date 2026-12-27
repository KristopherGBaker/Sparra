# Agent backends (Claude · Codex · Antigravity `agy` · …)

Every model-driven step goes through a pluggable **`AgentBackend`** (`src/sdk/backend.ts`), so the orchestration loop is independent of which coding agent runs a task. `src/sdk/session.ts` is the single choke point: `runSession(req)` → `getBackend(req.backend).runTask(req)`.

Three backends ship today:

| | **`claude`** (default) | **`codex`** | **`agy`** |
|---|---|---|---|
| Transport / SDK | `@anthropic-ai/claude-agent-sdk` | `@openai/codex-sdk` (optional peer dep, lazy-loaded) | `agy` CLI (`--input-format stream-json --output-format stream-json`) |
| Sessions / resume | ✓ | ✓ (threads) | ✓ (`--resume <conversation_id>`) |
| Streaming + usage | ✓ | ✓ | ✓ (NDJSON `init` / `step_update` / `result`) |
| Structured output (`outputSchema`) | **native** `Options.outputFormat` (`json_schema`) → `structured_output` | **native** `TurnOptions.outputSchema` | **native** `--json-schema` → `result.structured_output` |
| Tool-call hooks | ✓ (Pre/PostToolUse) | — | — (`--settings` `permissions.deny` blocks ambient `mcp(*)` and read-only writes) |
| External MCP tools (`mcp`) | ✓ | ✓ (ambient servers, plugins and apps turned off per session for role isolation — see [below](#how-it-maps-to-the-sdks)) | ✓ (denied per-session via `mcp(*)` for role isolation) |
| In-process MCP host (`inProcessMcp`) | ✓ (hosts `createSdkMcpServer` — the exerciser) | — (no `ThreadOptions.mcpServers`) | — (CLI subprocess) |
| Sandbox | — (hooks + permission mode) | **native OS sandbox** | **native `--sandbox`** + `--settings` `permissions.deny` |
| Skills | native (scoped local plugin) | `SKILL.md` inlined into input | `SKILL.md` inlined into input |
| Env injection | `Options.env` | `CodexOptions.env` | child process `env` |
| Cost | USD + tokens (cumulative on resume) | tokens (per-turn) | tokens (cumulative on resume) |

The Codex SDK is an **optional dependency**: `npm install` installs it (skip it with `--omit=optional`); a Codex role runs the `codex` CLI bundled with it (`@openai/codex` and its platform package — Sparra resolves that binary itself for MCP isolation; auth comes from `~/.codex`). The **`agy`** backend runs the unmodified `agy` CLI on PATH using your existing Antigravity login/subscription (`agy models` lists available Gemini and Claude models, e.g. `gemini-4-neon-high`, `gemini-4-carbon-high`). Because `agy` reports tokens rather than USD (`cost: "tokens"`), cap `agy` roles with `build.maxTokensPerItem` (just like Codex). Absent, either CLI fails cleanly with a remediation hint; the rest of the harness runs fine.

## Per-role backend
Pick the backend **per role** in `config.yaml`. Each role is `{ backend?, model, effort?, baseUrl?, apiKey?, skills?, sandbox?, fallback?, escalation? }` (backend defaults to `claude`; `baseUrl` targets an OpenAI-compatible endpoint (OpenRouter or local) — see [OpenAI-compatible endpoints](#openai-compatible-endpoints-openrouter-lm-studio-ollama); `fallback` is a limit-triggered backup RoleConfig and `escalation` a quality-triggered stronger one for generator roles — see [configuration](configuration.md#notes-on-a-few-knobs)):

```yaml
roles:
  generator:  { backend: codex,  model: gpt-5-codex }
  evaluator:  { backend: claude, model: opus, effort: high }   # independent grader
  decomposer: { backend: claude, model: opus }                 # planning act — keep on Claude
```

## OpenAI-compatible endpoints (OpenRouter, LM Studio, Ollama)
Point a **`codex`** role at any OpenAI-compatible Chat Completions endpoint with `baseUrl` (+ `apiKey`). Codex still drives the agentic loop and tools; only the **model** is swapped out — so you can route a role through a hosted aggregator like **OpenRouter** (any model it exposes) or keep everything on-device with a **local** server (LM Studio, Ollama):
```yaml
roles:
  # Hosted aggregator (cloud) — a real key, any model OpenRouter fronts:
  generator: { backend: codex, model: qwen/qwen-2.5-coder-32b-instruct, baseUrl: https://openrouter.ai/api/v1, apiKey: sk-or-... }
  # Local (on your machine) — the work never leaves the host; the key is a dummy:
  evaluator: { backend: codex, model: qwen3.5-9b, baseUrl: http://localhost:1234/v1 }  # Ollama: http://localhost:11434/v1
```
`apiKey` defaults to a dummy (`"lm-studio"`) when only `baseUrl` is set, which suits local servers that ignore it; a **hosted** endpoint needs a real key. **Treat that key as a secret** — a target project's `.sparra/config.yaml` is committed, so prefer keeping a real key out of version control. The Codex CLI also has native local support (`--oss --local-provider lmstudio|ollama`); the SDK path above is the harness's equivalent. Caveat: weaker models (small local ones especially) lag frontier cloud models at agentic tool-calling — expect more rounds/pivots on hard items.

### Hybrid: local for some items, cloud for others
Set a second generator, `roles.generatorLocal`, and the build routes **per work item**: items the decomposer tags `gen: "local"` (trivially-simple or privacy-sensitive — pure scaffolding, a tiny config/struct) build locally; everything else uses the main `generator`. The decomposer only proposes the tag when `generatorLocal` is set, and you can edit the tag in `.sparra/workitems/items.json` before building. Falls back to `generator` (with a warning) if an item is tagged local but no `generatorLocal` is configured.
```yaml
roles:
  generator:      { backend: codex, model: gpt-5-codex }                                   # the hard items
  generatorLocal: { backend: codex, model: qwen3.5-9b, baseUrl: http://localhost:1234/v1 } # the trivial ones
```

## Cross-backend evaluation
Because backend is per-role, you can have **one family build and another judge** (Codex builds, Claude grades — or vice-versa). Independent model families catch each other's blind spots far better than one model grading itself — the same reasoning behind the [holdout wall](build-loop.md#holdout--isolation-wall-optional). It's a config change, not code.

The optional [code-review gate](build-loop.md#code-review-optional) is a third independent lens: set `roles.reviewer.backend` to a family *different from the generator* so the reviewer reads the diff with genuinely fresh eyes.

### Cost tuning: contract critique vs artifact eval
Contract negotiation is **token-heavy at high effort** — a single round-1 contract critique on a frontier model at `effort: high` has run 200k–480k tokens. The gate is worth keeping, but split the spend: put the round-1 **contract** critique on a cheaper model / lower effort — via `roles.contractEvaluator` (its own RoleConfig), its `fallback`, or a per-call `--model`/`--effort` override — and reserve the strong high-effort model for the **artifact** eval (`roles.evaluator`), where adversarial exercising pays off most:
```yaml
roles:
  contractEvaluator: { backend: codex, model: gpt-5.5, effort: medium }  # contract critique — cheaper
  evaluator:         { backend: codex, model: gpt-5.5, effort: high }    # artifact eval — strong
```

## Skills
Roles can be given [agent skills](https://docs.claude.com/en/docs/claude-code/skills) (SKILL.md) via `build.skills` (builder roles `generator`/`prototyper` inherit it) or per-role `roles.<role>.skills` (other roles opt in). Resolution searches the repo's `skills/`, then `~/.claude/skills`, then `~/.agents/skills` (or an explicit path). Missing skills warn and are skipped. A skill whose `SKILL.md` — or any file in its dir — is a symlink resolving outside the skill dir (or a repo skill dir that links out of the repo) is rejected with a warning before anything is read, and the Claude plugin copy never dereferences links. The backends differ — Sparra normalizes it:

- **Claude** — loaded natively as a scoped throwaway local plugin (`Options.plugins` + `Options.skills`), so `settingSources` stays `[]` and **only the declared skills** are available (no ambient/parent-project leak).
- **Codex** — the resolved `SKILL.md` bodies are **inlined into the input** (Codex's SDK exposes no system-prompt or declared-skill channel), so the role gets the same guidance wherever the skill lives.

Because skills are *declared in config*, a run reproduces on any machine with the same skill files. Example — give the iOS grader your build/run skill instead of baking it into prompts:

```yaml
build:
  skills: ["swiftui-design"]                      # builder roles inherit this
roles:
  evaluator: { skills: ["xcodebuildmcp-cli"] }    # grading role, opt-in (or "mobilebuildmcp-cli" — the skill's MobileBuildMCP name)
```

> Heads-up: decomposition is a *planning* act and reads best on a model that follows the decomposer prompt closely. If you put the builder on Codex, keep `decomposer` on Claude (Codex tends to over-split). That's why `decomposer` is its own role.

## Environment variables
`build.env` is injected for both shipped backends. Claude receives the merged map via `Options.env`; Codex receives it via `CodexOptions.env`. Both installed SDK declaration files state that providing `env` replaces inherited `process.env`, so Sparra first builds a string-only merge of `process.env` plus `build.env` (with `build.env` winning) before passing it to either SDK. That preserves `PATH` and auth variables while letting a project pin ordinary tool settings such as `DEVELOPER_DIR` or `CI`; security-relevant keys (`PATH`, `HOME`, `NODE_OPTIONS`, `LD_*`/`DYLD_*`/`GIT_*`, `*_API_KEY`/`*_TOKEN`/`*_BASE_URL`, proxies, …) are rejected at config load ([denylist](configuration.md#buildenv-denylist)), and a config that sets `build.env` needs [`sparra trust`](configuration.md#repo-content-trust-sparra-trust).

Future backends should use a real env option when their SDK exposes one. If a backend lacks env injection entirely, document that asymmetry and degrade by adding the expected environment facts to the role brief; Claude and Codex do not use that prompt-only path.

## Normalized intent, native enforcement
A request carries **backend-agnostic intent** — `writeScope`, `readOnly`, `outputSchema`, `maxTokens` — and each backend satisfies it natively:

- **Claude** → PreToolUse scoping hooks + permission mode; `outputSchema` natively: it becomes `Options.outputFormat: { type: "json_schema", schema }` (the system prompt is not touched), and the result's `structured_output` becomes `AgentResult.structured`. When a success result carries no `structured_output`, `structured` falls back to the JSON extracted from the result text. A turn that ends on the output tool with no text gets the JSON as its `resultText`. The `error_max_structured_output_retries` result subtype (no schema-valid output within the SDK's retries) is a failed result (`ok: false`, an error naming structured output). It is not a usage, rate or auth limit, so it never sets `limitHit`. No built-in role sends `outputSchema` today (its one caller, the conduct brain, was removed with `sparra conduct` on 2026-11-28); the capability stays for backends and future callers.
- **Codex** → OS `sandbox_mode` (`read-only` / `workspace-write` / `danger-full-access`) + `approvalPolicy: never`; `outputSchema` natively.

The **git worktree is the outer boundary for every backend**, with `writeScopeViolations()` as a backend-independent post-hoc backstop (see [sandbox-first safety](build-loop.md#sandbox-first-safety)).

**Effort.** `roles.*.effort` (`low | medium | high | xhigh | max`) is the harness's own scale; each
backend maps it natively — on Codex onto `modelReasoningEffort` (`mapEffort` in
`src/sdk/backends/codex.ts`), today 1:1 for all five levels. The scales stay **independent**: Codex
also has `minimal`/`ultra`/`persistent`, which the harness has no name for, and an effort Codex can't
name is **dropped** rather than passed through as an unknown `model_reasoning_effort` the CLI would
reject. `max` is sent as `max` (it was folded onto `xhigh` while the SDK union stopped there) — it
needs a `codex` CLI new enough to accept the value; the CLI ships in lockstep with the SDK
(`@openai/codex-sdk` 0.154.0), and an **older CLI rejects it rather than degrading**, so pin
`effort: xhigh` if you run one.

**Turns-remaining warning is Claude-only, by construction.** The generator's one-time nudge to emit its report JSON before the turn cap (see [build-loop](build-loop.md#bounded-by-default-budgets)) is a **PostToolUse hook** merged into the writer hook set. Since Codex enforces no turn cap, exposes no mid-session injection seam, and reports `hooks: false`, the warning simply never attaches on Codex — it is a **no-op there, never an error**. The Claude backend, where hooks fire, is the only place the injection lands.

### Per-role sandbox (Codex) + the worktree safety gate
A **write** role can widen the native sandbox via `roles.<role>.sandbox`
(`workspace-write` | `danger-full-access`). `workspace-write` (the default) scopes writes to
the work tree with no network; `danger-full-access` lifts the sandbox so a Codex generator can
run native toolchains the default Seatbelt profile blocks — e.g. `xcodebuild` — and so
generation load can move off Claude's session limits onto Codex's quota. Mapping
(`src/sdk/backends/codex.ts` `codexSandboxMode`): `readOnly` → `read-only` **always** (read-only
roles ignore the knob) — **except** the exercising evaluator (see below); otherwise the requested
sandbox, defaulting to `workspace-write`.

### Evaluator mode: why Codex/agy evaluators grade a harness evidence bundle
The richest exercise path is the in-process exercise MCP server (`mcp__exercise__run_command`): the
harness sees every exit code and sets `exerciseStatus` itself. Only a backend with
`inProcessMcp` (Claude) can host it. A **Codex** or **`agy`** evaluator has no such tool and runs under
an OS sandbox that often can't run the gates at all (no unix-socket `listen`, no CoreSimulator XPC),
so it used to come back `blocked`/`mixed` on gates that were fine. Under the default
`evaluator.mode: auto` such an evaluator therefore resolves to **`evidence`**: before the session the
**harness** (unsandboxed, no model) runs the contract's verify commands in the graded workspace and
hands the judge a `[HARNESS EVIDENCE]` bundle. A failing gate gets one rerun, and one that fails then
passes is reported as `FLAKY`, never as a pass. The judge grades from it plus the code, the bundle's
status sets `exerciseStatus`, and an observed bundle satisfies the observed-run gate. `auto` keeps
`exercise` for a `web`/`ios`/`computer-use` mechanism (only the judge can drive a browser, simulator
or desktop) and when the contract has no commands to run — **except** on a Swift/Xcode project
without `exercise.sandbox: danger-full-access`, where an OS-sandboxed judge gets `evidence` even for
`ios` (its sandbox can't build SwiftPM/Xcode; see
[ios → Codex judge on Swift: what works](ios.md#codex-judge-on-swift-what-works)). It re-resolves per fallback attempt, so a
Claude→Codex fallback switches to `evidence` for the Codex attempt. Set `evaluator.mode: exercise` to
keep a Codex judge on its native runner (below), or `inspect` for a read-only judgment. See
[build loop — evaluator modes](build-loop.md#evaluator-modes).

### Codex evaluator: exercising under `workspace-write` (source-integrity-guarded)
The evaluator is supposed to **exercise** the artifact (run its tests/build), but Codex's
`read-only` sandbox permits **zero** writes, so `npm test`/`tsc` abort with `EPERM` writing
in-repo scratch like `node_modules/.vite-temp` — the evaluator silently degrades to code-review
only. With `exercise.sandbox: workspace-write` (the default) on a **worktree/branch boundary**, the
Codex evaluator instead exercises under `workspace-write` so that scratch can be written, with
**network off**. To preserve the rule that the evaluator must not "fix" the code it grades, the
runner wraps the exercise with a **source-integrity guard** (`src/build/integrity.ts`): it
snapshots the artifact surface (`git ls-files --cached --others --exclude-standard` — tracked +
new non-ignored files, excluding gitignored scratch) before the run and, after it, **reverts** any
modified/deleted/injected artifact file and **forces the verdict to `fail`** with a blocking line
naming the mutated files (a git submodule is checked by commit + dirty state — see below). Set `exercise.sandbox: read-only` to keep the strict pre-fix sandbox
(scratch-needing tools will `EPERM`). The **Claude** evaluator exercises via an in-process runner
and is unaffected.

**Build output is not an artifact write.** The protected surface excludes well-known
build-output/module-cache paths regardless of the project's own `.gitignore`, matched as *families*
rather than literal names — a derived-data root under any spelling (`DerivedData`, `.derivedData`,
`derived-data`, `.derivedData-load`), an Xcode `*.build` intermediates dir, a `*.noindex` build dir,
`.build`, `.swiftpm-home/`, any `.cache/clang/ModuleCache` run (see
[build loop](build-loop.md#holdout--isolation-wall-optional)). Otherwise running the very gates the
contract demands voids the verdict: a judge that built into `.derivedData-load` had 7,664 compiler
intermediates counted as injected files and a 93.0/80 pass reported as `verdict: fail`.

**A judge that wants to WRITE has somewhere to put it.** Writing an adversarial probe is a
legitimate and valuable thing for a judge to do, so every writable judge's task carries a
**WRITABLE SCRATCH** note (`judgeWriteScratchText` in `src/build/judgeScratch.ts`): `$TMPDIR` is
redirected per session to a scratch root outside the workspace, `mktemp -d` lands there, and a probe
that must compile inside the package should work on a **copy** of the tree. Without being told,
a judge that wanted a probe reached for the only tree it knew about — the artifact — and traded a
good probe for a distrusted verdict. Read-only judges don't get the note (their writes are blocked
anyway).

#### `exercise.sandbox: danger-full-access` — when writable scratch isn't the problem

Some gates aren't starved of scratch, they're **denied by policy**: an **iOS/macOS** exercise talks to
**CoreSimulatorService** over XPC (`simctl boot`/`install`/`launch`, and `xcodebuild` needs that *and*
writes), which Seatbelt refuses under `workspace-write` no matter how writable the workspace is. Such a
judge doesn't fail loudly — it classifies the gate **UN-RUN**, so an iOS artifact gets graded on
everything *except* whether it runs. `exercise.sandbox: danger-full-access` lifts the OS sandbox for
the **judge's exercise** (the evaluator + contract-evaluator), the same way `roles.*.sandbox` does for a
**write** role. The source-integrity guard is still armed and still reverts + fails any artifact write,
but with no sandbox left there is **no way to withhold the network** — Sparra therefore does not send an
unenforceable `networkAccessEnabled: false`, and the isolated checkout is the only remaining boundary.

**Swift/Xcode projects: use `evaluator.mode: evidence`, or full access.** Across past runs, 83% of
Codex verdicts on Swift projects under `workspace-write` had un-run gates — `xcodebuild`/CoreSimulator,
SwiftPM's own nested sandbox (`sandbox_apply`), and SwiftLint/clang cache writes are all refused —
against 3% under `danger-full-access`. The first choice is **`evaluator.mode: evidence`** (the harness
runs the gates outside the judge sandbox; `auto` picks it there when the contract has a command to
run); `danger-full-access` in a linked worktree is the alternative. So when a Codex judge is about to
EXERCISE (effective mode `exercise`) a Swift/Xcode project (a `Package.swift`, `project.yml`,
`*.xcodeproj` or `*.xcworkspace` within two directory levels, or `exercise.mechanism: ios`) without
full access, the runner warns once before the session, naming both fixes (`appleSandboxWarning`,
`src/build/exerciseScratch.ts`) — in the log, the role-run `errors`, and as a `- warning:` line in the
verdict header. A verdict that still comes back mostly un-run is forced to `fail` as
`ungraded: N/M assertions un-run (> 50%)` (`evaluator.maxUnrunFraction`; `inspect` is exempt from that
mostly-un-run part and its verdict says it judged by reading). Root cause and the SwiftPM
flags: [ios → Codex judge on Swift: what works](ios.md#codex-judge-on-swift-what-works).

**Same safety gate as the write-role knob:** full access is honored **only when the judge's own
workspace is a linked git worktree** (git ground truth) — a Sparra build branch alone (possibly stale
in `state.json`) is not enough. With only a branch the exercise is downgraded to `workspace-write`;
with neither it stays `read-only`. Either way Sparra emits a **loud warning** naming the consequence (the gate will be UN-RUN, not graded) rather than quietly
handing back a read-only judge. The **Claude** judge has no OS sandbox and ignores the knob. The judge's
injected **KNOWN-capability matrix** tracks the granted mode, so a full-access judge is no longer told
that unix-domain-socket `listen(2)` is denied — it isn't.

**A git submodule is judged by its commit + dirty state, not as a file.** `git ls-files --cached`
lists a submodule's gitlink path (mode 160000, e.g. `vendor/Lib`) — a directory — while files
*inside* the submodule are not on the superproject's surface at all. So the guard takes gitlinks off
the file surface and snapshots each submodule's **state** instead: the commit the index pins, the
checked-out HEAD (or "not initialized" — an empty submodule folder is never mistaken for the
superproject), and whether it is dirty (tracked changes or new non-ignored files, judged *inside* the
submodule, so a `.gitmodules`/config `ignore = all` can't hide them; build-cache paths don't count).
Unchanged is not a write, and neither is a judge (or a build it ran) **initializing** an empty
submodule at its pinned commit. Anything else — a commit or checkout inside it, a staged gitlink
change, modified or new files inside it, the folder replaced or removed — is reported as one entry
naming what happened (`vendor/Lib (submodule moved from <short> to <short>)`,
`(submodule has modified files)`, `(submodule has new files)`, `(submodule index gitlink changed …)`,
`(submodule folder replaced/removed)`), the verdict is forced to `fail`, and the submodule is
**restored**: the index gitlink is put back, a symlink/file in its place (or in an ancestor's) is
unlinked — never followed — and the snapshot commit is checked out (re-materialized from the local
module git dir, never cloned), with new files inside it removed. A submodule that was **already dirty
at snapshot** (a generator's uncommitted WIP) is never touched: a further change is reported with
`could not be auto-reverted`. The blocking line counts submodules apart from files
(`… changed 1 submodule(s) during exercise: …`; a files-only line still reads `wrote N artifact
file(s) …`). A project without submodules is unaffected — no extra git call is made.

A **symlinked top-level `node_modules`** (a dep dir linked in from outside the repo) is a special
case: `.gitignore`'s `node_modules/` is a **dir-only** pattern, so it does **not** match a symlink,
and `git ls-files --others` surfaces the symlink as an untracked entry. The guard **canonicalizes**
it (via `lstat`) and treats it as **scratch** — it is never snapshotted, reverted, deleted, or
flagged as an integrity violation. This is deliberately narrow: only the exact top-level
`node_modules` name is classified this way, so an arbitrary injected symlink (or any other
non-scratch untracked file) is still on the artifact surface and still reverted.

The "isolated-checkout boundary" is **a Sparra build branch (`state.build.branch`) OR a linked
git worktree** (`isLinkedWorktree`) — not specifically `build.branch`. So a standalone `sparra
eval`/`run_role` on a git worktree gets writable scratch **without editing `state.json`**. A plain
in-place run (the main worktree, no `build.branch`) still gets **no** scratch. (That either-or rule is
for the writable-scratch `workspace-write` mode; `danger-full-access` additionally requires the
linked worktree — see above.)

The **contract-evaluator** is a sandboxed judge too: it runs the contract's *"I will verify by"*
commands (e.g. `npm test`) to prove they're runnable. On an **isolated checkout** (temp worktree via
`--worktree` / a build branch) it also relaxes to **`workspace-write`** with **network off** and the
same source-integrity guard (any write to the tracked surface is reverted and the run **fails**); an
**in-place** contract-evaluator stays strictly **read-only**. `sparra eval`/`role run --worktree`
therefore now **accepts the contract-evaluator** (alongside the evaluator and reviewer).

### Default writable-scratch env layer (all sandboxed build sessions)
Independently of `exercise.sandbox`, **every sandboxed build session** — the two judge roles
(evaluator + contract-evaluator), the **generator/writer**, and the **contract-negotiation**
sessions — receives a **default env layer** (`src/build/judgeScratch.ts`, `createSandboxSessionEnv`)
that redirects `TMPDIR`, `CLANG_MODULE_CACHE_PATH`, and `SWIFTPM_CACHE_DIR` into writable scratch. A
read-only sandbox / unwritable `$HOME` otherwise EPERMs *before any Sparra code runs*: Vitest's
`/var/folders` temp writes, the **tsx** IPC socket **PATH** (derived from `os.tmpdir()` — `tsx-<uid>`
then `<pid>.pipe`), and clang's `~/.cache/clang/ModuleCache`. `TMPDIR` + `CLANG_MODULE_CACHE_PATH`
point at a **fresh per-run scratch dir** (regenerable caches; the clang cache sits *inside* `TMPDIR`,
because Codex's `workspace-write` sandbox makes the process's `$TMPDIR` — not its siblings — a
writable root), while **`SWIFTPM_CACHE_DIR`** points at
a **durable, worktree-local** cache (keyed on the workspace path) so an **offline** `swift build`
reuses the dependencies the provisioning-time **SwiftPM prewarm** resolved (see
[SwiftPM prewarm](ios.md#swiftpm-dependency-prewarm)). Precedence is `process.env` → scratch defaults
→ your `build.env` (user override wins). This only moves temp/cache roots — it never widens the
sandbox's write scope over the tracked source (the integrity guard still governs that). The read-only
proposer roles (reviewer, contract-generator) keep the plain merged `build.env`.

### `scratchHome`: what each backend can isolate (`evaluator.scratchHome`)

With `scratchHome` on, `HOME`, `CFFIXED_USER_HOME` (macOS), `CLAUDE_CONFIG_DIR` and
`XDG_{CONFIG,DATA,CACHE,STATE}_HOME` point at an empty `tmp/home` in the evaluator's `sprj-*` scratch.
Every command the RUNNER spawns always gets it (evidence gates, failing-gate reruns, the exercise tool's
`run_command`). Whether the judge's own session gets it depends on the backend, recorded per attempt as
`scratchHome: { session, gates: "isolated", backend, note }` in the envelope (a fallback reports the
attempt that ran). No credential is ever copied into the scratch.

- **Codex → `isolated`.** The Codex SDK replaces the CLI's env with the one Sparra passes, so the session
  gets the scratch keys too. `CODEX_HOME` is pinned to the real Codex home (an existing value is kept,
  else `<real HOME>/.codex`): with `HOME` and `CFFIXED_USER_HOME` moved, `codex login status` is signed
  in with `CODEX_HOME` set and "Not logged in" without it.
- **Claude → `gates-only`.** The Claude CLI may sign in through the real home (the macOS Keychain lookup
  and its `CLAUDE_CONFIG_DIR`), so the session env is left alone and the judge's own Bash sees the real
  home. Sparra does not rewrite Bash commands to fake it (that would sit in front of the command guards).
  `errors` carries "only the commands Sparra runs were isolated".
- **agy → `gates-only`**, for the same reason and with the same `errors` line. Any other backend is
  treated as `gates-only` too.

For the two `gates-only` backends, add `guardPaths` (e.g. `~/.claude/skills`): it reports a write the
scratch home could not prevent. On macOS, `HOME` alone does not move Foundation's home lookup — see
docs/ios.md. Not covered on any backend: `getpwuid` lookups, the Keychain, simulators/CoreSimulator, and
anything written through an absolute path.

### Known sandbox-capability matrix (surfaced to the judge)
The scratch layer fixes **path writability**, but it does **not** lift the sandbox's seatbelt
**policy**. The Codex judge sandbox denies **`listen(2)` on a Unix-domain socket** even inside a
writable scratch `TMPDIR` — proved twice with a raw `net.createServer().listen()` probe (an EPERM
from policy, not from path permissions). Any test suite needing a socket **listener** (a tsx-launched
CLI smoke that IPCs over its `.pipe`, a dev-server bind) would therefore EPERM under a sandboxed judge
regardless of `TMPDIR`.

**`SPARRA_JUDGE_SANDBOX=1` judge-env skip flag.** So every **evaluator/judge** session env sets
`SPARRA_JUDGE_SANDBOX=1` (the build-loop evaluator, the autonomous contract-evaluator, and the
interactive `run_role`/`sparra eval` judge roles — **never** the generator, whose self-verify keeps
running everything it can). Under that flag, every suite that spawns the real CLI / a `--import tsx`
subprocess **vitest-SKIPS visibly** (counted as pending, never silently filtered) via the single
shared helper `test/helpers/judgeEnv.ts` — the suites are identified by *behavior* (they spawn a real
`bin/*.mjs` / tsx subprocess), not a hardcoded name list. Because those socket-dependent suites now
SKIP instead of EPERM-failing, the **full suite is EXPECTED green** under the judge, so a **nonzero
full-suite exit is a REAL artifact signal** again — no longer auto-classified UN-RUN / "mixed" —
**EXCEPT** the runner's own worker/reporter-RPC-timeout signature (whole files aborting on
`Timeout calling "onTaskUpdate"`/`onCollected` with **zero** individual failing assertions), which is
runner CPU saturation → **environment / UN-RUN** (confirm by re-running the aborted file(s) in
isolation), never an artifact FAIL. See the [KNOWN RUNNER LIMITS](#known-runner-limits-cpu-saturation-flake) note below.

Because the harness process runs **outside** the judge's sandbox, a **live harness-side probe cannot
confirm** the judge's capabilities; so Sparra ships a **KNOWN-capability matrix**
(`sandboxCapabilityNotes` in `src/build/judgeScratch.ts`) keyed on *(backend OS-sandbox, sandbox mode,
scratch enabled)* and injects it into every sandboxed judge's task up front (evaluator, autonomous
artifact evaluator, and contract-negotiation judge). It states the `SPARRA_JUDGE_SANDBOX=1` behavior
above and, for any OTHER gate that fails ONLY on a listed denied capability, instructs **classify,
don't re-prove**: that one is **environment-blocked / UN-RUN** (never an artifact FAIL), at most **one**
confirming probe spent. A **Claude** judge has no OS sandbox, so it gets no sandbox-policy rows — but
it still receives the KNOWN RUNNER LIMITS note below; a `danger-full-access` sandbox (gated —
`roles.*.sandbox` for a write role, to the writer's workspace being a separate git worktree;
`exercise.sandbox` for the judge's exercise, to the judge's workspace being a linked git worktree)
restores socket listen (still with the runner-limits note).

#### KNOWN RUNNER LIMITS (CPU-saturation flake)

**Stack-conditional** (see below): rendered into the **same injected block** for every judge that runs
a **vitest** suite — including a no-OS-sandbox **Claude** judge, since it is a runner LOAD limit, not
a sandbox-policy deny. Under CPU saturation (a constrained few-core eval worktree, or other
concurrent load on the machine) vitest's OWN worker/reporter RPC times out: whole test FILES
abort with `Timeout calling "onTaskUpdate"`/`onCollected` and **zero** individual failing assertions.
The decisive signature is whole-file aborts + that worker/reporter-RPC-timeout error + zero failing
ASSERTIONS → classify **runner CPU saturation → environment / UN-RUN**, never an artifact FAIL. Confirm
by **re-running the aborted file(s) in isolation**; the UN-RUN carve-out holds only on the complete
signature AND a passing isolation rerun — an isolation rerun with a real assertion failure / nonzero
result does NOT satisfy it and remains an artifact signal. Concurrent-probe alignment: put the
concurrent-load repetition on the **focused / diff-touched** suites, not a second simultaneous full suite.

#### These notes are conditional on the graded project's stack

The blocks above describe the **Node/vitest** ecosystem — `net.createServer().listen()`, a
tsx-launched CLI smoke over a `.pipe`, vitest's `Timeout calling "onTaskUpdate"`, and what
`SPARRA_JUDGE_SANDBOX=1` makes a vitest suite do. A Swift/iOS project whose gates are `make verify`,
`xcodebuild` and `swift test` was being handed all of it. That is not just wasted tokens: it told the
judge the full suite was "EXPECTED green" under a flag the project never reads, and pre-authorized an
UN-RUN classification keyed to a runner it would never invoke — aimed straight at the gates it had to
grade.

`detectJudgeStack(workspaceDir)` (`src/build/judgeScratch.ts`) reads the graded tree — `package.json`,
a `vitest.config.*`, and whether anything actually consumes `SPARRA_JUDGE_SANDBOX` — and each claim is
emitted only where it is TRUE:

| Claim | Emitted when |
|---|---|
| unix-domain-socket `listen(2)` is policy-denied | any sandboxed judge (a sandbox fact, not a Node one) — the Node *examples* only for a Node project |
| "full suite EXPECTED green under `SPARRA_JUDGE_SANDBOX=1`" | the project actually wires that flag |
| `vitest-vite-temp-write` EPERM | a vitest project, read-only sandbox |
| KNOWN RUNNER LIMITS (worker/reporter RPC) | a vitest project |

A Swift project on Codex gets the socket-policy row alone; on Claude (no OS sandbox, no vitest) it
gets **nothing injected**. All three injection sites are covered — the interactive judges
(`roleRun.ts`), the autonomous artifact evaluator (`evaluate.ts`), and the contract-evaluator
(`contract.ts`).

**Safety gate.** Codex runs `hooks: false` + `approvalPolicy: "never"`, so a separate git
worktree is the *only* boundary. `danger-full-access` is therefore honored **only when the
writer's actual workspace is a real isolation boundary**, judged from that workspace itself (git
ground truth), never from persisted state:
- **build-loop generator** (`src/build/generate.ts`) — its workspace is the build worktree: a
  linked git worktree that is **not** `ctx.root`;
- **role-run generator** (`src/build/roleRun.ts`) — its workspace is a linked git worktree
  (`isLinkedWorktree`), e.g. a `--unit-worktree` tree.

Anything else (an in-place build, the main checkout, greenfield-no-git) is downgraded to
`workspace-write` with a **loud warning** (`Refusing 'danger-full-access' sandbox for <role>: its
workspace is not a separate git worktree …`) — never silently granted. A `build.branch` left in
`state.json` by an earlier worktree build grants nothing. The gate (`gateSandbox`, a pure function
of the requested mode and an `isolated` flag from `isIsolatedWorkspace`) lives at the
request-construction layer, the only place that knows the writer's workspace; the backend cannot.
Use `git.strategy: worktree` (or a unit worktree) to enable full access.

**Generator self-verify.** Same boundary, same idea for the *writer*: on a worktree/branch the
generator may auto-run `build.verifyCommands` (typecheck/test/build) so it stops "writing blind". On an isolated worktree, the Claude contract-evaluator receives the same strict allow-hook so it can prove configured gates are runnable; in-place contract evaluation receives no such grant.
**Codex** runs these inside its `workspace-write` sandbox (no network). **Claude** has no OS
sandbox — the auto-approval is a PreToolUse `allow` for *single, self-contained* verification
commands only (chaining/redirect/network-install/mutation/commit are disqualified), so for Claude
the worktree + "never commit to main" + that disqualifier list are the guarantees (the same
residual as the Claude evaluator's in-process exercise). In-place runs never auto-approve Bash unless they opt in via `allowVerify` / `sparra role run --verify` (generator only).

**Provider limits & empty completions.** A backend reports a hit window via `AgentResult.limitHit`
(rate / usage / session / **auth**). An **auth/transport** failure — a `401 Unauthorized` / missing
bearer, "not logged in · please run /login", an invalid/expired key — classifies as `kind: "auth"`:
the session never ran, so it's a limit (pause-and-retry on the **same** backend), never a
behavioral FAIL that would burn a round — and **never a reason to fall back**: an expired login
doesn't fix itself, and running the next model in `roles.*.fallback` would hide it behind a
different `backend`/`model`. The role-runner stops its chain and returns `authFailure`
`{ backend, model, hint }` (`authRemediationHint` in `src/sdk/backend.ts`: Codex → run
`codex logout && codex login`; Claude → re-authenticate Claude Code / check `ANTHROPIC_API_KEY`);
the build loop waits and retries the same backend instead of switching identity. The Codex backend also classifies a **silent empty completion**
(`tokens: 0`, no output, no error) as a limit — it's almost always unavailability or a usage
window, and treating it as a real empty result would churn the loop with a bogus failure. When it
does, it ALSO stamps the **explicit `AgentResult.emptyCompletion` marker**, so downstream
classification keys on the ORIGIN rather than re-inferring from tokens/text (a genuine limit can
also have empty text / zero tokens). That marker matters for a **writer whose files DID change**:
the role-runner reclassifies that case as `RoleRunResult.emptyCompletion` — the work LANDED, only
the report failed to emit — clears the ec's `limitHit`, and refuses to fall back (a second writer
would clobber the landed work); it also surfaces `filesChanged` (always, for a writer) and
`hitBudget` (our own `maxBudgetUsd` cap — resume via `sessionId`), see
[role-runner](role-runner.md). Otherwise, both the autonomous build loop (`build.autoRestart` +
`roles.*.fallback`) and the interactive role-runner (auto-fallback in `run_role`) act on
`limitHit` — switch to a fallback backend/model or wait (auth: wait/stop only, see above) —
rather than failing the work.

**Cost on a resumed session.** The Claude Agent SDK reports a resumed session's
`total_cost_usd`/`modelUsage` as the session's running total (`sdk.d.ts`: "a resumed or forked
session continues from the total its transcript saved"), while its own `maxBudgetUsd` counts only
this query's spend; Codex's `turn.completed.usage` is per turn. The capability
`cumulativeUsageOnResume` (Claude `true`, Codex `false`) tells the harness which, so `costUsd`
is always the run's own spend: in the role-runner (see "Cost on a resumed session" in
[role-runner](role-runner.md)) and in the autonomous build loop, whose generator patch-round resume
and generator/evaluator JSON re-asks each add only the resumed segment's own spend to the item's
budget (see [build loop](build-loop.md#bounded-by-default-budgets)). Both split through the one `splitResumedSpend`
(`src/build/sessionCost.ts`); a per-turn backend's figures are added whole, as before.

## Process cleanup: what each backend's children can be ended

Nothing a run starts should outlive it. Sparra's verify gates run as their own process groups
(`src/util/procGroup.ts`: SIGTERM to `-pgid`, a 2 s grace, then SIGKILL, and only for a pgid
Sparra itself registered). Each backend's CLI is handled as far as its SDK allows (checked against
the installed `.d.ts` and source):

| Backend | How it is spawned | On abort / idle stop / session end |
| --- | --- | --- |
| **claude** | `Options.spawnClaudeCodeProcess` runs the Claude Code CLI as a process-group leader (`detached` on POSIX), otherwise the same `spawn` the SDK uses itself | The SDK's graceful path runs first (stdin EOF, ~2 s). Then its forwarded abort signal ends the **whole group**, and `kill()` from the SDK signals the group too. When the CLI exits, normally or not, any members it left behind (a `swift test`, a dev server) are ended. The SDK only reads stderr from its own local spawn, so the hook keeps the stderr tail and puts it back on a pre-result error (the auth classifier reads it). |
| **agy** | Spawned by Sparra as a group leader | An abort ends the whole group (SIGTERM, grace, SIGKILL). After a normal exit, members left behind are ended, which also frees the stdout pipe they would hold. |
| **codex** | The Codex SDK spawns `codex` itself (`spawn(executablePath, args, { signal })`, **not detached**). It kills only the CLI on abort, then reads the CLI's stdout to EOF | **Codex children are not ended by Sparra.** Sparra does resolve the bundled binary the way the SDK does (for MCP isolation, below) and passes it as `codexPathOverride`, but that is the real `codex` executable, not a process-group wrapper: the only group hook would be a wrapper executable in its place, and that is not shipped, because it can't be done safely across platforms and SDK versions. So a shell or test a Codex session started can outlive the session, and a grandchild holding the CLI's stdout can keep the SDK's read loop open. The idle watchdog does not wait for that: after aborting, `runSession` gives the backend `IDLE_ABORT_GRACE_MS` (30 s), then returns the `idleTimeout` result anyway. |

**Limits, for every backend.** A command that starts its own session or process group (`setsid`,
`setpgid`, some test runners, simulators, daemons) leaves the group and is **not** reached. Sparra
never kills by process name and never walks the process tree (`pgrep -P` / `ps`). Both are racy
and can hit processes Sparra did not start. If such a survivor matters, the project's test
command has to clean it up itself.

**Parent death.** If Sparra itself gets SIGTERM/SIGINT/SIGHUP, one handler (shared with the
scratch cleanup, so the signal is still re-raised exactly once) ends every live gate and backend
group it registered. The `bin/*.mjs` launchers forward these signals to their tsx child, so a
`kill` of the wrapper pid reaches Sparra too.

## Adding a backend
Implement `AgentBackend` (`id`, `capabilities`, `runTask(req) → AgentResult`) in `src/sdk/backends/<id>.ts`, `registerBackend(...)` it, and import it for its side effect in `session.ts`. The engine reads `capabilities` and uses the richest path available, degrading otherwise. Nothing else changes.

## How it maps to the SDKs
- Each role is one backend task with its own `systemPrompt` (from `.sparra/prompts/`), `backend`/`model`/`effort`. On Claude the system prompt is a native option; **on Codex (no system-prompt channel) it's folded into the input** ahead of the task, along with any inlined skills. Sessions never share memory — they hand off through files.
- **Interactive planning** uses **resume-based multi-turn** (resume by session/thread id per turn) so the interview survives process restarts.
- **Autonomous roles** are one-shot tasks in a loop; sessions that hit `maxTurns` are resumed; GAN restarts use a fresh session.
- `settingSources: []` + `strictMcpConfig: true` (Claude) and a clean env isolate each session from ambient settings — Sparra's state is explicit on disk, which is also why the harness can't accidentally inherit a different project's config. One gap those flags *don't* cover: **auto-fetched claude.ai cloud connectors** (Drive/Gmail/Calendar) attach from the logged-in account, not from a settings file. So the PreToolUse deny-hook (`denyAmbientMcp`, in every guard) is the real boundary — it rejects any `mcp__*` tool that isn't Sparra's own `mcp__exercise__*`. Build agents get no reach into your personal cloud.
- **Codex MCP isolation (every role, start and resume, build loop and role-runs).** Codex loads every server in `~/.codex/config.toml`, a trusted project's `.codex/config.toml`, and whatever plugins and apps add; it ignores hooks, and its OS sandbox doesn't stop a call to a local HTTP server — so without this a read-only judge could call, say, your feedback server and close the item it is grading. Before each session `runTask` (`src/sdk/backends/codexMcp.ts`):
  1. resolves the bundled `codex` binary the way the SDK does (`@openai/codex` → platform package `vendor/<triple>`), passes it to `Codex` as `codexPathOverride`, and still prepends the bundled PATH dirs the SDK would have added;
  2. runs `codex -c features.plugins=false -c features.apps=false mcp list --json` with **that binary, the session's env** (`req.env` ?? `process.env`, so `CODEX_HOME`/`HOME` and `evaluator.scratchHome` apply) **and `cwd: req.cwd`** — an argv array, no shell, killed after 10 s;
  3. turns off every server listed `enabled: true` by name, with ONE inline-table override `mcp_servers={shukka={enabled=false},"dot.ted"={enabled=false}}` passed through `CodexOptions.configOverrides` (`-c mcp_servers={}` doesn't remove servers — the config layers merge; a dotted `-c` key is split at every dot even inside quotes; and disabling a name that isn't configured makes Codex refuse to start, so only listed names are used);
  4. lists again with the final overrides and requires that **no server is still enabled**.

  If any step fails — no binary, spawn error, nonzero exit, timeout, output that isn't a JSON array of `{name, enabled}`, or a server still enabled — the session is **not started**: the result is `ok:false`, `subtype: "error_mcp_isolation"`, one error starting `Codex MCP isolation:` that says why (naming any leftover servers), and no `limitHit` (it's not polled like a provider limit). No spend happens. Only server names, an exit code/signal and "timed out"/"unparseable" are reported — never the listing's output or a server's `transport` (url, headers, command, env, token). Reproduce with `codex mcp list --json` under the same `CODEX_HOME`/`HOME` and cwd.

  The result also carries `sessionNotStarted: { kind: "mcp_isolation", reason }`, where `reason` is that error line word for word. A missing `@openai/codex-sdk` (`error_backend_unavailable`) and an `agy` CLI that fails to spawn (ENOENT or any other spawn error before output) carry it too, with `kind: "backend_unavailable"`. Claude has no pre-spend refusal of this kind: its auth failures stay `limitHit.kind: "auth"`. Every consumer treats `sessionNotStarted` like an idle stop: no re-ask, verdict, failed round, pivot or fallback (see [build loop](build-loop.md)). Both listings honour the request's abort signal. An abort or idle stop during a listing kills the child and ends as `aborted` / `idle_timeout`, never as an isolation failure. The `Codex MCP call observed:` backstop lines never set it.

  **Backstop, report-only.** An `mcp_tool_call` item seen anyway (streamed or in `turn.items`) adds `Codex MCP call observed: <server>/<tool>` to `errors` — names only, no arguments, deduplicated, at most 5 entries plus `… N more`, each name capped at 64 chars. It does **not** stop the session or change `ok`/`subtype`: the re-verified pre-launch isolation is the real block, and by the time the event arrives the call has already run — aborting can't undo it and would only throw away the role's work and spend. Treat the line as a Codex-side isolation gap to report.
