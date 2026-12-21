import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The `sparra-loop-discipline` mod's live-run git guard decides per TREE: which tree a git line
 * touches (`commandTreeOf`), which tree a live run writes (`writeTreeOf`), the path-boundary match
 * between them (`inTree`), and whether `state.json` says a build is running (`liveBuildFromState`).
 * The mod's own hook suite runs under `make mods-check` (needs the claude CLI); these pure helpers
 * also run here, under vitest, so a judge sandbox can grade them.
 */

// A non-literal specifier keeps tsc from type-checking the mod (its types need the claude-code host).
const MOD = path.join(process.cwd(), "mods", "sparra-loop-discipline", "hooks", "register.ts");

type RunArgs = { roleKind?: string; unitWorktree?: string; worktree?: boolean; workspace?: string };
interface Mod {
  commandTreeOf(cmd: string, cwd: string): string;
  inTree(target: string, tree: string): boolean;
  writeTreeOf(run: RunArgs, root: string): string | null;
  liveBuildFromState(state: unknown, mtimeMs: number, nowMs: number): boolean;
  launchRunOf(description: string, prompt: string): RunArgs;
  unitOfTree(target: string, root: string): string | undefined;
  judgeGit(cmd: string, live: boolean | ((target: string | undefined) => string[]), inWorktree: boolean, cwd?: string): { kind: string; target?: string };
}
const load = async () => (await import(MOD)) as Mod;
const ROOT = "/p/App";

