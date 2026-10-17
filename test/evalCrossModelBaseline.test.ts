import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import { cmdRoleRun, evalAliasFlags, validateRoleRunFlags } from "../src/phases/role.ts";
import { runRole, type RoleRunRequest } from "../src/build/roleRun.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";
import { parse } from "../src/util/args.ts";

/**
 * U2 — the evaluator CLI's cross-model baseline (`--baseline-backend/--baseline-model` and the
 * `--cross-model-baseline <backend>/<model>` shorthand). Zero model calls: validation is the pure
 * pre-model layer; the envelope tests inject a fake session into the REAL `runRole` + payload builder.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function makeCtx(): Promise<Ctx> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-xbase-"));
  dirs.push(dir);
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  return { root: dir, paths, config: defaultConfig(), store: StateStore.create(paths, "greenfield") };
}

/** argv → request, exactly as the real bin does (parse → eval alias → validateRoleRunFlags). */
function buildRequest(ctx: Ctx, argv: string[]): RoleRunRequest {
  const { positionals, flags } = parse(argv);
  const effective = positionals[0] === "eval" ? evalAliasFlags(positionals, flags) : flags;
  return validateRoleRunFlags(ctx, effective);
}

const ROLE_EVAL = ["role", "run", "--kind", "evaluator"];
const EVAL = ["eval", "."];

describe("flag → RoleRunRequest.crossModelBaseline forwarding (role run + eval)", () => {
  for (const [label, head] of [["role run --kind evaluator", ROLE_EVAL], ["eval", EVAL]] as const) {
    it(`${label}: --baseline-backend/--baseline-model forward`, async () => {
      const ctx = await makeCtx();
      const req = buildRequest(ctx, [...head, "--baseline-backend", "codex", "--baseline-model", "gpt-5.5"]);
      expect(req.roleKind).toBe("evaluator");
      expect(req.crossModelBaseline).toEqual({ backend: "codex", model: "gpt-5.5" });
    });

    it(`${label}: --cross-model-baseline codex/gpt-5.5 forwards`, async () => {
      const ctx = await makeCtx();
      const req = buildRequest(ctx, [...head, "--cross-model-baseline", "codex/gpt-5.5"]);
      expect(req.crossModelBaseline).toEqual({ backend: "codex", model: "gpt-5.5" });
    });

    it(`${label}: no baseline flag → crossModelBaseline undefined`, async () => {
      const ctx = await makeCtx();
      expect(buildRequest(ctx, [...head]).crossModelBaseline).toBeUndefined();
    });
  }

  it("a model-only long flag still forwards (backwards-compatible)", async () => {
    const ctx = await makeCtx();
    expect(buildRequest(ctx, [...ROLE_EVAL, "--baseline-model", "opus"]).crossModelBaseline).toEqual({ model: "opus" });
  });
});

describe("--cross-model-baseline shorthand parsing", () => {
  it("splits on the FIRST '/': the model keeps every later '/'", async () => {
    const ctx = await makeCtx();
    const req = buildRequest(ctx, [...ROLE_EVAL, "--cross-model-baseline", "openrouter/anthropic/claude-opus"]);
    expect(req.crossModelBaseline).toEqual({ backend: "openrouter", model: "anthropic/claude-opus" });
  });

  it("a bare backend omits the model key entirely", async () => {
    const ctx = await makeCtx();
    const req = buildRequest(ctx, [...ROLE_EVAL, "--cross-model-baseline", "claude"]);
    expect(req.crossModelBaseline).toEqual({ backend: "claude" });
    expect("model" in req.crossModelBaseline!).toBe(false);
  });
});

describe("pre-model rejection in validateRoleRunFlags (zero spend)", () => {
  const rejects = async (argv: string[], re: RegExp) => {
    const ctx = await makeCtx();
    expect(() => buildRequest(ctx, argv)).toThrow(re);
  };

  it("shorthand + --baseline-backend", () =>
    rejects([...ROLE_EVAL, "--cross-model-baseline", "codex/gpt-5.5", "--baseline-backend", "claude"], /--cross-model-baseline cannot be combined/));
  it("shorthand + --baseline-model", () =>
    rejects([...EVAL, "--cross-model-baseline", "codex/gpt-5.5", "--baseline-model", "opus"], /--cross-model-baseline cannot be combined/));
  it("empty-string shorthand", () => rejects([...ROLE_EVAL, "--cross-model-baseline", ""], /--cross-model-baseline requires a value/));
  it("whitespace-only shorthand", () => rejects([...ROLE_EVAL, "--cross-model-baseline", "  "], /--cross-model-baseline requires a value/));
  it("value-less shorthand (last arg)", () => rejects([...ROLE_EVAL, "--cross-model-baseline"], /--cross-model-baseline requires a value/));
  it("value-less shorthand (followed by another flag)", () =>
    rejects([...ROLE_EVAL, "--cross-model-baseline", "--json"], /--cross-model-baseline requires a value/));
  it("'/model'-only shorthand (empty backend)", () => rejects([...ROLE_EVAL, "--cross-model-baseline", "/gpt-5.5"], /--cross-model-baseline.*empty backend/));
  it("'backend/' shorthand (empty model)", () => rejects([...ROLE_EVAL, "--cross-model-baseline", "codex/"], /--cross-model-baseline.*empty model/));
  it("a repeated shorthand is rejected, not silently resolved", () =>
    rejects([...ROLE_EVAL, "--cross-model-baseline", "claude", "--cross-model-baseline", "codex"], /--cross-model-baseline requires a value/));
  it("value-less --baseline-backend / --baseline-model are rejected, not silently dropped", async () => {
    await rejects([...ROLE_EVAL, "--baseline-backend"], /--baseline-backend requires a non-empty value/);
    await rejects([...ROLE_EVAL, "--baseline-model", "--json"], /--baseline-model requires a non-empty value/);
    await rejects([...ROLE_EVAL, "--baseline-model", ""], /--baseline-model requires a non-empty value/);
  });

  it("DECISION: baseline flags on a non-evaluator role are REJECTED (like --report), naming the flag + role", async () => {
    for (const kind of ["generator", "contract-generator", "contract-evaluator", "reviewer"]) {
      await rejects(["role", "run", "--kind", kind, "--brief-text", "x", "--baseline-backend", "claude"], new RegExp(`--baseline-backend.*evaluator run only.*"${kind}"`));
      await rejects(["role", "run", "--kind", kind, "--brief-text", "x", "--cross-model-baseline", "claude/opus"], new RegExp(`--cross-model-baseline.*"${kind}"`));
      await rejects(["role", "run", "--kind", kind, "--brief-text", "x", "--baseline-model", "opus"], new RegExp(`--baseline-model.*"${kind}"`));
    }
  });
});

