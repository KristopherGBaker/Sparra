import type { RoleConfig } from "../config.ts";
import type { RunResult, RunSessionParams } from "../sdk/session.ts";
import { extractJson } from "../util/extract.ts";
import type { BrainDecision, DecisionRequest } from "./decision.ts";

/**
 * `src/conduct/brain.ts` — the conductor brain for `sparra conduct`'s `hybrid` mode.
 *
 * The brain replicates an experienced human conducting /sparra-loop: at a judgment point it picks
 * one offered option. It runs IN-PROCESS via an injectable `runSessionFn` (real {@link runSession}
 * in production, a scripted fake in tests) and answers with STRICT JSON, re-asking ONCE on malformed
 * output (the `build.jsonReask` pattern) before giving up (→ the caller's deterministic fallback).
 * (The turn-by-turn `llm` drive mode was removed 2026-11-27; `hybrid` is the only brain.)
 *
 * HOLDOUT WALL: the brain sees ONLY holdout-safe material — the `DecisionRequest` it is handed
 * carries `ParentSummary`-derived scalars, the brief/contract it authored, and run state. It never
 * receives holdout text, an evaluator trace, or a raw verdict.
 */

export interface BrainDeps {
  runSessionFn: (p: RunSessionParams) => Promise<RunResult>;
  role: RoleConfig;
  systemPrompt: string;
  /** A holdout-free cwd for the read-only brain session (e.g. the run dir). */
  cwd: string;
  traceDir: string;
  /** Re-ask once on malformed JSON (mirrors `build.jsonReask`). */
  jsonReask: boolean;
  env?: Record<string, string>;
  /** Test seam: every prompt the brain sends is passed here (holdout-safety assertions). */
  onPrompt?: (prompt: string) => void;
}

const ANSWER_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["answer"],
  properties: {
    answer: { type: "string" },
    rationale: { type: "string" },
  },
};

/** The conductor brain: `judge` a judgment point. */
export interface Brain {
  judge(req: DecisionRequest): Promise<BrainDecision | undefined>;
}

/** Build a brain over an injectable `runSessionFn`. */
export function makeBrain(deps: BrainDeps): Brain {
  let seq = 0;

  /** Run one strict-JSON ask, re-asking ONCE (same session) on malformed output. */
  async function ask(prompt: string, valid: (a: string) => boolean): Promise<BrainDecision | undefined> {
    deps.onPrompt?.(prompt);
    const first = await session(prompt);
    let parsed = parse(first);
    if ((!parsed || !valid(parsed.answer)) && deps.jsonReask && !first.limitHit) {
      const reaskPrompt =
        "Your previous reply was not valid JSON matching the required shape. Re-emit ONLY a single " +
        'fenced json block: { "answer": "<one offered option>", "rationale": "<one sentence>" }.';
      deps.onPrompt?.(reaskPrompt);
      const second = await session(reaskPrompt, first.sessionId);
      parsed = parse(second);
    }
    if (!parsed || !valid(parsed.answer)) return undefined;
    return parsed;
  }

  function session(prompt: string, resume?: string): Promise<RunResult> {
    seq += 1;
    return deps.runSessionFn({
      role: "conductor",
      prompt,
      systemPrompt: deps.systemPrompt,
      backend: deps.role.backend,
      model: deps.role.model,
      effort: deps.role.effort,
      cwd: deps.cwd,
      tools: [],
      readOnly: true,
      outputSchema: ANSWER_SCHEMA,
      ...(deps.env ? { env: deps.env } : {}),
      ...(resume ? { resume } : {}),
      traceDir: deps.traceDir,
      traceSeq: seq,
    });
  }

  return {
    async judge(req: DecisionRequest): Promise<BrainDecision | undefined> {
      return ask(buildJudgePrompt(req), (a) => req.options.includes(a));
    },
  };
}

/** Parse the brain's structured or fenced-JSON reply into a {@link BrainDecision}. */
function parse(res: RunResult): BrainDecision | undefined {
  const raw =
    (res.structured as BrainDecision | undefined) ?? extractJson<BrainDecision>(res.resultText) ?? undefined;
  if (!raw || typeof raw.answer !== "string") return undefined;
  const out: BrainDecision = { answer: raw.answer };
  if (typeof raw.rationale === "string") out.rationale = raw.rationale;
  return out;
}

/** A holdout-safe prompt for a judgment point. */
export function buildJudgePrompt(req: DecisionRequest): string {
  const ctxLines = req.context
    ? Object.entries(req.context).map(([k, v]) => `- ${k}: ${String(v)}`)
    : [];
  return [
    `Judgment point [${req.kind}] on unit ${req.unit}.`,
    req.question,
    `Options (pick exactly one): ${req.options.join(", ")}.`,
    ...(ctxLines.length > 0 ? ["Signals:", ...ctxLines] : []),
    `Answer JSON: { "answer": "<option>", "rationale": "<one sentence>" }.`,
  ].join("\n");
}
