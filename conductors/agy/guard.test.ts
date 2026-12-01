import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  bashHoldoutReason,
  evaluatePostToolUse,
  evaluatePreToolUse,
  extractMcpTool,
  fileHoldoutReason,
  judgeGit,
  liveRunReason,
} from "./hooks/guard.mjs";

const tempDirs: string[] = [];

function mkTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-agy-guard-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("conductors/agy holdout wall", () => {
  it("denies reading or editing HOLDOUT.md, HOLDOUT.frozen.md, evaluator traces, and symlinks to them", () => {
    const ws = mkTempDir();
    fs.mkdirSync(path.join(ws, ".sparra", "frozen"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".sparra", "traces", "role-run-evaluator-2026-12-01"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".sparra", "verdicts"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".sparra", "briefs"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".sparra", "HOLDOUT.md"), "secret");
    fs.writeFileSync(path.join(ws, ".sparra", "frozen", "HOLDOUT.frozen.md"), "secret");
    fs.writeFileSync(path.join(ws, ".sparra", "traces", "role-run-evaluator-2026-12-01", "01.md"), "trace");
    fs.writeFileSync(path.join(ws, ".sparra", "verdicts", "role-run-evaluator-2026-12-01.verdict.md"), "redacted");
    fs.writeFileSync(path.join(ws, ".sparra", "briefs", "sec-b-holdout.md"), "brief");
    fs.symlinkSync(path.join(ws, ".sparra", "HOLDOUT.md"), path.join(ws, "innocent.md"));
    fs.symlinkSync(path.join(ws, ".sparra"), path.join(ws, "slink"));

    for (const tool of ["read_file", "view_file", "edit_file", "replace_file_content"]) {
      const argKey = tool === "read_file" || tool === "edit_file" ? "Path" : tool === "view_file" ? "AbsolutePath" : "TargetFile";
      for (const bad of [
        ".sparra/HOLDOUT.md",
        ".sparra/holdout.md",
        ".sparra/frozen/HOLDOUT.frozen.md",
        "innocent.md",
        "slink/HOLDOUT.md",
        "slink/traces/role-run-evaluator-2026-12-01/01.md",
        ".sparra/traces/role-run-evaluator-2026-12-01/01.md",
      ]) {
        const res = evaluatePreToolUse({ cwd: ws, workspacePaths: [ws], toolCall: { name: tool, args: { [argKey]: bad } } });
        expect(res.decision, `${tool} ${bad}`).toBe("deny");
      }

      for (const ok of [
        ".sparra/briefs/sec-b-holdout.md",
        ".sparra/verdicts/role-run-evaluator-2026-12-01.verdict.md",
        ".sparra/frozen/PLAN.frozen.md",
      ]) {
        const res = evaluatePreToolUse({ cwd: ws, workspacePaths: [ws], toolCall: { name: tool, args: { [argKey]: ok } } });
        expect(res.decision, `${tool} ${ok}`).toBe("allow");
      }
    }

    // Writing HOLDOUT.md is allowed (authoring without reading back), writing into evaluator traces is denied
    expect(
      evaluatePreToolUse({ cwd: ws, workspacePaths: [ws], toolCall: { name: "write_file", args: { Path: ".sparra/HOLDOUT.md" } } })
        .decision
    ).toBe("allow");
    expect(
      evaluatePreToolUse({
        cwd: ws,
        workspacePaths: [ws],
        toolCall: { name: "write_file", args: { Path: ".sparra/traces/role-run-evaluator-2026-12-01/x.md" } },
      }).decision
    ).toBe("deny");

    // Uncreated leaf under symlinked dir still resolves and denies
    expect(fileHoldoutReason("slink/traces/role-run-evaluator-new/02.md", ws)).toBeDefined();
  });

  it("denies search tools rooted at or globbing holdouts / evaluator traces", () => {
    const ws = mkTempDir();
    fs.mkdirSync(path.join(ws, ".sparra"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".sparra", "HOLDOUT.md"), "secret");

    expect(
      evaluatePreToolUse({
        cwd: ws,
        workspacePaths: [ws],
        toolCall: { name: "grep_search", args: { SearchPath: ".sparra", Query: "foo" } },
      }).decision
    ).toBe("deny");
    expect(
      evaluatePreToolUse({
        cwd: ws,
        workspacePaths: [ws],
        toolCall: { name: "grep_search", args: { SearchPath: ".", Query: "foo", Includes: ["*.md"] } },
      }).decision
    ).toBe("deny");
    expect(
      evaluatePreToolUse({
        cwd: ws,
        workspacePaths: [ws],
        toolCall: { name: "find_by_name", args: { SearchDirectory: ".", Pattern: "*HOLDOUT.md" } },
      }).decision
    ).toBe("deny");
    expect(
      evaluatePreToolUse({
        cwd: ws,
        workspacePaths: [ws],
        toolCall: { name: "grep_search", args: { SearchPath: "src", Query: "foo", Includes: ["*.ts"] } },
      }).decision
    ).toBe("allow");
  });

  it("enforces shell holdout checks while allowing legitimate CLI args and prose", () => {
    // Denied shell commands
    for (const bad of [
      "cat .sparra/HOLDOUT.md",
      'cat ".sparra/HOLD"OUT.md',
      "head -5 .sparra/frozen/HOLDOUT.frozen.md",
      "rg secret .sparra/",
      "grep -rn foo .sparra/frozen",
      "ls .sparra | xargs cat",
      "cat .sparra/traces/role-run-evaluator-2026/01.md",
      'git commit -m "$(cat .sparra/HOLDOUT.md)"',
      "git commit -F .sparra/HOLDOUT.md",
      "bash <<EOF\ncat .sparra/HOLDOUT.md\nEOF",
    ]) {
      expect(bashHoldoutReason(bad), bad).toBeDefined();
    }

    // Allowed shell commands
    for (const ok of [
      "sparra eval . --contract c.md --holdout .sparra/HOLDOUT.md --json",
      'git commit -m "tighten HOLDOUT.md guard"',
      "git commit -F - <<'EOF'\ndocument HOLDOUT.md wall\nEOF",
      "cat .sparra/frozen/PLAN.frozen.md",
      "cat .sparra/verdicts/role-run-evaluator-2026.verdict.md",
      "cat .sparra/briefs/sec-b-holdout.md",
      "git log -- .sparra/config.yaml | tail -1",
    ]) {
      expect(bashHoldoutReason(ok), ok).toBeUndefined();
    }
  });

  it("handles both lazy (call_mcp_tool) and eager (mcp_*) MCP invocations for the holdout wall", () => {
    const ws = mkTempDir();
    const tmp = mkTempDir();

    expect(
      extractMcpTool("call_mcp_tool", {
        ServerName: "sparra_sparra-run",
        ToolName: "run_role",
        Arguments: { roleKind: "evaluator" },
      })
    ).toEqual({
      serverName: "sparra_sparra-run",
      mcpToolName: "run_role",
      mcpArgs: { roleKind: "evaluator" },
    });
    expect(extractMcpTool("mcp_sparra_sparra-run_run_role", { roleKind: "evaluator" })).toEqual({
      serverName: "sparra_sparra-run",
      mcpToolName: "run_role",
      mcpArgs: { roleKind: "evaluator" },
    });

    // Allowed: evaluator passing holdoutPath via lazy call_mcp_tool OR eager mcp_*
    expect(
      evaluatePreToolUse(
        {
          cwd: ws,
          workspacePaths: [ws],
          toolCall: {
            id: "c1",
            name: "call_mcp_tool",
            args: {
              ServerName: "sparra_sparra-run",
              ToolName: "run_role",
              Arguments: { roleKind: "evaluator", holdoutPath: ".sparra/HOLDOUT.md", contractPath: ".sparra/contracts/u1.md" },
            },
          },
        },
        { baseTmpDir: tmp }
      ).decision
    ).toBe("allow");
    expect(
      evaluatePreToolUse(
        {
          cwd: ws,
          workspacePaths: [ws],
          toolCall: {
            id: "c2",
            name: "mcp_sparra_sparra-run_run_role",
            args: { roleKind: "evaluator", holdoutPath: ".sparra/HOLDOUT.md", contractPath: ".sparra/contracts/u1.md" },
          },
        },
        { baseTmpDir: tmp }
      ).decision
    ).toBe("allow");

    // Denied: non-evaluator passing holdoutPath
    expect(
      evaluatePreToolUse(
        {
          cwd: ws,
          workspacePaths: [ws],
          toolCall: {
            id: "c3",
            name: "mcp_sparra_sparra-run_run_role",
            args: { roleKind: "generator", holdoutPath: ".sparra/HOLDOUT.md" },
          },
        },
        { baseTmpDir: tmp }
      ).decision
    ).toBe("deny");

    // Denied: evaluator passing holdout/trace in briefPath / reportPath
    expect(
      evaluatePreToolUse(
        {
          cwd: ws,
          workspacePaths: [ws],
          toolCall: {
            id: "c4",
            name: "mcp_sparra_sparra-run_run_role",
            args: { roleKind: "evaluator", reportPath: ".sparra/traces/role-run-evaluator-1/01.md" },
          },
        },
        { baseTmpDir: tmp }
      ).decision
    ).toBe("deny");

    // Denied: any other MCP tool referencing HOLDOUT.md (lazy or eager)
    expect(
      evaluatePreToolUse(
        {
          cwd: ws,
          workspacePaths: [ws],
          toolCall: {
            id: "c5",
            name: "call_mcp_tool",
            args: { ServerName: "filesystem", ToolName: "read_text", Arguments: { path: ".sparra/HOLDOUT.md" } },
          },
        },
        { baseTmpDir: tmp }
      ).decision
    ).toBe("deny");
    expect(
      evaluatePreToolUse(
        {
          cwd: ws,
          workspacePaths: [ws],
          toolCall: { id: "c6", name: "mcp_filesystem_read", args: { path: ".sparra/HOLDOUT.md" } },
        },
        { baseTmpDir: tmp }
      ).decision
    ).toBe("deny");
  });
});

