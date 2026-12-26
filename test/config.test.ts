import { describe, it, expect, vi, afterEach } from "vitest";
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
import { deepMerge, defaultConfig, loadConfig, normalizeMemoryConfig, writeDefaultConfig, type SparraConfig } from "../src/config.ts";
import { allowVerifyBash } from "../src/sdk/scoping.ts";
import { COMMAND_BEARING_FIELDS } from "../src/trust.ts";
import { Paths } from "../src/paths.ts";
import { configFromParsed, idleTimeoutMs, parseEvaluatorMode } from "../src/config.ts";
import { commandBearingSubset, configTrustHash, evaluateConfigTrust } from "../src/trust.ts";

describe("evaluator.mode knob", () => {
  it("defaults to auto; a written mode is honored", () => {
    expect(defaultConfig().evaluator.mode).toBe("auto");
    expect(configFromParsed({ evaluator: { mode: "evidence" } }, "/p/config.yaml").evaluator.mode).toBe("evidence");
    expect(configFromParsed({ evaluator: { mode: "inspect" } }, "/p/config.yaml").evaluator.mode).toBe("inspect");
    // Untouched siblings survive the merge.
    expect(configFromParsed({ evaluator: { mode: "exercise" } }, "/p/config.yaml").evaluator.secondOpinion.enabled).toBe(false);
    expect(configFromParsed({}, "/p/config.yaml").evaluator.mode).toBe("auto");
  });

  it.each([["bogus"], [true], [null], [""]])("an unknown value (%j) throws on load, naming the knob and the allowed set", (mode) => {
    expect(() => configFromParsed({ evaluator: { mode } }, "/p/config.yaml")).toThrow(/evaluator\.mode must be one of: inspect, evidence, exercise, auto/);
  });

  it("parseEvaluatorMode accepts the four modes and throws on anything else", () => {
    for (const m of ["inspect", "evidence", "exercise", "auto"]) expect(parseEvaluatorMode(m)).toBe(m);
    expect(() => parseEvaluatorMode(undefined, "--evaluator-mode")).toThrow(/--evaluator-mode must be one of/);
  });

  it("is not command-bearing: the trust hash is identical with and without it", () => {
    const without = { build: { verifyCommands: ["npm test"] } };
    const withMode = { build: { verifyCommands: ["npm test"] }, evaluator: { mode: "evidence" } };
    const a = configTrustHash(commandBearingSubset(without));
    const b = configTrustHash(commandBearingSubset(withMode));
    expect(a).toMatch(/^sha256:/);
    expect(b).toBe(a);
    const store = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-trust-")), "trust.json");
    expect(evaluateConfigTrust(withMode, "/p/config.yaml", store).hash).toBe(evaluateConfigTrust(without, "/p/config.yaml", store).hash);
  });
});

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

describe("sparra init config: derived verifyCommands + exercise.ios.cli (fs-setup)", () => {
  const dirs: string[] = [];
  const savedPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = savedPath;
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-init-cfg-"));
    dirs.push(d);
    return d;
  };
  /** A PATH holding only executable stubs for `bins` — the real default lookup reads it. */
  const stubPath = (bins: string[]) => {
    const bin = tmp();
    for (const b of bins) {
      fs.writeFileSync(path.join(bin, b), "#!/bin/sh\nexit 0\n");
      fs.chmodSync(path.join(bin, b), 0o755);
    }
    process.env.PATH = bin;
  };
  const written = async (setup: (root: string) => void) => {
    const root = tmp();
    setup(root);
    const paths = new Paths(root);
    await paths.ensureScaffold();
    await writeDefaultConfig(paths, "existing");
    return YAML.parse(fs.readFileSync(paths.config, "utf8"));
  };
  const swiftPkg = (root: string) => fs.writeFileSync(path.join(root, "Package.swift"), "// swift-tools-version:5.9\n");

  it("Apple project: both binaries → mobilebuildmcp; only xcodebuildmcp → xcodebuildmcp; neither → no exercise.ios", async () => {
    stubPath(["mobilebuildmcp", "xcodebuildmcp"]);
    expect((await written(swiftPkg)).exercise).toEqual({ mechanism: "cli", ios: { cli: "mobilebuildmcp" } });
    stubPath(["xcodebuildmcp"]);
    expect((await written(swiftPkg)).exercise.ios).toEqual({ cli: "xcodebuildmcp" });
    stubPath([]);
    expect((await written(swiftPkg)).exercise).toEqual({ mechanism: "cli" });
  });

  it("a project.yml-only or root App.xcodeproj/ (a directory) project gets the key; a non-Apple one doesn't", async () => {
    stubPath(["mobilebuildmcp"]);
    expect((await written((r) => fs.writeFileSync(path.join(r, "project.yml"), "name: App\n"))).exercise.ios).toEqual({ cli: "mobilebuildmcp" });
    expect((await written((r) => fs.mkdirSync(path.join(r, "App.xcodeproj")))).exercise.ios).toEqual({ cli: "mobilebuildmcp" });
    const plain = await written((r) => fs.writeFileSync(path.join(r, "package.json"), '{"scripts":{"test":"x"}}'));
    expect(plain.exercise).toEqual({ mechanism: "cli" });
    expect(plain.build.verifyCommands).toEqual(["npm test"]);
  });

  it("writes the derived verifyCommands; the generic default list only when nothing derives (defaultConfig unchanged)", async () => {
    stubPath([]);
    const cfg = await written((r) => {
      fs.writeFileSync(path.join(r, "Makefile"), "test:\n\tswift test\nserver-test:\n");
      swiftPkg(r);
    });
    expect(cfg.build.verifyCommands).toEqual(["make test", "make server-test", "swift build", "swift test"]);
    const def = defaultConfig().build.verifyCommands;
    expect(def).toHaveLength(23);
    expect((await written(() => {})).build.verifyCommands).toEqual(def);
  });
});

