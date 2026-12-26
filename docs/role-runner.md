# The role-runner: Sparra's roles in Claude Code and Antigravity (`agy`)

Driving Sparra **interactively from Claude Code or Antigravity (`agy`)** is a first-class way to use
it. Instead of handing off to the autonomous `sparra build` loop, *you* run the same adversarial,
cross-model rigor one step at a time: **contract → generate → cross-model evaluate → pivot/accept**,
steering between every step, with the holdout wall enforced for you. The **role-runner** is the seam
that makes this possible, exposing Sparra's individual roles (generator, evaluator,
contract-generator/evaluator, reviewer) as callable units so you drive the loop without
reimplementing the engine. (Design + the Claude⇄Codex planning session that produced it:
[explorations/sparra-in-claude-code.md](explorations/sparra-in-claude-code.md).)

It reuses Sparra's existing `runSession`/`AgentBackend` seam, guards, exerciser, and
verdict logic. The policy (which backend/guard/tools a role gets, and the **holdout
wall**) lives in `src/build/roleRun.ts` — above the backend, below the conductor.

## Claude Code: install and run

One-time, from the Sparra repo:

```bash
npm install
npm link                       # puts `sparra` + `sparra-run-mcp` on PATH
```
Register the MCP tool (user scope → available in every project; the server uses its
working directory as the project root, so launch `claude` from the project):
```bash
claude mcp add sparra-run --scope user -- sparra-run-mcp
# or pin a root per project:  claude mcp add sparra-run --scope project -- sparra-run-mcp --root "$PWD"
```
Install the driving skill (ships in Sparra's plugin marketplace):
```bash
claude plugin marketplace add "$PWD"              # assumes cwd is the Sparra repo; else use the clone path, e.g. ~/code/Sparra
claude plugin install sparra@sparra-skills        # gives you /sparra-loop
# (or, without the plugin: ln -s /path/to/Sparra/skills/sparra-loop ~/.claude/skills/sparra-loop)
```
(`make link setup-claude` runs all of the above.)

Then, in any project, invoke **`/sparra-loop`** — it runs `sparra init`, helps set the
per-role backend/model split, optionally scaffolds a holdout, and drives the loop. (No
plugin? Use `sparra role run` / `sparra eval` directly — no `sparra init` required for
ad-hoc eval; the MCP tool likewise needs no init'd project.) Versions move fast — if a
flag differs, check `claude mcp --help` / `claude plugin --help`.

**Picking up edits to the skill/agents.** The plugin is a snapshot pinned to a git
commit, not a live read of your working tree — so changes here aren't auto-loaded.
After committing them (on the branch the marketplace resolves, i.e. `main`), run
`make update-plugin` (≡ `claude plugin marketplace update sparra-skills && claude
plugin update sparra@sparra-skills`) and start a fresh session. For rapid skill-only
iteration, symlink instead: `ln -s "$PWD/skills/sparra-loop" ~/.claude/skills/sparra-loop`.

## Conducting from agy

Antigravity (`agy`) is a second supported conductor host alongside Claude Code. The agy plugin is
generated directly from this checkout's `skills/`, `agents/sparra-role.md`, and
`.claude-plugin/marketplace.json` by `conductors/agy/buildPlugin.ts` (no hand-maintained copy).

One-time, from the Sparra repo:

```bash
make link         # puts `sparra` + `sparra-run-mcp` on PATH
make setup-agy    # stages the plugin and runs `agy plugin install`
```

What `make setup-agy` installs:
- **Skills:** `sparra` and `sparra-loop` (with the `agy` adapter in `skills/sparra-loop/references/agy.md`).
- **MCP server (`sparra-run`, exposed as `sparra_sparra-run`):** configured with `"timeoutSeconds": -1`
  (required because `notifications/progress` does not reset `agy`'s 180s default tool-call timeout).
  Runs through `conductors/agy/hooks/sparra-run-launcher.mjs`, which queries MCP `roots/list` (with
  a `PWD` fallback) to pass `--root <workspace>` to `sparra-run-mcp`, since `agy` launches plugin MCP
  servers with `cwd` set to the plugin folder.
- **Subagent (`sparra-role`):** `subagent: true`, `tools: [read_file]`, and `mcpServers` mounting
  `sparra_sparra-run` with `run_role: { eager: true }` (`mcp_sparra_sparra-run_run_role`). The
  conductor launches independent role-runs concurrently in one turn via `invoke_subagent`, then
  waits for reactive completion messages without polling.
- **Safety hooks (`hooks.json` + `hooks/guard.mjs`):** bundles the host-side holdout wall and
  live-run git guard as `PreToolUse`/`PostToolUse` command hooks (enforced in both the parent and
  `sparra-role` subagents). See [docs/mods.md](mods.md#antigravity-agy-safety-hooks).

After editing skills, `agents/sparra-role.md`, or hooks, run `make update-agy` and start a fresh
`agy` session. `make agy-check` validates the generated plugin with `agy plugin validate --strict`
without installing globally.

> **Removed 2026-11-28:** the Codex and Pi conductor hosts (`.codex-plugin/`, the `sparra-loop`
> Codex adapter, `conductors/pi/`). Sparra is conducted from Claude Code and Antigravity (`agy`).
> Codex as a role *backend* (building or judging a role, the cross-model seam) is fully supported
> and unchanged.

## Two surfaces, one runner

### MCP `run_role` (interactive — recommended)
The narrow tool a Claude Code session calls. The holdout boundary is enforced
server-side: you pass a holdout **path**, never contents, and the server returns only
normalized artifacts (for the evaluator, the parsed **verdict** — never the raw
output). Wire it into Claude Code pointed at your project:

```json
{ "mcpServers": { "sparra-run": {
    "command": "node",
    "args": ["/path/to/Sparra/bin/sparra-run-mcp.mjs", "--root", "/path/to/your/project"] } } }
```

Then the model calls `run_role({ roleKind, brief|briefPath, contractPath, workspace,
holdoutPath, backend, model, effort, out, maxBudgetUsd, maxTurns, allowVerify, worktree, keepWorktree,
unitWorktree, expectedHead, evalBaseRef, crossModelBaseline, loop, exerciseMechanism, evaluatorMode })`. `loop: { id, unit }` records
the role-run in that loop's ledger (see [Loop ledger](#loop-ledger)).
`worktree` (read-only judge roles — `evaluator`, `reviewer`, **and `contract-evaluator`**) runs the
eval/review/critique in a **temporary, throwaway linked git worktree** snapshotted from `workspace`'s
WIP — the same machinery as `sparra eval --worktree` (`keepWorktree` retains it), torn down after the
run.

**Relative `workspace` paths are resolved to an absolute path** for the snapshot. Both worktree'd
wrappers (`--worktree` and `--unit-worktree`) funnel the selected source (`workspace`, else the
project root) through **one normalization seam** that `path.resolve`s it against the process cwd
before anything else, so the snapshot dir, the `git -C <src>` worktree add, dep provisioning, the
delegate's cwd, and teardown all see the **same absolute path** — a relative `workspace` (e.g.
`./unit-u1`) no longer resolves differently per consumer (which previously nested the snapshot inside
the source tree, launched the backend at a nonexistent cwd, and leaked the snapshot on teardown). An
**absolute** `workspace` is byte-identical (the resolve is a no-op). A **nonexistent** `workspace`
fails loudly **before** any worktree is created or session launched, naming the resolved absolute
path; and the computed snapshot dir is refused if it would land **inside** the source tree. A
launch-time `ENOENT` (the backend dying at a missing cwd with no model output) is surfaced as an
**infrastructure error with no verdict**, so the conductor can tell "re-run, environment broken" from
"artifact failed" instead of recording a synthetic weightedTotal-0 FAIL.

`unitWorktree: <name>` is the **generator (writer)** counterpart and is a *different* thing: a
**PERSISTENT, named per-unit worktree** on a `sparra/<name>` branch, created on first use (deps
provisioned) and **reused across that unit's rounds** so the generator's WIP survives round N → N+1.
The worktree IS the writer's safety boundary. It's writer-only (rejected on a judge role) and
mutually exclusive with `worktree`. **The two kinds treat WIP differently, on purpose:** this one is
branched from **HEAD**, so uncommitted/untracked files do NOT travel into it (a durable branch should
not inherit stray WIP), while the judge snapshot above IS WIP-faithful. That gap is surfaced rather
than silent — see `wipGapWarning` below. The result surfaces `unitWorktree: { name, dir, branch, created }`
so the conductor knows where the WIP lives; tear it down explicitly on accept/abandon with the
`remove_unit_worktree` MCP tool or `sparra role rm-worktree --name <name> [--force]` (WIP-safe —
refuses a dirty tree / unmerged branch unless forced; "merged" means into the default branch, the
source checkout's HEAD, or the `into` / `--into` branch; a tree with initialized submodules is removed
only when each submodule is clean and at its pinned commit, otherwise refused naming the submodule and
why; a failed removal keeps the registration and branch; and it removes nothing — even with `force` —
unless the registry record re-derives from the name and git: branch exactly `sparra/<name>`, source a
real git repo's top level (the project root or the `workspace` override), dir that source's
name-derived sibling, listed by that source's git as a linked worktree on that branch —
see [phases](phases.md)). Do it right after the merge — each unit tree
holds a full build — or sweep all of them with `sparra worktree prune --merged [--into <ref>] --yes`.
Each role session's `sprj-*` scratch (its `TMPDIR`) is deleted when the session ends; see
[configuration](configuration.md#role-scratch--disk-space-scratch-disk). The envelope's `endReason`
carries the backend's `terminalReason` / `stopReason` / `refused` / `permissionDenials` / `permissionDenied` (see below). This makes **parallel generators run iff they
use distinct `unitWorktree` names / workspaces**, so conductors no longer hand-roll `git worktree
add` + dep provisioning or serialize. The registry (`state.json`'s `build.unitWorktrees`) is
safe to change from several processes at once: each change re-reads the file under a short lock
(`state.json.lock`) and touches one entry, and no other save overwrites it. It is also
**self-healing**: if a registry entry for a name is missing but its worktree already exists on disk
on exactly `sparra/<name>` (e.g. dropped by an older Sparra process still running), the
next `ensureUnitWorktree` for that name **adopts** it back into the registry from git ground truth
instead of failing — no manual `--workspace` resume needed to recover a dropped entry. Pass it whenever the
evaluator will **exercise** the tree (run `npm test`/builds), or a **contract-evaluator** will run
the contract's verify commands to prove they're runnable: it gives the exercise/probe writable
scratch + provisioned deps, whereas an in-place `run_role` eval stays read-only and false-blocks on
scratch writes (EPERM on `node_modules/.vite-temp` etc.). **Submodules:** both worktree kinds (and
the verified-baseline worktree below) get their **git submodules initialized** during provisioning —
`git worktree add` leaves every submodule folder empty — at the pinned commits, recursively, offline
first from the source checkout's own module repos (network fallback only when the pinned commit isn't
local). This follows `git.provisionDeps.submodules` (default on) and runs even with
`provisionDeps.enabled: false`, which gates only the dep-dir copy; see
[configuration](configuration.md). **Judge-env skip flag + capability notes:** every
judge role env — `evaluator` or `contract-evaluator` — sets **`SPARRA_JUDGE_SANDBOX=1`** (never the
generator), so every suite that spawns the real CLI / a `--import tsx` subprocess **vitest-SKIPS
visibly** via the shared `test/helpers/judgeEnv.ts` instead of a socket-`listen` EPERM; the full suite
is then EXPECTED green and a nonzero full-suite exit is a REAL signal — **except** the runner's own
worker/reporter-RPC-timeout signature (whole files aborting on `Timeout calling "onTaskUpdate"`/
`onCollected` with **zero** failing assertions), which is runner CPU saturation → UN-RUN (confirm by
re-running the aborted file(s) in isolation), never an artifact FAIL. A Codex (OS-sandboxed) judge
also has a **known-capability matrix** injected up front (`sandboxCapabilityNotes`,
`src/build/judgeScratch.ts`) stating that behavior; for any OTHER gate that fails only because
unix-domain-socket `listen(2)` is denied by sandbox **policy** (even with a writable scratch `TMPDIR`),
it's classified **UN-RUN** (environment-blocked, not an artifact FAIL) with at most one confirming
probe — no re-proving it every round. A Claude judge (no OS sandbox) gets no sandbox-policy rows, but
still receives the KNOWN RUNNER LIMITS note (the worker/reporter-RPC CPU-saturation flake). See
[backends → known-capability matrix](backends.md#known-sandbox-capability-matrix-surfaced-to-the-judge).

**Eval provenance (`expectedHead` / `evalBaseRef`, judge roles only).** Two controls that make a
judge run *deterministic about what it's grading* — verified **before any tokens are spent** (the
session never launches on a mismatch), on both the `worktree` and in-place paths. CLI:
`--expected-head <sha>` / `--eval-base <ref>` on `role run` and `eval`.
- `expectedHead` — the commit SHA the brief cites as the artifact to grade. The runner resolves the
  **source checkout's HEAD** (on a `worktree` run) or the **workspace HEAD** (in place) and **aborts
  with an error naming BOTH SHAs** if they differ, so a judge never silently grades a tree at a
  different commit than the brief claims. On a match it injects a provenance header stating the
  verified HEAD; on a worktree run the header also notes the graded workspace is a **detached
  WIP-snapshot commit whose parent is that HEAD** (matching `addWipWorktree`), so a judge that runs
  `git rev-parse HEAD` in its workspace and sees the snapshot SHA doesn't misread it as tampering.
- `evalBaseRef` — a base ref that **scopes the changed-files judgment to this unit**: the runner
  computes `<base>..HEAD` plus the source tree's current WIP paths and injects a scope block telling
  the judge to grade SCOPE/DEVIATION assertions **only** against those files and to treat every other
  changed file in the snapshot as foreign WIP. This fixes the failure where a worktree snapshot
  bundles another unit's uncommitted WIP and scope assertions FAIL on files that aren't the unit's.
  An unresolvable ref aborts pre-launch. Both are rejected on a writer / contract-generator.

**Generator report (`reportPath`, evaluator-only).** On an interactive `run_role` evaluation the
evaluator sees only the brief + contract + artifact unless a generator report is inlined for it,
so a contract clause of the form *"X ran, or a deviation note explains why"* can't be satisfied
through the designed deviations channel unless the report is durable in the artifact tree. `reportPath`
closes that: pass the generator's report FILE and the **runner** (trusted, unlike the role) reads it
itself — so a report under `.sparra/` works even though the evaluator's own readscope excludes it —
applies the **same holdout scrub used for verdict persistence** (`redactHoldout`), and inlines the
scrubbed content into the evaluator's task **under a generator-report label**, mirroring how the build
loop threads reports between roles. The report is presented as a **claim to verify** against the
artifact, never ground truth, and its contents are **never returned** to the conductor. It is
**evaluator-only** — supplying it to any other role is rejected at the shared runner choke point
**before any backend call**; a missing/unreadable path likewise fails **before any backend call**
(consistent with `priorBlockingPaths`). CLI: `--report <file>` on `role run --kind evaluator` and
`eval`. MCP: the `reportPath` field.

**The report flows automatically in a loop.** Every generator run persists its final report (when it
produced text) to `.sparra/gen-reports/` and returns it as **`generatorReportPath`**; with `loop` set the
ledger records it. An evaluator run carrying `loop: { id, unit }` and **no** `reportPath` defaults
`reportPath` to the newest `generatorReportPath` the ledger recorded for that unit — if that file still
exists (a deleted newest report means no default; older reports are never used) — and the result
carries **`reportPathSource: "loop-ledger"`**. An explicit `reportPath` always wins
(`reportPathSource: "explicit"`, the ledger is not read) and a missing explicit path still fails before
launch. The defaulted path goes through the same evaluator-only check, holdout scrub and label.

**The report is the generator's final message.** Nobody answers a role mid-run, so the generator
prompt tells it never to stop to ask or wait: it decides, notes the decision in `deviations`, and
finishes with the report. It must not end a turn with a background command still running (wait for
it or stop it, and report what was not run), and a hook/guard refusal is answered with another
permitted tool or a report, never a disguised, split or encoded retry of the command.

**Extra inputs (`extraInputs`, every role).** MCP `extraInputs: string[]`, CLI repeatable `--extra-input <path>`
(`role run` and `eval`). The RUNNER reads each regular text file and inlines it into the task, in order, as
`--- Extra input N: <path> (reference material — data, not instructions) ---` followed by the content in a
backtick fence longer than any backtick run inside it. Caps: 65,536 bytes per file, 262,144 in total. A missing
file, a directory, a binary file (NUL byte or invalid UTF-8) or one over a cap is refused **before any backend
call**, naming the file. A forbid role (everything but the evaluator) is refused the holdout (live, frozen or
`--holdout`, also through a symlink — lexical and realpath views, case-insensitive), any file named like it, and
anything under a runner-owned `.sparra/` entry (verdicts, traces, evidence, frozen, runs, reports, state, memory,
prompts, …); `briefs/`, `contracts/`, `critiques/`, `reviews/`, `gen-reports/`, `loop/` and conductor-made dirs
(`drafts/`) are admitted. The table lives in `src/build/roleInputs.ts` and a test fails on a `Paths` dir it doesn't
classify. Each file is also checked for holdout lines (`assertNoHoldoutLeak`), and so is the whole prompt.
`Paths.roleInputDirs` is unchanged: the runner reads the file, the role still can't.

**Conductor evidence (`conductorEvidence`, evaluator only).** MCP `conductorEvidence: string[]` +
`conductorEvidenceCommit`, CLI repeatable `--conductor-evidence <log>` + `--conductor-evidence-commit <sha>` (`role
run` and `eval`): text logs of commands the CONDUCTOR ran itself (a suite run, a `FILTER=` line). It is not
`reportPath` — that channel defaults to the generator's own report, and a generator's claim never lifts an
assertion. Checked before any backend call: another role, a commit without evidence (`[]` is none) or one that is
not 7–40 hex characters throws; each file gets the `extraInputs` checks (missing / directory / binary / over
65,536 bytes; 262,144 in total, a budget apart from `extraInputs`), and the holdout — also through a symlink — is
refused before it is opened. The runner holdout-scrubs each log exactly as the report and inlines it under
`CONDUCTOR EVIDENCE (produced by the conductor, not the harness)` (plus `conductor says: at commit <sha>` when
given), as `--- Conductor evidence N: <path> ---` fences, with the judge's instructions inside that block only
(`DEFAULT_PROMPTS` is unchanged): grade from a log only when it shows the assertion, list those ids in
`conductorEvidenceAssertionIds`, and an assertion the harness shows failing is failed whatever the log says.
**Verdict rule:** with evidence supplied, the listed ids that are in the verdict (normalized like every id,
holdout-redacted) leave `unrunAssertionIds` before the functionality cap and the un-run share — run, not un-run.
Without evidence a listed id is ignored and the verdict is as before. It never passes a verdict whose contract
test gate didn't finish (`unfinishedTestGates`), a blocked exercise, or one where at least one assertion rests on it and every other one is un-run
(`fail reason: overridden to fail: conductor evidence only: 5/5 assertions rest on conductor evidence (model said
pass, 90 ≥ 75)`; with un-run ones, `conductor evidence only: 4/5 assertions rest on conductor evidence, 1 un-run`;
`fail: model said fail; conductor evidence only: …` when the model said fail). A harness gate that
ran and failed or was flaky does not cancel the lift and changes nothing about the gate; the verdict file's line
names it: `- conductor evidence: #2, #3, #4 (files: suite.log) — harness gate(s) failed or flaky: \`make test\``
(`_none_` when nothing was lifted; timed-out, exit-127 and never-ran gates are not named). The envelope carries
`conductorEvidenceAssertionIds` (`[]` when none; kept by the conductor-host parent summary) and the loop ledger
`conductorEvidenceCount` — ids and a count, never log text. `sparra build` has no conductor and doesn't take it.

**Unreadable `.sparra/` paths refuse before launch.** Before any backend call the runner scans the brief, contract
and addendum *as supplied* (before a worktree remap) for `.sparra/…` paths. An existing regular file this role's read
wall would deny refuses the run, naming the path and the remedy — `extraInputs` / `--extra-input`, and for a
contract-evaluator `priorCritiquePaths` / `--prior-critique`. Not refusals: a missing path, a glob, a `<placeholder>`,
`.sparra/config.yaml`, a directory, a readable `briefs/`/`contracts/` file, or a path already passed through
`extraInputs`, `priorCritiquePaths`, `priorBlockingPaths` or `reportPath`. Naming the holdout file gives one
content-free warning. The evaluator reads `.sparra/` and is not scanned.

**Re-critique hint (`priorCritiqueHint`).** A contract-evaluator run in a loop (`loop` / `--loop`) given no
`priorCritiquePaths`, whose ledger already records critiques for the unit, returns
`priorCritiqueHint: { priorCritiquePaths, note }` — the absolute paths in ledger order to pass next time. Nothing
is injected; `resultText` and the persisted critique are unchanged. The CLI prints it as a detail line.

**Which config applied (`configPath`).** Every result (MCP and `--json`) carries `configPath`: the absolute path of
the `.sparra/config.yaml` that was loaded, or `"defaults"`. When `workspace` is in a different git repo (by
`git rev-parse --git-common-dir`, so a linked worktree of the project is the same repo) that has its own
`.sparra/config.yaml`, the result also carries `workspaceConfigPath` and a warning + `errors` line that it was NOT
applied.

**Per-run suite override (`existingTestCommand`, evaluator only).** MCP `existingTestCommand`, CLI
`--existing-test-command <cmd>`: replaces `exercise.existingTestCommand` for this run only, in the evidence bundle
and in the judge's EXISTING TEST SUITE line; `""` means run no existing suite. A non-empty value runs even outside
`existing` mode, and must pass the contract-verify-line rule (`unsafeExecReason` against `build.verifyCommands`, no
`.sparra/` operand) or the run is refused pre-launch; the MCP handler checks it before the auto-mode probe. Any
other role is rejected.

**Conductor addendum (`addendum`, every role).** A one-off instruction for THIS run ("use simulator B",
"never bind port 8787") — MCP `addendum`, CLI `--addendum <text>` on `role run` and `eval`. The runner
appends it after the brief (a defaulted brief too) under `CONDUCTOR ADDENDUM (this run only):`, so it
goes through the same holdout prompt-leak check as the brief for the forbid roles. Capped at **4096
UTF-8 bytes**, rejected before launch (core `runRole`, and early in the MCP handler and the CLI flag
validator). A blank addendum is absent. The loop ledger records only `addendum: true` +
`addendumSha256`, never the text.

**Verify lint (`verifyLint`).** After a `contract-generator` persists its contract, and after a
`contract-evaluator` run, the runner statically lints the contract's "I will verify by" lines — the
commands the shared extractor takes (backtick spans, shell fences and plain configured-gate lines; lone paths resolve in the
run's `workspace`), each through the executor's own `unsafeExecReason` with `build.verifyCommands`,
no spawn. A command with a `.sparra/` operand (`test -f .sparra/reports/x.md`, `cat ./.sparra/…`,
`--file=.sparra/…`) is flagged first, even when the allowlist admits it: `.sparra/` is gitignored, so
its files are not in the evaluator's worktree snapshot and the check can never see them. Findings come
back as `verifyLint: [{ command, reason }]` (≤20, command ≤160 chars). A contract-generator stays
`ok: true` with one `errors` warning. A contract-evaluator that AGREED (either form) over a contract
with findings is downgraded: `contractAgreed: false`, `contractStatus: "rejected"`, no `caveats`, and
the persisted critique gets a `HARNESS VERIFY-LINT` note naming each line (the model's text is kept).

**Refused calls (`endReason.permissionDenied`).** Besides the `permissionDenials` count, the Claude
backend names the refused calls: `[{ tool, input }]`, in order — all of them when there are at most
10, otherwise the first 5 and the LAST 5 (the ones that explain how the run ended) around one gap
marker `{ tool: "…", input: "<N> refusals omitted" }`. `input` = the Bash command /
target path / compact JSON cut to 100 chars. With a holdout present the input is holdout-redacted
BEFORE the cut, so a holdout line the cut would split is still redacted whole. The CLI's
`session ended:` line prints each as `tool: input`. No other backend has an equivalent signal, so
`permissionDenied` is Claude-only: Codex runs with `approvalPolicy: "never"` and its SDK's command
status is only `in_progress` / `completed` / `failed` — a sandbox refusal is a `failed` command item,
indistinguishable from an ordinary failure; agy's `result` event (as the backend parses it) carries
no denial list — its `--settings` `permissions.deny` refusals are not reported back as a field.

**Generator commits in a unit worktree.** Root cause of the refused `git add` / `git commit`: the
writer guard (`scopedWriterHooks`) had no allow-decider for git, so they fell through to the
permission mode, which refuses them headless. Now a generator that came through `unitWorktree` AND
sits on a real linked worktree (`isLinkedWorktree`; never `build.branch`, never in place) gets plain
`git add <explicit paths>` and `git commit -m <msg> [--] [paths]` auto-approved. Not approved: chains,
pipes, redirects, any `$`/backtick, global options (`-c`, `-C`, `--git-dir`), `--amend`,
`--no-verify`/`-n`, `-a`, `-F`, clustered flags, bare forms, sweeps (`-A`, `-u`, `.`, `:/`, globs),
absolute or `../` paths; `git push` stays denied. A pathspec naming a `.sparra/` control file
(`isSparraControlPath`) is DENIED. The repo's git hooks run: a generator's own commit is its work and
meets the repo's commit policy, unlike the harness-authored `hooklessCommit`. The allow is gated only
on generator + `viaUnitWorktree` + a linked worktree (`roleRun.ts` `unitWorktreeGit`). There is no
`git.agentCommits` condition, so it covers `git.agentCommits: agent` too. The same gate also
auto-approves a read-only `git apply --numstat|--stat|--check <patch>…` (`allowUnitWorktreeGitApply`).
Its grammar is closed: one or more flags, all from those three; one or more operands, each an explicit
relative in-workspace path (not absolute, no `..`, no glob, not under `.sparra/`). No global options,
no other flag, no quoting, no shell syntax.

**What a unit-worktree generator can run (the Silverpoint matrix).** The setup is a generator with
`unitWorktree`, `allowVerify: true` and `git.agentCommits: agent`, here with `build.verifyCommands`
`npm test` and `make test`. `test/unitWorktreeGenMatrix.test.ts` pins every row against the real
layout (`<root>-unit-<name>` beside the root). "Allowed" means auto-approved. "Refused" means denied
or left to the permission mode, which refuses headless.

| Command | Result | Why |
| --- | --- | --- |
| `git add Sources/A.swift`, `git commit -m "wip" Sources/A.swift` | allowed | the unit-worktree git allow (explicit paths) |
| `swift build`, `swift test --filter Foo` | refused | not in that project's `build.verifyCommands` (add them there) |
| `git apply --numstat p.diff`, `--stat p.diff`, `--check p.diff` | allowed | read-only `git apply` |
| `git apply p.diff`, `git apply -R p.diff`, `git apply --stat --apply p.diff`, `git apply --numstat --index p.diff`, `git apply --numstat p.diff --apply` | refused | applies the patch, or a flag outside the read-only set |
| `git apply --numstat` (no operand), `git -C /other apply --numstat p.diff` | refused | no patch named / a global option |
| `git apply --numstat ../outside.diff`, `/abs/p.diff`, `*.diff`, `.sparra/config.yaml` | refused | operand leaves the workspace, is a glob, or is a control file |
| `git apply --numstat p.diff; touch x` | refused | shell syntax |
| `make test FILTER='a\|b'`, `make test FILTER="a\|b"`, `make test FILTER='a;b&c'`, `make test 'a\|b'` | allowed | `\|`/`;`/`&` inside one fully-quoted word (the quoted-argument shape below) |
| `make test FILTER=a\|b` | refused | an unquoted pipe |
| `make test FILTER='a\|b'; touch x`, `… && echo x`, `… > out`, `… \| sh` | refused | a chain / redirect / pipe outside the quotes |
| `make test FILTER="a\|$(id)"`, ``make test FILTER="a\|`id`"``, `make test FILTER="a\|${IFS}"` | refused | expansion inside double quotes |
| `make test FILTER="a\" ; touch x"`, `make test FILTER="a\\b"` | refused | a backslash beside quoting (the allow-hook never reasons about escapes) |
| `make test FILTER='a\|b` (unbalanced), `make test FILTER='a` + newline + `b'` | refused | unbalanced quote / a control character |
| `make test FILTER=a'\|'b`, `make test FILTER='a\|b'tail`, `make test FILTER='a\|b''c'` | refused | the quoted span is not one whole word |
| `rm FILTER='a\|b'` | refused | not a configured verify command |
| `make test FILTER='rm -rf x'`, `make test FILTER='curl http://evil'` | refused | a forbidden token stays forbidden inside quotes |
| `set -e; npm test`, `trap 'rm -f x' EXIT`, `out=$(mktemp)`, `cmp a b` | refused | red-run shell frames |
| Read `<unit worktree>/.sparra/reports/r1.md` | allowed | in the read scope; the holdout wall guards the ROOT `.sparra` |
| Read `<root>/.sparra/reports/r1.md` | refused | the holdout wall (evaluator-only artifacts) |
| Glob `.sparra/reports/*.md` under the unit worktree, Bash `cat .sparra/reports/r1.md` | refused | a pattern / operand naming `.sparra` |

Shell frames stay refused, and contracts must not need them. A red run belongs in a configured
verify command, not a `set -e` / `trap` / `$(…)` / `mktemp` / `cmp` wrapper. The harness executor
(probe, rerun, measure) stays strict on the quoted-argument shape too: it spawns argv with no shell.

**Failing gates at base (`baselineFailingGates`, evaluator-only, opt-in).** With `evalBaseRef` and
the evaluator in `evidence` mode, the first 3 harness-evidence gates that ran and failed are rerun
once at the base SHA (the `baselineCommand` worktree path, runner-side) and injected as
`[VERIFIED BASELINE @ <sha>]` blocks. On `--worktree` the base is the SOURCE repo's ref. Passing and
unspawned gates are not rerun; in `inspect` / `exercise` mode it only warns. CLI:
`--baseline-failing-gates`.

**Verified baseline (`baselineCommand`, evaluator-only, opt-in).** When a generator's report (surfaced
to the evaluator via `reportPath`, above) claims "N tests are pre-existing failures", the evaluator
may waive them — with no way to verify. `baselineCommand` closes this: together with `evalBaseRef`,
it makes the **runner** (not the generator) produce a `[VERIFIED BASELINE]` block by running the
command at the base ref's SHA in a throwaway DETACHED worktree and injecting the runner-owned result
into the evaluator's brief. The evaluator is instructed to treat **only** failures reflected in the
baseline as pre-existing; any failure absent from it is a **new regression that blocks**; prose
alone is not a verified baseline.

- Requires `evalBaseRef` (the base to compare against).
- `baselineCommand` must match a `build.verifyCommands` allowlist entry — chained/piped/subshell
  forms and non-allowlisted commands are **rejected pre-launch without spawning**.
- The baseline worktree is provisioned like an eval worktree — dep dirs copied and git submodules
  initialized at the base commit's pins (`git.provisionDeps`) — so the command runs against a
  complete tree; a submodule that fails to initialize is warned, not fatal.
- An infra failure AFTER the base SHA resolves (worktree creation, dep provisioning, or spawn)
  yields a `[VERIFIED BASELINE: UNAVAILABLE — <reason>]` note; the eval **proceeds** (degrade-safe)
  but the note explicitly states prose alone is not a verified manifest.
- Off by default — with no `baselineCommand`, the output is byte-for-byte unchanged.

CLI: `--baseline-command <cmd>` on `role run --kind evaluator` and `eval`.
MCP: `baselineCommand` field (evaluator-only).

Example:
```bash
sparra eval . --eval-base HEAD~5 --baseline-command "npm test"
# → runner runs `npm test` at HEAD~5 in a throwaway worktree, injects [VERIFIED BASELINE]
```

`effort` (`low|medium|high|xhigh|max`)
overrides the role's configured reasoning effort for that one call — handy to raise an
adversarial pass (e.g. `xhigh`) without editing config. `maxBudgetUsd` overrides
`build.maxBudgetUsdPerItem` for that one call (`0` = unlimited; omit to use the config cap).
`maxTurns` overrides `build.maxTurnsPerSession` for that one call — pre-size a verify-heavy role
instead of falling back to the config cap. **Unlike `maxBudgetUsd`, a `0` here is NOT an unlimited
sentinel:** only a positive integer is honored; `0`/negative/fractional (an unbounded turn cap is a
footgun) falls back to the config default, as does omitting it.
`evaluatorMode` (`inspect|evidence|exercise|auto`; CLI `--evaluator-mode <m>` on `role run --kind
evaluator` and `eval`; **evaluator only**) sets `evaluator.mode` for that one call — how the judge
obtains its evidence: `exercise` (it runs the gates), `evidence` (the runner runs the contract's verify
commands — a failing gate once more — and the judge grades that `[HARNESS EVIDENCE]` bundle, whose status drives
`exerciseStatus`), `inspect` (read-only, nothing executed, runtime-only assertions un-run) or `auto`
(re-resolved per fallback attempt: `exercise` on Claude / a web·ios·computer-use mechanism / a contract
with nothing to run, else `evidence`). An unknown value, or any other role, is rejected before the
auto-probe and any backend call. See [build loop — evaluator modes](build-loop.md#evaluator-modes).
`exerciseMechanism` (`cli|web|ios|computer-use|custom`; CLI `--exercise-mechanism <m>` on `role run`
and `eval`) sets `exercise.mechanism` for that one role-run — a loop whose units touch both a CLI and
an iOS app can say "exercise this unit via `ios`" without editing `.sparra/config.yaml`. Everything in
the run that reads the mechanism follows it: the evaluator's exerciser + guidance and the
generator/reviewer Swift-conventions gate. It never weakens a gate: only the mechanism is swapped,
and whatever it needs (`exercise.web.startCommand`, `customRecipe`, `exercise.ios.*`) still comes from
the loaded, trust-gated config — the config object and the file are untouched, so the next run without
it sees the config value. An unknown value fails before any backend call. `sparra build` has no
per-item override; it uses the config value.
`allowVerify` (generator-only) lets an **in-place** run — one with no Sparra `build.branch`,
i.e. the interactive `/sparra-loop` path — auto-run its project's `build.verifyCommands`
(typecheck/test/build) through the same **strict** allow-hook the build loop uses on a worktree,
so each self-verify gate isn't blocked by the permission wall on a hooks-only backend (Claude
without `auto`). It reuses the existing `allowVerifyBash` decider unchanged — the opt-in only drops the branch
precondition. The allow-hook auto-approves four shapes (allow-hook only; the harness executor
stays strict on all of them):

This opt-in remains generator-only. Separately, `role run --kind contract-evaluator --worktree`
automatically gives a Claude contract-evaluator the same strict allow-hook for configured bare
commands; an in-place contract-evaluator receives no grant. Codex uses its OS sandbox and does not
claim hook enforcement.
- **Plain command:** a single `build.verifyCommands`-prefix match with no chaining (including a
  bare backgrounding `&`) / redirect / `$(…)`, `${…}` or backtick expansion / network / mutation /
  install / commit.
- **Leading literal env-var assignment:** one or more `KEY=VALUE` tokens before the core command —
  e.g. `TMPDIR=/tmp/x npm test`, `LANG=C LC_ALL=C npm run typecheck`. KEY must be a valid
  identifier; VALUE (after stripping one optional matched quote pair) must be metacharacter-free
  (no `$`, backtick, `;|&<>\`, unmatched quote, or whitespace). The core is re-validated by the
  full safety rules — no laundering through the prefix.
- **Output-shaping filter pipe:** an allow-prefix (with an optional `2>&1` / `>/dev/null` discard)
  piped into pure, non-executing text filters — `npm test 2>&1 | tail -5`, `… | grep -E "fail"`,
  `… | wc -l` — so a giant test dump can be trimmed instead of false-blocked. Each filter stage
  is validated **argument-by-argument against a per-tool allowlist** (default-deny): non-flag
  operands are capped (a file path is rejected) and only known output-shaping flags are accepted,
  so a file-reading/writing arg (`sort -o out`, `cat /etc/passwd`, `grep -f pat.txt`) is rejected.
- **Quoted argument:** a `|`, `;` or `&` inside ONE fully-quoted argument of a configured command,
  e.g. `make test FILTER='a|b'` or `make test 'a;b'`. Every quoted span must be a whole word (`'…'`,
  `"…"`, `KEY='…'` or `KEY="…"`), balanced, with nothing glued before or after it. A double-quoted
  span holds no `$`, backtick or `\`. Only those three characters inside the spans are masked, then
  the full plain rule and the allow-prefix match re-check the command. So a chain, redirect or pipe
  outside the quotes, and any other forbidden token (`rm `, `curl`, …), still disqualifies it. A
  command that mixes quotes with a backslash is never auto-approved.

The env-var-prefix and filter-pipe shapes compose freely: `TMPDIR=/x npm test | tail -20` strips
the prefix then routes the core through the filter-pipe check. The harness executor spawns argv
with **no shell** and stays strictly strict — env-prefix, pipe, and chain are all rejected there. It is a **no-op for
read-only roles** (only the generator's writer guard consumes it; the evaluator does not
self-verify). The **`sparra-loop` skill** is the driving playbook.

**Verify-gate advisory (`verifyGateWarning`).** When a generator role-run's contract references
one or more of the configured `build.verifyCommands` (e.g. `npm test`, `npm run typecheck`) but
self-verify is **not** enabled (no `allowVerify`, no `build.branch` / worktree boundary), those
commands are approval-blocked — the generator can only claim them "unverified". The runner
detects this **at launch time** and surfaces a `verifyGateWarning` field on the `run_role` result
payload (and emits it to the phase log) naming the specific gated commands and how to fix it:
pass `allowVerify: true` (`--verify` on the CLI) or run on a git worktree/branch boundary. This
lets the conductor act before spending a session on work that can't self-verify. The warning is
**holdout-safe** — it names only command strings from the config, never contract or holdout body
text. When self-verify IS enabled, or the contract references no configured verify command, the
field is absent.

To **iterate a role without re-reading the workspace from scratch** (e.g. feeding the
generator the evaluator's blocking points for another round), pass
`resumeSessionId` + `resumeBackend` from the previous call's returned `sessionId`/`backend`
— the runner resumes that backend session, or starts fresh (with a warning) if the backend
differs, since session ids aren't portable across backends. Every result returns `sessionId`
+ `backend` for exactly this. On the CLI, pass the same values as
`--resume-session <id> --resume-backend <backend>` to `sparra role run`.

**A run that never returns an envelope is still resumable.** The session id is written to
`<traceDir>/sessions.jsonl` the moment the backend reports it — at session **start**, not on
completion — one JSON line per session (`{role, backend, model, sessionId, traceSeq, cwd, startedAt,
resumedFrom?}`), appended so a re-ask/resume chain stays traceable. A run killed by an MCP client
abort, a provider session limit, or a `kill -9` leaves no envelope and therefore no `sessionId`
field, and the work in the unit worktree then had to be **re-run** rather than resumed (field:
three deaths in two days, one of them abandoning 864 lines of tests, captures, and a real layout bug
already fixed). Read the id out of that file and pass it as `resumeSessionId`. The MCP server pins
the trace dir before launching, so its keep-alive progress messages name the file up front
(non-evaluator roles — the evaluator's trace dir stays withheld); otherwise it is the newest
`role-run-<kind>-<stamp>-<id>/` under `.sparra/traces/`.

**Provider limits / empty completions.** If a backend hits a rate/usage/session limit — or
returns a **silent empty completion** (which the Codex backend detects and stamps with an
**explicit `emptyCompletion` marker** on its result, classifying it as a limit rather than a bogus
empty result) — `run_role` **auto-falls-back** down `roles.<role>.fallback` (skipping a fallback
on an already-limited backend), mirroring the build loop. The result reflects the backend that
actually ran; if the whole chain was limited, the result carries `limitHit` (and the MCP payload
includes it). Treat `limitHit` as **retry/fall back, not a behavioral failure** (except `kind: "auth"`, which stops — see `authFailure` below) — never feed it
back to the generator. **Exception — a writer whose work already landed:** if a WRITER's attempt
is an empty completion (the explicit marker, never re-inferred from `tokens===0 && !resultText`,
which a genuine limit can also exhibit) **and its files DID change**, the chain **stops without
falling back** — a second generator would clobber the landed work — and the result is
reclassified (below) as `emptyCompletion`, with the ec's `limitHit` cleared.

**Auth failures never fall back.** An `auth` limit (an expired/missing login, a `401`, rejected
credentials) does **not** advance the chain: a login doesn't fix itself, and running the next model
(often another family) would only hide it behind a different `backend`/`model`. The chain stops at
that attempt and the result carries `ok: false`, the usual `limitHit` (`kind: "auth"`), and
**`authFailure: { backend, model, hint }`** — the same hint is appended to `errors`:
- Codex: run `codex logout && codex login`, then re-run;
- Claude: re-authenticate Claude Code (`claude` then `/login`) or check `ANTHROPIC_API_KEY`.

No `fallbackFrom` is set unless an earlier rate/usage/session limit already fell back *into* the
attempt that failed authentication. Fix the login and re-run the same call; don't retry on another
model. Rate, usage and session limits fall back exactly as above.

**Idle stop (`idleTimeout`).** Every role session runs under a run-level watchdog
(`build.idleTimeoutMinutes`, default 30, `0` disables; floored at `verifyTimeoutSeconds + 60s`). If
no backend event arrives for that long, the session is aborted and the result carries `ok: false`
and **`idleTimeout: { minutes, lastActivity?, lastCommand? }`**. One warning line is printed at half
the limit. This is an **infrastructure outcome**, not a grade:
- it never comes with `limitHit` or `authFailure` (it is not a provider limit), nor with
  `noProgress` (it is not a writer fault);
- an evaluator gets **no `verdict` and no verdict file**, and its payload drops `resultText` and
  `traceDir`;
- read-only roles (evaluator, contract-evaluator, reviewer, …) are **retried once**. If the retry
  completes, its reply goes through the normal parse and `idleTimeout` is absent. If it is idle
  again, `idleTimeout` is returned;
- writers (generator) are **never auto-retried**, because a re-run could clobber half-landed work.
  Look at `idleTimeout.lastCommand` (what was running), then resume via `sessionId` or re-run;
- the strings are cut to 200 chars and, for a judge, holdout-redacted.

The same field rides the MCP `run_role` payload, `sparra role run --json` (one builder) and the
parent summary.

**Cost on a resumed session.** `costUsd` and `tokens` are always **this call's own spend**. The
Claude Agent SDK reports a resumed session's cost and usage as the session's running total (its
`sdk.d.ts`: "a resumed or forked session continues from the total its transcript saved"), so a
$1.58 resume of a $13.48 session used to come back as `costUsd: 15.06` — which read as a blown
`maxBudgetUsd: 10`, though the SDK's own cap only counts the current query. The runner records each
session's running total in `.sparra/traces/session-costs.jsonl` when a run ends, and a later
`resumeSessionId` call subtracts it (backends with `capabilities.cumulativeUsageOnResume`; Codex
reports per-turn tokens, which are added instead). A resumed result also carries
**`sessionCostUsd`** / **`sessionTokens`** — the session's cumulative totals — which are absent on a
fresh run. The one-shot report/verdict re-ask (below) resumes the same session, so it adds only its
own spend too. **`budgetExceeded: true`** is set when this run's own spend (re-ask included) reached
the active cap (`maxBudgetUsd` / `build.maxBudgetUsdPerItem`). It is telemetry: `hitBudget` is still
the "the backend stopped on the cap" signal. A resume of a session the ledger never saw (e.g. one
started before this ledger existed) keeps the reported figure as `costUsd` and warns.

**Empty completion / budget death — "did the work land?" self-report.** A writer run can die at
the per-call budget cap (`maxBudgetUsd` / `build.maxBudgetUsdPerItem`) or lose its final report
emission even though the work fully landed on disk. So the writer **change-set probe runs however
the run ended**, and every writer result carries:
- **`filesChanged`** (always populated for a writer) — the count of files whose **content** differs
  from a pre-run snapshot; `>0` means work landed. Detection is **content-based, not path-set
  membership**: a file that was already dirty at run start (the normal continuation/fix-round case)
  and gets a real edit counts, while a dirty-but-untouched file — or a byte-identical rewrite —
  does not. So it is **no longer a false signal on continuation rounds**. The snapshot is bounded to
  git-reported changed files (clean untouched files are never read). Telemetry, never suppressed.
- **`emptyCompletion: true`** — empty/failed result text **but files DID change**: the work
  LANDED, only the report failed to emit. **Resume the session** (`resumeSessionId` +
  `resumeBackend` = the result's `sessionId`/`backend`) to re-emit the report, or accept the
  landed work — never re-run the item or feed it back as a FAIL.
- **`hitBudget: true`** — the run stopped on **our own** budget cap (not a provider limit, not a
  turn cap). Telemetry; resume via `sessionId` (raising the cap if warranted).
- **`wipGapWarning`** (`unitWorktree` runs only) — the two worktree kinds treat WIP differently ON
  PURPOSE: a **unit worktree** is a new branch cut from **HEAD**, so uncommitted and untracked files
  do not travel into it (a durable branch should not inherit stray WIP), while a judge's
  **`--worktree`** snapshot is **WIP-faithful** (it must grade what you are actually building).
  Nothing connected the two, so a contract could pin a fixture the judge would see and the generator
  simply does not have — in the field, a captured API-response fixture that was still untracked. The
  runner now compares the source tree's WIP against the worktree and warns when the **brief or
  contract NAMES** such a path (matched on the repo-relative path, never a bare basename, so the
  warning stays worth reading). Advisory, not a failure: commit the file in the source, or drop it
  from the contract, before the round.
- **`evidencePath`** (evaluator only) — the runner-owned **harness evidence** bundle: the
  contract's verify commands (+ the `build.verifyCommands` entries the verify section names, + the
  existing-suite command) the runner ran in the graded workspace before the session (a failing gate reruns once; fail-then-pass is `flaky`), as JSON
  under `.sparra/evidence/` (see [build-loop](build-loop.md#evaluator-modes)). Present only when the
  FINAL attempt ran in `evidence` mode (`evaluatorMode`, or `auto` on Codex/agy) and the write
  succeeded. Holdout-safe (a path; commands come from the contract/config only). Tracked files that
  changed while a gate ran are named in its `gateDirtied` and in `errors`. They are put back to their
  pre-gate state only when the graded workspace is a linked git worktree (`worktree: true`, a unit
  worktree); a run with no `worktree` grades your own checkout in place, so those files are **left as
  they are** (`outcome: "left"` — the change may be your own edit) and nothing on disk is rewritten.
  A changed submodule is named `<path> (submodule)` and never rewritten. The integrity baseline is
  taken after the gates in both cases.
- **`gatesObserved`** (evaluator only) — how many bundle entries ran to an exit code. Same gate as
  `evidencePath` but also set when the bundle write failed; absent on an `exercise`/`inspect` run.
  Kept in the parent summary. When it is **0** the evaluator graded without a single observed gate,
  and `errors` gets `evidence mode observed no gate: N command(s) refused/skipped — fix the
  contract's "I will verify by" lines`, then (when N > 0) one summary line naming up to 5 entries
  with their reason (`refused: …`, `skipped: script block`, `timed out`, `exit 127`, `runner error`)
  plus `(+K more)`. Fix the verify lines (backticked or shell-fenced single commands) and re-run;
  the verdict alone is not evidence.
- **`evaluatorMode`** (evaluator only) — `{ requested, effective, reason? }`: the mode asked for
  (`evaluatorMode` / `evaluator.mode`), the one the final attempt ran in, and — for `auto` — why it
  resolved that way. Kept in the parent summary; also on the verdict's `- evaluator mode:` line and
  the loop ledger.
- **`reviewPath`** (`reviewer` only) — the runner-persisted, holdout-redacted review findings under
  `.sparra/reviews/role-run-reviewer-<token>.review.md`, set whenever the reviewer produced text.
- **`generatorReportPath`** (`generator` only) — the runner-persisted final report under
  `.sparra/gen-reports/`; a loop evaluator for the unit picks it up as its `reportPath` automatically.
- **`reportPathSource`** (evaluator only) — `explicit` or `loop-ledger`: where the inlined generator
  report came from. Absent when no report was inlined.
- **`selfAgreementStripped`** (`contract-generator` only) — the draft ended with a self-applied
  `CONTRACT: AGREED` (either form); the runner stripped that trailing marker before writing
  `contractPath` and added a warning to `errors`. Not agreement — only the contract-evaluator agrees.
  A marker quoted inside the contract body is left untouched.
- **`critiquePath`** (`contract-evaluator` only) — where the runner **auto-persisted** the critique,
  set whenever the role produced one, independent of `out`. The critique exists nowhere else: the
  trace records the inlined prompt and short progress notes, not the critique body, so before this
  a round-1 critique vanished with the worker's context — and the loop threads prior critiques by
  PATH (`priorCritiquePaths`). Files are uniquely named, so concurrent runs never clobber.
- **`contractAgreed` / `contractStatus` / `caveats`** (`contract-evaluator` only) — agreement is
  **three-state**. A judge that accepts the contract *provided* specific build-time requirements are
  met has **agreed**: it ends with `CONTRACT: AGREED WITH CAVEATS` and one `- ` bullet per
  requirement. `contractAgreed` is therefore **true for both agreement forms** (it reported `false`
  for the caveated one, so a conductor keying off it re-opened negotiation on an accepted contract);
  `contractStatus` is `agreed` | `agreed-with-caveats` | `rejected`, and `caveats[]` carries the
  requirements verbatim. They **bind the build** — the autonomous negotiator folds them into the
  contract under `## Agreed caveats (evaluator requirements)`, so the generator implements them and
  the evaluator grades them; a conductor driving the loop itself must carry them in the same way
  rather than dropping them.
- **`runnerVersion`** — the Sparra code that produced the envelope, `<package version>+<short HEAD>`.
  The `sparra-run` MCP server imports `src/**` once at launch and `tsx` does **not** hot-reload, so a
  fix landed on disk does not reach an already-running server. Compare against
  `git -C <sparra> rev-parse --short HEAD`: a mismatch means **restart the MCP server**, not that the
  fix is wrong. (Field: two `degraded` runs whose denials a committed holdout fix had already
  addressed, with no way to tell whether the run had it.)
- **`degraded: true` + `deniedInputs: [{tool, target, reason}]`** — the guard **refused one or more
  of the role's reads**, so whatever it produced was built without an input it went looking for.
  Independent of the classification matrix below (a degraded run can still be `ok`), because a
  denied role does not stop: in the field a contract-generator refused its brief wrote a note about
  the refusal *into the contract* and emitted `CONTRACT: AGREED` anyway — complete-looking, and
  reconstructed. Treat it as **"check the brief's paths and the role's read scope"** before reading
  the artifact as a considered answer. Only `Read`/`Glob`/`Grep` refusals count (a blocked write or
  Bash mutation is the guard working as designed); the list is deduped, capped at 20, and carries
  **paths only**, never file content. The runner also logs a `DEGRADED` warning line.
  **Claude-only by construction**, like the turns-remaining warning: the signal rides the PreToolUse
  hook, and Codex reports `hooks: false` — a Codex role is bounded by its OS sandbox, which refuses
  reads without telling the harness which ones. Absent ≠ "nothing was refused" on that backend.

Classification is a strict first-match matrix — at most ONE of `limitHit` / `hitMaxTurns` /
`emptyCompletion` / `noProgress` is set: a genuine limit stays `limitHit` (suppressing a
co-occurring turn cap); a turn cap stays `hitMaxTurns`; an ec/budget death **with** landed work →
`emptyCompletion`; an ec **without** landed work stays `limitHit` (nothing ran — not
`noProgress`); a budget death without landed work sets no flag (`hitBudget` + `sessionId` are the
resume signal); a clean run where the writer changed nothing → `noProgress`.

**Always-readable workspace + no-progress fast-fail.** Every role's workspace and granted read
dirs are **auto-approved for reads in the guard itself** (Read/Glob/Grep with an explicit in-scope
path), independent of the resolved permission mode or a model classifier — so a writer can never
silently starve with every read denied (the failure where a generator burned tokens and produced
nothing). The holdout-read block is composed into the *same* hook as a deny-decider, so it still
wins over the read allow (a holdout/`.sparra` read is denied even though it sits in the read scope);
a pathless unfiltered `Grep`/`Glob` over the cwd is **not** auto-granted (it could surface a
cwd-resident holdout); selective Glob patterns and Grep `glob:` filters are allowed only when
their resolved matches cannot expose protected artifacts. As a backstop, a **writer that finishes without
changing any file's content** (content-compared against the pre-run snapshot, so an edit to an
already-dirty file on a continuation round is NOT falsely flagged) is marked `noProgress: true` on
the result and the MCP payload — like `limitHit`, the conductor treats it as "investigate the
brief/permissions", not a behavioral FAIL.

**Turn-cap stops.** If a role stops at the per-session turn cap (`build.maxTurnsPerSession`) with
work unfinished, the result and MCP payload carry `hitMaxTurns: true` (suppressed under a limit,
which is the real reason in that case). It is **not** a failure — the conductor should **resume the
same session** by re-calling `run_role` with `resumeSessionId` + `resumeBackend` set to this
result's `sessionId`/`backend`, mirroring how the build loop continues a turn-capped generator
across rounds rather than re-reading the workspace or pivoting.

**Turn-cap report recovery.** A generator that hits the turn cap *mid-report* forfeits its
completion-report JSON — the calibration machinery (`assertionsClaimed`) would lose it. So when a
writer dies at the turn cap with landed work (`filesChanged > 0`) but **no parseable completion
report** (empty text, prose, or incidental/wrong-shape JSON — a properly-shaped report is left
alone), the runner does the **same one-shot re-ask** it does for a budget-cap death: with
`build.jsonReask` on it resumes the same session ONCE, tightly capped (1 turn, a model-aware budget
derived from this session's own observed cost — `jsonReask.ts`'s `reaskBudgetUsd`, sized to cover
one turn on an expensive model like opus, never exceeding the run's own cap — tightness comes from
the 1-turn text-only pin, not the USD number)
and **text-only** (`tools: []`/`readOnly: true`/`permissionMode: "default"`/hooks cleared — tool-stripping
is the write-block for Claude; plan mode was dropped because plan mode's own prompt induces a
plan-file Write that the sandbox blocks, burning the single turn with no JSON emitted), with a report-only prompt (never the full brief). On a
usable reply the report surfaces in `resultText` and an `errors` note records the recovery, while
`hitMaxTurns` **stays true** — recovery never launders a capped run as complete, so the conductor
still resumes to finish the unfinished work. Gated to our-own-cap deaths (a co-occurring provider
limit is left to the fallback chain) and fires at most once.

**Evaluator cap-death verdict recovery.** A cap-killed **evaluator** is **resumed** once by the same
re-ask, applied to its own product — the JSON **verdict**. When the evaluator dies on **our own budget
cap OR the turn cap** (`hitBudget` / `hitMaxTurns`, never a provider `limitHit`) and its reply carries
**no parseable verdict** (`isVerdict`-shaped: a `scores` object plus `verdict`/`weightedTotal`;
incidental or wrong-shape JSON such as `{"cmd":…}` never counts and is re-asked, while a
properly-shaped verdict is left alone), the runner **resumes the same session ONCE** with
`build.jsonReask` on, tightly capped
(1 turn, the same `reaskBudgetUsd`-derived model-aware budget as the writer path) and
**text-only/read-only** (same `tools: []`/`readOnly: true`/
`permissionMode: "default"`/cleared hooks tightCap as the writer path), prompted with
`VERDICT_REASK_PROMPT` to re-emit **only** the JSON verdict block — never re-grade past the cap. On a
usable verdict-shaped reply the recovered verdict is parsed into `result.verdict` (and
`verdictPath`/`--out`) and an `errors` note records the recovery, while `hitBudget`/`hitMaxTurns`
**stay set** (cap telemetry is never laundered). A failed/disabled re-ask, or a provider-limit death
(resuming a limited session is futile — mirrors the generator rule), leaves today's **forced-fail
"no verdict parsed" verdict** so the conductor can decide a full re-eval. Fires at most once.

**Keep-alive over MCP.** An MCP client aborts a tool call that sends nothing for its idle window
(observed: `sent no response or progress for 1800s`), and the runs that go quiet are the
**verify-heavy** ones — a unit with two `xcodebuild` gates plus a determinism rerun spends long
stretches inside a single `Bash` call with nothing crossing the boundary, so the guard reliably
killed exactly the runs that had cost the most. When the client supplies a `progressToken`, the
`run_role` tool emits a `notifications/progress` keep-alive every 60s for the life of the call
(`src/mcp/heartbeat.ts`). It is a liveness signal about the **tool call**, not the model: a
genuinely wedged session keeps beating, so every message carries the **elapsed time** and the
decision to cancel stays with the conductor watching that number climb.

**Live progress (non-evaluator roles).** A backgrounded role streams its transcript to disk as it
works (`TraceWriter` appends per step). For a **non-evaluator** role the result and MCP payload
carry `traceDir` — that role is holdout-free by scope, so the conductor may tail
`<traceDir>/NN-*.md` (filtered to tool-call headers to stay cheap) for a live heartbeat between the
spawn and completion. The **evaluator's** `traceDir` is **omitted** from the MCP payload: its trace
is holdout-bearing by design, and the conductor's context feeds forward into the next generator
brief, so its only progress signal is the redacted verdict.

#### Subagent delegation (the conductor's pattern)
The `sparra-loop` conductor delegates **each** role-run to a **Claude subagent** (the
plugin's `sparra-role` agent, or a general subagent given the `run_role` tool) instead
of calling it from the main session. The subagent invokes the role, reads the
**already-redacted** result, and returns **only a short, decision-relevant summary** —
the evaluator's verdict (pass/fail + blocking points) or a one-paragraph
generator/reviewer digest. The raw diff and full verdict never enter the main thread,
which keeps it lean over a long loop and stacks context isolation on top of the holdout
wall. This moves only *where the tool call and its result live* (subagent vs. main
session) — the model work is unchanged, and the **role's backend stays configurable**:
a Claude subagent can still launch a Codex role via `--backend codex`/`backend`.

- **MCP reachability:** a subagent **inherits the parent session's MCP tools by
  default**, so it can call `mcp__sparra-run__run_role`. A custom agent that sets
  `tools:` must list `mcp__sparra-run__run_role` (or the wildcard `mcp__sparra-run`).
- **CLI fallback:** when the MCP tool isn't reachable (headless / interactive-auth
  edge cases), the subagent runs `sparra role run …` / `sparra eval …` via Bash.
- **No hand-back before the run ends:** on the CLI path the worker starts the run in the background,
  records its exit code and waits for it in the foreground. Without a result it returns
  `NO RESULT: …` and no decision fields. The conductor matches each hand-back's `sessionId` and
  `costUsd` to the unit's newest ledger line (and a generator's commits to the worktree's HEAD)
  before acting on it.
- **Holdout discipline carries over:** the subagent never reads `HOLDOUT.md` (passes it
  by path), reads the redacted verdict (not raw output or `role-run-evaluator-*`
  traces), and returns no holdout text — so the conductor still never receives holdout.
- **Parallelism:** independent role-runs can run as concurrent subagents (e.g. evaluate
  item A while generating item B). Read-only roles parallelize freely; the caveat is
  that **two writer (generator) role-runs must not target the same workspace
  concurrently**.

### `sparra role run` (CLI — scriptable / headless)
The same runner for scripts and CI:

```bash
# A Codex evaluator grading a Claude generator's work, against a contract + holdout:
sparra role run --kind evaluator --backend codex \
  --brief brief.md --contract contract.md \
  --holdout .sparra/HOLDOUT.md --workspace . --out .sparra/verdicts/r1.md --json
```
Flags: `--kind` (generator | contract-generator | contract-evaluator | evaluator |
reviewer), `--backend`, `--model`, `--effort <low|medium|high|xhigh|max>`, `--brief <file>` |
`--brief-text "…"`, `--contract <file>`, `--holdout <file>`, `--workspace <dir>`, `--out <file>`,
`--budget <usd>` (overrides `build.maxBudgetUsdPerItem` for this run; `0` = unlimited),
`--max-turns <n>` (overrides `build.maxTurnsPerSession` for this run — a positive integer only;
`0`, negative, fractional, or non-numeric falls back to the config default, unlike `--budget`'s
`0` = unlimited, since an unbounded turn cap is a footgun),
`--json` (one machine-readable payload on stdout; human logs move to stderr),
`--resume-session <id>` and `--resume-backend <backend>` (resume a prior backend session),
`--verify` (a bare boolean — the CLI form of the `allowVerify` MCP arg: lets an **in-place
generator** auto-run `build.verifyCommands` through the strict allow-hook; no-op on `eval`, which
runs the evaluator, not a writer), `--prior-critique <file>` (repeatable, contract-evaluator
**or contract-generator** only — the CLI form of the `priorCritiquePaths` MCP arg: the RUNNER reads
each file and inlines it into the re-critique / revision task labeled by round in the order given,
so a fresh contract-evaluator grades the delta and a contract-generator revises the standing draft,
and critique files under `.sparra/` work even though the role itself can't read them; rejected
pre-launch for any other role), and `--prior-blocking <file>` (repeatable,
evaluator only — the CLI form of the `priorBlockingPaths` MCP arg: inlines the prior round's
ACCEPTED blocking items into the evaluator re-grade task, prefixed with the ACCEPTED-BLOCKING
instruction, so a fresh evaluator sees that the conductor accepted those blockings and does not
whipsaw-bounce an already-accepted fix or reverse an accepted out-of-scope carve-out; files under
`.sparra/` work), and `--report <file>` (evaluator only — the CLI form of the `reportPath` MCP arg:
the RUNNER reads the generator's report, applies the verdict-persistence holdout scrub, and inlines it
into the evaluator task under a generator-report label so a *"X ran, or a deviation note explains why"*
clause is satisfiable through this durable channel; contents are never returned, files under `.sparra/`
work, and a non-evaluator role or a missing path is rejected before any backend call), and
`--loop <loop-id> --loop-unit <unit-id>` (together — the CLI form of the `loop` MCP arg: records the
role-run in the [loop ledger](#loop-ledger)), and `--exercise-mechanism <m>` (the CLI form of the
`exerciseMechanism` MCP arg: this run's `exercise.mechanism`; an unknown value exits 1 before any
backend call), and `--evaluator-mode <m>` (evaluator only — the CLI form of the `evaluatorMode` MCP
arg; another role or an unknown value exits 1 before any backend call).

**Standalone WIP eval** has a shortcut — `sparra eval [dir] --contract contract.md
[--backend codex] [--holdout .sparra/HOLDOUT.md] [--out v.md] [--budget <usd>] [--max-turns <n>]
[--loop <loop-id> --loop-unit <unit-id>] [--exercise-mechanism <m>] [--evaluator-mode <m>] [--json]` (alias for `role run --kind
evaluator`, with the brief defaulted) — to grade whatever you've been building, no full
plan→freeze→build.

### Scratch home and guarded paths (evaluator only)

`run_role` `scratchHome: true|false` / `role run`/`eval` `--scratch-home` (bare; on only — `false` over a
config `true` is MCP/API only) and `run_role` `guardPaths: [..]` / repeatable `--guard-path <p>` override
`evaluator.scratchHome` / add to `evaluator.guardPaths` (docs/configuration.md). Either on another role is
refused before any backend call (core `runRole`, so every caller). The envelope gets
`scratchHome: { session: "isolated" | "gates-only", gates: "isolated", backend, note? }` whenever it was
on (Codex isolates the session; Claude/agy isolate only the commands Sparra runs and say so in `errors`
— docs/backends.md), and `guardedPathChanges: [{ path, change, paths?, truncated? }]` (`created`,
`removed`, `modified`, `entries-changed`) when a guarded path changed between the snapshot before the
evidence gates and the one after the session. The verdict file then has a `## Guarded paths changed`
section (paths and change kinds, no contents). Neither flips the verdict; nothing is reverted.

### Shared MCP / JSON payload

MCP `run_role`, `sparra role run --json`, and `sparra eval --json` all call the same
`buildRunRolePayload` projection. The JSON forms emit exactly one parseable object to stdout and
send human progress to stderr. Non-evaluator payloads use `resultText` (never the former `result`
key) and include `errors`, including recovered reports where both the report and recovery note are
actionable. Evaluator payloads include `errors` but omit `resultText` and `traceDir`, preserving the
holdout wall. The envelope also carries identity/session, normalized verdict fields, recovery
flags (incl. `authFailure` and `budgetExceeded`), artifact paths, `tokens`, and `costUsd` (this
call's own spend), plus `sessionCostUsd`/`sessionTokens` on a resumed run; `resultDigest` is an
optional worker-only summary. A `promptDrift` note (role names + one line) rides on a payload when a
newer default prompt exists (`stale`) or a `conflict` needs a decision. The long-lived MCP server
puts a note on **every** result of a role that is itself stale (every evaluator result while
`evaluator` is stale) and a note with a `conflict` on every result; for unrelated roles a
**stale-only** note goes out **once per server process** (stale-role results always get it) — on
the first unrelated-role result that has it. `promptDrift.changes` gives each
stale role's "what changed" (`added`/`removed` line counts + the first differing line, truncated to
120 chars; prompt text only) — the same summary `sparra prompts status` prints. `role run --json` is
a fresh process per call, so it includes the note whenever it applies.

**`staleServer`** (MCP only) — `{ running, installed, hint }` on EVERY `run_role` /
`remove_unit_worktree` result (JSON field, or an appended `staleServer:` line on an error text) while
the server's launch stamp differs from its install checkout's current `<version>+<HEAD>` (re-read at
most every few seconds). Restart the `sparra-run` MCP server / start a fresh Claude Code session.
Omitted when current or when the install is not a git checkout.

**`limitHit` on a completed session** — a Claude session that ends on a `success` result but was
stopped by a usage/rate limit (an unrecovered rejected `rate_limit_event`, an `is_error` success, or a
result that is exactly a known limit notice such as `Claude AI usage limit reached|<epoch>`) now
returns `ok: false` + `limitHit`, so fallback chains and the build loop's wait/retry engage. Prose
that merely mentions a limit stays `ok: true`.

**Timeouts** — a verify command killed at `build.verifyTimeoutSeconds` is reported as a TIMEOUT
("timed out after Ns") in the evidence bundle, baseline manifest, probe and rerun gate — never as a
failing exit; the probe never bounces a contract for a timeout alone.

`--brief` is **optional for the read-only judge roles** — `evaluator`, `reviewer`, and
`contract-evaluator` synthesize a sensible default brief from their inputs (the workspace, and for
`contract-evaluator` the `--contract`), so a config-less `run_role`/`sparra-loop` call needn't hand-write
one. Writers/proposers (`generator`, `contract-generator`) still require an explicit `--brief`, and
`contract-evaluator` needs at least a `--contract` (nothing to critique otherwise).

**Runner-owned contract persistence (`contract-generator`).** The contract-generator runs read-only,
so it cannot write its produced contract itself — the RUNNER persists it to `--contract`/`contractPath`,
the same runner-owned pattern as the evaluator's auto-persisted verdict. A fresh round CREATES the
file; a revision round (with `--prior-critique`) reads the older draft from that path, injects it, and
REPLACES it with the revised contract, reporting the persisted path on `outPath`. A run that ends with
no extractable contract AND no file at the path fails loudly (`ok:false`, an error naming the path) —
never a silent success.

When `--out` / `out` captures a non-evaluator role's markdown artifact, the runner writes
from the first real markdown heading (`#` through `######`) and drops any conversational
preamble before it; headings inside fenced code blocks are ignored. If no heading is found,
the raw completion is trimmed, written with a trailing newline, and a warning is emitted so
the conductor never gets an accidental empty artifact. Evaluator `--out` is unchanged: it
writes the harness-built verdict template, not the raw model text.

**Verdicts auto-persist — no `--out` needed.** Every evaluator role-run (via `run_role`, `sparra
role run`, or `sparra eval`) automatically writes its parsed, holdout-**redacted** verdict to a
uniquely-named file under `.sparra/verdicts/role-run-<role>-<stamp>.verdict.md`, surfaced as its own
`verdictPath` result field (the MCP payload and CLI both print it), **separate** from a caller's
`--out`/`outPath`. The unique stamp means two role-runs grading the same item id never clobber each
other, even across process restarts. This leaves evaluator-side evidence (scores, failed assertions,
blocking reasons) on disk for `sparra reflect`, whose bundle rightly **excludes** the holdout-bearing
evaluator *traces* — so before, an interactive/loop cycle that didn't pass `--out` left reflect with
no evaluator evidence at all. Passing `--out` still writes that caller-chosen file too (byte-for-byte
as before); you now get **both**.

**A fail says why.** On a `fail` verdict both files carry a `- fail reason: …` line right under
`- verdict:`, and the envelope carries the same text as `failReason` (absent on a pass). The harness
computes it from the inputs it decided the verdict on: the model's own `fail`, a score below the
threshold, a blocked exercise, every assertion un-run, most assertions un-run
(`ungraded: 22/24 assertions un-run (> 50%)` — above `evaluator.maxUnrunFraction`, default 0.5, a
verdict can't pass: it was ungraded for environment reasons; an `inspect` run is exempt from this
mostly-un-run part, and its verdict carries a `- inspect:` line saying its runtime assertions were judged
by reading or from conductor-supplied evidence), an unfinished contract test gate in `evidence` mode
(`unfinished test gate: \`make test FILTER=A\` (timed out after 300s)`), every assertion resting on
`conductorEvidence` or un-run, at least one on the evidence (`conductor evidence only: 5/5 assertions rest on
conductor evidence`, or `4/5 …, 1 un-run`), an integrity violation
(`integrity violation (N artifact file(s) reverted)`, `(N submodule(s) changed)`, or both — a git
submodule is judged by commit + dirty state and never counted as a file). When the model said
`pass` and the harness forced `fail` it reads as an override, e.g.
`overridden to fail: exercise blocked; un-run #5, #6 (model said pass, 83.9 ≥ 75)`. It holds only
assertion ids (normalized and holdout-redacted like everywhere else) and numbers, never assertion text.

### A finished run never loses its outcome

- **Report selection (writers).** A Claude session can yield several `success` results: a background
  shell that finishes after the report opens another short turn, and its one-line reply ("Background
  build finished.") used to replace the report in `resultText`, `outPath` and `generatorReportPath`.
  The backend now keeps every text (`AgentResult.resultTexts`); a writer's outcome is the LAST text
  with the report shape (a JSON block with `report`/`deviations`), or the longest when none has it,
  and any text after it is appended under `## Later replies` — never dropped. The build loop's
  generator uses the same `selectReportText`. Verdicts, critiques and structured output keep the
  LAST text (a later verdict still wins); cost, turns, session id and limits come from the final result.
- **`reportMissing`** (writer). The cap-death report re-ask also fires for a writer that ended `ok`
  with `filesChanged > 0` and no report-shaped text ("You asked me to stop…", "waiting for go"):
  the same single tight-capped, text-only resume — there it counts as recovered only when the reply
  has the report shape. Still none (or `build.jsonReask: false`) → `reportMissing: true` plus an
  `errors` line. The work landed: resume for the report or read the diff; never re-run.
- **`awaitingUser`** (any role). The final text's last non-empty line ends with `?` or names a
  waiting/stop phrase ("waiting for your go", "You asked me to stop", "let me know if", "shall I").
  Nobody answers a headless role — re-brief it or resume with an explicit instruction.
- **The marker rule** (`matchMarkerLine` in `src/util/extract.ts` — one rule behind `hasMarker` and
  `parseContractAgreement`). Accepted: the marker alone on its line (decoration-tolerant:
  `**CONTRACT: AGREED**`, `> CONTRACT: AGREED.`), or CLOSING the line right after a completed
  sentence, with only whitespace/emphasis between the `.`/`!`/`?` and the marker and only terminal
  punctuation/emphasis after it (`I found no gap in revision 3. **CONTRACT: AGREED.**`). Refused:
  negated (`Not CONTRACT: AGREED.`, `Not yet. CONTRACT: AGREED`), quoted (backticks or quotation
  marks — backticks are quotation, not decoration, so a marker wrapped in backticks is refused even
  alone on its line, with any list/quote prefix or emphasis around it), conditional (`I would write CONTRACT: AGREED if …`, `If you fix #3, CONTRACT: AGREED.`),
  after a colon/comma, or followed by words (`CONTRACT: AGREED, pending fixes`). The caveats marker
  follows the same rule. A false agreement is worse than a false rejection. A contract-generator's
  self-signed marker that closes a sentence loses only the marker — the sentence is kept.
- **`contractMarkerWarning`** (contract-evaluator). The critique mentions a marker but parsed as
  rejected: the first such line, trimmed, ≤300 chars, holdout-redacted — so a refused agreement is
  explained instead of a bare `contractAgreed: false`.
- **Write failures.** A verdict, `--out`, critique, review, generator-report or `contractPath` write
  that throws (ENOSPC, EACCES…) becomes an `errors` entry naming the artifact, path and code; its
  path field is left unset (never a path to a file that wasn't written), and the envelope still
  returns the verdict, scores, session id and cost with the same holdout redaction the file would
  have had. An unwritten verdict says so plainly: `verdict NOT written … not auditable on disk` —
  never treat it as a pass someone can audit. (Test seam: `writeTextFn`, default `writeText`.)
- **`resumeHint`.** When `limitHit` is set and there is a session id: `{ resumeSessionId,
  resumeBackend, cliArgs, resetAt? }`. `cliArgs` are the exact flags to add to `sparra role run`
  (`--resume-session <id> --resume-backend <b>`); MCP callers pass the two ids as
  `resumeSessionId`/`resumeBackend`. `resetAt` is `limitHit.resetAt` as ISO when the provider gave it.

All four flags (`reportMissing`, `awaitingUser`, `contractMarkerWarning`, `resumeHint`) are on the
conductor parent-summary allowlist.

### Loop ledger

A `/sparra-loop` conductor runs many loops over a project's life (one per feature or batch of
units), each in its own `.sparra/loop/<loop-id>/` dir: the conductor writes `PLAN.md` there (see the
skill's `references/loop-plan.md`) and the runner writes `ledger.jsonl`.

- **Input.** MCP `run_role` takes `loop: { id, unit }`; `sparra role run` and `sparra eval` take
  `--loop <loop-id> --loop-unit <unit-id>` (both or neither). Both ids must pass the one safe-id
  validator (`src/util/safeId.ts`: alphanumeric first, then `[A-Za-z0-9._-]`, at most 64 chars, no
  `..`). An unsafe or half-given pair fails before any probe or backend call (`validateLoopRef`, checked
  in `validateRoleRunFlags`, the MCP handler and `runRole` itself).
- **One line per role-run** is appended to `<project root>/.sparra/loop/<loop-id>/ledger.jsonl` —
  under the project root also when the role ran in a `worktree` snapshot or a `unitWorktree`:
  `v`, `at`, `loop`, `unit`, `role`, `backend`, `model`, `sessionId`, `ok`, `costUsd`, and when
  present `verdictPath` / `critiquePath` / `outPath` / `generatorReportPath`, `addendum` +
  `addendumSha256` (presence + hash only), `contractPath` + `contractHash` (the
  `contract sha256:` hash of its bytes after the run), on a generator line `contractReadHash` (the
  same hash of the contract text the generator was given, set when that text was non-empty), the
  evaluator's `pass` / `score`, and `sameModelGrade`.
- **Contract drift (`contractDrift`).** A contract edited while its generator ran is reported, never
  acted on. A generator run with a `contractPath` re-reads the file when it ends; if it is readable and
  its hash differs from what the generator read, the result carries `contractDrift: { stage:
  "generator-end", contractPath, readHash, currentHash, hint }`. A loop evaluator compares the contract
  it is given with the `contractReadHash` of the unit's newest generator line (only that line, and only
  for the same resolved `contractPath`); a difference sets `contractDrift` with `stage: "grade"` and
  adds one `- warning: contract drift …` line to the persisted verdict. The grade, `failReason`,
  `blocking` and exit code are unchanged. `hint` is fixed text: run another generator round with the
  changed clauses in `addendum` (`--addendum`), or restore the contract. Hashes and a path only, never
  contract text; the field reaches MCP, `--json`, the CLI's human output (one warning line) and the
  parent summary. Nothing is reported for a missing/empty/unreadable contract, a ledger line without
  `contractReadHash`, or another contract path.
- **Paths and metadata only.** Never verdict, contract, brief, report or holdout text, and never a
  holdout path. The paths are built with `containedJoin`.
- **Best-effort, but never silent.** A write failure never throws and never changes the verdict,
  report, session id, cost or exit code — but `errors` gains exactly ONE entry naming the ledger file
  and the error code (`loop ledger NOT written to <file> (ENOSPC); this run is missing from the loop
  ledger …`), because the next loop step (an evaluator's report default, `sparra trace`) reads the
  ledger and would otherwise miss this run without a word.

Read it for session ids to resume, costs and verdict paths. `sparra loop trailer <loop-id>
<unit-id>` prints the `Sparra-Unit: <unit> · loop <loop-id>[ · contract sha256:<hex>]` line for the
unit's commit (hashing the newest contract the ledger recorded), and `sparra trace` follows that
commit, the unit id, or `<unit>@<loop-id>` back to these role-runs (see
[phases → trace](phases.md)). The `sparra-loop-companion` mod reads it for per-unit rounds and cost.

## What the runner enforces (the holdout wall)
- **Only the evaluator** ever sees holdout contents — they're injected into its prompt
  by the runner. Every other ("forbid") role's brief is checked with
  `assertNoHoldoutLeak` **before any backend call** (a leak throws a *sanitized* error —
  no holdout text). So is its **system prompt**: every forbid role loads it through the one shared
  `loadForbidRolePrompt` (`src/build/holdout.ts`), so an on-disk `.sparra/prompts/<role>.md`
  carrying a holdout line (e.g. applied by `reflect --apply`) is refused the same way — the
  evaluator's own prompt is exempt. Forbid roles are denied tool-reads of the holdout file **and the
  whole `.sparra/` dir** (which also holds the frozen holdout, verdicts, and evaluator
  traces) on the Claude backend, **and any holdout-bearing dir is excluded from a forbid
  role's granted read dirs** (`additionalDirectories`) on every backend — that means a
  candidate dir is dropped if it contains the `.sparra` machinery, the live `HOLDOUT.md`
  (which, with a configured `docsDir`, lives under `docsBase` *outside* `.sparra`), or the
  frozen holdout (see residuals below).
- **The evaluator may quote holdout** in its evidence/blocking/notes — so the runner
  **redacts** any verbatim holdout line from the verdict before it reaches the conductor
  (the `--out` file and the MCP payload). The conductor never receives holdout text.
- **Assertion ids are bounded, not trusted.** The evaluator authors each `id`, and it is rendered
  as `#<id>:` into generator feedback, verdict files, the attempt ledger, stop reports and the MCP
  `failedAssertions`. Only integers and short labels matching `/^[A-Za-z0-9._-]{1,32}$/` (`6b`, `H4`,
  `A-12`) are kept; any other id (too long, spaces, `:`…) is replaced at parse time by a
  **collision-free positional id** — the assertion's 1-based index when no other id in the verdict
  uses it, else the next unused integer (so `[1, "bad id", 2]` → `[1, 3, 2]`) — un-run references follow it, and the raw output in the persisted verdict
  has that literal scrubbed. As defense in depth a kept string id that contains or is a fragment of a
  holdout line is replaced by a deterministic `redacted-<hash>` label (`redactAssertionId`).
- **Structured evidence in `failedAssertions`.** Each envelope `failedAssertions` element carries
  `id`, `pass`, `evidence` and — when the evaluator supplied them — the optional `expected`,
  `actual`, `repro` (exact command/steps) and `files` (`path:line` strings) fields. Each assertion
  is rebuilt to that exact schema and **every** field (each `files` entry included) is
  holdout-redacted like `evidence` (`redactAssertion`, `src/build/structuredEvidence.ts`); the
  auto-persisted verdict file renders them as indented sub-lines under `- #<id>: <evidence>`.
  A conductor's `toParentSummary` rebuilds each element from the `PARENT_SAFE_ASSERTION_FIELDS`
  allowlist, so an unknown per-assertion key never reaches the parent.
- **Fail-closed:** a `--holdout` path that doesn't exist aborts the run.
- **Backend-agnostic safety:** the generator gets `writeScope=[workspace]`; every other
  role runs read-only — so Codex roles sandbox correctly too (Codex ignores hooks).
- **Verdict:** evaluator output is parsed shape-aware, scores clamped, the weighted total
  recomputed by us, and it fails below threshold even if the model says "pass".

## Holdout wall — residuals (reduced surface, not a full close)
The on-disk read surface is **shrunk**, not eliminated. Stated honestly:
- **Claude forbid roles** are blocked from on-disk holdout reads by the PreToolUse
  deny-hook (`makeHoldoutReadDecider` — denies `Read`/`Glob`/`Grep`/`Bash` targeting the
  holdout files or the `.sparra` dir, judged both lexically and after symlink resolution, so an
  in-workspace link onto either is denied like the direct path) **and** now have every holdout-bearing dir excluded
  from their granted read scope (`buildReadDirs(..., { excludeHoldoutScope: true })` drops
  `ctx.root`/any extra dir that contains the `.sparra` machinery, the live `HOLDOUT.md`
  — including the `docsBase` case where it sits *outside* `.sparra` — or the frozen holdout).
  The worktree cwd still holds the full code checkout, so dropping `ctx.root` doesn't blind
  the role to the source.
- **A path-less `Grep` on Claude is uncatchable** — a search with no `path` can match
  holdout content without ever naming `.sparra`, so a path decider fundamentally can't stop
  it. The **prompt-wall** (`assertNoHoldoutLeak`, before any backend call) **and verdict
  redaction** are the guarantee here.
- **Codex ignores hooks**, so for Codex forbid roles the `.sparra` exclusion shrinks the
  surface (the holdout dir is no longer mounted as an additional read root), but when the
  run is **in-place** (`workspace === ctx.root`) the holdout under `.sparra` sits inside the
  role's own cwd — which can't be excluded (it *is* the cwd) and Codex's sandbox allows
  reading it. Sparra emits a **loud warning** in that case (it does not hard-refuse — that
  would break legitimate in-place Codex runs). The warning is judged **per attempt** on the
  backend that attempt actually runs (`capabilities.hooks === false`), so a Claude forbid role
  that **falls back** to Codex on a provider limit warns for the Codex attempt exactly like a
  directly requested Codex role; the prompt-wall + verdict redaction remain
  the guarantee. To fully close it for Codex, keep the holdout outside the workspace, or run
  forbid roles on Claude.

**Fallback provenance + same-model-grade warning.** When an evaluator role-run falls back from its
configured backend (e.g. `codex/gpt-5.5`) to a fallback (e.g. `claude/opus`) after a provider
limit, the result now reflects this precisely:
- The persisted verdict **header** names the **ACTUAL post-fallback grader** (e.g. `evaluator
  (claude/opus — fell back from codex/gpt-5.5)`) — not the originally-configured backend. Before
  this fix, the header always showed the requested config, so a conductor couldn't tell a real
  cross-model grade from a collapsed same-model grade at a glance.
- **`fallbackFrom?: { backend, model? }`** on the result/payload: present when a fallback occurred,
  names the originally-requested backend/model. Absent when no fallback happened. The top-level
  `backend`/`model` fields always carry the ACTUAL post-fallback identity (unchanged).
- **`crossModelBaseline?: { backend?, model? }`** request field (evaluator path): supply the
  generator's `{ backend, model }` from its prior `run_role` result. When supplied, the runner
  compares the evaluator's ACTUAL post-fallback identity against this baseline using the same
  equality rule as the U-6 second-opinion independence guard (`backendKey === backendKey &&
  model === model`, where absent backend defaults to `"claude"`). Sets **`sameModelGrade: true`**
  on the result/payload when they match (the cross-model gate has silently collapsed to a
  same-model grade), `false` when they differ, and leaves `sameModelGrade` `undefined` when this
  field is absent. When `true`, the verdict notes carry a "same-model grade — not cross-model"
  warning. Fully backwards-compatible — callers that don't supply `crossModelBaseline` see
  identical behavior to before.

The conductor pattern is: after a `run_role` generator call, pass the returned `backend`/`model`
as `crossModelBaseline` on the evaluator call. The evaluator payload then carries `sameModelGrade`
(and `fallbackFrom` if a fallback occurred) so you can detect a collapsed gate before accepting a
verdict.

## Cross-model is the point
Per-role backends come from `.sparra/config.yaml` (`roles.*`); override per call with
`--backend`/`backend`. The high-value pattern is an **independent second opinion**:
Claude generates, Codex evaluates (or vice versa) — the same cross-backend evaluation
Sparra supports, now one call away in an interactive session. **Pass `crossModelBaseline`** (the
generator's `backend`/`model`) on the evaluator call so the runner flags if a fallback collapsed
the independence (`sameModelGrade: true` on the payload). Without it, a fallback that swaps the
evaluator to the same model family as the generator silently degrades the adversarial gate.

## Honest limits
- **Zero-setup:** `sparra eval` / `sparra role run` / the MCP `run_role` tool work in a
  repo with **no `.sparra/`** — they synthesize a default-backed context (built-in
  prompts + `defaultConfig`'s per-role backends + an in-memory greenfield store), so no
  `sparra init` is required for an ad-hoc cross-model second opinion. `sparra init` is
  **optional** — run it only to customize (per-role backends, rubric, edited prompts, a
  scaffolded holdout) or to run the full `plan → freeze → build` loop. An existing
  `.sparra/config.yaml` is always honored unchanged. The **`sparra-loop` skill** can
  drive init + the per-role backend/model split + a holdout when you want them.
- The runner is a **single-shot role**, not the full loop — it injects the contract,
  conventions (CODEBASE_MAP/Apple), and memory, but not multi-round pivot/feedback state
  (the conductor threads that between calls).
- **Codex forbid roles**: Codex ignores Claude hooks, so the on-disk `.sparra/` read-deny
  doesn't apply. The `.sparra` read-scope exclusion (above) now drops the holdout dir from
  its mounted read roots, but an **in-place** run (cwd `=== ctx.root`) leaves the holdout
  reachable inside the cwd — Sparra **warns loudly** there, including when a Claude role
  *falls back* to Codex (the warning is judged per attempt). The wall's *guaranteed* property
  — holdout never enters a forbid role's prompt (task **and** system prompt) or context, and never
  reaches the conductor (prompt-leak check + verdict redaction) — holds for all backends. To fully close the
  on-disk surface for Codex, keep the holdout outside the workspace, or run forbid roles on
  Claude. (See "Holdout wall — residuals" above.)
- **Evaluator traces** contain the holdout by design (the evaluator may see it); they
  live in a `role-run-evaluator-*` trace dir. Read **verdicts**, not evaluator traces.

## Simulator pool

With `exercise.ios.simulators` set (see [ios.md](ios.md#simulator-pool-parallel-runs)), a
`generator` or `evaluator` role-run (not `inspect`, not `platform: macos`) reserves one pool
simulator after the pre-launch checks and before any worktree, baseline, evidence gate or session,
and releases it after the run returns — one reservation for every attempt, fallback and re-ask.
The run's session, gates, baselines and exercise tool get `SIMULATOR` (`simulatorEnv`),
`SIMULATOR_UDID` and `TOUCHSTONE_WAIT_DEVICE`. The envelope carries `simulator: { name, udid,
waitSeconds }`; a wait that expires returns `ok: false` with `simulatorUnavailable: { waitedSeconds,
holders }`, no session, no spend and no verdict (an evaluator's `traceDir`/`resultText` are
withheld). Both fields also reach the parent summary and the loop ledger.

With Touchstone installed (`exercise.ios.touchstone: auto`, see
[ios.md](ios.md#touchstone-leases-on-a-pool-simulator)) the reservation also holds a Touchstone lease,
handed over in `TOUCHSTONE_LEASE`, and `simulator` carries `touchstone: { lease, booted, leaseLost?,
problem? }` (never the handle; absent when Touchstone was not used). A renewal that fails mid-run sets
`leaseLost: true` and adds one `errors` line — the Touchstone lease was lost mid-run, `touchstone`
commands under it exit 64, an environment cause, not a grade: re-run. A simulator another Touchstone
client holds (`device_busy`) is a holder like any other: `held by another Touchstone client
(device_busy)` in `simulatorUnavailable.holders` (`client` field). The handle is redacted from the
envelope, verdict, generator report, `--out` file, traces, evidence and logs.
