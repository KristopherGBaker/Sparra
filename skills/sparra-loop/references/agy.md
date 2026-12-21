# Antigravity (`agy`) adapter

Run every role call in the plugin's `sparra-role` subagent via `invoke_subagent`
(`TypeName: "sparra-role"`) so long outputs remain outside the conductor. The worker is scoped to
read-only `read_file` plus the plugin's `sparra-run` MCP server (`mcp_sparra_sparra-run_run_role`
eagerly, or `call_mcp_tool` with `ServerName: "sparra_sparra-run"`, `ToolName: "run_role"`). The
plugin configures `"timeoutSeconds": -1` on `sparra-run` because `notifications/progress` does not
reset `agy`'s 180s default tool-call timeout, and resolves the project root via MCP `roots/list`.
The configured role backend (`claude`, `codex`, or `agy` for Gemini models via `agy models`) does
not change merely because `agy` conducts it.

For each scheduler turn, **launch every runnable role in ONE turn** with parallel `invoke_subagent`
calls; only then do conductor-local work, and stop calling tools to wait for completion notices.
`agy` delivers a reactive completion message when each background subagent finishes — **do not
poll** `manage_subagents` in a loop.

**Under-scheduling tripwire:** **if two or more units are pending but you just launched only one
subagent this turn, you under-scheduled**. Recompute the runnable set and launch the rest before
ending the turn.

Example: one turn launches U-A's evaluator (`worktree: true`), U-B's generator
(`unitWorktree: "ub"`), and U-C's contract evaluator (`contractPath`) as three concurrent
`invoke_subagent` calls on `sparra-role`; local synthesis follows.

Give each worker the exact runner arguments, including backend/model/effort, workspace, contract,
holdout path, worktree controls, provenance, budget, resume values, cross-model baseline, and the
`loop: { id, unit }` the run belongs to ([loop-plan.md](loop-plan.md)). It returns every canonical
decision field plus an optional concise `resultDigest`, never raw role output. Do not call
`remove_unit_worktree` from `sparra-role` — teardown belongs to the conductor (`call_mcp_tool` with
`ServerName: "sparra_sparra-run"`, `ToolName: "remove_unit_worktree"`, or
`sparra role rm-worktree` / `sparra worktree prune --merged --yes`). Do not tail evaluator traces.
For non-evaluator progress, a small filtered pulse from the returned holdout-free `traceDir` is
allowed; never dump the transcript.

The MCP server is persistent per session and may retain pre-edit Sparra code (every result then
carries a `staleServer` field — restart the server). When modifying the
runner itself, exercise current code through the fresh-process CLI (`sparra role run … --json` /
`sparra eval … --json`) unless you start a fresh `agy` session (and run `make update-agy` after
skill, agent, or hook edits). A fix in the runner (such as submodule support in provisioning, the
integrity check and worktree removal) only applies once that fresh session's server is running.

The installed `sparra` plugin (`make setup-agy`; see `docs/mods.md` in the Sparra repo) bundles
`PreToolUse`/`PostToolUse` command hooks that enforce the host-side holdout wall (blocking file,
search, shell, and MCP reads of `HOLDOUT.md`, `HOLDOUT.frozen.md`, and `traces/role-run-evaluator-*`
in both the parent and `sparra-role` subagents, while allowing `run_role` evaluator `holdoutPath`)
and the live-run git guard (`git checkout --ours/--theirs`, switching a worktree to `main`, and
work-discarding git while a run is live). When a hook denies a call, fix the offending read, brief,
or git step rather than working around it.