describe("git.provisionDeps knob", () => {
  it("defaults to { enabled: true, dirs: ['node_modules'], swiftPackages: true }", () => {
    expect(defaultConfig().git.provisionDeps).toEqual({ enabled: true, dirs: ["node_modules"], submodules: true, swiftPackages: true });
  });

  it("submodules defaults to true; a partial YAML `submodules: false` keeps enabled/dirs/swiftPackages; not command-bearing", async () => {
    expect(defaultConfig().git.provisionDeps.submodules).toBe(true);
    const merged = deepMerge<SparraConfig>(defaultConfig(), { git: { provisionDeps: { submodules: false } } });
    expect(merged.git.provisionDeps).toEqual({ enabled: true, dirs: ["node_modules"], submodules: false, swiftPackages: true });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-config-"));
    try {
      const paths = new Paths(dir);
      await paths.ensureScaffold();
      fs.writeFileSync(paths.config, "git:\n  provisionDeps:\n    submodules: false\n");
      const cfg = await loadConfig(paths);
      expect(cfg.git.provisionDeps).toEqual({ enabled: true, dirs: ["node_modules"], submodules: false, swiftPackages: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect((COMMAND_BEARING_FIELDS as readonly string[]).some((f) => f.includes("submodules") || f.includes("provisionDeps"))).toBe(false);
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

describe("build.verifyTimeoutSeconds (fl-signals T3)", () => {
  it("defaults to 300, accepts a positive integer, and rejects anything else naming the key", () => {
    expect(configFromParsed({}, "/p/config.yaml").build.verifyTimeoutSeconds).toBe(300);
    expect(configFromParsed({ build: { verifyTimeoutSeconds: 900 } }, "/p/config.yaml").build.verifyTimeoutSeconds).toBe(900);
    for (const bad of [0, -5, 1.5, "300", null]) {
      expect(() => configFromParsed({ build: { verifyTimeoutSeconds: bad } }, "/p/config.yaml")).toThrow(/build\.verifyTimeoutSeconds/);
    }
  });
});

describe("build.idleTimeoutMinutes (rr-procs)", () => {
  it("defaults above the default verify timeout, so a quiet default verify can't trip it", () => {
    const b = defaultConfig().build;
    expect(b.idleTimeoutMinutes * 60).toBeGreaterThan(b.verifyTimeoutSeconds);
    expect(idleTimeoutMs(b)).toBe(b.idleTimeoutMinutes * 60_000);
  });

  it("is a non-negative integer: -1 / 1.5 / '30' / null throw naming the key; 0 loads (disabled)", () => {
    for (const bad of [-1, 1.5, "30", null]) {
      expect(() => configFromParsed({ build: { idleTimeoutMinutes: bad } }, "/p/config.yaml")).toThrow(/build\.idleTimeoutMinutes/);
    }
    const off = configFromParsed({ build: { idleTimeoutMinutes: 0 } }, "/p/config.yaml");
    expect(off.build.idleTimeoutMinutes).toBe(0);
    expect(idleTimeoutMs(off.build)).toBe(0);
    expect(configFromParsed({ build: { idleTimeoutMinutes: 45 } }, "/p/config.yaml").build.idleTimeoutMinutes).toBe(45);
  });

  it("the effective limit is floored at verifyTimeoutSeconds + 60 s", () => {
    const cfg = configFromParsed({ build: { verifyTimeoutSeconds: 3600, idleTimeoutMinutes: 30 } }, "/p/config.yaml");
    expect(idleTimeoutMs(cfg.build)).toBeGreaterThanOrEqual(3_660_000);
    expect(idleTimeoutMs({ idleTimeoutMinutes: 120, verifyTimeoutSeconds: 3600 })).toBe(7_200_000); // above the floor: the knob
  });

  it("is not command-bearing: setting it leaves the config trust hash unchanged", () => {
    const base = { build: { verifyCommands: ["npm test"] } };
    const withKnob = { build: { verifyCommands: ["npm test"], idleTimeoutMinutes: 5 } };
    expect(configTrustHash(commandBearingSubset(withKnob))).toBe(configTrustHash(commandBearingSubset(base)));
  });
});

describe("evaluator.maxUnrunFraction (unit ex-env)", () => {
  it("defaults to 0.5 and accepts 0, 0.5 and 1", () => {
    expect(defaultConfig().evaluator.maxUnrunFraction).toBe(0.5);
    expect(configFromParsed({}, "/p/config.yaml").evaluator.maxUnrunFraction).toBe(0.5);
    for (const ok of [0, 0.5, 1]) {
      expect(configFromParsed({ evaluator: { maxUnrunFraction: ok } }, "/p/config.yaml").evaluator.maxUnrunFraction).toBe(ok);
    }
  });

  it("rejects out-of-range, string, null and non-finite values naming the key", () => {
    for (const bad of [-0.1, 1.5, "0.5", null, NaN, Infinity]) {
      expect(() => configFromParsed({ evaluator: { maxUnrunFraction: bad } }, "/p/config.yaml")).toThrow(/evaluator\.maxUnrunFraction/);
    }
    // As written in YAML (.nan / .inf parse to non-finite numbers).
    for (const src of ["evaluator:\n  maxUnrunFraction: .nan\n", "evaluator:\n  maxUnrunFraction: .inf\n"]) {
      expect(() => configFromParsed(YAML.parse(src), "/p/config.yaml")).toThrow(/evaluator\.maxUnrunFraction must be a number in \[0, 1\]/);
    }
  });

  it("throws from loadConfig — before anything (any backend call) uses the config", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-maxunrun-"));
    const paths = new Paths(dir);
    fs.mkdirSync(path.dirname(paths.config), { recursive: true });
    fs.writeFileSync(paths.config, "evaluator:\n  maxUnrunFraction: 1.5\n");
    await expect(loadConfig(paths)).rejects.toThrow(/evaluator\.maxUnrunFraction/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("is not command-bearing (the trust hash ignores it)", () => {
    expect(COMMAND_BEARING_FIELDS.some((f) => String(f).includes("maxUnrunFraction"))).toBe(false);
    const base = { build: { verifyCommands: ["npm test"] } };
    expect(configTrustHash(commandBearingSubset({ ...base, evaluator: { maxUnrunFraction: 0.2 } }))).toBe(configTrustHash(commandBearingSubset(base)));
  });
});

describe("rr-home: evaluator.scratchHome / evaluator.guardPaths are not command-bearing", () => {
  it("absent from COMMAND_BEARING_FIELDS; the trust hash is identical with and without them", () => {
    expect(COMMAND_BEARING_FIELDS as readonly string[]).not.toContain("evaluator.scratchHome");
    expect(COMMAND_BEARING_FIELDS as readonly string[]).not.toContain("evaluator.guardPaths");
    const base = { build: { verifyCommands: ["npm test"] } };
    const withKnobs = { ...base, evaluator: { scratchHome: true, guardPaths: ["~/.claude/skills", "/tmp/x"] } };
    expect(configTrustHash(commandBearingSubset(withKnobs))).toBe(configTrustHash(commandBearingSubset(base)));
    expect(configFromParsed(withKnobs, "/c.yaml").evaluator).toMatchObject({ scratchHome: true, guardPaths: ["~/.claude/skills", "/tmp/x"] });
  });
});

describe("fk-queue: build.serialGates", () => {
  it("A18: defaults to false; true/false load; a string, a number or null throws naming the knob (raw YAML)", () => {
    expect(defaultConfig().build.serialGates).toBe(false);
    expect(configFromParsed(YAML.parse("build:\n  serialGates: true\n"), "/c.yaml").build.serialGates).toBe(true);
    expect(configFromParsed(YAML.parse("build:\n  serialGates: false\n"), "/c.yaml").build.serialGates).toBe(false);
    expect(configFromParsed(YAML.parse("build:\n  maxRoundsPerItem: 2\n"), "/c.yaml").build.serialGates).toBe(false);
    for (const raw of ['"false"', "1", "null", "~", "yes-please"]) {
      expect(() => configFromParsed(YAML.parse(`build:\n  serialGates: ${raw}\n`), "/c.yaml"), raw).toThrow(/build\.serialGates must be true or false/);
    }
  });

  it("A18: not command-bearing — absent from the subset, and the trust hash is unchanged by it", () => {
    expect(COMMAND_BEARING_FIELDS as readonly string[]).not.toContain("build.serialGates");
    const base = { build: { verifyCommands: ["npm test"] } };
    const withKnob = { build: { verifyCommands: ["npm test"], serialGates: true } };
    const subset = commandBearingSubset(withKnob);
    expect(JSON.stringify(subset)).not.toContain("serialGates");
    expect(configTrustHash(subset)).toBe(configTrustHash(commandBearingSubset(base)));
  });
});

describe("sp-pool — exercise.ios.simulators / simulatorEnv", () => {
  it("defaults to an empty pool + SIMULATOR; rejects a shell-bearing entry and a denylisted name variable", () => {
    expect(defaultConfig().exercise.ios).toMatchObject({ simulators: [], simulatorEnv: "SIMULATOR" });
    expect(() => configFromParsed({ exercise: { ios: { simulators: ["iPhone 17 Pro; rm -rf ~"] } } }, "/c.yaml")).toThrow(/exercise\.ios\.simulators\[0\]/);
    expect(() => configFromParsed({ exercise: { ios: { simulatorEnv: "PATH" } } }, "/c.yaml")).toThrow(/exercise\.ios\.simulatorEnv PATH is a security-relevant variable/);
    expect(configFromParsed({ exercise: { ios: { simulators: ["iPad Pro 13-inch (M4)"], simulatorEnv: "MY_SIM" } } }, "/c.yaml").exercise.ios).toMatchObject({
      simulators: ["iPad Pro 13-inch (M4)"],
      simulatorEnv: "MY_SIM",
      cli: "xcodebuildmcp",
    });
  });
});

describe("sp-touchstone — exercise.ios.touchstone", () => {
  it("A13: defaults to auto, loads off, refuses a path, a command or a boolean, naming the knob", () => {
    expect(defaultConfig().exercise.ios.touchstone).toBe("auto");
    expect(configFromParsed({ build: { maxRoundsPerItem: 2 } }, "/c.yaml").exercise.ios.touchstone).toBe("auto");
    expect(configFromParsed({ exercise: { ios: { touchstone: "off" } } }, "/c.yaml").exercise.ios.touchstone).toBe("off");
    for (const bad of ["/usr/local/bin/touchstone", "touchstone", true]) {
      expect(() => configFromParsed({ exercise: { ios: { touchstone: bad } } }, "/c.yaml"), String(bad)).toThrow(/exercise\.ios\.touchstone must be "auto" or "off"/);
    }
  });

  it("A13: simulatorEnv may not be TOUCHSTONE_LEASE; the knob is not command-bearing (trust hash unchanged)", () => {
    expect(() => configFromParsed({ exercise: { ios: { simulatorEnv: "TOUCHSTONE_LEASE" } } }, "/c.yaml")).toThrow(/must not be TOUCHSTONE_LEASE/);
    const base = { build: { verifyCommands: ["npm test"] }, exercise: { ios: { simulators: ["iPhone 16e"] } } };
    const withKnob = { ...base, exercise: { ios: { simulators: ["iPhone 16e"], touchstone: "off" } } };
    expect(configTrustHash(commandBearingSubset(withKnob))).toBe(configTrustHash(commandBearingSubset(base)));
    expect(COMMAND_BEARING_FIELDS.some((f) => f.includes("touchstone"))).toBe(false);
  });
});
