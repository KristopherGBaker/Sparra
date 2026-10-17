# Recovery and resume

Classify from the canonical summary before changing the artifact:

- `limitHit`: provider unavailable/limited. Do not send behavioral FAIL feedback; use the fallback
  chain, change backend/model, or retry later. This includes a "You've hit your session limit ·
  resets …" notice delivered as a success result (current runners set `limitHit` for it; older ones
  reported `ok: true`) — keep `sessionId` and any `filesChanged` WIP, resume after the reset.
- Evaluator stopped with no verdict and artifact unchanged: skip regeneration and rerun only the
  evaluator.
- Evaluator stopped with no verdict after landed or ambiguous generator changes: resume the
  generator with a report-only instruction, then evaluate. Never replay the original full brief.
- `emptyCompletion: true` with `filesChanged > 0`: work landed but its report did not. Resume the
  same session or verify and accept the tree, then evaluate; never rerun the item from scratch.
- `hitBudget: true`: resume the same session with a raised `maxBudgetUsd`, first checking landed
  work when `filesChanged > 0`.
- `noProgress: true`: check that the brief is actionable and workspace readable, then rerun; this
  is not behavioral FAIL feedback.
- `hitMaxTurns: true`: resume the same role/session with a short “continue where you left off”
  brief. Do not pivot. A recovered report does not clear `hitMaxTurns`. To avoid the cap up front on
  a known verify-heavy role, pre-size its turn budget with MCP `run_role`'s `maxTurns` (see its
  description for the override semantics) or the CLI/JSON path `sparra role run … --max-turns <n>`.
- `sameModelGrade: true`: reject the grade as cross-model evidence and choose a distinct grader.
  It is only reported when a baseline was supplied: MCP `crossModelBaseline: { backend, model }`, or
  on the CLI path `sparra eval …` / `sparra role run --kind evaluator …` with
  `--baseline-backend <b> --baseline-model <m>` (or `--cross-model-baseline <backend>/<model>`) set
  to the generator's `backend`/`model`; without it the field is absent, not `false`.
- `verifyGateWarning`: enable the named configured gates with `allowVerify`/`--verify` before
  trusting verification claims.

The runner may make one report-only (writer) or verdict-only (evaluator) re-ask after a budget or
turn-cap death. It runs outside the per-call cap, bounded by `build.reaskBudgetUsd` (default 4;
`0` = no re-ask): on Claude it is output-capped per request so its worst case fits, and skipped up
front when no useful cap fits (an expensive model over a big context); on Codex it is one unmetered
text-only turn. A recovered report appears in `resultText` (a verdict in `verdict`) while `errors` records
recovery; `hitMaxTurns`/`hitBudget` remain true. When the re-ask recovered nothing the result carries
`reaskCutShort: true` and an `errors` line `… recovery CUT SHORT — …: <why>`: treat the missing
report/verdict as "not recovered", never as a FAIL — landed work is still preserved, so resume the
session with a raised `maxBudgetUsd` (or verify and accept the landed tree).

For MCP resume, pass `resumeSessionId` and `resumeBackend` from the prior result. For CLI resume,
pass `--resume-session <id>` and `--resume-backend <backend>`. Session IDs are backend-specific.
