import { describe, expect, it } from "vitest";

import type { RunRolePayload } from "../../src/roleEnvelope.ts";
import { HOLDOUT_BEARING_FIELDS, PARENT_SAFE_ASSERTION_FIELDS, PARENT_SAFE_FIELDS, toParentSummary } from "./summary.ts";

const CANARY = "SPARRA_HOLDOUT_CANARY_DO_NOT_LEAK";

function fullEnvelope(): RunRolePayload & { secretExtra?: string } {
  return {
    roleKind: "evaluator",
    backend: "claude",
    model: "opus",
    ok: true,
    verdict: "pass",
    weightedTotal: 92,
    passThreshold: 75,
    blocking: [],
    failedAssertions: [],
    verdictPath: "/x/verdict.md",
    filesChanged: 2,
    remapCount: 3,
    errors: [],
    tokens: 100,
    costUsd: 0.5,
    // holdout-bearing / raw:
    resultText: `raw transcript with ${CANARY}`,
    resultDigest: "sha256:abc",
    traceDir: "/x/trace",
    // a field the allowlist does NOT name (stands in for a future envelope field):
    secretExtra: CANARY,
  };
}

describe("toParentSummary (the holdout wall)", () => {
  it("rr-home: keeps scratchHome and guardedPathChanges (an outcome and paths only)", () => {
    const scratchHome = { session: "gates-only" as const, gates: "isolated" as const, backend: "claude" };
    const guardedPathChanges = [{ path: "/u/.claude", change: "entries-changed" as const, paths: ["/u/.claude/skills/x"] }];
    const s = toParentSummary({ ...fullEnvelope(), scratchHome, guardedPathChanges }) as Record<string, unknown>;
    expect(s.scratchHome).toEqual(scratchHome);
    expect(s.guardedPathChanges).toEqual(guardedPathChanges);
  });

  it("keeps verifyLint unchanged (A23)", () => {
    const verifyLint = [{ command: "swift build && swift test", reason: "contains shell metacharacter \"&\"" }];
    const s = toParentSummary({ ...fullEnvelope(), roleKind: "contract-evaluator", verdict: undefined, contractAgreed: false, contractStatus: "rejected", verifyLint });
    expect(s.verifyLint).toEqual(verifyLint);
    expect(s.contractStatus).toBe("rejected");
  });

  it("keeps allowlisted control fields", () => {
    const s = toParentSummary(fullEnvelope());
    expect(s.verdict).toBe("pass");
    expect(s.weightedTotal).toBe(92);
    expect(s.verdictPath).toBe("/x/verdict.md");
    expect(s.backend).toBe("claude");
    expect(s.ok).toBe(true);
    // F1: the informational remap-count field is threaded through the parent-summary allowlist.
    expect(s.remapCount).toBe(3);
  });

  it("rr-report: keeps reportMissing / awaitingUser / contractMarkerWarning / resumeHint, still drops the raw fields", () => {
    const resumeHint = { resumeSessionId: "s-1", resumeBackend: "claude", cliArgs: ["--resume-session", "s-1", "--resume-backend", "claude"], resetAt: "2026-01-01T00:00:00.000Z" };
    const s = toParentSummary({
      ...fullEnvelope(), roleKind: "generator", verdict: undefined,
      reportMissing: true, awaitingUser: true, contractMarkerWarning: "Not CONTRACT: AGREED.", resumeHint,
    }) as Record<string, unknown>;
    expect(s.reportMissing).toBe(true);
    expect(s.awaitingUser).toBe(true);
    expect(s.contractMarkerWarning).toBe("Not CONTRACT: AGREED.");
    expect(s.resumeHint).toEqual(resumeHint);
    for (const f of ["resultText", "resultDigest", "traceDir"]) expect(s[f]).toBeUndefined();
    expect(JSON.stringify(s)).not.toContain(CANARY);
  });

  it("drops holdout-bearing fields and the canary", () => {
    const s = toParentSummary(fullEnvelope()) as Record<string, unknown>;
    for (const f of HOLDOUT_BEARING_FIELDS) expect(s[f]).toBeUndefined();
    expect(JSON.stringify(s)).not.toContain(CANARY);
  });

  it("drops UNKNOWN fields (allowlist, not denylist)", () => {
    // `secretExtra` is not in PARENT_SAFE_FIELDS → must not survive, proving new/unforeseen envelope
    // fields can't leak until consciously allowlisted.
    const s = toParentSummary(fullEnvelope()) as Record<string, unknown>;
    expect(s.secretExtra).toBeUndefined();
    expect(JSON.stringify(s)).not.toContain(CANARY);
  });

  it("only copies fields actually present on the input", () => {
    const minimal: RunRolePayload = {
      roleKind: "generator",
      backend: "claude",
      model: "sonnet",
      ok: true,
      errors: [],
      tokens: 0,
      costUsd: 0,
    };
    const s = toParentSummary(minimal);
    expect(Object.prototype.hasOwnProperty.call(s, "verdict")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(s, "weightedTotal")).toBe(false);
    expect(s.roleKind).toBe("generator");
  });

  it("PARENT_SAFE_FIELDS contains no holdout-bearing field", () => {
    for (const h of HOLDOUT_BEARING_FIELDS) {
      expect(PARENT_SAFE_FIELDS as readonly string[]).not.toContain(h);
    }
  });

  it("PARENT_SAFE_ASSERTION_FIELDS is the deliberate per-assertion allowlist (U6 structured evidence)", () => {
    expect([...PARENT_SAFE_ASSERTION_FIELDS]).toEqual(["id", "pass", "evidence", "expected", "actual", "repro", "files"]);
  });

  it("rebuilds each failedAssertions element: keeps the allowlisted keys, drops holdoutQuote + unknown keys", () => {
    const env = fullEnvelope();
    const structured = { id: 1, pass: false, evidence: "boom", expected: "5", actual: "3", repro: "npm test -- x", files: ["src/a.ts:12"] };
    env.failedAssertions = [
      { ...structured, holdoutQuote: CANARY, futureKey: CANARY } as unknown as NonNullable<RunRolePayload["failedAssertions"]>[number],
      { id: "2b", pass: false, evidence: "plain" },
    ];
    const s = toParentSummary(env);
    expect(s.failedAssertions?.[0]).toEqual(structured);
    expect(Object.keys(s.failedAssertions?.[1] ?? {}).sort()).toEqual(["evidence", "id", "pass"]);
    expect(JSON.stringify(s)).not.toContain(CANARY);
    // The input envelope is not mutated.
    expect(JSON.stringify(env.failedAssertions)).toContain(CANARY);
  });
});

