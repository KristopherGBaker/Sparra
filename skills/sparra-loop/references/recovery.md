# Recovery and resume

Classify from the canonical summary before changing the artifact:

- `limitHit`: provider unavailable/limited. Do not send behavioral FAIL feedback; use the fallback
  chain, change backend/model, or retry later. `resumeHint` gives the exact resume: wait until
  `resumeHint.resetAt` (ISO, when known), then re-run the same role adding `resumeHint.cliArgs`
  (`--resume-session <id> --resume-backend <b>`) on the CLI, or `resumeSessionId`/`resumeBackend`
  on MCP `run_role` — no digging for the session id.
- `reportMissing: true` (writer, `filesChanged > 0`): the run ended — cleanly or on a cap — without
  a completion report, and the one automatic report re-ask did not produce one (or
  `build.jsonReask` is off). The work landed: resume the same session asking ONLY for the report,
  or verify the diff yourself; never rerun the item.
- `awaitingUser: true`: the final reply asks or waits for a user ("waiting for your go", "You asked
  me to stop…", a trailing question). Nobody told it to stop. Resume the session with an explicit
  instruction (finish / emit the report) — don't read the question as the role's answer.
- A persistence failure (`… NOT written to <path> (ENOSPC|EACCES…)` in `errors`, its path field
  absent): the outcome in the envelope is still real — verdict, scores, session id, cost. Free space
  (`sparra gc --yes`) or fix permissions. `verdict NOT written … not auditable` means there is no
  verdict file to audit: re-grade once the disk is fixed if you need one; a `loop ledger NOT written`
  line means this run is missing from the ledger (record it in your notes).
- `authFailure` (with `limitHit.kind: "auth"`): the named backend's login expired or is missing.
  The runner did NOT fall back, and you shouldn't either — another model would only hide it. Stop,
  tell the human the `authFailure.hint` (Codex: `codex logout && codex login`; Claude:
  re-authenticate Claude Code or check `ANTHROPIC_API_KEY`; `agy`: run `agy` to re-authenticate),
  and re-run the same call once the login is fixed. Not behavioral FAIL feedback.
- `idleTimeout` (`{ minutes, lastActivity?, lastCommand? }`): the session produced no backend event
  for `minutes` and was stopped. It is infrastructure, not a verdict, a limit or a generator fault:
  never send FAIL feedback and never fall back for it. A read-only role (evaluator,
  contract-evaluator, reviewer) was already retried once, so check what `lastCommand` was running
  (a hung test, a simulator) before re-running it. A generator is never auto-retried: inspect the
  worktree, then resume via `sessionId` or re-run. Raise `build.idleTimeoutMinutes` only if a
  single tool call legitimately runs longer.
- Evaluator stopped with no verdict and artifact unchanged: skip regeneration and rerun only the
  evaluator.
- Evaluator stopped with no verdict after landed or ambiguous generator changes: resume the
  generator with a report-only instruction, then evaluate. Never replay the original full brief.
- `emptyCompletion: true` with `filesChanged > 0`: work landed but its report did not. Resume the
  same session or verify and accept the tree, then evaluate; never rerun the item from scratch.
- `hitBudget: true`: resume the same session with a raised `maxBudgetUsd`, first checking landed
  work when `filesChanged > 0`. On a resumed result, `costUsd` is that call's own spend (judge the
  cap against it, or read `budgetExceeded`); `sessionCostUsd` is the session's running total.
- `noProgress: true`: check that the brief is actionable and workspace readable, then rerun; this
  is not behavioral FAIL feedback. Commits the writer made count as progress, so a writer that
  committed its work and left a clean tree is no longer flagged.
- A report claiming "the user stopped the session": check `endReason.permissionDenials` — the
  permission layer refused that many tool calls and the CLI words each refusal as the user's.
