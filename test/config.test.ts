import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";

// The logger is a no-op under vitest; replace `warn` with a spy so the normalization warns can be counted.
vi.mock("../src/util/log.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/util/log.ts")>()),
  warn: vi.fn(),
}));

import { warn } from "../src/util/log.ts";
import { normalizeEnvBlockJudgeConfig } from "../src/build/envBlockJudge.ts";
import { deepMerge, defaultConfig, loadConfig, normalizeMemoryConfig, writeDefaultConfig, type SparraConfig } from "../src/config.ts";
import { allowVerifyBash } from "../src/sdk/scoping.ts";
import { Paths } from "../src/paths.ts";

describe("deepMerge", () => {
  it("scalar override: {a:1} + {a:2} → {a:2}", () => {
    expect(deepMerge({ a: 1 }, { a: 2 })).toEqual({ a: 2 });
  });

  it("nested object merge: {a:{b:1}} + {a:{c:2}} → {a:{b:1,c:2}}", () => {
    expect(deepMerge({ a: { b: 1 } }, { a: { c: 2 } })).toEqual({ a: { b: 1, c: 2 } });
  });

  it("array replacement (not merge): {a:[1,2]} + {a:[3]} → {a:[3]}", () => {
    expect(deepMerge({ a: [1, 2] }, { a: [3] })).toEqual({ a: [3] });
  });

  it("keys absent in over are preserved from base", () => {
    expect(deepMerge({ a: 1, b: 2 }, { a: 99 })).toEqual({ a: 99, b: 2 });
  });

  it("over=null returns base unchanged", () => {
    expect(deepMerge({ a: 1 }, null)).toEqual({ a: 1 });
  });

  it("deeply nested merge preserves sibling keys", () => {
    const base = { x: { y: { z: 1, w: 2 } } };
    const over = { x: { y: { z: 9 } } };
    expect(deepMerge(base, over)).toEqual({ x: { y: { z: 9, w: 2 } } });
  });
});

describe("exercise.sandbox knob", () => {
  it("defaults to workspace-write", () => {
    expect(defaultConfig().exercise.sandbox).toBe("workspace-write");
  });

  it("a YAML override of exercise.sandbox loads as read-only (deepMerge over defaults)", () => {
    const merged = deepMerge<SparraConfig>(defaultConfig(), { exercise: { sandbox: "read-only" } });
    expect(merged.exercise.sandbox).toBe("read-only");
    // Sibling exercise.* knobs survive the partial merge.
    expect(merged.exercise.mechanism).toBe("cli");
    expect(merged.exercise.runExistingTests).toBe(true);
  });

  it("accepts the opt-in danger-full-access exercise sandbox (the iOS/CoreSimulatorService mode)", () => {
    const merged = deepMerge<SparraConfig>(defaultConfig(), { exercise: { sandbox: "danger-full-access" } });
    expect(merged.exercise.sandbox).toBe("danger-full-access");
  });
});

describe("build.distillTechnique knob", () => {
  it("defaults to false", () => {
    expect(defaultConfig().build.distillTechnique).toBe(false);
  });

  it("a partial YAML override to true is respected and keeps sibling build.* knobs", () => {
    const merged = deepMerge<SparraConfig>(defaultConfig(), { build: { distillTechnique: true } });
    expect(merged.build.distillTechnique).toBe(true);
    // Sibling build.* knobs survive the partial merge.
    expect(merged.build.maxRoundsPerItem).toBe(defaultConfig().build.maxRoundsPerItem);
  });

  it("is loaded from a YAML config file (loadConfig parses + respects the override)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-config-"));
    const paths = new Paths(dir);
    await paths.ensureScaffold();
    fs.writeFileSync(paths.config, "build:\n  distillTechnique: true\n");
    const cfg = await loadConfig(paths);
    expect(cfg.build.distillTechnique).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("memory.retrieval knob", () => {
  it("defaults to 'recent'", () => {
    expect(defaultConfig().memory).toEqual({ retrieval: "recent" });
    vi.mocked(warn).mockClear();
    expect(normalizeMemoryConfig(undefined)).toEqual(defaultConfig().memory);
    expect(vi.mocked(warn)).not.toHaveBeenCalled();
  });

  it("valid values pass through with no warn; loadConfig parses them", async () => {
    vi.mocked(warn).mockClear();
    expect(normalizeMemoryConfig({ retrieval: "relevant" })).toEqual({ retrieval: "relevant" });
    expect(vi.mocked(warn)).not.toHaveBeenCalled();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-config-"));
    const paths = new Paths(dir);
    await paths.ensureScaffold();
    fs.writeFileSync(paths.config, "memory:\n  retrieval: relevant\n");
    const cfg = await loadConfig(paths);
    expect(cfg.memory).toEqual({ retrieval: "relevant" });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["retrieval: 'bogus'", { retrieval: "bogus" }, "retrieval"],
    ["retrieval: 3", { retrieval: 3 }, "retrieval"],
  ])("invalid %s → default for it, exactly one warn naming it", (_n, bad, key) => {
    vi.mocked(warn).mockClear();
    const out = normalizeMemoryConfig(bad as never);
    expect(out).toEqual(defaultConfig().memory);
    expect(vi.mocked(warn)).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(warn).mock.calls[0]![0])).toContain(key);
  });

  it("build.distillTechnique parsing unchanged alongside memory", () => {
    const merged = deepMerge<SparraConfig>(defaultConfig(), { memory: { retrieval: "relevant" }, build: { distillTechnique: true } });
    expect(merged.build.distillTechnique).toBe(true);
    expect(merged.memory.retrieval).toBe("relevant");
  });
});

