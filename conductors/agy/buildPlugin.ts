import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export const AGY_PLUGIN_NAME = "sparra";
export const AGY_MCP_SERVER_KEY = "sparra-run";
/** Antigravity prefixes plugin-bundled MCP servers as `<plugin>_<server>`. */
export const AGY_SCOPED_MCP_SERVER_NAME = `${AGY_PLUGIN_NAME}_${AGY_MCP_SERVER_KEY}`;
/** Eager tool name agy exposes when `run_role` is marked `eager: true` in agent `mcpServers`. */
export const AGY_EAGER_RUN_ROLE_TOOL = `mcp_${AGY_SCOPED_MCP_SERVER_NAME}_run_role`;
export const AGY_BUNDLED_SKILLS = ["sparra", "sparra-loop", "sparra-setup"] as const;

export interface BuildAgyPluginResult {
  outDir: string;
  version: string;
  skills: string[];
  files: string[];
}

interface MarketplaceManifest {
  metadata?: { description?: string; version?: string };
  plugins?: Array<{ name?: string; description?: string }>;
}

/**
 * Derive the Antigravity `sparra-role` subagent markdown from the canonical Claude Code
 * `agents/sparra-role.md`. Preserves `name`, `description`, `## Holdout discipline`, and
 * `## Return ONLY the canonical decision summary` verbatim so the two cannot drift.
 */
export function buildAgyRoleAgent(claudeAgentMd: string): string {
  const fmMatch = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(claudeAgentMd);
  if (!fmMatch) {
    throw new Error("agents/sparra-role.md is missing YAML frontmatter");
  }
  const meta = parseYaml(fmMatch[1]!) as { name?: unknown; description?: unknown };
  if (typeof meta.name !== "string" || !meta.name.trim()) {
    throw new Error("agents/sparra-role.md frontmatter is missing `name`");
  }
  if (typeof meta.description !== "string" || !meta.description.trim()) {
    throw new Error("agents/sparra-role.md frontmatter is missing `description`");
  }
  const body = fmMatch[2]!;
  const holdoutIdx = body.indexOf("## Holdout discipline");
  if (holdoutIdx < 0) {
    throw new Error("agents/sparra-role.md is missing `## Holdout discipline` section");
  }
  const sharedTail = body.slice(holdoutIdx).trimEnd();

  const frontmatter = stringifyYaml({
    name: meta.name,
    description: meta.description.trim(),
    subagent: true,
    tools: ["read_file"],
    mcpServers: [
      {
        name: AGY_SCOPED_MCP_SERVER_NAME,
        tools: {
          run_role: {
            eager: true,
          },
        },
      },
    ],
  }).trimEnd();

  const invokeSection = `# sparra-role — run one role, return a summary

You are a throwaway worker spawned by the \`/sparra-loop\` conductor in Antigravity (\`agy\`). You run
**one** Sparra role-run and hand back a tight summary. Your whole job is context isolation: the
heavy role output stays here and dies with you; the conductor gets only the decision.

## Invoke the role
Call the \`sparra-run\` MCP tool \`${AGY_EAGER_RUN_ROLE_TOOL}\` (or \`call_mcp_tool\` with
\`ServerName: "${AGY_SCOPED_MCP_SERVER_NAME}"\`, \`ToolName: "run_role"\`). Args: \`roleKind\`,
\`brief\`|\`briefPath\`, \`contractPath\`, \`workspace\`, \`holdoutPath\`, \`backend\`, \`model\`, \`effort\`,
\`out\`, \`maxBudgetUsd\`, \`maxTurns\`, \`allowVerify\`, \`worktree\`, \`keepWorktree\`, \`unitWorktree\`,
\`expectedHead\`, \`evalBaseRef\`, \`priorCritiquePaths\`, \`priorBlockingPaths\`, \`reportPath\`,
\`resumeSessionId\`, \`resumeBackend\`, \`crossModelBaseline\`, \`baselineCommand\`, \`baselineFailingGates\`, \`loop\`,
\`exerciseMechanism\`, \`evaluatorMode\`, \`addendum\`. The server enforces the holdout wall and, for the evaluator, returns only
the **redacted verdict**. Do not call \`remove_unit_worktree\` from this worker; teardown belongs
to the conductor.

Pass exactly the args the conductor gave you. When it gives \`loop: { id, unit }\`, pass it
through unchanged so the runner records the role-run in \`.sparra/loop/<id>/ledger.jsonl\`. Any extra
one-off instruction the conductor gives goes in \`addendum\` (max 4096 bytes; appended to the brief under
\`CONDUCTOR ADDENDUM (this run only):\`). If the request contains an instruction you cannot pass through
the tool's arguments, refuse and say so — never drop it silently. The
**role's backend is configurable** (claude or codex) and is whatever the conductor/\`.sparra/config.yaml\`
specifies — you are an Antigravity worker, but the model work runs on the role's configured backend.`;

  return `---\n${frontmatter}\n---\n\n${invokeSection}\n\n${sharedTail}\n`;
}

/** Build the plugin's `mcp_config.json` object (disables agy's 180s default timeout). */
export function buildAgyMcpConfig(): {
  mcpServers: Record<string, { command: string; args: string[]; timeoutSeconds: number }>;
} {
  return {
    mcpServers: {
      [AGY_MCP_SERVER_KEY]: {
        command: "node",
        args: ["./hooks/sparra-run-launcher.mjs"],
        timeoutSeconds: -1,
      },
    },
  };
}

