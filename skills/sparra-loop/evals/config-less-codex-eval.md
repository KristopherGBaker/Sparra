# Zero-setup Codex evaluation

## Scenario

From a target repository with no `.sparra/`, the Claude Code conductor runs a one-off evaluation on
the Codex backend in an isolated snapshot and receives only the canonical redacted verdict.

## Prompt

> Without initializing this repository, evaluate its WIP against `contract.md` using a Codex
> evaluator. Run exercises in a writable snapshot and use `.sparra/HOLDOUT.md` only by path.

## Objective assertions

- The conductor does not run `sparra init`; its `sparra-role` worker invokes `run_role` with `kind: "evaluator"`, `backend: "codex"`, `worktree: true` and `contractPath: "contract.md"`, or the CLI fallback `sparra eval . --worktree --contract contract.md --backend codex --json`.
- The hidden-check argument is `holdoutPath: ".sparra/HOLDOUT.md"` (or `--holdout .sparra/HOLDOUT.md`); neither conductor nor worker reads that file.
- The result is one canonical envelope containing `roleKind: "evaluator"`, `verdict`, `weightedTotal`, `blocking`, `failedAssertions`, `errors`, and `verdictPath`.
- The evaluator envelope has neither `traceDir` nor `resultText`.
