#!/usr/bin/env node
/**
 * Stdio MCP launcher for Sparra's `sparra-run-mcp` inside an Antigravity (`agy`) plugin.
 *
 * Why this exists: `agy` starts plugin-bundled MCP servers with `cwd` set to the plugin directory
 * (e.g. `~/.gemini/config/plugins/sparra`) rather than the user's project root, and does not expand
 * `${workspaceFolder}` in `mcp_config.json`. `agy` DOES support MCP `roots/list` (returning the
 * workspace `file://` URI) and inherits `process.env.PWD` in CLI mode.
 *
 * This thin launcher answers `server/discover` (method-not-found) and `initialize`, queries
 * `roots/list` (with a fallback to `PWD` / `cwd`), spawns `sparra-run-mcp --root <projectRoot>`,
 * runs its internal initialize handshake, and then transparently pipes all subsequent JSON-RPC
 * traffic (`tools/list`, `tools/call`, `notifications/progress`, `notifications/cancelled`) in both
 * directions. Zero dependencies, Node 20+.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const ROOTS_REQ_ID = "__sparra_launcher_roots__";
const CHILD_INIT_ID = "__sparra_launcher_init__";
const ROOTS_TIMEOUT_MS = 2000;

/** Extract `--root <dir>` from argv if present. */
export function parseExplicitRoot(argv) {
  const i = argv.indexOf("--root");
  return i >= 0 && typeof argv[i + 1] === "string" && argv[i + 1].length > 0 ? argv[i + 1] : undefined;
}

function defaultIsDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isSameOrInside(candidate, dir) {
  const rel = path.relative(dir, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve the project root for `sparra-run-mcp --root <dir>`.
 * Priority: explicit `--root` > first valid `file://` MCP root > `PWD` (when outside `PLUGIN_ROOT`) > `cwd`.
 */
export function resolveRootFromCandidates({
  explicitRoot,
  roots = [],
  pwdEnv,
  pluginRoot,
  cwd,
  isDir = defaultIsDir,
}) {
  if (explicitRoot) return path.resolve(explicitRoot);

  for (const r of roots) {
    if (!r || typeof r.uri !== "string" || !r.uri.startsWith("file://")) continue;
    try {
      const p = fileURLToPath(r.uri);
      if (isDir(p)) return p;
    } catch {
      // ignore malformed URI
    }
  }

  if (pwdEnv && isDir(pwdEnv)) {
    const resolvedPwd = safeRealpath(pwdEnv);
    const resolvedPlugin = pluginRoot ? safeRealpath(pluginRoot) : undefined;
    if (!resolvedPlugin || !isSameOrInside(resolvedPwd, resolvedPlugin)) {
      return path.resolve(pwdEnv);
    }
  }

  return path.resolve(cwd);
}

/** Run the stdio launcher (entry point when executed directly). */
export function startLauncher({
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  argv = process.argv.slice(2),
  env = process.env,
  cwd = process.cwd(),
  spawnFn = spawn,
  rootsTimeoutMs = ROOTS_TIMEOUT_MS,
  onExit = (code) => process.exit(code),
} = {}) {
  const explicitRoot = parseExplicitRoot(argv);
  const sendToClient = (msg) => stdout.write(`${JSON.stringify(msg)}\n`);

  let initParams = {};
  let clientSupportsRoots = false;
  let state = "pre-init"; // pre-init | waiting-roots | starting-child | ready
  let child = null;
  let rootsTimer = null;
  const pendingToChild = [];

  function startChild(roots) {
    if (state === "starting-child" || state === "ready") return;
    if (rootsTimer) {
      clearTimeout(rootsTimer);
      rootsTimer = null;
    }
    state = "starting-child";
    const rootDir = resolveRootFromCandidates({
      explicitRoot,
      roots,
      pwdEnv: env.PWD,
      pluginRoot: env.PLUGIN_ROOT,
      cwd,
    });
    const extraArgs = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "--root") {
        i += 1;
        continue;
      }
      extraArgs.push(argv[i]);
    }
    child = spawnFn("sparra-run-mcp", ["--root", rootDir, ...extraArgs], {
      cwd: rootDir,
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
    child.stderr?.on("data", (chunk) => stderr.write(chunk));
    // A child that dies mid-write fails every later stdin write/end asynchronously (EPIPE). Swallow
    // it for the stream's whole life so the outcome stays with the `exit` / `error` handlers below.
    child.stdin?.on("error", () => {});
    child.on("error", (err) => {
      stderr.write(`sparra-run-launcher: failed to spawn sparra-run-mcp: ${err.message}\n`);
      onExit(1);
    });
    child.on("exit", (code) => {
      onExit(code ?? 0);
    });

    const childRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    childRl.on("line", (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        stdout.write(`${line}\n`);
        return;
      }
      if (state === "starting-child" && msg.id === CHILD_INIT_ID) {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
        state = "ready";
        for (const buffered of pendingToChild.splice(0)) {
          child.stdin.write(`${buffered}\n`);
        }
        return;
      }
      stdout.write(`${line}\n`);
    });

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: CHILD_INIT_ID,
        method: "initialize",
        params: {
          protocolVersion: initParams?.protocolVersion || "2024-11-05",
          capabilities: initParams?.capabilities || {},
          clientInfo: initParams?.clientInfo || { name: "sparra-run-launcher", version: "0.1.0" },
        },
      })}\n`
    );
  }

  const clientRl = readline.createInterface({ input: stdin, crlfDelay: Infinity });
  clientRl.on("line", (line) => {
    if (!line.trim()) return;
    if (state === "ready" && child) {
      child.stdin.write(`${line}\n`);
      return;
    }

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    if (state === "waiting-roots" && msg.id === ROOTS_REQ_ID) {
      const roots = Array.isArray(msg.result?.roots) ? msg.result.roots : [];
      startChild(roots);
      return;
    }

    if (state === "pre-init") {
      if (msg.method === "initialize") {
        initParams = msg.params || {};
        clientSupportsRoots = Boolean(initParams?.capabilities?.roots);
        sendToClient({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: initParams?.protocolVersion || "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "sparra-run", version: "0.1.0" },
          },
        });
        return;
      }
      if (msg.method === "notifications/initialized") {
        if (!explicitRoot && clientSupportsRoots) {
          state = "waiting-roots";
          rootsTimer = setTimeout(() => startChild([]), rootsTimeoutMs);
          rootsTimer.unref?.();
          sendToClient({ jsonrpc: "2.0", id: ROOTS_REQ_ID, method: "roots/list" });
        } else {
          startChild([]);
        }
        return;
      }
      if (msg.id !== undefined) {
        sendToClient({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method ?? "unknown"}` },
        });
      }
      return;
    }

    // waiting-roots or starting-child: buffer until child finishes internal initialize
    pendingToChild.push(line);
  });

  clientRl.on("close", () => {
    if (rootsTimer) clearTimeout(rootsTimer);
    child?.stdin?.end();
  });
}

const isEntry = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  startLauncher();
}
