/**
 * `evaluator.mode` (`src/build/evaluatorMode.ts`): the pure per-attempt resolver, the prompt clause
 * and the verdict line. No I/O, no sessions.
 */
import { describe, it, expect } from "vitest";
import {
  AUTO_REASON_IN_PROCESS_MCP,
  AUTO_REASON_NO_EVIDENCE_COMMANDS,
  AUTO_REASON_NO_IN_PROCESS_MCP,
  autoReasonMechanism,
  autoReasonNoCommands,
  autoReasonSandboxedSwift,
  evaluatorModeClause,
  evaluatorModeLine,
  evaluatorTaskInstruction,
  inspectReadingLine,
  resolveEvaluatorMode,
} from "../src/build/evaluatorMode.ts";
import { extractVerifyEntries } from "../src/build/exec.ts";
import { DEFAULT_PROMPTS, fill } from "../src/prompts.ts";
import { EVALUATOR_MODES, EXERCISE_MECHANISMS, type EvaluatorMode, type ExerciseMechanism } from "../src/config.ts";

const resolve = (requested: EvaluatorMode, inProcessMcp: boolean, mechanism: ExerciseMechanism, evidenceCommandCount = 2) =>
  resolveEvaluatorMode({ requested, inProcessMcp, mechanism, evidenceCommandCount });

describe("resolveEvaluatorMode — auto", () => {
  it("in-process MCP (Claude) + cli → exercise", () => {
    expect(resolve("auto", true, "cli")).toEqual({ requested: "auto", effective: "exercise", reason: AUTO_REASON_IN_PROCESS_MCP });
  });

  it("no in-process MCP (Codex/agy) + cli or custom → evidence", () => {
    expect(resolve("auto", false, "cli")).toEqual({ requested: "auto", effective: "evidence", reason: AUTO_REASON_NO_IN_PROCESS_MCP });
    expect(resolve("auto", false, "custom")).toEqual({ requested: "auto", effective: "evidence", reason: AUTO_REASON_NO_IN_PROCESS_MCP });
  });

  it.each(["web", "ios", "computer-use"] as const)("a judge-driven mechanism (%s) → exercise, even without in-process MCP", (m) => {
    expect(resolve("auto", false, m)).toEqual({ requested: "auto", effective: "exercise", reason: autoReasonMechanism(m) });
    expect(resolve("auto", true, m).effective).toBe("exercise");
  });

  it("an empty bundle (0 evidence commands) → exercise with the no-evidence-commands reason", () => {
    expect(resolve("auto", false, "cli", 0)).toEqual({ requested: "auto", effective: "exercise", reason: AUTO_REASON_NO_EVIDENCE_COMMANDS });
  });

  it("never returns inspect over the full backend × mechanism × {0, 2} product, and always gives a reason", () => {
    for (const inProcessMcp of [true, false])
      for (const m of EXERCISE_MECHANISMS)
        for (const n of [0, 2]) {
          const r = resolve("auto", inProcessMcp, m, n);
          expect(r.effective).not.toBe("inspect");
          expect(r.reason).toBeTruthy();
        }
  });

  it("the four auto reasons are non-empty and pairwise distinct", () => {
    const reasons = [AUTO_REASON_IN_PROCESS_MCP, AUTO_REASON_NO_EVIDENCE_COMMANDS, AUTO_REASON_NO_IN_PROCESS_MCP, autoReasonMechanism("web")];
    for (const r of reasons) expect(r.length).toBeGreaterThan(0);
    expect(new Set(reasons).size).toBe(4);
  });
});

describe("resolveEvaluatorMode — explicit modes pass through", () => {
  it("inspect / evidence / exercise are unchanged with no reason on every backend × mechanism × count", () => {
    for (const requested of ["inspect", "evidence", "exercise"] as const)
      for (const inProcessMcp of [true, false])
        for (const m of EXERCISE_MECHANISMS)
          for (const n of [0, 2]) {
            const r = resolve(requested, inProcessMcp, m, n);
            expect(r).toEqual({ requested, effective: requested });
            expect(r).not.toHaveProperty("reason");
          }
  });

  it("an explicit evidence with an empty bundle stays evidence (the user's choice)", () => {
    expect(resolve("evidence", false, "cli", 0)).toEqual({ requested: "evidence", effective: "evidence" });
  });

  it("covers every configured mode", () => {
    expect([...EVALUATOR_MODES].sort()).toEqual(["auto", "evidence", "exercise", "inspect"]);
  });
});

