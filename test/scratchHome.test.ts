import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { spawn } from "node:child_process";
import { runRole, type RoleRunRequest } from "../src/build/roleRun.ts";
import { buildExerciser } from "../src/sdk/exercise.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig, configFromParsed } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { RunResult, RunSessionParams, AgentRequest, AgentResult } from "../src/sdk/session.ts";
import { runSession, registerBackend } from "../src/sdk/session.ts";
import type { EvidenceDeps, EvidenceRunOpts } from "../src/build/evidence.ts";
import { createSandboxSessionEnv, withJudgeSandboxFlag } from "../src/build/judgeScratch.ts";
import { cleanupOwnedScratchSync, KEEP_SCRATCH_ENV, SCRATCH_DIR_ENV } from "../src/util/scratch.ts";
import { scratchHomeEnvLayer, SCRATCH_HOME_SUBDIRS, scratchHomeSessionEnv } from "../src/build/scratchHome.ts";
import type { provisionWorkspaceDeps } from "../src/util/provision.ts";
import { NO_TREE } from "./helpers/evidenceRepo.ts";
import type { IntegrityDeps } from "../src/build/integrity.ts";

// Every test runs with TMPDIR pointed at its own temp base, so each `sprj-*` scratch (and the scratch
// home inside it) lands there — never in the shared temp dir, and nothing ever touches the real home.
let base: string;
let prevTmp: string | undefined;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-scratchhome-")));
  prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = base;
});
afterEach(() => {
  cleanupOwnedScratchSync();
  if (prevTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = prevTmp;
  delete process.env[KEEP_SCRATCH_ENV];
  fs.rmSync(base, { recursive: true, force: true });
});

const REAL_HOME = process.env.HOME ?? os.homedir();
const HOME_KEYS = ["HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"];
const CONTRACT = "## Item\nx\n\n## I will verify by\n- `npm test`\n\n## Assertions\n1. y\n";
const PASS =
  '```json\n{"assertions":[{"id":1,"pass":true,"evidence":"ok"}],' +
  '"scores":{"design":90,"originality":90,"craft":90,"functionality":90},"verdict":"pass","blocking":[],"notes":"n"}\n```';
const clean: IntegrityDeps = { listArtifactFiles: () => [], readFile: () => null, writeFile: () => {}, removeFile: () => {} };

async function makeCtx(): Promise<Ctx> {
  const dir = fs.mkdtempSync(path.join(base, "proj-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  return { root: dir, paths, config: defaultConfig(), store: StateStore.create(paths, "greenfield") };
}

/** A fake session that records each request, the scratch-home dirs' existence and their files. */
function session(over: Partial<RunResult> = {}) {
  const calls: { env: Record<string, string>; dirsExist: boolean; files: string[]; backend?: string }[] = [];
  const fn = async (p: RunSessionParams): Promise<RunResult> => {
    const env = (p.env ?? {}) as Record<string, string>;
    const scratch = env[SCRATCH_DIR_ENV]!;
    const dirsExist = SCRATCH_HOME_SUBDIRS.every((s) => fs.existsSync(path.join(scratch, s)));
    calls.push({ env, dirsExist, files: regularFiles(path.join(scratch, "tmp", "home")), backend: p.backend });
    return { ok: true, subtype: "success", resultText: PASS, sessionId: "s", costUsd: 0, tokens: 1, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "", ...over };
  };
  return { calls, fn };
}

function regularFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => e.name);
}

/** The gate runner seam: records each gate's env; never spawns. */
function gates() {
  const envs: (Record<string, string> | undefined)[] = [];
  const deps: Partial<EvidenceDeps> = {
    runCommandFn: async (_w, command, opts: EvidenceRunOpts) => {
      envs.push(opts.env);
      return { ran: true, command, exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    },
    headFn: () => "abc1234",
    dirtyFn: () => false,
    nowFn: () => 0,
    treeFn: NO_TREE,
  };
  return { envs, deps };
}

function evalReq(ctx: Ctx, over: Partial<RoleRunRequest>): RoleRunRequest {
  return { ctx, roleKind: "evaluator", contract: CONTRACT, harnessEvidence: true, integrityDeps: clean, backend: "codex", ...over };
}

const underScratch = (env: Record<string, string>, key: string) => {
  const scratch = env[SCRATCH_DIR_ENV]!;
  expect(path.basename(scratch)).toMatch(/^sprj-[0-9a-f]{8}$/);
  expect(scratch.startsWith(base + path.sep)).toBe(true);
  expect(env[key]!.startsWith(scratch + path.sep), `${key}=${env[key]}`).toBe(true);
};

describe("scratchHome off — byte-identical env", () => {
  it("session env has today's keys and the real HOME; gates get today's env (mergedBuildEnv)", async () => {
    const ctx = await makeCtx();
    const s = session();
    const g = gates();
    await runRole(evalReq(ctx, { runSessionFn: s.fn, harnessEvidenceDeps: g.deps }));
    const env = s.calls[0]!.env;
    expect(env.HOME).toBe(process.env.HOME);
    expect(env.CFFIXED_USER_HOME).toBe(process.env.CFFIXED_USER_HOME);
    const today = withJudgeSandboxFlag(createSandboxSessionEnv(ctx.config, ctx.root));
    expect(Object.keys(env).sort()).toEqual(Object.keys(today).sort());
    for (const k of Object.keys(today)) if (!/SCRATCH_DIR|TMPDIR|CLANG_MODULE|SWIFTPM/.test(k)) expect(env[k], k).toBe(today[k]);
    expect(g.envs.length).toBeGreaterThan(0);
    for (const e of g.envs) expect(e).toBeUndefined(); // = mergedBuildEnv with an empty build.env
  });
});

describe("scratchHome on — Codex: session and gates isolated", () => {
  for (const platform of ["darwin", "linux"] as const) {
    it(`core runRole (${platform}): every home key under the sprj scratch, dirs exist, CODEX_HOME real`, async () => {
      const ctx = await makeCtx();
      const s = session();
      const g = gates();
      const res = await runRole(evalReq(ctx, { runSessionFn: s.fn, harnessEvidenceDeps: g.deps, scratchHome: true, scratchHomePlatform: platform }));
      const env = s.calls[0]!.env;
      for (const k of HOME_KEYS) underScratch(env, k);
      if (platform === "darwin") underScratch(env, "CFFIXED_USER_HOME");
      else expect(env.CFFIXED_USER_HOME).toBe(process.env.CFFIXED_USER_HOME);
      expect(s.calls[0]!.dirsExist).toBe(true);
      expect(env.CODEX_HOME).toBe(process.env.CODEX_HOME ?? path.join(REAL_HOME, ".codex"));
      for (const e of g.envs) {
        for (const k of HOME_KEYS) expect(e![k]).toBe(env[k]);
        if (platform === "darwin") expect(e!.CFFIXED_USER_HOME).toBe(env.HOME);
      }
      expect(res.scratchHome).toMatchObject({ session: "isolated", gates: "isolated", backend: "codex" });
      // No credential copying: the prepared scratch home holds only Sparra-made empty dirs.
      expect(s.calls[0]!.files).toEqual([]);
    });
  }

  it("a pre-existing CODEX_HOME is kept unchanged", () => {
    const env = scratchHomeSessionEnv({ HOME: "/real", CODEX_HOME: "/elsewhere/codex" }, path.join(base, "sprj-00000000"), "codex");
    expect(env.CODEX_HOME).toBe("/elsewhere/codex");
    expect(scratchHomeSessionEnv({ HOME: "/real" }, path.join(base, "sprj-00000000"), "codex").CODEX_HOME).toBe("/real/.codex");
  });

  it("a build.env XDG_CONFIG_HOME does not override the scratch value; HOME/CODEX_HOME/CLAUDE_CONFIG_DIR stay denied", async () => {
    for (const k of ["HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR"]) expect(() => configFromParsed({ build: { env: { [k]: "/x" } } }, "/c.yaml")).toThrow();
    const ctx = await makeCtx();
    ctx.config.build.env = { XDG_CONFIG_HOME: "/user/override" };
    const s = session();
    const g = gates();
    await runRole(evalReq(ctx, { runSessionFn: s.fn, harnessEvidenceDeps: g.deps, scratchHome: true }));
    underScratch(s.calls[0]!.env, "XDG_CONFIG_HOME");
    expect(g.envs[0]!.XDG_CONFIG_HOME).toBe(s.calls[0]!.env.XDG_CONFIG_HOME);
  });
});

describe("gates really get the env (real node spawn)", () => {
  for (const on of [true, false]) {
    it(`scratchHome ${on ? "on" : "off"}: a gate printing os.homedir() and CFFIXED_USER_HOME`, async () => {
      const ctx = await makeCtx();
      const script = path.join(base, "print-home.mjs");
      fs.writeFileSync(script, 'import os from "node:os";\nconsole.log("HOMEPROBE " + JSON.stringify([os.homedir(), process.env.CFFIXED_USER_HOME ?? null]));\n');
      const cmd = `node ${script}`;
      ctx.config.build.verifyCommands = [cmd];
      const s = session();
      const res = await runRole(evalReq(ctx, {
        contract: `## Item\nx\n\n## I will verify by\n- \`${cmd}\`\n\n## Assertions\n1. y\n`,
        runSessionFn: s.fn,
        harnessEvidenceDeps: { headFn: () => "abc", dirtyFn: () => false, nowFn: () => 0, treeFn: NO_TREE },
        ...(on ? { scratchHome: true } : {}),
      }));
      const bundle = JSON.parse(fs.readFileSync(res.evidencePath!, "utf8"));
      const line = (bundle.commands[0].outputTail as string).split("\n").find((l) => l.startsWith("HOMEPROBE "))!;
      const [home, cf] = JSON.parse(line.slice("HOMEPROBE ".length));
      if (on) {
        const scratchHome = s.calls[0]!.env.HOME;
        expect(home).toBe(scratchHome);
        expect(cf).toBe(process.platform === "darwin" ? scratchHome : (process.env.CFFIXED_USER_HOME ?? null));
      } else {
        expect(home).toBe(os.homedir());
        expect(cf).toBe(process.env.CFFIXED_USER_HOME ?? null);
      }
    }, 60_000);
  }
});

function fakeSpawn(capture: unknown[][]): typeof spawn {
  return vi.fn((...args: unknown[]) => {
    capture.push(args);
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => child.emit("close", 0));
    return child;
  }) as unknown as typeof spawn;
}

describe("a standalone baselineCommand is a runner command too", () => {
  for (const on of [true, false]) {
    it(`scratchHome ${on ? "on: a scratch home of its own, deleted after" : "off: no env passed (today's call)"}`, async () => {
      const ctx = await makeCtx();
      const seen: { env?: Record<string, string>; existed: boolean }[] = [];
      await runRole(
        evalReq(ctx, {
          scratchHome: on,
          baselineCommand: "npm test",
          evalBaseRef: "base",
          provenanceDeps: { headFn: () => "abc", resolveRefFn: () => "abc", diffNamesFn: () => [], wipFn: () => [] },
          baselineCommandDeps: {
            resolveRefFn: () => "abc",
            addDetachedWorktreeFn: () => ({ ok: true, out: "" }),
            removeWorktreeFn: () => ({ ok: true, out: "" }),
            provisionFn: (async () => ({ copied: [], skipped: [] })) as unknown as typeof provisionWorkspaceDeps,
            worktreeDirFn: () => path.join(base, "baseline-wt"),
            runCommandFn: async (_c: string, _w: string, _a: string[], _t?: number, env?: Record<string, string>) => {
              seen.push({ env, existed: !!env && fs.existsSync(env.HOME!) });
              return { exitCode: 0, combined: "ok" };
            },
          },
          runSessionFn: session().fn,
          harnessEvidenceDeps: gates().deps,
        })
      );
      expect(seen).toHaveLength(1);
      if (!on) return expect(seen[0]!.env).toBeUndefined();
      const home = seen[0]!.env!.HOME!;
      expect(home.startsWith(base + path.sep)).toBe(true);
      expect(path.basename(path.dirname(path.dirname(home)))).toMatch(/^sprj-[0-9a-f]{8}$/);
      expect(seen[0]!.existed).toBe(true);
      expect(fs.existsSync(home)).toBe(false);
    });
  }
});

describe("Claude / agy — gates-only, explicit, per attempt", () => {
  for (const backend of ["claude", "agy"]) {
    it(`${backend}: session keeps the real HOME, gates (and the exercise tool) get the scratch home`, async () => {
      const ctx = await makeCtx();
      const s = session();
      const g = gates();
      const spawned: unknown[][] = [];
      let handler: ((a: { command: string }) => Promise<unknown>) | undefined;
      const res = await runRole(evalReq(ctx, {
        backend,
        runSessionFn: async (p) => {
          // The exercise tool runs DURING the session, like a judge calling run_command.
          if (handler) await handler({ command: "true" });
          return s.fn(p);
        },
        harnessEvidenceDeps: g.deps,
        scratchHome: true,
        buildExerciserFn: (config, ws, opts) => {
          const ex = buildExerciser(config, ws, { ...opts, spawnFn: fakeSpawn(spawned) });
          handler = (ex.mcpServers.exercise as any).instance._registeredTools.run_command.handler;
          return ex;
        },
      }));
      expect(s.calls[0]!.env.HOME).toBe(process.env.HOME);
      expect(res.scratchHome).toMatchObject({ session: "gates-only", gates: "isolated", backend });
      expect(res.errors.filter((e) => e.includes("only the commands Sparra runs were isolated"))).toHaveLength(1);
      underScratch({ ...g.envs[0]!, [SCRATCH_DIR_ENV]: s.calls[0]!.env[SCRATCH_DIR_ENV]! }, "HOME");
      const spawnEnv = (spawned[0]![1] as { env: Record<string, string> }).env;
      expect(spawnEnv.HOME).toBe(g.envs[0]!.HOME);
    });
  }

  it("a Claude→Codex fallback reports the attempt that ran (codex, isolated)", async () => {
    const ctx = await makeCtx();
    ctx.config.roles.evaluator = { ...ctx.config.roles.evaluator, backend: "claude", fallback: { backend: "codex", model: "gpt" } };
    const s = session();
    let n = 0;
    const res = await runRole(evalReq(ctx, {
      backend: undefined,
      scratchHome: true,
      harnessEvidenceDeps: gates().deps,
      runSessionFn: async (p) =>
        n++ === 0 ? { ...(await s.fn(p)), ok: false, resultText: "", limitHit: { kind: "usage", backend: "claude", message: "limit" } as never } : s.fn(p),
    }));
    expect(s.calls.map((c) => c.backend)).toEqual(["claude", "codex"]);
    expect(s.calls[0]!.env.HOME).toBe(process.env.HOME);
    underScratch(s.calls[1]!.env, "HOME");
    expect(res.scratchHome).toMatchObject({ session: "isolated", backend: "codex" });
    expect(res.errors.some((e) => e.includes("only the commands Sparra runs were isolated"))).toBe(false);
  });
});

describe("lifetime — removed with the session, re-created on reuse", () => {
  const backendId = "fake-scratchhome-backend";
  const seen: boolean[] = [];
  registerBackend({
    id: backendId,
    capabilities: { resume: false, streaming: false, outputSchema: false, mcp: false, inProcessMcp: false, hooks: true, sandbox: false, skills: false, cost: "usd" },
    async runTask(r: AgentRequest): Promise<AgentResult> {
      seen.push(SCRATCH_HOME_SUBDIRS.every((s) => fs.existsSync(path.join(r.env![SCRATCH_DIR_ENV]!, s))));
      return { ok: true, resultText: "done", sessionId: "s", costUsd: 0, usage: {}, numTurns: 1 } as unknown as AgentResult;
    },
  } as never);
  const req = (env: Record<string, string>): AgentRequest =>
    ({ role: "evaluator", prompt: "p", systemPrompt: "s", model: "m", cwd: base, traceSeq: 1, env, backend: backendId }) as AgentRequest;

  it("deleted after runSession; a second run with the same env gets every home subdir back", async () => {
    seen.length = 0;
    const env = createSandboxSessionEnv(defaultConfig(), base, { scratchHome: true });
    const scratch = env[SCRATCH_DIR_ENV]!;
    const withHome = { ...env, ...scratchHomeEnvLayer(scratch) };
    await runSession(req(withHome));
    expect(fs.existsSync(scratch)).toBe(false);
    await runSession(req(withHome));
    expect(seen).toEqual([true, true]);
    expect(fs.existsSync(scratch)).toBe(false);
  });

  it("SPARRA_KEEP_SCRATCH=1 keeps it", async () => {
    process.env[KEEP_SCRATCH_ENV] = "1";
    const env = createSandboxSessionEnv(defaultConfig(), base, { scratchHome: true });
    await runSession(req({ ...env, ...scratchHomeEnvLayer(env[SCRATCH_DIR_ENV]!) }));
    expect(fs.existsSync(path.join(env[SCRATCH_DIR_ENV]!, "tmp", "home"))).toBe(true);
  });
});

describe("closed role rule — before any spend", () => {
  for (const over of [{ scratchHome: true }, { scratchHome: false }, { guardPaths: ["/x"] }] as Partial<RoleRunRequest>[]) {
    it(`runRole(generator, ${JSON.stringify(over)}) throws with zero session calls`, async () => {
      const ctx = await makeCtx();
      const s = session();
      await expect(runRole({ ctx, roleKind: "generator", brief: "b", runSessionFn: s.fn, ...over })).rejects.toThrow(
        Object.keys(over)[0] === "guardPaths" ? /guardPaths is evaluator-only/ : /scratchHome is evaluator-only/
      );
      expect(s.calls).toHaveLength(0);
    });
  }
});

describe("config — defaults, validation, precedence", () => {
  it("defaults off / []", () => {
    expect(defaultConfig().evaluator.scratchHome).toBe(false);
    expect(defaultConfig().evaluator.guardPaths).toEqual([]);
  });

  for (const bad of [{ scratchHome: "false" }, { guardPaths: "~/.claude" }, { guardPaths: [""] }]) {
    it(`rejects evaluator: ${JSON.stringify(bad)} naming the key and the config path`, () => {
      const key = Object.keys(bad)[0]!;
      expect(() => configFromParsed({ evaluator: bad }, "/p/.sparra/config.yaml")).toThrow(new RegExp(`/p/\\.sparra/config\\.yaml.*evaluator\\.${key}`));
    });
  }

  it("per-run scratchHome: false over a config true → the real home", async () => {
    const ctx = await makeCtx();
    ctx.config.evaluator.scratchHome = true;
    const s = session();
    const res = await runRole(evalReq(ctx, { runSessionFn: s.fn, harnessEvidenceDeps: gates().deps, scratchHome: false }));
    expect(s.calls[0]!.env.HOME).toBe(process.env.HOME);
    expect(res.scratchHome).toBeUndefined();
  });
});
