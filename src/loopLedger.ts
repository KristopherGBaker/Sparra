import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { readBytesSync } from "./util/io.ts";
import { warn } from "./util/log.ts";
import { containedJoin, isSafeId, SAFE_ID_MAX } from "./util/safeId.ts";

/**
 * `src/loopLedger.ts` — the per-loop ledger for the host-conductor path (`/sparra-loop`).
 *
 * A project accumulates many loops (one per feature or batch of units), each in its own
 * `.sparra/loop/<loopId>/` dir: the conductor-written `PLAN.md` and this runner-written
 * `ledger.jsonl`. When a role-run is given `loop: { id, unit }` (`run_role`) or
 * `--loop <id> --loop-unit <id>` (`sparra role run` / `sparra eval`), the runner appends ONE JSON line
 * per role-run under the PROJECT root — also when the role ran in a worktree.
 *
 * PATHS AND METADATA ONLY: a record never carries verdict, contract, brief, report or holdout text,
 * and never a holdout path (the contract's bytes are only HASHED). Writing is best-effort: a failure
 * never throws and leaves the verdict/report/session fields intact — `appendLoopLedger` returns the
 * error and its code, and the runner adds ONE `errors` entry naming the ledger (an unrecorded run
 * is otherwise invisible to the next loop step that reads the ledger).
 *
 * Every path under `.sparra/loop/` is built with `containedJoin`, and both ids pass `isSafeId`
 * before anything runs (`validateLoopRef`).
 */

export const LOOP_LEDGER_BASENAME = "ledger.jsonl";
export const LOOP_PLAN_BASENAME = "PLAN.md";

/** The loop a role-run belongs to: the loop dir id and the unit within it. */
export interface LoopRef {
  id: string;
  unit: string;
}

/** One role-run in a loop's ledger. Optional fields are omitted when absent, never `null`. */
export interface LoopLedgerRecord {
  v: 1;
  at: string;
  loop: string;
  unit: string;
  role: string;
  backend: string;
  model: string;
  sessionId: string;
  ok: boolean;
  costUsd: number;
  verdictPath?: string;
  critiquePath?: string;
  outPath?: string;
  /** Generator only: the runner-persisted report under gen-reports/. A loop evaluator run with no
   *  explicit `reportPath` defaults to the unit's newest one ({@link newestGeneratorReportPath}). */
  generatorReportPath?: string;
  /** The run carried a non-blank conductor `addendum` — its PRESENCE and sha256 only, never its text. */
  addendum?: true;
  addendumSha256?: string;
  contractPath?: string;
  /** `contractHashOf` of the contract's bytes after the run (`contract sha256:<hash>` grammar). */
  contractHash?: string;
  /** Generator only: `contractHashOf` of the contract text the role was GIVEN (set when non-empty).
   *  A loop evaluator compares it with the contract it grades against ({@link ContractDrift}). */
  contractReadHash?: string;
  /** The evaluator's verdict, when the role produced one. */
  pass?: boolean;
  score?: number;
  /** Evaluator only, when the conductor supplied evidence logs: how many assertions the judge graded
   *  from them (`0` when none). A count — never ids or log text. */
  conductorEvidenceCount?: number;
  sameModelGrade?: boolean;
  /** Evaluator only: the requested / effective evaluator mode and the `auto` reason (metadata). */
  evaluatorMode?: LoopEvaluatorMode;
  /** The pool simulator the run held (`exercise.ios.simulators`): name, UDID, seconds waited. */
  simulator?: LoopSimulator;
  /** The wait for a pool simulator expired (an environment outcome): seconds waited + holders. */
  simulatorUnavailable?: LoopSimulatorUnavailable;
}

export interface LoopSimulator {
  name: string;
  udid: string;
  waitSeconds: number;
  /** Touchstone (src/build/touchstoneLease.ts): lease held, booted by Touchstone, lease lost, the
   *  problem code. Booleans and a code only — never the lease handle. */
  touchstone?: { lease: boolean; booted: boolean; leaseLost?: true; problem?: string };
}

