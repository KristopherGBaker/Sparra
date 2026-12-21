import type { Verdict } from "../../src/build/types.ts";

/**
 * The Silverpoint shape (project-feedback 2026-12-21 #8): 24 assertions, 22 of them un-run, the model
 * saying `pass` at 80.1 (default weights .25/.15/.3/.3 over 81/75/81/81) against the 75 threshold.
 * Ids 1..total; the LAST `unrun` ids are un-run (and `pass: false`), the rest pass — so the runnable
 * ones all pass and the functionality anchor never caps the score.
 */
export const SILVERPOINT = { total: 24, unrun: 22, weightedTotal: 80.1 } as const;

const ids = (total: number) => Array.from({ length: total }, (_, i) => i + 1);
const unrunIds = (total: number, unrun: number) => ids(total).slice(total - unrun);

/** The evaluator's raw fenced JSON verdict for `unrun`/`total` un-run assertions. */
export function unrunVerdictJson(total: number, unrun: number, verdict: "pass" | "fail" = "pass", exerciseStatus = "mixed"): string {
  const un = new Set(unrunIds(total, unrun));
  const assertions = ids(total).map((id) => ({ id, pass: !un.has(id), evidence: un.has(id) ? "could not run" : "ok" }));
  const body = {
    assertions,
    unrunAssertionIds: [...un],
    scores: { design: 81, originality: 75, craft: 81, functionality: 81 },
    verdict,
    exerciseStatus,
    blocking: [],
    notes: "swift test stopped compiling the manifest",
  };
  return "```json\n" + JSON.stringify(body) + "\n```";
}

/** The same shape as a parsed `Verdict` (for the pure pivot / best-round / build-loop checks). */
export function unrunVerdict(total: number, unrun: number, over: Partial<Verdict> = {}): Verdict {
  const un = new Set(unrunIds(total, unrun));
  return {
    assertions: ids(total).map((id) => ({ id, pass: !un.has(id), evidence: un.has(id) ? "could not run" : "ok" })),
    unrunAssertionIds: [...un],
    scores: { design: 81, originality: 75, craft: 81, functionality: 81 },
    weightedTotal: SILVERPOINT.weightedTotal,
    verdict: "pass",
    exerciseStatus: "mixed",
    blocking: [],
    notes: "",
    ...over,
  };
}
