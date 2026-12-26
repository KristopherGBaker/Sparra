# Contract → generate → evaluate → decide

## Contract

Draft checkable assertions, including existing-project no-regression, conventions, and docs-sync
clauses. Run `contract-evaluator` with `contractPath` until it emits `CONTRACT: AGREED` or the
configured rounds end. Use `contract-generator` when a model should draft the contract.
A non-empty `verifyLint` on a contract-evaluator result means the agreement was downgraded to
`rejected`: revise those verify lines (single, allowlisted commands) and re-run.

"Fails at base too?" — don't prove it by hand: run the evaluator with `evalBaseRef`,
`evaluatorMode: "evidence"` and `baselineFailingGates: true`; the runner reruns the failing gates at
the base and injects `[VERIFIED BASELINE]` blocks. For one specific command use `baselineCommand`.

Both negotiation roles are read-only, so the RUNNER owns the disk. A `contract-generator` run
PERSISTS its produced contract to `contractPath` itself — a fresh round creates the file, a revision
round replaces the older draft there, and the persisted path comes back on `outPath`; a run with no
extractable contract and no file at the path fails loudly. A run that hit a limit, refused, or
returned text with no heading/assertions leaves the existing file untouched (an `errors` entry says
so). Never hand-copy `resultText` to the path.

A `contract-evaluator` run PERSISTS its critique the same way: the runner writes it under
`.sparra/critiques/` and returns `critiquePath`, with or without `out`. Hand that path straight back
as `priorCritiquePaths` next round — the critique lives NOWHERE else (the trace carries the inlined
prompt and progress notes, not the critique body), so a critique you do not capture is gone with the
worker's context.

Critique threading is SYMMETRIC across both roles. Round 1 is full-scope; on later rounds pass this
contract's prior critique files through `priorCritiquePaths` to EITHER role — the runner reads them
(paths under `.sparra/` work) and inlines them ahead of the contract, labeled by round and prefixed
with its `RE-CRITIQUE` delta instruction: a fresh `contract-evaluator` grades only the change while a
`contract-generator` revises the standing draft to address it, both preserving resolved positions
unless new evidence is named and keeping style nits non-blocking. Do not inline critique text into
the brief or ask a forbid role to read a `.sparra/` path itself.

## Generate

Call `run_role` with `roleKind: "generator"`, `briefPath`, `contractPath`, and `workspace`.
Writers are scoped to that workspace. Use a stable `unitWorktree` name when the unit needs an
isolated persistent worktree across rounds; the result identifies its name, directory, branch,
and whether it was created.

## Evaluate

Call `run_role` with `roleKind: "evaluator"`, `contractPath`, the optional `holdoutPath`, and a
backend different from the generator. Whenever tests/builds run, pass `worktree: true` for a
writable throwaway WIP snapshot with provisioned dependencies (dep dirs copied, git submodules
initialized offline from the source checkout — `git.provisionDeps`); a unit worktree gets the same
provisioning.

Always pass `crossModelBaseline: { backend, model }` from the generator result. If the actual
fallback grader matches it, `sameModelGrade: true` means the independence gate collapsed;
`fallbackFrom` names the requested grader. A passing same-model grade is not cross-model evidence.

Use `expectedHead` to pin the source HEAD before tokens are spent and `evalBaseRef` to scope
changed-file judgments to `<base>..HEAD` plus WIP. These controls are not replaced by prose. On a
re-grade, pass accepted prior redacted verdict files, including `verdictPath`, in
`priorBlockingPaths` so settled blocking ground is verified rather than re-litigated.