export interface LoopSimulatorUnavailable {
  waitedSeconds: number;
  holders: Array<{ name: string; udid: string; pid?: number; host?: string; role?: string; repo?: string; unknown?: string; client?: string }>;
}

/** The evaluator-mode metadata a ledger line carries — mode names + the fixed `auto` reason line. */
export interface LoopEvaluatorMode {
  requested: string;
  effective: string;
  reason?: string;
}

/** `<root>/.sparra/loop` — the parent of every loop dir. */
export function loopsDir(root: string): string {
  return path.join(root, ".sparra", "loop");
}

/** `<root>/.sparra/loop/<loopId>` (throws unless `loopId` is one safe segment). */
export function loopDirPath(root: string, loopId: string): string {
  return containedJoin(loopsDir(root), loopId);
}

/** `<root>/.sparra/loop/<loopId>/ledger.jsonl`. */
export function loopLedgerPath(root: string, loopId: string): string {
  return containedJoin(loopsDir(root), loopId, LOOP_LEDGER_BASENAME);
}

/** `<root>/.sparra/loop/<loopId>/PLAN.md` (written by the conductor, never by Sparra). */
export function loopPlanPath(root: string, loopId: string): string {
  return containedJoin(loopsDir(root), loopId, LOOP_PLAN_BASENAME);
}

function idProblem(what: string, v: unknown): string | null {
  if (isSafeId(v)) return null;
  return `${what} ${JSON.stringify(v ?? null)} is not a safe id (letters, digits, '.', '_', '-'; starts alphanumeric; no '..'; at most ${SAFE_ID_MAX} chars)`;
}

/**
 * Validate an optional loop reference. Absent → `undefined`; otherwise BOTH ids must pass the one
 * `isSafeId` validator, else this THROWS (callers run it pre-launch, before any backend call).
 */
export function validateLoopRef(loop: unknown): LoopRef | undefined {
  if (loop === undefined) return undefined;
  if (!loop || typeof loop !== "object") throw new Error("loop: expected { id, unit }");
  const { id, unit } = loop as { id?: unknown; unit?: unknown };
  const problem = idProblem("loop id", id) ?? idProblem("loop unit", unit);
  if (problem) throw new Error(`loop: ${problem}`);
  return { id: id as string, unit: unit as string };
}

/** What a ledger record is built from — a structural subset of `RoleRunRequest` / `RoleRunResult`, so
 *  nothing else (brief, holdout path, result text) is even in reach. */
export interface LoopRunInputs {
  contractPath?: string;
  /** Only HASHED into the record (`addendumSha256`); the text never rides into the ledger. */
  addendum?: string;
}
export interface LoopRunOutcome {
  ok: boolean;
  roleKind: string;
  backend: string;
  model: string;
  sessionId: string;
  costUsd: number;
  verdictPath?: string;
  critiquePath?: string;
  outPath?: string;
  generatorReportPath?: string;
  /** Generator only: the hash of the contract text the role was given (never the text). */
  contractReadHash?: string;
  verdict?: { verdict: "pass" | "fail"; weightedTotal: number; conductorEvidenceAssertionIds?: readonly unknown[] };
  sameModelGrade?: boolean;
  evaluatorMode?: LoopEvaluatorMode;
  simulator?: LoopSimulator;
  simulatorUnavailable?: LoopSimulatorUnavailable;
}

export interface LoopLedgerDeps {
  now?: () => Date;
  readBytes?: (file: string) => Uint8Array | null;
  /** Hash for the contract segment (injected so this module needs no import of `lineage.ts`). */
  hash: (bytes: Uint8Array) => string;
  append?: (file: string, line: string) => void;
}

const finite = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) ? n : 0);

