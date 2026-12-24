# Loop plans and commit lineage

A loop is one feature or batch of units you conduct together. Give every loop a durable record on
disk, so a compacted context or a new session can pick it up from the files rather than from
memory.

## One directory per loop

- Start each loop with its own `.sparra/loop/<loop-id>/PLAN.md`. Pick a short safe id such as
  `auth-batch` or `simp-2026-11`: letters, digits, `.`, `_` or `-`, starting with a letter or
  digit, at most 64 characters, no `..`.
- A project accumulates many loop dirs over time. Never assume there is only one, and never reuse
  another loop's dir for new work.
- A resumed loop reuses its own dir and keeps appending to its own plan and ledger.
- You write `PLAN.md`. The runner writes `ledger.jsonl` next to it, one JSON line per role-run:
  role, backend/model, sessionId, ok, cost, verdict/critique/out path, contract path + hash and
  pass/score. It holds paths and metadata only. Read it for session ids to resume, costs and
  verdict paths instead of reconstructing them.

## What PLAN.md holds

- A `#` title.
- A units table. Its first column is headed `Unit` and holds the unit id (any safe id: `auth-i1`,
  `U3`). Add a `Status` column: `open`, `later`, or `✅ <score>` once accepted.
- `## Standing loop rules`: one bullet per rule that holds for every unit (cross-model judging,
  budgets, what not to touch).
- `## Handoff`: update it after every role-run, decision and merge. Give the branch, HEAD, what is
  next and any open decisions. Keep it short and current; it is what a resumed session reads
  first.

## On every role-run and commit

- Pass `loop: { id: "<loop-id>", unit: "<unit-id>" }` on every `run_role` (CLI:
  `--loop <loop-id> --loop-unit <unit-id>` on `sparra role run` / `sparra eval`). An unsafe id fails
  before any backend call.
- When you commit a unit, run `sparra loop trailer <loop-id> <unit-id>` and append its one-line
  output to the commit message. It prints
  `Sparra-Unit: <unit-id> · loop <loop-id> · contract sha256:<hash>`, hashing the newest contract the
  ledger recorded for the unit (or `--contract <path>`). It spends nothing, never runs git and never
  commits.
- `sparra trace <commit | unit-id | unit-id@loop-id>` then follows the commit to the unit's
  role-runs, cost, contract and plan.
- After the last unit merges, run the joint review of the merged branch
  ([loop-core.md](loop-core.md#joint-review)) and track any fix unit it spawns in the units table
  like the others.

## Inputs roles must read

Put images, mockups and other files a role must read outside `.sparra/` (for example under `docs/`
or a path the brief names in the work tree). The walled roles can read only `.sparra/briefs/` and
`.sparra/contracts/` under `.sparra/`, so a design image left in `.sparra/loop/<loop-id>/` is
refused and the role stops at launch. Keep the loop dir for the plan and ledger.

## Template

The `sparra-loop-companion` mod's `/loop-board`, `/loop-resume` and loop context read this shape.

```markdown
# Auth hardening — loop plan

Loop id: `auth-batch` · branch `sparra/auth-batch` · started 2026-11-30

## Units

| Unit | What | Status |
|---|---|---|
| auth-i1 | session token rotation | ✅ 93.0 |
| auth-i2 | rate-limit the login route | open |
| U3 | audit log export | later |

## Standing loop rules

- Evaluator runs with `worktree: true` on a different model family than the generator.
- Pass `loop: { id: "auth-batch", unit: "<unit>" }` on every run_role.
- Append the `sparra loop trailer auth-batch <unit>` line to each unit's commit message.

## Decisions

- 2026-11-30: auth-i2 keeps the existing limiter library (no new dependency).

## Handoff (2026-11-30 14:10)

- Branch `sparra/auth-batch`, HEAD `abc1234` (auth-i1 merged).
- Next: auth-i2 contract round 1.
- Open decisions: none.
```
