# Claude Code mods for `/sparra-loop`

Three optional **Claude Code mods** (plugins of function hooks) under [`mods/`](../mods) back the
interactive conductor's rules with code and add some on-screen views. Without them, the
`sparra-loop` skill states these rules as prose: never read the holdout, launch every runnable unit
at once, don't race a live run. Sparra's runner already enforces the holdout wall for *role*
sessions. These mods enforce the matching **host-side** rules for the conductor and its
`sparra-role` workers, and they work in any project you drive with `/sparra-loop`, not only in this repo.

They are optional, independent of each other, and listed in this repo's `sparra-skills`
marketplace beside the `sparra` plugin.

## Install

```bash
make install-mods        # = claude plugin install <mod>@sparra-skills for each mod
```

Or in a Claude Code session: `/plugin install sparra-loop-guard@sparra-skills`, and the same for the other two.
They load in a fresh session. Because the marketplace is this checkout, edits are picked up with
`/reload-plugins`. `make mods-check` validates each mod and runs its tests (`claude plugin validate` +
`claude plugin test`). It needs the `claude` CLI and is **not** part of `npm test`, because vitest and
`tsc` only cover `src/`, `test/` and `conductors/`.

## `sparra-loop-guard`: the safety wall

- **Host holdout wall.**
  - Denies `Read` and `Edit` of `HOLDOUT.md` and `HOLDOUT.frozen.md` (any case), and of anything
    under a `traces/role-run-evaluator-*` trace dir. The run_role envelope leaves out evaluator
    `traceDir`s, so the mod walls them by that path pattern.
  - Only a dir under `traces/` counts as an evaluator trace. The redacted verdict the conductor
    consumes, `.sparra/verdicts/role-run-evaluator-<stamp>.verdict.md`, is readable and searchable.
  - A holdout file is matched by its whole basename. A brief or contract whose name merely contains
    "holdout" (`.sparra/briefs/sec-b-holdout.md`, `sec-b-holdout.contract.md`) is an ordinary file.
  - The check resolves the real path, so a symlink with an innocent name is still caught.
  - `Grep` rooted at a holdout file or a trace dir, or a symlink to either, is denied. A `Grep` over a
    dir that holds a holdout gets `!**/HOLDOUT*.md` as its glob, and a glob that would match a holdout
    is denied. `Glob` is denied when it is rooted at a holdout or trace dir, or when its pattern names
    one.
  - **Bash is best effort:** it denies commands that name a holdout file, commands that touch a
    `traces/role-run-evaluator-*` path, and recursive searches or `cat`/`head`/`tail`/`less` of
    `.sparra/` or `.sparra/frozen/` as a whole, or of any file under `.sparra/frozen/` except
    `PLAN.frozen.md` and `CODEBASE_MAP.frozen.md`.
    - The sweep check looks at one pipeline segment at a time, so `git log … | tail -1` next to a
      `.sparra/` path elsewhere in the command is fine. A `.sparra` listing piped into `xargs` is
      still a sweep.
    - Prose is ignored: the message of `git commit -m/--message`, and the body of a heredoc fed to
      `git`/`gh` (`git commit -F - <<'EOF'`), or written by `cat`/`tee` to a file. A body is still
      checked when it could run: an unquoted delimiter with `$(…)` or backticks in the body, a body
      piped onward or fed to anything else (`bash <<EOF`, `python - <<EOF`), or a written file on a
      line that also runs code. `git commit -F <file>` reads that file, so its path is still checked.
  - Passing the path to Sparra (`--holdout <path>`, `"holdoutPath"`) is allowed.
  - Write is allowed, so you can author a holdout without reading it back. Write it with the Write
    tool: a shell command that names the holdout's path is still denied.
  - `/sparra-guard wall off` lifts the wall for the session.
- **Independence alarm.**
  - Fires on an evaluator result (MCP `run_role`, or `sparra role run|eval … --json` through Bash)
    when it carries `sameModelGrade: true` or `fallbackFrom`, or when the evaluator matches the
    backend and model that generated that unit.
  - Shows a toast and a status line, and adds a note telling the model that a same-model PASS is not
    cross-model evidence.
  - A call with no `crossModelBaseline` gets a lighter note.
- **Band above the prompt.**
  - Shows the active and recent role runs: unit, role, backend/model, elapsed time, verdict and
    score, and spend against `maxBudgetUsd`, plus a session total.
  - A row turns amber at 80% of its budget, and red on a same-model grade or a budget or usage limit.
  - On `hitBudget`, a toast reminds you to resume via `sessionId`; it is not a failure.
