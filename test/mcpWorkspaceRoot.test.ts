import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveCallRoot,
  anchorRunRolePaths,
  handleRunRole,
  handleRemoveUnitWorktree,
  type RunRoleToolArgs,
} from "../src/mcp/runRoleServer.ts";
import type { Ctx } from "../src/context.ts";
import type { RoleRunRequest, RoleRunResult } from "../src/build/roleRun.ts";
import { buildReadDirs } from "../src/build/readscope.ts";
import { makeHoldoutReadDecider } from "../src/build/holdout.ts";
import { sessionsPath } from "../src/sdk/session.ts";

// Field report (Vellum, 2026-10-17): Claude Code launched from /Applications/Pen.app gave the stdio
// `sparra-run` server that cwd as its root, so a `run_role` naming a real repo as `workspace` resolved
// its relative contract against Pen.app ("no contract found") and then died on
// `EPERM: mkdir '/Applications/Pen.app/.sparra'`. A supplied workspace must anchor the call.

const GIT_IT = { timeout: 30_000 };
const real = (p: string) => fs.realpathSync(p);

function g(dir: string, args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" });
}

let tmp: string;
let serverRoot: string;
let savedCeiling: string | undefined;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-mcpws-"));
  // The "server root": an unrelated dir with NO .sparra/ (the Pen.app stand-in).
  serverRoot = path.join(tmp, "Pen.app");
  fs.mkdirSync(serverRoot);
  // Keep real git from walking up out of the fixture into an enclosing repo (TMPDIR may live in one).
  savedCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = tmp;
});

afterEach(() => {
  if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
  else process.env.GIT_CEILING_DIRECTORIES = savedCeiling;
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A temp git repo with one commit and `.sparra/contracts/x.md` (the field shape). */
function makeRepo(name = "Vellum"): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, ".sparra", "contracts"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".sparra", "contracts", "x.md"), "# Contract X\n1. it works\n");
  fs.writeFileSync(path.join(dir, "README.md"), "hi\n");
  fs.mkdirSync(path.join(dir, "src", "deep"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "deep", "a.ts"), "export {};\n");
  g(dir, ["init", "-q", "-b", "main"]);
  g(dir, ["add", "-A"]);
  g(dir, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base"]);
  return dir;
}

const noSparra = (dir: string) => !fs.existsSync(path.join(dir, ".sparra"));

describe("resolveCallRoot — (serverRoot, workspace?) → { call root, absolute workspace }", () => {
  it("no workspace → the server root, workspace untouched", () => {
    expect(resolveCallRoot(serverRoot, undefined)).toEqual({ root: serverRoot, workspace: undefined });
  });

  it("a relative workspace resolves against the SERVER ROOT, not process.cwd()", GIT_IT, () => {
    const nested = path.join(serverRoot, "proj");
    fs.mkdirSync(nested);
    const r = resolveCallRoot(serverRoot, "proj");
    expect(r.workspace).toBe(nested);
    expect(r.root).toBe(nested); // not a repo → the dir itself
    expect(path.resolve("proj")).not.toBe(nested); // the cwd-relative reading would have differed
  });

  it("a SUBDIRECTORY of a repo stays the workspace; the repo toplevel becomes the root (caller's spelling)", GIT_IT, () => {
    const repo = makeRepo();
    const sub = path.join(repo, "src", "deep");
    const r = resolveCallRoot(serverRoot, sub);
    expect(r.workspace).toBe(sub);
    expect(r.root).toBe(repo);
    expect(real(r.root)).toBe(real(g(sub, ["rev-parse", "--show-toplevel"]).trim()));
  });

  it("the repo toplevel itself → root === workspace (in-place stays in-place)", GIT_IT, () => {
    const repo = makeRepo();
    expect(resolveCallRoot(serverRoot, repo)).toEqual({ root: repo, workspace: repo });
  });

  it("a workspace in NO git repo → the workspace dir itself is the root", GIT_IT, () => {
    const plain = path.join(tmp, "plain");
    fs.mkdirSync(plain);
    expect(resolveCallRoot(serverRoot, plain)).toEqual({ root: plain, workspace: plain });
  });

  it("a LINKED git worktree (and a subdir of one) → the MAIN repo's toplevel is the root", GIT_IT, () => {
    const repo = makeRepo();
    const wt = path.join(tmp, "Vellum-unit-u1");
    g(repo, ["worktree", "add", "-q", "-b", "sparra/u1", wt]);
    const r = resolveCallRoot(serverRoot, wt);
    expect(r.workspace).toBe(wt);
    expect(real(r.root)).toBe(real(repo));
    const sub = resolveCallRoot(serverRoot, path.join(wt, "src", "deep"));
    expect(sub.workspace).toBe(path.join(wt, "src", "deep"));
    expect(real(sub.root)).toBe(real(repo));
  });

  it("a linked worktree of a BARE repo (no main checkout) → its own toplevel (injected git)", () => {
    const git = (cwd: string, args: string[]) =>
      args[1] === "--show-toplevel"
        ? { ok: true, out: "/w/tree\n" }
        : { ok: true, out: "/srv/repo.git/worktrees/tree\n/srv/repo.git\n" };
    const r = resolveCallRoot("/srv", "/w/tree", { git, kind: () => "dir", realpath: (p) => p });
    expect(r).toEqual({ root: "/w/tree", workspace: "/w/tree" });
  });

  it("a MISSING workspace throws, naming the resolved absolute path", () => {
    expect(() => resolveCallRoot(serverRoot, "nope/here")).toThrow(/does not exist/);
    expect(() => resolveCallRoot(serverRoot, "nope/here")).toThrow(path.join(serverRoot, "nope", "here"));
  });

  it("a regular-FILE workspace throws, naming the resolved absolute path", () => {
    const f = path.join(tmp, "file.txt");
    fs.writeFileSync(f, "x");
    expect(() => resolveCallRoot(serverRoot, f)).toThrow(/not a directory/);
    expect(() => resolveCallRoot(serverRoot, f)).toThrow(f);
  });
});

