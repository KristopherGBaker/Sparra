import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runRole, type RoleRunRequest } from "../src/build/roleRun.ts";
import { evaluateItem } from "../src/build/evaluate.ts";
import {
  expandGuardPath,
  GUARD_MAX_DEPTH,
  GUARD_MAX_ENTRIES,
  resolveGuardPaths,
  snapshotGuardPath,
  startGuardWatch,
  type GuardFs,
} from "../src/build/guardPaths.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import type { RunResult, RunSessionParams } from "../src/sdk/session.ts";
import type { EvidenceDeps } from "../src/build/evidence.ts";
import type { IntegrityDeps } from "../src/build/integrity.ts";
import { cleanupOwnedScratchSync, SCRATCH_DIR_ENV } from "../src/util/scratch.ts";
import { NO_TREE } from "./helpers/evidenceRepo.ts";

let base: string;
let prevTmp: string | undefined;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-guard-")));
  prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = base;
});
afterEach(() => {
  cleanupOwnedScratchSync();
  if (prevTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = prevTmp;
  fs.rmSync(base, { recursive: true, force: true });
});

const CONTRACT = "## Item\nx\n\n## I will verify by\n- `npm test`\n\n## Assertions\n1. y\n";
const FAIL_JSON =
  '```json\n{"assertions":[{"id":1,"pass":false,"evidence":"no"}],' +
  '"scores":{"design":40,"originality":40,"craft":40,"functionality":40},"verdict":"fail","blocking":["b"],"notes":"n"}\n```';
const clean: IntegrityDeps = { listArtifactFiles: () => [], readFile: () => null, writeFile: () => {}, removeFile: () => {} };

async function makeCtx(): Promise<Ctx> {
  const dir = fs.mkdtempSync(path.join(base, "proj-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  return { root: dir, paths, config: defaultConfig(), store: StateStore.create(paths, "greenfield") };
}

function result(): RunResult {
  return { ok: true, subtype: "success", resultText: FAIL_JSON, sessionId: "s", costUsd: 0, tokens: 1, numTurns: 1, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "" };
}

function gateDeps(onGate: () => void = () => {}): Partial<EvidenceDeps> {
  return {
    runCommandFn: async (_w, command) => {
      onGate();
      return { ran: true, command, exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    },
    headFn: () => "abc",
    dirtyFn: () => false,
    nowFn: () => 0,
    treeFn: NO_TREE,
  };
}

async function grade(ctx: Ctx, over: Partial<RoleRunRequest>) {
  const res = await runRole({ ctx, roleKind: "evaluator", contract: CONTRACT, harnessEvidence: true, integrityDeps: clean, backend: "codex", runSessionFn: async () => result(), harnessEvidenceDeps: gateDeps(), ...over });
  const verdictFile = res.verdictPath ? fs.readFileSync(res.verdictPath, "utf8") : "";
  return { res, verdictFile };
}

function guardedDir(): { dir: string; files: string[] } {
  const dir = path.join(base, "fake-home", ".claude");
  fs.mkdirSync(path.join(dir, "skills", "old"), { recursive: true });
  fs.writeFileSync(path.join(dir, "settings.json"), "{}\n");
  fs.writeFileSync(path.join(dir, "skills", "old", "SKILL.md"), "secret body text\n");
  return { dir, files: ["settings.json", "skills/old/SKILL.md"] };
}

describe("guardPaths — changes during gates and the session are reported, never acted on", () => {
  it("a gate creating skills/new-skill/ is named; verdict + failReason unchanged; nothing removed", async () => {
    const ctx = await makeCtx();
    const g = guardedDir();
    const baseline = await grade(ctx, {});
    const { res, verdictFile } = await grade(ctx, {
      guardPaths: [g.dir],
      harnessEvidenceDeps: gateDeps(() => fs.mkdirSync(path.join(g.dir, "skills", "new-skill"), { recursive: true })),
    });
    expect(res.guardedPathChanges).toEqual([
      { path: g.dir, change: "entries-changed", paths: [path.join(g.dir, "skills", "new-skill")] },
    ]);
    expect(res.verdict!.verdict).toBe(baseline.res.verdict!.verdict);
    expect(res.verdict!.failReason).toBe(baseline.res.verdict!.failReason);
    expect(verdictFile).toContain("## Guarded paths changed");
    expect(verdictFile).toContain(`\`${path.join(g.dir, "skills", "new-skill")}\``);
    expect(verdictFile).not.toContain("secret body text");
    for (const f of g.files) expect(fs.existsSync(path.join(g.dir, f))).toBe(true);
    expect(baseline.verdictFile).not.toContain("## Guarded paths changed");
  });

  it("a session modifying a file's size/mtime under it → modified", async () => {
    const ctx = await makeCtx();
    const g = guardedDir();
    const { res, verdictFile } = await grade(ctx, {
      guardPaths: [g.dir],
      runSessionFn: async () => {
        fs.appendFileSync(path.join(g.dir, "settings.json"), "more\n");
        return result();
      },
    });
    expect(res.guardedPathChanges).toEqual([{ path: g.dir, change: "modified", paths: [path.join(g.dir, "settings.json")] }]);
    expect(verdictFile).toMatch(/## Guarded paths changed[\s\S]*— modified/);
  });

  it("a change made during the verdict re-ask after a cap is reported too", async () => {
    const ctx = await makeCtx();
    const g = guardedDir();
    let calls = 0;
    const { res, verdictFile } = await grade(ctx, {
      guardPaths: [g.dir],
      runSessionFn: async () => {
        if (++calls === 1) return { ...result(), resultText: "still checking", ok: false, hitMaxTurns: true };
        fs.appendFileSync(path.join(g.dir, "settings.json"), "more\n");
        return result();
      },
    });
    expect(calls).toBe(2);
    expect(res.guardedPathChanges).toEqual([{ path: g.dir, change: "modified", paths: [path.join(g.dir, "settings.json")] }]);
    expect(verdictFile).toContain("## Guarded paths changed");
  });

  it("created / removed / a single guarded FILE resized; an untouched dir reports nothing", async () => {
    const ctx = await makeCtx();
    const g = guardedDir();
    const later = path.join(base, "later");
    const gone = path.join(base, "gone");
    fs.mkdirSync(gone);
    const file = path.join(base, "single.txt");
    fs.writeFileSync(file, "a");
    const { res } = await grade(ctx, {
      guardPaths: [later, gone, file],
      runSessionFn: async () => {
        fs.mkdirSync(later);
        fs.rmdirSync(gone);
        fs.writeFileSync(file, "abc");
        return result();
      },
    });
    expect(res.guardedPathChanges!.map((c) => [c.path, c.change])).toEqual([
      [later, "created"],
      [gone, "removed"],
      [file, "modified"],
    ]);
    const untouched = await grade(ctx, { guardPaths: [g.dir] });
    expect(untouched.res.guardedPathChanges).toBeUndefined();
    expect(untouched.verdictFile).not.toContain("## Guarded paths changed");
  });

  it("~/x expands to the REAL home even with scratchHome on; config + per-run lists are unioned once each", async () => {
    const realHome = path.join(base, "real-home");
    expect(expandGuardPath("~/x", realHome)).toBe(path.join(realHome, "x"));
    const cfg = defaultConfig();
    cfg.evaluator.guardPaths = ["/b", "/c"];
    expect(resolveGuardPaths(cfg, ["/a", "/b"], realHome)).toEqual(["/a", "/b", "/c"]);
    const ctx = await makeCtx();
    const watched = path.join(realHome, "x");
    let scratchHome = "";
    const { res } = await grade(ctx, {
      scratchHome: true,
      guardHome: realHome,
      guardPaths: ["~/x"],
      runSessionFn: async (p: RunSessionParams) => {
        scratchHome = p.env!.HOME!;
        fs.mkdirSync(watched, { recursive: true });
        return result();
      },
    });
    expect(scratchHome.startsWith(path.join(base, "sprj-"))).toBe(true);
    expect(res.guardedPathChanges).toEqual([{ path: watched, change: "created" }]);
  });
});

describe("guardPaths — limits", () => {
  it("a symlink to an outside dir: outside changes not reported, replacing the link is", () => {
    const g = guardedDir();
    const outside = path.join(base, "outside");
    const other = path.join(base, "other");
    fs.mkdirSync(outside);
    fs.mkdirSync(other);
    fs.symlinkSync(outside, path.join(g.dir, "link"));
    const w1 = startGuardWatch([g.dir]);
    fs.writeFileSync(path.join(outside, "new.txt"), "x");
    expect(w1.finish()).toEqual([]);
    const w2 = startGuardWatch([g.dir]);
    fs.unlinkSync(path.join(g.dir, "link"));
    fs.symlinkSync(other, path.join(g.dir, "link"));
    expect(w2.finish()).toEqual([{ path: g.dir, change: "modified", paths: [path.join(g.dir, "link")] }]);
  });

  it("a tree deeper and wider than the bounds completes and is marked truncated", () => {
    const deep = path.join(base, "deep");
    let d = deep;
    for (let i = 0; i < GUARD_MAX_DEPTH + 3; i++) d = path.join(d, `l${i}`);
    fs.mkdirSync(d, { recursive: true });
    expect(snapshotGuardPath(deep).truncated).toBe(true);
    const wide = path.join(base, "wide");
    fs.mkdirSync(wide);
    for (let i = 0; i < GUARD_MAX_ENTRIES + 5; i++) fs.writeFileSync(path.join(wide, `f${i}`), "");
    const snap = snapshotGuardPath(wide);
    expect(snap.truncated).toBe(true);
    expect(snap.entries.size).toBeLessThanOrEqual(GUARD_MAX_ENTRIES);
  });

  it("reads no contents: a seam whose readFile/open throw still snapshots", () => {
    const g = guardedDir();
    const throwing = () => {
      throw new Error("contents must not be read");
    };
    const fsx: GuardFs = {
      lstat: (p) => fs.lstatSync(p),
      readdir: (p) => fs.readdirSync(p),
      readlink: (p) => fs.readlinkSync(p),
      readFile: throwing,
      open: throwing,
    };
    const snap = snapshotGuardPath(g.dir, fsx);
    expect(snap.exists).toBe(true);
    expect([...snap.entries.keys()]).toContain(path.join("skills", "old", "SKILL.md"));
  });
});

describe("the sparra build evaluator — config scratchHome + guardPaths", () => {
  const ITEM = { id: "item-001", title: "t", summary: "", dependsOn: [], rationale: "" };
  for (const backend of ["codex", "claude"] as const) {
    it(`${backend}: session/gates/exercise env carry the scratch home; a gate's change lands in the verdict file`, async () => {
      const ctx = await makeCtx();
      const g = guardedDir();
      ctx.config.evaluator.scratchHome = true;
      ctx.config.evaluator.guardPaths = [g.dir];
      const gateEnvs: Record<string, string>[] = [];
      let sessionEnv: Record<string, string> = {};
      let exerciseEnv: Record<string, string> | undefined;
      const out = await evaluateItem({
        ctx,
        item: ITEM,
        contractText: CONTRACT,
        workspaceDir: ctx.root,
        round: 1,
        runId: "r1",
        traceDir: path.join(ctx.root, "trace"),
        traceSeq: 1,
        role: { ...ctx.config.roles.evaluator, backend },
        integrityDeps: clean,
        harnessEvidence: true,
        harnessEvidenceDeps: {
          ...gateDeps(() => fs.mkdirSync(path.join(g.dir, "skills", "from-gate"))),
          runCommandFn: async (_w, command, opts) => {
            gateEnvs.push(opts.env!);
            fs.mkdirSync(path.join(g.dir, "skills", "from-gate"), { recursive: true });
            return { ran: true, command, exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
          },
        },
        buildExerciserFn: (_c, _w, opts) => {
          exerciseEnv = opts?.envFn?.();
          return { mcpServers: {}, allowedTools: [], guidance: "", exerciseStatus: () => "none" } as never;
        },
        runSessionFn: async (p) => {
          sessionEnv = p.env as Record<string, string>;
          return result();
        },
      });
      const scratch = sessionEnv[SCRATCH_DIR_ENV]!;
      const home = path.join(scratch, "tmp", "home");
      expect(gateEnvs[0]!.HOME).toBe(home);
      expect(exerciseEnv!.HOME).toBe(home);
      expect(sessionEnv.HOME).toBe(backend === "codex" ? home : process.env.HOME);
      const verdictFile = fs.readFileSync(ctx.paths.verdictFile(ITEM.id, 1, "r1"), "utf8");
      expect(verdictFile).toContain("## Guarded paths changed");
      expect(verdictFile).toContain(path.join(g.dir, "skills", "from-gate"));
      if (backend === "claude") expect(verdictFile).toContain("only the commands Sparra runs were isolated");
      expect(out.verdict.verdict).toBe("fail");
    });
  }
});
