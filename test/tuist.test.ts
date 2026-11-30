import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectAppleProject, type AppleProjectKind } from "../src/detect.ts";
import { buildExerciser, iosGuidance } from "../src/sdk/exercise.ts";
import { appleConventions } from "../src/build/swiftConventions.ts";
import { generateItem } from "../src/build/generate.ts";
import { reviewItem } from "../src/build/review.ts";
import { runRole } from "../src/build/roleRun.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig, type SparraConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

const XCODEGEN_IOS = "- If the project is defined with XcodeGen (a project.yml is present) and the .xcodeproj is missing or stale, run `xcodegen generate` first.";
const XCODEGEN_MAC = "- If a project.yml is present (XcodeGen) and the .xcodeproj is missing/stale, run `xcodegen generate` first.";
const XCODEGEN_RULE = "Project: XcodeGen is authoritative — edit project.yml and run `xcodegen generate`; never hand-edit the .pbxproj.";
const PATH_DOT_WARNING = "with `path: .` — NEVER `path: ./`";

/** A fake fs: only the listed root entries exist. */
const fakeExists = (root: string, names: string[]) => (p: string) => names.some((n) => p === path.join(root, n));

function iosCfg(cli: string, platform: "ios" | "macos" = "ios"): SparraConfig {
  const cfg = defaultConfig();
  cfg.exercise.mechanism = "ios";
  cfg.exercise.ios = { cli, scheme: "App", simulator: "iPhone 16", platform };
  return cfg;
}

function expectTuistSteps(g: string): void {
  expect(g).toContain("`tuist install`");
  expect(g).toContain("`tuist generate --no-open` before building");
  expect(g).toMatch(/Never hand-edit the generated \.xcodeproj/);
  expect(g).not.toMatch(/xcodegen/i);
  expect(g.split("tuist generate --no-open").length - 1).toBe(1); // stated once
}

describe("detectAppleProject — pure, injectable, root-only", () => {
  const root = "/repo";
  const cases: [string[], AppleProjectKind | undefined][] = [
    [["Tuist"], "tuist"],
    [["Project.swift"], "tuist"],
    [["Workspace.swift"], "tuist"],
    [["project.yml"], "xcodegen"],
    [[], undefined],
    [["Package.swift", "README.md"], undefined],
    // Both present: Tuist wins (its manifest names are Tuist-only; a project.yml can be another tool's).
    [["project.yml", "Project.swift"], "tuist"],
    [["project.yml", "Tuist"], "tuist"],
  ];
  for (const [names, want] of cases) {
    it(`${JSON.stringify(names)} → ${want ?? "neither"}`, () => {
      expect(detectAppleProject(root, fakeExists(root, names))).toBe(want);
    });
  }

  it("only probes the root (a nested manifest does not count)", () => {
    const probed: string[] = [];
    detectAppleProject(root, (p) => (probed.push(p), false));
    expect(probed.every((p) => path.dirname(p) === root)).toBe(true);
    expect(detectAppleProject(root, (p) => p === path.join(root, "App", "Project.swift"))).toBeUndefined();
  });

  it("works against a real directory (default fs probe)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-tuist-"));
    expect(detectAppleProject(dir)).toBeUndefined();
    fs.writeFileSync(path.join(dir, "project.yml"), "name: App\n");
    expect(detectAppleProject(dir)).toBe("xcodegen");
    fs.mkdirSync(path.join(dir, "Tuist"));
    expect(detectAppleProject(dir)).toBe("tuist");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("evaluator iOS/macOS guidance — Tuist vs XcodeGen", () => {
  it("iOS, configured CLI: Tuist replaces the XcodeGen step; XcodeGen/neither keep it verbatim", () => {
    const cfg = iosCfg("xcodebuildmcp");
    expectTuistSteps(iosGuidance(cfg, "tuist"));
    expect(iosGuidance(cfg, "xcodegen")).toContain(XCODEGEN_IOS);
    expect(iosGuidance(cfg, "xcodegen")).toBe(iosGuidance(cfg));
  });

  it("iOS, raw xcodebuild: Tuist adds the steps before building; XcodeGen/neither are unchanged", () => {
    const cfg = iosCfg("");
    const g = iosGuidance(cfg, "tuist");
    expectTuistSteps(g);
    expect(g.indexOf("tuist generate --no-open")).toBeLessThan(g.indexOf("Build, boot the simulator"));
    expect(iosGuidance(cfg, "xcodegen")).toBe(iosGuidance(cfg));
    expect(iosGuidance(cfg)).not.toMatch(/tuist/i);
  });

  for (const cli of ["xcodebuildmcp", ""]) {
    it(`macOS (cli ${JSON.stringify(cli)}): Tuist replaces the XcodeGen step; XcodeGen keeps it verbatim`, () => {
      const cfg = iosCfg(cli, "macos");
      expectTuistSteps(iosGuidance(cfg, "tuist"));
      expect(iosGuidance(cfg, "xcodegen")).toContain(XCODEGEN_MAC);
      expect(iosGuidance(cfg, "xcodegen")).toBe(iosGuidance(cfg));
    });
  }

  it("buildExerciser probes the artifact root (injectable) and only for mechanism ios", () => {
    const probed: string[] = [];
    const tuist = (dir: string) => (probed.push(dir), "tuist" as const);
    expectTuistSteps(buildExerciser(iosCfg("xcodebuildmcp"), "/work", { detectAppleProjectFn: tuist }).guidance);
    expect(probed).toEqual(["/work"]);
    const cli = defaultConfig();
    buildExerciser(cli, "/work", { detectAppleProjectFn: tuist });
    expect(probed).toEqual(["/work"]); // a cli exerciser never probes
    expect(buildExerciser(iosCfg("xcodebuildmcp"), "/work", { detectAppleProjectFn: () => "xcodegen" }).guidance).toContain(XCODEGEN_IOS);
  });
});

describe("generator/reviewer Swift conventions — Tuist vs XcodeGen", () => {
  for (const platform of ["ios", "macos"] as const) {
    it(`${platform}: Tuist names its manifests; XcodeGen and neither are byte-identical to the base`, () => {
      const t = appleConventions(platform, "tuist");
      expect(t).toContain("the Tuist manifests are authoritative");
      expect(t).toContain("`Project.swift` / `Workspace.swift` / the `Tuist/` manifests");
      expect(t).toContain("`tuist generate --no-open`");
      expect(t).toContain("never hand-edit the .pbxproj");
      expect(t).not.toMatch(/XcodeGen is authoritative|project\.yml|xcodegen/i);
      expect(t).not.toContain(PATH_DOT_WARNING); // an XcodeGen-only trap
      expect(t).toContain("launch screen"); // the rest of the Project bullet stays

      const base = appleConventions(platform);
      expect(appleConventions(platform, "xcodegen")).toBe(base);
      expect(appleConventions(platform, undefined)).toBe(base);
      expect(base).toContain(XCODEGEN_RULE);
      expect(base).toContain(PATH_DOT_WARNING);
      expect(base).toContain("Do NOT bake build-environment workarounds into `project.yml`");
    });
  }
});

// ── Wiring: each real conventions call site probes its workspace ────────────────────────────────

async function iosCtx(): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-tuist-ws-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  const config = defaultConfig();
  config.exercise.mechanism = "ios";
  return { ctx: { root: dir, paths, config, store: StateStore.create(paths, "existing") }, dir };
}