- `/sparra-guard` shows the state; `/sparra-guard clear` empties the band.

## `sparra-loop-discipline`: loop rules as code

- **Under-scheduling tripwire.**
  - Units are learned from `sparra-role` launch prompts (`unitWorktree`, the contract path, `U<n>`)
    and from `run_role` arguments.
  - One unit has one key, whichever name it shows up under:
    - `u<N>` names key on `U<N>` (`u3-best-round` is `U3`);
    - other names key on their brief/contract stem: `.sparra/briefs/sec-b-holdout.md`,
      `sec-b-holdout.contract(.md)` and `sec-b-holdout.md` are all `sec-b-holdout`;
    - a worktree name that is a dash-prefix of exactly one known brief/contract stem is that unit
      (`sec-b` is `sec-b-holdout`), while `sec-c` or `simp-e1` vs `simp-e2-loops` stay distinct.
  - A unit is *accepted* (finished) after any of these:
    - an evaluator PASS that is not a same-model grade;
    - tearing its worktree down: `git worktree remove`, the MCP `remove_unit_worktree`, or
      `sparra role rm-worktree --name <U>` (also via `node bin/sparra.mjs` or `npm run sparra --`);
    - `sparra worktree prune --merged … --yes`, for each unit its output reports as removed (a dry
      run without `--yes`, and units it keeps, stay open);
    - deleting its `sparra/<U>` branch;
    - a `git merge` (or `--ff-only` fast-forward) of `sparra/<U>` that succeeds. A merge that
      conflicts or fails leaves the unit open.
  - When one conductor step launches a single worker while other known units are idle (no worker in
    flight, not accepted), that launch's result gets a note: launch them now in ONE message, or say
    why not.
  - A turn that ends that way also gets a toast.
  - **Parallelism cap:** `/sparra-units max <N>` declares a deliberate limit. While N or more workers
    are in flight, the tripwire stays silent. `/sparra-units max` alone shows the current value, and
    `/sparra-units max off` clears it. The default is unlimited, so the tripwire fires as before. A
    new session or `/sparra-units reset` clears the cap.
  - `/sparra-units list|done U3|reopen U3|forget U3|max [N|off]|reset` corrects the bookkeeping.
- **Git guard.**
  - **Always refused:** `git checkout --ours/--theirs`, which drops the auto-merged regions of a
    conflicted file, and switching a worktree to main.
  - **Scoped to the tree the command touches.** Each git segment of the line (split on `&&`, `||`,
    `;`, `|`, newline) is judged against its own target: the session cwd, then any `cd <dir>`
    earlier on the line, then that segment's `-C <dir>` (or `--work-tree`). Quotes, `.`, `..` and a
    trailing `/` are normalized. A target is in a tree when it is the tree or below it. This is a
    path-boundary match, so `/proj-unit-qs-2` is not in `/proj-unit-qs`. A discard in any segment
    refuses the whole line. A `cd`/`-C` the mod can't resolve without a shell (`~`, `$VAR`) counts as
    every live writer's tree.
  - **Who writes where.** Each in-flight `sparra-role` worker is attributed from its `run_role`
    args, else from its `Agent` launch prompt (matched to `agent.list()` by description), else from
    that listed description itself (`roleKind`, `unitWorktree:`, `worktree: true`, `workspace:`):

    | Live worker | Tree it writes (blocks) |
    | --- | --- |
    | generator with `unitWorktree: <n>` | `<dirname(root)>/<basename(root)>-unit-<n>` |
    | generator without it | its `workspace`, else the main checkout |
    | judge (evaluator / reviewer / contract roles) in place | its `workspace`, else the main checkout |
    | judge with `worktree: true` | nothing: it writes only its own throwaway snapshot and never blocks |
    | a worker nothing attributes | the main checkout only |

  - **A live `sparra build`** blocks the main checkout and its recorded `build.workspaceDir`. It
    counts as live only when `.sparra/state.json` changed in the last 2 minutes AND its
    `build.activeBuild` is set. `cmdBuild` sets `{ pid, startedAt }` at entry and clears it on every
    exit, including a throw. A build killed by a signal leaves it set until the next build. Why not
    the mtime alone: `state.json` is also rewritten outside a build. Role runs save the unit-worktree
    registry on create, repair and remove (`src/build/unitWorktree.ts`), and `ensureAutoProbed`
    persists `autoSupported` when a role run loads. Plan, freeze, init, orient and finish write it
    too. A fresh mtime alone was a false positive.
  - **Refused in a live writer's tree:** `reset --hard`, checking out or restoring files (not
    `restore --staged`), `clean -f`, and `stash` (not `list`/`show`/`apply`). The message names the
    blocking worker(s), e.g. `live: 1 sparra-role worker(s) (U1 gen)`, or the build.
  - **Allowed with a note in a live writer's tree:** commit, merge and push. The note says to check
    `.sparra/state.json` and the worker status rather than `ps`. The same command in another tree
    gets no note.
  - **Tripwire link:** a refused discard in unit U's worktree records U as guard-blocked by those
    writers. A guard-blocked unit is left out of the tripwire's idle list (note and toast). The note
    says `U blocked by the live-run git guard`, and `/sparra-units list` shows it. The entry clears
    once none of its blockers is in flight. A new session and `/sparra-units reset` clear it too.
