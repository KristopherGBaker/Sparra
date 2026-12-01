# conductors/

Building blocks for **conductor hosts**, the agent or service that drives Sparra's collaborative
loop (contract → generate → cross-model evaluate → decide) from the outside. This is distinct from a
**backend** (`src/sdk/backends/*`), which is a model that *plays a role*; a conductor is the host
that *orchestrates the roles*.

The loop is conducted from **Claude Code** or **Antigravity (`agy`)** via the `sparra-loop` skill
(the headless `sparra conduct` was removed 2026-11-28; `sparra build` is the autonomous engine).
Codex stays a fully supported role *backend*: any role can run on it, whoever conducts.
`conductors/` holds the host-agnostic core, the **Antigravity (`agy`) plugin generator + safety
hooks**, and the **HTTP bridge**, a remote transport over that core.

> **Removed 2026-11-27:** the programmatic loop that used to live here — `conductors/core/loop.ts`
> (`runBuildCycle`), `contract.ts` (`negotiateContract`/`runUnit`) and `scheduler.ts`
> (`runUnitsConcurrently`) — together with its two consumers, the HTTP bridge's full-unit `POST /unit`
> endpoint and the Pi `/sparra-loop` command. A strong host agent running `/sparra-loop` covers what
> they did. **Removed 2026-11-28:** `sparra conduct`, their last user, together with the cycle
> primitives it ran on and the bridge's `POST /conduct` + `POST /jobs/:id/decision`.
>
> **Removed 2026-11-28:** the Pi conductor host (`conductors/pi/`: the `sparra_role` Pi extension,
> its bundled `sparra-loop` skill and `runIsolatedRoleViaPiSdk`) and the Codex conductor host
> (`.codex-plugin/` and the Codex adapter of the `sparra-loop` skill). Sparra is conducted from
> Claude Code only. Codex as a role backend is unchanged.

## `conductors/core` — host-agnostic core

The parts that are identical no matter which host conducts:

| Module | Purpose |
| --- | --- |
| `summary.ts` | **The holdout wall, in code.** `toParentSummary(payload)` projects the canonical envelope to a `ParentSummary` via a type-checked ALLOWLIST (`PARENT_SAFE_FIELDS`). A compile-time guard rejects any holdout-bearing field in the allowlist; unknown/future envelope fields are dropped until consciously added. |
| `roleClient.ts` | `runRole(spec)` runs one role via `sparra … --json` and returns ONLY the redacted summary. `runRoleRaw` is a flagged escape hatch returning the full payload for code that stays inside the boundary. |
| `roleWorker.ts` | A spawnable process boundary (`tsx roleWorker.ts -- <sparra args>`) that prints only the summary — for MODEL-driven hosts where even the parent process must not parse the raw envelope. |
| `bounded.ts` | `mapBounded(items, worker, {concurrency})` — the generic bounded-concurrency pump: at most `concurrency` workers at once, excess QUEUED (never dropped), results in INPUT order, non-enumerable `peakConcurrency`. The one implementation behind `pool.ts`, exported for any other caller. |
| `pool.ts` | `runRolesConcurrently(jobs, {concurrency})` — bounded-concurrent isolated role-runs (via `mapBounded`). Returns summaries only (raw payloads never retained), preserves input order, exposes `peakConcurrency`. |

The canonical envelope type is **`src/roleEnvelope.ts`** (`RunRolePayload`) — the single runner↔conductor
contract emitted by both the MCP `run_role` tool and the `--json` CLI. The core imports it so its
projection stays in lockstep with what the runner actually emits.

### Two isolation modes

- **Program conductor** (e.g. the HTTP bridge): call `runRole` / `runRolesConcurrently` in-process.
  The raw payload is parsed and dropped before return, never reaching a model or a log.
- **Model-driven conductor** (a host agent's subagent): the child shells out to `roleWorker.ts`, so
  the raw envelope never enters the parent process at all.

Both rely on the SAME deterministic redaction (`toParentSummary`) — never on a model's compliance.

## Safety invariant

Never read `HOLDOUT.md`; pass only its path to the evaluator and consume only the redacted verdict
(`verdictPath`). The core enforces summary-only return structurally; a conductor built on it must not
re-introduce raw role output, full verdicts, or evaluator traces into its context.

## Tests

`conductors/core/*.test.ts` (vitest, in the `unit` project) — allowlist correctness incl. the
holdout guard, the process boundary via a stub `sparra`, the bounded pump and pool (peak==bound, no
cross-talk). No live model/network. `npm run typecheck && npm test` must stay green (`npm test`
includes every `conductors/**/*.test.ts`).

## `conductors/agy` — Antigravity (`agy`) conductor host

Generates a self-contained Antigravity (`agy`) plugin from the repo's single sources of truth
(`skills/sparra`, `skills/sparra-loop`, `agents/sparra-role.md`, `.claude-plugin/marketplace.json`),
wiring `sparra-run-mcp` with `timeoutSeconds: -1` via an MCP `roots/list` workspace launcher plus
`PreToolUse`/`PostToolUse` holdout-wall and live-run git guard hooks. Install with `make setup-agy`,
refresh with `make update-agy`, and validate with `make agy-check`. See
[`conductors/agy/README.md`](agy/README.md) and [`docs/role-runner.md`](../docs/role-runner.md#conducting-from-agy).

## `conductors/http` — the HTTP bridge (remote conductor host)

An HTTP transport over the same `conductors/core`: a `node:http` service (Tailscale-only bind, Bearer
token, path allowlist, holdout wall preserved over `/role`) so a remote agent can trigger `sparra`
phases and single role-runs on a machine it has no shell on (`POST /conduct` went with `sparra conduct`, removed 2026-11-28).
See [`conductors/http/README.md`](http/README.md) (setup/curl examples) and
[`docs/http-bridge.md`](../docs/http-bridge.md) (endpoint table, job model, mutation lock).

## Status

`conductors/core` and `conductors/http` are built and tested (`npm run typecheck` + `npx vitest run
conductors/`, and the full `npm test` suite).
