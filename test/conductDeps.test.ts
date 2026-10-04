import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadCtxForRole, type Ctx } from "../src/context.ts";
import { decomposeConduct } from "../src/conduct/decompose.ts";
import { runConduct, resumeConduct, type ConductDeps, type ConductOptions } from "../src/conduct/run.ts";
import { runScheduled, scheduleStatus } from "../src/conduct/schedule.ts";
import { conductRunDir, runStatePath } from "../src/conduct/runState.ts";
import { cmdConduct, cmdConductStatus } from "../src/phases/conduct.ts";
import type { ConductRunState, UnitOutcome, UnitStateEntry } from "../src/conduct/types.ts";
import type { EnsureUnitWorktreeResult } from "../src/build/unitWorktree.ts";
import type { Learning } from "../src/memory.ts";
import type { ParentSummary, RunRoleSpec } from "../conductors/core/index.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";
import type { ScriptHookContext, ScriptHookEvent } from "../src/scriptHooks.ts";

/**
 * `sparra conduct` unit dependencies: decomposer keep/validate/clamp, the ready-set scheduler (both
 * the deterministic and the brain path), blocked outcomes, deadlock resolution, status/dry-run
 * rendering, and resume. All offline: fake RoleRunner + decomposer session, no real git (stacking
 * with real git lives in test/conductStack.test.ts).
 */

