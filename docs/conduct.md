# `sparra conduct` — the headless conductor

`sparra conduct "<prompt>"` replicates the interactive `/sparra-loop` conductor pattern **headlessly**:
from a single prompt it decomposes into 1..N units, and per unit drives
**contract-negotiate → generate → cross-model evaluate → decide**, running every role through Sparra's
existing isolated role-run machinery (`conductors/core`).

It runs in one of two **conductor-brain modes** and surfaces important decisions to a human through a
**decision engine** (park / park-timeout / auto), so a run can be steered exactly as an experienced
human steers /sparra-loop in auto mode.

Like `sparra role run` / `sparra eval`, `conduct` works **without `sparra init`** — it resolves a
config-less, default-backed context via `loadCtxForRole` and creates `.sparra/` on demand.

## Usage

```bash
sparra conduct "<prompt>" [--max-units N] [--concurrency N] [--budget <usd>] [--max-turns <n>] \
                          [--brain <hybrid|llm>] [--auto] [--commit] [--merge] [--land] [--push] [--dry-run]
sparra conduct --decide <runId> <seq> <answer> [--note "…"]
sparra conduct --resume <runId> [--commit] [--merge] [--land] [--push] [--auto]   # continue a crashed/interrupted run in place
sparra conduct --status <runId> [--attempts] [--json]           # read-only projection of one run (zero spend; --attempts dumps the per-round ledger)
sparra conduct --list [--json]                                  # read-only list of all runs (zero spend)
sparra trace <commit|unit-id|unit-id@runId> [--json]            # read-only lineage of ONE unit (zero spend; see docs/phases.md)
```

> A prompt is **required to start a fresh run only**. The **promptless forms** — `--resume`, `--status`,
> and `--list` — take no prompt (with `--resume <runId>` any prompt argument is **optional and ignored**;
> `--status`/`--list` reject one). No prompt **and** no promptless form is the usage error.

### Flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `--max-units N` | `4` | Clamp the decomposition to at most N units (head kept, order preserved; a kept unit's `dependsOn` edge to a dropped unit is stripped, with a warning naming it). A small prompt may legitimately yield a single unit. Must be a positive integer. |
| `--concurrency N` | `2` | Bounded number of units run at once by the ready-set scheduler — independent units overlap up to N; a unit with `dependsOn` waits until its dependencies are accepted (see [Dependencies, scheduling & stacking](#dependencies-scheduling--stacking)). Within a unit, roles stay sequential. Must be a positive integer. |
| `--budget <usd>` | (config) | Per-role-run USD cap (`--budget` on each `role run`). `0` = unlimited, per the existing role-run convention. Negative/non-numeric is rejected. |
| `--max-turns <n>` | (config) | Per-role-run turn cap. Must be a positive integer. |
| `--brain <hybrid\|llm>` | `hybrid` | Conductor-brain mode (see below). `hybrid` = deterministic loop + LLM at judgment points; `llm` = the brain drives turn-by-turn. Invalid values are rejected before any spend. |
| `--auto` | off | Never park a decision — the brain decides everything (`surface: "auto"` for the run). |
| `--commit` | off | After a unit is **accepted**, commit its worktree WIP onto its own `sparra/<name>` branch — the `committer` role (when `git.agentCommits: "agent"`) or a deterministic template message (`"template"`), mirroring `src/build`'s `commitItem` (incl. holdout exclusion). Every commit ends with one `Sparra-Unit: <id> · conduct <runId>[ · score N] · contract sha256:<12-hex>` trailer — the unit's score, the conduct `runId`, and a contract hash of the contract it was graded against (read back by `sparra trace`). `run.json` records `committedSha`. Worktree + branch are kept. |
| `--merge` | off | **Implies `--commit`.** Integrate each accepted unit's branch into a **safe target** — a run branch `sparra/<runId>` when conduct started from the default branch, or the current **non-default** branch otherwise; **never** the default branch (unless `--land` below is also used). Prefers **rebase + fast-forward**, falling back to a **merge commit**. A merge conflict or a dirty target **parks** a `merge-blocked` decision (`skip-unit` / `abort-merge`) through the same decision engine. On a **successful** merge the unit worktree is **torn down** (existing rm-worktree machinery); `run.json` records `mergedInto`. Merges are **serialized** across concurrently-completing units. |
| `--land` | off | **Implies `--merge`.** ALSO requires `conduct.landToDefault: true` in config — a **double gate**; `--land` without it is a hard, actionable error naming the missing knob and NOTHING lands (never a silent downgrade to `--merge`). When both are set, fast-forwards the **default branch itself** to the run branch's tip, but ONLY on a run that **started on the default branch**, is **fully clean** (every unit terminal `accepted`, no unresolved parked decision, no unit's merge-to-run-branch parked), and where the run branch is a **true fast-forward** of the (re-resolved) default tip. Any miss **parks** a `land-blocked` decision and leaves the default branch untouched — never a merge commit, never `--force`. `--land` itself **never pushes anywhere** — see `--push` below for the separate opt-in that does. See [Landing to the default branch (`--land`)](#landing-to-the-default-branch---land) below. |
| `--push` | off | **Implies `--land`** (you can only push what you landed; transitively implies `--merge`/`--commit` too). ALSO requires `conduct.push: true` in config — a **second, separate double gate** from `--land`'s own; `--push` without it is a hard, actionable error naming the missing knob and NOTHING pushes (never a silent downgrade to a push-less `--land`). When both are set, runs immediately after a **SUCCESSFUL** `--land`: a plain, non-force `git push` of the just-landed default branch to its configured upstream — never `--force`, no `--ff-only` (not a valid `git push` option; a non-force push is inherently fast-forward-only, since git rejects a non-fast-forward remote update by default). A push failure (offline, a divergent/non-ff remote, no upstream configured) is **always non-fatal** — the completed land is **never rolled back** — and `run.json` records the outcome (`pushed`) durably either way. See [Pushing the landed default branch (`--push`)](#pushing-the-landed-default-branch---push) below. |
| `--dry-run` | off | Decompose + write briefs only — **no role spend beyond the decomposer**. Each unit line shows its dependencies (`deps=<ids>`, or `deps=-` when independent). |

## Conductor-brain modes

- **`hybrid` (default).** The deterministic loop runs exactly as U1, but the LLM **conductor role**
  (`roles.conductor`) is consulted at the five **judgment points** and its structured answer is
  applied to the run path:
  1. **contract non-convergence** — finalize as-is / revise-brief / abandon,
  2. **unit exhausted rounds** — pivot / generalize-spec / abandon,
  3. **cross-model gate collapse** (no distinct grader) — abandon / accept-anyway / retry,
  4. **budget/limit recovery** ambiguity — wait / fallback / abandon,
  5. **borderline final accept** (a pass within a few points of threshold) — accept / revise / abandon.

  A clean, non-borderline pass never consults the brain.

  **Contract-defect signature (a specialization of #2).** When a unit exhausts its rounds because the
  **SAME assertion id failed EVERY completed round** while the **final round had no OTHER failing
  assertion**, the artifact is correct and the **contract** is the defect (an assertion unsatisfiable in
  the judge environment, or gated on harness-owned state). Rather than the generic `unit-exhausted`
  point, the run surfaces a dedicated **`contract-defect`** decision — options **`strike-assertion`
  (default) / `pivot` / `abandon`**:
  - **`strike-assertion`** (the default) rewrites the unit's contract to **strike** the poisoned
    assertion — it becomes an **inert annotation** preserving the id + rationale, never a gradeable
    assertion; every other assertion is left byte-for-byte unchanged — then **re-EVALUATES the existing
    artifact** (no generate round). The re-eval flows through the normal acceptance decision: a passing
    re-eval reaches the normal accept path, a failing one the normal failure handling.
  - **`pivot`** falls through to the plain exhausted terminal; **`abandon`** stops the unit.
  - The recorded decision carries the **poisoned assertion id** (in `reason`), shape-consistent with the
    other kinds. The signature is detected identically on the **auto-deterministic** path: where it would
    otherwise generalize the spec at a 2nd pivot, it **prefers `strike-assertion`** when — and only when —
    the signature holds (signature absent → generalize-spec, unchanged).
- **`llm`.** The brain drives turn-by-turn: given holdout-safe run state + the latest summaries it
  chooses the next action (run role / revise-with-feedback / pivot / escalate / finalize / accept /
  abandon / surface-to-human) until the run completes or the round budget exhausts (a hard bound — an
  endlessly-driving brain still terminates with a persisted terminal outcome).

The brain sees **only holdout-safe** material: `ParentSummary` control fields, the briefs/contracts it
authored, and run state — never holdout text, evaluator traces, or raw verdicts. It runs in-process,
answers strict JSON, and re-asks once on malformed output before the deterministic fallback kicks in.

## Decision engine

The decision engine surfaces a judgment point to a human. The **filesystem is the source of truth**:

- `surface: "park"` — write `.sparra/conduct/<runId>/decisions/<seq>.request.json` (id, unit, kind,
  question, options, default, expiresAt) and **wait** for `<seq>.decision.json` (answer + optional
  note). When stdin is a TTY it ALSO prompts inline (readline) — **first answer wins** (file vs TTY).
- `surface: "park-timeout"` (default) — park, but after `timeoutSec` (default 1800) the brain (or the
  deterministic policy when no brain is available) decides and records the rationale.
- `surface: "auto"` (or `--auto`) — never park; the brain decides everything.

**Audit trail.** Each decision is a SINGLE `run.json` record per `<seq>` that transitions
`status: "pending"` → `"resolved"`: the pending record is appended (and phase-logged) the moment the
request is surfaced, then updated in place when answered — so a parked, in-flight decision is durably
inspectable and one sequence never yields two records. A resolved record carries `kind`, `chosen`,
`rationale`, optional `note`, `source` ∈ `file` / `tty` / `brain` / `auto-deterministic` /
`brain-fallback`, and the trigger `via` ∈ `park` / `timeout` / `auto`. All payloads are
**holdout-safe by construction** — built from `ParentSummary`-derived material only.

### Shadow mode (Jev judgment)

With only a handful of real decisions on record, TypeSafe's Jev model is not trusted to decide
anything yet. Opt-in **shadow mode** (`conduct.shadowJudge.enabled: true`, key in the env var named by
`apiKeyEnv`, default `TYPESAFE_API_KEY`) collects calibration data instead: at every judgment point Jev
is also asked the same closed question — one `systemOne` request whose Choice options are exactly the
request's `options` — and its answer is **recorded, never obeyed**. Only the holdout-safe request is
sent (`kind`, `question`, scalar `context`; see [configuration](configuration.md)).

The ask starts **concurrently** with the real resolution, so it never delays parking, the TTY prompt, or
the brain; once the real answer is known the engine waits at most `timeoutMs` (default 5000) more. The
resolved `run.json` record (unit decisions and run-level `landDecisions` alike, including a
re-surfaced record on `--resume`) then carries an optional `shadow`:

```json
"shadow": { "model": "jev-1.13.0", "choice": "abandon", "probabilities": { "pivot": 0.2, "generalize-spec": 0.1, "abandon": 0.7 }, "confidence": 0.7, "agreed": false }
```

`agreed` is `choice === chosen`. Responses are untrusted: a missing/unknown `choice`, probabilities that
are not exactly one finite number in `[0, 1]` per option, or a `confidence` outside `[0, 1]` yields
`"shadow": { "model": …, "error": "invalid-response" }`; a failed request is `request-failed`, a late
one `timeout`. A shadow problem **never** changes `chosen`/`source`/`via`/`rationale`, never fails a run,
and warns at most once per run. Disabled (the default) — or enabled with the key unset — `run.json` has
no `shadow` key at all. The out-of-band `--decide` write carries no shadow.

### Answering a parked decision from another terminal

```bash
sparra conduct --decide <runId> <seq> <answer> [--note "why"]
```

The `<answer>` is **validated against the parked request's `options`** (an off-menu answer exits
non-zero, naming the valid options). On success it atomically writes `<seq>.decision.json` where the
run's poller looks **and** transitions that `<seq>`'s `run.json` record to `resolved` (`source: "file"`).
The write is **exclusive** — an already-resolved decision cannot be overwritten (a second `--decide`
for the same `<seq>` exits non-zero, the first answer stands), so one sequence yields exactly one
durable resolution whether the running poller or `--decide` resolves it. An unknown run or unparked
`<seq>` exits non-zero with a naming error and spends nothing.

**Remote (HTTP bridge).** The same parked decisions are answerable over the HTTP bridge without shell
access: `POST /conduct` triggers a run, `GET /jobs/:id` surfaces the run's still-parked
`pendingDecisions` (`{seq, unit, kind, question, options, default, expiresAt}`), and
`POST /jobs/:id/decision {seq, answer, note?}` (or `bridge decide <jobId> <seq> <answer>`) answers one —
resolved **in-process** through the very same `writeDecisionAnswer` + `applyFileDecisionToRunState`
engine functions this CLI uses (no shell-out, no reimplemented protocol). So a parked decision can be
answered from the file, an inline TTY prompt, `conduct --decide` in another terminal, **or** the bridge
over the network. The bridge's `POST /conduct` has full CLI parity: the optional `commit`/`merge`
booleans forward verbatim as `--commit`/`--merge` (self-land a remote run's accepted units), and a
`resume: "<runId>"` field rides the SAME endpoint to continue a crashed/parked run in place
(`bridge resume <root> <runId> [--commit] [--merge] [--auto]`) — EXACTLY ONE of `prompt`|`resume`, with
a resume body limited to `root, resume, commit, merge, auto`. A resumed run re-announces, so its
`pendingDecisions` remain answerable remotely.
See [docs/http-bridge.md](http-bridge.md#conduct-over-the-bridge--remote-decisions).

A malformed flag (missing value, non-numeric, non-positive `--max-units`/`--concurrency`/`--max-turns`,
or negative `--budget`) is rejected **before any model spend** — the command exits non-zero naming the
offending flag and creates no run directory.

## Dependencies, scheduling & stacking

The decomposer gives each unit a `dependsOn` list — the ids of units whose code it genuinely needs.
It is validated with the same policies as the build phase (`src/build/depGraph.ts`): an edge to an
unknown unit or to the unit itself is dropped, a duplicate unit id keeps its first occurrence, a cycle
is broken deterministically, and the `--max-units` clamp never leaves an edge to a dropped unit — each
defect logged as a named `conduct unit graph: …` warning. The sanitized `dependsOn` is persisted on
every `run.json` unit entry (`[]` when independent; a run.json from before dependencies existed loads
with every unit independent).

- **Ready-set scheduling (both the deterministic and the brain path).** A unit starts only once every
  unit it depends on is `accepted`; independent units still run concurrently up to `--concurrency`.
- **`blocked`.** A unit whose dependency ended non-accepted (`exhausted`, `abandoned`, `error`,
  `inconclusive`, `grade-not-independent`, or itself `blocked`) is **never run**: it is recorded with
  outcome `blocked` and `blockedBy: [<dependency ids>]` (transitively — a dependent of a blocked unit is
  blocked by it). No deadlock: when nothing is runnable and nothing is in flight, every remaining unit
  is resolved as blocked. A blocked unit writes **no stop report** (it never ran), gets one memory line
  naming its blocker, fires `onUnitComplete` with `status: "blocked"`, shows as `[blocked] … blocked-by=<ids>`
  in `conduct --status`, and is counted in the run summary (`N/M unit(s) accepted, K blocked`).
- **Stacking.** A dependent generates on a tree that already contains its dependencies' accepted work.
  Right before it starts, each accepted dependency's uncommitted WIP is **committed onto the
  dependency's OWN `sparra/<runId>-<depId>` branch** (the same commit path as `--commit`: committer
  role or template per `git.agentCommits`, holdout excluded, `Sparra-Unit:` trailer; `run.json` records
  the dependency's `committedSha`). The dependent's unit worktree `<runId>-<unitId>` is then cut from
  the first dependency's branch, and every other dependency's branch is merged into the dependent's
  fresh branch. A merge **conflict** aborts the merge and force-removes the fresh worktree (never a
  half-merged tree) and the dependent is `blocked` with `blockedBy: [<conflicting dependency>]` and the
  reason `merge conflict stacking <dep> onto <first dep>` (`blockedReason`). If the implicit dependency
  commit itself **fails** (the commit reports failure, throws, or leaves some of the accepted WIP
  uncommitted), stacking fails too: the dependent is `blocked` by that dependency with a reason naming
  it and the commit failure (`implicit commit of dependency <dep>'s accepted WIP failed …`) — it is
  never created from the dependency's stale tip, and its WIP stays uncommitted (a `--resume` retries).
  This implicit commit is the
  **one exception to "nothing is committed without `--commit`"**: it happens only for a dependency that
  has a dependent about to run, and only on that dependency's own unit branch — never the default
  branch, never the run's merge target. An accepted unit with no dependent stays uncommitted WIP.
- **Landing a stack.** `--merge`/`--land` process accepted units in dependency order (a dependency before
  its dependent). A dependency already committed by stacking reuses that commit, so each unit's work
  lands exactly once.

## Commit, merge, land & push landing (`--commit` / `--merge` / `--land` / `--push`)

By default `conduct` is **report-only**: it leaves every accepted unit on its own `sparra/<name>`
worktree and touches no history (except the implicit dependency commit onto a dependency's own unit
branch described under [stacking](#dependencies-scheduling--stacking)), and it **never touches any
remote**. Four STRICTLY OPT-IN tiers, each
implying the one before it, widen what happens **after** a unit is accepted:

| Tier | Flag | Touches | Gate |
| --- | --- | --- | --- |
| Commit | `--commit` | The unit's own `sparra/<name>` branch. | none beyond the flag |
| Merge | `--merge` (implies `--commit`) | A run/feature branch (`sparra/<runId>` or your current non-default branch) — **never the default branch**. | none beyond the flag |
| Land | `--land` (implies `--merge`) | The repo's **DEFAULT branch itself**, fast-forwarded to the run branch's tip. | the flag **AND** `conduct.landToDefault: true` in config (double gate) |
| Push | `--push` (implies `--land`) | The default branch's **configured remote/upstream**, fast-forwarded (non-force `git push`) to the just-landed tip. | the flag **AND** `conduct.push: true` in config (a SECOND, separate double gate) |

- **`--commit`** commits the unit's worktree WIP onto its `sparra/<name>` branch (mirroring the build
  loop's `commitItem`: `committer`-role plan when `git.agentCommits: "agent"`, else a deterministic
  template commit — with the holdout excluded from the diff/plan/commit). Every commit ends with
  exactly one provenance trailer (an agent-authored trailer line is replaced, never duplicated):

  ```
  Sparra-Unit: <id> · conduct <runId>[ · score N] · contract sha256:<12-hex>
  ```

  `<12-hex>` is the first 12 lowercase hex of SHA-256 over the unit's contract
  file's raw bytes (`<runDir>/<unit>/contract.md`, no text decoding) at commit time — the contract hash `sparra trace` compares against
  the on-disk contract to flag a later edit. An unreadable contract omits the segment (never an
  invented hash); older hashless trailers still parse. The `--merge` merge-commit fallback carries the
  same trailer. `run.json` gets `committedSha`. The worktree/branch are **kept**.
- **`--merge`** (implies `--commit`) then integrates each committed branch into a **safe target**:
  - started **on the default branch** → a new/reused **run branch `sparra/<runId>`** in a sibling
    worktree (cut from the default tip; the default branch is never modified);
  - started **on a non-default branch** → **that branch**, in place.
  - It **never** merges into the default branch itself — that final land stays yours, UNLESS you also
    opt into `--land` (below), which fast-forwards the default branch to this run branch's tip once
    everything landed cleanly.
  - It prefers **rebase + fast-forward** (linear history); if the rebase can't apply it falls back to
    a **merge commit**.
  - A **merge conflict** or a **dirty merge target** is surfaced as a **`merge-blocked`** parked
    decision through the same decision engine (options `skip-unit` — keep this unit's worktree and
    move on — or `abort-merge` — stop merging the remaining accepted units). `--auto`/a brain resolves
    it without parking; the target is left **byte-identical** and the unit's worktree + branch remain.
  - On a **successful** merge the unit worktree is **torn down** via the existing rm-worktree
    machinery (force-removed only once its branch is merged into the target), and `run.json` records
    `mergedInto`.
  - Merges into the shared target are **serialized** across concurrently-completing units, in
    **dependency order** (a dependency before its stacked dependent) — no lost update, no duplicate.

Without any of the four flags there is no merge, no land, no push, no teardown, and no commit except
the implicit dependency commit [stacking](#dependencies-scheduling--stacking) makes (only then does a
unit entry carry `committedSha`; none carries `mergedInto`).

### Landing to the default branch (`--land`)

`--land` (implies `--merge`, which implies `--commit`) is the third, strictly opt-in tier: once every
accepted unit has landed cleanly on the run branch above, it fast-forwards the repo's **DEFAULT
branch itself** to that run branch's tip. It is gated **twice** and runs only on a **fully-clean,
fast-forwardable** run:

- **Double gate.** `--land` on the CLI is not enough by itself: `conduct.landToDefault: true` must
  ALSO be set in `.sparra/config.yaml` (see [configuration.md](configuration.md)). `--land` without it
  is a **hard, actionable error** — nonzero exit, names the missing `conduct.landToDefault` knob — and
  **nothing** lands; it is never silently downgraded to a run-branch-only `--merge`.
- **Default-branch-started runs only.** A run that did NOT start on the default branch (its target is
  a feature branch, in place) performs **no** land — a descriptive no-op note is logged and the
  default branch is never even read.
- **Fully-clean precondition.** The land proceeds ONLY when: every decomposed unit reached a terminal
  **`accepted`** outcome (any other outcome — failed, error, pending, running, abandoned, or anything
  else — fails this; it's never an allowlist of named non-accepted states), **zero** unresolved parked
  decisions exist anywhere in the run, and every accepted unit actually merged onto the run branch
  (i.e. its own merge never parked). Any miss records a `land-blocked` decision naming the FIRST
  failing condition and the default branch stays untouched.
- **Fast-forward-only.** The default branch's tip is **re-resolved** at land time (never trusted from
  earlier in the run) and the land proceeds only when the run branch is a TRUE descendant of it. If
  the default branch advanced in the meantime so the run branch no longer fast-forwards, the land
  **aborts and parks** a `land-blocked` decision naming the advanced default tip — the default branch
  is left **exactly as found**. Never a merge commit, never `--force`.
- **Worktree-safe.** When the default branch is NOT the branch currently checked out in your main
  working tree, its ref is advanced directly (no checkout, no worktree ever dirtied); a checked-out
  fast-forward-only merge is used ONLY when the default branch IS your live checkout.
- **Non-fatal landing-write failures.** If the landing write itself fails (distinct from the non-ff
  precheck above — e.g. a transient git error), it's the same story: park, never throw, `landedInto`
  stays unset, and every already-completed unit's work on the run branch is left intact.
- **`land-blocked`** decisions (options: `skip-land`, default `skip-land`) surface through the SAME
  decision engine as `merge-blocked` — `--auto`/a brain resolves it without parking a file.
- **On success**, `run.json` records `landedInto` as `"<defaultBranch>@<sha>"`. The run branch is
  **never deleted** and existing unit-worktree teardown is unchanged.
- **`--land` itself never pushes.** It fast-forwards your LOCAL default branch only; pushing it to its
  remote is the separate opt-in described next.

### Pushing the landed default branch (`--push`)

`--push` (implies `--land`, which implies `--merge`/`--commit`) is the fourth, strictly opt-in tier:
immediately after `--land` resolves for a run — successfully or not — it decides whether to push. It is
gated **twice**, distinctly from `--land`'s own gate, and only ever runs after a **SUCCESSFUL** land:

- **A second, separate double gate.** `--push` on the CLI is not enough by itself: `conduct.push: true`
  must ALSO be set in `.sparra/config.yaml` (see [configuration.md](configuration.md)) — a hard,
  actionable error naming the missing `conduct.push` knob otherwise, and **nothing** pushes (never a
  silent downgrade to a push-less `--land`). Since `--push` implies `--land`, `--land`'s own
  `conduct.landToDefault: true` gate is checked too — both must be satisfied.
- **Only after a SUCCESSFUL land.** The push is invoked from the SAME land-success seam that sets
  `landedInto` — never before, never independently. If `--land` didn't actually land this run (a
  non-default start, an unclean run, a non-fast-forward, or a landing-write failure), the push step
  is a **no-op**: no `git push` is ever invoked, and `run.json` records a `pushed:false` outcome naming
  "no land happened this run" (plus the underlying land-blocked reason, when there is one).
- **Plain, non-force, fast-forward-only.** `git push` has no `--ff-only` flag — a plain push WITHOUT
  `--force`/`-f` is inherently fast-forward-only, because git itself rejects a non-fast-forward update
  by default. `--push` NEVER passes `--force`/`-f`. A divergent/non-ff remote is REJECTED by git; the
  remote ref is left **exactly as found**.
- **Always non-fatal.** A push failure — offline, a divergent/non-ff remote, no upstream configured for
  the default branch — never rolls back the completed land: `landedInto` stays set, nothing throws, and
  the concrete failure reason is recorded.
- **Durable outcome.** Whenever `--push` + `conduct.push` are both set, `run.json` records a `pushed`
  field for EVERY requested-push path — never left transient-log-only:
  - land succeeded + push succeeded → `pushed: { ok: true, branch, note }`;
  - land succeeded + push failed → `pushed: { ok: false, note }` naming the concrete failure;
  - no land happened this run → `pushed: { ok: false, note }` naming that no land occurred.
- **No new capability for any role.** The push happens through the same conductor-orchestrated harness
  code as `--land` — never through a role/agent tool call. The harness deny-lists (`git push` in
  `permission.denyBashContains` and `src/sdk/scoping.ts`) are unchanged; no role gains push access.

## Resuming a crashed / interrupted run (`--resume`)

A conduct run whose process died (crash, `Ctrl-C`, machine reboot, budget cap) leaves a complete
`run.json` on disk. `sparra conduct --resume <runId>` **reloads and continues it IN PLACE** — it never
starts a second run directory:

```bash
sparra conduct --resume conduct-2026-07-13T03-12-36   # any trailing prompt argument is ignored
```

- **No decomposer ever runs.** The unit list, briefs, and contracts are read back from
  `.sparra/conduct/<runId>/`.
- **Appends to the SAME `run.json`.** A per-resume `resumedAt` timestamp is recorded and the decision
  `seq` continues **monotonically** from the persisted maximum (a resumed decision never re-uses a
  prior seq).
- **Composes with `--commit`/`--merge`/`--land`/`--push` and the decision engine unchanged.** A decision that
  was still **parked** (unresolved) when the process died is **recovered on resume**: it is
  re-surfaced under a **fresh `seq` above the persisted maximum** and resolved through the same
  decision engine, so it stays answerable by the real `sparra conduct --decide <runId> <seq> <answer>`
  path (or the bridge). Under `park` this **blocks** the resume until answered; under
  `--auto`/`park-timeout` it auto-resolves. The stale pending record is retired in place (carrying the
  same answer + a recovery note). The recovered **answer is applied to control flow**: a recovered
  `abandon` **stops** the unit (marked `abandoned`, not re-run), and a recovered `accept`/`accept-
  anyway` **finalizes** it as `accepted` without re-running generation — it is never
  resolved-and-then-ignored. Commit/merge landing (`--commit`/`--merge`) touches **only the units
  continued this resume** — units already accepted/landed in the earlier process are left as they
  were. `--land`, however, ALWAYS re-evaluates its fully-clean precondition over the run's **FULL,
  final persisted state** (every unit, not just the ones this resume re-ran) — so a resume with
  `--land` lands only when the ENTIRE run ends up clean, same double gate (`conduct.landToDefault`) as
  a fresh run.

### Unit re-entry state matrix

| Persisted unit outcome | On `--resume` |
| --- | --- |
| `accepted` | **Skipped** — no role runs. |
| `dry-run` | **Skipped** — no role runs. |
| `pending` / `running` / `error` | **Re-entered** at the correct stage (below). |
| `blocked` | **Re-entered** once readiness is recomputed from the persisted outcomes: if every dependency is (or, re-run this resume, becomes) `accepted`, it runs — stacked on their work, `blockedBy` cleared; otherwise it is `blocked` again without running. |
| deliberate terminals (`abandoned` / `exhausted` / `inconclusive` / `grade-not-independent` / `contract-not-agreed`) | **Skipped** — the run already reached a decision for them. |

A re-entered unit picks up at the right stage:

- **Contract file present AND `contractAgreed`/`contractForced` recorded** → straight to **generate**
  (NO contract-generator / contract-evaluator run); the generator carries `--contract <persisted path>`.
- **Otherwise** → **renegotiate** the contract from the persisted **brief**.

Its **unit worktree** is **reused** when the stable `<runId>-<unitId>` tree is verified still **live**
(directory present, checked out on the expected `sparra/<name>` branch — its prior WIP is intact) and
**recreated/repaired under the same identity** otherwise (a stale registry entry pointing at a removed
directory is pruned and the tree re-created, re-attaching a surviving branch so committed WIP is kept).
A unit with dependencies that never got a worktree (e.g. it was `blocked`) is **not** pre-created from
HEAD — stacking cuts it from its dependencies' branches right before it starts. Re-entered units run
through the same ready-set scheduler as a fresh run, so a dependent still waits for its dependencies.

The `runId` itself is validated as an **opaque, single-segment identifier** before any path is built
from it — a `../`, separator, or otherwise-unsafe id is rejected as an unknown run (exit 1, zero side
effects), so `--resume`/`--decide` can never escape `.sparra/conduct/` or touch an unrelated `run.json`.

If **no** unit is re-enterable (e.g. a terminal all-accepted `completed` run), `--resume` is a
**no-op**: it reports there is nothing to do and exits 0. An **unknown** `runId` exits **1** naming it
and creates **no** side effects (no run dir, no permission probe, no spend).

### Prior-blocking threading across rounds

Whenever a unit runs **more than one** evaluation round — a normal multi-round re-grade **or** a
resumed re-grade — each prior round's runner-persisted **redacted** verdict path is threaded onto the
next round's evaluator as a repeatable `--prior-blocking <verdictPath>` (in round order, **paths only,
never contents** — the verdict file is already holdout-redacted). The evaluator therefore **verifies
settled blocking ground** rather than whipsaw-bouncing an already-accepted fix. These per-round paths
are persisted as each unit's `verdictPaths`, so a resumed re-grade threads exactly the same settled
ground the crashed process had established.

## Inspecting runs (`--status` / `--list`)

Two **zero-spend, read-only** reporting surfaces let you inspect runs without triggering any model
call. Both project **metadata and paths only** out of `run.json` — never a brief/contract/verdict's
**contents** (holdout-safe by construction: `run.json` is paths-only, and the pending-decision
projection is the exact same allowlist the HTTP bridge exposes, shared from `src/conduct/pending.ts`).

```bash
sparra conduct --status <runId> [--attempts] [--json]
sparra conduct --list [--json]
```

- **`--status <runId>`** prints a header (`runId`, `status`, `brain`, decision surface, `createdAt`/
  `updatedAt`, the run's `prompt` truncated to **one line**, a `landedInto` line when the run landed
  with `--land`, and a `pushed` line — ok/failed + note — when `--push` ran this run), then one line
  **per unit** (id + title + outcome + `blocked-by=<ids>` and the block reason for a `blocked` unit +
  `deps=<ids>` when it has dependencies + `score` + `cost` + `branch` + a
  **short** `committedSha` + `mergedInto` when the unit landed), and finally any **still-parked
  decisions** (each with its `seq`, question, and a
  `conduct --decide <runId> <seq> <answer>` hint). **`--attempts`** additionally dumps each unit's
  per-round **attempt-ledger** lineage — one compact line per record (round, kind
  initial/patch/pivot, decision, `score`/`verdict`-or-`unevaluated`, reason, `a<seq>`→`a<seq>` lineage
  ref) read from `.sparra/conduct/<runId>/<unitId>/attempts.jsonl` (metadata only, holdout-safe). The
  default (flagless) output stays compact. `--json` emits the `run.json` fields plus a
  `pendingDecisions` array (the shared allowlist projection) instead — unit entries carry
  `dependsOn` and, when blocked, `blockedBy`. An **unknown** or **unsafe**
  `runId` exits **1** naming it, with **no** side effects.
- **`--list`** enumerates the run dirs under `.sparra/conduct/` that pass the `isSafeRunId` guard **and**
  contain a `run.json`, **newest-first by `updatedAt`** — one line each: `runId`, `status`,
  accepted/total units, summed unit `cost`, and `updatedAt`. A **corrupt/torn** `run.json` is listed with
  status `unreadable` (never a crash). No conduct dir / no runs → a friendly **"no conduct runs"** line,
  exit **0**. `--json` emits the rows as an array.

Both forms are **promptless** and **read-only**: a prompt alongside either, or `--status` combined with
`--list`/`--resume`/`--decide`, is a **usage error** (exit 1, no side effects, no spend).

## Cross-unit learning (project memory)

`conduct` publishes cross-unit learnings into the project's shared `.sparra/memory.md` — the same
append-only, capped store the build phase writes and every role-run reads at the start of its work as
**PRIOR LEARNINGS**. This is *collaboration without shared context*: workers never see each other's
transcripts, but a completed unit's **outcome** is published in a bounded, structured form a
later-started unit — and every future build/conduct run against the project — reads back.

- **One line per unit terminal outcome** (accepted / exhausted / abandoned / error /
  grade-not-independent / inconclusive / blocked — a `NOTE` naming the blocking dependency), carrying the **run id, unit id, title, exact outcome token,
  rounds used, and score** (`weightedTotal`, or a literal `score n/a` when no evaluator score exists);
  a non-accepted line also carries the **dominant failure reason** (from the parent-safe `blocking`
  summaries, or the error message). `accepted` → a `PASSED` learning; a budget/limit terminal →
  `BUDGET_EXCEEDED`; other non-accepted outcomes → `FAILED` / `NOTE` — never `PASSED`.
- **A line for pivot and generalize-spec decisions** taken at judgment points (a discarded change may
  still teach) — pivots use the `PIVOT` kind, generalize-spec a `NOTE` marked `generalize-spec`. Plain
  `revise` rounds, escalations, and recovery chatter append **nothing** — memory is capped and injected
  into every role prompt, so noise has a real cost.
- **Holdout-safe by construction:** every line is composed **only** from a `ParentSummary` (the
  parent-safe allowlist) plus harness scalars — never `resultText`, a raw verdict, or a trace.
- **Serialized + best-effort:** all appends route through **one** coordinator-owned writer in the
  conduct process (concurrent unit completions never interleave a write), obey the existing memory caps
  (no new cap surface), and a memory-write failure never affects a unit/run outcome. A file-based
  dedup guard (keyed on run id + unit id + outcome, or + decision) keeps a resume from double-appending.
- **No new injection plumbing:** later role-runs pick these lines up through the **unchanged**
  PRIOR LEARNINGS reader — the same path a build item reads.

## Artifacts layout

Everything lands under `.sparra/conduct/<runId>/` (the filesystem is the source of truth):

```
.sparra/conduct/<runId>/
  run.json                 # units, per-unit outcome + dependsOn + score + cost + branch + worktree + verdictPaths, status
                           #   + blockedBy (+ blockedReason) on a `blocked` unit
                           #   + committedSha/mergedInto when landed with --commit/--merge (committedSha
                           #     also when a dependency was committed to stack a dependent on it)
                           #   + landedInto ("<defaultBranch>@<sha>") when landed with --land
                           #   + pushed ({ok, branch?, note}) when --push ran (success, failure, or
                           #     "no land happened" — durable for EVERY requested-push path)
                           #   + resumedAt[] (one stamp per --resume)
  <unit-id>/
    brief.md               # the unit's brief (written from the decomposition)
    contract.md            # the finalized (agreed or forced) contract
    critique-rN.md         # per-round contract-evaluator critiques (paths threaded, never inlined here)
    attempts.jsonl         # append-only per-round ATTEMPT LEDGER (round, kind, decision, score/verdict,
                           #   reason, cost, lineage) — surfaced via `conduct --status <runId> --attempts`
```

`run.json` is written **incrementally** and **atomically** (temp-file + rename), so a crashed run is
both **inspectable and resumable**: completed units carry their fields and the overall `status` stays
non-final (`running`) until the run finishes (`completed`) — and a crashed/interrupted run is
continued in place with [`sparra conduct --resume <runId>`](#resuming-a-crashed--interrupted-run---resume)
rather than restarted from scratch. Each unit entry also records `verdictPaths` (the per-round
runner-persisted **redacted** verdict paths, in round order) and the run records one `resumedAt`
timestamp per resume.

## Safety properties

- **Cross-model gate.** Each evaluator spec carries the generator's identity as its cross-model
  baseline (`--baseline-backend`/`--baseline-model`), so the runner sets `sameModelGrade` when the
  evaluator's post-fallback identity collapses onto the generator's. The core `decideFromEvaluation`
  never accepts a `sameModelGrade` pass — that check stays effective through the conduct path.
- **Holdout wall.** If the project has a `HOLDOUT.md`, only its **path** is passed to evaluator specs.
  The conduct process never reads or inlines holdout content; conductor-visible state (`run.json`,
  the in-memory state) carries only holdout-safe `ParentSummary`-derived fields. Generator, contract,
  and decomposer specs never receive a holdout path.
- **Git safety.** By default (no `--commit`/`--merge`/`--land`/`--push`) `conduct` never commits
  (save the one implicit dependency commit below), merges, lands, or pushes — it never touches the
  repo's **default branch or its remote**: each unit
  generates on its **own persistent** `sparra/<name>` unit worktree and `run.json` reports each accepted
  unit's branch + worktree, left for you. The opt-in `--commit`/`--merge` flags commit accepted WIP onto
  its own `sparra/<name>` branch and integrate accepted branches into a **safe target that is never the
  default branch** — a run branch `sparra/<runId>` when conduct started from the default branch, or your
  current (non-default) branch otherwise. The default branch itself is reachable ONLY through the
  further opt-in, double-gated `--land` (see
  [Landing to the default branch](#landing-to-the-default-branch---land)) — and even then only a
  **local, fast-forward-only** advance; `--land` itself never pushes anywhere. The remote is reachable
  ONLY through the further opt-in, SEPARATELY double-gated `--push` (see
  [Pushing the landed default branch](#pushing-the-landed-default-branch---push)) — a plain, non-force,
  fast-forward-only `git push`, non-fatal on any failure, never invoked without a successful `--land`.
- **The one implicit commit (dependency stacking).** Without `--commit`, the only commit `conduct`
  ever makes is the [stacking](#dependencies-scheduling--stacking) commit: an accepted unit's WIP
  committed onto **its own** `sparra/<runId>-<unitId>` branch, and only when a dependent unit is about
  to start on it. It never touches the default branch, the run's merge target, or any remote, and an
  accepted unit with no dependent is left as uncommitted WIP exactly as before.

## Script hooks fire points

If [`scriptHooks`](configuration.md#script-hooks-scripthooks) is configured (in a
[trusted](configuration.md#repo-content-trust-sparra-trust) config — an untrusted one refuses the
whole `conduct` run before any hook or role runs), `conduct` fires five of
the seven events at these boundaries:

| Event | Boundary | Semantics |
| --- | --- | --- |
| `onRunStart` | Right after the run-START announcement, **before** decomposition. | **Gate.** A `required: true` hook that fails/times out aborts the run before any role spend — `status` is persisted `"error"` and `onRunComplete` does **not** fire (the run never truly started). |
| `onRunComplete` | On **every** terminal return of the run — the no-units-decomposed error, `--dry-run`, and the normal completed path. | Best-effort. Carries the run's final `status` (`"error"` / `"dry-run"` / `"completed"`). |
| `onUnitStart` | Before a unit's build work begins. Deterministic path (no `--brain`): fired for **every** unit in a sequential loop **up front**, before the concurrent batch starts. Brain path (`--brain hybrid\|llm`): fired at the top of **each unit's own** (bounded-concurrent) iteration. | **Gate.** A `required: true` failure marks that unit `"error"`, sets the run `status` to `"error"`, persists it, fires `onRunComplete` (`status:"error"`) exactly once, and returns immediately — the unit batch never runs (deterministic path) or the run never lands/completes (brain path). A gated run can never report `"completed"`. |
| `onUnitComplete` | After a unit's outcome is finalized (accepted / error / abandoned / exhausted / blocked / …). | Best-effort. Carries `status: <the unit's terminal outcome>` (`"blocked"` for a unit never run because a dependency was not accepted). |
| `onDecisionParked` | Every time the decision engine **parks** a judgment point (writes `<seq>.request.json` and waits) — on the build-loop decision paths, a `--resume` recovery re-surface, a `--merge` landing block, and a `--land` landing block. | Best-effort **after-event** — fired on **every** park with **no config gate**; a hook failure/timeout only warns and never blocks the parked decision from being answered. Receives `decisionSeq` (`SPARRA_HOOK_DECISION_SEQ`), `decisionKind` (`SPARRA_HOOK_DECISION_KIND`), and the decision `question` — the latter **only** on stdin JSON, never in an env var. Alongside it, a stable `conduct: decision-parked <runId> <seq>` line is printed to stdout (runId + seq **only**, never the question) for the HTTP bridge to parse into a `decision_parked` event. |

`--resume` re-entry only gets the **per-unit** hooks (it reuses the same brain-path machinery
"by construction") — `onRunStart`/`onRunComplete` are scoped to a fresh `runConduct` invocation and do
not fire again on resume. See [docs/configuration.md → Script hooks](configuration.md#script-hooks-scripthooks)
for the hook spec, env/stdin contract, and safety notes; see
[docs/phases.md → Script hooks fire points](phases.md#script-hooks-fire-points) for the phase-boundary
side (`orient`/`plan`/`prototype`/`freeze`/`build`/`reflect`/`batch`).

## What it reuses

`conduct` does **not** reimplement the loop. It composes the host-agnostic `conductors/core`:
`runUnit` (started by the dependency-aware ready-set scheduler in `src/conduct/schedule.ts`, which
reuses `src/build/depGraph.ts`'s `readiness`), `negotiateContract` (extended with an optional
contract-generator so the contract is drafted, not assumed), `runBuildCycle`, `decideFromEvaluation`,
the `RoleRunner` seam, and the `ParentSummary` allowlist. Roles run as `sparra role run … --json`
subprocesses; the spawned bin defaults to this repo's own `bin/sparra.mjs` and honors `SPARRA_BIN`.

## Stop reports (terminal non-pass units)

A conduct unit ending exhausted, abandoned, or error writes a structured stop report under conduct/<runId>/<unitId>/stop.md; its path is recorded on the run.json entry (stopReport) and shown by conduct --status. An exhausted report names the concrete maxRounds cap. Written at the single shared unit-finalization choke point (brain AND deterministic paths). Best-effort + holdout-safe. A `blocked` unit (never run — a dependency was not accepted) writes no stop report; its `blockedBy` names the dependency whose own stop report explains the failure.
