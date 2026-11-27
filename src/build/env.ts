import type { SparraConfig } from "../config.ts";

/** String-only copy of process.env; Node's type permits undefined values, SDK env maps do not. */
export function stringProcessEnv(src: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/** SDKs replace inherited env when env is provided, so Sparra merges explicitly first. */
export function mergedBuildEnv(config: SparraConfig, src: NodeJS.ProcessEnv = process.env): Record<string, string> | undefined {
  const buildEnv = config.build.env ?? {};
  if (!Object.keys(buildEnv).length) return undefined;
  return { ...stringProcessEnv(src), ...buildEnv };
}

/**
 * The ONE `build.env` key denylist (enforced by `validateBuildEnv` in `src/config.ts` at config
 * load): keys that redirect what runs, where credentials go, or how Sparra/git/the agent SDKs behave
 * are never overridable from a (possibly repo-sourced) config. Matched case-insensitively.
 */
const DENIED_BUILD_ENV_KEYS = new Set([
  "PATH", "HOME", "SHELL", "BASH_ENV", "ENV", "NODE_OPTIONS", "NODE_PATH",
  "PYTHONPATH", "PYTHONSTARTUP", "RUBYOPT", "PERL5OPT",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
]);
const DENIED_BUILD_ENV_PREFIXES = ["LD_", "DYLD_", "GIT_", "ANTHROPIC_", "OPENAI_", "CODEX_", "CLAUDE_", "NPM_CONFIG_", "SPARRA_"];
const DENIED_BUILD_ENV_SUFFIXES = ["_BASE_URL", "_API_KEY", "_TOKEN"];

/** Why `key` may not be set via `build.env`, or null for an ordinary key (`CI`, `DEVELOPER_DIR`). */
export function deniedBuildEnvKeyReason(key: string): string | null {
  if (!key || key.includes("=") || key.includes("\0")) return "is not a valid environment variable name";
  const k = key.toUpperCase();
  if (DENIED_BUILD_ENV_KEYS.has(k)) return "is a security-relevant variable";
  const prefix = DENIED_BUILD_ENV_PREFIXES.find((p) => k.startsWith(p));
  if (prefix) return `has the reserved prefix ${prefix}`;
  const suffix = DENIED_BUILD_ENV_SUFFIXES.find((s) => k.endsWith(s));
  if (suffix) return `has the credential/endpoint suffix ${suffix}`;
  return null;
}
