import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PARENT_SAFE_FIELDS, type ParentSummary, type RunRoleSpec } from "../../core/index.ts";
import type { BridgeConfig } from "../config.ts";
import { JobStore } from "../jobs.ts";
import { PathGuardError } from "../paths.ts";
import { registerBridgeRoutes } from "../register.ts";
import type { RouteContext, RouteDefinition, RouteResult } from "../server.ts";
import { TargetLock } from "../spawn.ts";
import { createRoleRoutes } from "./role.ts";

function tmpRoot(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "sparra-cond-")));
}

function baseConfig(roots: string[]): BridgeConfig {
  return {
    roots,
    port: 8787,
    lastNJobs: 50,
    auditLogPath: "/tmp/a.log",
    eventsLogPath: "/tmp/events.jsonl",
    allowRemotePlan: false,
    dashboard: true,
  };
}

function getHandler(routes: RouteDefinition[], method: string, path: string) {
  const route = routes.find((r) => r.method === method && r.path === path);
  if (!route) throw new Error(`no route ${method} ${path}`);
  return route.handler;
}

function makeCtx(config: BridgeConfig, jobs: JobStore, body: unknown): RouteContext {
  return {
    req: {} as RouteContext["req"],
    res: {} as RouteContext["res"],
    params: {},
    body,
    remote: "100.64.0.1",
    config,
    jobs,
  };
}

const CANARY: ParentSummary = {
  roleKind: "generator",
  backend: "claude",
  model: "CANARY-MODEL-xyz",
  ok: true,
  verdict: "pass",
  errors: [],
  tokens: 100,
  costUsd: 0.01,
};

describe("/role — spec building per kind", () => {
  const kinds = ["generator", "evaluator", "reviewer", "contract-generator", "contract-evaluator"] as const;
  for (const kind of kinds) {
    it(`builds a correct --kind ${kind} spec with threaded, guarded paths`, async () => {
      const root = tmpRoot();
      let captured: RunRoleSpec | undefined;
      const runRole = vi.fn(async (spec: RunRoleSpec) => {
        captured = spec;
        return CANARY;
      });
      const routes = createRoleRoutes({ lock: new TargetLock(), runRole });
      const handler = getHandler(routes, "POST", "/role");
      await handler(
        makeCtx(baseConfig([root]), new JobStore(), {
          workspace: root,
          kind,
          briefPath: join(root, "BRIEF.md"),
          contractPath: join(root, "CONTRACT.md"),
          holdoutPath: join(root, "HOLDOUT.md"),
          backend: "claude",
          model: "sonnet",
        }),
      );
      expect(captured).toBeDefined();
      const args = captured!.args;
      expect(args.slice(0, 4)).toEqual(["role", "run", "--kind", kind]);
      expect(args).toContain("--json");
      // Every threaded path is the RESOLVED (realpath'd) path under the guarded root.
      expect(args[args.indexOf("--brief") + 1]).toBe(join(root, "BRIEF.md"));
      expect(args[args.indexOf("--contract") + 1]).toBe(join(root, "CONTRACT.md"));
      expect(args[args.indexOf("--holdout") + 1]).toBe(join(root, "HOLDOUT.md"));
      expect(captured!.cwd).toBe(root);
    });
  }

  it("maps inline `brief` to --brief-text (not a path)", async () => {
    const root = tmpRoot();
    let captured: RunRoleSpec | undefined;
    const runRole = vi.fn(async (spec: RunRoleSpec) => {
      captured = spec;
      return CANARY;
    });
    const routes = createRoleRoutes({ lock: new TargetLock(), runRole });
    await getHandler(routes, "POST", "/role")(
      makeCtx(baseConfig([root]), new JobStore(), { workspace: root, kind: "generator", brief: "do the thing" }),
    );
    expect(captured!.args).toContain("--brief-text");
    expect(captured!.args[captured!.args.indexOf("--brief-text") + 1]).toBe("do the thing");
  });
});