- A refusal at launch (`disk.minFreeGb`): the message names the biggest build folders in this repo's
  unit worktrees and the `sparra role rm-worktree --name <n>` that removes a finished one; it names
  `sparra gc --yes` only when gc has orphaned role scratch to reclaim, and the biggest build folder in
  the temp dir (not Sparra's to delete: check what made it before removing it). `sparra gc` lists the
  scratch, the worktree build folders and the temp-dir build folders, deleting nothing but orphans.
  Also `sparra worktree prune --merged --yes`, then rerun.
- `errors` says "only the commands Sparra runs were isolated" (`scratchHome.session: "gates-only"`,
  Claude/agy): the judge's own Bash saw the real home. Check `guardedPathChanges`; on a write there,
  inspect the named path by hand (nothing is reverted) and prefer a Codex evaluator for that unit.
- `hitMaxTurns: true`: resume the same role/session with a short “continue where you left off”
  brief. Do not pivot. A recovered report does not clear `hitMaxTurns`. To avoid the cap up front on
  a known verify-heavy role, pre-size its turn budget with MCP `run_role`'s `maxTurns` (see its
  description for the override semantics) or the CLI/JSON path `sparra role run … --max-turns <n>`.
- An `Integrity violation` that names a submodule (`<path> (submodule moved from … to …)`,
  `… has modified files`, `… has new files`) is a real write: the judge moved or edited the
  submodule, and the runner restored it. A submodule still at its pinned commit and clean, or one
  the judge only initialized at its pin, is never reported. If every grade in a repo with
  submodules fails naming the bare submodule path with no reason in parentheses, the MCP server is
  running pre-fix code: restart it (check `runnerVersion`), then re-grade the same tree.
- **`staleServer` on a result** — the `sparra-run` MCP server runs older code than its install
  checkout: restart the MCP server (or start a fresh Claude Code session) before trusting a fix.
- **Timeout vs failure** — "TIMED OUT after Ns" (rerun status `timeout`, evidence "not observed") is
  the executor's bound, not a failing exit: raise `build.verifyTimeoutSeconds` or speed the suite up;
  only a real nonzero exit is a failure to send back to the generator. An evidence gate that timed out
  is its own `errors` line naming the command, the limit and `build.verifyTimeoutSeconds`; when it was
  a contract test command, `failReason` says `unfinished test gate` and the unit can't pass on that
  bundle — raise the knob or narrow the command (`make test FILTER=X`), then re-grade.
- **Evidence entry `FLAKY` / `flaky: true`** — the gate failed, then passed on its one rerun. Not a
  pass: read both results (and the `log:` files beside the bundle) before sending it back or re-grading.
- **`errors` says "evidence gate `<cmd>` changed tracked file(s) … — restored to their pre-gate
  bytes"** — a gate (e.g. `swift test` rewriting `Package.resolved`) dirtied the tree of an isolated
  linked worktree; the harness put the files back before the judge started, so it is not an integrity
  violation. Nothing to do unless the gate should not write.
- **`errors` says "tracked file(s) … changed while evidence gate `<cmd>` ran — left as they are"** —
  an in-place grade (no worktree): the harness changes nothing on disk there, since the change may be
  the person's own edit. Check those files (`git diff`) before committing; not an integrity violation.
  The same wording for `submodule(s) …` means a submodule moved or got dirty — never rewritten.
- **`gatesObserved: 0` / `errors` says "evidence mode observed no gate: N command(s) refused/skipped"**
  — the evaluator graded without one runner-observed exit code: every verify line was refused,
  skipped as a script block, timed out or not found (the next `errors` line names them). Don't send
  this back to the generator. Fix the contract's "I will verify by" lines: one allowlisted command per
  backtick span or per line of a `bash` fence (a plain line works only when it is a configured gate plus
  argument tokens) — no prose list items, labels or heredoc/loop scripts —
  then re-grade. A gate listed in `build.verifyCommands` also runs when the section names it.
- A judge reporting an empty submodule folder or a build missing a vendored package: worktrees
  initialize submodules during provisioning (`git.provisionDeps.submodules`, default on), offline
  from your checkout's own module repos when they hold the pinned commit. A failed init is logged
  and recorded under `ProvisionSummary.submodules.failed`; fix the checkout (`git submodule update
  --init --recursive` there) and re-grade. Don't switch to grading in place to work around it.