describe("discipline git guard — pure tree helpers", () => {
  it("writeTreeOf: a worktree judge writes nothing shared; a unit generator its unit tree; others root", async () => {
    const { writeTreeOf } = await load();
    expect(writeTreeOf({ roleKind: "evaluator", worktree: true }, ROOT)).toBeNull();
    expect(writeTreeOf({ roleKind: "generator", unitWorktree: "qs" }, ROOT)).toBe("/p/App-unit-qs");
    expect(writeTreeOf({ roleKind: "evaluator" }, ROOT)).toBe("/p/App");
    expect(writeTreeOf({ roleKind: "generator" }, ROOT)).toBe("/p/App");
    expect(writeTreeOf({ roleKind: "evaluator", workspace: "../App-unit-u" }, ROOT)).toBe("/p/App-unit-u");
    expect(writeTreeOf({ roleKind: "generator", workspace: "/w/x/" }, ROOT)).toBe("/w/x");
    expect(writeTreeOf({}, ROOT)).toBe("/p/App");
    // `unitWorktree: true` names no unit — conservative: root.
    expect(writeTreeOf({ roleKind: "generator", unitWorktree: "true" }, ROOT)).toBe("/p/App");
  });

  it("commandTreeOf: cwd, a running cd, -C, and the mutating segment's target", async () => {
    const { commandTreeOf } = await load();
    expect(commandTreeOf("git checkout -- a.txt", "/p/App-unit-qs")).toBe("/p/App-unit-qs");
    expect(commandTreeOf("cd ../App-unit-mcp && git reset --hard", "/p/App")).toBe("/p/App-unit-mcp");
    expect(commandTreeOf("git -C /p/App-unit-x clean -fd", "/p/App")).toBe("/p/App-unit-x");
    expect(commandTreeOf("git -C /p/App-unit-o status && git -C /p/App-unit-qs reset --hard", "/p/App")).toBe("/p/App-unit-qs");
    expect(commandTreeOf('cd "/p/App-unit-qs/" && git status', "/p/App")).toBe("/p/App-unit-qs");
    expect(commandTreeOf("cd ./Sources/.. && git -C ../App-unit-a/./b/.. reset --hard", "/p/App")).toBe("/p/App-unit-a");
    expect(commandTreeOf("cd ~/x && git reset --hard", "/p/App")).toBe("?");
    expect(commandTreeOf("cd /p/App-unit-z", "/p/App")).toBe("/p/App-unit-z");
  });

  it("inTree is a path-boundary match, never a bare prefix", async () => {
    const { inTree } = await load();
    expect(inTree("/p/App-unit-qs/Sources", "/p/App-unit-qs")).toBe(true);
    expect(inTree("/p/App-unit-qs", "/p/App-unit-qs/")).toBe(true);
    expect(inTree("/p/App-unit-qs-2", "/p/App-unit-qs")).toBe(false);
    expect(inTree("/p/App-unit-qs", "/p/App")).toBe(false);
    expect(inTree("/p/App/../App-unit-qs", "/p/App")).toBe(false);
  });

  it("liveBuildFromState: a fresh mtime AND build.activeBuild", async () => {
    const { liveBuildFromState } = await load();
    const n = 1e9;
    const active = { build: { activeBuild: { pid: 42, startedAt: "2026-12-21T00:00:00Z" } } };
    expect(liveBuildFromState({ build: {} }, n - 1000, n)).toBe(false);
    expect(liveBuildFromState(active, n - 1000, n)).toBe(true);
    expect(liveBuildFromState(active, n - 300000, n)).toBe(false);
    expect(liveBuildFromState(null, n - 1000, n)).toBe(false);
  });

  it("launchRunOf reads a launch prompt's role kind, unit worktree, worktree flag and workspace", async () => {
    const { launchRunOf } = await load();
    expect(launchRunOf("mcp-document evaluator", 'run_role { roleKind: "evaluator", worktree: true, contractPath: ".sparra/contracts/mcp-document.md" }')).toEqual({
      roleKind: "evaluator",
      unitWorktree: undefined,
      worktree: true,
      workspace: undefined,
    });
    const gen = launchRunOf("quoted-styles gen", "run_role generator, unitWorktree: quoted-styles (grade the evaluator notes)");
    expect([gen.roleKind, gen.unitWorktree, gen.worktree]).toEqual(["generator", "quoted-styles", undefined]);
    // `unitWorktree: true` is not the judge's `worktree: true`.
    expect(launchRunOf("x", "unitWorktree: true").worktree).toBeUndefined();
    expect(launchRunOf("x", "sparra role run evaluator --workspace /p/App-unit-u --json").workspace).toBe("/p/App-unit-u");
  });

  it("unitOfTree names the unit whose worktree holds a target", async () => {
    const { unitOfTree } = await load();
    expect(unitOfTree("/p/App-unit-qs/Sources", ROOT)).toBe("qs");
    expect(unitOfTree("/p/App-unit-qs-2", ROOT)).toBe("qs-2");
    expect(unitOfTree("/p/App", ROOT)).toBeUndefined();
    expect(unitOfTree("/p/Other-unit-qs", ROOT)).toBeUndefined();
  });

  it("judgeGit judges each git segment's own target", async () => {
    const { judgeGit } = await load();
    const at = (t: string | undefined) => (t === undefined || t === "/p/App-unit-qs" || t.startsWith("/p/App-unit-qs/") ? ["g1"] : []);
    expect(judgeGit("git checkout -- golden.txt", at, true, "/p/App-unit-qs").kind).toBe("deny");
    expect(judgeGit("git checkout -- golden.txt", at, true, "/p/App-unit-other").kind).toBe("ok");
    expect(judgeGit("git -C /p/App-unit-other reset --hard && git -C /p/App-unit-qs reset --hard", at, false, "/p/App").kind).toBe("deny");
    // a commit warn earlier on the line does not hide a later discard
    expect(judgeGit("git -C /p/App-unit-qs commit -m x && git -C /p/App-unit-qs reset --hard", at, false, "/p/App").kind).toBe("deny");
    // global options before the subcommand do not hide it
    expect(judgeGit("git -c core.x=y -C /p/App-unit-qs reset --hard", at, false, "/p/App").kind).toBe("deny");
    expect(judgeGit("(cd /p/App-unit-qs && git reset --hard)", at, false, "/p/App").kind).toBe("deny");
    // an unresolvable target is held by every live writer
    expect(judgeGit("cd $WT && git reset --hard", at, false, "/p/App").kind).toBe("deny");
    expect(judgeGit("git -C /p/App-unit-qs commit -m wip", at, false, "/p/App").kind).toBe("warn");
    expect(judgeGit("git -C /p/App-unit-o commit -m wip", at, false, "/p/App").kind).toBe("ok");
  });
});