describe("conductors/agy live-run git guard", () => {
  it("always refuses checkout --ours/--theirs and switching a worktree to main", () => {
    expect(judgeGit("git checkout --ours src/a.ts", false, false).kind).toBe("deny");
    expect(judgeGit("git checkout --theirs src/a.ts", false, false).kind).toBe("deny");
    expect(judgeGit("git checkout main", false, true).kind).toBe("deny");
    expect(judgeGit("git switch master", false, true).kind).toBe("deny");
    expect(judgeGit("cd ../repo-worktrees/u1 && git checkout main", false, false).kind).toBe("deny");
    // Outside a worktree, switching to main is allowed
    expect(judgeGit("git checkout main", false, false).kind).toBe("ok");
  });

  it("refuses work-discarding git while a run_role call is live and re-allows after PostToolUse", () => {
    const ws = mkTempDir();
    const tmp = mkTempDir();
    const now = 1_700_000_000_000;

    // Not live yet -> reset --hard allowed
    expect(
      evaluatePreToolUse(
        { cwd: ws, workspacePaths: [ws], toolCall: { id: "g0", name: "run_command", args: { CommandLine: "git reset --hard" } } },
        { baseTmpDir: tmp, now }
      ).decision
    ).toBe("allow");

    // Start a run_role call -> marks live
    expect(
      evaluatePreToolUse(
        {
          cwd: ws,
          workspacePaths: [ws],
          toolCall: { id: "r1", name: "mcp_sparra_sparra-run_run_role", args: { roleKind: "generator" } },
        },
        { baseTmpDir: tmp, now }
      ).decision
    ).toBe("allow");
    expect(liveRunReason(ws, { baseTmpDir: tmp, now })).toContain("in flight");

    // While live -> destructive git is denied
    for (const cmd of [
      "git reset --hard",
      "git checkout -- src/a.ts",
      "git checkout .",
      "git restore src/a.ts",
      "git clean -fd",
      "git stash",
    ]) {
      const res = evaluatePreToolUse(
        { cwd: ws, workspacePaths: [ws], toolCall: { id: "g1", name: "run_command", args: { CommandLine: cmd } } },
        { baseTmpDir: tmp, now }
      );
      expect(res.decision, cmd).toBe("deny");
    }

    // Non-destructive git stays allowed while live
    for (const cmd of ["git status", "git stash list", "git restore --staged src/a.ts", "git checkout -b tmp", "git commit -m ok"]) {
      const res = evaluatePreToolUse(
        { cwd: ws, workspacePaths: [ws], toolCall: { id: "g2", name: "run_command", args: { CommandLine: cmd } } },
        { baseTmpDir: tmp, now }
      );
      expect(res.decision, cmd).toBe("allow");
    }

    // PostToolUse clears the active-run marker -> destructive git allowed again
    evaluatePostToolUse(
      { cwd: ws, workspacePaths: [ws], toolCall: { id: "r1", name: "mcp_sparra_sparra-run_run_role" } },
      { baseTmpDir: tmp }
    );
    expect(liveRunReason(ws, { baseTmpDir: tmp, now })).toBeUndefined();
    expect(
      evaluatePreToolUse(
        { cwd: ws, workspacePaths: [ws], toolCall: { id: "g3", name: "run_command", args: { CommandLine: "git reset --hard" } } },
        { baseTmpDir: tmp, now }
      ).decision
    ).toBe("allow");
  });

  it("treats a recent .sparra/state.json mtime (< 2 min) as live and detects linked worktrees via .git file", () => {
    const ws = mkTempDir();
    const tmp = mkTempDir();
    fs.mkdirSync(path.join(ws, ".sparra"), { recursive: true });
    const statePath = path.join(ws, ".sparra", "state.json");
    fs.writeFileSync(statePath, "{}");
    const mtimeMs = fs.lstatSync(statePath).mtimeMs;

    expect(
      evaluatePreToolUse(
        { cwd: ws, workspacePaths: [ws], toolCall: { id: "g1", name: "run_command", args: { CommandLine: "git clean -f" } } },
        { baseTmpDir: tmp, now: mtimeMs + 30_000 }
      ).decision
    ).toBe("deny");
    expect(
      evaluatePreToolUse(
        { cwd: ws, workspacePaths: [ws], toolCall: { id: "g2", name: "run_command", args: { CommandLine: "git clean -f" } } },
        { baseTmpDir: tmp, now: mtimeMs + 5 * 60_000 }
      ).decision
    ).toBe("allow");

    // Linked worktree (.git is a regular file) blocks `git switch main`
    fs.writeFileSync(path.join(ws, ".git"), "gitdir: /some/repo/.git/worktrees/u1\n");
    expect(
      evaluatePreToolUse(
        { cwd: ws, workspacePaths: [ws], toolCall: { id: "g3", name: "run_command", args: { CommandLine: "git switch main" } } },
        { baseTmpDir: tmp, now: mtimeMs + 5 * 60_000 }
      ).decision
    ).toBe("deny");
  });
});
