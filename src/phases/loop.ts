import { contractHashOf, loopTrailerLine } from "../lineage.ts";
import { loopLedgerPath, newestContractPath, parseLoopLedger, validateLoopRef } from "../loopLedger.ts";
import { readBytesSync, readTextSync } from "../util/io.ts";
import { err, raw } from "../util/log.ts";

/**
 * `sparra loop trailer <loopId> <unitId> [--contract <path>]` — ZERO-SPEND: print the
 * `Sparra-Unit: <unit> · loop <loopId>[ · contract sha256:<hex>]` line a `/sparra-loop` conductor
 * appends to a unit's commit message, so `sparra trace` can follow the commit to the loop's ledger.
 * Without `--contract` the hash comes from the newest contract path the loop ledger recorded for the
 * unit (none → no hash segment). It reads at most the ledger and one contract (bytes, hashed only),
 * never runs git, never commits and never launches a model.
 */

export const LOOP_USAGE = "usage: sparra loop trailer <loop-id> <unit-id> [--contract <path>]";

export type LoopInvocation =
  | { kind: "trailer"; loopId: string; unitId: string; contract?: string }
  | { kind: "usage-error"; error: string };

/** Classify a `loop` invocation (pure). `positionals` includes the leading `loop` verb. CLOSED rule:
 *  `trailer` + exactly two ids; `--contract <path>` the only flag. */
export function parseLoopArgs(positionals: string[], flags: Record<string, unknown>): LoopInvocation {
  const [, sub, ...rest] = positionals;
  if (sub !== "trailer") return { kind: "usage-error", error: `loop: unknown subcommand ${JSON.stringify(sub ?? "")} (${LOOP_USAGE})` };
  const badFlag = Object.keys(flags).find((k) => k !== "contract");
  if (badFlag !== undefined) return { kind: "usage-error", error: `loop trailer: unknown flag --${badFlag} (${LOOP_USAGE})` };
  if (flags.contract !== undefined && typeof flags.contract !== "string") {
    return { kind: "usage-error", error: `loop trailer: --contract takes one path (${LOOP_USAGE})` };
  }
  if (rest.length !== 2) return { kind: "usage-error", error: `loop trailer: expected <loop-id> <unit-id>, got ${rest.length} argument(s) (${LOOP_USAGE})` };
  const [loopId, unitId] = rest as [string, string];
  return { kind: "trailer", loopId, unitId, ...(typeof flags.contract === "string" ? { contract: flags.contract } : {}) };
}

export interface LoopCmdDeps {
  readText?: (p: string) => string | null;
  readBytes?: (p: string) => Uint8Array | null;
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
}

/** CLI adapter: a usage error, an unsafe id or an unreadable `--contract` → exit 1 (stderr only,
 *  stdout empty); otherwise exit 0 with exactly one trailer line on stdout. */
export function cmdLoop(root: string, parsed: LoopInvocation, deps: LoopCmdDeps = {}): number {
  const errOut = deps.stderr ?? err;
  const fail = (msg: string): number => {
    errOut(msg);
    process.exitCode = 1;
    return 1;
  };
  if (parsed.kind === "usage-error") return fail(parsed.error);
  try {
    validateLoopRef({ id: parsed.loopId, unit: parsed.unitId });
  } catch (e) {
    return fail(`loop trailer: ${(e as Error).message}`);
  }
  const readBytes = deps.readBytes ?? readBytesSync;
  let hash: string | null = null;
  if (parsed.contract !== undefined) {
    const bytes = readBytes(parsed.contract);
    if (bytes === null) return fail(`loop trailer: --contract ${parsed.contract} is not readable`);
    hash = contractHashOf(bytes);
  } else {
    const records = parseLoopLedger((deps.readText ?? readTextSync)(loopLedgerPath(root, parsed.loopId)));
    const recorded = records ? newestContractPath(records, parsed.unitId) : null;
    const bytes = recorded ? readBytes(recorded) : null;
    if (bytes !== null) hash = contractHashOf(bytes);
  }
  (deps.stdout ?? raw)(`${loopTrailerLine(parsed.loopId, parsed.unitId, hash)}\n`);
  return 0;
}