/** Project one role-run onto the allowlisted ledger record. Pure apart from the contract read. */
export function loopLedgerRecord(loop: LoopRef, req: LoopRunInputs, res: LoopRunOutcome, deps: LoopLedgerDeps): LoopLedgerRecord {
  const rec: LoopLedgerRecord = {
    v: 1,
    at: (deps.now ?? (() => new Date()))().toISOString(),
    loop: loop.id,
    unit: loop.unit,
    role: res.roleKind,
    backend: res.backend,
    model: res.model,
    sessionId: res.sessionId,
    ok: res.ok,
    costUsd: finite(res.costUsd),
  };
  if (res.verdictPath) rec.verdictPath = path.resolve(res.verdictPath);
  if (res.critiquePath) rec.critiquePath = path.resolve(res.critiquePath);
  if (res.outPath) rec.outPath = path.resolve(res.outPath);
  if (res.generatorReportPath) rec.generatorReportPath = path.resolve(res.generatorReportPath);
  if (typeof req.addendum === "string" && req.addendum.trim()) {
    rec.addendum = true;
    rec.addendumSha256 = createHash("sha256").update(req.addendum, "utf8").digest("hex");
  }
  if (req.contractPath) {
    rec.contractPath = path.resolve(req.contractPath);
    const bytes = (deps.readBytes ?? readBytesSync)(rec.contractPath);
    if (bytes !== null) rec.contractHash = deps.hash(bytes);
  }
  if (res.roleKind === "generator" && typeof res.contractReadHash === "string" && res.contractReadHash) rec.contractReadHash = res.contractReadHash;
  if (res.verdict) {
    rec.pass = res.verdict.verdict === "pass";
    if (Number.isFinite(res.verdict.weightedTotal)) rec.score = res.verdict.weightedTotal;
    const lifted = res.verdict.conductorEvidenceAssertionIds;
    if (Array.isArray(lifted)) rec.conductorEvidenceCount = lifted.length;
  }
  if (typeof res.sameModelGrade === "boolean") rec.sameModelGrade = res.sameModelGrade;
  // Rebuilt from its three named string keys, so nothing else on the object rides into the ledger.
  const m = res.evaluatorMode;
  if (m && typeof m.requested === "string" && typeof m.effective === "string") {
    rec.evaluatorMode = { requested: m.requested, effective: m.effective, ...(typeof m.reason === "string" ? { reason: m.reason } : {}) };
  }
  // Rebuilt from named keys too (metadata only: simulator names/UDIDs, pids, roles, repo roots).
  const s = res.simulator;
  if (s) {
    rec.simulator = { name: s.name, udid: s.udid, waitSeconds: finite(s.waitSeconds) };
    const t = s.touchstone;
    if (t) {
      rec.simulator.touchstone = {
        lease: t.lease === true,
        booted: t.booted === true,
        ...(t.leaseLost === true ? { leaseLost: true as const } : {}),
        ...(typeof t.problem === "string" ? { problem: t.problem } : {}),
      };
    }
  }
  const u = res.simulatorUnavailable;
  if (u) {
    rec.simulatorUnavailable = {
      waitedSeconds: finite(u.waitedSeconds),
      holders: u.holders.map(({ name, udid, pid, host, role, repo, unknown, client }) => ({
        name,
        udid,
        ...(pid !== undefined ? { pid } : {}),
        ...(host !== undefined ? { host } : {}),
        ...(role !== undefined ? { role } : {}),
        ...(repo !== undefined ? { repo } : {}),
        ...(unknown !== undefined ? { unknown } : {}),
        ...(client !== undefined ? { client } : {}),
      })),
    };
  }
  return rec;
}

function defaultAppend(file: string, line: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, line);
}

/** The outcome of {@link appendLoopLedger}: the ledger file, and on failure the error + its code
 *  (`ENOSPC`, `EACCES`, …; absent for a code-less throw). */
export type LoopLedgerAppendOutcome = { ok: true; file: string } | { ok: false; file: string; error: string; code?: string };

/** Append one role-run to `<root>/.sparra/loop/<loopId>/ledger.jsonl`. Best-effort: never throws —
 *  on any failure it warns and returns the error and code, so the caller can surface it. */