describe("toParentSummary — evaluatorMode", () => {
  it("keeps the evaluator mode metadata (decision-relevant: how the verdict's evidence was obtained)", () => {
    const evaluatorMode = { requested: "auto" as const, effective: "evidence" as const, reason: "no in-process MCP" };
    const s = toParentSummary({ ...fullEnvelope(), evaluatorMode });
    expect(s.evaluatorMode).toEqual(evaluatorMode);
    expect(PARENT_SAFE_FIELDS).toContain("evaluatorMode");
    expect(toParentSummary(fullEnvelope())).not.toHaveProperty("evaluatorMode");
  });

  it("fl-signals A15: staleServer is allowlisted — kept unchanged when present, no key when absent", () => {
    expect(PARENT_SAFE_FIELDS).toContain("staleServer");
    const staleServer = { running: "0.1.0+aaa1111", installed: "0.1.0+bbb2222", hint: "restart the sparra-run MCP server" };
    const kept = toParentSummary({ ...fullEnvelope(), staleServer });
    expect(kept.staleServer).toEqual(staleServer);
    expect(Object.keys(toParentSummary(fullEnvelope()))).not.toContain("staleServer");
  });

  it("fv-evidence: gatesObserved is allowlisted — kept (0 included) when present, no key when absent", () => {
    expect(PARENT_SAFE_FIELDS).toContain("gatesObserved");
    expect(toParentSummary({ ...fullEnvelope(), gatesObserved: 0 }).gatesObserved).toBe(0);
    expect(toParentSummary({ ...fullEnvelope(), gatesObserved: 3 }).gatesObserved).toBe(3);
    expect(Object.keys(toParentSummary(fullEnvelope()))).not.toContain("gatesObserved");
  });
});