const noProbe = async (): Promise<void> => {};
function tmpdir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sparra-cdeps-"));
}
async function makeCtx(dir: string): Promise<Ctx> {
  const ctx = await loadCtxForRole(dir, { probeAuto: noProbe });
  ctx.config.build.maxRoundsPerItem = 1;
  return ctx;
}
function summary(o: Partial<ParentSummary>): ParentSummary {
  return { roleKind: "generator", backend: "stub", model: "stub-1", ok: true, errors: [], tokens: 0, costUsd: 0, ...o };
}
function kindOf(args: string[]): string {
  const i = args.indexOf("--kind");
  return i >= 0 ? args[i + 1]! : args[0] === "eval" ? "evaluator" : "?";
}
function argVal(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
function unitOf(spec: RunRoleSpec): string | undefined {
  return spec.env?.SPARRA_CONDUCT_UNIT as string | undefined;
}

interface RawUnit {
  id: string;
  title?: string;
  dependsOn?: unknown;
}
function decomposer(units: RawUnit[]): (p: RunSessionParams) => Promise<RunResult> {
  return async () => ({
    ok: true,
    subtype: "success",
    resultText: "```json\n" + JSON.stringify(units.map((u) => ({ title: u.id.toUpperCase(), summary: "s", rationale: "r", ...u }))) + "\n```",
    sessionId: "d",
    costUsd: 0,
    tokens: 1,
    numTurns: 1,
    hitMaxTurns: false,
    hitBudget: false,
    errors: [],
    tracePath: "",
  });
}

/** Capture the (re-enabled) phase log on stdout while `fn` runs. */
async function captureLog<T>(fn: () => Promise<T>): Promise<{ out: string; value: T }> {
  const prev = process.env.SPARRA_LOG_IN_TESTS;
  process.env.SPARRA_LOG_IN_TESTS = "1";
  const writes: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation(((s: unknown) => {
    writes.push(String(s));
    return true;
  }) as typeof process.stdout.write);
  try {
    const value = await fn();
    return { out: writes.join(""), value };
  } finally {
    spy.mockRestore();
    if (prev === undefined) delete process.env.SPARRA_LOG_IN_TESTS;
    else process.env.SPARRA_LOG_IN_TESTS = prev;
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}
async function waitFor(cond: () => boolean, ms = 5_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A fake runner: agreed contract, a generator (optionally gated per unit), and a verdict per unit
 *  (`pass` by default; `fail` for units listed in `failing`). Records every spec, in order. */
function fakeRunner(opts: { gate?: Record<string, Promise<void>>; failing?: string[]; throwing?: string[] } = {}): {
  runRole: (spec: RunRoleSpec) => Promise<ParentSummary>;
  specs: RunRoleSpec[];
} {
  const specs: RunRoleSpec[] = [];
  return {
    specs,
    runRole: async (spec: RunRoleSpec) => {
      specs.push(spec);
      const kind = kindOf(spec.args);
      const unit = unitOf(spec) ?? "?";
      if (opts.throwing?.includes(unit)) throw new Error(`boom ${unit}`);
      if (kind === "contract-generator") {
        const out = argVal(spec.args, "--contract") ?? argVal(spec.args, "--out");
        if (out) {
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.writeFileSync(out, "CONTRACT\n");
        }
        return summary({ roleKind: "contract-generator", ...(out ? { outPath: out } : {}) });
      }
      if (kind === "contract-evaluator") return summary({ roleKind: "contract-evaluator", contractAgreed: true });
      if (kind === "generator") {
        const gate = opts.gate?.[unit];
        if (gate) await gate;
        return summary({ roleKind: "generator", filesChanged: 1 });
      }
      if (opts.failing?.includes(unit)) {
        return summary({ roleKind: "evaluator", verdict: "fail", blocking: ["still broken"], sameModelGrade: false, weightedTotal: 40 });
      }
      return summary({ roleKind: "evaluator", verdict: "pass", sameModelGrade: false, weightedTotal: 95 });
    },
  };
}

const OPTS = (o: Partial<ConductOptions> = {}): ConductOptions => ({
  prompt: "build a thing",
  maxUnits: 4,
  concurrency: 2,
  dryRun: false,
  ...o,
});

/** The two paths every scheduling assertion runs against. */
const PATHS: Array<{ name: string; opts: Partial<ConductOptions>; deps: Partial<ConductDeps> }> = [
  { name: "deterministic", opts: {}, deps: {} },
  { name: "brain (hybrid)", opts: { brain: "hybrid", surface: "auto" }, deps: { brain: null, shadowJudge: null } },
];

function readState(ctx: Ctx, runId: string): ConductRunState {
  return JSON.parse(fs.readFileSync(runStatePath(conductRunDir(ctx.paths.dir, runId)), "utf8")) as ConductRunState;
}

afterEach(() => {
  process.exitCode = 0;
});

describe("conduct decompose keeps + validates dependsOn (assertions 1–2)", () => {
  it("drops unknown/self/duplicate edges, keeps real ones, names each defect", async () => {
    const dir = tmpdir();
    try {
      const ctx = await makeCtx(dir);
      const { out, value: units } = await captureLog(() =>
        decomposeConduct(
          ctx,
          { prompt: "p", maxUnits: 10, traceDir: path.join(dir, "trace") },
          decomposer([
            { id: "u1" },
            { id: "u2", dependsOn: ["u1", "nope", "u2"] },
            { id: "u3", dependsOn: ["u2"] },
            { id: "u2", dependsOn: [] },
          ]),
        ),
      );
      expect(units.map((u) => u.id)).toEqual(["u1", "u2", "u3"]);
      expect(units.find((u) => u.id === "u1")!.dependsOn).toEqual([]);
      expect(units.find((u) => u.id === "u2")!.dependsOn).toEqual(["u1"]);
      expect(units.find((u) => u.id === "u3")!.dependsOn).toEqual(["u2"]);
      expect(out).toContain('unknown item "nope"');
      expect(out).toContain("depends on itself");
      expect(out).toContain("duplicate item id");
      expect(out).toContain("conduct unit graph:");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("breaks a 2-cycle with U1's policy (the earlier unit loses its forward edge)", async () => {
    const dir = tmpdir();
    try {
      const ctx = await makeCtx(dir);
      const { out, value: units } = await captureLog(() =>
        decomposeConduct(
          ctx,
          { prompt: "p", maxUnits: 10, traceDir: path.join(dir, "trace") },
          decomposer([
            { id: "a", dependsOn: ["b"] },
            { id: "b", dependsOn: ["a"] },
          ]),
        ),
      );
      expect(units.find((u) => u.id === "a")!.dependsOn).toEqual([]);
      expect(units.find((u) => u.id === "b")!.dependsOn).toEqual(["a"]);
      expect(out).toContain("cycle");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a non-array / non-string dependsOn is treated as no dependency", async () => {
    const dir = tmpdir();
    try {
      const ctx = await makeCtx(dir);
      const units = await decomposeConduct(
        ctx,
        { prompt: "p", maxUnits: 10, traceDir: path.join(dir, "trace") },
        decomposer([{ id: "u1", dependsOn: "u0" }, { id: "u2", dependsOn: [1, null, "u1"] }]),
      );
      expect(units[0]!.dependsOn).toEqual([]);
      expect(units[1]!.dependsOn).toEqual(["u1"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--max-units clamp strips an edge to a dropped unit (never dangling), named in a warning", async () => {
    const dir = tmpdir();
    try {
      const ctx = await makeCtx(dir);
      const { out, value: units } = await captureLog(() =>
        decomposeConduct(
          ctx,
          { prompt: "p", maxUnits: 2, traceDir: path.join(dir, "trace") },
          decomposer([{ id: "u1" }, { id: "u2", dependsOn: ["u3", "u1"] }, { id: "u3" }]),
        ),
      );
      expect(units.map((u) => u.id)).toEqual(["u1", "u2"]);
      expect(units[1]!.dependsOn).toEqual(["u1"]);
      expect(out).toContain("stripped dependency on u3");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("run.json persists every unit's validated dependsOn ([] for none)", async () => {
    const dir = tmpdir();
    try {
      const ctx = await makeCtx(dir);
      const res = await runConduct(ctx, OPTS({ dryRun: true }), {
        runSessionFn: decomposer([{ id: "u1" }, { id: "u2", dependsOn: ["u1", "ghost"] }]),
      });
      const rj = readState(ctx, res.runId);
      expect(rj.units.map((u) => u.dependsOn)).toEqual([[], ["u1"]]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ready-set scheduling — a dependent never starts before its dependency is accepted (assertion 3)", () => {
  for (const p of PATHS) {
    it(`${p.name}: u3 overlaps u1, u2 waits for u1's acceptance`, async () => {
      const dir = tmpdir();
      try {
        const ctx = await makeCtx(dir);
        const gateU1 = deferred();
        const runner = fakeRunner({ gate: { u1: gateU1.promise } });
        const run = runConduct(ctx, OPTS({ concurrency: 2, ...p.opts }), {
          runSessionFn: decomposer([{ id: "u1" }, { id: "u2", dependsOn: ["u1"] }, { id: "u3" }]),
          runRole: runner.runRole,
          ...p.deps,
        });
        // u1's generator is parked on the gate; independent u3 must run to completion meanwhile.
        await waitFor(() => runner.specs.some((s) => unitOf(s) === "u3" && kindOf(s.args) === "evaluator"));
        expect(runner.specs.some((s) => unitOf(s) === "u1" && kindOf(s.args) === "generator")).toBe(true);
        expect(runner.specs.some((s) => unitOf(s) === "u2")).toBe(false);
        gateU1.resolve();
        const res = await run;
        expect(runner.specs.some((s) => unitOf(s) === "u2")).toBe(true);
        // u2's FIRST role-run comes after u1's last (its evaluator).
        const firstU2 = runner.specs.findIndex((s) => unitOf(s) === "u2");
        const lastU1 = runner.specs.map((s) => unitOf(s)).lastIndexOf("u1");
        expect(firstU2).toBeGreaterThan(lastU1);
        expect(res.state.units.map((u) => u.outcome)).toEqual(["accepted", "accepted", "accepted"]);
        expect(res.state.status).toBe("completed");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("blocked outcome (assertion 5)", () => {
  for (const p of PATHS) {
    it(`${p.name}: u1 exhausted → u2 blocked by u1, u3 blocked by u2; never run, no stop report`, async () => {
      const dir = tmpdir();
      try {
        const ctx = await makeCtx(dir);
        const runner = fakeRunner({ failing: ["u1"] });
        const learnings: Learning[] = [];
        const hooks: Array<{ event: ScriptHookEvent; hctx: ScriptHookContext }> = [];
        const { out, value: res } = await captureLog(() =>
          runConduct(ctx, OPTS(p.opts), {
            runSessionFn: decomposer([{ id: "u1" }, { id: "u2", dependsOn: ["u1"] }, { id: "u3", dependsOn: ["u2"] }]),
            runRole: runner.runRole,
            appendLearningFn: (async (_paths: unknown, l: Learning) => {
              learnings.push(l);
            }) as unknown as ConductDeps["appendLearningFn"],
            runScriptHooksFn: (async (event: ScriptHookEvent, hctx: ScriptHookContext) => {
              hooks.push({ event, hctx });
              return { ok: true, ran: 0 };
            }) as unknown as ConductDeps["runScriptHooksFn"],
            ...p.deps,
          }),
        );
        const u = (id: string): UnitStateEntry => res.state.units.find((x) => x.id === id)!;
        expect(u("u1").outcome).toBe("exhausted");
        expect(u("u2").outcome).toBe("blocked");
        expect(u("u2").blockedBy).toEqual(["u1"]);
        expect(u("u3").outcome).toBe("blocked");
        expect(u("u3").blockedBy).toEqual(["u2"]);
        expect(u("u2").stopReport).toBeUndefined();
        expect(u("u3").stopReport).toBeUndefined();
        expect(u("u2").error).toBeUndefined();
        expect(runner.specs.some((s) => unitOf(s) === "u2" || unitOf(s) === "u3")).toBe(false);
        // Persisted too.
        const rj = readState(ctx, res.runId);
        expect(rj.units.find((x) => x.id === "u2")!.outcome).toBe("blocked");
        expect(rj.units.find((x) => x.id === "u2")!.blockedBy).toEqual(["u1"]);
        // onUnitComplete fired for the blocked unit with status "blocked".
        expect(hooks.some((h) => h.event === "onUnitComplete" && h.hctx.unit === "u2" && h.hctx.status === "blocked")).toBe(true);
        // ONE writer received a learning naming u2, blocked, and its blocker u1.
        const l2 = learnings.find((l) => l.item === "u2");
        expect(l2).toBeDefined();
        expect(l2!.kind).toBe("note");
        expect(l2!.detail).toContain("blocked");
        expect(l2!.detail).toContain("u1");
        expect(out).toMatch(/0\/3 unit\(s\) accepted, 2 blocked/);
        expect(res.state.status).toBe("completed");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("a unit whose dependency ERRORED is blocked, and the run still returns (10s cap)", async () => {
    const dir = tmpdir();
    try {
      const ctx = await makeCtx(dir);
      const runner = fakeRunner({ throwing: ["u1"] });
      const res = await runConduct(ctx, OPTS(), {
        runSessionFn: decomposer([{ id: "u1" }, { id: "u2", dependsOn: ["u1"] }, { id: "u3" }]),
        runRole: runner.runRole,
      });
      expect(res.state.units.map((u) => [u.id, u.outcome])).toEqual([
        ["u1", "error"],
        ["u2", "blocked"],
        ["u3", "accepted"],
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);
});

describe("scheduler (pure) — no deadlock (assertion 6)", () => {
  it("units whose dependency never settles are blocked once nothing is runnable or in flight", async () => {
    const outcomes = new Map<string, string>([["x", "running"]]);
    const ran: string[] = [];
    const blocked: Array<[string, string[]]> = [];
    const res = await runScheduled({
      graph: [
        { id: "x", dependsOn: [] },
        { id: "a", dependsOn: ["x"] },
        { id: "b", dependsOn: ["a"] },
        { id: "c", dependsOn: [] },
      ],
      ids: ["a", "b", "c"],
      concurrency: 2,
      outcomeOf: (id) => outcomes.get(id),
      run: async (id) => {
        ran.push(id);
        await new Promise((r) => setTimeout(r, 5));
        outcomes.set(id, "accepted");
      },
      block: async (id, by) => {
        blocked.push([id, by]);
        outcomes.set(id, "blocked");
      },
    });
    expect(ran).toEqual(["c"]);
    expect(blocked.map(([id]) => id).sort()).toEqual(["a", "b"]);
    expect(blocked.find(([id]) => id === "a")![1]).toEqual(["x"]);
    expect(res.blocked.length).toBe(2);
  }, 10_000);

  it("blocks transitively (by direct blocker) and keeps independents overlapping up to concurrency", async () => {
    const outcomes = new Map<string, string>();
    let live = 0;
    let peak = 0;
    const blocked: Record<string, string[]> = {};
    await runScheduled({
      graph: [
        { id: "a", dependsOn: [] },
        { id: "b", dependsOn: ["a"] },
        { id: "c", dependsOn: ["b"] },
        { id: "d", dependsOn: [] },
        { id: "e", dependsOn: [] },
      ],
      ids: ["a", "b", "c", "d", "e"],
      concurrency: 2,
      outcomeOf: (id) => outcomes.get(id),
      run: async (id) => {
        live += 1;
        peak = Math.max(peak, live);
        await new Promise((r) => setTimeout(r, 10));
        live -= 1;
        outcomes.set(id, id === "a" ? "abandoned" : "accepted");
      },
      block: async (id, by) => {
        blocked[id] = by;
        outcomes.set(id, "blocked");
      },
    });
    expect(peak).toBe(2);
    expect(blocked).toEqual({ b: ["a"], c: ["b"] });
  });

  it("maps outcomes onto depGraph statuses", () => {
    expect(scheduleStatus("accepted")).toBe("passed");
    expect(scheduleStatus("pending")).toBeUndefined();
    expect(scheduleStatus("running")).toBeUndefined();
    expect(scheduleStatus(undefined)).toBeUndefined();
    for (const o of ["exhausted", "abandoned", "error", "inconclusive", "grade-not-independent", "blocked"]) {
      expect(scheduleStatus(o)).toBe("failed");
    }
  });
});

/** Seed a persisted run (run.json + briefs) — simulates an earlier process. */
function seedRun(
  ctx: Ctx,
  runId: string,
  units: Array<Partial<UnitStateEntry> & { id: string; outcome: UnitOutcome }>,
  opts: { legacy?: boolean } = {},
): string {
  const runDir = conductRunDir(ctx.paths.dir, runId);
  const entries = units.map((u) => {
    const unitDir = path.join(runDir, u.id);
    fs.mkdirSync(unitDir, { recursive: true });
    const briefPath = path.join(unitDir, "brief.md");
    fs.writeFileSync(briefPath, `# ${u.id}\n\nbrief\n`);
    const e: UnitStateEntry = { title: u.id.toUpperCase(), briefPath, contractPath: path.join(unitDir, "contract.md"), ...u };
    if (opts.legacy) delete e.dependsOn;
    return e;
  });
  const state: ConductRunState = {
    runId,
    prompt: "p",
    status: "completed",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    maxUnits: 4,
    concurrency: 2,
    dryRun: false,
    units: entries,
  };
  fs.writeFileSync(runStatePath(runDir), JSON.stringify(state, null, 2));
  return runDir;
}

function fakeWorktreeFn(): NonNullable<ConductDeps["ensureUnitWorktreeFn"]> {
  return (async (_ctx: Ctx, name: string, src: string): Promise<EnsureUnitWorktreeResult> => ({
    dir: `/wt/${name}`,
    branch: `sparra/${name}`,
    src,
    created: true,
  })) as NonNullable<ConductDeps["ensureUnitWorktreeFn"]>;
}

describe("conduct --status / --dry-run render dependencies (assertions 7–8)", () => {
  it("--status: a blocked unit line names its blocker; --json carries dependsOn + blockedBy", async () => {
    const dir = tmpdir();
    try {
      const ctx = await makeCtx(dir);
      seedRun(ctx, "conduct-S1", [
        { id: "u1", outcome: "exhausted", dependsOn: [] },
        { id: "u2", outcome: "blocked", dependsOn: ["u1"], blockedBy: ["u1"] },
      ]);
      const { out } = await captureLog(() => cmdConductStatus(ctx, "conduct-S1"));
      expect(out).toMatch(/u2 \[blocked\] "[^"]*" blocked-by=u1/);
      expect(out).not.toMatch(/u1 \[exhausted\] "[^"]*" blocked-by/);
      const { out: json } = await captureLog(() => cmdConductStatus(ctx, "conduct-S1", { json: true }));
      const doc = JSON.parse(json) as ConductRunState;
      expect(doc.units[1]!.dependsOn).toEqual(["u1"]);
      expect(doc.units[1]!.blockedBy).toEqual(["u1"]);
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a legacy run.json (no dependsOn) renders and resumes as independent units", async () => {
    const dir = tmpdir();
    try {
      const ctx = await makeCtx(dir);
      seedRun(ctx, "conduct-LEGACY", [
        { id: "u1", outcome: "error" },
        { id: "u2", outcome: "pending" },
      ], { legacy: true });
      const raw = JSON.parse(fs.readFileSync(runStatePath(conductRunDir(ctx.paths.dir, "conduct-LEGACY")), "utf8")) as ConductRunState;
      expect(raw.units.every((u) => u.dependsOn === undefined)).toBe(true);
      const { out } = await captureLog(() => cmdConductStatus(ctx, "conduct-LEGACY"));
      expect(out).toContain("u1 [error]");
      const runner = fakeRunner({ gate: {} });
      const res = await resumeConduct(ctx, "conduct-LEGACY", { surface: "auto" }, {
        runRole: runner.runRole,
        ensureUnitWorktreeFn: fakeWorktreeFn(),
        brain: null,
        shadowJudge: null,
      });
      expect(res.status).toBe("resumed");
      if (res.status !== "resumed") return;
      expect(res.state.units.map((u) => u.outcome)).toEqual(["accepted", "accepted"]);
      expect(res.state.units.map((u) => u.dependsOn)).toEqual([[], []]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--dry-run prints each unit's deps (deps=u1 / deps=-) with no non-decomposer role run", async () => {
    const dir = tmpdir();
    try {
      const ctx = await makeCtx(dir);
      const runner = fakeRunner();
      const { out } = await captureLog(() =>
        cmdConduct(ctx, "build a thing", { "dry-run": true }, {
          runSessionFn: decomposer([{ id: "u1" }, { id: "u2", dependsOn: ["u1"] }]),
          runRole: runner.runRole,
          autoProbe: noProbe as never,
        }),
      );
      const lines = out.split("\n");
      expect(lines.find((l) => l.includes("u1 [dry-run]"))).toContain("deps=-");
      expect(lines.find((l) => l.includes("u2 [dry-run]"))).toContain("deps=u1");
      expect(runner.specs.length).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("conduct --resume with dependencies (assertion 13)", () => {
  it("a blocked unit becomes runnable once its dependency is accepted on resume; blockedBy cleared", async () => {
    const dir = tmpdir();
    try {
      const ctx = await makeCtx(dir);
      seedRun(ctx, "conduct-R1", [
        { id: "u1", outcome: "error", dependsOn: [], error: "boom" },
        { id: "u2", outcome: "blocked", dependsOn: ["u1"], blockedBy: ["u1"] },
      ]);
      const runner = fakeRunner();
      const res = await resumeConduct(ctx, "conduct-R1", { surface: "auto" }, {
        runRole: runner.runRole,
        ensureUnitWorktreeFn: fakeWorktreeFn(),
        brain: null,
        shadowJudge: null,
      });
      expect(res.status).toBe("resumed");
      const rj = readState(ctx, "conduct-R1");
      const u2 = rj.units.find((u) => u.id === "u2")!;
      expect(rj.units.find((u) => u.id === "u1")!.outcome).toBe("accepted");
      expect(u2.outcome).toBe("accepted");
      expect(u2.blockedBy).toBeUndefined();
      const firstU2 = runner.specs.findIndex((s) => unitOf(s) === "u2");
      const lastU1 = runner.specs.map((s) => unitOf(s)).lastIndexOf("u1");
      expect(firstU2).toBeGreaterThan(lastU1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a resume whose dependency again ends exhausted leaves the dependent blocked (and never runs it)", async () => {
    const dir = tmpdir();
    try {
      const ctx = await makeCtx(dir);
      seedRun(ctx, "conduct-R2", [
        { id: "u1", outcome: "error", dependsOn: [], error: "boom" },
        { id: "u2", outcome: "blocked", dependsOn: ["u1"], blockedBy: ["u1"] },
      ]);
      const runner = fakeRunner({ failing: ["u1"] });
      await resumeConduct(ctx, "conduct-R2", { surface: "auto" }, {
        runRole: runner.runRole,
        ensureUnitWorktreeFn: fakeWorktreeFn(),
        brain: null,
        shadowJudge: null,
      });
      const rj = readState(ctx, "conduct-R2");
      expect(rj.units.find((u) => u.id === "u1")!.outcome).toBe("exhausted");
      const u2 = rj.units.find((u) => u.id === "u2")!;
      expect(u2.outcome).toBe("blocked");
      expect(u2.blockedBy).toEqual(["u1"]);
      expect(runner.specs.some((s) => unitOf(s) === "u2")).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a blocked unit whose dependency stays terminally non-accepted is re-blocked without running", async () => {
    const dir = tmpdir();
    try {
      const ctx = await makeCtx(dir);
      seedRun(ctx, "conduct-R3", [
        { id: "u1", outcome: "abandoned", dependsOn: [] },
        { id: "u2", outcome: "blocked", dependsOn: ["u1"], blockedBy: ["u1"] },
      ]);
      const runner = fakeRunner();
      await resumeConduct(ctx, "conduct-R3", { surface: "auto" }, {
        runRole: runner.runRole,
        ensureUnitWorktreeFn: fakeWorktreeFn(),
        brain: null,
        shadowJudge: null,
      });
      const rj = readState(ctx, "conduct-R3");
      expect(rj.units.find((u) => u.id === "u2")!.outcome).toBe("blocked");
      expect(runner.specs.length).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
