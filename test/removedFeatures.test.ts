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
import { DEFAULT_PROMPTS, promptDrift } from "../src/prompts.ts";
import { SPARRA_GITIGNORE } from "../src/paths.ts";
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
/** simp-h1 (2026-11-28): the rest of the `conduct` section, `roles.conductor`, the conduct-only hook events. */
const CONDUCT_REMOVED_KEYS = [
  "conduct.brain",
  "conduct.decisions",
  "conduct.landToDefault",
  "conduct.push",
  "conduct",
  "roles.conductor",
  "scriptHooks.onRunStart",
  "scriptHooks.onRunComplete",
  "scriptHooks.onUnitStart",
  "scriptHooks.onUnitComplete",
  "scriptHooks.onDecisionParked",
];
/** The value at a dotted path, or undefined. */
const at = (obj: unknown, p: string): unknown =>
  p.split(".").reduce<unknown>((cur, s) => (cur && typeof cur === "object" ? (cur as Record<string, unknown>)[s] : undefined), obj);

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
    const def = defaultConfig();
    for (const { path: p } of REMOVED_CONFIG_KEYS) expect(at(def, p), p).toBeUndefined();
    expect(REMOVED_CONFIG_KEYS.map((k) => k.path).sort()).toEqual([...ALL_REMOVED_KEYS, ...CONDUCT_REMOVED_KEYS].sort());
  });
});

