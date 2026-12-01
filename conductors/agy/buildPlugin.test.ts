import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  AGY_BUNDLED_SKILLS,
  AGY_EAGER_RUN_ROLE_TOOL,
  AGY_MCP_SERVER_KEY,
  AGY_PLUGIN_NAME,
  AGY_SCOPED_MCP_SERVER_NAME,
  buildAgyPlugin,
  buildAgyRoleAgent,
  readMarketplaceMeta,
} from "./buildPlugin.ts";

const repoRoot = process.cwd();
const tempDirs: string[] = [];

function mkTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-agy-plugin-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("conductors/agy buildAgyPlugin (generator & drift pins)", () => {
  it("generates a complete agy plugin synced with the Claude Code plugin, skills, and sparra-role", () => {
    const outDir = path.join(mkTempDir(), "sparra");
    const res = buildAgyPlugin(repoRoot, outDir);

    // 1. plugin.json synced with .claude-plugin/marketplace.json
    const meta = readMarketplaceMeta(repoRoot);
    const pluginJson = JSON.parse(fs.readFileSync(path.join(outDir, "plugin.json"), "utf8")) as {
      name: string;
      version: string;
      description: string;
    };
    expect(pluginJson.name).toBe(AGY_PLUGIN_NAME);
    expect(pluginJson.version).toBe(meta.version);
    expect(pluginJson.description).toBe(meta.description);
    expect(res.version).toBe(meta.version);

    // 2. mcp_config.json disables agy's 180s timeout and uses the workspace-root launcher
    const mcpJson = JSON.parse(fs.readFileSync(path.join(outDir, "mcp_config.json"), "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[]; timeoutSeconds: number }>;
    };
    const sparraRun = mcpJson.mcpServers[AGY_MCP_SERVER_KEY];
    expect(sparraRun).toBeDefined();
    expect(sparraRun!.timeoutSeconds).toBe(-1);
    expect(sparraRun!.command).toBe("node");
    expect(sparraRun!.args).toEqual(["./hooks/sparra-run-launcher.mjs"]);
    expect(fs.existsSync(path.join(outDir, "hooks", "sparra-run-launcher.mjs"))).toBe(true);

    // 3. hooks.json wires guard.mjs on both PreToolUse and PostToolUse incl. lazy + eager MCP names
    const hooksJson = JSON.parse(fs.readFileSync(path.join(outDir, "hooks.json"), "utf8")) as {
      "sparra-guard": {
        PreToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }>;
        PostToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }>;
      };
    };
    const pre = hooksJson["sparra-guard"].PreToolUse[0]!;
    expect(pre.matcher).toContain("read_file");
    expect(pre.matcher).toContain("run_command");
    expect(pre.matcher).toContain("call_mcp_tool");
    expect(pre.matcher).toContain("mcp_.*");
    expect(pre.hooks[0]!.command).toBe("node ./hooks/guard.mjs");
    expect(hooksJson["sparra-guard"].PostToolUse[0]!.matcher).toContain("call_mcp_tool");
    expect(fs.existsSync(path.join(outDir, "hooks", "guard.mjs"))).toBe(true);

    // 4. agents/sparra-role.md has valid agy YAML frontmatter and shares holdout + summary sections verbatim
    const claudeAgent = fs.readFileSync(path.join(repoRoot, "agents", "sparra-role.md"), "utf8");
    const agyAgent = fs.readFileSync(path.join(outDir, "agents", "sparra-role.md"), "utf8");
    const fm = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(agyAgent);
    expect(fm).not.toBeNull();
    const parsedFm = parseYaml(fm![1]!) as {
      name: string;
      description: string;
      subagent: boolean;
      tools: string[];
      mcpServers: Array<{ name: string; tools: Record<string, { eager: boolean }> }>;
    };
    expect(parsedFm.name).toBe("sparra-role");
    expect(parsedFm.subagent).toBe(true);
    expect(parsedFm.tools).toEqual(["read_file"]);
    expect(parsedFm.mcpServers).toEqual([
      {
        name: AGY_SCOPED_MCP_SERVER_NAME,
        tools: { run_role: { eager: true } },
      },
    ]);
    expect(fm![2]).toContain(AGY_EAGER_RUN_ROLE_TOOL);
    expect(fm![2]).not.toContain("mcp__sparra-run__run_role");

    // Verbatim drift pin against canonical agents/sparra-role.md
    const holdoutTail = claudeAgent.slice(claudeAgent.indexOf("## Holdout discipline")).trimEnd();
    expect(agyAgent).toContain(holdoutTail);

    // 5. Skills are byte-identical real copies (no symlinks — agy plugin install rejects external symlinks)
    for (const skill of AGY_BUNDLED_SKILLS) {
      const srcSkill = path.join(repoRoot, "skills", skill, "SKILL.md");
      const dstSkill = path.join(outDir, "skills", skill, "SKILL.md");
      expect(fs.lstatSync(path.join(outDir, "skills", skill)).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(dstSkill, "utf8")).toBe(fs.readFileSync(srcSkill, "utf8"));
    }
    expect(
      fs.readFileSync(path.join(outDir, "skills", "sparra-loop", "references", "agy.md"), "utf8")
    ).toBe(fs.readFileSync(path.join(repoRoot, "skills", "sparra-loop", "references", "agy.md"), "utf8"));
  });

  it("rejects malformed agents/sparra-role.md inputs loudly", () => {
    expect(() => buildAgyRoleAgent("no frontmatter")).toThrow(/frontmatter/);
    expect(() => buildAgyRoleAgent("---\nname: sparra-role\ndescription: x\n---\nmissing section\n")).toThrow(
      /Holdout discipline/
    );
  });
});
