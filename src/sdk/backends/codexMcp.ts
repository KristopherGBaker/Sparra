import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/**
 * Codex MCP isolation: every Codex session Sparra starts or resumes runs with the user's ambient
 * MCP servers, plugin-provided servers and apps/connectors OFF.
 *
 * Codex loads every server in `~/.codex/config.toml` (plus a trusted project's `.codex/config.toml`
 * and whatever plugins/apps add) and ignores hooks, and its OS sandbox does not stop a call to a
 * local HTTP server — so a read-only judge could reach, e.g., the user's feedback server and mutate
 * it. `-c mcp_servers={}` does not help (config layers merge), and disabling a name that is not
 * configured makes Codex refuse to start, so the names must come from the session's REAL config:
 *
 *   1. list with the session's binary/env/cwd: `codex -c features.plugins=false -c features.apps=false
 *      mcp list --json` (bounded, argv-only);
 *   2. turn off every `enabled: true` server with ONE inline-table override
 *      (`mcp_servers={name={enabled=false},…}`; a dotted `-c` key is split at every dot even inside
 *      quotes, so `mcp_servers."dot.ted".enabled=false` would be refused);
 *   3. list again with the final overrides and require nothing still enabled.
 *
 * Any failure returns a reason (the caller turns it into a pre-spend `error_mcp_isolation` result).
 * Only server names, an exit code/signal and "timed out"/"unparseable" ever leave this module —
 * never the listing's stdout/stderr or a server's `transport` (url, headers, command, env, token).
 */

/** Hard ceiling on one `codex mcp list --json` call (measured ~30 ms); the child is killed past it. */
export const CODEX_MCP_LIST_TIMEOUT_MS = 10_000;

/** Prefix of every isolation-failure error line (docs + diagnose key on it). */
export const MCP_ISOLATION_PREFIX = "Codex MCP isolation:";

/** Prefix of every backstop line reporting an MCP call Codex made anyway. */
export const MCP_CALL_OBSERVED_PREFIX = "Codex MCP call observed:";

/** The features that add servers/connectors outside `mcp_servers` (plugins: codex_app, cua_repl). */
export const CODEX_MCP_FEATURE_OVERRIDES = ["features.plugins=false", "features.apps=false"] as const;

/** Backstop bounds: distinct server/tool entries reported, and the per-name length cap. */
export const MCP_CALL_MAX_ENTRIES = 5;
export const MCP_NAME_MAX_CHARS = 64;

/** The codex executable the SDK would pick, plus the bundled dirs it would prepend to PATH. */
export interface CodexBinary {
  executablePath: string;
  pathDirs: string[];
}

export interface McpListCall {
  executablePath: string;
  /** Raw `--config` strings, passed as `-c <override>` before the subcommand. */
  configOverrides: string[];
  env: Record<string, string>;
  cwd: string;
  timeoutMs: number;
  /** The request's abort signal: an abort kills the listing child and resolves `aborted`. */
  signal?: AbortSignal;
}

/** Outcome of one listing. `reason` is Sparra-authored and safe to surface; stdout never is.
 *  `aborted` marks a listing the request's signal cancelled (the caller's cancel, not a failure). */
export type McpListOutcome = { ok: true; stdout: string } | { ok: false; reason: string; aborted?: true };

export interface CodexMcpDeps {
  /** Resolve the codex binary; throws when it can't be found. */
  resolveCodex: () => CodexBinary;
  /** Run one `codex … mcp list --json`. */
  listMcp: (call: McpListCall) => Promise<McpListOutcome>;
  /** Per-listing time limit (tests inject a short one). */
  listTimeoutMs?: number;
}

export interface McpServerEntry {
  name: string;
  enabled: boolean;
}

export type McpIsolation =
  | { ok: true; binary: CodexBinary; env: Record<string, string>; configOverrides: string[]; disabled: string[] }
  | { ok: false; reason: string; aborted?: true };

/** Reason of a listing/isolation the request's abort signal cancelled. */
const ABORTED_REASON = "aborted before the session started";

const PLATFORM_PACKAGE_BY_TARGET: Record<string, string> = {
  "x86_64-unknown-linux-musl": "@openai/codex-linux-x64",
  "aarch64-unknown-linux-musl": "@openai/codex-linux-arm64",
  "x86_64-apple-darwin": "@openai/codex-darwin-x64",
  "aarch64-apple-darwin": "@openai/codex-darwin-arm64",
  "x86_64-pc-windows-msvc": "@openai/codex-win32-x64",
  "aarch64-pc-windows-msvc": "@openai/codex-win32-arm64",
};

