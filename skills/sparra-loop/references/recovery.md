# Recovery and resume

Classify from the canonical summary before changing the artifact:

- `limitHit`: provider unavailable/limited. Do not send behavioral FAIL feedback; use the fallback
  chain, change backend/model, or retry later.
- `authFailure` (with `limitHit.kind: "auth"`): the named backend's login expired or is missing.
  The runner did NOT fall back, and you shouldn't either — another model would only hide it. Stop,
  tell the human the `authFailure.hint` (Codex: `codex logout && codex login`; Claude:
  re-authenticate Claude Code or check `ANTHROPIC_API_KEY`; `agy`: run `agy` to re-authenticate),
  and re-run the same call once the login is fixed. Not behavioral FAIL feedback.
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
- A refusal at launch (`disk.minFreeGb`): free space with `sparra gc --yes` (orphaned role scratch)
  and `sparra worktree prune --merged --yes`, then rerun.
- `hitMaxTurns: true`: resume the same role/session with a short “continue where you left off”
  brief. Do not pivot. A recovered report does not clear `hitMaxTurns`. To avoid the cap up front on
  a known verify-heavy role, pre-size its turn budget with MCP `run_role`'s `maxTurns` (see its
  description for the override semantics) or the CLI/JSON path `sparra role run … --max-turns <n>`.
- `sameModelGrade: true`: reject the grade as cross-model evidence and choose a distinct grader.
- `verifyGateWarning`: enable the named configured gates with `allowVerify`/`--verify` before
  trusting verification claims.

The runner may make one tightly capped report-only re-ask after a writer's budget or turn-cap
completion failure. A recovered report appears in `resultText` while `errors` records recovery;
`hitMaxTurns` remains true. If recovery cannot produce a report, landed work is still preserved.

For MCP resume, pass `resumeSessionId` and `resumeBackend` from the prior result. For CLI resume,
pass `--resume-session <id>` and `--resume-backend <backend>`. Session IDs are backend-specific.
