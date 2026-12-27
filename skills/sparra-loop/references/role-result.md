# Canonical role-result envelope

MCP `run_role` and CLI `--json` return the same runner-owned, holdout-safe envelope:

```yaml
roleKind: generator | evaluator | reviewer | contract-generator | contract-evaluator
backend: string
model: string
sessionId: string?
ok: boolean
verdict: pass | fail | null
failReason: string?  # evaluator fail only: why, e.g. "overridden to fail: exercise blocked; un-run #5, #6 (model said pass, 83.9 ≥ 75)"
weightedTotal: number?
passThreshold: number?
blocking: string[]?
failedAssertions: object[]?
conductorEvidenceAssertionIds: (number|string)[]? # evaluator only, whenever conductorEvidence was supplied: ids graded from the conductor's own logs — run, not un-run ([] = none); absent otherwise
resultText: string?
resultDigest: string?
verdictPath: string?
reportPathSource: "explicit" | "loop-ledger"? # evaluator only: where the inlined generator report came from (absent → none inlined)
critiquePath: string? # contract-evaluator only: the runner-persisted critique (.sparra/critiques/)
reviewPath: string? # reviewer only: the runner-persisted, holdout-redacted findings (.sparra/reviews/)
generatorReportPath: string? # generator only: the runner-persisted final report (.sparra/gen-reports/); a loop evaluator picks it up automatically
selfAgreementStripped: true? # contract-generator only: it signed its own draft "CONTRACT: AGREED"; stripped before persisting — NOT agreement
evidencePath: string? # evaluator only, final attempt in `evidence` mode: the runner-run gate bundle (.sparra/evidence/*.json)
gatesObserved: number? # evaluator only, same gate (also when the bundle write failed): bundle entries that ran to an exit code; 0 → `errors` has "evidence mode observed no gate: …" + what was refused/skipped — fix the contract's verify lines, don't trust the grade. `errors` also names each timed-out gate (command, limit, `build.verifyTimeoutSeconds`) and each gate that changed tracked files (restored before the judge only in an isolated linked worktree; in place they are "left as they are"; `gateDirtied[].outcome` says which). Bundle entries carry `logPath` (full output beside the JSON), a failure-aware excerpt, and for a failing gate one `rerun` (`flaky: true` = failed then passed — not a pass)
evaluatorMode: object? # evaluator only: { requested, effective, reason? } — how the final attempt got its evidence (inspect|evidence|exercise; auto's reason)
scratchHome: object?   # evaluator only, whenever scratchHome was on: { session: "isolated"|"gates-only", gates: "isolated", backend, note? } for the attempt that ran; gates-only (Claude/agy) also adds an errors line
guardedPathChanges: array? # evaluator only, when a guardPaths entry changed during the run (gates included): [{ path, change: created|removed|modified|entries-changed, paths?, truncated? }] — paths only; verdict unchanged, nothing reverted
outPath: string?
traceDir: string?
filesChanged: number?
sameModelGrade: boolean?
fallbackFrom: object?
limitHit: object?
authFailure: object? # { backend, model?, hint } — expired/missing login; the chain did NOT fall back
idleTimeout: object? # { minutes, lastActivity?, lastCommand? } — idle watchdog stop (build.idleTimeoutMinutes): INFRASTRUCTURE, never a verdict/limit/writer fault; read-only roles already retried once, writers never
sessionNotStarted: object? # { kind: "mcp_isolation" | "backend_unavailable", reason } — the backend refused to START the session (pre-spend; `reason` = its own error line, also in errors): INFRASTRUCTURE like idleTimeout — ok:false, no verdict/verdictPath, no re-ask, no fallback; fix the cause and re-run
hitBudget: boolean?
budgetExceeded: boolean? # THIS run's own spend reached the cap (telemetry)
hitMaxTurns: boolean?
endReason: object?   # { terminalReason?, stopReason?, refused?, permissionDenials?, permissionDenied?: [{ tool, input }] } — the refused calls named (all up to 10, else the first 5, a { tool: "…", input: "<N> refusals omitted" } gap marker and the last 5; input ≤100 chars, holdout-redacted)
configPath: string?  # every result: absolute path of the .sparra/config.yaml that applied, or "defaults"
workspaceConfigPath: string? # workspace is in ANOTHER git repo whose own .sparra/config.yaml was NOT applied (errors says so)
priorCritiqueHint: object? # contract-evaluator in a loop given no priorCritiquePaths: { priorCritiquePaths, note } — the ledger's critiques for the unit, to pass next round
contractDrift: object? # { stage: "generator-end" | "grade", contractPath, readHash, currentHash, hint } — the contract file changed after the generator read it; run another generator round with the changed clauses in addendum, or restore the contract. The grade itself is unchanged
verifyAllowRefused: object[]? # self-verifying generator: [{ command, reason }] contract verify lines NOT auto-approved (program not in build.verifyCommands, or unsafe); the parent summary has verifyAllowRefusedCount
verifyLint: object[]? # contract-generator / contract-evaluator: [{ command, reason }] verify lines the harness executor would refuse (≤20); on a contract-evaluator it DOWNGRADES an agreement to contractStatus "rejected"
emptyCompletion: boolean?
noProgress: boolean?
verifyGateWarning: string?
remapCount: number?
reportMissing: true? # writer only: files changed but no completion report, even after the ONE report re-ask (or build.jsonReask off) — the work landed: resume for the report or read the diff, never re-run
awaitingUser: true? # any role: the final text ends by asking or waiting for the user ("?", "waiting for your go", "You asked me to stop…") — nobody answers a headless role
contractMarkerWarning: string? # contract-evaluator only: the critique MENTIONS a marker but parsed as rejected (negated/quoted/conditional/mid-sentence) — the first such line, ≤300 chars
resumeHint: object? # set with limitHit + a sessionId: { resumeSessionId, resumeBackend, cliArgs: ["--resume-session", id, "--resume-backend", be], resetAt?: ISO }
unitWorktree: object?
promptDrift: object?
errors: string[]?
tokens: number?        # this run's own tokens, also on a resume
costUsd: number?       # this run's own spend, also on a resume
sessionCostUsd: number? # resumed runs only: the session's cumulative cost
sessionTokens: number?  # resumed runs only: the session's cumulative tokens
```