function targetTriple(platform: string, arch: string): string | undefined {
  const table: Record<string, Record<string, string>> = {
    linux: { x64: "x86_64-unknown-linux-musl", arm64: "aarch64-unknown-linux-musl" },
    android: { x64: "x86_64-unknown-linux-musl", arm64: "aarch64-unknown-linux-musl" },
    darwin: { x64: "x86_64-apple-darwin", arm64: "aarch64-apple-darwin" },
    win32: { x64: "x86_64-pc-windows-msvc", arm64: "aarch64-pc-windows-msvc" },
  };
  return table[platform]?.[arch];
}

const isFile = (p: string): boolean => fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;
const isDir = (p: string): boolean => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;

/**
 * Resolve the codex executable exactly as `@openai/codex-sdk` does (its `findCodexPath`): from the
 * SDK's own location → `@openai/codex` → the platform package's `vendor/<triple>`. Sparra passes the
 * result to `Codex` as `codexPathOverride` AND runs the lister with it, so the listed config and the
 * session's config come from the same binary. With an override the SDK no longer prepends its
 * bundled PATH dirs, so they are returned for the caller to prepend itself. Throws when unresolvable.
 */
export function resolveBundledCodex(): CodexBinary {
  const triple = targetTriple(process.platform, process.arch);
  if (!triple) throw new Error(`unsupported platform ${process.platform} (${process.arch})`);
  const platformPackage = PLATFORM_PACKAGE_BY_TARGET[triple]!;
  // The SDK's package.json is not in its `exports`, so locate its directory on the resolution paths.
  const here = createRequire(import.meta.url);
  const sdkDir = (here.resolve.paths("@openai/codex-sdk") ?? [])
    .map((dir) => path.join(dir, "@openai", "codex-sdk"))
    .find((dir) => isFile(path.join(dir, "package.json")));
  if (!sdkDir) throw new Error("@openai/codex-sdk is not installed");
  let vendorRoot: string;
  try {
    const sdkRequire = createRequire(path.join(sdkDir, "dist", "index.js"));
    const codexRequire = createRequire(sdkRequire.resolve("@openai/codex/package.json"));
    vendorRoot = path.join(path.dirname(codexRequire.resolve(`${platformPackage}/package.json`)), "vendor");
  } catch {
    throw new Error(`the bundled codex CLI (@openai/codex → ${platformPackage}) is not installed`);
  }
  const binName = process.platform === "win32" ? "codex.exe" : "codex";
  const root = path.join(vendorRoot, triple);
  const packaged = path.join(root, "bin", binName);
  if (isFile(packaged) && isFile(path.join(root, "codex-package.json"))) {
    return { executablePath: packaged, pathDirs: [path.join(root, "codex-path")].filter(isDir) };
  }
  const legacy = path.join(root, "codex", binName);
  if (isFile(legacy)) return { executablePath: legacy, pathDirs: [path.join(root, "path")].filter(isDir) };
  throw new Error(`no codex binary under ${platformPackage} for ${triple}`);
}

/**
 * The session env: `base` (req.env, else process.env) with the bundled PATH dirs in front — what the
 * SDK itself would have done without `codexPathOverride`. Always a NEW object; `base` is not mutated.
 * Pure + exported for unit tests.
 */
export function withBundledPath(
  base: Record<string, string | undefined>,
  pathDirs: string[],
  platform: string = process.platform
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined) env[k] = v;
  if (pathDirs.length === 0) return env;
  let key = "PATH";
  if (platform === "win32") {
    const keys = Object.keys(env).filter((k) => k.toLowerCase() === "path");
    key = keys.includes("Path") ? "Path" : (keys.at(-1) ?? "PATH");
    for (const k of keys) if (k !== key) delete env[k];
  }
  const delimiter = platform === "win32" ? ";" : ":";
  const rest = (env[key] ?? "").split(delimiter).filter((e) => e.length > 0 && !pathDirs.includes(e));
  env[key] = [...pathDirs, ...rest].join(delimiter);
  return env;
}

/**
 * The real lister: `spawn(executablePath, ["-c", o, …, "mcp", "list", "--json"], { cwd, env })` —
 * an argv array, no shell. Resolves on exit, or at `timeoutMs` (the child is SIGKILLed then; the
 * promise does not wait for it to die). stderr is drained and discarded; stdout is capped. An abort
 * of `call.signal` SIGKILLs the child and resolves `aborted`; an already-aborted signal spawns nothing.
 */
