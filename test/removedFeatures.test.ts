import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";

import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig, loadConfig, readConfigSource, REMOVED_CONFIG_KEYS, RETIRED_CONFIG_KNOBS } from "../src/config.ts";
import { PIVOT_THRESHOLD, ASSERTION_ESCALATE_AFTER } from "../src/build/pivot.ts";
import { CONTRACT_ASSERTION_MIN, CONTRACT_ASSERTION_MAX } from "../src/build/contract.ts";
import { AUTO_RESTART_MAX_RESTARTS, AUTO_RESTART_MAX_WAIT_SEC, AUTO_RESTART_POLL_SEC } from "../src/build/autoRestart.ts";
import { ENV_BLOCK_BANDS, ENV_BLOCK_CONCURRENCY, ENV_BLOCK_TIMEOUT_MS } from "../src/build/envBlockJudge.ts";
import { DEDUPE_BANDS, DEDUPE_CONCURRENCY } from "../src/phases/reflectDedupe.ts";
import { DEFAULT_ORPHAN_AGE_HOURS } from "../src/util/scratch.ts";
import { RELEVANT_TOKEN_BUDGET } from "../src/memory.ts";
import { loadCtx, loadCtxForRole, type Ctx } from "../src/context.ts";
import { commandBearingSubset, configTrustHash, recordTrust } from "../src/trust.ts";
import { dispatchPhase, runCli } from "../src/cli.ts";
import { cmdStatus } from "../src/phases/status.ts";
import { cmdConductList, cmdConductStatus, parseConductFlags } from "../src/phases/conduct.ts";
import type { ConductRunState } from "../src/conduct/types.ts";
import { resolveDecision } from "../src/conduct/decisionEngine.ts";
import { buildDecisionRequest } from "../src/conduct/decision.ts";
import { resumeConduct, runConduct, type ConductOptions } from "../src/conduct/run.ts";
import { buildAttemptLedgerPath, readAttemptLedger } from "../src/build/attemptLedger.ts";
import type { ParentSummary, RunRoleSpec } from "../conductors/core/index.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

/**
 * simp-e1: five off-by-default mechanisms were deleted (conduct.shadowJudge, reflect --check-shipped,
 * build.refute + roles.refuter, build.preflightVerify, the reflect prompt ratchet + gold cases). These
 * tests pin the compatibility shim: old configs still load with ONE removed-keys warning, the removed
 * keys never reach the trust hash, removed reflect flags fail before any work, and old state/ledger/
 * run.json files written by those features still parse and render. Offline: temp dirs, no model calls.
 */

/** Every removed block present with a value the user chose (features ON / non-template) — each warns. */
const ALL_REMOVED_YAML = `conduct:
  shadowJudge: { enabled: true, model: jev-1.13.0, apiKeyEnv: TYPESAFE_API_KEY, timeoutMs: 5000 }
reflect:
  shippedCheck: { commits: 10, threshold: 0.8, concurrency: 8 }
  ratchet: { enabled: true, roles: [evaluator], maxBudgetUsd: 10, maxCases: 10 }
build:
  refute: { enabled: true, maxBudgetUsd: 1, maxAssertions: 8 }
  preflightVerify: true
roles:
  refuter: { backend: codex, model: gpt-5.5 }
`;
/** Today's project configs: every removed block exactly as the old init template wrote it — silent. */
const TEMPLATE_REMOVED_YAML = `conduct:
  shadowJudge: { enabled: false, model: jev-1.13.0, apiKeyEnv: TYPESAFE_API_KEY, timeoutMs: 5000 }
reflect:
  shippedCheck: { commits: 30, threshold: 0.8, concurrency: 8 }
  ratchet: { enabled: false, roles: [evaluator], maxBudgetUsd: 10, maxCases: 10 }
build:
  refute: { enabled: false, maxBudgetUsd: 1, maxAssertions: 8 }
  preflightVerify: false
roles:
  refuter: { model: sonnet, effort: high }
`;
const ALL_REMOVED_KEYS = [
  "conduct.shadowJudge",
  "reflect.shippedCheck",
  "reflect.ratchet",
  "build.refute",
  "build.preflightVerify",
  "roles.refuter",
];