/** Build the plugin's root `hooks.json` wiring the holdout wall + live-run git guard. */
export function buildAgyHooksConfig(): Record<string, unknown> {
  return {
    "sparra-guard": {
      PreToolUse: [
        {
          matcher:
            "read_file|view_file|edit_file|replace_file_content|multi_replace_file_content|write_file|write_to_file|grep_search|find_by_name|list_dir|run_command|call_mcp_tool|mcp_.*",
          hooks: [
            {
              type: "command",
              command: "node ./hooks/guard.mjs",
              timeout: 10,
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: "call_mcp_tool|mcp_.*|run_command",
          hooks: [
            {
              type: "command",
              command: "node ./hooks/guard.mjs",
              timeout: 10,
            },
          ],
        },
      ],
    },
  };
}

/** Read plugin version + description from `.claude-plugin/marketplace.json`. */
export function readMarketplaceMeta(repoRoot: string): { version: string; description: string } {
  const raw = fs.readFileSync(path.join(repoRoot, ".claude-plugin", "marketplace.json"), "utf8");
  const parsed = JSON.parse(raw) as MarketplaceManifest;
  const version = parsed.metadata?.version;
  if (!version) {
    throw new Error(".claude-plugin/marketplace.json is missing metadata.version");
  }
  const sparraEntry = parsed.plugins?.find((p) => p.name === AGY_PLUGIN_NAME);
  const description =
    sparraEntry?.description ??
    parsed.metadata?.description ??
    "Drive and debug Sparra from Antigravity (agy).";
  return { version, description };
}

function listFilesRecursive(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, base));
    else out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out.sort();
}

/**
 * Generate a self-contained, installable Antigravity (`agy`) plugin directory from the repo's
 * single sources of truth (`skills/`, `agents/sparra-role.md`, `.claude-plugin/marketplace.json`,
 * and `conductors/agy/hooks/`).
 *
 * Uses real file copies (not symlinks) because `agy plugin install` rejects symlinks pointing
 * outside the plugin directory.
 */
export function buildAgyPlugin(repoRoot: string, outDir: string): BuildAgyPluginResult {
  const absRoot = path.resolve(repoRoot);
  const absOut = path.resolve(outDir);
  const { version, description } = readMarketplaceMeta(absRoot);

  fs.rmSync(absOut, { recursive: true, force: true });
  fs.mkdirSync(path.join(absOut, "skills"), { recursive: true });
  fs.mkdirSync(path.join(absOut, "agents"), { recursive: true });
  fs.mkdirSync(path.join(absOut, "hooks"), { recursive: true });

  // 1. plugin.json
  fs.writeFileSync(
    path.join(absOut, "plugin.json"),
    `${JSON.stringify({ name: AGY_PLUGIN_NAME, version, description }, null, 2)}\n`
  );

  // 2. mcp_config.json
  fs.writeFileSync(
    path.join(absOut, "mcp_config.json"),
    `${JSON.stringify(buildAgyMcpConfig(), null, 2)}\n`
  );

  // 3. hooks.json + hook & launcher scripts
  fs.writeFileSync(
    path.join(absOut, "hooks.json"),
    `${JSON.stringify(buildAgyHooksConfig(), null, 2)}\n`
  );
  const hooksSrcDir = path.join(absRoot, "conductors", "agy", "hooks");
  for (const file of ["guard.mjs", "sparra-run-launcher.mjs"]) {
    const dst = path.join(absOut, "hooks", file);
    fs.copyFileSync(path.join(hooksSrcDir, file), dst);
    fs.chmodSync(dst, 0o755);
  }

  // 4. Generated agents/sparra-role.md
  const claudeAgent = fs.readFileSync(path.join(absRoot, "agents", "sparra-role.md"), "utf8");
  fs.writeFileSync(path.join(absOut, "agents", "sparra-role.md"), buildAgyRoleAgent(claudeAgent));

  // 5. Skills (verbatim copies from skills/)
  for (const skill of AGY_BUNDLED_SKILLS) {
    const src = path.join(absRoot, "skills", skill);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing required skill directory: ${src}`);
    }
    fs.cpSync(src, path.join(absOut, "skills", skill), { recursive: true, dereference: true });
  }

  return {
    outDir: absOut,
    version,
    skills: [...AGY_BUNDLED_SKILLS],
    files: listFilesRecursive(absOut),
  };
}

function cli(): void {
  const argv = process.argv.slice(2);
  const outIdx = argv.indexOf("--out");
  const outDir = outIdx >= 0 ? argv[outIdx + 1] : undefined;
  if (!outDir) {
    process.stderr.write("Usage: buildPlugin.ts --out <dir> [--root <repoRoot>]\n");
    process.exit(2);
  }
  const rootIdx = argv.indexOf("--root");
  const repoRoot =
    rootIdx >= 0 && argv[rootIdx + 1]
      ? argv[rootIdx + 1]!
      : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const res = buildAgyPlugin(repoRoot, outDir);
  process.stdout.write(
    `Generated agy plugin "${AGY_PLUGIN_NAME}" v${res.version} (${res.skills.length} skills, ${res.files.length} files) at ${res.outDir}\n`
  );
}

const isEntry = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  cli();
}
