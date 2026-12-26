# Claude Code adapter

Run every role call in the shipped `sparra-role` Task worker so long outputs remain outside the
conductor. The worker calls inherited `mcp__sparra-run__run_role`; if MCP is unavailable, it uses
`sparra role run … --json` or `sparra eval … --json`. The configured role backend does not move
onto Claude merely because Claude conducts it.

For each scheduler turn, **launch every runnable role in ONE message**. More explicitly:
**Launch every runnable role-run in ONE message**, with every Task using
`run_in_background: true`; only then do conductor-local work. This preserves responsiveness and
parallelism. Foreground is reserved for a genuinely quick call that must block immediately.

**Under-scheduling tripwire:** **if two or more units are pending but you just launched only one
subagent this turn, you under-scheduled**. Recompute the runnable set and launch the rest before
ending the turn.

Example: one message launches U-A's evaluator (`worktree: true`), U-B's generator
(`unitWorktree: "ub"`), and U-C's contract evaluator (`contractPath`); local synthesis follows.

Give the worker the exact runner arguments, including backend/model/effort, workspace, contract,
holdout path, worktree controls, provenance, budget, resume values, cross-model baseline, and the
`loop: { id, unit }` the run belongs to ([loop-plan.md](loop-plan.md)). It
returns every canonical decision field plus an optional concise `resultDigest`, never raw role
output. Do not tail evaluator traces. For non-evaluator progress, a small filtered pulse from the
returned holdout-free `traceDir` is allowed; never dump the transcript.

A worker notice that says `NO RESULT`, or that it is waiting on background work, is not a hand-back:
wait for the real one, and check that against the ledger ([loop-core.md](loop-core.md), Decide).

The MCP server is persistent and may retain pre-edit Sparra code (every result then carries a
`staleServer` field — restart the server / start a fresh Claude Code session). When modifying the runner itself,
exercise current code through the fresh-process CLI path unless the server has restarted. After
updating Sparra, restart the server before relying on a fix in the runner: for example, a server
from before submodule support fails every exercise grade in a repo with submodules on a false
integrity violation, and leaves submodule folders empty in eval and unit worktrees.

Optional host mods (`make install-mods`; see `docs/mods.md` in the Sparra repo) enforce these rules
in code. `sparra-loop-guard` denies host reads of holdout files and evaluator traces
(`traces/role-run-evaluator-*`), and flags same-model grades. The redacted
`.sparra/verdicts/role-run-evaluator-<stamp>.verdict.md` stays readable.
`sparra-loop-discipline` adds a note when you under-schedule, refuses work-discarding git while a
run is live, and lints briefs. It counts a unit finished once you remove its worktree
(`role rm-worktree`, `worktree prune --merged --yes`) or merge its `sparra/<unit>` branch. When you
deliberately run units one at a time, declare it with `/sparra-units max 1` and the
under-scheduling note stays quiet. When a mod denies a call or adds a note, the rule has fired: fix
the launch, brief, or git step rather than working around it.