let out: string[] = [];
let savedLog: string | undefined;
beforeEach(() => {
  out = [];
  savedLog = process.env.SPARRA_LOG_IN_TESTS;
  process.env.SPARRA_LOG_IN_TESTS = "1";
  const capture = (chunk: unknown) => {
    out.push(String(chunk));
    return true;
  };
  vi.spyOn(process.stdout, "write").mockImplementation(capture as typeof process.stdout.write);
  vi.spyOn(process.stderr, "write").mockImplementation(capture as typeof process.stderr.write);
});
afterEach(() => {
  vi.restoreAllMocks();
  if (savedLog === undefined) delete process.env.SPARRA_LOG_IN_TESTS;
  else process.env.SPARRA_LOG_IN_TESTS = savedLog;
  process.exitCode = 0;
});

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "sparra-removed-"));
const removedWarnings = () => out.join("").split("\n").filter((l) => l.includes("removed config keys ignored"));

async function projectWith(yaml: string): Promise<{ dir: string; paths: Paths }> {
  const dir = tmp();
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  fs.writeFileSync(paths.config, yaml);
  await StateStore.create(paths, "existing").save();
  return { dir, paths };
}

describe("defaultConfig and SparraConfig no longer carry the removed knobs", () => {
  it("none of the six removed keys is in defaultConfig()", () => {
    const def = defaultConfig() as unknown as Record<string, Record<string, unknown>>;
    for (const { path: p } of REMOVED_CONFIG_KEYS) {
      const [section, key] = p.split(".") as [string, string];
      expect(def[section]).not.toHaveProperty(key);
    }
    expect(REMOVED_CONFIG_KEYS.map((k) => k.path).sort()).toEqual([...ALL_REMOVED_KEYS].sort());
  });
});