- `remove_unit_worktree` / `worktree prune --merged` refusing a tree with submodules: the message
  names the submodule and why (modified, new files, off its pinned commit, not initialized,
  conflicted). Commit or discard that work inside the submodule, then retry. A clean, pinned,
  merged tree is removed without `force`.
- **`failReason` starts `ungraded:` (or `overridden to fail: ungraded: N/M assertions un-run (> P%)`)**
  — more than `evaluator.maxUnrunFraction` (default 0.5) of the assertions were un-run (`inspect` is
  exempt from this part — an inspect pass says it judged by reading, so treat it as reading, not runtime proof), so the
  verdict was ungraded for environment reasons, not failed on behavior. Don't send it back to the
  generator. Re-grade the same tree with `evaluatorMode: "evidence"` (the harness runs the gates
  outside the judge sandbox — the usual fix for a Codex judge on Swift/Xcode, where `errors` also
  carries the sandbox warning), or with `exercise.sandbox: danger-full-access` on a linked worktree.
  If you ran the listed suites yourself, re-grade with their logs as `conductorEvidence`
  (`--conductor-evidence <log>`, not `--report`): ids the judge grades from them count as run.
- `sameModelGrade: true`: reject the grade as cross-model evidence and choose a distinct grader.
- `verifyGateWarning`: enable the named configured gates with `allowVerify`/`--verify` before
  trusting verification claims.

The runner may make one tightly capped report-only re-ask after a writer's budget or turn-cap
completion failure. A recovered report appears in `resultText` while `errors` records recovery;
`hitMaxTurns` remains true. If recovery cannot produce a report, landed work is still preserved.

**Contract downgraded by verify lint.** A contract-evaluator that said AGREED but returns
`contractAgreed: false` with `verifyLint` was downgraded: the named verify lines would be refused
by the harness executor. Fix those lines and re-run the contract-evaluator; don't override it.

**Refused commands.** `endReason.permissionDenied` names each refused call (`tool`, first 100 chars
of `input`; past 10 refusals the first 5 and the last 5 around a `"<N> refusals omitted"` marker). A
harmless probe can be ignored; a refused gate (`swift test`, `git commit`) means the
claim is unverified — re-run with `allowVerify` / a unit worktree, or run the gate yourself. A
contract gate listed in `verifyAllowRefused` was not auto-approved because its program isn't in
`build.verifyCommands`: add it there, or run that gate yourself.

**Refused before launch: "exists under .sparra/ but this role cannot read it".** The brief, contract or
addendum names a `.sparra/` file the role's read wall would deny. Pass it with `--extra-input <path>`
(MCP `extraInputs`) — or, for a prior critique, `priorCritiquePaths` — or drop the mention. A
`priorCritiqueHint` on a contract-evaluator result lists the ledger critiques to pass next round.

For MCP resume, pass `resumeSessionId` and `resumeBackend` from the prior result. For CLI resume,
pass `--resume-session <id>` and `--resume-backend <backend>`. Session IDs are backend-specific.

## No pool simulator (`simulatorUnavailable`)

Every `exercise.ios.simulators` simulator stayed held for the whole wait. Nothing ran and nothing
was spent, so there is nothing to resume: read `simulatorUnavailable.holders` (pid, role, repo),
let those runs finish (or end a stuck one), then re-run the same role. A holder whose process
died is taken over automatically on the next attempt. A holder `held by another Touchstone client
(device_busy)` is a non-Sparra Touchstone client on that simulator: let it finish, or add a pool
simulator.

## Touchstone lease lost (`simulator.touchstone.leaseLost`)

A lease renewal failed mid-run, so `touchstone` commands under it exited 64 (they never fall back).
The `errors` line says so. It is an environment cause, never a grade: re-run the same role (it takes a
fresh lease). If it repeats, check that `tsd` is running (`touchstone --version`), or set
`exercise.ios.touchstone: off` to run with the pool reservation alone.