describe("anchorRunRolePaths — every relative path field anchors at the call root", () => {
  const root = "/proj/root";
  const rel: RunRoleToolArgs = {
    roleKind: "evaluator",
    contractPath: ".sparra/contracts/x.md",
    briefPath: "briefs/b.md",
    holdoutPath: "HOLDOUT.md",
    reportPath: ".sparra/reports/r.json",
    out: ".sparra/verdicts/out.md",
    priorCritiquePaths: [".sparra/critiques/r1.md", "c2.md"],
    priorBlockingPaths: [".sparra/blocking/b1.md", "b2.md"],
  };

  it("relative → resolved against the root (both arrays included)", () => {
    expect(anchorRunRolePaths(root, rel)).toEqual({
      roleKind: "evaluator",
      contractPath: "/proj/root/.sparra/contracts/x.md",
      briefPath: "/proj/root/briefs/b.md",
      holdoutPath: "/proj/root/HOLDOUT.md",
      reportPath: "/proj/root/.sparra/reports/r.json",
      out: "/proj/root/.sparra/verdicts/out.md",
      priorCritiquePaths: ["/proj/root/.sparra/critiques/r1.md", "/proj/root/c2.md"],
      priorBlockingPaths: ["/proj/root/.sparra/blocking/b1.md", "/proj/root/b2.md"],
    });
  });

  it("absolute → unchanged; absent → absent", () => {
    const abs: RunRoleToolArgs = {
      roleKind: "evaluator",
      contractPath: "/a/c.md",
      briefPath: "/a/b.md",
      holdoutPath: "/a/H.md",
      reportPath: "/a/r.json",
      out: "/a/o.md",
      priorCritiquePaths: ["/a/c1.md"],
      priorBlockingPaths: ["/a/b1.md"],
    };
    expect(anchorRunRolePaths(root, abs)).toEqual(abs);
    const bare = anchorRunRolePaths(root, { roleKind: "generator", brief: "x" });
    expect(bare).toEqual({ roleKind: "generator", brief: "x" });
  });
});

/** Spy deps for handleRunRole: real ctx load (no probe), stubbed probe/runner/drift. */
function runRoleSpies(result: Partial<RoleRunResult> = {}) {
  const calls = { loadCtx: [] as string[], autoProbe: 0, runRole: [] as RoleRunRequest[] };
  return {
    calls,
    deps: {
      loadCtx: undefined as ((root: string) => Promise<Ctx>) | undefined,
      autoProbe: async () => {
        calls.autoProbe++;
      },
      runRole: async (req: RoleRunRequest): Promise<RoleRunResult> => {
        calls.runRole.push(req);
        // Simulate the runner's trace sidecar write so we can see WHERE `.sparra/` writes land.
        fs.mkdirSync(req.traceDir!, { recursive: true });
        fs.writeFileSync(sessionsPath(req.traceDir!), "{}\n");
        return {
          ok: true,
          roleKind: req.roleKind,
          backend: "claude",
          model: "m",
          resultText: "CONTRACT: AGREED",
          traceDir: req.traceDir!,
          errors: [],
          ...result,
        } as RoleRunResult;
      },
      promptDriftNote: async () => null,
    },
  };
}

/** Wrap a real loadCtxForRole-style loader so its roots are recorded. */
async function withRecordedLoad(calls: { loadCtx: string[] }) {
  const { loadCtxForRole } = await import("../src/context.ts");
  return async (root: string) => {
    calls.loadCtx.push(root);
    return loadCtxForRole(root, { deferAutoProbe: true });
  };
}

