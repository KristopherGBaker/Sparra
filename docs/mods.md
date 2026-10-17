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
  - Denies `Read` and `Edit` of `HOLDOUT.md` and `HOLDOUT.frozen.md`, and of anything under a
    `role-run-evaluator-*` trace dir. The run_role envelope leaves out evaluator `traceDir`s, so the
    mod walls them by that name pattern.
  - The check resolves the real path, so a symlink with an innocent name is still caught.
  - **Bash is best effort:** it denies commands that name a holdout file (save the ignore-file
    carve-out below), and recursive searches, `cat`/`head`/`tail`, or copies/archives
    (`cp`, `mv`, `rsync`, `scp`, `tar`, `zip`) of `.sparra/` or `.sparra/frozen/` as a whole. A name
    split by quotes or escapes (`'HOLD'OUT.md`) still counts as naming one.
  - **Ignore-file carve-out:** a command line that is *entirely* one allowed write is let through:
    a single `echo` or `printf` whose only reference to a holdout filename is its literal data, and
    whose only destination is exactly the repo-root `.gitignore` or `.git/info/exclude`, relative to
    the working directory (`echo '.sparra/HOLDOUT.md' >> .gitignore`,
    `printf 'HOLDOUT.md\n' | tee -a .git/info/exclude`). The write goes through `>`, `>>`, or a
    single pipe into `tee [-a]`. It is fail-closed: any other segment (`&&`, `||`, `;`, a newline
    followed by another command, a further pipe, `&`), command or process substitution, a subshell,
    a heredoc, a prefix destination such as `.gitignore.evil`, or an extra `tee` operand puts the
    whole line back under the normal check. Reading a holdout (`cat`, `head`, `sed`, `grep`, `cp`,
    `<` redirection, `cat <holdout> >> .gitignore`) and writing to the holdout path itself stay
    denied.
  - **Glob reads (best effort):** the line is split into simple commands (quote-aware, on `;`, `&&`,
    `||`, `|`, `&`, newlines and `( )`), and each one is judged on its own. A file reader (`cat`,
    `head`, `tail`, `sed`, `awk`, `grep`, `rg`, `cp`, `less`, `xxd`, `od`, `strings`, `base64`, …),
    past `sudo`/`env`/`command`/`time`-style wrappers, is denied when one of its **own** unquoted glob
    operands, or its own `<` redirect, could expand to a holdout. Examples are `cat H*`,
    `head -1 H?LDOUT.md`, `sed -n 1p ./HOLDOUT.*`, `cat .sparra/*.md` and `rg foo .s*`. A `<` redirect
    from such a glob is denied for any command (`while read l; do …; done < H*`). Three more shapes are
    denied:
    - a pipeline that hands such names to `xargs <reader>` (`ls H* | xargs cat`);
    - `find … -name 'H*' -exec cat {} +`;
    - a `for f in H*` loop whose body runs a reader.

    The match is case-insensitive and is checked against the holdout spots under the project root
    (`./`, `.sparra/`, `.sparra/frozen/`, `frozen/`). A glob anchored elsewhere (`/…`, `~`, `..`) is
    denied whenever its last segment could match a holdout name. A reader in one simple command never
    pairs with a glob in another, so `ls *.md | head`, `cat README.md; ls *`, `git diff -- *.md | head`,
    `find docs -name '*.md' | head`, `docs/*.md` and a quoted pattern (`grep 'H*'`) are all allowed.
  - **Nested shells:** the string given to `sh`/`bash`/`zsh`/`dash`/`ksh -c` and the arguments of
    `eval` are checked as a whole command line, recursively, to a depth of 3. So `sh -c "cat H*"` is
    denied and `bash -c "ls *.md | head"` is allowed. Past that depth, a string that names a holdout or
    carries a glob that could reach one is denied. A line the check cannot parse (command
    substitution, a heredoc) is tokenized roughly, ignoring quotes, and denied when it runs a reader or
    a shell and carries such a glob.
  - **Residuals (not covered):**
    - what an interpreter's script opens (`python x.py`, `node s.js`, `perl -e …`), since its operands
      are only arguments;
    - a shell script run from a file (`bash run.sh`);
    - a path in a variable (`cat "$F"`);
    - aliases and shell functions;
    - readers missing from the list.

    Name the files you mean, and use `/sparra-guard wall off` for a session you own.
  - Passing the path to Sparra (`--holdout <path>`, `"holdoutPath"`) is allowed.
  - Write is allowed, so you can author a holdout without reading it back; write it with the Write
    tool, not a shell heredoc.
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
  - A unit is *accepted* after an evaluator PASS that is not a same-model grade.
  - When one conductor step launches a single worker while other known units are idle (no worker in
    flight, not accepted), that launch's result gets a note: launch them now in ONE message, or say
    why not.
  - A turn that ends that way also gets a toast.
  - **Declared concurrency bound.** If you asked for serial or limited role runs (to save model
    limits), declare it in the session project's `.sparra/config.yaml`:
    `conduct:` → `maxConcurrentRoles: 1`. When the `sparra-role` workers in flight, counting the one
    just launched, reach the bound, the note and the toast stay silent. `1` means strictly serial;
    `2` fires on a lone launch and stays silent at two or more. The mod reads the key with a minimal,
    fail-open parse: an absent, unreadable or malformed file, a string, `0`, a negative, a fractional
    or a non-finite value all leave the tripwire as it was. Only the `sparra-loop-discipline` mod reads
    this key; the headless `sparra conduct` ignores it (it has `--concurrency`).
  - **Unit aliasing.** A launch can name one unit several ways, such as `unitWorktree: v2-baseline`
    plus a contract `.sparra/contracts/v2-eval-baseline.md`. The worker counts as busy under every
    name it carries, both when it was just launched and when it is found in flight by its description,
    so the tripwire does not call `v2-eval-baseline` idle while that worker runs.
  - `/sparra-units list|done U3|reopen U3|forget U3|reset` corrects the bookkeeping.
