# `conductors/agy` — Antigravity (`agy`) conductor host

Generates a self-contained Antigravity (`agy`) plugin from this repository's single sources of
truth so `/sparra-loop` can be conducted from `agy` alongside Claude Code without maintaining a
second hand-edited copy of the skills or role worker.

## What the generator builds (`buildPlugin.ts`)

| Output file | Source | Notes |
| --- | --- | --- |
| `plugin.json` | `.claude-plugin/marketplace.json` | `name: "sparra"`, synced `version` + `description`. |
| `mcp_config.json` | generated | Registers `sparra-run` with `"timeoutSeconds": -1` (required: `notifications/progress` does not extend `agy`'s 180s tool-call timeout). Runs `./hooks/sparra-run-launcher.mjs`, which resolves the project root via MCP `roots/list` (fallback `PWD`) before spawning `sparra-run-mcp --root <root>` — `agy` runs plugin MCP servers with `cwd` set to the plugin folder. |
| `agents/sparra-role.md` | `agents/sparra-role.md` | Converts Claude frontmatter to agy YAML (`subagent: true`, `tools: [read_file]`, `mcpServers` with eager `sparra_sparra-run` / `run_role`) and preserves `## Holdout discipline` + `## Return ONLY the canonical decision summary` verbatim. |
| `skills/sparra`, `skills/sparra-loop`, `skills/sparra-setup` | `skills/` | Verbatim dereferenced copies (`agy plugin install` rejects symlinks escaping the plugin dir). |
| `hooks.json` + `hooks/guard.mjs` | `conductors/agy/hooks/` | Ported `PreToolUse` / `PostToolUse` safety hooks (holdout wall + live-run git guard). |

## Install / update / validate

```bash
make link         # puts `sparra` and `sparra-run-mcp` on PATH
make setup-agy    # stages the plugin to a temp dir and runs `agy plugin install`
make update-agy   # rebuilds and reinstalls after skill/agent/hook edits
make agy-check    # stages to a temp dir and runs `agy plugin validate --strict`
```

## Safety hooks vs Claude Code mods

`hooks/guard.mjs` ports the safety-critical guards from `mods/sparra-loop-guard` and
`mods/sparra-loop-discipline` (holdout wall on file/search/shell/MCP tools across both parent and
subagents, plus the always-on and live-run git guards). Claude Code UI/stateful conveniences
(above-prompt role-run band, `/sparra-guard`, same-model-grade toast, `/sparra-units` tripwire,
brief/contract lint notes, and `sparra-loop-companion` `/loop-board` / `/loop-resume` / push /
post-merge checklist) are skipped — see [`docs/mods.md`](../../docs/mods.md#antigravity-agy-safety-hooks).