describe("--json envelope: sameModelGrade / fallbackFrom through the real runRole + payload builder", () => {
  const EVAL_JSON =
    '```json\n{"assertions":[{"id":1,"pass":true,"evidence":"ok"}],' +
    '"scores":{"design":90,"originality":80,"craft":90,"functionality":90},"verdict":"pass","blocking":[],"notes":"good"}\n```';

  /** Fake evaluator session: backends in `limited` hit a usage limit (forcing the fallback). */
  const fakeSession = (limited: Set<string>) => async (p: RunSessionParams): Promise<RunResult> => {
    const isLimited = limited.has(p.backend ?? "claude");
    return {
      ok: !isLimited,
      subtype: isLimited ? "error" : "success",
      resultText: isLimited ? "" : EVAL_JSON,
      sessionId: "s",
      costUsd: 0,
      tokens: 5,
      numTurns: 1,
      hitMaxTurns: false,
      hitBudget: false,
      limitHit: isLimited ? { kind: "usage", raw: "limited" } : undefined,
      errors: isLimited ? ["limited"] : [],
      tracePath: "",
    };
  };

  /** Drive the REAL cmdRoleRun (real flags → request → runRole → buildRunRolePayload → stdout). */
  async function envelope(argv: string[], limited: Set<string>): Promise<Record<string, unknown>> {
    const ctx = await makeCtx();
    ctx.config.roles.evaluator = { backend: "codex", model: "gpt-5.5", fallback: { backend: "claude", model: "opus" } };
    const { positionals, flags } = parse(argv);
    const effective = positionals[0] === "eval" ? evalAliasFlags(positionals, flags) : flags;
    let stdout = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
      return true;
    });
    try {
      await cmdRoleRun(ctx, effective, (req) => runRole({ ...req, runSessionFn: fakeSession(limited) }), async () => {});
    } finally {
      spy.mockRestore();
    }
    return JSON.parse(stdout.trim().split("\n").pop()!);
  }

  it("true when the actual (post-fallback) identity matches the baseline; fallbackFrom passes through", async () => {
    const p = await envelope([...ROLE_EVAL, "--cross-model-baseline", "claude/opus", "--json"], new Set(["codex"]));
    expect(p.backend).toBe("claude");
    expect(p.model).toBe("opus");
    expect(p.sameModelGrade).toBe(true);
    expect(p.fallbackFrom).toEqual({ backend: "codex", model: "gpt-5.5" });
  });

  it("true via the long flags on the eval alias too", async () => {
    const p = await envelope([...EVAL, "--baseline-backend", "claude", "--baseline-model", "opus", "--json"], new Set(["codex"]));
    expect(p.sameModelGrade).toBe(true);
  });

  it("false when the actual identity differs from the baseline", async () => {
    const p = await envelope([...ROLE_EVAL, "--cross-model-baseline", "claude/sonnet", "--json"], new Set(["codex"]));
    expect(p.sameModelGrade).toBe(false);
    expect(p.fallbackFrom).toEqual({ backend: "codex", model: "gpt-5.5" });
  });

  it("false for a genuine cross-model grade with no fallback (evaluator ran as configured)", async () => {
    const p = await envelope([...ROLE_EVAL, "--cross-model-baseline", "claude/opus", "--json"], new Set());
    expect(p.backend).toBe("codex");
    expect(p.sameModelGrade).toBe(false);
    expect("fallbackFrom" in p).toBe(false);
  });

  it("omitted with no baseline flag (fallbackFrom still passes through)", async () => {
    const p = await envelope([...ROLE_EVAL, "--json"], new Set(["codex"]));
    expect("sameModelGrade" in p).toBe(false);
    expect(p.fallbackFrom).toEqual({ backend: "codex", model: "gpt-5.5" });
  });
});
