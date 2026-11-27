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

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});