describe("evaluator prompt per mode", () => {
  const base = { EXERCISE_GUIDANCE: "G", EXERCISE_RUN_INSTRUCTION: "I", EXISTING_TESTS: "T", RUBRIC: "R", CALIBRATION: "C" };
  const template = DEFAULT_PROMPTS.evaluator ?? "";
  const render = (mode: "exercise" | "evidence" | "inspect") => fill(template, { ...base, EVALUATOR_MODE: evaluatorModeClause(mode) });

  it("ONE evaluator template carries {{EVALUATOR_MODE}} exactly once, in PROCESS step 1", () => {
    expect(Object.keys(DEFAULT_PROMPTS).filter((k) => k === "evaluator")).toHaveLength(1);
    expect(template.split("{{EVALUATOR_MODE}}")).toHaveLength(2);
    const step1 = template.split("\n").find((l) => l.startsWith("1. Run the contract's verify commands"))!;
    expect(step1).toContain("{{EVALUATOR_MODE}}");
  });

  it("exercise adds nothing: the clause is empty and the render equals the template without the placeholder", () => {
    expect(evaluatorModeClause("exercise")).toBe("");
    expect(render("exercise")).toBe(fill(template.replace("{{EVALUATOR_MODE}}", ""), base));
  });

  it("evidence names the HARNESS EVIDENCE block and says not to re-run covered gates", () => {
    const p = render("evidence");
    expect(p).toContain("HARNESS EVIDENCE");
    expect(p).toMatch(/do NOT re-run a gate it covers/);
    expect(p).toMatch(/never a FAIL/);
    expect(p).not.toContain("{{");
  });

  it("inspect is read-only, executes nothing and routes runtime-only assertions to unrunAssertionIds", () => {
    const p = render("inspect");
    expect(p).toMatch(/read-only/);
    expect(p).toMatch(/execute NOTHING/);
    expect(evaluatorModeClause("inspect")).toContain("unrunAssertionIds");
    expect(p).not.toContain("{{");
    expect(p).not.toBe(render("evidence"));
  });

  it("the closing task line is the classic one in exercise mode only", () => {
    expect(evaluatorTaskInstruction("exercise")).toBe(
      "Exercise the artifact for real, check every assertion with evidence, score the rubric, and emit the JSON verdict exactly as specified in your instructions."
    );
    expect(evaluatorTaskInstruction("evidence")).toMatch(/^Judge the artifact from the harness evidence/);
    expect(evaluatorTaskInstruction("inspect")).toMatch(/^Inspect the artifact read-only/);
  });
});

describe("evaluatorModeLine", () => {
  it("records effective, requested and the auto reason", () => {
    expect(evaluatorModeLine({ requested: "auto", effective: "evidence", reason: "why" })).toBe("- evaluator mode: **evidence** (requested auto — why)\n");
    expect(evaluatorModeLine({ requested: "inspect", effective: "inspect" })).toBe("- evaluator mode: **inspect** (requested inspect)\n");
  });
});

