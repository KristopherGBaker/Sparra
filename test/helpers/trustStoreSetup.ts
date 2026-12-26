import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

/**
 * Vitest setup (both projects): point `SPARRA_TRUST_FILE` at a per-test-file temp store, so no test
 * — nor any CLI/tsx subprocess a test spawns, which inherits this env — ever reads or writes the
 * operator's real user trust store (`src/trust.ts`). Always overridden, even when the outer env
 * already sets it. Nothing is pre-trusted here: `sparra init` records its own written config into
 * this temp store, and the trust-gate tests exercise the untrusted path explicitly.
 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-trust-test-"));
process.env.SPARRA_TRUST_FILE = path.join(dir, "trust.json");
// Same rule for the user-level simulator-pool reservation dir (src/build/simulatorPool.ts): no test
// ever reads or writes the operator's real reservations.
process.env.SPARRA_SIMULATOR_RESERVATIONS_DIR = path.join(dir, "simulators");
// Same rule for the user-level gate slot (src/build/gateSlot.ts, `build.serialGates`). The nesting
// marker a gated parent puts on this suite's env is dropped too: every slot a test takes lives in the
// temp dir above, so it can never wait on the parent's real slot, and the "marker absent" checks hold.
process.env.SPARRA_GATE_SLOT_DIR = path.join(dir, "gate-slot");
delete process.env.SPARRA_GATE_SLOT_HELD;
// And no test ever finds (or runs) the operator's real Touchstone (src/build/touchstoneLease.ts):
// the default PATH / app-bundle lookup is off; Touchstone tests inject their own discovery.
process.env.SPARRA_TOUCHSTONE_DISCOVERY = "off";
// And no test (nor a spawned CLI) ever walks the real temp dirs for build folders
// (src/build/tempBuildDirs.ts): the default roots are off; temp-listing tests inject mkdtemp roots.
process.env.SPARRA_TEMP_BUILD_DIRS_ROOTS = "off";

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});