describe("handleRunRole — the field shape (server root elsewhere, workspace = a repo)", () => {
  it("finds a relative .sparra/contracts/x.md that exists ONLY in the workspace repo, and lands every .sparra write there", GIT_IT, async () => {
    const repo = makeRepo();
    const { calls, deps } = runRoleSpies();
    deps.loadCtx = await withRecordedLoad(calls);
    const res = await handleRunRole(
      serverRoot,
      { roleKind: "contract-evaluator", workspace: repo, contractPath: ".sparra/contracts/x.md" },
      deps
    );
    expect(res.isError).toBeFalsy();
    expect(calls.loadCtx).toEqual([repo]); // the server root is never loaded as ctx
    const req = calls.runRole[0]!;
    expect(req.workspace).toBe(repo);
    expect(req.contractPath).toBe(path.join(repo, ".sparra", "contracts", "x.md"));
    expect(fs.readFileSync(req.contractPath!, "utf8")).toContain("Contract X");
    expect(req.ctx.root).toBe(repo);
    for (const d of [req.ctx.paths.dir, req.ctx.paths.critiques, req.ctx.paths.verdicts, req.ctx.paths.traces, req.traceDir!])
      expect(d.startsWith(repo + path.sep)).toBe(true);
    expect(fs.existsSync(sessionsPath(req.traceDir!))).toBe(true);
    // The Pen.app stand-in: never loaded, never written.
    expect(noSparra(serverRoot)).toBe(true);
    expect(fs.readdirSync(serverRoot)).toEqual([]);
  });

  it("a SUBDIRECTORY workspace anchors ctx + relative paths at the repo toplevel, keeping the subdir as the workspace", GIT_IT, async () => {
    const repo = makeRepo();
    const sub = path.join(repo, "src", "deep");
    const { calls, deps } = runRoleSpies();
    deps.loadCtx = await withRecordedLoad(calls);
    await handleRunRole(serverRoot, { roleKind: "reviewer", workspace: sub, briefPath: ".sparra/contracts/x.md" }, deps);
    const req = calls.runRole[0]!;
    expect(req.workspace).toBe(sub);
    expect(req.ctx.root).toBe(repo);
    expect(req.briefPath).toBe(path.join(repo, ".sparra", "contracts", "x.md"));
    expect(noSparra(serverRoot)).toBe(true);
  });

  it("without a workspace the SERVER ROOT is loaded and paths pass through verbatim (unchanged behavior)", async () => {
    const { calls, deps } = runRoleSpies();
    deps.loadCtx = await withRecordedLoad(calls);
    const args: RunRoleToolArgs = {
      roleKind: "reviewer",
      brief: "review it",
      contractPath: ".sparra/contracts/x.md",
      priorCritiquePaths: ["rel/c.md"],
    };
    await handleRunRole(serverRoot, args, deps);
    expect(calls.loadCtx).toEqual([serverRoot]);
    const req = calls.runRole[0]!;
    expect(req.ctx.root).toBe(serverRoot);
    expect(req.workspace).toBeUndefined();
    expect(req.contractPath).toBe(".sparra/contracts/x.md");
    expect(req.priorCritiquePaths).toEqual(["rel/c.md"]);
    expect(req.traceDir!.startsWith(path.join(serverRoot, ".sparra", "traces"))).toBe(true);
  });

  it.each([
    ["missing", /does not exist/, (t: string) => path.join(t, "does-not-exist")],
    ["regular file", /not a directory/, (t: string) => {
      const f = path.join(t, "a-file");
      fs.writeFileSync(f, "x");
      return f;
    }],
  ])("a %s workspace fails BEFORE ctx load, the probe and any session — naming the absolute path", async (_label, why, mk) => {
    const ws = mk(tmp);
    const { calls, deps } = runRoleSpies();
    deps.loadCtx = async (root: string) => {
      calls.loadCtx.push(root);
      throw new Error("must not load");
    };
    const res = await handleRunRole(serverRoot, { roleKind: "generator", brief: "x", workspace: ws }, deps);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain(ws);
    expect(res.content[0]!.text).toMatch(why);
    expect(calls.loadCtx).toEqual([]);
    expect(calls.autoProbe).toBe(0);
    expect(calls.runRole).toEqual([]);
    expect(noSparra(serverRoot)).toBe(true);
  });

  it("the evaluator payload still omits traceDir when the workspace re-anchors the call", GIT_IT, async () => {
    const repo = makeRepo();
    const { calls, deps } = runRoleSpies({
      verdict: { verdict: "PASS", weightedTotal: 90, blocking: [], assertions: [] } as unknown as RoleRunResult["verdict"],
    });
    deps.loadCtx = await withRecordedLoad(calls);
    const res = await handleRunRole(serverRoot, { roleKind: "evaluator", workspace: repo, brief: "grade" }, deps);
    const payload = JSON.parse(res.content[0]!.text);
    expect(payload.verdict).toBe("PASS");
    expect("traceDir" in payload).toBe(false);
  });
});