describe("minimal sparra init config (simp-g1)", () => {
  for (const [mode, strictness] of [["greenfield", "free"], ["existing", "moderate"]] as const) {
    for (const docsDir of ["", "docs"]) {
      it(`${mode}${docsDir ? " + docsDir" : ""}: only the editable sections, loading to defaultConfig() + deviation/docsDir`, async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-config-"));
        const paths = new Paths(dir);
        await paths.ensureScaffold();
        await writeDefaultConfig(paths, mode, docsDir);
        const text = fs.readFileSync(paths.config, "utf8");
        expect(text).toMatch(/^# .*\n# Every other knob has a default; see docs\/configuration\.md/);
        const raw = YAML.parse(text);
        const def = defaultConfig();
        expect(Object.keys(raw).sort()).toEqual(
          ["roles", "build", "exercise", "deviation", "review", "git", ...(docsDir ? ["docsDir"] : [])].sort()
        );
        expect(raw.roles).toEqual(def.roles);
        expect(Object.keys(raw.build).sort()).toEqual(["maxBudgetUsdPerItem", "maxTurnsPerSession", "verifyCommands"]);
        expect(raw.exercise).toEqual({ mechanism: def.exercise.mechanism });
        expect(raw.deviation).toEqual({ strictness });
        expect(raw.review).toEqual({ enabled: def.review.enabled });
        expect(raw.git).toEqual({ autoCommit: def.git.autoCommit });
        vi.mocked(warn).mockClear();
        const want = defaultConfig();
        want.deviation.strictness = strictness;
        want.docsDir = docsDir;
        expect(await loadConfig(paths)).toEqual(want);
        expect(vi.mocked(warn)).not.toHaveBeenCalled();
        fs.rmSync(dir, { recursive: true, force: true });
      });
    }
  }
});

describe("git.provisionDeps knob", () => {
  it("defaults to { enabled: true, dirs: ['node_modules'], swiftPackages: true }", () => {
    expect(defaultConfig().git.provisionDeps).toEqual({ enabled: true, dirs: ["node_modules"], swiftPackages: true });
  });

  it("a partial YAML override of enabled keeps dirs, swiftPackages AND sibling git knobs", () => {
    const merged = deepMerge<SparraConfig>(defaultConfig(), { git: { provisionDeps: { enabled: false } } });
    expect(merged.git.provisionDeps.enabled).toBe(false);
    expect(merged.git.provisionDeps.dirs).toEqual(["node_modules"]); // sibling key survives the partial merge
    expect(merged.git.provisionDeps.swiftPackages).toBe(true); // sibling key survives the partial merge
    expect(merged.git.strategy).toBe("worktree"); // sibling git.* knob survives
  });
});

describe("build.verifyCommands knob", () => {
  it("defaults to a non-empty list including npm test + tsc", () => {
    const v = defaultConfig().build.verifyCommands;
    expect(v.length).toBeGreaterThan(0);
    expect(v).toContain("npm test");
    expect(v).toContain("tsc");
  });

  it("the default list contains NO package-fetching (npx) or mutating/install entries", () => {
    const v = defaultConfig().build.verifyCommands;
    expect(v.some((c) => c.includes("npx"))).toBe(false);
    expect(v.some((c) => /install|publish|\brm\b|git (commit|push)|curl|wget/.test(c))).toBe(false);
    // And every default entry is itself auto-approvable (none would be self-disqualified).
    for (const c of v) expect(allowVerifyBash("Bash", { command: c }, v)).toMatch(/Auto-approved/);
  });

  it("a YAML override replaces the array (deepMerge), siblings preserved", () => {
    const merged = deepMerge<SparraConfig>(defaultConfig(), { build: { verifyCommands: ["npm test"] } });
    expect(merged.build.verifyCommands).toEqual(["npm test"]);
    expect(merged.build.maxRoundsPerItem).toBe(defaultConfig().build.maxRoundsPerItem); // sibling survives
  });
});