describe("toParentSummary — rr-inputs fields", () => {
  it("keeps configPath / workspaceConfigPath / priorCritiqueHint / verifyAllowRefusedCount, drops verifyAllowRefused", () => {
    const priorCritiqueHint = { priorCritiquePaths: ["/x/.sparra/critiques/c1.critique.md"], note: "pass these" };
    const s = toParentSummary({
      ...fullEnvelope(),
      configPath: "/x/.sparra/config.yaml",
      workspaceConfigPath: "/y/.sparra/config.yaml",
      priorCritiqueHint,
      verifyAllowRefused: [{ command: `cargo test ${CANARY}`, reason: "not configured" }],
      verifyAllowRefusedCount: 1,
    }) as Record<string, unknown>;
    expect(s.configPath).toBe("/x/.sparra/config.yaml");
    expect(s.workspaceConfigPath).toBe("/y/.sparra/config.yaml");
    expect(s.priorCritiqueHint).toEqual(priorCritiqueHint);
    expect(s.verifyAllowRefusedCount).toBe(1);
    expect(s).not.toHaveProperty("verifyAllowRefused");
    expect(JSON.stringify(s)).not.toContain(CANARY);
    for (const k of ["configPath", "workspaceConfigPath", "priorCritiqueHint", "verifyAllowRefusedCount"]) expect(PARENT_SAFE_FIELDS).toContain(k);
    expect(PARENT_SAFE_FIELDS as readonly string[]).not.toContain("verifyAllowRefused");
  });
});

describe("toParentSummary — conductorEvidenceAssertionIds (fk-unrun)", () => {
  it("is allowlisted and kept unchanged ([] too); a payload without it has no such key", () => {
    expect(PARENT_SAFE_FIELDS).toContain("conductorEvidenceAssertionIds");
    expect(HOLDOUT_BEARING_FIELDS as readonly string[]).not.toContain("conductorEvidenceAssertionIds");
    for (const ids of [[2, 3, 4], [] as number[], ["6b", "redacted-0a1b2c3d"]]) {
      const s = toParentSummary({ ...fullEnvelope(), conductorEvidenceAssertionIds: ids });
      expect(s.conductorEvidenceAssertionIds).toEqual(ids);
      expect(JSON.stringify(s)).not.toContain(CANARY);
    }
    expect(toParentSummary(fullEnvelope())).not.toHaveProperty("conductorEvidenceAssertionIds");
  });
});

describe("toParentSummary — idleTimeout (rr-procs)", () => {
  it("is parent-safe and survives the summary unchanged; absent when the envelope lacks it", () => {
    expect(PARENT_SAFE_FIELDS).toContain("idleTimeout");
    const idleTimeout = { minutes: 30, lastActivity: "Bash: swift test", lastCommand: "swift test" };
    const env = { roleKind: "generator", ok: false, errors: [], tokens: 0, costUsd: 0, idleTimeout } as unknown as RunRolePayload;
    expect(toParentSummary(env).idleTimeout).toEqual(idleTimeout);
    const none = { roleKind: "generator", ok: true, errors: [], tokens: 0, costUsd: 0 } as unknown as RunRolePayload;
    expect(toParentSummary(none)).not.toHaveProperty("idleTimeout");
  });
});

describe("sp-pool — simulator fields are parent-safe metadata", () => {
  it("simulator and simulatorUnavailable are allowlisted, not holdout-bearing, and carried", () => {
    expect(PARENT_SAFE_FIELDS).toContain("simulator");
    expect(PARENT_SAFE_FIELDS).toContain("simulatorUnavailable");
    expect(HOLDOUT_BEARING_FIELDS as readonly string[]).not.toContain("simulator");
    const p = {
      roleKind: "evaluator", backend: "claude", model: "opus", sessionId: "", ok: false, errors: [],
      simulator: { name: "iPhone 16e", udid: "U1", waitSeconds: 4 },
      simulatorUnavailable: { waitedSeconds: 1800, holders: [{ name: "iPhone 16e", udid: "U1", pid: 42 }] },
    } as unknown as RunRolePayload;
    expect(toParentSummary(p)).toMatchObject({ simulator: p.simulator, simulatorUnavailable: p.simulatorUnavailable });
  });
});