describe("/role — holdout wall", () => {
  it("returns the core ParentSummary VERBATIM with no key outside the parent-safe set", async () => {
    const root = tmpRoot();
    const jobs = new JobStore({ genId: () => "r1" });
    const runRole = vi.fn(async () => CANARY);
    const routes = createRoleRoutes({ lock: new TargetLock(), runRole });
    const res = (await getHandler(routes, "POST", "/role")(
      makeCtx(baseConfig([root]), jobs, { workspace: root, kind: "generator" }),
    )) as RouteResult;
    expect(res.status).toBe(200);
    expect(res.body).toEqual(CANARY); // canary present, verbatim
    // job.result equals the same summary.
    expect(jobs.getJob("r1")!.result).toEqual(CANARY);
    // No key outside the parent-safe allowlist — the handler adds nothing of its own.
    for (const key of Object.keys(res.body as object)) {
      expect(PARENT_SAFE_FIELDS as readonly string[]).toContain(key);
    }
  });

  it("forwards holdoutPath as --holdout and never reads it in-process", async () => {
    const root = tmpRoot();
    let captured: RunRoleSpec | undefined;
    const runRole = vi.fn(async (spec: RunRoleSpec) => {
      captured = spec;
      return CANARY;
    });
    const routes = createRoleRoutes({ lock: new TargetLock(), runRole });
    // A holdout path that DOES NOT EXIST on disk: the guard realpaths only its (existing) ancestor,
    // never opening the leaf. If the handler tried to READ the holdout file, this would throw ENOENT
    // — the clean 200 + the forwarded arg proves the file is never opened in-process.
    const holdoutPath = join(root, "nonexistent-HOLDOUT-sentinel.md");
    const res = (await getHandler(routes, "POST", "/role")(
      makeCtx(baseConfig([root]), new JobStore(), { workspace: root, kind: "evaluator", holdoutPath }),
    )) as RouteResult;
    expect(res.status).toBe(200);
    expect(captured!.args[captured!.args.indexOf("--holdout") + 1]).toBe(holdoutPath);
    expect(JSON.stringify(res.body)).not.toContain("sentinel");
  });
});

describe("/role — rr-inputs extraInputs / existingTestCommand", () => {
  it("maps both to CLI flags (never dropped), each extra input path-guarded", async () => {
    const root = tmpRoot();
    const runRole = vi.fn(async (_spec: RunRoleSpec) => CANARY);
    const routes = createRoleRoutes({ lock: new TargetLock(), runRole });
    const extra = join(root, "notes.md");
    const res = await getHandler(routes, "POST", "/role")(
      makeCtx(baseConfig([root]), new JobStore(), { workspace: root, kind: "evaluator", extraInputs: [extra], existingTestCommand: "npm test" }),
    );
    expect(res.status).toBe(200);
    const args = runRole.mock.calls[0]![0].args;
    expect(args.slice(args.indexOf("--extra-input"), args.indexOf("--extra-input") + 2)).toEqual(["--extra-input", extra]);
    expect(args.slice(args.indexOf("--existing-test-command"), args.indexOf("--existing-test-command") + 2)).toEqual(["--existing-test-command", "npm test"]);
  });

  it("an extraInputs entry outside the allowlist → the path-guard refusal, no role run", async () => {
    const root = tmpRoot();
    const runRole = vi.fn(async () => CANARY);
    const routes = createRoleRoutes({ lock: new TargetLock(), runRole });
    await expect(
      getHandler(routes, "POST", "/role")(
        makeCtx(baseConfig([root]), new JobStore(), { workspace: root, kind: "generator", brief: "b", extraInputs: ["/etc/evil/notes.md"] }),
      ),
    ).rejects.toBeInstanceOf(PathGuardError);
    expect(runRole).not.toHaveBeenCalled();
  });
});

describe("/role — path guard before the core runner", () => {
  it("rejects an out-of-allowlist path and NEVER invokes runRole", async () => {
    const root = tmpRoot();
    const runRole = vi.fn(async () => CANARY);
    const routes = createRoleRoutes({ lock: new TargetLock(), runRole });
    await expect(
      getHandler(routes, "POST", "/role")(
        makeCtx(baseConfig([root]), new JobStore(), {
          workspace: root,
          kind: "generator",
          contractPath: "/etc/evil/contract.md",
        }),
      ),
    ).rejects.toBeInstanceOf(PathGuardError);
    expect(runRole).not.toHaveBeenCalled();
  });

  it("rejects a bad body (unknown field / bad kind) with 400", async () => {
    const root = tmpRoot();
    const routes = createRoleRoutes({ lock: new TargetLock(), runRole: async () => CANARY });
    const handler = getHandler(routes, "POST", "/role");
    expect(((await handler(makeCtx(baseConfig([root]), new JobStore(), { workspace: root, kind: "nope" }))) as RouteResult).status).toBe(400);
    expect(((await handler(makeCtx(baseConfig([root]), new JobStore(), { workspace: root, kind: "generator", evil: 1 }))) as RouteResult).status).toBe(400);
    expect(((await handler(makeCtx(baseConfig([root]), new JobStore(), { kind: "generator" }))) as RouteResult).status).toBe(400); // no root/workspace
  });

  it("closes the root/workspace bypass: workspace INSIDE + root OUTSIDE → rejected, runRole NOT called", async () => {
    const root = tmpRoot();
    const runRole = vi.fn(async () => CANARY);
    const routes = createRoleRoutes({ lock: new TargetLock(), runRole });
    // Both target fields supplied: the in-allowlist `workspace` must not launder the outside `root`.
    await expect(
      getHandler(routes, "POST", "/role")(
        makeCtx(baseConfig([root]), new JobStore(), { workspace: root, root: "/etc/evil", kind: "generator" }),
      ),
    ).rejects.toBeInstanceOf(PathGuardError);
    expect(runRole).not.toHaveBeenCalled();
  });

  it("mirror bypass: root INSIDE + workspace OUTSIDE → rejected, runRole NOT called", async () => {
    const root = tmpRoot();
    const runRole = vi.fn(async () => CANARY);
    const routes = createRoleRoutes({ lock: new TargetLock(), runRole });
    await expect(
      getHandler(routes, "POST", "/role")(
        makeCtx(baseConfig([root]), new JobStore(), { root, workspace: "/etc/evil", kind: "generator" }),
      ),
    ).rejects.toBeInstanceOf(PathGuardError);
    expect(runRole).not.toHaveBeenCalled();
  });

  it("a fully-inside request (both root and workspace inside) still succeeds", async () => {
    const root = tmpRoot();
    const runRole = vi.fn(async () => CANARY);
    const routes = createRoleRoutes({ lock: new TargetLock(), runRole });
    const res = (await getHandler(routes, "POST", "/role")(
      makeCtx(baseConfig([root]), new JobStore(), { root, workspace: root, kind: "generator" }),
    )) as RouteResult;
    expect(res.status).toBe(200);
    expect(runRole).toHaveBeenCalledOnce();
  });
});

