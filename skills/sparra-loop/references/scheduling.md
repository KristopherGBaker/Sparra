# Capacity-aware scheduling

Start every conductor reply with this exact tracker shape:

| Unit | Stage | Status | Waiting on |
| --- | --- | --- | --- |

Compute all runnable stages before launching anything. Refill capacity as completions arrive.

**Launch every runnable role in ONE turn** as concurrent background `sparra-role` workers; see your
host adapter ([claude-code.md](claude-code.md) or [agy.md](agy.md)). A role that is not yet
runnable (its unit is mid-stage, or the safety matrix below forbids it) is queued, never dropped,
and launched as soon as it becomes runnable. Fall back to sequential execution only when concurrency
is unavailable.

## Safety matrix

- `contract-generator` and `contract-evaluator` are safe concurrently across units.
- Evaluators and reviewers with `worktree: true` are safe concurrently across units because each
  receives its own throwaway snapshot.
- Generators are concurrent only when they target distinct workspaces or distinct
  `unitWorktree` names. Never run two writers in one workspace.
- Within a unit, contract → generate → evaluate → decide stays sequential.

Launch every matrix-safe runnable role before conductor-local work.
For example, a board with evaluation ready in `wt-A`, generation ready in
unit worktree `ub`, and contract evaluation ready launches all three: evaluator
(`worktree: true`), generator (`unitWorktree: "ub"`), and `contract-evaluator` (`contractPath`).

Persistent generator worktrees are distinct from evaluator throwaway snapshots; their isolation
and teardown behavior is covered by `test/unitWorktree.test.ts` and `test/evalWorktree.test.ts`.
Reuse the same unit name across generator rounds. On both accept and abandon, call
`remove_unit_worktree(name=…)` or `sparra role rm-worktree --name <name>` (see its own description
for the default dirty-tree/unmerged-branch/dirty-submodule refusal and the `force` override). A unit merged into an
integration branch counts as merged when that branch is checked out in the unit's source checkout,
or name it with `into`. `sparra worktree prune --merged --yes` sweeps every merged unit at once.

**iOS units in parallel:** two runs of one app must not share a simulator. Set
`exercise.ios.simulators` (a pool of uniquely named simulators) and each generator/evaluator
role-run reserves one; with more parallel iOS runs than pool simulators the extra runs simply wait
(bounded, before any spend). Schedule at most as many parallel iOS generator/evaluator runs as
the pool has simulators.