export function appendLoopLedger(root: string, rec: LoopLedgerRecord, deps: Pick<LoopLedgerDeps, "append"> = {}): LoopLedgerAppendOutcome {
  let file = "";
  try {
    file = loopLedgerPath(root, rec.loop);
    (deps.append ?? defaultAppend)(file, `${JSON.stringify(rec)}\n`);
    return { ok: true, file };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    warn(`loop ledger: could not record the ${rec.role} run for ${rec.unit}@${rec.loop}: ${error} (the outcome is still returned)`);
    return { ok: false, file, error, ...(typeof code === "string" ? { code } : {}) };
  }
}

/** Tolerant ledger parse: blank and torn lines are skipped, non-object lines dropped. */
export function parseLoopLedger(text: string | null): LoopLedgerRecord[] | null {
  if (text === null) return null;
  const out: LoopLedgerRecord[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const rec = JSON.parse(t) as LoopLedgerRecord;
      if (rec && typeof rec === "object" && !Array.isArray(rec)) out.push(rec);
    } catch {
      // torn trailing line (crash mid-append) — skipped, never fatal
    }
  }
  return out;
}

/** The newest contract path the ledger recorded for `unit`, or null. */
export function newestContractPath(records: readonly LoopLedgerRecord[], unit: string): string | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r.unit === unit && typeof r.contractPath === "string" && r.contractPath) return r.contractPath;
  }
  return null;
}

/** The unit's newest `generator` record, or null. Other roles' later records are skipped; the scan
 *  STOPS at that record — an older generator record is never a fallback. */
export function newestGeneratorRecord(records: readonly LoopLedgerRecord[], unit: string): LoopLedgerRecord | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r.unit === unit && r.role === "generator") return r;
  }
  return null;
}

/** The fixed remedy every {@link ContractDrift} carries (no contract text, ever). */
export const CONTRACT_DRIFT_HINT =
  "the contract changed after its generator read it — run another generator round with the changed clauses in `addendum` (`--addendum`), " +
  "or restore the contract to the text the generator read";

/**
 * A contract file that differs from the text a generator was given: at the end of that generator run
 * (`generator-end`), or when a loop evaluator grades against a contract the unit's newest generator
 * did not read (`grade`). Reported only — it never changes a verdict. Paths, hashes and fixed text.
 */
export interface ContractDrift {
  stage: "generator-end" | "grade";
  contractPath: string;
  readHash: string;
  currentHash: string;
  hint: string;
}

/** The {@link ContractDrift} for two hashes of one contract, or undefined when they are equal. */
export function contractDriftOf(stage: ContractDrift["stage"], contractPath: string, readHash: string, currentHash: string): ContractDrift | undefined {
  if (readHash === currentHash) return undefined;
  return { stage, contractPath, readHash, currentHash, hint: CONTRACT_DRIFT_HINT };
}

/** The one human line for a {@link ContractDrift} (the persisted verdict and the CLI print it). */
export function contractDriftLine(d: ContractDrift): string {
  return `contract drift (${d.stage}): ${d.contractPath} was read as sha256:${d.readHash}, is now sha256:${d.currentHash} — ${d.hint}`;
}

/**
 * Grade time: compare the contract an evaluator is given (`currentHash`, of the text it receives) with
 * what the unit's NEWEST generator record read. Nothing when there is no such record, it has no
 * `contractReadHash` (an older ledger), it names another contract path, or the hashes are equal.
 */
export function gradeContractDrift(
  records: readonly LoopLedgerRecord[] | null,
  unit: string,
  contractPath: string,
  currentHash: string
): ContractDrift | undefined {
  const gen = records ? newestGeneratorRecord(records, unit) : null;
  const resolved = path.resolve(contractPath);
  if (!gen || gen.contractPath !== resolved || typeof gen.contractReadHash !== "string" || !gen.contractReadHash) return undefined;
  return contractDriftOf("grade", resolved, gen.contractReadHash, currentHash);
}

/** The `generatorReportPath` of the newest record for `unit` that carries one, or null. Later records
 *  without one (the unit's evaluator/reviewer runs) are skipped, never read as "no report". */
export function newestGeneratorReportPath(records: readonly LoopLedgerRecord[], unit: string): string | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r.unit === unit && typeof r.generatorReportPath === "string" && r.generatorReportPath) return r.generatorReportPath;
  }
  return null;
}
