import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

/** Every markdown file under `dir`, recursively. */
function markdownFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return markdownFiles(full);
    return entry.name.endsWith(".md") ? [full] : [];
  });
}

/** Relative link targets in a markdown body: `[text](target)`, minus URLs, anchors and mail links. */
function relativeLinks(markdown: string): string[] {
  return [...markdown.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((m) => m[1]!.split("#")[0]!)
    .filter((target) => target.length > 0 && !/^[a-z][a-z0-9+.-]*:/i.test(target));
}

describe("sparra-loop skill and plugin manifest integrity", () => {
  const root = process.cwd();
  const skillDir = path.join(root, "skills", "sparra-loop");

  it("validates frontmatter, linked references, evals, the manifest, and host isolation", () => {
    const skill = fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8");
    const frontmatter = skill.match(/^---\n([\s\S]*?)\n---\n/);
    expect(frontmatter).not.toBeNull();
    const metadata = parseYaml(frontmatter![1]!) as { name?: unknown; description?: unknown };
    expect(metadata.name).toBe("sparra-loop");
    expect(metadata.description).toEqual(expect.any(String));
    expect((metadata.description as string).trim().length).toBeGreaterThan(0);

    const linkedReferences = [...skill.matchAll(/\]\(references\/(.+?\.md)\)/g)].map((m) => m[1]!);
    const phaseOneReferences = [
      "interactive-build.md", "loop-core.md", "role-result.md", "recovery.md", "scheduling.md", "claude-code.md", "agy.md", "loop-plan.md",
    ];
    for (const file of [...new Set([...linkedReferences, ...phaseOneReferences])]) {
      expect(fs.existsSync(path.join(skillDir, "references", file)), file).toBe(true);
    }
    expect(linkedReferences).toContain("claude-code.md");
    expect(linkedReferences).toContain("agy.md");

    const evals = [
      "config-less-codex-eval.md", "cross-model-and-reverse.md", "collapsed-independence.md",
      "recovery-envelope.md", "holdout-wall.md", "full-engine-step-handoff.md", "claude-regression.md",
    ];
    for (const file of evals) expect(fs.existsSync(path.join(skillDir, "evals", file)), file).toBe(true);

    const claude = JSON.parse(fs.readFileSync(path.join(root, ".claude-plugin", "marketplace.json"), "utf8")) as {
      plugins: Array<{ source: string; skills?: string[]; agents?: string[] }>;
    };
    for (const plugin of claude.plugins) {
      expect(fs.existsSync(path.resolve(root, plugin.source))).toBe(true);
      for (const target of [...(plugin.skills ?? []), ...(plugin.agents ?? [])]) expect(fs.existsSync(path.resolve(root, target))).toBe(true);
    }
    // A Claude Code mod entry (mods/<name>) carries its own manifest and the hooks module it names.
    const mods = claude.plugins.filter(p => p.source.startsWith("./mods/"));
    expect(mods.length).toBeGreaterThan(0);
    for (const mod of mods) {
      const dir = path.resolve(root, mod.source);
      expect(fs.existsSync(path.join(dir, ".claude-plugin", "plugin.json")), mod.source).toBe(true);
      const hooks = JSON.parse(fs.readFileSync(path.join(dir, "hooks", "hooks.json"), "utf8")) as { modules: string[] };
      for (const m of hooks.modules) expect(fs.existsSync(path.resolve(dir, "hooks", m)), `${mod.source} ${m}`).toBe(true);
    }

    // Claude Code and Antigravity (agy) are the two conductor hosts: shared references and SKILL.md
    // stay host-neutral, while host-specific tool names live only in their respective adapters.
    const referencesDir = path.join(skillDir, "references");
    const references = fs.readdirSync(referencesDir).filter((file) => file.endsWith(".md"));
    expect([...references].sort()).toEqual([...phaseOneReferences].sort());
    expect(skill, "SKILL.md stays free of Claude-only tool names").not.toMatch(
      /run_in_background|\bTask\b|\bAgent\b|SendMessage|mcp__sparra-run__run_role/
    );
    expect(skill, "SKILL.md stays free of agy-only tool names").not.toMatch(
      /invoke_subagent|manage_subagents|call_mcp_tool|mcp_sparra_sparra-run_run_role/
    );
    for (const file of references.filter((file) => file !== "claude-code.md")) {
      expect(fs.readFileSync(path.join(referencesDir, file), "utf8"), file).not.toMatch(
        /run_in_background|\bTask\b|\bAgent\b|SendMessage|mcp__sparra-run__run_role/
      );
    }
    for (const file of references.filter((file) => file !== "agy.md")) {
      expect(fs.readFileSync(path.join(referencesDir, file), "utf8"), file).not.toMatch(
        /invoke_subagent|manage_subagents|call_mcp_tool|mcp_sparra_sparra-run_run_role/
      );
    }
  });

  it("every relative link in skills/sparra-loop, skills/sparra and skills/sparra-setup resolves to an existing file", () => {
    const files = [skillDir, path.join(root, "skills", "sparra"), path.join(root, "skills", "sparra-setup")].flatMap(markdownFiles);
    expect(files.length).toBeGreaterThan(0);
    const broken: string[] = [];
    let checked = 0;
    for (const file of files) {
      for (const target of relativeLinks(fs.readFileSync(file, "utf8"))) {
        checked++;
        if (!fs.existsSync(path.resolve(path.dirname(file), target))) {
          broken.push(`${path.relative(root, file)} → ${target}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(broken, `broken relative links:\n${broken.join("\n")}`).toEqual([]);
  });
});

describe("sparra-setup skill integrity", () => {
  const root = process.cwd();
  const skillFile = path.join(root, "skills", "sparra-setup", "SKILL.md");

  it("has valid frontmatter and is shipped by the Claude Code plugin and the agy bundle", async () => {
    const skill = fs.readFileSync(skillFile, "utf8");
    const frontmatter = skill.match(/^---\n([\s\S]*?)\n---\n/);
    expect(frontmatter).not.toBeNull();
    const metadata = parseYaml(frontmatter![1]!) as { name?: unknown; description?: unknown };
    expect(metadata.name).toBe("sparra-setup");
    expect((metadata.description as string).trim().length).toBeGreaterThan(0);

    const claude = JSON.parse(fs.readFileSync(path.join(root, ".claude-plugin", "marketplace.json"), "utf8")) as {
      plugins: Array<{ name: string; skills?: string[] }>;
    };
    expect(claude.plugins.find((p) => p.name === "sparra")?.skills).toContain("./skills/sparra-setup");
    const { AGY_BUNDLED_SKILLS } = await import("../conductors/agy/buildPlugin.ts");
    expect(AGY_BUNDLED_SKILLS).toContain("sparra-setup");
  });

  it("names every evaluator.mode value the config accepts", async () => {
    const skill = fs.readFileSync(skillFile, "utf8");
    const { EVALUATOR_MODES } = await import("../src/config.ts");
    for (const mode of EVALUATOR_MODES) expect(skill, mode).toContain(`\`${mode}\``);
  });
});
