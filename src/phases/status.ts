import path from "node:path";
import type { Ctx } from "../context.ts";
import { banner, color, detail, info } from "../util/log.ts";
import { exists } from "../util/io.ts";
import { isSafeId } from "../util/safeId.ts";
import { buildAttemptLedgerPath, readAttemptLedger, renderAttemptLine } from "../build/attemptLedger.ts";

const NEXT: Record<string, string> = {
  init: "sparra orient   (existing) or   sparra plan   (greenfield)",
  orient: "sparra orient   → maps the codebase to CODEBASE_MAP.md",
  plan: "sparra plan   → collaborative interview; then  sparra freeze",
  prototype: "sparra plan / sparra prototype / sparra freeze",
  frozen: "sparra build   → start the autonomous generator/evaluator loop",
  build: "sparra build   → resume the autonomous build",
  done: "sparra reflect   → improve prompts;  or  sparra batch -k N",
};

export function cmdStatus(ctx: Ctx, opts: { attempts?: boolean } = {}): void {
  const s = ctx.store.data;
  banner("sparra status");
  info(`mode:  ${color.bold(s.mode)}`);
  info(`phase: ${color.bold(s.phase)}`);
  detail(`created ${s.createdAt}  ·  updated ${s.updatedAt}`);

  detail(`CODEBASE_MAP.md: ${exists(ctx.paths.codebaseMap) ? "yes" : "—"}   PLAN.md: ${exists(ctx.paths.plan) ? "yes" : "—"}   frozen: ${s.freeze.frozenAt ? s.freeze.frozenAt : "—"}`);
  if (s.planning.turns) detail(`planning turns: ${s.planning.turns}`);

  const items = Object.entries(s.build.items);
  if (items.length) {
    process.stdout.write(`\n${color.bold("work items:")}\n`);
    for (const [id, it] of items) {
      const mark =
        it.status === "passed"
          ? color.green("✓")
          : it.status === "failed"
          ? color.red("✗")
          : it.status === "abandoned"
          ? color.gray("⊘")
          : it.status === "blocked"
          ? color.gray("⊣")
          : color.yellow("•");
      // A blocked item was never attempted — name the dependency that did not pass.
      const blockedBy = it.status === "blocked" ? ` by ${(it.blockedBy ?? []).join(", ") || "a dependency"}` : "";
      detail(`${mark} ${id} — ${it.status}${blockedBy} (round ${it.round}, pivots ${it.pivots}, score ${it.lastScore ?? "-"})`);
      // `--attempts`: the durable per-round lineage ledger for this item, one compact line per record
      // (round, kind, lineage ref, score/verdict-or-unevaluated, decision, reason). Default output stays
      // compact — no per-round dump unless the flag is set. A missing ledger renders nothing (not an error).
      // A tampered state.json key that is not a safe id never reaches a path helper (they throw).
      if (opts.attempts && s.build.runId && isSafeId(id)) {
        const records = readAttemptLedger(buildAttemptLedgerPath(ctx.paths, s.build.runId, id));
        for (const r of records) detail(`    ${renderAttemptLine(r)}`);
      }
      // Terminal non-pass item: name its structured stop report when one was written (older runs
      // without a report render no marker — absence is never an error).
      // (`blocked` never writes a report of its own today; listed so the terminal set stays complete.)
      const nonPass = it.status === "failed" || it.status === "abandoned" || it.status === "budget_exceeded" || it.status === "blocked";
      if (nonPass && s.build.runId && isSafeId(id)) {
        const reportPath = ctx.paths.stopReportFile(s.build.runId, id);
        if (exists(reportPath)) detail(`    stop report: ${path.relative(ctx.root, reportPath)}`);
      }
    }
    if (s.build.runId) detail(`run: ${s.build.runId}  traces: ${path.relative(ctx.root, ctx.paths.traceDir(s.build.runId))}`);
    // A RUN cap stopped the last build — distinct from normal completion; resumable once raised.
    const rs = s.build.runStop;
    if (rs) {
      const untouched = items.filter(([, it]) => it.status === "pending").length;
      detail(
        color.yellow(
          `stopped by run cap: ${rs.cap} (${rs.capValue}) — halted ${rs.haltedItem}; ${untouched} item(s) untouched; re-run \`sparra build\` after raising the cap`
        )
      );
      if (s.build.runId) {
        const runReport = ctx.paths.runStopReportFile(s.build.runId);
        if (exists(runReport)) detail(`run stop report: ${path.relative(ctx.root, runReport)}`);
      }
    }
    if (s.build.branch) detail(`branch: ${s.build.branch}`);
    // Auto-restart: show a paused build as "waiting", not hung.
    if (s.build.waitingUntil && s.build.waitingUntil > Date.now()) {
      detail(color.yellow(`paused on a provider limit — resumes ~${new Date(s.build.waitingUntil).toLocaleTimeString()} (re-run \`sparra build\` to resume now)`));
    } else {
      const limited = Object.entries(s.build.limitedRoles ?? {}).filter(([, until]) => until > Date.now());
      if (limited.length) detail(color.yellow(`backends in a limit window: ${limited.map(([k, until]) => `${k} (until ~${new Date(until).toLocaleTimeString()})`).join(", ")}`));
    }
  }

  process.stdout.write(`\n${color.bold("next:")} ${NEXT[s.phase] ?? "—"}\n`);
}
