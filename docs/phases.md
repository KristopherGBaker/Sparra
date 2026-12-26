# Phases

Sparra's flow mirrors how real software gets built: plan together → optionally de-risk → build once you're satisfied. Each phase is a CLI command; everything reads from and writes to disk, so any phase is resumable.

The **build** step runs two ways: hand it off to the autonomous loop (`sparra build`, this page), or drive it yourself from a Claude Code or Antigravity (`agy`) session via the [role-runner](role-runner.md) (the `/sparra-loop` skill) — the same adversarial rigor with your hand on the wheel (backed by the optional [Claude Code mods or agy safety hooks](mods.md)). (The headless `sparra conduct` was removed 2026-11-28; `sparra conduct …` exits 1 naming both.) The plan/freeze/reflect phases below are shared by both.

```
init → [orient] → plan ⇄ prototype → freeze → build → reflect
```

The **only** edge that advances toward building is the human-run `freeze`. Nothing auto-advances.

**Approving a repo's config — `sparra trust [--yes|--revoke]`** (`src/phases/trust.ts`). A
`.sparra/config.yaml` that sets a command-bearing field (`scriptHooks`, `build.verifyCommands`,
`build.env`, `format.command`, `measure.command`, `exercise.existingTestCommand`,
`exercise.web.startCommand`, `exercise.ios.simulatorEnv`) is refused by every phase, `role run`, `eval`, `measure` and
the MCP tools until its sha256 is in your user trust store. `sparra trust` alone is a dry run: it
prints those fields with their values, the hash, and the trust status, and writes nothing. `--yes`
records the hash, `--revoke` removes it; any edit to a command-bearing value needs re-trust.
`sparra init` trusts only a config it writes itself — never a cloned one. `status`, `trace`, the
`gc`/`worktree prune` dry runs, `trust` and `--help` work on an
untrusted config. See [configuration → Repo-content trust](configuration.md#repo-content-trust-sparra-trust).

**Tracing any output back — `sparra trace <target> [--json]`.** A zero-spend, read-only lineage join
for ONE build item or loop unit (`src/lineage.ts`). `<target>` is a commit-ish (resolved via git; its
`Sparra-Item` trailer names the build item, a `Sparra-Unit: <unit> · loop <loopId>` trailer the loop
unit), a build item id, or a loop unit id. Qualify it as `<id>@<runId>` / `<unit>@<loopId>` when the id
is reused across build runs or loops: an ambiguous id exits 1 listing every candidate
(`<id>@<runId> (build item)`, `<unit>@<loopId> (loop unit)`). An
old commit carrying a `Sparra-Unit: … · conduct <run>` trailer (from the removed `sparra conduct`) still
traces: the commit plus the trailer's id/run/score, with every conduct-run piece listed as `missing`
(`.sparra/conduct/` is never read).

A **loop unit** (a `/sparra-loop` conductor's unit) joins from its loop's runner-written
`.sparra/loop/<loopId>/ledger.jsonl` (see [role-runner → loop ledger](role-runner.md#loop-ledger)):
each role-run (role, backend/model, session, ok, cost, verdict/critique/out path, pass/score), the
total cost, the newest recorded contract path + its on-disk hash vs the trailer's, the
`.sparra/loop/<loopId>/PLAN.md` path, the ledger's session ids, and the commits carrying the trailer.
Title, brief, outcome and stop report are listed under `missing` (they live in the plan, which trace
does not read).

For a build item it reports kind, run, title, plan/brief reference,
the contract path + its on-disk hash vs the `contract sha256:<12-hex>` recorded in the commit trailer
(`match`/`mismatch`/`unknown`), the per-round attempt-ledger lineage (round, kind, decision, score,
verdict, verdict path, cost), outcome, total cost, stop report path, provably-attributed session ids
(+backend), and every commit carrying its trailer. Pieces that can't be proven to belong to the
requested run (e.g. an older build run's cycle-global title/contract/state, or contract-role sessions
that run at the repo root) are `null` and listed under `missing` — never borrowed or invented. Paths and
metadata only: never verdict/contract/brief/trace/holdout bodies. `--json` emits one object; works
without `sparra init`.

**Loop commit trailers — `sparra loop trailer <loop-id> <unit-id> [--contract <path>]`**
(`src/phases/loop.ts`). A `sparra build` commit gets its `Sparra-Item` trailer from the harness; a
`/sparra-loop` conductor commits by hand, so this zero-spend command prints the one line it appends
to a unit's commit message: `Sparra-Unit: <unit-id> · loop <loop-id>[ · contract sha256:<12-hex>]`.
The hash is of `--contract`'s bytes, else of the newest contract path the loop ledger recorded for
the unit; with neither, the segment is omitted. Both ids must be safe ids (an unsafe one exits 1 with
nothing on stdout). It never runs git, never commits and never launches a model.

---

## Phase 0 — ORIENT (existing projects only)
`sparra orient` runs an agent that reads the repo and maps it — architecture, module boundaries, the conventions/idioms **actually in use** (with file:line evidence), the build system, how tests run, CI, and the **seams** where new work attaches — into **`CODEBASE_MAP.md`**. It runs under a single-file writer guard: it may read anything but the **only** file it can write is `CODEBASE_MAP.md` (every other write and any Bash mutation is blocked). Greenfield skips this. This map is what lets planning answer its own questions instead of interrupting you.

## Phase A — COLLABORATIVE PLANNING (interactive, human-led)
`sparra plan` opens an interview that **co-edits `PLAN.md` with you**:

- Interviews you **relentlessly**, one decision at a time, resolving dependencies between decisions in order.
- **One question at a time**, always with its **recommended answer** so you can confirm or redirect.
- **Explores instead of asking** when the codebase / prototypes / logged findings can answer.
- **Never auto-advances to building** — it has no build tools; only you decide the plan is done.
- Keeps the plan **high-level** (granular upfront plans cascade errors over long horizons): intent, constraints, risks, open questions, and — for existing projects — which patterns/modules to conform to.

Resumable across restarts (the session id is persisted): quit and re-run `sparra plan` to continue. In-interview: `/snapshot`, `/freeze`, `/exit`, `/help`. Or `sparra snapshot` from the shell.

## Phase B — EXPLORATION / PROTOTYPING (optional)
`sparra prototype "<idea>"` builds a **throwaway** prototype in an **isolated workspace** — `prototypes/<name>/` (greenfield) or a dedicated **git worktree** (existing repos), never mixed into the real tree. The purpose is **learning**; it writes a `FINDINGS.md`. Fold learnings back with `sparra log-finding <FINDINGS.md>`. Loop A ⇄ B freely. **Prototypes are discarded by default** — promoting anything into the real build is deliberate.

## FREEZE GATE (your decision, not automated)
There is **no automated "plan is done" check.** When satisfied, run `sparra freeze`. It snapshots `PLAN.md` (and `CODEBASE_MAP.md`, and an optional `HOLDOUT.md`) into `.sparra/frozen/` as build input. **The frozen plan is a strong _prior_, not a literal contract.**

## Phase C — AUTONOMOUS BUILD
`sparra build` runs the long-horizon generator ↔ adversarial-evaluator loop against the frozen plan. See **[the build loop](build-loop.md)** for the full mechanics (contract negotiation, exercising, GAN pivots, budgets, holdout, safety) — including optional structured evidence (`expected`/`actual`/`repro`/`files`, `src/build/structuredEvidence.ts`) on failed assertions that reaches the generator's next-round feedback holdout-redacted. Items run in **[dependency order](build-loop.md#dependency-order--blocked-items)** (the validated `dependsOn` graph, ties in decomposer order); an item whose dependency did not pass is recorded `blocked` and not attempted until a later run finds its dependencies passed. Every decided round appends to a durable, append-only **[attempt ledger](build-loop.md#attempt-ledger-per-round-history)** (`.sparra/runs/<run>/<item>/attempts.jsonl`) — inspect the per-round history (kind, decision, score, lineage) with **`sparra status --attempts`**. A **[best-round ratchet](build-loop.md#best-round-ratchet-buildroundsnapshots)** (`build.roundSnapshots`, on by default) snapshots every evaluated round to a hidden `refs/sparra/snapshots/…` ref and, when an item ends failed or over budget, restores the workspace to its best round — a failed item leaves behind its best attempt, not its last. On accept, an optional **[measure step](build-loop.md#measure)** (opt-in `measure.enabled`) runs the project's own QA harness between reconcile and commit — a non-blocking signal that records metric regressions vs. a baseline. It's also available standalone: `sparra measure [dir] [--worktree] [--set-baseline] [--out f]` (mirrors `sparra eval`).

## Self-improvement (outer loop)
- Every agent's **full transcript** is written as readable markdown under `.sparra/traces/<run>/` for build runs, or `.sparra/traces/role-run-*` for ad-hoc role-run sessions.
- `sparra reflect` reviews the selected run's traces, finds where the evaluator was too lenient/harsh or drifted from the rubric, and **proposes prompt edits** (a diff per prompt). With a build run recorded, it uses that run as before. Without a build run, it auto-discovers `.sparra/traces/role-run-*` dirs and reflects over the session window newer than the newest `.sparra/reflect/reflect-*` output; if there is no prior reflect, it uses all role-run traces. Evaluator role-run trace bodies are excluded before the reflector sees them because they may contain holdout content. `sparra reflect --traces <glob-or-dir>` overrides both build-run selection and the session window. `sparra reflect --apply` applies proposed prompt edits, backing up the originals. A reflected build run may include holdout-bearing evaluator traces, so `--apply` **refuses** any candidate for a role other than the evaluator that carries a holdout line: nothing is written for that role, the clean candidates still apply, and the command then errors naming the refused role(s). `SUMMARY.md` is holdout-redacted in place like `upstream.md`. Clean candidates apply directly — the `reflect.ratchet` gold-set gate and its `--gold-add` / `--skip-gate` flags were removed 2026-11-27 (the flags now exit non-zero naming the removal). It also appends a note to `.sparra/memory.md`.
- **Harness-level findings → a shared inbox.** Some findings are about **Sparra itself** (a config knob, a guard/holdout gap, a phase/role bug, a backend limit), not this project's prompts. The reflector tags those separately and `sparra reflect` routes each into a user-level inbox — `~/.sparra/reflections/` (override the root with `SPARRA_HOME`) — as its **own uniquely-named file** (so parallel reflects in different projects never collide, no locking). Each finding is written under its own `###` heading. **Recurrence-aware:** when the reflector re-observes an existing inbox finding it tags it `RECURRENCE-OF: <exact title>`; the harness increments that finding's `×N` counter in place (no duplicate file); any other finding is written as new. Only material findings (those that caused a bounce, a wasted round, a wrong grade, burned turns, or a forced override) are routed. (The opt-in `reflect.dedupe` semantic matcher, TypeSafe Jev, was removed 2026-11-28; recurrence is the exact `RECURRENCE-OF` tag only.) Later, from the Sparra repo, `sparra reflect --upstream` lists every finding ranked by recurrence count DESC (`×N` shown per entry) with a **global 1-based index**; triage them one at a time with `--done <ids>` / `--wontdo <ids>` (comma-separated; optional `--reason "<text>"`), which splices each marked finding out to `archive/<file>` under a disposition marker and leaves the un-triaged ones to resurface next run. `--upstream --clear` (no triage flags) still archives ALL files at once. (`--upstream --check-shipped [--commits <n>]` was removed 2026-11-27.) Nothing is applied to Sparra automatically — you triage.
- `sparra batch -k N` runs **N independent builds** of the same frozen plan and summarizes which items are flaky across runs.
- `sparra prompts status` classifies each `.sparra/prompts/<role>.md` **three ways** against the current default via `.baseline.json`: **`same`**, **`stale`** (a newer default is available — safe to adopt), **`local`** (your/`reflect`'s edit; no update), **`conflict`** (both moved), **`drifted`** (legacy, no baseline), **`missing`**. `sparra prompts sync` adopts **`stale` only** (leaving local edits alone); `--role <r>` force-overwrites one role and `--all` overwrites every changed role (both DISCARD local edits, with a warning). Any sync refreshes the baseline. A `stale` prompt is now also surfaced once on the **build** and **`sparra eval` / `role run` / `sparra-loop`** startup paths, so a fresh loop learns a newer default exists. See [configuration](configuration.md#prompt-drift-sparra-prompts-status--sync).

## Next feature — `sparra new`
When a cycle is done and you want to build the *next* feature in the same project, run
**`sparra new ["<title>"]`**. It archives the finished cycle's working set — `PLAN.md`, the
frozen input, `workitems/`, `contracts/`, `verdicts/`, `reviews/`, and the run's traces —
into **`.sparra/cycles/<NNNN>-<slug>/`** (with a `cycle.json` manifest), **carries forward**
the cross-cycle artifacts (`memory.md`, `memory.jsonl`, `CHANGELOG.md`, `CODEBASE_MAP.md`, config,
calibration, prompts), writes a fresh `PLAN.md`, and returns to the **`plan`** phase. Then
it's the normal `plan → freeze → build` again — no `--fresh` needed (the cycle starts clean).

Each cycle's contracts/verdicts are preserved as a permanent record, and `memory.md` / `memory.jsonl` make
the harness smarter across features. (Without `new` you'd have to manually clear the working
set and remember `build --fresh`; `build` now also *warns* if the frozen plan changed but the
run wasn't re-decomposed.)

## Close-out — `sparra finish`
When a build cycle is **terminal** (every item `passed`/`failed`/`abandoned`/`budget_exceeded`/`blocked`)
and the tree is clean, **`sparra finish`** lands the Sparra branch, tears down its isolation,
and archives the cycle — **without ever silently touching your main branch.** It refuses (no
side effects) if the build is mid-flight or the working tree is dirty.

```
sparra finish [--pr | --merge --yes] [--teardown] [--force] [--branch <name>] [--new "<title>"]
```

- **Land (opt-in; the default touches nothing).**
  - `--pr` — open a PR from the `sparra/<topic>` branch into your integration branch via
    `gh pr create` (the recommended safe default). If `gh` isn't installed, finish prints the
    exact manual `git push … && gh pr create …` command and continues.
  - `--merge` — explicitly checks out the configured **default branch** and `git merge --ff-only`
    the Sparra branch into it (never the current HEAD), **only** with `--merge` **plus** a
    confirmation (`--yes`). It tests fast-forwardability **before** touching the checkout, so it
    **aborts with the checkout left exactly as it found it** if the default branch has diverged
    (no clean fast-forward); it never uses `--no-ff`, never force-pushes, never hard-resets.
  - no land flag — finish reports that the branch is ready and how to land it.
- **Teardown** (after a successful `--merge`, or with `--teardown`) — `git worktree remove`
  the build worktree, then `git branch -d` the branch (**merged-only**). Deleting an **unmerged**
  branch needs an explicit `--force` (`-D`); otherwise finish refuses. The worktree is removed
  before the branch. Teardown is **all-or-nothing**: only when both the worktree removal and the
  branch delete succeed does finish clear `build.branch`/`workspaceDir`; if either is refused or
  fails it leaves that state intact so you can safely retry (e.g. with `--force`).
  **Submodules:** git refuses to remove a worktree with an initialized submodule unless forced, so
  when the build worktree has one, finish first checks that every submodule (recursively) is clean
  by its own `git status` and at its pinned commit, and that the worktree itself is clean; only then
  does it remove it with `--force`. Otherwise it warns, naming the submodule and the reason (or the
  dirty worktree), and keeps the worktree and the branch. Without a `.gitmodules` nothing changes.
- **Archive** — calls the same `archiveCycle()` as `new`, moving the working set **including the
  live `HOLDOUT.md`** into `.sparra/cycles/<NNNN>-<slug>/`. With `--new "<title>"` it chains
  straight into a fresh cycle (`cmdNew`) instead of just closing.
- **Branch resolution.** finish operates on the recorded `build.branch` by default, but can also
  close out a Sparra branch it didn't create. The effective branch is
  `--branch <name>` ▸ recorded `build.branch` ▸ **auto-detected** current branch. Auto-detect only
  picks the checked-out branch when it carries the configured `branchPrefix` (e.g. `sparra/…`) and
  is **not** your integration branch — your `main`/`master` is never auto-selected. An explicit
  `--branch` always wins over recorded state; if the named branch doesn't exist, finish **refuses
  before any side effect**.

**Holdout safety:** `HOLDOUT.md` is archived privately into the cycle dir and **never** rides
into a PR or a merge. `HOLDOUT.md` is normally untracked and the Sparra-owned `.sparra/.gitignore` allowlist never tracks holdout-bearing `.sparra` content (only `config.yaml`/`prompts/`/`calibration/`), so the normal case is already safe; if a
`HOLDOUT.md` is a *tracked* file a `--pr`/`--merge` would carry, finish **hard-stops the land
before any PR/merge** (it refuses loudly and tells you to `git rm --cached` it and add it to
`.gitignore`) — the cycle is still archived privately, but no land proceeds while the holdout is
tracked. No code in the land/teardown/archive path reads holdout contents.

## Pruning leftovers — `sparra clean`
Finished or abandoned runs can leave behind stale Sparra worktrees and branches (`sparra/<topic>`).
**`sparra clean`** prunes them — and, like `finish`, it **never silently touches anything you care
about.**

```
sparra clean [--yes] [--force]
```

- **Dry run by default.** Without `--yes`, `clean` only **previews**: it lists the candidate
  worktrees it WOULD remove, the merged branches it WOULD delete, and the unmerged branches it
  WOULD skip — and touches nothing.
- **Candidates.** Worktrees whose checkout is **not** the main checkout and whose branch carries the
  configured `git.branchPrefix`; branches that carry the prefix and are **neither** the default
  branch **nor** the currently checked-out branch.
- **`--yes` executes.** It removes the candidate worktrees **first** (a worktree pins its branch),
  then deletes branches: **merged** branches with `git branch -d` (merged-only). An **unmerged**
  branch is **skipped** unless you add **`--force`** (`git branch -D`).
- **Hard invariants:** never removes the main checkout, never deletes the default branch or the
  current branch, never deletes an unmerged branch without `--force`.

## Reclaiming disk — `sparra gc` and `sparra worktree prune --merged`
Two zero-spend housekeeping commands that work without `sparra init`; both are dry runs until `--yes`.
The dry runs work on an untrusted config; a `--yes` needs a trusted one (`sparra trust`).

`sparra gc` also LISTS (never deletes, with or without `--yes`) the build folders — `node_modules`,
`.build`, `DerivedData`, `build`, `dist`, `target` — inside this repo's registered unit worktrees, biggest
first with size and worktree name, and prints the `sparra role rm-worktree --name <n>` that would remove
each worktree. Only registry entries that re-derive from their name and git count (the proof
`remove_unit_worktree` uses); a `sparra build` run worktree is not listed. A matched folder that holds
any git-tracked file is source (this repo's own `src/build`), not build output: it is skipped and not
searched further, from one bounded `git ls-files` per worktree. When git can't answer, that worktree's
`build`, `dist` and `target` matches (names often used for source) are skipped and `node_modules`,
`.build` and `DerivedData` kept. The search and sizing never
follow a symlink and share a time budget; past it the listing says `PARTIAL` (`buildDirsPartial` in
`--json`). The low-disk refusal/warning names the top three (plus the biggest temp-dir build folder,
below) and mentions `gc --yes` only when gc has orphaned scratch to reclaim.

It then LISTS, on its own time budget, the big build folders in the temp dirs (`os.tmpdir()` and
`/tmp`, directly or one level below a folder there, 256 MB or more): Xcode derived data (`Build/`
plus `ModuleCache.noindex/` or `info.plist`), SwiftPM (`.build`, or `workspace-state.json` with
`checkouts/`/`repositories/`) and the names above, biggest first with size and last-modified time.
Only real own-uid directories count, no symlink is followed, and `sprj-*` is skipped. Every root's
direct entries are searched before the second level, under per-root entry caps sized for a crowded
temp dir, so one root can't hide another ([bounds](configuration.md#role-scratch--disk-space-scratch-disk)). They are not
Sparra's to delete — nothing proves what made them — so gc never deletes them and prints no command:
check what made one before removing it. `--json` carries `tempBuildDirs` and `tempBuildDirsPartial`;
the low-disk message also names the biggest one.

```
sparra gc [--yes] [--older-than <hours>] [--json]
sparra worktree prune --merged [--into <ref>] [--yes]
```

- **`gc`** lists every role scratch folder (`sprj-*` in the temp dir) with its state — `live`
  (owner pid running), `orphan` (owner gone, or owner-less and idle ≥ 6h (fixed) or
  `--older-than`), `recent`, `foreign` — and size, and with `--yes` deletes the orphans. A live run's
  folder is never touched, and neither is a `foreign` one: only a real directory (not a symlink)
  owned by the current uid, with a regular own-uid owner file (if any), can be an orphan. Scratch is
  normally deleted when its session ends; `gc` catches what a `kill -9` left.
- **`worktree prune --merged`** removes every registered unit worktree whose tree is clean and whose
  branch is merged into `--into`, else the default branch or the HEAD of the checkout it was cut from.
  It never forces past a refusal; a dirty or unmerged unit is listed as kept. **Submodules:** a
  unit whose tree has initialized submodules is removed (git needs `--force` for that) only when
  every submodule, recursively, is clean by its own `git status` (run inside it, so a `.gitmodules`
  `ignore =` setting can't hide changes) and at its pinned commit. Otherwise it is kept with the
  reason, in the dry run too: `submodule <path> has uncommitted changes` / `is not at its pinned
  commit` / `is not initialized` / `has a merge conflict`. `role rm-worktree` and
  `remove_unit_worktree` refuse the same way (unless `force`). If git still fails to remove a tree,
  its registration and branch are kept. The `state.json` registry is never
  trusted as a deletion target: before any removal (here, `role rm-worktree` and the
  `remove_unit_worktree` MCP tool alike) Sparra re-derives the record from its name and git — the
  branch must be exactly `sparra/<name>`, the source checkout must be the top level of a real git
  repo (the project root, or a run_role `workspace` override the tree was cut from), the dir must be
  that source's name-derived sibling `<src>-unit-<name>` (compared after realpath), and
  `git -C <src> worktree list` must show the dir as a linked worktree on that branch. A record that fails is refused (`refusing to remove unit worktree "<name>": the state.json
  registry record does not match what Sparra created — …`), nothing is touched, and `prune` reports
  it as a failure and exits nonzero, dry run included.

See [configuration](configuration.md#role-scratch--disk-space-scratch-disk).

## Script hooks fire points

If [`scriptHooks`](configuration.md#script-hooks-scripthooks) is configured (and the config is
[trusted](configuration.md#repo-content-trust-sparra-trust) — an untrusted one refuses the phase
before any hook runs), every **hookable**
phase command — `orient`, `plan`, `prototype`, `freeze`, `build`, `reflect`, `batch` — fires
`onPhaseStart` **before** the phase runs and `onPhaseEnd` **after** it completes, with
`{ phase: "<cmd>", root }` context (`onPhaseEnd` also carries `status: "completed"`). This is the
**universal** fire point — it wraps ANY hookable phase. Non-phase commands
(`init`, `help`, `status`, `prompts`, `new`, `finish`, `log-finding`, `snapshot`, `clean`, `resume`,
and the standalone `role`/`eval`/`measure`/`trace` surfaces) never fire a phase hook.

`onPhaseStart` is a **before-event**: a `required: true` hook that fails/times out **gates** the
phase — the phase body never runs, an error is printed, and the command exits non-zero.
`onPhaseEnd` is best-effort (only warns on failure, never blocks). These are the only two events: the
run/unit/decision events (`onRunStart`/`onRunComplete`/`onUnitStart`/`onUnitComplete`/
`onDecisionParked`) fired only from `sparra conduct` and were removed with it (2026-11-28) — a config
naming one loads, drops it, and names it in the one removed-config warning.

---

## Greenfield vs. brownfield

| | **Greenfield** | **Existing codebase** |
|---|---|---|
| Phase 0 | skipped | full repo map → `CODEBASE_MAP.md` |
| Contracts | assertions define "done" | **+ mandatory** no-regression & conforms-to-conventions clauses |
| Evaluator | exercises the artifact (or grades the harness-run evidence bundle — [`evaluator.mode`](build-loop.md#evaluator-modes)) | **+ runs the repo's existing test suite** (in `evidence` mode the harness runs it in the bundle); new failures = hard fail |
| Deviation | **free** to depart from the plan when it improves the product | **constrained**: improve only *within the item's scope*; bigger ideas become **proposals** in `.sparra/proposals/` |
| Git safety | builds in place | builds on a **worktree/branch**; never commits to your main branch |

Every deviation is recorded to `CHANGELOG.md` with rationale and reconciled into `PLAN.md`. Strictness is a knob (`strict` | `moderate` | `free`), defaulted by mode.