const OK_REPORT = '```json\n{"report":"ok","deviations":[]}\n```';
const REVIEW_JSON = '```json\n{"findings":[],"summary":"ok"}\n```';
function recorder(text: string) {
  const calls: RunSessionParams[] = [];
  const fn = async (p: RunSessionParams): Promise<RunResult> => {
    calls.push(p);
    return { ok: true, subtype: "success", resultText: text, sessionId: "s", costUsd: 0, tokens: 0, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "" };
  };
  return { calls, fn };
}
const promptOf = (p: RunSessionParams) => `${p.systemPrompt ?? ""}\n${p.prompt}`;
const item = { id: "item-001", title: "t", summary: "", dependsOn: [], rationale: "" };

describe("conventions call sites follow the workspace's project kind", () => {
  it("build-loop generator, build-loop reviewer and the role-run generator all switch to Tuist on a Tuist root", async () => {
    const { ctx, dir } = await iosCtx();
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-tuist-art-"));
    fs.writeFileSync(path.join(ws, "Project.swift"), "import ProjectDescription\n");

    const gen = recorder(OK_REPORT);
    await generateItem({ ctx, item, contractText: "c", workspaceDir: ws, traceDir: path.join(dir, "t"), traceSeq: 1, runSessionFn: gen.fn });
    const rev = recorder(REVIEW_JSON);
    await reviewItem({ ctx, item, contractText: "c", workspaceDir: ws, round: 1, traceDir: path.join(dir, "t"), traceSeq: 2, runSessionFn: rev.fn });
    const role = recorder(OK_REPORT);
    await runRole({ ctx, roleKind: "generator", brief: "b", workspace: ws, runSessionFn: role.fn });
    for (const call of [gen.calls[0]!, rev.calls[0]!, role.calls[0]!]) {
      expect(promptOf(call)).toContain("the Tuist manifests are authoritative");
      expect(promptOf(call)).not.toContain("XcodeGen is authoritative");
    }

    // An XcodeGen root keeps the XcodeGen rule at every site.
    fs.rmSync(path.join(ws, "Project.swift"));
    fs.writeFileSync(path.join(ws, "project.yml"), "name: App\n");
    const gen2 = recorder(OK_REPORT);
    await generateItem({ ctx, item, contractText: "c", workspaceDir: ws, traceDir: path.join(dir, "t"), traceSeq: 3, runSessionFn: gen2.fn });
    const role2 = recorder(OK_REPORT);
    await runRole({ ctx, roleKind: "reviewer", brief: "b", workspace: ws, runSessionFn: role2.fn });
    for (const call of [gen2.calls[0]!, role2.calls[0]!]) expect(promptOf(call)).toContain(XCODEGEN_RULE);

    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the role-run evaluator's guidance follows a Tuist workspace", async () => {
    const { ctx, dir } = await iosCtx();
    fs.mkdirSync(path.join(dir, "Tuist"));
    const rec = recorder('```json\n{"assertions":[],"scores":{"design":0,"originality":0,"craft":0,"functionality":0},"verdict":"fail","blocking":[],"notes":""}\n```');
    await runRole({ ctx, roleKind: "evaluator", brief: "grade", runSessionFn: rec.fn });
    expectTuistSteps(promptOf(rec.calls[0]!).slice(promptOf(rec.calls[0]!).indexOf("This is an Apple-platform app")));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