export function runCodexMcpList(call: McpListCall, spawnFn: typeof nodeSpawn = nodeSpawn): Promise<McpListOutcome> {
  const args: string[] = [];
  for (const o of call.configOverrides) args.push("-c", o);
  args.push("mcp", "list", "--json");
  const MAX_STDOUT = 4 * 1024 * 1024;
  const aborted = { ok: false, reason: ABORTED_REASON, aborted: true } as const;
  if (call.signal?.aborted) return Promise.resolve(aborted);
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      killChild();
      finish(aborted);
    };
    const finish = (o: McpListOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Detached once the listing settles, so a long-lived request signal never accumulates listeners.
      call.signal?.removeEventListener("abort", onAbort);
      resolve(o);
    };
    const killChild = (): void => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    };
    let child: ReturnType<typeof nodeSpawn>;
    try {
      child = spawnFn(call.executablePath, args, {
        cwd: call.cwd,
        env: call.env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (e) {
      resolve({ ok: false, reason: `could not spawn the codex CLI (${(e as NodeJS.ErrnoException).code ?? "error"})` });
      return;
    }
    timer = setTimeout(() => {
      killChild();
      finish({ ok: false, reason: `\`codex mcp list --json\` timed out after ${call.timeoutMs} ms` });
    }, call.timeoutMs);
    call.signal?.addEventListener("abort", onAbort, { once: true });
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    child.stdout?.on("data", (d: Buffer) => {
      size += d.length;
      if (size > MAX_STDOUT) overflow = true;
      else chunks.push(d);
    });
    child.stderr?.on("data", () => {}); // drained, never surfaced (may carry config/transport detail)
    child.on("error", (e: NodeJS.ErrnoException) =>
      finish({ ok: false, reason: `could not spawn the codex CLI (${e.code ?? "error"})` })
    );
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (signal) return finish({ ok: false, reason: `\`codex mcp list --json\` was killed by ${signal}` });
      if (code !== 0) return finish({ ok: false, reason: `\`codex mcp list --json\` exited with code ${code}` });
      if (overflow) return finish({ ok: false, reason: "`codex mcp list --json` output is too large (unparseable)" });
      finish({ ok: true, stdout: Buffer.concat(chunks).toString("utf8") });
    });
  });
}

/** Default deps: the SDK's bundled binary + the real lister. */
export const defaultCodexMcpDeps: CodexMcpDeps = {
  resolveCodex: resolveBundledCodex,
  listMcp: (call) => runCodexMcpList(call),
};

/** A server name made safe for one error line: control chars replaced, capped. */
export function displayName(name: string, max = MCP_NAME_MAX_CHARS): string {
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, "?");
  return clean.length > max ? clean.slice(0, max) : clean;
}

/**
 * Parse `codex mcp list --json` into name/enabled pairs, keeping NOTHING else (the `transport`
 * object carries urls, headers, commands, env). Returns a safe reason on any malformed shape.
 * Pure + exported for unit tests.
 */
export function parseMcpList(stdout: string): { ok: true; servers: McpServerEntry[] } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, reason: "`codex mcp list --json` output is not JSON (unparseable)" };
  }
  if (!Array.isArray(parsed)) return { ok: false, reason: "`codex mcp list --json` output is not a JSON array (unparseable)" };
  const servers: McpServerEntry[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const e = parsed[i] as { name?: unknown; enabled?: unknown } | null;
    if (!e || typeof e !== "object" || typeof e.name !== "string" || e.name.length === 0) {
      return { ok: false, reason: `\`codex mcp list --json\` entry #${i + 1} has no string \`name\` (unparseable)` };
    }
    if (typeof e.enabled !== "boolean") {
      return {
        ok: false,
        reason: `\`codex mcp list --json\` entry \`${displayName(e.name)}\` has no boolean \`enabled\` (unparseable)`,
      };
    }
    servers.push({ name: e.name, enabled: e.enabled });
  }
  return { ok: true, servers };
}

const TOML_BARE_KEY = /^[A-Za-z0-9_-]+$/;

