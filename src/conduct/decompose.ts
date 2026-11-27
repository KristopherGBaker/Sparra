import type { Ctx } from "../context.ts";
import { runSession } from "../sdk/session.ts";
import type { RunResult, RunSessionParams } from "../sdk/session.ts";
import { readOnlyGuard } from "../sdk/guard.ts";
import { loadForbidRolePrompt, makeHoldoutReadDecider } from "../build/holdout.ts";
import { holdoutFreeCwd } from "../build/readscope.ts";
import { mergedBuildEnv } from "../build/env.ts";
import { extractJson } from "../util/extract.ts";
import { validateDepGraph } from "../build/depGraph.ts";
import { assignSafeIds } from "../util/safeId.ts";
import { info, warn } from "../util/log.ts";
import type { ConductUnit } from "./types.ts";

/**
 * `src/conduct/decompose.ts` — decompose a raw `sparra conduct "<prompt>"` into 1..N units.
 *
 * Mirrors `src/build/decompose.ts` (same forbid-role holdout-free cwd, read-only tools, injectable
 * `runSessionFn`) but is sourced from the PROMPT TEXT rather than the frozen plan — conduct has no
 * frozen plan. Small prompts may legitimately yield a single unit; over-splitting is clamped to
 * `maxUnits` (head kept, order preserved). Each unit keeps its `dependsOn`, validated by the shared
 * `src/build/depGraph.ts` so the scheduler only ever sees a clean, acyclic graph.
 */

/** The decomposer's raw JSON item shape (a subset of the build decomposer's). */
interface RawUnit {
  id?: string;
  title?: string;
  summary?: string;
  rationale?: string;
  dependsOn?: unknown;
}

export interface DecomposeConductOptions {
  prompt: string;
  /** Clamp to at most this many units (head kept). */
  maxUnits: number;
  /** Trace dir for the decomposer session. */
  traceDir: string;
}

/**
 * Run the `decomposer` role over the prompt and return the clamped, normalized unit list. Never
 * throws on a fresh repo — uses `loadPrompt` defaults and a holdout-free cwd like the build
 * decomposer. `runSessionFn` is injectable for tests (defaults to the real `runSession`).
 */
export async function decomposeConduct(
  ctx: Ctx,
  opts: DecomposeConductOptions,
  runSessionFn?: (p: RunSessionParams) => Promise<RunResult>,
): Promise<ConductUnit[]> {
  const run = runSessionFn ?? runSession;
  // Forbid role: run in a holdout-free cwd (ctx.root here — conduct reads the user's checkout).
  const cwd = holdoutFreeCwd(ctx, ctx.root);
  const role = ctx.config.roles.decomposer;

  const task = `Decompose this build request into a SMALL number of work units (aim for the coarsest
split that still isolates genuinely separable concerns — a small request may be ONE unit).

BUILD REQUEST:
---
${opts.prompt}
---

Output ONLY a fenced \`\`\`json block: an array of objects with fields:
  id (e.g. "unit-001"), title, summary (2-4 sentences of what this unit builds), rationale,
  dependsOn (array of the ids of units whose code this unit genuinely needs to build on; [] if none).
Units with no dependency between them run in parallel; a unit with dependsOn starts only after each
listed unit is accepted, on a tree that already contains their work. List REAL dependencies only —
every edge serializes the run. List a unit after the units it depends on. Do NOT exceed ${opts.maxUnits} units.`;

  info("Decomposing the prompt into work units…");
  const res = await run({
    role: "decomposer",
    prompt: task,
    systemPrompt: await loadForbidRolePrompt(ctx, "decomposer"),
    backend: role.backend,
    model: role.model,
    effort: role.effort,
    cwd,
    tools: ["Read", "Glob", "Grep"],
    env: mergedBuildEnv(ctx.config),
    ...readOnlyGuard(ctx, { extraDeny: [makeHoldoutReadDecider(ctx, cwd)] }),
    maxTurns: 20,
    traceDir: opts.traceDir,
    traceSeq: 1,
  });

  const raw = extractJson<RawUnit[]>(res.resultText);
  if (!raw || !Array.isArray(raw) || raw.length === 0) {
    warn("Decomposition produced no parseable units; check the trace.");
    return [];
  }

  // A unit id becomes a path component (`<runDir>/<id>/…`, briefs, ledgers), so only a single safe
  // segment survives — the SAME validator as the build decomposer; anything else (incl. `.`/`..`)
  // gets a collision-free `unit-NNN` fallback and `dependsOn` follows the remap.
  const safe = assignSafeIds(raw, "unit");
  for (const w of safe.warnings) warn(`conduct unit ids: ${w}`);
  const all: ConductUnit[] = raw.map((u, i) => {
    const title = u.title ?? `Unit ${i + 1}`;
    const summary = u.summary ?? "";
    const rationale = u.rationale ?? "";
    const brief = renderBrief({ prompt: opts.prompt, title, summary, rationale });
    return { id: safe.ids[i]!, title, summary, brief, dependsOn: safe.dependsOn[i]! };
  });

  // Clamp to --max-units (head kept, order preserved). A kept unit's edge to a DROPPED unit is
  // stripped (named in a warning) — never left dangling. Mirrors `src/build/decompose.ts`.
  const maxUnits = Math.max(1, opts.maxUnits);
  let clamped = all;
  if (all.length > maxUnits) {
    warn(`Decomposer produced ${all.length} units — clamping to --max-units (${opts.maxUnits}).`);
    const dropped = new Set(all.slice(maxUnits).map((u) => u.id));
    const keptIds = new Set(all.slice(0, maxUnits).map((u) => u.id));
    clamped = all.slice(0, maxUnits).map((u) => {
      const gone = u.dependsOn.filter((d) => dropped.has(d) && !keptIds.has(d));
      if (!gone.length) return u;
      warn(`${u.id}: stripped dependency on ${gone.join(", ")} — dropped by the --max-units (${opts.maxUnits}) clamp.`);
      return { ...u, dependsOn: u.dependsOn.filter((d) => !gone.includes(d)) };
    });
  }

  // Validate the unit graph with the SAME policies as build (unknown/self/duplicate dropped, cycles
  // broken deterministically), one named warning per defect.
  const report = validateDepGraph(clamped);
  for (const w of report.warnings) warn(`conduct unit graph: ${w}`);
  return report.items;
}

/** Render a unit's brief file text from its decomposed fields + the originating prompt. */
function renderBrief(parts: {
  prompt: string;
  title: string;
  summary: string;
  rationale: string;
}): string {
  return (
    `# ${parts.title}\n\n` +
    `${parts.summary}\n\n` +
    (parts.rationale ? `## Rationale\n\n${parts.rationale}\n\n` : "") +
    `## Originating request\n\n${parts.prompt}\n`
  );
}