The generator's report reaches the evaluator automatically in a loop: every generator run persists it
to `.sparra/gen-reports/` (`generatorReportPath` on the result, recorded in the ledger), and an
evaluator run with `loop` and no `reportPath` grades against the unit's newest one
(`reportPathSource: "loop-ledger"`). Do not save the report by hand. An explicit `reportPath` (a FILE
path) is the override (`reportPathSource: "explicit"`). Either way the runner applies the
verdict-persistence holdout scrub and inlines it under a generator-report label — the channel that
lets a *"X ran, or a deviation note explains why"* clause be satisfied. It is evaluator-only; a
non-evaluator `reportPath` or a missing explicit path is rejected before any backend call, and its
contents are never returned. Logs of commands YOU ran (a suite the bundle didn't show) go via
`conductorEvidence` (CLI `--conductor-evidence <log>`, + `conductorEvidenceCommit`), never
`reportPath`: the judge may grade an assertion from them, listed in `conductorEvidenceAssertionIds`.

Give a one-off per-run note ("use simulator B", "never bind port 8787") as `addendum` (CLI
`--addendum`, max 4096 bytes) — the runner appends it to the brief under
`CONDUCTOR ADDENDUM (this run only):`. Side text to the worker is not passed to the role.

`evaluatorMode` (`inspect | evidence | exercise | auto`, evaluator-only) picks how the judge gets
its evidence; the default comes from `evaluator.mode` (`auto`). Under `auto` a Codex/agy evaluator
grades a harness-run `[HARNESS EVIDENCE]` bundle (`evidence`), and a Claude one exercises
(`exercise`). Pass `evidence` to force the bundle, `exercise` to make a sandboxed judge run the gates
itself, or `inspect` for a read-only judgment whose runtime-only assertions come back un-run. The
result's `evaluatorMode` `{ requested, effective, reason }` says which mode the final attempt ran in.

## Decide

**Check the hand-back before acting on it.** A worker can report a run that hasn't finished. The
runner, not the worker, writes `.sparra/loop/<loopId>/ledger.jsonl`, so the newest line for that unit
and role must match the hand-back's `sessionId` and `costUsd`; for a generator, also check
`git -C <unit worktree> rev-parse HEAD` and `git status` against the work it claims. No matching line
means the run is still live or died (unless `errors` names a ledger write failure): treat it as no
result, and don't grade, merge or relaunch until you know which.

- PASS with an independent grade: accept; optionally review with `roleKind: "reviewer"`.
- After an accepted unit is MERGED, remove its unit worktree straight away — each one holds a full
  build (10–14 GB with `.build`): `remove_unit_worktree(name=…, into=<branch it merged into>)`, or
  for all of them `sparra worktree prune --merged [--into <branch>] --yes`. Both refuse a dirty
  tree or an unmerged branch, and a tree whose submodule is dirty or off its pinned commit (the
  message names the submodule; a clean, pinned submodule tree is removed normally).
- FAIL: send the next generator round the concise blocking issues and each failed assertion's
  `#<id>: <evidence>` line through `addendum` (`--addendum`, max 4096 bytes) or the brief.
  `priorBlockingPaths` (`--prior-blocking`) is for the evaluator's re-grade only; a generator refuses
  it. Never edit a contract while its generator runs: put changed clauses in the next round's
  `addendum`. A result's `contractDrift` says the contract changed after the generator read it.
  Pivot after repeated failure on the same point.
- `sameModelGrade: true`: change evaluator backend/model or wait, then obtain an independent grade.
- An abnormal completion is not automatically FAIL; follow [recovery.md](recovery.md).

After a run, `sparra reflect` discovers new non-evaluator-safe role traces and redacted evaluator
evidence. Use `--traces` to select explicitly and `--apply` only after reviewing. Project-local
findings improve this project's contract/brief/prompts; material harness findings route to the
upstream inbox for later `sparra reflect --upstream` triage.

## Joint review

Unit grades miss bugs that only show once the units sit together, including bugs in a previous
round's fixes. So after all units merge, review the merged branch as a whole: run `roleKind:
"reviewer"` on the loop branch with `evalBaseRef` set to the loop's base.

- Send its blocking findings to a fix unit, run through the same contract → generate → evaluate loop.
- Re-review only the delta that fix unit merged (`evalBaseRef` = the HEAD last reviewed), with the
  earlier findings attached: copy them into the reviewer's brief under `.sparra/briefs/`, since the
  reviewer can't read `.sparra/reviews/`. Settled points are then verified, not re-litigated.
- Stop at a round with no new blocking finding, or on the conductor's recorded acceptance of the
  remaining findings (a `## Decisions` line in the loop's `PLAN.md`).

Skip it when the loop is a single small unit: its unit review already covered the merged change.
