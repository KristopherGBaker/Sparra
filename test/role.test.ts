import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import { cmdRoleRun, cmdRoleRemoveWorktree, roleRequestFromFlags, evalAliasFlags, parseMaxTurns, formatSessionEnded } from "../src/phases/role.ts";
import { validateRoleRunFlags } from "../src/phases/role.ts";
import { parse } from "../src/util/args.ts";
import { buildRunRolePayload } from "../src/mcp/runRoleServer.ts";
import { runRole, type RoleRunResult } from "../src/build/roleRun.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";

async function makeCtx(): Promise<{ ctx: Ctx; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-role-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  const store = StateStore.create(paths, "greenfield");
  const ctx: Ctx = { root: dir, paths, config: defaultConfig(), store };
  return { ctx, dir };
}

describe("roleRequestFromFlags — CLI --verify → allowVerify (H7 assertion 7d)", () => {
  it("--verify present as a real boolean → allowVerify: true", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "generator", { verify: true }, { briefText: "build" });
    expect(req.allowVerify).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("--verify absent → allowVerify falsy (today's default)", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "generator", {}, { briefText: "build" });
    expect(req.allowVerify).toBeFalsy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a stray --verify string (not a parsed boolean) does NOT set it true", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "generator", { verify: "true" }, { briefText: "build" });
    expect(req.allowVerify).toBeFalsy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("threads the other flags through (sanity — not just allowVerify)", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(
      ctx,
      "generator",
      { workspace: "/ws", backend: "codex", model: "m" },
      { briefText: "build" }
    );
    expect(req.roleKind).toBe("generator");
    expect(req.workspace).toBe("/ws");
    expect(req.backend).toBe("codex");
    expect(req.model).toBe("m");
    expect(req.brief).toBe("build");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("roleRequestFromFlags — CLI --unit-worktree → unitWorktree (U-W)", () => {
  it("--unit-worktree <name> (string) → unitWorktree: name", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "generator", { "unit-worktree": "u1" }, { briefText: "build" });
    expect(req.unitWorktree).toBe("u1");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a bare/absent --unit-worktree contributes no name", async () => {
    const { ctx, dir } = await makeCtx();
    expect(roleRequestFromFlags(ctx, "generator", {}, { briefText: "build" }).unitWorktree).toBeUndefined();
    expect(roleRequestFromFlags(ctx, "generator", { "unit-worktree": true }, { briefText: "build" }).unitWorktree).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// Unit B: `--max-turns <n>` → maxTurns (parity with `--budget` → maxBudgetUsd), but diverging on
// `0`/invalid semantics — an unbounded turn cap is a footgun, so it falls back to the config
// default instead of being preserved as a sentinel.
describe("roleRequestFromFlags — CLI --max-turns → maxTurns (Unit B)", () => {
  it("--max-turns <n> (a positive integer string) → maxTurns: n", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "generator", { "max-turns": "120" }, { briefText: "build" });
    expect(req.maxTurns).toBe(120);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("absent --max-turns → maxTurns: undefined (config default applies downstream)", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "generator", {}, { briefText: "build" });
    expect(req.maxTurns).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("threads through the eval alias's flag shape the same way", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "evaluator", { "max-turns": "5" }, {});
    expect(req.maxTurns).toBe(5);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("parseMaxTurns — direct unit coverage (Unit B assertion 4)", () => {
  it("a positive integer string is accepted verbatim", () => {
    expect(parseMaxTurns("1")).toBe(1);
    expect(parseMaxTurns("120")).toBe(120);
  });

  it("0 is dropped to undefined — DIVERGES from parseBudget's 0=unlimited", () => {
    expect(parseMaxTurns("0")).toBeUndefined();
  });

  it("a negative value is dropped to undefined", () => {
    expect(parseMaxTurns("-5")).toBeUndefined();
  });

  it("a fractional value is dropped to undefined", () => {
    expect(parseMaxTurns("2.5")).toBeUndefined();
  });

  it("a non-numeric value is dropped to undefined", () => {
    expect(parseMaxTurns("abc")).toBeUndefined();
    expect(parseMaxTurns("")).toBeUndefined();
  });

  it("a bare boolean flag (value-less) is dropped to undefined", () => {
    expect(parseMaxTurns(true)).toBeUndefined();
    expect(parseMaxTurns(false)).toBeUndefined();
  });

  it("an array (repeated flag) is dropped to undefined", () => {
    expect(parseMaxTurns(["1", "2"])).toBeUndefined();
  });

  it("undefined is dropped to undefined", () => {
    expect(parseMaxTurns(undefined)).toBeUndefined();
  });
});

describe("roleRequestFromFlags — CLI resume envelope", () => {
  it("threads --resume-session and --resume-backend", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(
      ctx,
      "generator",
      { "resume-session": "sess-9", "resume-backend": "codex" },
      { briefText: "continue" }
    );
    expect(req.resumeSessionId).toBe("sess-9");
    expect(req.resumeBackend).toBe("codex");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cmdRoleRemoveWorktree — CLI role rm-worktree", () => {
  it("requires --name (errors without it, never calls the remover)", async () => {
    const { ctx, dir } = await makeCtx();
    const remove = vi.fn();
    const prior = process.exitCode;
    await cmdRoleRemoveWorktree(ctx, {}, remove as never);
    expect(remove).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    process.exitCode = prior;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("forwards --name and --force to removeUnitWorktree", async () => {
    const { ctx, dir } = await makeCtx();
    const remove = vi.fn(async () => ({ ok: true, message: "removed" }));
    await cmdRoleRemoveWorktree(ctx, { name: "u1", force: true }, remove as never);
    expect(remove).toHaveBeenCalledWith(ctx, "u1", { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("sets exit code 1 when the removal is refused (dirty/unmerged/unknown)", async () => {
    const { ctx, dir } = await makeCtx();
    const remove = vi.fn(async () => ({ ok: false, message: "refusing: dirty" }));
    const prior = process.exitCode;
    await cmdRoleRemoveWorktree(ctx, { name: "u1" }, remove as never);
    expect(process.exitCode).toBe(1);
    process.exitCode = prior;
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// U3: repeatable `--prior-critique <path>` → priorCritiquePaths (order preserved).
describe("roleRequestFromFlags — --prior-critique → priorCritiquePaths (U3)", () => {
  it("a single --prior-critique (parser yields a string) → a one-element array", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "contract-evaluator", { "prior-critique": "a.md" }, {});
    expect(req.priorCritiquePaths).toEqual(["a.md"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("repeated --prior-critique (parser yields a string[]) → paths in the GIVEN order", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "contract-evaluator", { "prior-critique": ["a.md", "b.md"] }, {});
    expect(req.priorCritiquePaths).toEqual(["a.md", "b.md"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("absent → undefined; a value-less boolean --prior-critique contributes no path", async () => {
    const { ctx, dir } = await makeCtx();
    expect(roleRequestFromFlags(ctx, "contract-evaluator", {}, {}).priorCritiquePaths).toBeUndefined();
    expect(roleRequestFromFlags(ctx, "contract-evaluator", { "prior-critique": true }, {}).priorCritiquePaths).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// U4: repeatable `--prior-blocking <path>` → priorBlockingPaths (order preserved).
describe("roleRequestFromFlags — --prior-blocking → priorBlockingPaths (U4)", () => {
  it("a single --prior-blocking (parser yields a string) → a one-element array", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "evaluator", { "prior-blocking": "b1.md" }, {});
    expect(req.priorBlockingPaths).toEqual(["b1.md"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("repeated --prior-blocking (parser yields a string[]) → paths in the GIVEN order", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "evaluator", { "prior-blocking": ["b1.md", "b2.md"] }, {});
    expect(req.priorBlockingPaths).toEqual(["b1.md", "b2.md"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("absent → undefined; a value-less boolean --prior-blocking contributes no path", async () => {
    const { ctx, dir } = await makeCtx();
    expect(roleRequestFromFlags(ctx, "evaluator", {}, {}).priorBlockingPaths).toBeUndefined();
    expect(roleRequestFromFlags(ctx, "evaluator", { "prior-blocking": true }, {}).priorBlockingPaths).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// U2 F2: `--report <path>` → reportPath, for BOTH `role run` and the `eval` alias (assertion 5).
describe("roleRequestFromFlags — --report → reportPath (U2 F2)", () => {
  it("role run: --report <path> maps to reportPath", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "evaluator", { report: "/tmp/gen-report.md" }, {});
    expect(req.reportPath).toBe("/tmp/gen-report.md");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("eval alias: --report survives evalAliasFlags → roleRequestFromFlags as reportPath", async () => {
    const { ctx, dir } = await makeCtx();
    // `eval <dir> --report r.md` → the alias maps positionals/flags, then request-building reads report.
    const flags = evalAliasFlags(["eval", "/proj"], { report: "/tmp/r.md" });
    const req = roleRequestFromFlags(ctx, "evaluator", { report: flags.report as string }, {});
    expect(req.reportPath).toBe("/tmp/r.md");
    // The alias itself preserves the flag unchanged (it doesn't drop --report).
    expect(flags.report).toBe("/tmp/r.md");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("absent → undefined; a value-less boolean --report contributes no path", async () => {
    const { ctx, dir } = await makeCtx();
    expect(roleRequestFromFlags(ctx, "evaluator", {}, {}).reportPath).toBeUndefined();
    expect(roleRequestFromFlags(ctx, "evaluator", { report: true }, {}).reportPath).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// Item D: `--worktree` / `--keep-worktree` → the request's INTENT flags (useWorktree/keepWorktree).
// Pure mapping only — whether the run actually lands in a worktree is runtime (evalWorktree.test.ts).
describe("roleRequestFromFlags — --worktree / --keep-worktree (Item D)", () => {
  it("--worktree present as a real boolean → useWorktree: true", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "evaluator", { worktree: true }, {});
    expect(req.useWorktree).toBe(true);
    expect(req.keepWorktree).toBeFalsy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("--keep-worktree present as a real boolean → keepWorktree: true", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "evaluator", { worktree: true, "keep-worktree": true }, {});
    expect(req.useWorktree).toBe(true);
    expect(req.keepWorktree).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("both absent → both falsy (in-place default, backward compatible)", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "evaluator", {}, {});
    expect(req.useWorktree).toBeFalsy();
    expect(req.keepWorktree).toBeFalsy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("stray string values (not parsed booleans) do NOT set them", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "evaluator", { worktree: "yes", "keep-worktree": "true" }, {});
    expect(req.useWorktree).toBeFalsy();
    expect(req.keepWorktree).toBeFalsy();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// U-P: `--expected-head <sha>` / `--eval-base <ref>` → the request's eval-provenance controls.
describe("roleRequestFromFlags — --expected-head / --eval-base (U-P)", () => {
  it("string values map to expectedHead / evalBaseRef", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "evaluator", { "expected-head": "09cb754", "eval-base": "HEAD~1" }, {});
    expect(req.expectedHead).toBe("09cb754");
    expect(req.evalBaseRef).toBe("HEAD~1");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("absent → both undefined (backward compatible)", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "evaluator", {}, {});
    expect(req.expectedHead).toBeUndefined();
    expect(req.evalBaseRef).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a value-less boolean flag does NOT set a bogus string", async () => {
    const { ctx, dir } = await makeCtx();
    const req = roleRequestFromFlags(ctx, "evaluator", { "expected-head": true, "eval-base": true }, {});
    expect(req.expectedHead).toBeUndefined();
    expect(req.evalBaseRef).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// U-P fix round 2: the CLI/loader path must abort a bad --expected-head BEFORE the auto-permission
// probe (a live SDK query = model tokens). Regression for the round-1 leak where loadCtxForRole
// fired the probe before cmdRoleRun validated. Uses a REAL git repo workspace + injected spies.
describe("cmdRoleRun — provenance validation precedes the auto probe (U-P fix)", () => {
  function g(dir: string, args: string[]): string {
    return execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  }
  /** A committed git repo whose HEAD we can pass (or deliberately mismatch). */
  async function gitCtx(): Promise<{ ctx: Ctx; dir: string; head: string }> {
    const { ctx, dir } = await makeCtx();
    g(dir, ["init"]);
    fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
    g(dir, ["add", "-A"]);
    g(dir, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "base"]);
    return { ctx, dir, head: g(dir, ["rev-parse", "HEAD"]).trim() };
  }

  function evalResult(): RoleRunResult {
    return { ok: true, roleKind: "evaluator", backend: "claude", model: "m", resultText: "ok", traceDir: "/t", sessionId: "s", costUsd: 0, tokens: 1, errors: [] };
  }

  it("a MISMATCHING --expected-head aborts WITHOUT calling the auto probe or runRole", async () => {
    const { ctx, dir, head } = await gitCtx();
    const probe = vi.fn(async () => {});
    const runRoleFn = vi.fn(async () => evalResult());
    await cmdRoleRun(ctx, { kind: "evaluator", workspace: dir, "expected-head": "deadbeef" }, runRoleFn as never, probe as never);
    expect(probe).not.toHaveBeenCalled(); // ZERO model tokens: the probe never fired
    expect(runRoleFn).not.toHaveBeenCalled(); // and no session
    expect(process.exitCode).toBe(1);
    expect(head).not.toBe("deadbeef"); // sanity: it really was a mismatch
    process.exitCode = 0;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a MATCHING --expected-head runs the probe THEN the role (probe before run)", async () => {
    const { ctx, dir, head } = await gitCtx();
    const order: string[] = [];
    const probe = vi.fn(async () => { order.push("probe"); });
    const runRoleFn = vi.fn(async () => { order.push("run"); return evalResult(); });
    await cmdRoleRun(ctx, { kind: "evaluator", workspace: dir, "expected-head": head }, runRoleFn as never, probe as never);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(runRoleFn).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["probe", "run"]); // probe precedes the run for a valid request
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("no provenance params → probe + run as before (behavior preserved)", async () => {
    const { ctx, dir } = await gitCtx();
    const probe = vi.fn(async () => {});
    const runRoleFn = vi.fn(async () => evalResult());
    await cmdRoleRun(ctx, { kind: "evaluator", workspace: dir }, runRoleFn as never, probe as never);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(runRoleFn).toHaveBeenCalledTimes(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// Item A: the `sparra role run` CLI must EMIT the new not-a-fail signals (names + values) —
// an MCP-only surfacing would leave a scripted CLI conductor blind to "the work landed".
describe("cmdRoleRun — prints emptyCompletion / filesChanged / hitBudget (Item A)", () => {
  function fakeResult(over: Partial<RoleRunResult>): RoleRunResult {
    return {
      ok: false,
      roleKind: "generator",
      backend: "codex",
      model: "gpt",
      resultText: "",
      traceDir: "/t",
      sessionId: "sess-cli",
      costUsd: 0,
      tokens: 0,
      errors: [],
      ...over,
    };
  }

  async function captureRun(res: RoleRunResult): Promise<string> {
    const { ctx, dir } = await makeCtx();
    // The logger is silenced under vitest; lift the gate via the documented escape hatch while capturing.
    const priorLogInTests = process.env.SPARRA_LOG_IN_TESTS;
    process.env.SPARRA_LOG_IN_TESTS = "1";
    let buf = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
      return true;
    });
    try {
      // Inject a no-op auto-probe: cmdRoleRun runs the auto-permission probe (a LIVE SDK query) for
      // a valid request, which must never fire in a unit test (offline + no 30s hang under load).
      await cmdRoleRun(ctx, { kind: "generator", "brief-text": "build" }, async () => res, async () => {});
    } finally {
      spy.mockRestore();
      if (priorLogInTests === undefined) delete process.env.SPARRA_LOG_IN_TESTS;
      else process.env.SPARRA_LOG_IN_TESTS = priorLogInTests;
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return buf;
  }

  it("an emptyCompletion result prints the flag, the filesChanged count, and the resumable sessionId", async () => {
    const out = await captureRun(fakeResult({ emptyCompletion: true, filesChanged: 2 }));
    expect(out).toContain("emptyCompletion: true");
    expect(out).toContain("filesChanged: 2");
    expect(out).toContain("sess-cli"); // the id the conductor resumes with
    expect(out).toMatch(/NOT a behavioral fail/i);
  });

  it("a hitBudget result prints the flag with the resumable sessionId", async () => {
    const out = await captureRun(fakeResult({ hitBudget: true, filesChanged: 0 }));
    expect(out).toContain("hitBudget: true");
    expect(out).toContain("filesChanged: 0");
    expect(out).toContain("sess-cli");
  });

  it("a plain result prints none of the new signals", async () => {
    const out = await captureRun(fakeResult({ ok: true, resultText: "done" }));
    expect(out).not.toContain("emptyCompletion");
    expect(out).not.toContain("hitBudget");
    expect(out).not.toContain("filesChanged");
  });

  it("prints the auto-persisted verdictPath, separately from a caller --out (outPath)", async () => {
    const out = await captureRun(
      fakeResult({
        ok: true,
        roleKind: "evaluator",
        verdictPath: "/proj/.sparra/verdicts/role-run-evaluator-x.verdict.md",
        outPath: "/proj/out.md",
      })
    );
    expect(out).toContain("verdict persisted: /proj/.sparra/verdicts/role-run-evaluator-x.verdict.md");
    expect(out).toContain("wrote: /proj/out.md");
  });
});

describe("cmdRoleRun — --json uses the shared payload builder", () => {
  function fakeResult(kind: "generator" | "evaluator"): RoleRunResult {
    return {
      ok: true,
      roleKind: kind,
      backend: "claude",
      model: "m",
      resultText: "done",
      traceDir: "/trace",
      sessionId: "sess-json",
      costUsd: 0.01,
      tokens: 10,
      errors: ["note"],
      ...(kind === "evaluator"
        ? { verdict: { verdict: "pass", weightedTotal: 90, blocking: [], assertions: [] } as unknown as RoleRunResult["verdict"] }
        : {}),
    };
  }

  async function jsonRun(kind: "generator" | "evaluator"): Promise<{ stdout: string; result: RoleRunResult; builder: ReturnType<typeof vi.fn> }> {
    const { ctx, dir } = await makeCtx();
    let stdout = "";
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
      return true;
    });
    const result = fakeResult(kind);
    const builder = vi.fn(buildRunRolePayload);
    try {
      await cmdRoleRun(
        ctx,
        { kind, json: true, ...(kind === "generator" ? { "brief-text": "build" } : {}) },
        async () => result,
        async () => {},
        builder as never
      );
    } finally {
      stdoutSpy.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return { stdout, result, builder };
  }

  it("role run --json emits exactly the builder payload as one JSON object", async () => {
    const { stdout, result, builder } = await jsonRun("generator");
    expect(JSON.parse(stdout)).toEqual(buildRunRolePayload(result, defaultConfig().rubric.passThreshold, null));
    expect(stdout.trim().split("\n")).toHaveLength(1);
    expect(builder).toHaveBeenCalledTimes(1);
  });

  it("role run --json emits authFailure (via the REAL runner) when a codex login expired — no fallback ran", async () => {
    const { ctx, dir } = await makeCtx();
    ctx.config.roles.generator = { backend: "codex", model: "gpt-5.5", fallback: { backend: "claude", model: "fable" } };
    const sessions: string[] = [];
    const authDead = async (p: RunSessionParams): Promise<RunResult> => {
      sessions.push(p.backend ?? "claude");
      return {
        ok: false, subtype: "error", resultText: "", sessionId: "", costUsd: 0, tokens: 0, numTurns: 0,
        hitMaxTurns: false, hitBudget: false, limitHit: { kind: "auth", raw: "401 unauthorized" },
        errors: ["401 unauthorized"], tracePath: "",
      };
    };
    let stdout = "";
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
      return true;
    });
    try {
      await cmdRoleRun(ctx, { kind: "generator", json: true, "brief-text": "build" }, (req) => runRole({ ...req, runSessionFn: authDead }), async () => {});
    } finally {
      stdoutSpy.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const payload = JSON.parse(stdout);
    expect(sessions).toEqual(["codex"]);
    expect(payload.ok).toBe(false);
    expect(payload.authFailure).toMatchObject({ backend: "codex", model: "gpt-5.5" });
    expect(payload.authFailure.hint).toContain("codex logout && codex login");
    expect(payload.errors.some((e: string) => e.includes("codex logout && codex login"))).toBe(true);
    expect(payload.fallbackFrom).toBeUndefined();
  });

  it("eval --json (the evaluator-kind alias) emits the same builder path and wall-safe shape", async () => {
    const { stdout, result, builder } = await jsonRun("evaluator");
    const payload = JSON.parse(stdout);
    expect(payload).toEqual(buildRunRolePayload(result, defaultConfig().rubric.passThreshold, null));
    expect(payload.resultText).toBeUndefined();
    expect(payload.traceDir).toBeUndefined();
    expect(builder).toHaveBeenCalledTimes(1);
  });
});

describe("--evaluator-mode (CLI → RoleRunRequest)", () => {
  it("role run --kind evaluator and the eval alias carry the parsed mode; absent → no field", async () => {
    const { ctx, dir } = await makeCtx();
    const a = parse(["eval", "--evaluator-mode", "evidence"]);
    expect(validateRoleRunFlags(ctx, evalAliasFlags(a.positionals, a.flags)).evaluatorMode).toBe("evidence");
    const b = parse(["role", "run", "--kind", "evaluator", "--evaluator-mode", "inspect"]);
    expect(validateRoleRunFlags(ctx, b.flags).evaluatorMode).toBe("inspect");
    expect(roleRequestFromFlags(ctx, "evaluator", { "evaluator-mode": "auto" }, {}).evaluatorMode).toBe("auto");
    expect("evaluatorMode" in validateRoleRunFlags(ctx, { kind: "evaluator" })).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a bogus or bare value, or a non-evaluator role, throws in validateRoleRunFlags", async () => {
    const { ctx, dir } = await makeCtx();
    expect(() => validateRoleRunFlags(ctx, { kind: "evaluator", "evaluator-mode": "bogus" })).toThrow(/--evaluator-mode must be one of/);
    expect(() => validateRoleRunFlags(ctx, { kind: "evaluator", "evaluator-mode": true })).toThrow(/--evaluator-mode must be one of/);
    expect(() => validateRoleRunFlags(ctx, { kind: "reviewer", "brief-text": "x", "evaluator-mode": "evidence" })).toThrow(
      /evaluatorMode is evaluator-only/
    );
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("cmdRoleRun with a reviewer --evaluator-mode exits 1 and never calls the runner or the probe", async () => {
    const { ctx, dir } = await makeCtx();
    const runRoleFn = vi.fn();
    const probe = vi.fn(async () => {});
    const prior = process.exitCode;
    await cmdRoleRun(ctx, { kind: "reviewer", "brief-text": "x", "evaluator-mode": "evidence" }, runRoleFn as never, probe);
    expect(process.exitCode).toBe(1);
    expect(runRoleFn).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    process.exitCode = prior;
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("--conductor-evidence (CLI → RoleRunRequest, fk-unrun)", () => {
  it("a missing, binary or holdout log, or a generator --conductor-evidence, exits 1 before the probe or the runner", async () => {
    const { ctx, dir } = await makeCtx();
    const bin = path.join(dir, "bin.log");
    fs.writeFileSync(bin, "a\0b");
    fs.writeFileSync(ctx.paths.holdout, "# Holdout\n\n- The export must produce a byte-identical copy.\n");
    for (const flags of <Record<string, string>[]>[
      { kind: "evaluator", "conductor-evidence": path.join(dir, "nope.log") },
      { kind: "evaluator", "conductor-evidence": bin },
      { kind: "evaluator", "conductor-evidence": ctx.paths.holdout },
      { kind: "generator", "brief-text": "x", "conductor-evidence": bin },
    ]) {
      const runRoleFn = vi.fn();
      const probe = vi.fn(async () => {});
      const prior = process.exitCode;
      await cmdRoleRun(ctx, flags, runRoleFn as never, probe);
      expect(process.exitCode).toBe(1);
      expect(runRoleFn).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
      process.exitCode = prior;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a readable log reaches the runner with the commit", async () => {
    const { ctx, dir } = await makeCtx();
    const f = path.join(dir, "suite.log");
    fs.writeFileSync(f, "Tests 42 passed\n");
    const runRoleFn = vi.fn(async () => ({ ok: true, roleKind: "evaluator", backend: "claude", model: "m", resultText: "", sessionId: "s", costUsd: 0, tokens: 0, errors: [] }));
    await cmdRoleRun(ctx, { kind: "evaluator", "conductor-evidence": f, "conductor-evidence-commit": "abc1234" }, runRoleFn as never, async () => {});
    expect((runRoleFn.mock.calls[0] as unknown[])[0]).toMatchObject({ conductorEvidence: [f], conductorEvidenceCommit: "abc1234" });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("CLI `session ended:` line names the refused calls (S1, A12b)", () => {
  it("prints each refused tool: input beside the count", () => {
    const line = formatSessionEnded({ terminalReason: "completed", permissionDenials: 1, permissionDenied: [{ tool: "Bash", input: "swift test" }] });
    expect(line).toMatch(/^session ended: terminal_reason=completed, /);
    expect(line).toContain("1 tool call(s) refused by the permission layer");
    expect(line).toContain("Bash: swift test");
  });

  it("a count without a list keeps today's wording, with no empty brackets", () => {
    const line = formatSessionEnded({ permissionDenials: 3 });
    expect(line).toContain("3 tool call(s) refused");
    expect(line).not.toContain("[");
  });
});
