# Interactive runner paths

## Standalone evaluation

For a WIP tree without the full engine:

```bash
sparra eval . --worktree --contract contract.md --backend codex \
  --holdout .sparra/HOLDOUT.md --out v.md \
  --expected-head <sha> --eval-base <ref> --json
```

This aliases `sparra role run --kind evaluator` and accepts the evaluator's `--contract`,
`--holdout`, `--backend`, `--model`, `--out`, and provenance flags. `--worktree` is required when
the evaluator exercises the artifact. `--evaluator-mode inspect|evidence|exercise|auto` overrides
`evaluator.mode` for this run: under the default `auto`, a Codex/agy judge grades a harness-run
evidence bundle, while `exercise` makes it run the gates itself and `inspect` grades read-only.
When the unit's feature writes under `~` (skills, config, caches), add `--scratch-home` (MCP
`scratchHome: true`) and `--guard-path ~/<the dir>` (MCP `guardPaths`): a Codex judge then runs with a
throwaway home, a Claude/agy judge's gates do (the envelope's `scratchHome.session` says which), and a
write to the guarded path shows up as `guardedPathChanges` without changing the verdict.
Optional `--baseline-command <cmd>` requires `--eval-base`
and runs an allowlisted configured verification command at the base SHA; infrastructure failures
degrade to an unavailable note rather than laundering a generator claim.

`--json` emits one canonical payload on stdout while human logs go to stderr. It includes the
auto-persisted redacted `verdictPath`; evaluator JSON omits `traceDir` and `resultText`.

With `--loop <id> --loop-unit <unit>` and no `--report`, the evaluator grades against the unit's
newest generator report from the loop ledger (each generator run persists one under
`.sparra/gen-reports/` → `generatorReportPath`); the payload says `reportPathSource: "loop-ledger"`.
`--report <file>` is the explicit override (`reportPathSource: "explicit"`). Pass a one-off note for
this run with `--addendum "<text>"` (MCP `addendum`, max 4096 bytes); it is appended to the brief.
When you (the conductor) ran a contract's suites yourself, hand their logs to the evaluator with
`--conductor-evidence <log>` (repeatable; `--conductor-evidence-commit <sha>` for the commit they ran
at; MCP `conductorEvidence` / `conductorEvidenceCommit`) — not `--report`, which is the generator's
own claim and never lifts an assertion. The runner inlines them as conductor-produced evidence; the
ids the judge grades from them come back in `conductorEvidenceAssertionIds` and count as run, not
un-run. They never pass an unfinished harness test gate, a blocked exercise, or a verdict resting
wholly on them.

Images and other files a role must read live outside `.sparra/`: under `.sparra/` the walled roles
can read only `.sparra/briefs/` and `.sparra/contracts/`, so anything else there is refused.
To hand a role a text file it can't read (an earlier draft in `.sparra/drafts/`, a loop note), pass
it with `--extra-input <path>` (repeatable; MCP `extraInputs`): the runner inlines it as labelled
reference data (≤64 KiB each, ≤256 KiB total). A brief, contract or addendum that names an existing
`.sparra/` file the role can't read is refused before launch, naming the path — add it as an extra
input (or, for a re-critique, `priorCritiquePaths`). An evaluator can swap the existing-suite command
for one run with `--existing-test-command "<cmd>"` (`""` = none). Every result names the config it
used in `configPath`.

## Full-engine checkpoints

Run `sparra build --step=contract,round,commit,item`; at a pause, inspect
`.sparra/interactive/<run>/<item>/pause.md`, which is holdout-redacted, write the requested
`decision.json`, and rerun `sparra build`:

- `contract`: review/edit the proposed contract, then resume.
- `round`: choose exactly `continue`, `pivot`, `accept`, or `abandon`. A `continue` may edit
  `feedback.md`; accepting FAIL requires `reason`.
- `commit`: after pass, choose `commit` or `skip`; present only when `git.autoCommit` is enabled.
- `item`: choose `continue` for the next item or `stop` for a later build resume.

Never read holdout material to author feedback; resume rejects pasted holdout content.