- **Brief and contract lint.**
  - Flags suite-count floors (judge-sandbox skips make the evaluator's count lower, so a floor can't
    be met), `echo $?` used as an exit check, and host-only or post-merge steps in a contract
    (`make update-plugin`, a fresh session, push).
  - On a Write or Edit under `.sparra/briefs|contracts|loop*`, the write goes through with a note and
    a toast.
  - An **inline `run_role` brief** that fails the lint is refused before it spends anything.
  - Adding `sparra-lint: ok` to the text silences a deliberate case.

## `sparra-loop-companion`: views and conveniences

A project accumulates many loops, one `.sparra/loop/<loop-id>/` dir each (the plan format is the
`sparra-loop` skill's `references/loop-plan.md`). Both commands default to the loop whose PLAN.md
changed last and take an optional loop id.

- **`/loop-board [loop-id]`**: a live pane over that loop's `PLAN.md`.
  - Units come from the plan's units-table rows: a row whose first cell is a safe unit id (`simp-i1`,
    `loop-l1`, `U3`) in a table whose first column is headed `Unit` or `Id`; an old-style `U<n>` id
    counts in any table. Header and `|---|` separator rows never do.
  - Done status and scores come from a `Status` column (`✅ 93.0`), `<id> ✅ 90.4` marks and
    `Done:` lines. A `later` status, or a wave heading containing "later", shows as deferred.
  - Each row shows rounds (the unit's generator runs) and cost (all its role-runs) from the loop's
    runner-written `ledger.jsonl`; without a ledger record it falls back to `<unit>-report-r<k>.md`
    files. It also shows whether a worker is on the unit.
  - With two or more loops, the reply and the pane name the other loop ids, newest first.
  - It refreshes every 10 seconds.
- **`/loop-resume [loop-id]`**: fills the prompt with a `/sparra:sparra-loop` line that resumes that
  loop. The line names the plan's open units and tells the model to read the Handoff section and the
  standing rules, and to verify branch, HEAD and unpushed commits first. With two or more loops, the
  reply names the other loop ids, newest first.
- **Loop context**: while the newest PLAN.md is less than 3 days old, a short session-scope
  system-prompt section lists done, open and deferred units plus the plan's *Standing loop rules*.
  Turn it off with the `loopContext` option.
- **Stale MCP server**: when a `run_role` envelope's `runnerVersion` (`<version>+<sha>`) differs from
  the Sparra checkout's HEAD, it shows one toast and adds a note. The long-lived server never
  hot-reloads, so the note points to the fresh-process CLI or a restart. The check runs inside this
  repo automatically, and elsewhere through the `sparraRepo` option.
- **Push**: a role run that took at least `notifyAfterMinutes` (default 5), or a flagged one
  (same-model grade, budget, usage limit, empty completion), sends a notification naming the unit
  (`loop.unit` when given, else the unit worktree / contract / brief name). It uses Claude Code's
  PushNotification tool and falls back to a macOS notification.
- **Post-merge checklist**: after a merge onto `main` in this repo, it reads `git diff --name-status
  ORIG_HEAD HEAD` and lists what the merge still owes:
  - a missing marketplace bump, then `make update-plugin` and a fresh session
  - `sparra prompts status`
  - CLAUDE.md and `docs/phases.md` repo-map updates for new modules
  - a docs-sync check when code changed with no docs layer
  - an MCP restart
  - `make bridge-update`

## Writing or changing one

Each mod is `.claude-plugin/plugin.json` + `hooks/hooks.json` (`{ "modules": ["./register.ts(x)"] }`) +
the hooks module, plus an optional `types/index.d.ts` for `$.state` values and `tests/*.test.ts` run by
`claude plugin test`. The API is early access, and the engine writes the typings beside each mod when
it loads it, under `.claude-plugin/types/` (gitignored). Gotchas seen on this build:

- A matched `tool.call` input is typed as a union with a bare `{ agentId? }` arm, so narrow it with
  `Extract<typeof e, { tool: 'Bash' }>`.
- Helpers that take `$` must be top-level functions, and atoms need literal plugin names.
- A streaming hook (`turn.step`) must be an `async function*`.
- `$.process.run(argv)` is positional, and the mod environment has no `setTimeout` (use `$.clock`).
- In a test, an engine stub answers `{ value }` (`prompt.fill` → `{ isFilled }`, `turn.start` →
  `{ turnId }`), and a deny reaches `$.tool.call` either as `{ deny }` or as an errored result.

Mutation-test every guard test: break the check and confirm a test fails.

## Antigravity (`agy`) safety hooks

Antigravity does not run Claude Code's function-hook mods (`{ "modules": ["./register.tsx"] }`).
Instead, `make setup-agy` bundles `PreToolUse` and `PostToolUse` command hooks
([`conductors/agy/hooks/guard.mjs`](../conductors/agy/hooks/guard.mjs)) directly in the generated
`sparra` plugin. `agy` runs plugin `PreToolUse` hooks in **both** the parent conductor and its
`sparra-role` subagents.

### Ported (safety-critical)

- **Host-side holdout wall** (from `sparra-loop-guard`):
  - Denies `read_file` / `view_file` / `edit_file` / `replace_file_content` /
    `multi_replace_file_content` targeting `HOLDOUT.md`, `HOLDOUT.frozen.md`, or
    `traces/role-run-evaluator-*` (both lexical paths and resolved symlinks). `write_file` /
    `write_to_file` stays allowed for authoring a holdout (still denied into evaluator traces), and
    redacted verdicts under `.sparra/verdicts/` stay readable.
  - Denies `grep_search` / `find_by_name` / `list_dir` rooted at or matching holdout files or
    evaluator trace dirs, and `grep_search` directly on `.sparra/` or `.sparra/frozen/`.
  - Best-effort shell check on `run_command` (same `stripHoldoutArgs` / `stripHeredocs` /
    `stripCommitMessages` / unquote / `.sparra` sweep / evaluator-trace rules as
    `sparra-loop-guard`).
  - MCP check on both lazy (`call_mcp_tool`) and eager (`mcp_*`) invocations: allows `run_role`
    with `roleKind: "evaluator"` to pass `holdoutPath`, denies `holdoutPath` on non-evaluator roles,
    denies holdout/evaluator-trace paths in non-holdout `run_role` arguments, and denies holdout or
    evaluator-trace mentions in any other MCP tool's arguments.
- **Live-run git guard** (from `sparra-loop-discipline`):
  - Always denies `git checkout --ours/--theirs` and switching a linked worktree to `main`/`master`.
  - Tracks live runs via per-workspace active-run markers (`PreToolUse` on `run_role` or CLI
    `sparra role run`/`eval`, cleared in `PostToolUse`, with a 30-minute stale TTL) plus
    `.sparra/state.json` mtime within 2 minutes.
  - While live, denies `git reset --hard`, file `checkout`, `restore` (without `--staged`),
    `clean -f`, and destructive `stash`.
  - The agy port (`conductors/agy/hooks/guard.mjs`) keeps its own marker + mtime liveness, unchanged. It does not use the Claude
    mod's per-tree scoping or `build.activeBuild`.

### Skipped on `agy` (optional UI / stateful conveniences)

`agy` command hooks are stateless per invocation and cannot render custom TUI chrome, register
slash commands, or attach non-destructive advisory notes on `PostToolUse`. The following Claude Code
mod conveniences were intentionally skipped:

- `sparra-loop-guard`: above-prompt live role-run band, `/sparra-guard` (`wall off`/`clear`),
  toast/status-bar independence alarm (the runner still sets `sameModelGrade: true` / `fallbackFrom`
  on the `run_role` envelope and `sparra-loop` enforces it in workflow rules).
- `sparra-loop-discipline`: stateful under-scheduling tripwire and `/sparra-units`, live-run
  advisory notes on `git commit`/`merge`/`push`, and brief/contract lint notes on write/edit.
- `sparra-loop-companion`: `/loop-board`, `/loop-resume`, session-start loop context injection,
  stale-MCP toast, push notification, and post-merge checklist.