/** A TOML key: bare when it can be, else a basic string with `"`, `\` and control chars escaped. */
export function tomlKey(key: string): string {
  if (TOML_BARE_KEY.test(key)) return key;
  const body = key.replace(/["\\\u0000-\u001f\u007f]/g, (c) => {
    if (c === '"') return '\\"';
    if (c === "\\") return "\\\\";
    return `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
  return `"${body}"`;
}

/**
 * The `--config` strings that isolate a session: the two feature switches, plus ONE inline table
 * disabling every listed-enabled server (none enabled → no `mcp_servers` override at all). Only
 * names from the listing are ever used. Pure + exported for unit tests.
 */
export function buildMcpOverrides(servers: McpServerEntry[]): string[] {
  const overrides: string[] = [...CODEX_MCP_FEATURE_OVERRIDES];
  const enabled = [...new Set(servers.filter((s) => s.enabled).map((s) => s.name))];
  if (enabled.length) overrides.push(`mcp_servers={${enabled.map((n) => `${tomlKey(n)}={enabled=false}`).join(",")}}`);
  return overrides;
}

const fail = (reason: string): McpIsolation => ({ ok: false, reason: `${MCP_ISOLATION_PREFIX} ${reason}` });

/**
 * List → disable → re-list. `baseEnv` is the request's env (req.env ?? process.env); the returned
 * `env` is the exact env the session must run with (bundled PATH dirs prepended), which is also the
 * env both listings ran with. `signal` is the request's abort signal: checked before resolving the
 * binary and before each listing, and handed to each listing; an abort returns `aborted` (the
 * caller's cancel — never an isolation failure) and no further listing runs.
 */
export async function isolateCodexMcp(
  deps: CodexMcpDeps,
  opts: { baseEnv: Record<string, string | undefined>; cwd: string; signal?: AbortSignal }
): Promise<McpIsolation> {
  const aborted = { ok: false, reason: ABORTED_REASON, aborted: true } as const;
  const { signal } = opts;
  if (signal?.aborted) return aborted;
  let binary: CodexBinary;
  try {
    binary = deps.resolveCodex();
  } catch (e) {
    return fail(`cannot resolve the codex binary (${(e as Error).message}); the session was not started.`);
  }
  const env = withBundledPath(opts.baseEnv, binary.pathDirs);
  const timeoutMs = deps.listTimeoutMs ?? CODEX_MCP_LIST_TIMEOUT_MS;
  const list = async (configOverrides: string[]) => {
    if (signal?.aborted) return aborted;
    let out: McpListOutcome;
    try {
      out = await deps.listMcp({ executablePath: binary.executablePath, configOverrides, env, cwd: opts.cwd, timeoutMs, signal });
    } catch {
      out = { ok: false, reason: "`codex mcp list --json` failed" };
    }
    // An abort mid-listing (even one a custom lister reported as a plain failure) is the caller's cancel.
    if ((!out.ok && out.aborted) || signal?.aborted) return aborted;
    return out.ok ? parseMcpList(out.stdout) : out;
  };

  const first = await list([...CODEX_MCP_FEATURE_OVERRIDES]);
  if (first === aborted) return aborted;
  if (!first.ok) return fail(`${first.reason}; the session was not started.`);
  const configOverrides = buildMcpOverrides(first.servers);
  const second = await list(configOverrides);
  if (second === aborted) return aborted;
  if (!second.ok) return fail(`verification ${second.reason}; the session was not started.`);
  const left = second.servers.filter((s) => s.enabled).map((s) => displayName(s.name));
  if (left.length) {
    return fail(`server(s) still enabled after disabling: ${left.join(", ")}; the session was not started.`);
  }
  const disabled = first.servers.filter((s) => s.enabled).map((s) => displayName(s.name));
  return { ok: true, binary, env, configOverrides, disabled };
}

/**
 * Backstop: collects `mcp_tool_call` items a session made despite isolation (server/tool only —
 * never arguments), deduplicated, and renders bounded error lines. Report-only: these lines never
 * decide `ok`/`subtype` — by the time the event arrives the call has already run, so aborting
 * could not undo it and would only throw away the role's work.
 */
export class McpCallBackstop {
  /** Raw server/tool identity → display text: truncation must not merge two distinct calls. */
  private readonly seen = new Map<string, string>();

  observe(item: unknown): void {
    const it = item as { type?: unknown; server?: unknown; tool?: unknown } | null | undefined;
    if (!it || it.type !== "mcp_tool_call") return;
    const server = typeof it.server === "string" ? it.server : "?";
    const tool = typeof it.tool === "string" ? it.tool : "?";
    this.seen.set(JSON.stringify([server, tool]), `${displayName(server)}/${displayName(tool)}`);
  }

  lines(): string[] {
    const all = [...this.seen.values()];
    const shown = all.slice(0, MCP_CALL_MAX_ENTRIES).map((k) => `${MCP_CALL_OBSERVED_PREFIX} ${k}`);
    if (all.length > MCP_CALL_MAX_ENTRIES) shown.push(`${MCP_CALL_OBSERVED_PREFIX} … ${all.length - MCP_CALL_MAX_ENTRIES} more`);
    return shown;
  }
}