describe("run-level budget knobs (maxBudgetUsdPerRun / maxWallClockMinutesPer{Item,Run})", () => {
  it("default to 0 (off)", () => {
    const b = defaultConfig().build;
    expect(b.maxBudgetUsdPerRun).toBe(0);
    expect(b.maxWallClockMinutesPerItem).toBe(0);
    expect(b.maxWallClockMinutesPerRun).toBe(0);
  });

  it("an old config that lacks them deep-merges to 0 and keeps its own per-item caps", () => {
    const merged = deepMerge<SparraConfig>(defaultConfig(), { build: { maxBudgetUsdPerItem: 5, maxTokensPerItem: 1000 } });
    expect(merged.build.maxBudgetUsdPerRun).toBe(0);
    expect(merged.build.maxWallClockMinutesPerItem).toBe(0);
    expect(merged.build.maxWallClockMinutesPerRun).toBe(0);
    expect(merged.build.maxBudgetUsdPerItem).toBe(5);
    expect(merged.build.maxTokensPerItem).toBe(1000);
  });

  it("an override sets each knob without disturbing its siblings", () => {
    const merged = deepMerge<SparraConfig>(defaultConfig(), { build: { maxBudgetUsdPerRun: 40, maxWallClockMinutesPerRun: 240 } });
    expect(merged.build.maxBudgetUsdPerRun).toBe(40);
    expect(merged.build.maxWallClockMinutesPerRun).toBe(240);
    expect(merged.build.maxWallClockMinutesPerItem).toBe(0);
  });
});


describe("evaluator.envBlockJudge (Jev env-blocked annotation)", () => {
  it("defaults equal the documented block, and are opt-in", () => {
    expect(defaultConfig().evaluator.envBlockJudge).toEqual({
      enabled: false,
      model: "jev-1.13.0",
      apiKeyEnv: "TYPESAFE_API_KEY",
    });
  });

  it("a config without it deep-merges to the defaults; a partial block merges over them (secondOpinion sibling kept)", () => {
    const merged = deepMerge<SparraConfig>(defaultConfig(), { evaluator: { secondOpinion: { enabled: true } } });
    expect(merged.evaluator.envBlockJudge).toEqual(defaultConfig().evaluator.envBlockJudge);
    const partial = deepMerge<SparraConfig>(defaultConfig(), { evaluator: { envBlockJudge: { enabled: true, model: "jev-2" } } });
    expect(partial.evaluator.envBlockJudge).toEqual({ ...defaultConfig().evaluator.envBlockJudge, enabled: true, model: "jev-2" });
    expect(partial.evaluator.secondOpinion.enabled).toBe(false);
  });

  it("normalize: valid values pass through with no warn", () => {
    vi.mocked(warn).mockClear();
    const good = { enabled: true, model: "jev-x", apiKeyEnv: "K" };
    expect(normalizeEnvBlockJudgeConfig(good)).toEqual(good);
    expect(normalizeEnvBlockJudgeConfig(undefined)).toEqual(defaultConfig().evaluator.envBlockJudge);
    expect(vi.mocked(warn)).not.toHaveBeenCalled();
  });

  it.each([
    ["model: ''", { model: "" }],
    ["apiKeyEnv: 7", { apiKeyEnv: 7 }],
  ])("normalize: invalid %s → default for it, exactly one warn", (_n, bad) => {
    vi.mocked(warn).mockClear();
    const def = defaultConfig().evaluator.envBlockJudge;
    const out = normalizeEnvBlockJudgeConfig({ enabled: true, ...bad } as never);
    expect(vi.mocked(warn)).toHaveBeenCalledTimes(1);
    expect(out.enabled).toBe(true);
    for (const k of Object.keys(bad) as (keyof typeof def)[]) expect(out[k]).toBe(def[k]);
  });

  it.each([["yes"], [1], [null], [{}]])("normalize: non-boolean enabled %j → default false, one warn naming `enabled`", (enabled) => {
    vi.mocked(warn).mockClear();
    const out = normalizeEnvBlockJudgeConfig({ enabled } as never);
    expect(out.enabled).toBe(false);
    expect(vi.mocked(warn)).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(warn).mock.calls[0]![0])).toContain("enabled");
  });

  it("normalize: enabled true/false/absent are valid → no warn", () => {
    vi.mocked(warn).mockClear();
    expect(normalizeEnvBlockJudgeConfig({ enabled: true }).enabled).toBe(true);
    expect(normalizeEnvBlockJudgeConfig({ enabled: false }).enabled).toBe(false);
    expect(normalizeEnvBlockJudgeConfig({}).enabled).toBe(false);
    expect(vi.mocked(warn)).not.toHaveBeenCalled();
  });

  it("normalize: several invalid values still produce ONE warn naming them", () => {
    vi.mocked(warn).mockClear();
    const out = normalizeEnvBlockJudgeConfig({ model: "", apiKeyEnv: 7 } as never);
    expect(out).toEqual(defaultConfig().evaluator.envBlockJudge);
    expect(vi.mocked(warn)).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(warn).mock.calls[0]![0])).toMatch(/model.*apiKeyEnv/);
  });
});