- **Git guard.**
  - **Always refused:** `git checkout --ours/--theirs`, which drops the auto-merged regions of a
    conflicted file, and switching a worktree to main.
  - **What counts as live:** a `sparra-role` worker is in flight, a conduct `run.json` is non-terminal
    and was updated in the last 15 minutes, or `.sparra/state.json` was written in the last 2 minutes.
  - **Refused while live:** `reset --hard`, checking out or restoring files, `clean -f`, and `stash`.
  - **Allowed with a note while live:** commit, merge and push. The note says to check `run.json`
    rather than `ps`.
- **Brief and contract lint.**
  - Flags suite-count floors (judge-sandbox skips make the evaluator's count lower, so a floor can't
    be met), `echo $?` used as an exit check, and host-only or post-merge steps in a contract
    (plugin install, fresh thread, push).
  - On a Write or Edit under `.sparra/briefs|contracts|loop*`, the write goes through with a note and
    a toast.
  - An **inline `run_role` brief** that fails the lint is refused before it spends anything.
  - Adding `sparra-lint: ok` to the text silences a deliberate case.

## `sparra-loop-companion`: views and conveniences

- **`/loop-board`**: a live pane over the newest `.sparra/loop/<id>/PLAN.md`.
  - Units come from the plan's table rows; done status and scores come from `U3 ✅ 90.4` marks and
    `Done:` lines.
  - Units under a wave heading containing "later" show as deferred.
  - Each row also shows rounds from `u<n>-report-r<k>.md` files, and whether a worker is on the unit.
  - It refreshes every 10 seconds.
- **`/loop-resume [loop-id]`**: fills the prompt with a `/sparra:sparra-loop` line that resumes that
  loop. The line names the plan's open units and tells the model to read the Handoff section and the
  standing rules, and to verify branch, HEAD and unpushed commits first.
- **Loop context**: while the newest PLAN.md is less than 3 days old, a short session-scope
  system-prompt section lists done, open and deferred units plus the plan's *Standing loop rules*.
  Turn it off with the `loopContext` option.
- **Stale MCP server**: when a `run_role` envelope's `runnerVersion` (`<version>+<sha>`) differs from
  the Sparra checkout's HEAD, it shows one toast and adds a note. The long-lived server never
  hot-reloads, so the note points to the fresh-process CLI or a restart. The check runs inside this
  repo automatically, and elsewhere through the `sparraRepo` option.
- **Push**: a role run that took at least `notifyAfterMinutes` (default 5), or a flagged one
  (same-model grade, budget, usage limit, empty completion), sends a notification. It uses Claude
  Code's PushNotification tool and falls back to a macOS notification.
- **Post-merge checklist**: after a merge onto `main` in this repo, it reads `git diff --name-status
  ORIG_HEAD HEAD` and lists what the merge still owes:
  - a missing marketplace bump, then `make update-plugin` and a fresh session
  - for Codex plugin changes: the `plugin.json` version, `make update-codex-plugin`, and a fresh Codex thread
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
