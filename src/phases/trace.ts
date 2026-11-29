import type { Ctx } from "../context.ts";
import { err, raw } from "../util/log.ts";
import {
  buildTraceReport,
  describeCandidate,
  realLineageDeps,
  renderTraceReport,
  resolveTraceTarget,
  type LineageDeps,
} from "../lineage.ts";

/**
 * `sparra trace <target> [--json]` — ZERO-SPEND, READ-ONLY lineage for one build item or loop unit
 * (the join lives in `src/lineage.ts`). `<target>` is a commit-ish (its `Sparra-Item` trailer names
 * the build item, a `Sparra-Unit: … · loop <loopId>` trailer the loop unit; an old `· conduct` one
 * reports the commit + trailer only), a build item / loop unit id, or `<id>@<runId>` /
 * `<unit>@<loopId>` when an id is ambiguous across build runs and loops. Paths/metadata only — never
 * verdict/contract/brief/trace/holdout bodies.
 */

export const TRACE_USAGE = "usage: sparra trace <commit-ish | id | id@runId | unit@loopId> [--json]";

export type TraceInvocation = { kind: "ok"; target: string; json: boolean } | { kind: "usage-error"; error: string };

/**
 * Classify a `trace` invocation (pure). `positionals` is the raw argv positional list INCLUDING the
 * leading `trace` verb. CLOSED rule: exactly one positional target, `--json` (a bare boolean) the only
 * flag — anything else is a usage error (fail-closed; a read-only surface never silently ignores a flag).
 */
export function parseTraceArgs(positionals: string[], flags: Record<string, unknown>): TraceInvocation {
  if (flags["json"] !== undefined && flags["json"] !== true) {
    return { kind: "usage-error", error: `trace: --json is a boolean flag and takes no value (${TRACE_USAGE})` };
  }
  const badFlag = Object.keys(flags).find((k) => k !== "json");
  if (badFlag !== undefined) {
    return { kind: "usage-error", error: `trace: unknown flag --${badFlag} (read-only, zero-spend; ${TRACE_USAGE})` };
  }
  const targets = positionals.slice(1);
  if (targets.length !== 1 || !targets[0]) {
    return {
      kind: "usage-error",
      error: `trace: expected exactly one target, got ${targets.length} (${TRACE_USAGE})`,
    };
  }
  return { kind: "ok", target: targets[0], json: flags["json"] === true };
}

export interface TraceCmdDeps {
  lineage?: LineageDeps;
  /** stdout writer (default: the phase logger's passthrough). */
  stdout?: (s: string) => void;
  /** stderr line writer (default: the phase logger's error line). */
  stderr?: (s: string) => void;
}

/** CLI adapter: usage errors, resolution failures and ambiguity → exit 1 (stderr only, stdout empty);
 *  a resolved target → exit 0 with the report (human, or one JSON object under `--json`). Returns the
 *  exit code and sets `process.exitCode` on failure. */
export async function cmdTrace(ctx: Ctx, parsed: TraceInvocation, deps: TraceCmdDeps = {}): Promise<number> {
  const out = deps.stdout ?? raw;
  const errOut = deps.stderr ?? err;
  const fail = (msg: string): number => {
    errOut(msg);
    process.exitCode = 1;
    return 1;
  };
  if (parsed.kind === "usage-error") return fail(parsed.error);

  const lineage = deps.lineage ?? realLineageDeps;
  const res = resolveTraceTarget(ctx.root, parsed.target, lineage);
  if (res.kind === "error") return fail(res.error);
  if (res.kind === "ambiguous") {
    return fail(
      `trace: "${parsed.target}" is ambiguous — qualify it as <id>@<runId> (or <unit>@<loopId>):\n` +
        res.candidates.map((c) => `  ${describeCandidate(c)}`).join("\n"),
    );
  }
  const report = buildTraceReport({ root: ctx.root, input: parsed.target, resolution: res, deps: lineage });
  out(parsed.json ? JSON.stringify(report, null, 2) + "\n" : renderTraceReport(report) + "\n");
  return 0;
}