describe("holdout wall — a forbid role's scope/decider is anchored at the workspace project root", () => {
  it("a subdir-workspace contract-evaluator: repo holdout excluded from read dirs and denied, relative holdoutPath anchored at the repo", GIT_IT, async () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, "HOLDOUT.md"), "secret acceptance check\n");
    const sub = path.join(repo, "src", "deep");
    const { calls, deps } = runRoleSpies();
    deps.loadCtx = await withRecordedLoad(calls);
    await handleRunRole(
      serverRoot,
      { roleKind: "contract-evaluator", workspace: sub, contractPath: ".sparra/contracts/x.md", holdoutPath: "HOLDOUT.md" },
      deps
    );
    const req = calls.runRole[0]!;
    expect(req.holdoutPath).toBe(path.join(repo, "HOLDOUT.md"));
    expect(req.ctx.paths.holdout).toBe(path.join(repo, "HOLDOUT.md"));
    const readDirs = buildReadDirs(req.ctx, req.workspace!, { excludeHoldoutScope: true }) ?? [];
    // The holdout-bearing repo root is NOT granted; only the role-input dirs come back; never the server root.
    expect(readDirs).not.toContain(repo);
    expect(readDirs.every((d) => !d.startsWith(serverRoot))).toBe(true);
    expect(readDirs).toContain(path.join(repo, ".sparra", "contracts"));
    const deny = makeHoldoutReadDecider(req.ctx, req.workspace!, req.holdoutPath);
    expect(deny("Read", { file_path: path.join(repo, "HOLDOUT.md") })).toBeTruthy();
    expect(deny("Read", { file_path: path.join(repo, ".sparra", "verdicts", "v.md") })).toBeTruthy();
    expect(deny("Read", { file_path: path.join(sub, "a.ts") })).toBeNull();
  });
});

describe("handleRemoveUnitWorktree — optional workspace with the same resolution", () => {
  function removeSpies() {
    const calls = { loadCtx: [] as string[], remove: [] as { root: string; name: string; force?: boolean }[] };
    return {
      calls,
      deps: {
        loadCtx: async (root: string) => {
          calls.loadCtx.push(root);
          return { root } as unknown as Ctx;
        },
        remove: async (ctx: Ctx, name: string, opts: { force?: boolean } = {}) => {
          calls.remove.push({ root: ctx.root, name, force: opts.force });
          return { ok: true, message: "removed" };
        },
      },
    };
  }

  it("with a workspace → the workspace's project root is loaded and disposed from (never the server root)", GIT_IT, async () => {
    const repo = makeRepo();
    const { calls, deps } = removeSpies();
    const res = await handleRemoveUnitWorktree(serverRoot, { name: "u1", workspace: path.join(repo, "src") }, deps);
    expect(res.isError).toBe(false);
    expect(calls.loadCtx).toEqual([repo]);
    expect(calls.remove).toEqual([{ root: repo, name: "u1", force: undefined }]);
  });

  it("a linked-worktree workspace → the MAIN repo (which owns the unit-worktree registry)", GIT_IT, async () => {
    const repo = makeRepo();
    const wt = path.join(tmp, "Vellum-unit-u2");
    g(repo, ["worktree", "add", "-q", "-b", "sparra/u2", wt]);
    const { calls, deps } = removeSpies();
    await handleRemoveUnitWorktree(serverRoot, { name: "u2", workspace: wt, force: true }, deps);
    expect(calls.loadCtx.map(real)).toEqual([real(repo)]);
    expect(calls.remove[0]!.force).toBe(true);
  });

  it("without a workspace → the server root (unchanged)", async () => {
    const { calls, deps } = removeSpies();
    await handleRemoveUnitWorktree(serverRoot, { name: "u1" }, deps);
    expect(calls.loadCtx).toEqual([serverRoot]);
    expect(calls.remove).toEqual([{ root: serverRoot, name: "u1", force: undefined }]);
  });

  it.each([
    ["missing", /does not exist/, (t: string) => path.join(t, "gone")],
    ["regular file", /not a directory/, (t: string) => {
      const f = path.join(t, "plain-file");
      fs.writeFileSync(f, "x");
      return f;
    }],
  ])("a %s workspace fails before ctx load/probe and before any removal, naming the absolute path", async (_label, why, mk) => {
    const ws = mk(tmp);
    const { calls, deps } = removeSpies();
    const res = await handleRemoveUnitWorktree(serverRoot, { name: "u1", workspace: ws }, deps);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain(ws);
    expect(res.content[0]!.text).toMatch(why);
    expect(calls.loadCtx).toEqual([]);
    expect(calls.remove).toEqual([]);
  });
});