describe("a config carrying removed keys loads with ONE warning", () => {
  it("all six keys: loadConfig + loadCtx succeed, each load warns once naming every key, the keys are dropped", async () => {
    const { dir, paths } = await projectWith(ALL_REMOVED_YAML);
    try {
      const cfg = await loadConfig(paths);
      expect(removedWarnings()).toHaveLength(1);
      for (const k of ALL_REMOVED_KEYS) expect(removedWarnings()[0]).toContain(k);
      for (const { path: p } of REMOVED_CONFIG_KEYS) {
        const [section, key] = p.split(".") as [string, string];
        expect((cfg as unknown as Record<string, Record<string, unknown>>)[section]).not.toHaveProperty(key);
      }
      // Surviving siblings in the same blocks are untouched.
      expect(cfg.roles.evaluator).toEqual(defaultConfig().roles.evaluator);
      expect(cfg.build.maxRoundsPerItem).toBe(defaultConfig().build.maxRoundsPerItem);

      out = [];
      const ctx = await loadCtx(dir);
      expect(ctx.config.build).not.toHaveProperty("refute");
      expect(removedWarnings()).toHaveLength(1);
      for (const k of ALL_REMOVED_KEYS) expect(removedWarnings()[0]).toContain(k);

      out = [];
      await loadCtxForRole(dir, { deferAutoProbe: true });
      expect(removedWarnings()).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("contrast: a config with none of the keys logs no removed-keys warning", async () => {
    const { dir, paths } = await projectWith("build:\n  maxRoundsPerItem: 3\nreflect:\n  dedupe: { enabled: false }\n");
    try {
      const cfg = await loadConfig(paths);
      expect(cfg.build.maxRoundsPerItem).toBe(3);
      expect(removedWarnings()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("only build.refute + roles.refuter → the warning names exactly those two", async () => {
    const { dir, paths } = await projectWith("build:\n  refute: { enabled: true }\nroles:\n  refuter: { model: sonnet }\n");
    try {
      await loadConfig(paths);
      const lines = removedWarnings();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("build.refute");
      expect(lines[0]).toContain("roles.refuter");
      for (const k of ALL_REMOVED_KEYS.filter((k) => k !== "build.refute" && k !== "roles.refuter")) {
        expect(lines[0]).not.toContain(k);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a malformed removed block logs ONLY the removed-keys warning (no per-block validation warning)", async () => {
    const { dir, paths } = await projectWith('build:\n  refute: { enabled: "yes" }\n');
    try {
      await loadConfig(paths);
      expect(removedWarnings()).toHaveLength(1);
      const text = out.join("");
      expect(text).not.toMatch(/build\.refute: invalid/);
      expect(text.split("\n").filter((l) => l.trim().startsWith("!") || l.includes("build.refute"))).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("removed keys never reach the trust gate's command-bearing hash", () => {
  const COMMANDS = "build:\n  verifyCommands: [npm test]\n";

  it("hash with the removed keys === hash without them (and is non-null)", async () => {
    const withKeys = YAML.parse(ALL_REMOVED_YAML.replace("build:\n", COMMANDS));
    const withoutKeys = YAML.parse(COMMANDS);
    const a = configTrustHash(commandBearingSubset(withKeys));
    const b = configTrustHash(commandBearingSubset(withoutKeys));
    expect(a).not.toBeNull();
    expect(a).toBe(b);
  });

  it("trusting the key-free config's hash makes loadCtx accept the config that also carries removed keys", async () => {
    const { dir, paths } = await projectWith(ALL_REMOVED_YAML.replace("build:\n", COMMANDS));
    try {
      await expect(loadCtx(dir)).rejects.toThrow(/trust/i);
      recordTrust(configTrustHash(commandBearingSubset(YAML.parse(COMMANDS)))!);
      const ctx = await loadCtx(dir);
      expect(ctx.config.build.verifyCommands).toEqual(["npm test"]);
      // The trust store input is the bytes as written; the removed keys are still in them.
      expect(JSON.stringify(await readConfigSource(paths))).toContain("refuter");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("removed reflect flags fail before any hook, write, or session", () => {
  for (const flag of ["check-shipped", "gold-add", "skip-gate", "commits"]) {
    it(`--${flag} → exit 1 naming the removed flag; no phase hook runs, nothing written`, async () => {
      const { dir } = await projectWith("");
      try {
        const ctx = await loadCtx(dir);
        const hooks = vi.fn(async () => ({ ok: true }));
        const before = fs.readdirSync(ctx.paths.dir, { recursive: true }).map(String).sort();
        await dispatchPhase("reflect", ctx, ["reflect"], { [flag]: flag === "gold-add" ? "case-1" : true }, {
          runScriptHooksFn: hooks as never,
        });
        expect(process.exitCode).toBe(1);
        expect(out.join("")).toContain(`--${flag} was removed`);
        expect(hooks).not.toHaveBeenCalled();
        expect(fs.readdirSync(ctx.paths.dir, { recursive: true }).map(String).sort()).toEqual(before);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("through the real CLI entry (in-process): `reflect --apply --skip-gate` exits 1 and applies nothing", async () => {
    const { dir, paths } = await projectWith("");
    try {
      const cand = path.join(paths.reflect, "stamp-1", "candidates");
      fs.mkdirSync(cand, { recursive: true });
      fs.writeFileSync(path.join(cand, "evaluator.md"), "NEW EVALUATOR PROMPT");
      await runCli(["reflect", "--apply", "--skip-gate", "--root", dir]);
      expect(process.exitCode).toBe(1);
      expect(fs.existsSync(paths.promptFile("evaluator")) && fs.readFileSync(paths.promptFile("evaluator"), "utf8")).not.toBe("NEW EVALUATOR PROMPT");
      expect(fs.existsSync(path.join(paths.reflect, "stamp-1", "backup"))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("contrast: plain `reflect --apply` through the real CLI applies a clean candidate directly (no gate)", async () => {
    const { dir, paths } = await projectWith("reflect:\n  ratchet: { enabled: true, roles: [evaluator] }\n");
    try {
      const cand = path.join(paths.reflect, "stamp-1", "candidates");
      fs.mkdirSync(cand, { recursive: true });
      fs.writeFileSync(path.join(cand, "evaluator.md"), "NEW EVALUATOR PROMPT");
      await runCli(["reflect", "--apply", "--root", dir]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(fs.readFileSync(paths.promptFile("evaluator"), "utf8")).toBe("NEW EVALUATOR PROMPT");
      expect(fs.existsSync(path.join(paths.reflect, "stamp-1", "ratchet"))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the help text no longer advertises the removed flags or knobs", async () => {
    await runCli(["help"]);
    const help = out.join("");
    expect(help).toContain("reflect [--apply]");
    expect(help).not.toMatch(/--check-shipped|--commits|--gold-add|--skip-gate|ratchet|shippedCheck/);
  });
});

describe("old state.json / attempt ledger / run.json written by removed features still load and render", () => {
  it("a state.json with preflightBounces + a ledger with a preflight-bounce entry: status and --attempts render", async () => {
    const { dir, paths } = await projectWith("");
    try {
      const runId = "build-old";
      const state = JSON.parse(fs.readFileSync(paths.state, "utf8"));
      state.phase = "build";
      state.build.runId = runId;
      state.build.items = {
        "item-001": { status: "passed", round: 2, pivots: 0, criterionFailStreak: {}, costUsd: 0.1, tokensUsed: 10, preflightBounces: 1, lastScore: 88 },
      };
      fs.writeFileSync(paths.state, JSON.stringify(state));
      const ledger = buildAttemptLedgerPath(paths, runId, "item-001");
      fs.mkdirSync(path.dirname(ledger), { recursive: true });
      const at = "2026-10-01T00:00:00.000Z";
      fs.writeFileSync(
        ledger,
        [
          { attemptId: "a1", parentAttemptId: null, lineage: 0, round: 1, kind: "initial", decision: "continue-patch", score: null, verdict: null, verdictPath: null, reason: "preflight bounce: npm test exit 1", cost: 0.05, at },
          { attemptId: "a2", parentAttemptId: "a1", lineage: 0, round: 2, kind: "patch", decision: "accept", score: 88, verdict: "pass", verdictPath: ".sparra/verdicts/x.md", reason: "patch (pivot averted by refuter): ok", cost: 0.1, at },
        ].map((r) => JSON.stringify(r)).join("\n") + "\n",
      );

      const ctx = await loadCtx(dir, { allowUntrusted: true });
      expect(ctx.store.data.build.items["item-001"]!.status).toBe("passed");
      expect(readAttemptLedger(ledger)).toHaveLength(2);
      out = [];
      expect(() => cmdStatus(ctx, { attempts: true })).not.toThrow();
      const text = out.join("");
      expect(text).toContain("item-001 — passed");
      expect(text).toContain("continue-patch");
      expect(text).toContain("accept");
      expect(text).not.toContain("preflightBounces");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a conduct run.json whose decision records carry `shadow` parses and renders (status + --attempts) without it", async () => {
    const dir = tmp();
    try {
      const runDir = path.join(dir, ".sparra", "conduct", "run-old");
      fs.mkdirSync(path.join(runDir, "unit-001"), { recursive: true });
      const shadow = { model: "jev-1.13.0", choice: "abandon", probabilities: { abandon: 0.9, pivot: 0.1 }, confidence: 0.9, agreed: true };
      const decision = {
        seq: 1, unit: "unit-001", kind: "unit-exhausted", question: "q", options: ["abandon", "pivot"], default: "abandon",
        status: "resolved", requestedAt: "2026-10-01T00:00:00.000Z", chosen: "abandon", source: "brain", via: "auto",
        resolvedAt: "2026-10-01T00:00:01.000Z", shadow,
      };
      fs.writeFileSync(
        path.join(runDir, "run.json"),
        JSON.stringify({
          runId: "run-old", prompt: "p", status: "completed", createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:02.000Z",
          maxUnits: 1, concurrency: 1, dryRun: false, brain: "hybrid", decisionSurface: "auto",
          units: [{ id: "unit-001", title: "One", outcome: "abandoned", briefPath: ".sparra/conduct/run-old/unit-001/brief.md", decisions: [decision] }],
          landDecisions: [{ ...decision, seq: 2, unit: "", kind: "land-blocked" }],
        }),
      );
      fs.writeFileSync(
        path.join(runDir, "unit-001", "attempts.jsonl"),
        JSON.stringify({ attemptId: "a1", parentAttemptId: null, lineage: 0, round: 1, kind: "initial", decision: "abandon", score: 40, verdict: "fail", verdictPath: null, reason: "abandoned", cost: null, at: "2026-10-01T00:00:00.000Z" }) + "\n",
      );
      const ctx = await loadCtxForRole(dir, { deferAutoProbe: true });
      out = [];
      await cmdConductStatus(ctx, "run-old", { attempts: true });
      expect(process.exitCode ?? 0).toBe(0);
      const text = out.join("");
      expect(text).toContain("run run-old [completed]");
      expect(text).toContain("unit-001 [abandoned]");
      expect(text).toContain("abandon");
      expect(text).not.toMatch(/shadow|jev-1\.13\.0/);

      out = [];
      await cmdConductList(ctx, {});
      expect(process.exitCode ?? 0).toBe(0);
      expect(out.join("")).toContain("run-old");
      expect(out.join("")).not.toMatch(/shadow/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a new conduct decision record carries no `shadow` key (default config)", () => {
  it("resolveDecision (auto) returns a resolution with no shadow", async () => {
    const dir = tmp();
    try {
      const req = buildDecisionRequest({ seq: 1, unit: "u", kind: "unit-exhausted", nowMs: 0, timeoutSec: 1 });
      const res = await resolveDecision(req, { surface: "auto", runDir: dir, nowMs: () => 0, sleep: async () => {} });
      expect(res).not.toHaveProperty("shadow");
      expect(req.options).toContain(res.answer);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a real runConduct decision written to run.json has no shadow key and is otherwise the usual record", async () => {
    const dir = tmp();
    try {
      const ctx = await loadCtxForRole(dir, { probeAuto: async () => {} });
      ctx.config.build.maxRoundsPerItem = 2;
      const summary = (o: Partial<ParentSummary>): ParentSummary => ({ roleKind: "generator", backend: "stub", model: "stub-1", ok: true, errors: [], tokens: 0, costUsd: 0, ...o });
      const argVal = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
      const runRole = async (spec: RunRoleSpec): Promise<ParentSummary> => {
        const i = spec.args.indexOf("--kind");
        const kind = i >= 0 ? spec.args[i + 1]! : spec.args[0] === "eval" ? "evaluator" : "?";
        if (kind === "contract-generator") {
          fs.writeFileSync(argVal(spec.args, "--contract")!, "C");
          return summary({ roleKind: "contract-generator", outPath: argVal(spec.args, "--contract") });
        }
        if (kind === "contract-evaluator") return summary({ roleKind: "contract-evaluator", contractAgreed: true });
        if (kind === "generator") return summary({ roleKind: "generator", filesChanged: 1 });
        return summary({ roleKind: "evaluator", verdict: "fail", sameModelGrade: false });
      };
      const decomposer = async (_p: RunSessionParams): Promise<RunResult> => ({
        ok: true, subtype: "success", sessionId: "d", costUsd: 0, tokens: 1, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
        resultText: "```json\n" + JSON.stringify([{ id: "unit-001", title: "Unit 1", summary: "Do it.", rationale: "because" }]) + "\n```",
      });
      const opts: ConductOptions = { prompt: "build a thing", maxUnits: 1, concurrency: 1, dryRun: false, brain: "hybrid", surface: "auto", timeoutSec: 1800 };
      const res = await runConduct(ctx, opts, { runRole, runSessionFn: decomposer, brain: null, now: () => 0, sleep: async () => {}, pollMs: 0 });
      const onDisk = JSON.parse(fs.readFileSync(path.join(res.runDir, "run.json"), "utf8")) as ConductRunState;
      const decisions = onDisk.units[0]!.decisions ?? [];
      expect(decisions.length).toBeGreaterThan(0);
      for (const d of decisions) {
        expect(d).not.toHaveProperty("shadow");
        expect(d.status).toBe("resolved");
        expect(d.options).toContain(d.chosen);
      }
      expect(fs.readFileSync(path.join(res.runDir, "run.json"), "utf8")).not.toContain('"shadow"');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ─────────────────────────────── simp-e2: `conduct --brain llm` removed ───────────────────────────────

/** Every `removed config …` warning line (keys AND values share the one warning). */
const anyRemovedWarnings = () => out.join("").split("\n").filter((l) => l.includes("removed config"));

/** Every path under `dir` (relative), sorted — a before/after snapshot proving no file write. */
function treeOf(dir: string): string[] {
  const acc: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      acc.push(path.relative(dir, p));
      if (e.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return acc.sort();
}

describe("simp-e2: conduct.brain — `hybrid` loads unchanged, the removed `llm` loads as hybrid with ONE warning", () => {
  it("`conduct.brain: hybrid` (every project's config) loads with NO removed-config warning", async () => {
    const { dir, paths } = await projectWith("conduct:\n  brain: hybrid\n  decisions: { surface: park-timeout, timeoutSec: 1800 }\n");
    try {
      const cfg = await loadConfig(paths);
      expect(cfg.conduct.brain).toBe("hybrid");
      expect(anyRemovedWarnings()).toEqual([]);
      out = [];
      await loadCtxForRole(dir, { deferAutoProbe: true });
      expect(anyRemovedWarnings()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("`conduct.brain: llm` loads, resolves to hybrid, and logs EXACTLY one warning naming it; sibling conduct keys survive", async () => {
    const { dir, paths } = await projectWith("conduct:\n  brain: llm\n  decisions: { surface: auto, timeoutSec: 42 }\n");
    try {
      const cfg = await loadConfig(paths);
      expect(cfg.conduct.brain).toBe("hybrid");
      expect(cfg.conduct.decisions).toEqual({ surface: "auto", timeoutSec: 42 });
      const lines = anyRemovedWarnings();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("conduct.brain: llm");
      expect(lines[0]).toContain("hybrid");
      // A value removal is not reported as a removed KEY.
      expect(removedWarnings()).toEqual([]);

      for (const load of [() => loadCtx(dir), () => loadCtxForRole(dir, { deferAutoProbe: true })]) {
        out = [];
        const ctx = await load();
        expect(ctx.config.conduct.brain).toBe("hybrid");
        expect(anyRemovedWarnings()).toHaveLength(1);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removed keys AND `brain: llm` together still produce ONE warning line naming both", async () => {
    const { dir, paths } = await projectWith(ALL_REMOVED_YAML.replace("conduct:\n", "conduct:\n  brain: llm\n"));
    try {
      const cfg = await loadConfig(paths);
      expect(cfg.conduct.brain).toBe("hybrid");
      const lines = anyRemovedWarnings();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("conduct.brain: llm");
      for (const k of ALL_REMOVED_KEYS) expect(lines[0]).toContain(k);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("only the exact removed value is dropped: another brain value is left to the existing merge, no removed warning", async () => {
    const { dir, paths } = await projectWith("conduct:\n  brain: LLM\n");
    try {
      const cfg = await loadConfig(paths);
      expect(cfg.conduct.brain as string).toBe("LLM");
      expect(anyRemovedWarnings()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("`brain: llm` is not command-bearing: the trust hash is identical with or without it", () => {
    const withLlm = YAML.parse("conduct:\n  brain: llm\nbuild:\n  verifyCommands: [npm test]\n");
    const without = YAML.parse("build:\n  verifyCommands: [npm test]\n");
    const a = configTrustHash(commandBearingSubset(withLlm));
    expect(a).not.toBeNull();
    expect(a).toBe(configTrustHash(commandBearingSubset(without)));
  });
});

describe("simp-e2: `sparra conduct --brain` — hybrid parses, the removed llm fails before any work", () => {
  it("parseConductFlags: --brain hybrid parses as before; absent leaves it to config", () => {
    const hybrid = parseConductFlags("do a thing", { brain: "hybrid" });
    expect(hybrid.ok).toBe(true);
    expect(hybrid.ok && hybrid.opts.brain).toBe("hybrid");
    const absent = parseConductFlags("do a thing", {});
    expect(absent.ok && absent.opts.brain).toBeUndefined();
  });

  it("parseConductFlags: --brain llm is rejected with a 'removed' error; an unknown mode keeps the generic error", () => {
    const llm = parseConductFlags("do a thing", { brain: "llm" });
    expect(llm.ok).toBe(false);
    expect(!llm.ok && llm.error).toMatch(/--brain llm was removed/);
    const bogus = parseConductFlags("do a thing", { brain: "turbo" });
    expect(!bogus.ok && bogus.error).toMatch(/--brain must be "hybrid"/);
    expect(!bogus.ok && bogus.error).not.toMatch(/removed/);
    expect(parseConductFlags("do a thing", { brain: true }).ok).toBe(false);
  });

  for (const argv of [
    ["conduct", "build a thing", "--brain", "llm"],
    ["conduct", "build a thing", "--brain", "llm", "--dry-run"],
    ["conduct", "--resume", "conduct-x", "--brain", "llm"],
  ]) {
    it(`through the real CLI: \`${argv.join(" ")}\` exits 1 with the removal error and writes NOTHING`, async () => {
      const dir = tmp();
      try {
        const before = treeOf(dir);
        await runCli([...argv, "--root", dir]);
        expect(process.exitCode).toBe(1);
        expect(out.join("")).toMatch(/--brain llm was removed/);
        // No scaffold, no run dir, no worktree, no scratch — the tree is unchanged (still empty).
        expect(treeOf(dir)).toEqual(before);
        expect(before).toEqual([]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("contrast: `--brain hybrid` through the real CLI is NOT rejected by the removed-mode check", async () => {
    const dir = tmp();
    try {
      // No prompt → the ordinary prompt-required usage error, proving `--brain hybrid` passed the check.
      await runCli(["conduct", "--brain", "hybrid", "--root", dir]);
      expect(process.exitCode).toBe(1);
      expect(out.join("")).toMatch(/a prompt is required/);
      expect(out.join("")).not.toMatch(/was removed/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the help text advertises --brain hybrid only", async () => {
    await runCli(["help"]);
    const help = out.join("");
    expect(help).toContain("[--brain hybrid]");
    expect(help).not.toMatch(/--brain <hybrid\|llm>|llm = brain drives/);
  });
});

describe("simp-e2: a pre-removal run.json with `brain: \"llm\"` resumes as hybrid", () => {
  it("resumeConduct re-runs the pending unit on the hybrid path and records brain=hybrid", async () => {
    const dir = tmp();
    try {
      const ctx = await loadCtxForRole(dir, { probeAuto: async () => {} });
      const runId = "conduct-LEGACY-LLM";
      const runDir = path.join(ctx.paths.dir, "conduct", runId);
      const unitDir = path.join(runDir, "unit-001");
      fs.mkdirSync(unitDir, { recursive: true });
      fs.writeFileSync(path.join(unitDir, "brief.md"), "# brief\n");
      fs.writeFileSync(path.join(unitDir, "contract.md"), "1. it works\n");
      const legacy = {
        runId, prompt: "p", status: "running", createdAt: "2026-07-01T00:00:00.000Z", updatedAt: "2026-07-01T00:00:00.000Z",
        maxUnits: 1, concurrency: 1, dryRun: false, brain: "llm", decisionSurface: "auto",
        units: [{ id: "unit-001", title: "U1", outcome: "pending", briefPath: path.join(unitDir, "brief.md"), contractPath: path.join(unitDir, "contract.md"), contractAgreed: true, dependsOn: [] }],
      };
      fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify(legacy));
      const kinds: string[] = [];
      const runRole = async (spec: RunRoleSpec): Promise<ParentSummary> => {
        const i = spec.args.indexOf("--kind");
        const kind = i >= 0 ? spec.args[i + 1]! : "evaluator";
        kinds.push(kind);
        const base: ParentSummary = { roleKind: kind as ParentSummary["roleKind"], backend: "stub", model: "stub-1", ok: true, errors: [], tokens: 0, costUsd: 0 };
        return kind === "evaluator" ? { ...base, verdict: "pass", weightedTotal: 95, sameModelGrade: false } : base;
      };
      const res = await resumeConduct(ctx, runId, { surface: "auto" }, {
        runRole,
        brain: null,
        ensureUnitWorktreeFn: (async (_c: unknown, name: string, src: string) => ({ dir: `/wt/${name}`, branch: `sparra/${name}`, src, created: false })) as never,
      });
      expect(res.status).toBe("resumed");
      const st = res.status === "resumed" ? res.state : undefined;
      expect(st!.brain).toBe("hybrid");
      expect(st!.units[0]!.outcome).toBe("accepted");
      // The hybrid path re-entered at generate (contract reused) — a generator + an evaluator ran.
      expect(kinds).toEqual(["generator", "evaluator"]);
      const onDisk = JSON.parse(fs.readFileSync(path.join(runDir, "run.json"), "utf8")) as ConductRunState;
      expect(onDisk.brain).toBe("hybrid");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ─────────────────────── simp-g1: never-tuned knobs retired into constants ───────────────────────

/** A nested config object from dotted paths. */
function nested(entries: readonly { path: string; value: unknown }[]): Record<string, unknown> {
  const acc: Record<string, unknown> = {};
  for (const { path: p, value } of entries) {
    const segs = p.split(".");
    let cur = acc;
    for (const s of segs.slice(0, -1)) cur = (cur[s] ??= {}) as Record<string, unknown>;
    cur[segs.at(-1)!] = value;
  }
  return acc;
}
const configWarnings = () => out.join("").split("\n").filter((l) => /config (keys|values|knobs) ignored/.test(l));

describe("simp-g1: retired knobs load through the one removed/retired mechanism", () => {
  it("every retired knob is gone from defaultConfig(), and its fixed value equals the code constant", () => {
    const def = defaultConfig() as unknown as Record<string, unknown>;
    expect(RETIRED_CONFIG_KNOBS).toHaveLength(28);
    for (const { path: p } of RETIRED_CONFIG_KNOBS) {
      const segs = p.split(".");
      const parent = segs.slice(0, -1).reduce<unknown>((o, s) => (o as Record<string, unknown>)?.[s], def);
      expect(parent, p).toBeTypeOf("object");
      expect(parent as object, p).not.toHaveProperty(segs.at(-1)!);
    }
    const fixed = Object.fromEntries(RETIRED_CONFIG_KNOBS.map((k) => [k.path, k.value]));
    expect(fixed).toMatchObject({
      "pivot.threshold": PIVOT_THRESHOLD,
      "build.assertionEscalateAfter": ASSERTION_ESCALATE_AFTER,
      "contract.assertionMin": CONTRACT_ASSERTION_MIN,
      "contract.assertionMax": CONTRACT_ASSERTION_MAX,
      "build.autoRestart.maxWaitSec": AUTO_RESTART_MAX_WAIT_SEC,
      "build.autoRestart.pollSec": AUTO_RESTART_POLL_SEC,
      "build.autoRestart.maxRestarts": AUTO_RESTART_MAX_RESTARTS,
      "evaluator.envBlockJudge.autoNoul": ENV_BLOCK_BANDS.autoNoul,
      "evaluator.envBlockJudge.autoConfidence": ENV_BLOCK_BANDS.autoConfidence,
      "evaluator.envBlockJudge.suspectNoul": ENV_BLOCK_BANDS.suspectNoul,
      "evaluator.envBlockJudge.concurrency": ENV_BLOCK_CONCURRENCY,
      "evaluator.envBlockJudge.timeoutMs": ENV_BLOCK_TIMEOUT_MS,
      "reflect.dedupe.autoThreshold": DEDUPE_BANDS.autoThreshold,
      "reflect.dedupe.suggestThreshold": DEDUPE_BANDS.suggestThreshold,
      "reflect.dedupe.maxSuggestions": DEDUPE_BANDS.maxSuggestions,
      "reflect.dedupe.concurrency": DEDUPE_CONCURRENCY,
      "scratch.orphanAgeHours": DEFAULT_ORPHAN_AGE_HOURS,
      "memory.tokenBudget": RELEVANT_TOKEN_BUDGET,
    });
  });

  it("an old template config (every retired knob at its former default + the removed blocks as the template wrote them) loads SILENTLY to defaultConfig()", async () => {
    const parsed = YAML.parse(TEMPLATE_REMOVED_YAML) as Record<string, Record<string, unknown>>;
    const retired = nested(RETIRED_CONFIG_KNOBS) as Record<string, Record<string, unknown>>;
    for (const [k, v] of Object.entries(retired)) parsed[k] = { ...(parsed[k] ?? {}), ...v };
    parsed.build!.autoRestart = { enabled: false, ...(retired.build!.autoRestart as object) }; // kept sibling of a depth-3 key
    const { dir, paths } = await projectWith(YAML.stringify(parsed));
    try {
      expect(await loadConfig(paths)).toEqual(defaultConfig());
      expect(configWarnings()).toEqual([]);
      out = [];
      const ctx = await loadCtx(dir, { allowUntrusted: true });
      expect(ctx.config).toEqual(defaultConfig());
      expect(configWarnings()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pivot.threshold: 40 + build.refute.enabled: true → exactly ONE warning naming both (with the fixed value); loads to defaultConfig()", async () => {
    const { dir, paths } = await projectWith("pivot:\n  threshold: 40\n  N: 3\nbuild:\n  refute: { enabled: true }\n");
    try {
      expect(await loadConfig(paths)).toEqual(defaultConfig());
      const lines = configWarnings();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("pivot.threshold: 40 (fixed at 50)");
      expect(lines[0]).toContain("build.refute");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("depth-3 retired keys drop without disturbing kept siblings; only a non-default one warns", async () => {
    const yaml = "evaluator:\n  envBlockJudge: { enabled: true, autoNoul: 0.6, concurrency: 4 }\nbuild:\n  autoRestart: { enabled: true, maxRestarts: 20 }\n";
    const { dir, paths } = await projectWith(yaml);
    try {
      const cfg = await loadConfig(paths);
      expect(cfg.evaluator.envBlockJudge).toEqual({ ...defaultConfig().evaluator.envBlockJudge, enabled: true });
      expect(cfg.build.autoRestart).toEqual({ enabled: true });
      const lines = configWarnings();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("evaluator.envBlockJudge.autoNoul: 0.6 (fixed at 0.8)");
      expect(lines[0]).not.toContain("concurrency");
      expect(lines[0]).not.toContain("maxRestarts");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("conduct.brain: llm still warns as before and resolves to defaultConfig()", async () => {
    const { dir, paths } = await projectWith("conduct:\n  brain: llm\n");
    try {
      expect(await loadConfig(paths)).toEqual(defaultConfig());
      expect(configWarnings()).toHaveLength(1);
      expect(configWarnings()[0]).toContain("conduct.brain: llm (using the default, hybrid)");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retired + removed keys never reach the trust hash; a trusted config carrying them stays trusted", async () => {
    const COMMANDS = "build:\n  verifyCommands: [npm test]\nformat:\n  command: prettier --write {file}\n";
    const base = YAML.parse(COMMANDS);
    const withRetired = YAML.parse(COMMANDS);
    withRetired.build = { ...withRetired.build, flakinessReruns: 5, zeroCostTokenCap: 0, autoRestart: { maxRestarts: 3 } };
    withRetired.format = { ...withRetired.format, autodetect: false };
    withRetired.pivot = { threshold: 40, resetWorkspace: true };
    withRetired.conduct = { shadowJudge: { enabled: false } };
    const h = configTrustHash(commandBearingSubset(base));
    expect(h).not.toBeNull();
    expect(configTrustHash(commandBearingSubset(withRetired))).toBe(h);
    const { dir } = await projectWith(YAML.stringify(withRetired));
    try {
      recordTrust(h!);
      const ctx = await loadCtx(dir);
      expect(ctx.config.build.verifyCommands).toEqual(["npm test"]);
      expect(ctx.config.build).not.toHaveProperty("flakinessReruns");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
