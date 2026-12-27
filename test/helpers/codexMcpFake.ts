import type { CodexMcpDeps, McpListCall } from "../../src/sdk/backends/codexMcp.ts";

/** Executable path the fake resolver reports (never spawned — the fake lister answers instead). */
export const FAKE_CODEX_PATH = "/fake/bin/codex";

/**
 * Injected Codex MCP-isolation deps for tests that drive the Codex backend's `runTask`: a fixed
 * binary with no bundled PATH dirs, and a lister that reports no servers. Nothing spawns codex or
 * reads the real `~/.codex`. `calls` records every listing for assertions.
 */
export function fakeCodexMcpDeps(over: Partial<CodexMcpDeps> = {}): CodexMcpDeps & { calls: McpListCall[] } {
  const calls: McpListCall[] = [];
  const listMcp = over.listMcp ?? (async () => ({ ok: true as const, stdout: "[]" }));
  return {
    resolveCodex: () => ({ executablePath: FAKE_CODEX_PATH, pathDirs: [] }),
    ...over,
    listMcp: async (call) => {
      calls.push(call);
      return listMcp(call);
    },
    calls,
  };
}
