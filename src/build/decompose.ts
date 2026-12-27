import type { Ctx } from "../context.ts";
import { runSession } from "../sdk/session.ts";
import { idleTimeoutMs } from "../config.ts";
import type { RunResult, RunSessionParams } from "../sdk/session.ts";
import { readOnlyGuard } from "../sdk/guard.ts";
import { loadForbidRolePrompt, makeHoldoutReadDecider } from "./holdout.ts";
import { holdoutFreeCwd } from "./readscope.ts";
import { extractJson } from "../util/extract.ts";
import { readJson, readText, writeJson, exists } from "../util/io.ts";
import { info, warn } from "../util/log.ts";
import type { WorkItem } from "./types.ts";
import { validateDepGraph } from "./depGraph.ts";
import { assignSafeIds } from "../util/safeId.ts";
import { mergedBuildEnv } from "./env.ts";

/** Read the frozen plan and produce items.json. Idempotent unless force is set.
 *  `workspaceDir` (the worktree for an isolated build, else `ctx.root`) selects a holdout-free cwd;
 *  `runSessionFn` is an injectable seam for tests (mirrors generateItem). Both default to today's
 *  behavior (`cwd: ctx.root`, real `runSession`). */
export async function decompose(
  ctx: Ctx,
  traceDir: string,
  force = false,
  workspaceDir?: string,
  runSessionFn?: (p: RunSessionParams) => Promise<RunResult>
): Promise<WorkItem[]> {
  const run = runSessionFn ?? runSession;
  const cwd = holdoutFreeCwd(ctx, workspaceDir ?? ctx.root);
  if (!force && exists(ctx.paths.workitemsFile)) {
    const existing = await readJson<WorkItem[]>(ctx.paths.workitemsFile);
    if (existing && existing.length) {
      info(`Using existing decomposition (${existing.length} items).`);
      // A hand-edited (or pre-validation) items.json gets the same id + graph checks, sanitized in
      // memory only — the file is the human's to fix, so it's left as written.
      const safe = sanitizeIds(existing);
      return sanitizeGraph(existing.map((it, i) => ({ ...it, id: safe.ids[i]!, dependsOn: safe.dependsOn[i]! })));
    }
  }

  const plan = (await readText(ctx.paths.frozenPlan)) ?? (await readText(ctx.paths.plan)) ?? "";
  const map = await readText(ctx.paths.frozenMap);
  const role = ctx.config.roles.decomposer;

  // Hybrid builds: when a local generator is configured, let the decomposer route trivially-simple
  // items to it. Omit the field entirely otherwise so it never appears spuriously.
  const hasLocal = !!ctx.config.roles.generatorLocal;
  const genFieldDoc = hasLocal
    ? `, gen (OPTIONAL).
Set "gen": "local" ONLY for a trivially-simple, mechanical, low-risk item that a small local
model can do reliably — pure scaffolding, a tiny config/manifest file, a boilerplate data
struct, a one-function utility with no tricky APIs. OMIT it (defaults to the main generator)
for anything needing real design, cross-file reasoning, unfamiliar/tricky APIs, or care.
Default to omitting — tag only the genuinely trivial.`
    : `.`;

  const task = `Decompose this frozen plan into work items.

FROZEN PLAN:
---
${plan}
---
${map ? `CODEBASE_MAP (existing project — conform to this):\n---\n${map.slice(0, 6000)}\n---\n` : ""}
Output ONLY a fenced \`\`\`json block: an array of objects with fields:
  id (e.g. "item-001"), title, summary, dependsOn (array of ids), rationale, relevantPaths (OPTIONAL
  array of repo-relative file paths most relevant to this item; the generator prefers these seams of
  the codebase map — omit when unsure, never invent paths)${genFieldDoc}
Order matters: earlier items should not depend on later ones.`;

  info("Decomposing frozen plan into work items…");
  const res = await run({
    role: "decomposer",
    idleTimeoutMs: idleTimeoutMs(ctx.config.build),
    prompt: task,
    // Seeded/editable/reflectable like every other role prompt (.sparra/prompts/decomposer.md).
    systemPrompt: await loadForbidRolePrompt(ctx, "decomposer"),
    backend: role.backend,
    model: role.model,
    effort: role.effort,
    cwd,
    tools: ["Read", "Glob", "Grep"],
    env: mergedBuildEnv(ctx.config),
    // Forbid role: run in a holdout-free cwd (the worktree when building isolated; else ctx.root).
    // Keep the deny-decider attached (tracking THAT cwd) as defense-in-depth on hooks-aware backends.
    ...readOnlyGuard(ctx, { extraDeny: [makeHoldoutReadDecider(ctx, cwd)] }),
    maxTurns: 20,
    traceDir,
    traceSeq: 1,
  });
  // A refused session is not an empty decomposition: returning [] would mark the build `done` with
  // zero items. Fail loudly instead — nothing is written, and a re-run decomposes again.
  if (res.sessionNotStarted) {
    throw new Error(
      `Decomposer session was not started (${res.sessionNotStarted.reason}). No work items were written; fix the cause and re-run \`sparra build\`.`
    );
  }

  const items = extractJson<WorkItem[]>(res.resultText);
  if (!items || !Array.isArray(items) || items.length === 0) {
    warn("Decomposition produced no parseable items; check the trace.");
    return [];
  }
  // Normalize ids/fields. An id becomes a path component (contract/verdict/review/stop-report/ledger),
  // so only a single safe segment survives; anything else gets a collision-free `item-NNN` fallback
  // and `dependsOn` follows the remap (the shared `assignSafeIds`).
  const safe = sanitizeIds(items);
  const all: WorkItem[] = items.map((it, i) => ({
    id: safe.ids[i]!,
    title: it.title ?? `Item ${i + 1}`,
    summary: it.summary ?? "",
    dependsOn: safe.dependsOn[i]!,
    rationale: it.rationale ?? "",
    // Only honor the tag when a local generator is configured; never invent it otherwise.
    ...(hasLocal && it.gen === "local" ? { gen: "local" as const } : {}),
    // Keep relevantPaths only when it's a non-empty array of strings; omit otherwise (never invent).
    ...(Array.isArray(it.relevantPaths) && it.relevantPaths.length > 0 && it.relevantPaths.every((p) => typeof p === "string")
      ? { relevantPaths: it.relevantPaths as string[] }
      : {}),
  }));
  // Code-side item-count clamp (build.maxItems, 0 = no cap): the prompt asks for a coarse
  // decomposition, but a model that over-splits anyway is clamped here so a runaway
  // decomposition can't multiply contract/build cost. Order matters, so the head is kept; a kept
  // item's edge to a dropped item is STRIPPED (named in a warning) — never kept dangling.
  let clamped = all;
  const maxItems = ctx.config.build.maxItems;
  if (maxItems > 0 && all.length > maxItems) {
    warn(`Decomposer produced ${all.length} items — clamping to build.maxItems (${maxItems}); dropping the last ${all.length - maxItems}.`);
    const dropped = new Set(all.slice(maxItems).map((it) => it.id));
    const keptIds = new Set(all.slice(0, maxItems).map((it) => it.id));
    clamped = all.slice(0, maxItems).map((it) => {
      const gone = it.dependsOn.filter((d) => dropped.has(d) && !keptIds.has(d));
      if (!gone.length) return it;
      warn(`${it.id}: stripped dependency on ${gone.join(", ")} — dropped by the build.maxItems (${maxItems}) clamp.`);
      return { ...it, dependsOn: it.dependsOn.filter((d) => !gone.includes(d)) };
    });
  }
  const normalized = sanitizeGraph(clamped);
  await writeJson(ctx.paths.workitemsFile, normalized);
  info(`Decomposed into ${normalized.length} work items.`);
  return normalized;
}

/** Replace every unsafe item id (see `src/util/safeId.ts`), warning once per replacement. */
function sanitizeIds(items: ReadonlyArray<{ id?: unknown; dependsOn?: unknown }>) {
  const safe = assignSafeIds(items, "item");
  for (const w of safe.warnings) warn(`work-item ids: ${w}`);
  return safe;
}

/** Validate the dependency graph (unknown/self/duplicate ids, cycles — see depGraph.ts), warn once
 *  per defect, and return the sanitized items in their original order. */
function sanitizeGraph(items: WorkItem[]): WorkItem[] {
  const report = validateDepGraph(items);
  for (const w of report.warnings) warn(`work-item graph: ${w}`);
  return report.items;
}
