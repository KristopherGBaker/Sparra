# Sparra

[![CI](https://github.com/KristopherGBaker/Sparra/actions/workflows/ci.yml/badge.svg)](https://github.com/KristopherGBaker/Sparra/actions/workflows/ci.yml)

Sparra is an **adversarial build harness**. It builds software one work item at a time:

1. Agree on a checkable "done" **contract**.
2. A **generator** implements it.
3. An adversarial **evaluator** actually runs the result and grades it against the contract.

The builder and the judge can be different model families (Claude builds, Codex judges, or the
other way round). An optional **holdout** file holds checks only the evaluator sees, so the builder
can't teach to the test.

```mermaid
flowchart LR
    contract["Agree a<br>'done' contract"] --> generate[Generator<br>implements]
    generate --> exercise["Evaluator <b>runs</b><br>the artifact"]
    exercise --> grade{Grade}
    grade -->|pass| accept[Accept &<br>commit]
    grade -->|fail: feedback| generate
    grade -->|stuck| pivot[Pivot: start<br>fresh]
    pivot --> generate
```

It works on new and existing codebases. Everything lives on disk under `.sparra/`, so every run can
be inspected, diffed and resumed.

> **Status:** young, but already earning its keep on real projects and on Sparra itself. Inspired by the
> Anthropic workshop [Build Agents That Run for Hours](https://youtu.be/mR-WAvEPRwE).

## Install

From a clone of this repo:

```bash
npm install && npm link       # puts `sparra` and `sparra-run-mcp` on your PATH
npm i @openai/codex-sdk       # optional: only for Codex roles (also needs the `codex` CLI, logged in)
make setup-claude             # registers the run_role MCP tool and the plugin with Claude Code
```

`make help` lists the other targets: `setup-codex` and `setup-pi` for other hosts, and
`install-mods` for the optional Claude Code [mods](docs/mods.md) that back the loop's rules with code.

## Use it

There are three ways in, from most hands-on to fully unattended.

**1. Drive the loop from Claude Code (recommended).** Open Claude Code in your project and type
`/sparra-loop`. Your agent conducts: it writes the brief and contract and launches each role through
Sparra's runner. The runner enforces the holdout wall and returns only the redacted verdict. You
accept, iterate or pivot. → [docs/role-runner.md](docs/role-runner.md)

**2. Get a second opinion.** Grade any work-in-progress tree against a contract, with no setup:

```bash
sparra eval . --contract contract.md --backend codex --worktree
```

**3. Run it unattended.** Plan with Sparra, freeze the plan, then let the build loop work through
it item by item:

```bash
sparra init                      # detects a new vs existing project
sparra plan && sparra freeze     # collaborative plan, then your go/no-go
sparra build                     # the autonomous loop (--step pauses at each checkpoint)
sparra status                    # where am I, what's next
sparra resume                    # continue any phase from disk
```

`sparra help` lists everything else, including `reflect`, `trace`, `measure`, `finish`, `gc` and
`trust`. → [docs/phases.md](docs/phases.md)

## Key ideas

- **The evaluator runs your code.** It builds, launches and exercises the artifact (CLI, web, or the
  iOS Simulator with screenshots) and grades on evidence. → [build loop](docs/build-loop.md)
- **Cross-model judging.** Pick the backend and model per role. → [backends](docs/backends.md)
- **Holdout wall.** Evaluator-only checks are passed by path and redacted from everything the
  builder sees. → [role-runner](docs/role-runner.md#what-the-runner-enforces-the-holdout-wall)
- **Keeps the best round.** Each graded round is snapshotted, so a failed item ends with its best
  code, not its last. → [build loop](docs/build-loop.md#best-round-ratchet-buildroundsnapshots)
- **Safe by default.** Sparra uses per-item budgets and sandboxed permissions, and builds on a git
  worktree, never your main branch. A cloned repo's config runs no commands until you approve it
  with `sparra trust --yes`. → [configuration](docs/configuration.md#repo-content-trust-sparra-trust)
- **Fits your stack.** You can bring your own verify commands, exerciser (`exercise.mechanism:
  custom`), role skills, prompt overrides, and phase hooks. [iOS/macOS](docs/ios.md) is one worked
  example.
- **Learns.** `sparra reflect` reads traces and proposes prompt edits for you to approve.
  → [phases](docs/phases.md#self-improvement-outer-loop)

## Other hosts

- **Codex** can drive `/sparra-loop` too (experimental). Codex as a *backend*, building or judging
  roles, is fully supported. → [setup](docs/role-runner.md#codex-install-and-run)
- **Pi** has a conductor in [`conductors/pi`](conductors/README.md) (experimental, not yet published).
- **HTTP bridge:** trigger phases and role-runs on another Mac over Tailscale, with the same holdout
  wall. → [docs/http-bridge.md](docs/http-bridge.md)

## Docs

| | |
|---|---|
| [Phases](docs/phases.md) | orient, plan, prototype, freeze, build, reflect, and the other commands |
| [Build loop](docs/build-loop.md) | contracts, exercising, pivots, budgets, review, memory |
| [Role-runner](docs/role-runner.md) | `/sparra-loop`, MCP `run_role`, `sparra role run` / `eval`, the holdout wall |
| [Backends](docs/backends.md) | Claude and Codex, per-role models, OpenAI-compatible endpoints, skills |
| [Configuration](docs/configuration.md) | every setting and the `.sparra/` layout |
| [iOS / macOS](docs/ios.md) | Simulator builds, `xcodebuildmcp`, XcodeGen |
| [Mods](docs/mods.md) | optional Claude Code mods for `/sparra-loop` hosts |
| [HTTP bridge](docs/http-bridge.md) | remote phases and role-runs |
| [Jev judgments](docs/jev.md) | opt-in TypeSafe Jev seams and their evidence |

## Requirements

- **Node 20+.**
- At least one backend: an **Anthropic credential** (`ANTHROPIC_API_KEY` or a Claude Code login),
  or `@openai/codex-sdk` plus a logged-in **Codex CLI**.
- Optional: macOS, Xcode, `xcodebuildmcp` and `xcodegen` for iOS/macOS exercising; a
  `TYPESAFE_API_KEY` for the [Jev](docs/jev.md) judgments.

There's no build step: the bins run the TypeScript directly through `tsx`, so a `git pull` takes
effect immediately.

## License

[MIT](LICENSE) © Kristopher Baker