describe("auto — an OS-sandboxed judge on Swift/Xcode without full access gets evidence", () => {
  const swift = (over: Partial<Parameters<typeof resolveEvaluatorMode>[0]> = {}) =>
    resolveEvaluatorMode({
      requested: "auto", inProcessMcp: false, mechanism: "ios", evidenceCommandCount: 1,
      osSandbox: true, exerciseSandbox: "workspace-write", apple: true, ...over,
    });

  it("ios and cli, under workspace-write and read-only → evidence, with a Swift reason", () => {
    for (const mechanism of ["ios", "cli"] as const) {
      for (const exerciseSandbox of ["workspace-write", "read-only"]) {
        const r = swift({ mechanism, exerciseSandbox });
        expect(r.effective).toBe("evidence");
        expect(r.reason).toBe(autoReasonSandboxedSwift(exerciseSandbox));
        expect(r.reason).toContain("Swift");
      }
    }
  });

  it("pins what cli on Codex already did without the new inputs (no in-process MCP → evidence)", () => {
    expect(resolve("auto", false, "cli").effective).toBe("evidence");
  });

  it("contrasts: full access, no OS sandbox, non-apple, nothing to run, an explicit mode", () => {
    expect(swift({ exerciseSandbox: "danger-full-access" })).toEqual({ requested: "auto", effective: "exercise", reason: autoReasonMechanism("ios") });
    expect(swift({ osSandbox: false, inProcessMcp: true, mechanism: "cli" })).toEqual({ requested: "auto", effective: "exercise", reason: AUTO_REASON_IN_PROCESS_MCP });
    expect(swift({ osSandbox: false, inProcessMcp: true })).toMatchObject({ effective: "exercise" }); // Claude on ios
    expect(swift({ apple: false })).toEqual(resolve("auto", false, "ios", 1)); // unchanged
    expect(swift({ apple: false, mechanism: "cli" })).toEqual(resolve("auto", false, "cli", 1));
    expect(swift({ evidenceCommandCount: 0 })).toMatchObject({ effective: "exercise" });
    expect(swift({ evidenceCommandCount: 0, mechanism: "cli" })).toEqual({ requested: "auto", effective: "exercise", reason: AUTO_REASON_NO_EVIDENCE_COMMANDS });
    expect(swift({ requested: "exercise" })).toEqual({ requested: "exercise", effective: "exercise" });
    expect(swift({ requested: "inspect" })).toEqual({ requested: "inspect", effective: "inspect" });
  });
});

describe("rr-evidence — the auto no-commands reason says which verify lines were rejected", () => {
  const section = (lines: string[]) => `## Item\nx\n\n## I will verify by\n${lines.join("\n")}\n\n## Assertions\n1. y\n`;
  const auto = (md: string) => {
    const e = extractVerifyEntries(md);
    return resolveEvaluatorMode({
      requested: "auto", inProcessMcp: false, mechanism: "cli", evidenceCommandCount: e.commands.length,
      rejectedVerifyLines: e.rejected, verifySectionMissing: e.missingSection,
    });
  };

  it("A16: names each rejected line with its reason; (+K more) past 5; a missing section says so; stays pure", () => {
    const r = auto(section(["- run the whole suite", "```text", "exit 0", "```", "use `tsc` here"]));
    expect(r.effective).toBe("exercise");
    expect(r.reason!.startsWith(AUTO_REASON_NO_EVIDENCE_COMMANDS)).toBe(true);
    for (const bit of ['"- run the whole suite" (prose', '"```text exit 0" (a `text` fence', '"use `tsc` here" (one-word span `tsc`']) expect(r.reason).toContain(bit);
    const many = auto(section(Array.from({ length: 7 }, (_, i) => `- prose line ${i}`)));
    expect(many.reason).toContain("- prose line 4");
    expect(many.reason).not.toContain("- prose line 5");
    expect(many.reason).toContain("(+2 more)");
    expect(auto("## Item\nx\n").reason).toBe(`${AUTO_REASON_NO_EVIDENCE_COMMANDS}; the contract has no "## I will verify by" section`);
    expect(autoReasonNoCommands()).toBe(AUTO_REASON_NO_EVIDENCE_COMMANDS);
  });

  it("the evidence clause tells the judge about the failing-gate rerun and FLAKY", () => {
    expect(evaluatorModeClause("evidence")).toMatch(/failing gate ran once more/);
    expect(evaluatorModeClause("evidence")).toContain("FLAKY");
    expect(inspectReadingLine("inspect", 15, 16)).toContain("judged by reading or from conductor-supplied evidence");
    expect(inspectReadingLine("inspect", 15, 16)).toContain("15/16");
    expect(inspectReadingLine("evidence", 15, 16)).toBe("");
  });
});
