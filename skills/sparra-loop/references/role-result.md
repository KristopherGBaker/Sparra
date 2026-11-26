# Canonical role-result envelope

MCP `run_role` and CLI `--json` return the same runner-owned, holdout-safe envelope:

```yaml
roleKind: generator | evaluator | reviewer | contract-generator | contract-evaluator
backend: string
model: string
sessionId: string?
ok: boolean
verdict: pass | fail | null
weightedTotal: number?
passThreshold: number?
blocking: string[]?
failedAssertions: object[]?
envBlockedAssertionIds: (number|string)[]?
resultText: string?
resultDigest: string?
verdictPath: string?
outPath: string?
traceDir: string?
filesChanged: number?
sameModelGrade: boolean?
fallbackFrom: object?
limitHit: object?
hitBudget: boolean?
hitMaxTurns: boolean?
endReason: object?   # { terminalReason?, stopReason?, refused?, permissionDenials? }
emptyCompletion: boolean?
noProgress: boolean?
verifyGateWarning: string?
remapCount: number?
unitWorktree: object?
promptDrift: object?
errors: string[]?
tokens: number?
costUsd: number?
```

Each `failedAssertions` element has `id`, `pass` and `evidence`, plus — when the evaluator
supplied them — optional structured evidence: `expected` (what the contract required), `actual`
(what was observed), `repro` (the exact command/steps that show the failure) and `files`
(`path:line` strings). All are holdout-redacted by the runner, and the parent summary keeps only
these keys per element. Use `repro` to re-check a failure before re-briefing the generator.

`resultDigest` is the only optional worker synthesis and may index, never replace, control data.
Recovered generator reports retain both `resultText` and the recovery note in `errors`.

The evaluator payload contains normalized verdict fields and `verdictPath`, but omits
`resultText` and `traceDir`; its raw output and trace can contain holdout evidence. Other roles
may return holdout-free `resultText` and `traceDir`. No worker returns a raw transcript, diff,
full verdict dump, evaluator trace, or holdout text.

Use `backend`/`model` as the actual identity, `sessionId` for resume, totals and blocking fields
for decisions, paths for runner-owned artifacts only, `filesChanged` to detect landed writer work,
recovery flags according to [recovery.md](recovery.md), `endReason` as the backend's own account of
how the session ended — `permissionDenials > 0` means a report saying "the user stopped/rejected" is
the permission layer refusing tool calls, not a person, so fix the brief/permissions rather than
re-asking — `promptDrift` as an informational prompt
sync notice, and `tokens`/`costUsd` for budget decisions. `remapCount` is informational telemetry:
how many `.sparra` references in the conductor-authored brief the runner neutralized to the
inlined-contract marker on a worktree remap — fenced/inline code spans are exempt, so a QUOTED
`.sparra` reference is preserved byte-identical and not counted; present only when > 0.