Each `failedAssertions` element has `id`, `pass` and `evidence`, plus — when the evaluator
supplied them — optional structured evidence: `expected` (what the contract required), `actual`
(what was observed), `repro` (the exact command/steps that show the failure) and `files`
(`path:line` strings). All are holdout-redacted by the runner, and the parent summary keeps only
these keys per element. Use `repro` to re-check a failure before re-briefing the generator.

`failReason` (evaluator `fail` only; absent on a pass) is the harness's own one-line cause list,
computed from the inputs it decided on: the model's own fail, below threshold, exercise blocked,
every assertion un-run, `ungraded: N/M assertions un-run (> P%)` (more than
`evaluator.maxUnrunFraction` of the assertions un-run — the environment couldn't run the gates, so
the verdict can't pass; fix the evaluator mode, see recovery; an `inspect` run is exempt from this
mostly-un-run part and its verdict carries a `- inspect:` line saying it judged by reading or from
conductor-supplied evidence — not runtime proof), `unfinished test gate: \`<cmd>\` (timed out after Ns)`
(evidence mode: a contract test command never ran to an exit code), `conductor evidence only: N/N
assertions rest on conductor evidence` (every assertion graded from `conductorEvidence`, or — with
`, K un-run` — the rest un-run: nothing the harness or judge ran backs it), an integrity violation (artifact files reverted and/or submodules
changed — a submodule is judged by commit + dirty state). `overridden to fail: …` means the model said pass
and the harness forced fail — usually an environment cause (re-grade on a `worktree`, fix the
sandbox/simulator), not a bounce for the generator. It holds only normalized, holdout-redacted
assertion ids and numbers, and is in the parent summary.

`resultDigest` is the only optional worker synthesis and may index, never replace, control data.
Recovered generator reports retain both `resultText` and the recovery note in `errors`. A writer's
`resultText`/`generatorReportPath`/`outPath` is its real report even when a later short reply came
after it (e.g. a background shell finishing): that reply is appended under `## Later replies`.
A persistence failure (verdict, critique, review, report, `--out`, contract, loop ledger) is an
`errors` entry naming the artifact and code, with that path field absent — the verdict, scores,
session id and cost are still returned; a `verdict NOT written … not auditable` line means no
verdict file exists to audit. `contractAgreed` now also accepts a marker closing a completed sentence
(`…in revision 3. **CONTRACT: AGREED.**`); `contractMarkerWarning` explains a refused mention.
`resumeHint.cliArgs` are the exact `sparra role run` flags for a limit-stopped run; MCP passes the
two ids as `resumeSessionId`/`resumeBackend`.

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
sync notice, and `tokens`/`costUsd` for budget decisions.
A stale-only `promptDrift` (no conflict) rides on EVERY result of a role that is itself stale;
for unrelated roles the MCP server sends it once per server process (the first result that has it).
A `conflict` comes on every result. `promptDrift.changes` shows each stale role's
`+added/-removed` lines and first difference — enough to decide on `sparra prompts sync` mid-loop.
`staleServer` (on every result while set) means the MCP server runs older code than its checkout:
restart it. `ok: false` + `limitHit` can now come from a session that "completed" on a usage-limit
notice — treat it exactly like an error-path limit. `costUsd` is always THIS call's spend — on a resumed session too — so compare it, not
`sessionCostUsd` (the resumed session's running total), against the call's `maxBudgetUsd`;
`budgetExceeded` does that comparison for you. `authFailure` is a stop, not a limit to wait out:
handle it per [recovery.md](recovery.md). `remapCount` is informational telemetry:
how many `.sparra` references in the conductor-authored brief the runner neutralized to the
inlined-contract marker on a worktree remap — fenced/inline code spans are exempt, so a QUOTED
`.sparra` reference is preserved byte-identical and not counted; present only when > 0.

`simulator: { name, udid, waitSeconds }` — the `exercise.ios.simulators` pool simulator the run held
and how long it waited for it (absent with an empty pool). `simulatorUnavailable: { waitedSeconds,
holders }` — no pool simulator came free in time: an ENVIRONMENT outcome (`ok: false`, no session,
no spend, no verdict). Not a fail to feed back; re-run once a holder finishes.

`simulator.touchstone: { lease, booted, leaseLost?, problem? }` — present when Touchstone was used
(`exercise.ios.touchstone: auto`). `leaseLost: true` (plus one `errors` line) means a renewal failed
mid-run, so `touchstone` commands under the lease exited 64: an ENVIRONMENT cause, not a grade —
don't feed it back as a fail; re-run the role. `problem` names a boot/hold failure the run survived
without a lease. A holder `held by another Touchstone client (device_busy)` is waited on like any other.