describe("/role — mutation lock (conductor WRITER)", () => {
  it("a pending generator holds the lock → a second writer 409s → releases → accepted", async () => {
    const root = tmpRoot();
    let release!: (s: ParentSummary) => void;
    const deferred = new Promise<ParentSummary>((r) => (release = r));
    const runRole = vi.fn(() => deferred);
    const routes = createRoleRoutes({ lock: new TargetLock(), runRole });
    const handler = getHandler(routes, "POST", "/role");
    const jobs = new JobStore();

    // First generator: synchronous portion acquires the lock, then awaits the pending runRole.
    const p1 = handler(makeCtx(baseConfig([root]), jobs, { workspace: root, kind: "generator" }));
    // Second writer for the SAME target → 409 (fails if conductor locking isn't wired).
    const second = (await handler(makeCtx(baseConfig([root]), jobs, { workspace: root, kind: "generator" }))) as RouteResult;
    expect(second.status).toBe(409);
    expect(second.body).toHaveProperty("jobId");

    release(CANARY);
    expect(((await p1) as RouteResult).status).toBe(200);

    // After release a fresh writer is accepted.
    const third = (await handler(makeCtx(baseConfig([root]), jobs, { workspace: root, kind: "generator" }))) as RouteResult;
    expect(third.status).toBe(200);
  });

  it("read-only kinds (evaluator/reviewer/contract-evaluator) do NOT take the lock", async () => {
    const root = tmpRoot();
    let release!: (s: ParentSummary) => void;
    const deferred = new Promise<ParentSummary>((r) => (release = r));
    const runRole = vi.fn(() => deferred);
    const routes = createRoleRoutes({ lock: new TargetLock(), runRole });
    const handler = getHandler(routes, "POST", "/role");
    const jobs = new JobStore();
    // Two concurrent evaluators on the same target — neither should 409.
    const p1 = handler(makeCtx(baseConfig([root]), jobs, { workspace: root, kind: "evaluator" }));
    const p2 = handler(makeCtx(baseConfig([root]), jobs, { workspace: root, kind: "reviewer" }));
    release(CANARY);
    expect(((await p1) as RouteResult).status).toBe(200);
    expect(((await p2) as RouteResult).status).toBe(200);
  });

  it("SHARED lock: a pending conductor writer 409s a PHASE writer for the same target", async () => {
    const root = tmpRoot();
    let release!: (s: ParentSummary) => void;
    const deferred = new Promise<ParentSummary>((r) => (release = r));
    // Shared registry across phase + conductor routes.
    const routes = registerBridgeRoutes({
      runRole: () => deferred,
      spawn: () => {
        throw new Error("phase writer must be blocked BEFORE spawning");
      },
    });
    const jobs = new JobStore();
    const role = getHandler(routes, "POST", "/role");
    const build = getHandler(routes, "POST", "/build");
    const p1 = role(makeCtx(baseConfig([root]), jobs, { workspace: root, kind: "generator" }));
    const phase = (await build(makeCtx(baseConfig([root]), jobs, { root }))) as RouteResult;
    expect(phase.status).toBe(409);
    release(CANARY);
    await p1;
  });
});
