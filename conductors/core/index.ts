/**
 * `conductors/core` — the host-agnostic core for building a Sparra **conductor** (the interactive
 * host that drives the collaborative loop: contract → generate → cross-model evaluate → decide).
 *
 * It provides the pieces that are the SAME regardless of which host conducts (a host agent, or a
 * plain program such as the HTTP bridge):
 *   - {@link ./summary.ts}  — the holdout wall in code: `toParentSummary` + the type-checked
 *                             allowlist. A conductor exposes only a `ParentSummary` to its context.
 *   - {@link ./roleClient.ts} — `runRole` / `runRoleRaw`: run one role via `sparra … --json` and
 *                             get back the redacted summary.
 *   - {@link ./roleWorker.ts} — a spawnable process boundary for model-driven hosts.
 *   - {@link ./bounded.ts}  — `mapBounded`: the generic bounded-concurrency pump behind `pool.ts`.
 *   - {@link ./pool.ts}     — `runRolesConcurrently`: bounded-concurrent isolated role-runs, since
 *                             not every host offers them natively.
 *
 * The loop itself is not here: a host agent running `/sparra-loop` drives it (the headless
 * `sparra conduct` was removed 2026-11-28; `sparra build` is the autonomous engine). The former `loop.ts`/`contract.ts`/
 * `scheduler.ts` program loop was removed 2026-11-27 along with its HTTP `/unit` and Pi `/sparra-loop`
 * command consumers. The Pi conductor host (`conductors/pi/`) was removed 2026-11-28.
 *
 * The canonical envelope itself lives in `src/roleEnvelope.ts` (the runner↔conductor contract);
 * these types re-export it so a host imports one place.
 */

export type { RunRolePayload, PromptDriftNote } from "../../src/roleEnvelope.ts";

export {
  HOLDOUT_BEARING_FIELDS,
  PARENT_SAFE_FIELDS,
  toParentSummary,
  type HoldoutBearingField,
  type ParentSafeField,
  type ParentSummary,
} from "./summary.ts";

export { runRole, runRoleRaw, type RunRoleSpec } from "./roleClient.ts";

export { roleWorkerMain } from "./roleWorker.ts";

export {
  mapBounded,
  type BoundedOptions,
  type BoundedResults,
  type BoundedState,
} from "./bounded.ts";

export {
  runRolesConcurrently,
  type PoolOptions,
  type PoolResults,
  type RoleJob,
  type RoleJobResult,
} from "./pool.ts";