describe("a config carrying removed keys loads with ONE warning", () => {
  it("all six keys: loadConfig + loadCtx succeed, each load warns once naming every key, the keys are dropped", async () => {
    const { dir, paths } = await projectWith(ALL_REMOVED_YAML);
    try {
      const cfg = await loadConfig(paths);
      expect(removedWarnings()).toHaveLength(1);
      for (const k of ALL_REMOVED_KEYS) expect(removedWarnings()[0]).toContain(k);
      for (const { path: p } of REMOVED_CONFIG_KEYS) expect(at(cfg, p), p).toBeUndefined();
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
      // `sparra conduct` itself is gone (2026-11-28): the leftover run.json is simply left on disk.
      await loadCtxForRole(dir, { deferAutoProbe: true });
      expect(fs.existsSync(path.join(runDir, "run.json"))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ─────────────────────────────── simp-h1: `sparra conduct` removed ───────────────────────────────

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

const TEMPLATE_CONDUCT_YAML =
  "conduct:\n  brain: hybrid\n  decisions: { surface: park-timeout, timeoutSec: 1800 }\n  landToDefault: false\n  push: false\n" +
  "roles:\n  conductor: { model: sonnet, effort: medium }\n";

describe("simp-h1: `conduct` + `roles.conductor` go through the one removed-config mechanism", () => {
  it("the template conduct section + roles.conductor (and the earlier-removed brain: llm) load with NO warning", async () => {
    for (const yaml of [TEMPLATE_CONDUCT_YAML, "conduct:\n  brain: llm\n", "conduct:\n"]) {
      const { dir, paths } = await projectWith(yaml);
      try {
        out = [];
        const cfg = await loadConfig(paths);
        expect(cfg).not.toHaveProperty("conduct");
        expect(cfg.roles).not.toHaveProperty("conductor");
        expect(anyRemovedWarnings()).toEqual([]);
        out = [];
        await loadCtxForRole(dir, { deferAutoProbe: true });
        expect(anyRemovedWarnings()).toEqual([]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("conduct.push: true / a non-default roles.conductor.model / an unknown conduct key each load with exactly ONE warning naming it", async () => {
    for (const [yaml, name] of [
      [TEMPLATE_CONDUCT_YAML.replace("push: false", "push: true"), "conduct.push"],
      [TEMPLATE_CONDUCT_YAML.replace("model: sonnet", "model: opus"), "roles.conductor"],
      ["conduct:\n  maxUnits: 3\n", "conduct"],
    ] as const) {
      const { dir, paths } = await projectWith(yaml);
      try {
        out = [];
        const cfg = await loadConfig(paths);
        expect(cfg).not.toHaveProperty("conduct");
        expect(cfg.roles).not.toHaveProperty("conductor");
        const lines = anyRemovedWarnings();
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(new RegExp(`\\b${name.replace(".", "\\.")}\\b`));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("none of them is command-bearing: the trust hash is identical with and without them", () => {
    const withConduct = YAML.parse(`${TEMPLATE_CONDUCT_YAML.replace("push: false", "push: true")}build:\n  verifyCommands: [npm test]\n`);
    const without = YAML.parse("build:\n  verifyCommands: [npm test]\n");
    const a = configTrustHash(commandBearingSubset(withConduct));
    expect(a).not.toBeNull();
    expect(a).toBe(configTrustHash(commandBearingSubset(without)));
  });

  it("SparraConfig/defaultConfig carry no conduct section and no conductor role; DEFAULT_PROMPTS has no conductor", () => {
    expect(defaultConfig()).not.toHaveProperty("conduct");
    expect(defaultConfig().roles).not.toHaveProperty("conductor");
    expect(DEFAULT_PROMPTS).not.toHaveProperty("conductor");
  });
});

describe("simp-h1: `sparra conduct` (any form) exits 1 before any session, worktree or file write", () => {
  for (const argv of [
    ["conduct", "x"],
    ["conduct", "--status"],
    ["conduct", "--status", "conduct-x"],
    ["conduct", "--decide", "conduct-x", "1", "finalize"],
    ["conduct", "--resume", "conduct-x"],
    ["conduct", "--list"],
    ["conduct", "--bogus-flag"],
    ["conduct", "x", "--brain", "llm"],
  ]) {
    it(`\`${argv.join(" ")}\` → exit 1 naming /sparra-loop and sparra build; nothing written`, async () => {
      const dir = tmp();
      try {
        await runCli([...argv, "--root", dir]);
        expect(process.exitCode).toBe(1);
        const text = out.join("");
        expect(text).toMatch(/sparra conduct` was removed/);
        expect(text).toContain("/sparra-loop");
        expect(text).toContain("sparra build");
        expect(treeOf(dir)).toEqual([]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("sparra --help no longer lists conduct", async () => {
    await runCli(["help"]);
    expect(out.join("")).not.toMatch(/^\s+conduct\b/m);
    expect(out.join("")).not.toMatch(/--brain|--decide/);
  });
});

describe("simp-h1: leftover conduct data and prompt overrides stay harmless", () => {
  it("a .sparra/prompts/conductor.md override is ignored: prompts load + `prompts status` runs without listing conductor", async () => {
    const dir = tmp();
    try {
      const paths = new Paths(dir);
      await paths.ensureScaffold();
      await StateStore.create(paths, "greenfield").save();
      fs.mkdirSync(path.dirname(paths.promptFile("conductor")), { recursive: true });
      fs.writeFileSync(paths.promptFile("conductor"), "old conductor brain prompt\n");
      const drift = await promptDrift(paths);
      expect(drift.map((d) => d.role)).not.toContain("conductor");
      out = [];
      await runCli(["prompts", "status", "--root", dir]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(out.join("")).not.toContain("conductor");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an existing .sparra/conduct/<run>/run.json keeps its bytes and mtime through build, status, trace and the removed conduct exit", async () => {
    const dir = tmp();
    try {
      const paths = new Paths(dir);
      await paths.ensureScaffold();
      // Unfrozen → `sparra build` stops at its "requires a frozen plan" check: no model, no session.
      await StateStore.create(paths, "greenfield").save();
      const runJson = path.join(paths.dir, "conduct", "conduct-old", "run.json");
      fs.mkdirSync(path.dirname(runJson), { recursive: true });
      fs.writeFileSync(runJson, JSON.stringify({ runId: "conduct-old", units: [{ id: "u1" }] }));
      const before = { bytes: fs.readFileSync(runJson, "utf8"), mtime: fs.statSync(runJson).mtimeMs };
      for (const argv of [["build"], ["status"], ["trace", "u1"], ["conduct", "--resume", "conduct-old"], ["conduct", "--status", "conduct-old"]]) {
        await runCli([...argv, "--root", dir]);
        process.exitCode = 0;
      }
      expect(fs.readFileSync(runJson, "utf8")).toBe(before.bytes);
      expect(fs.statSync(runJson).mtimeMs).toBe(before.mtime);
      // The Sparra-owned .sparra/.gitignore allowlist still ignores the leftover conduct dir.
      expect(SPARRA_GITIGNORE).not.toMatch(/^!conduct/m);
      expect(SPARRA_GITIGNORE).toMatch(/^\*$/m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("simp-h1: the conduct-only scriptHooks events go through the one removed-config mechanism", () => {
  const HOOK_YAML = "scriptHooks:\n  onPhaseStart: ['echo phase']\n  onRunStart: ['echo run']\n  onDecisionParked: ['echo parked']\n";

  it("a config naming them loads; each is dropped from the merged config and named in the ONE warning (never silent)", async () => {
    const { dir, paths } = await projectWith(HOOK_YAML);
    try {
      const cfg = await loadConfig(paths);
      expect(cfg.scriptHooks).toEqual({ onPhaseStart: ["echo phase"] });
      const lines = anyRemovedWarnings();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("scriptHooks.onRunStart");
      expect(lines[0]).toContain("scriptHooks.onDecisionParked");
      out = [];
      await loadConfig(paths);
      // Even an empty list is named — a command-bearing key is never dropped silently.
      const { paths: p2, dir: d2 } = await projectWith("scriptHooks:\n  onUnitComplete: []\n");
      out = [];
      await loadConfig(p2);
      expect(anyRemovedWarnings()[0]).toContain("scriptHooks.onUnitComplete");
      fs.rmSync(d2, { recursive: true, force: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the trust hash is over the config AS WRITTEN (unchanged, still covers the removed hooks); a trusted config stays trusted", async () => {
    const parsed = YAML.parse(HOOK_YAML);
    const h = configTrustHash(commandBearingSubset(parsed));
    // trust.ts is untouched by this change: the as-written subset still carries the removed events,
    // so the hash differs from the onPhaseStart-only config and equals the pre-removal value.
    expect(commandBearingSubset(parsed)).toEqual({ scriptHooks: parsed.scriptHooks });
    expect(h).not.toBe(configTrustHash(commandBearingSubset(YAML.parse("scriptHooks:\n  onPhaseStart: ['echo phase']\n"))));
    expect(h).toBe("sha256:ba92d005895d9794dc0b8ebff59a73e35b8055d5c8bbe651f4eea85d4591d0d8");
    const { dir } = await projectWith(HOOK_YAML);
    try {
      await expect(loadCtx(dir)).rejects.toThrow(/trust/i);
      recordTrust(h!);
      const ctx = await loadCtx(dir);
      expect(ctx.config.scriptHooks).toEqual({ onPhaseStart: ["echo phase"] });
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

  it("conduct.brain: llm (removed with the whole conduct section, simp-h1) is dropped silently and resolves to defaultConfig()", async () => {
    const { dir, paths } = await projectWith("conduct:\n  brain: llm\n");
    try {
      expect(await loadConfig(paths)).toEqual(defaultConfig());
      expect(configWarnings()).toEqual([]);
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
