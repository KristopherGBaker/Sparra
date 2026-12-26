# iOS / macOS projects

> This is **one worked example** of adapting Sparra to a stack — a `custom`-style exerciser (`xcodebuildmcp`) plus injected house conventions and a `format.command`. The specific tooling and Swift conventions below reflect how the author builds Apple apps; treat them as a template. The same hooks — a custom exercise recipe, `build.verifyCommands`, per-role `skills`, and editable role prompts — let you fit Sparra to *your* toolchain in any language. See [Adapt it to your stack](../README.md#adapt-it-to-your-stack).

Sparra builds and **exercises a real running Apple-platform app** (not just a diff): it builds, launches the app, drives the UI, screenshots it, and — because the evaluator is **multimodal** — *reads the screenshot* to judge it, plus a UI hierarchy for deterministic assertions. So it can verify UI changes, not just that the app compiles.

Two platforms, set by **`exercise.ios.platform`**:
- **`ios`** (default) — runs in the **iOS Simulator**; UI is screenshotted/driven via `xcodebuildmcp`'s simulator tooling (`simctl`, `snapshot-ui`/`describe-ui`, tap/type).
- **`macos`** — a Mac app has **no simulator**: the `.app` is built and run **on the host**. xcodebuildmcp's screenshot/ui-automation suite is simulator-only, so the UI is observed/driven through an **XCUITest** target (run via `macos test`), with `XCUIScreenshot`s extracted from the `.xcresult` and a live `screencapture`. See [macOS apps](#macos-apps-no-simulator).

## Prerequisites (macOS)
- **Xcode** + an **iOS Simulator** (the evaluator's shell runs locally; in a container/CI without Xcode the mechanism degrades to a warning).
- **MobileBuildMCP** (`mobilebuildmcp`) CLI — the current name of xcodebuildmcp (MobileBuildMCP 2.7+ installs as `mobilebuildmcp`): `brew tap getsentry/xcodebuildmcp && brew install mobilebuildmcp`. The older **`xcodebuildmcp`** install (`brew tap getsentry/xcodebuildmcp && brew install xcodebuildmcp`, or `npm i -g xcodebuildmcp@latest`) works too. **Both names are accepted**: with the default `exercise.ios.cli: xcodebuildmcp`, the guidance switches to `mobilebuildmcp` when only that one is on `PATH`, and `sparra init` writes `exercise.ios.cli` with whichever it finds (`mobilebuildmcp` first) for an Apple project.
- **XcodeGen** (`brew install xcodegen`) **or Tuist** (`brew install tuist`), whichever generates your project — the `.xcodeproj` comes from `project.yml` or the Tuist manifests, not a hand-authored `.pbxproj`. See [XcodeGen or Tuist](#xcodegen-or-tuist).
- *(optional)* **SwiftFormat** + **SwiftLint** for format-on-write: `brew install swiftformat swiftlint`.
- *(optional)* **ffmpeg**: `brew install ffmpeg`. Needed only for **animation** verification (the visual-verification recipe, always on) — the evaluator tiles a Simulator screen recording into one contact sheet with `ffmpeg`. Absent → the animation gate is **UN-RUN** (environment-blocked), never failed; static screenshots don't need it.
- *(optional)* **xcbeautify**: `brew install xcbeautify`. When present, the guidance has the agent pipe raw `xcodebuild` through `xcbeautify -qq` (with `set -o pipefail`) for concise build logs — fewer tokens, easier to read; it re-runs verbose to diagnose a failure. Absent → plain `xcodebuild`.

## Config
```yaml
exercise:
  mechanism: ios
  # Codex evaluators only: CoreSimulatorService XPC is denied by Seatbelt under workspace-write, so
  # simctl boot/install/launch (and xcodebuild) report UN-RUN. First choice: evaluator.mode: evidence
  # (the harness runs the gates outside the judge sandbox; `auto` picks it). Or lift the judge's sandbox:
  # Gated to the judge's workspace being a linked git worktree (a build branch alone downgrades to
  # workspace-write); the source-integrity guard stays armed, but network can no
  # longer be withheld. A Claude evaluator exercises in-process and ignores this.
  sandbox: danger-full-access
  ios:
    cli: xcodebuildmcp     # default (→ mobilebuildmcp when only that is on PATH); any other value is used as written; "" → raw xcrun/xcodebuild
    scheme: ""             # "" → the evaluator discovers it
    simulator: ""          # "" → auto-discover an available one (or pin e.g. "iPhone 17"); iOS only
    platform: ios          # "ios" (Simulator) or "macos" (run the .app on the host; verify via XCUITest)
    visual: true           # iOS only: inject the screenshot + animation contact-sheet recipe (needs ffmpeg for animation); false → pre-recipe guidance
  runExistingTests: true   # existing projects: new failures = hard fail

format:
  # SwiftLint is a linter, SwiftFormat a formatter — run both before the evaluator sees a file.
  command: "sh -c 'swiftformat {file}; swiftlint --fix --path {file}'"
```

## Conventions Sparra builds to
On `mechanism: ios` the generator is given the house Swift conventions automatically (greenfield) or from `CODEBASE_MAP.md` (existing). Notably:

- **The project generator is authoritative** — never hand-edit the `.pbxproj`. For XcodeGen: edit `project.yml`, run `xcodegen generate` (the exerciser regenerates if the `.xcodeproj` is missing/stale). For Tuist: edit `Project.swift` / `Workspace.swift` / the `Tuist/` manifests, run `tuist generate --no-open`. See [XcodeGen or Tuist](#xcodegen-or-tuist).
- **A launch screen is mandatory** — `INFOPLIST_KEY_UILaunchScreen_Generation: "YES"` (or a `UILaunchScreen: {}` Info.plist entry). Without it the app runs **letterboxed at 320×480 with black bars**, reports wrong screen metrics, and **breaks coordinate-based UI automation** (taps land off-target). The evaluator treats a legacy/letterboxed frame as an app defect, not a tooling glitch.
- Idiomatic modern SwiftUI (`@Observable`/`@MainActor`, value types), **Swift Testing** (not XCTest), persistence behind a store/repository seam, no code signing for simulator builds.
- **Deterministic-reach hooks** — the generator exposes `#if DEBUG` **launch-arg hooks** (reading `ProcessInfo.processInfo.arguments`) so the evaluator can jump straight to a UI state via `simctl launch … <args>` (a feature flag, skip-onboarding, seed a fixture, optionally auto-trigger the interaction). This is what makes the screenshots/animation captures below *reliable* — the evaluator reaches the exact state under test instead of hand-navigating.

## XcodeGen or Tuist
Sparra checks the workspace root (no walk, nothing run) for how the project is generated:

| At the root | Detected | Evaluator guidance | Generator/reviewer conventions |
|---|---|---|---|
| `Tuist/`, `Project.swift` or `Workspace.swift` | Tuist | `tuist install` first if it has Tuist package dependencies (`Tuist/Package.swift`), then `tuist generate --no-open` before building; never hand-edit the generated project | the Tuist manifests are authoritative; run `tuist generate --no-open`; never hand-edit the `.pbxproj` |
| `project.yml` | XcodeGen | `xcodegen generate` if the `.xcodeproj` is missing/stale | XcodeGen is authoritative, plus the `path: .` rule below |
| neither | — | the XcodeGen step, which applies only when a `project.yml` exists | unchanged (the XcodeGen rule) |

With both a Tuist manifest and a `project.yml`, Tuist wins: its manifest names are Tuist-only, while a
`project.yml` may belong to another tool. In a monorepo (e.g. Kotlin Multiplatform) where the Apple
project is not at the root, point the role-run's `workspace` at the Apple project's dir, and use
`--exercise-mechanism ios` (MCP `exerciseMechanism`) for that unit when the config says `cli`.

## Visual verification (screenshots + animation contact sheets)
The iOS (Simulator) exerciser guidance always carries a **visual-verification recipe** so the multimodal evaluator can put *eyes* on Simulator-runnable UI **and animation** — the dimension code review is blind to. The evaluator runs these commands itself (Sparra encodes the recipe, it doesn't run a capture pipeline).

**Static UI → screenshot.** Boot a simulator (`xcrun simctl boot <udid>`), build into a **repo-local `-derivedDataPath`**, named **`DerivedData/`** (that name — and any `DerivedData*`/`derived-data*` variant — is excluded from the source-integrity guard; an unrecognized output dir is not, and its intermediates get reported as artifact writes that void the verdict) — passing **`CODE_SIGNING_ALLOWED=NO`** when driving raw `xcodebuild` for an unsigned Simulator build (unsigned Sim + SPM resource bundles) — then `xcrun simctl install <udid> <app>`, `xcrun simctl launch <udid> <bundle> <launch-args>`, and `xcrun simctl io <udid> screenshot <file>.png`. The evaluator **Reads the PNG** and judges it, complemented by an **accessibility-hierarchy dump** for deterministic assertions.

**Animation / transition → contact sheet.** Record around a scripted trigger:
```bash
xcrun simctl io <udid> recordVideo --codec=h264 clip.mov      # h264, NOT hevc (ffmpeg decode compatibility)
ffmpeg -i clip.mov -vf "fps=N,scale=W:-2,tile=CxR" sheet.png   # ONE image; -2 auto-picks an EVEN height (odd/-1 fails)
```
The evaluator **Reads the single contact sheet** and judges the **start→mid→end** geometry. Use **two passes**: a **coarse** sheet over the full clip to *locate* the motion, then a **dense** sheet over a *narrow window* around the transition to *judge* it.

**Timing caveats.** `window.layer.speed` does **not** slow **system-driven** transitions (e.g. a `UINavigation preferredTransition = .zoom`) — only a **custom** `UIViewControllerAnimatedTransitioning` animator with an **explicit duration** is slow-mo-able; the Simulator's **⌘T Slow-Animations** toggle is **GUI-only** (not CLI-scriptable). A system transition can be **~0.15s**, so capture at **high fps** and sample **densely** around the window (expect a sparse peak).

**Honest boundary (the evidence must state it).** These captures **prove** geometry / layout / nav structure / transition *shape*. They do **not** prove motion feel, jank, frame pacing (120 Hz), gesture interruptibility, or Simulator-gated **GPU/ML** (Metal / Neural Engine) paths — the evaluator must **not** claim those from a screenshot or contact sheet.

**UN-RUN semantics.** If the Simulator is unavailable (or `recordVideo`/`ffmpeg` for an animation gate), the affected visual gates — **static screenshot gates included** — are **UN-RUN** (environment-blocked), **never failed** and **never passed via a weaker fallback**. A screenshot only *supplements* a static-UI check; it **never** substitutes for an animation gate.
## macOS apps (no simulator)
Set `exercise.ios.platform: macos`. A Mac app runs on the host, and xcodebuildmcp's `screenshot`/`ui-automation` tools are **simulator-only** (its `macos` workflow has build/launch/`stop`/`test` but no UI tools). So Sparra verifies a Mac UI through **XCUITest**, not simulator screenshots:

- **The generator must include an XCUITest UI-test target** (the house conventions tell it to on `platform: macos`). It launches the app via `XCUIApplication` (honoring any sample-data launch flag the plan names), drives flows including the keyboard (`.typeKey`/`.typeText`), asserts on `XCUIElement` queries, and attaches `XCUIScreenshot`s. A Mac UI with no automatable test target can't be verified.
- **The evaluator** runs that target (`<cli> macos test` / `xcodebuild test -destination 'platform=macOS'`), grades on its pass/fail, **extracts the screenshots** from the `.xcresult` (`xcrun xcresulttool export attachments …`) and *reads* them, and takes a live `screencapture` for a visual sanity check. XCUITest assertions justify pass/fail; screenshots justify taste.
- AX/`osascript` synthetic events are deliberately **not** the drive mechanism — they need interactive Accessibility (TCC) permission and are unreliable headless.
- No launch-screen/letterbox concern (that's iOS-only); the standard build-flag/sandbox conventions still apply.

## SwiftPM dependency prewarm
Two things break a Swift `swift build`/`swift test`/`make test` gate under a sandboxed run: a
read-only `$HOME` (clang can't write `~/.cache/clang/ModuleCache`), and **network off** in a
throwaway worktree (the first `swift build` can't resolve packages like GRDB). Sparra fixes both so
the gate runs **as shipped** — no `--disable-sandbox` workaround baked into `project.yml`:

- **Cache redirect (all sandboxed build sessions).** The generator, the two judge roles
  (evaluator + contract-evaluator), and the contract-negotiation sessions get a writable-scratch env
  layer (`src/build/judgeScratch.ts`, `createSandboxSessionEnv`) that points `CLANG_MODULE_CACHE_PATH`
  and `TMPDIR` at a fresh per-run scratch dir, and **`SWIFTPM_CACHE_DIR`** at a **durable,
  worktree-local** cache. Your `build.env` still overrides. See
  [backends → writable-scratch env layer](backends.md#default-writable-scratch-env-layer-all-sandboxed-build-sessions).
- **Dependency prewarm (`git.provisionDeps.swiftPackages`, default on).** When the worktree is
  provisioned — while the network is still available — Sparra runs a `swift package resolve` into that
  **same durable `SWIFTPM_CACHE_DIR`** if the tree is a SwiftPM package (`Package.swift` present). A
  later **offline** `swift build` in the worktree reuses the resolved state instead of failing to
  fetch. It's a **non-fatal no-op** off-knob, on a non-Swift project, or in-place; a prewarm failure
  is warned, never aborting the build. Set `git.provisionDeps.swiftPackages: false` to skip it.

## Gotchas
- **Builds are slow** — the exercise command timeout allows up to 10 minutes; building + booting a sim every round costs time/tokens.
- **(XcodeGen) Local SwiftPM package in the project's own dir → use `path: .`, never `path: ./`.** When `project.yml` references a local package that lives in the same directory as the `.xcodeproj` (e.g. an engine package at the repo root), a trailing slash (`path: ./`) makes XcodeGen resolve it to the filesystem root `/`, emitting a folder reference. `xcodebuild` then recursively scans the whole disk on project load (stuck in `IDEContainer _locateFileReferencesRecursively`) — it pins a CPU, spawns **no** compiler workers, produces **zero** `.o` files, and "hangs" for many minutes. `path: .` (no slash) resolves correctly and builds in seconds. The generator is told this; see [diagnose](../skills/sparra/subskills/diagnose.md).
- **Don't nest a Sparra work dir inside another Sparra project.** Run a standalone iOS project in its own directory; a parent project's stray `PLAN.md`/`.sparra/` can confuse a read-only role. (The evaluator prompts are anchored to ignore unrelated plans on disk, but a clean directory is best.)
- **`settingSources: []`** means Sparra doesn't *ambiently* inherit your global Claude Code MCP/skill config — the `xcodebuildmcp` workflow is baked into the evaluator's guidance, so nothing to wire beyond the config above. To give the evaluator your actual build/run skill on top of that, declare it explicitly: `roles.evaluator.skills: ["xcodebuildmcp-cli"]` (or `["mobilebuildmcp-cli"]` if that's the name your skill is installed under; see [backends — skills](backends.md#skills)). Skills are declared, not inherited, so the run stays reproducible.

## Cross-backend (Codex builds, Claude judges)
Apple builds pair well with [cross-backend evaluation](backends.md#cross-backend-evaluation) — e.g. Codex writes the Swift, an independent Claude/opus evaluator grades the running app:
```yaml
roles:
  generator:  { backend: codex,  model: gpt-5-codex }
  decomposer: { backend: claude, model: opus }   # keep planning on Claude
  evaluator:  { backend: claude, model: opus, effort: high }
```

## `scratchHome` and Foundation's home lookup

On macOS, Foundation does not read `HOME`. Observed (Darwin 27.2, Xcode 27.3): with only `HOME` changed,
`NSHomeDirectory()`, `FileManager.homeDirectoryForCurrentUser`, `~` expansion and Application Support all
still return the REAL home, so a Swift CLI under a judge would write the real `~/.claude` anyway. With
`CFFIXED_USER_HOME` set to the same dir, all four return the scratch home, and `swift test`,
`xcodebuild -version` and `xcrun simctl list` still work. So `evaluator.scratchHome` sets
`CFFIXED_USER_HOME` with `HOME` on darwin. A cold SwiftPM cache under the fresh home makes the first
Swift gate slower. Not covered: `getpwuid` lookups, the Keychain, simulators/CoreSimulator (they keep the
real home), and anything reached through an absolute path — watch those with `evaluator.guardPaths`.

## Codex judge on Swift: what works
**Use `evaluator.mode: evidence`** (what `auto` picks for an OS-sandboxed judge on a Swift/Xcode
project without full access): the harness runs the contract's `swift test` / `make check` gates
**outside** the judge's sandbox (a failing gate gets one rerun; fail-then-pass reads FLAKY), and the
Codex judge grades the bundle. Each gate's full output is in a log beside the bundle, and the excerpt
keeps the `✘` / `Test Case … failed` / `Executed N tests` lines, so a failing test is named even when
the tail is compiler progress. A gate that rewrites a tracked `Package.resolved` is named; in an
isolated linked worktree the file is put back to its pre-gate bytes before the judge starts, while
in your own checkout (`sparra eval .`) it is left as it is (it may be your edit). Either way it is
not an integrity violation. A
`swift test` that times out names `build.verifyTimeoutSeconds`; a contract test gate that never
finished can't back a pass. Write `FILTER=` lines in backticks or plainly — a plain
`make test FILTER=X` line counts when `make test` is a configured `build.verifyCommands` entry, and the
bare `make test` is then NOT added as well. The alternative, when the judge
must drive the Simulator itself, is **`exercise.sandbox: danger-full-access`** on a **linked git
worktree** (`git.strategy: worktree`) — the integrity guard still reverts artifact writes, but network
is no longer withheld. An explicit `evaluator.mode: exercise` on a Codex judge under `read-only` /
`workspace-write` logs a one-line warning saying exactly this (also in the role-run `errors` and as a
`- warning:` verdict-header line), and a verdict whose assertions come back mostly un-run is forced to
`fail` as `ungraded: N/M assertions un-run (> 50%)` ([`evaluator.maxUnrunFraction`](configuration.md);
an explicit `inspect` judge is exempt from that mostly-un-run part and records that it judged by
reading) — never a pass scored from reading code in `exercise` or `evidence`.

**Why `exercise` under `workspace-write` fails** (Silverpoint, Codex `gpt-5.6-luna`: every
`swift test --filter …` and `make build/test` stopped while SwiftPM compiled the package manifest,
"Operation not permitted" on the clang module cache; 22 of 24 assertions un-run). The writable-scratch
layer (`src/build/judgeScratch.ts`) redirects three env vars — **`TMPDIR`**, **`CLANG_MODULE_CACHE_PATH`**
and **`SWIFTPM_CACHE_DIR`** — and the session env is the Codex CLI process's env. Codex's
`workspace-write` policy makes only the workspace, `--add-dir` dirs, `/tmp` and **the process's own
`$TMPDIR`** writable (`exclude_tmpdir_env_var` defaults to false; the string is in the bundled
`codex` binary). Of the three candidate causes, the code supports two:

1. **Scratch outside the writable roots — the clang module cache (fixed).** `TMPDIR` pointed at
   `<scratch>/tmp`, so that became Codex's writable root, but `CLANG_MODULE_CACHE_PATH` pointed at the
   *sibling* `<scratch>/clang-module-cache` — outside it. The manifest compile honors
   `CLANG_MODULE_CACHE_PATH` (that's why the layer sets it), so it EPERMed exactly as reported. Fix:
   the cache now lives at `<scratch>/tmp/clang-module-cache`, **inside** `$TMPDIR` — no new writable
   root, no wider sandbox (`test/judgeScratch.test.ts` pins it). `SWIFTPM_CACHE_DIR` stays at the
   durable `<tmp>/sparra-swiftpm/<hash>` the prewarm filled; it's outside the writable roots too, and
   SwiftPM documents no such env var (the layer sets it best-effort), so treat it as read-at-most.
2. **SwiftPM's own nested sandbox (not fixable safely).** On macOS SwiftPM compiles and runs
   `Package.swift` (and plugins) under its own `sandbox-exec` profile. Inside Codex's Seatbelt sandbox
   that nested `sandbox_apply` is refused ("Operation not permitted") whatever the env says. The only
   switch is the `--disable-sandbox` flag — there's no env var — and Sparra never adds it to your
   commands. (Expected from SwiftPM's documented behavior; not reproduced in this repo's CI, which has
   no Swift toolchain under a Codex sandbox.)
3. *An unredirected cache path* — partly: SwiftPM's shared cache / config / security dirs
   (`~/Library/Caches/org.swift.swiftpm`, `~/.swiftpm`) are unwritable under the sandbox; SwiftPM warns
   and disables the shared cache rather than failing, so it isn't the hard stop.

**SwiftPM flags, and whether they help:**

| Flag | Helps under a Codex `workspace-write` judge? | Safe? |
|---|---|---|
| `--disable-sandbox` | Yes — it's the only way past the nested `sandbox-exec`. | It turns off SwiftPM's manifest/plugin sandbox (your outer sandbox still holds). Your call in your own `Makefile`; **Sparra never adds it**, and a contract shouldn't need it — use `evidence` instead. |
| `--manifest-cache local` | Partly — puts the manifest cache under `.build` (writable in the workspace) instead of the shared cache. Doesn't get past the nested sandbox. | Yes. |
| `--cache-path <dir>` | Partly — relocates the shared dependency cache (e.g. under `$TMPDIR`); same limit. | Yes. |
| `--scratch-path <dir>` | No — `.build` is already in the writable workspace; moving it doesn't touch the manifest sandbox. | Yes. |

So the clang fix removes the module-cache EPERM, but a Codex judge exercising SwiftPM under
`workspace-write` still hits SwiftPM's nested sandbox — hence the recommendation above.

## Simulator pool (parallel runs)

Two runs of one app can never share a simulator: installing a build ends the running copy, so a
generator, a grader and an end-to-end test on one "iPhone 17 Pro" kill each other's test hosts
(Touchstone answers `device_busy`). List simulators you already have and each generator/evaluator
role-run reserves one for its whole life:

```yaml
exercise:
  ios:
    simulators: ["iPhone 16e", "iPhone 17 Pro (pool 2)"]   # names or UDIDs; default [] = no pool
    simulatorEnv: SIMULATOR                                  # the name variable (default)
```

- **Sizing:** a stock simulator takes about 10 GB of disk and several GB of RAM while booted, so
  two or so is the practical pool on a 32 GB Mac. Make one with Xcode or
  `xcrun simctl create "iPhone 17 Pro (pool 2)" "iPhone 17 Pro"` — Sparra never creates, clones,
  erases, shuts down or deletes a simulator; its one simctl call is `xcrun simctl list devices available --json`,
  and it boots a simulator only through Touchstone (below). With Touchstone's slim simulators
  (about 3 GB instead of about 10 GB) a 32 GB Mac holds 3–4 instead of 2.
- **Unique names are required.** `xcodebuild -destination "platform=iOS Simulator,name=…"`
  matches the device name only (a UDID needs the `id=` key — see `man xcodebuild`, Destinations),
  and a common Makefile feeds one variable to both `-destination "…,name=$(SIMULATOR)"` and
  `touchstone run --device "$(SIMULATOR)"`. So `SIMULATOR` is always the name, and a pool entry
  whose simulator shares its name with another available one (this Mac has several runtimes with
  the same device names) is refused, listing the UDIDs — rename one (`xcrun simctl rename <udid> <name>`).
  Entries must match `[A-Za-z0-9 ._()-]` (no quotes, `$`, backticks, `;`, `,`, newlines).
- **Hand-over:** the session, every runner-spawned gate (evidence gates, reruns, baselines, the
  build loop's flakiness reruns) and the exercise tool get `SIMULATOR` (or your `simulatorEnv`) =
  the name, `SIMULATOR_UDID` = the UDID, and `TOUCHSTONE_WAIT_DEVICE=10m` unless the environment
  or `build.env` already sets it. The reservation wins over `build.env` for these keys. The
  evaluator's iOS guidance and the generator's task name the simulator and say to use no other.
- **Makefiles:** write `SIMULATOR ?= iPhone 16e` so the environment wins. A plain
  `SIMULATOR = iPhone 16e` assignment ignores the environment and every run uses that one device.
- **Waiting:** when every pool simulator is held, the run waits before any session (no spend, no
  idle watchdog), logs who holds each one, takes the first freed, and after 30 minutes fails as an
  environment problem naming the holders (`simulatorUnavailable` in the envelope; the build loop
  gives the round back and stops resumably) — never as a failing grade.
- **Reservations** live in a user-level dir (`$SPARRA_SIMULATOR_RESERVATIONS_DIR`, else
  `$XDG_STATE_HOME`/`~/.local/state` `/sparra/simulators/`), one `<UDID>.json` per simulator, shared
  by every repo, worktree and Sparra process on the Mac. A crashed owner's file is taken over (pid +
  process start time, so a reused pid doesn't count); a symlink or another user's file is reported
  as held by unknown and never deleted.
- Not used for contract roles, reviewers, an `inspect` evaluator, or `platform: macos`. An empty
  pool behaves exactly as before.

## Touchstone leases on a pool simulator

A reservation only stops other *Sparra* runs. Touchstone (a separate macOS tool) drives simulators
through its daemon `tsd` and knows nothing of Sparra's files, so when it is installed Sparra also
takes a Touchstone lease (`src/build/touchstoneLease.ts`, attached at the pool's `ReservationHooks`):

```yaml
exercise:
  ios:
    touchstone: auto   # default; `off` = the pool alone. Never a path or a command.
```

- **Setup:** install Touchstone 2026.52.6 or newer. Sparra uses `touchstone` on `PATH`, else
  `/Applications/Touchstone.app/Contents/Helpers/touchstone`. Missing → the pool works exactly as
  without it (no log line); older or an unreadable `--version` → the same, with one log line naming the
  version and the minimum. An empty pool never looks for Touchstone.
- **Boot:** a pool simulator the listing reports shut down is booted through Touchstone
  (`touchstone boot <UDID> --json`, always the UDID). A simulator that is already booted is left as it
  is. Sparra never reboots, shuts down or reconfigures one.
- **Slim simulators (recommended):** Touchstone applies its slim setting only when it boots the
  simulator itself. Add a `touchstone.project` to the workspace with an alias for each pool simulator
  and `simulator.slim: standard`; Sparra then passes `--project <workspace>` to `boot` (the run's
  actual workspace, e.g. a unit worktree). Memory on a 32 GB Mac: about 2 stock simulators, or 3–4 slim.
  **A simulator that was already booted stays stock**: shut it down once yourself so Touchstone boots it slim.
- **Lease:** `touchstone hold <UDID> --for 10m --json` after the boot, renewed every 4 minutes on a
  timer that never keeps the process alive, and `touchstone release --lease …` (sync, at most 5 s)
  just before the reservation file is removed — on a normal end, `exit` and SIGINT/SIGTERM/SIGHUP. A
  lease that is never released ends by itself 10 minutes after its last use. A `hold` Sparra stopped
  waiting for (30 s) is still listened to for another 30 s, and a lease it takes late is released.
- **Hand-over:** `TOUCHSTONE_LEASE` goes everywhere `SIMULATOR` goes (session, gates, baselines,
  reruns, exercise tool), only while a lease is held. `touchstone run` reads it by itself; single
  commands (`tap`, `launch`, …) need `--lease "$TOUCHSTONE_LEASE"` — the generator task and the
  evaluator's iOS guidance say so. Sparra's own `touchstone` calls run without `TOUCHSTONE_LEASE` and
  `TOUCHSTONE_WAIT_DEVICE`, so a `hold` answers at once. Leases do not cover `xcodebuild` or `simctl`;
  `xcodebuild test` is safe on a simulator Touchstone is connected to.
- **`device_busy`** (another Touchstone client holds it): the reservation is given back, the simulator
  counts as held — `held by another Touchstone client (device_busy)` — and the bounded pool wait goes
  on with the other entries. That simulator is not asked again for 30 s (a cooldown; Sparra-held
  ones are still checked every 2 s), and it is booted at most once per wait.
- **Any other failure** (approval needed, daemon error, timeout, unparseable output, spawn error): one
  warning naming the code (`boot:<code>` for a boot), and the run goes on with the reservation alone.
  Sparra never waits for a person's approval and never passes `--guard-mode`.
- **A lost lease:** when a renewal fails mid-run, Sparra reports it and does not re-acquire under a
  new handle (children already hold the old one). `touchstone` commands under the old lease exit 64 and
  never fall back, so the envelope's `simulator.touchstone.leaseLost` is `true` and `errors` has one line
  saying it is an environment cause, not a grade: re-run.
- **Report:** `simulator.touchstone: { lease, booted, leaseLost?, problem? }` in the envelope and the
  loop ledger (absent when Touchstone was not used); never the handle.
- **The handle is a secret.** It is redacted (`[TOUCHSTONE_LEASE redacted]`) from Sparra's logs, traces,
  evidence bundles and logs, exercise-tool output, verdicts, generator reports, `--out` files, envelopes
  and the ledger, and it is never in a prompt (prompts name `$TOUCHSTONE_LEASE`) or the reservation
  file. **Residual:** a backend's own transcript (Claude/Codex/agy session files under their own
  config dirs) is outside Sparra's reach — if the model echoes the variable, it is there.
- **`scratchHome`:** an evaluator with `scratchHome` points `HOME` (and `CFFIXED_USER_HOME`) of its
  gates and exercise tool into the session scratch, so a `touchstone run` in a gate may not find the
  `tsd` connection it would find under your real `HOME`. Sparra's own `hold`/`renew`/`release` use the
  runner's real environment, so the lease itself is unaffected.
- **Codex sandbox:** a sandboxed Codex session may be unable to reach the `tsd` socket; the runner's
  own gates (evidence mode) can.

### Confirm on the first real run

Built from Touchstone's help text (2026.52.9) without a live `tsd`; check these once:

- where `device_busy` sits (Sparra accepts a top-level `code`, `error.code`, a string `error`, or stderr
  text). Checked on 2026.52.9 with an unknown UDID: `boot` and `hold` errors are
  `{"error":{"code":"device_gone",…}}` on stdout with exit 1, and `--project` works after the command;
- that `boot` before `hold` is the right order, and what `boot` prints for an already-booted device;
- whether `hold` honours `TOUCHSTONE_WAIT_DEVICE` (Sparra strips it from its own calls either way);
- `renew` and `release` exit 0 on a live lease (checked on 2026.52.9: both exit 1 for an unknown one);
- `tsd` reachability from a gate under `scratchHome` and from a Codex sandbox.
