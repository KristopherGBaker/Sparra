import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseExplicitRoot, resolveRootFromCandidates, startLauncher } from "./hooks/sparra-run-launcher.mjs";

const tempDirs: string[] = [];

function mkTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-agy-launcher-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("conductors/agy sparra-run-launcher", () => {
  it("resolves root priority: explicit --root > MCP roots/list > PWD outside PLUGIN_ROOT > cwd", () => {
    const projectDir = mkTempDir();
    const pwdDir = mkTempDir();
    const pluginDir = mkTempDir();
    const fallbackCwd = mkTempDir();

    expect(parseExplicitRoot(["--foo", "--root", projectDir])).toBe(projectDir);
    expect(parseExplicitRoot(["--foo"])).toBeUndefined();

    // 1. explicit --root wins over everything
    expect(
      resolveRootFromCandidates({
        explicitRoot: projectDir,
        roots: [{ uri: pathToFileURL(pwdDir).href }],
        pwdEnv: pwdDir,
        pluginRoot: pluginDir,
        cwd: fallbackCwd,
      })
    ).toBe(path.resolve(projectDir));

    // 2. MCP file:// root wins over PWD and plugin cwd
    expect(
      resolveRootFromCandidates({
        roots: [{ uri: pathToFileURL(projectDir).href }],
        pwdEnv: pwdDir,
        pluginRoot: pluginDir,
        cwd: pluginDir,
      })
    ).toBe(projectDir);

    // 3. PWD outside PLUGIN_ROOT used when roots is empty
    expect(
      resolveRootFromCandidates({
        roots: [],
        pwdEnv: pwdDir,
        pluginRoot: pluginDir,
        cwd: pluginDir,
      })
    ).toBe(path.resolve(pwdDir));

    // 4. PWD inside PLUGIN_ROOT is ignored -> falls back to cwd
    expect(
      resolveRootFromCandidates({
        roots: [],
        pwdEnv: pluginDir,
        pluginRoot: pluginDir,
        cwd: fallbackCwd,
      })
    ).toBe(path.resolve(fallbackCwd));
  });

  it("queries roots/list, spawns sparra-run-mcp with --root <workspace>, and pipes tools/list + progress", async () => {
    const workspaceDir = mkTempDir();
    const pluginDir = mkTempDir();

    const clientToLauncher = new PassThrough();
    const launcherToClient = new PassThrough();
    const launcherStderr = new PassThrough();

    const clientReceived: Array<Record<string, unknown>> = [];
    let buf = "";
    launcherToClient.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const idx = buf.indexOf("\n");
        if (idx < 0) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) clientReceived.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const spawned: Array<{ cmd: string; args: readonly string[]; cwd: unknown }> = [];
    const childStdin = new PassThrough();
    const childStdout = new PassThrough();
    const childStderr = new PassThrough();
    const fakeChild = Object.assign(new EventEmitter(), {
      stdin: childStdin,
      stdout: childStdout,
      stderr: childStderr,
    }) as unknown as ChildProcess;

    let childBuf = "";
    childStdin.on("data", (chunk: Buffer) => {
      childBuf += chunk.toString("utf8");
      for (;;) {
        const idx = childBuf.indexOf("\n");
        if (idx < 0) break;
        const line = childBuf.slice(0, idx).trim();
        childBuf = childBuf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: unknown; method?: string };
        if (msg.method === "initialize") {
          childStdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25" } })}\n`);
        } else if (msg.method === "tools/list") {
          childStdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "run_role" }] } })}\n`);
        } else if (msg.method === "tools/call") {
          childStdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "tok", progress: 1 } })}\n`
          );
          childStdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } })}\n`);
        }
      }
    });

    startLauncher({
      stdin: clientToLauncher,
      stdout: launcherToClient,
      stderr: launcherStderr,
      argv: [],
      env: { PLUGIN_ROOT: pluginDir },
      cwd: pluginDir,
      spawnFn: (cmd, args, opts) => {
        spawned.push({ cmd, args, cwd: opts.cwd });
        return fakeChild;
      },
      onExit: () => {},
    });

    const send = (m: Record<string, unknown>) => clientToLauncher.write(`${JSON.stringify(m)}\n`);
    const waitFor = async (pred: () => boolean) => {
      for (let i = 0; i < 50; i++) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error("timed out waiting for launcher response");
    };

    // 1. server/discover -> -32601
    send({ jsonrpc: "2.0", id: 1, method: "server/discover" });
    await waitFor(() => clientReceived.some((m) => m.id === 1));
    expect((clientReceived.find((m) => m.id === 1)?.error as { code?: number })?.code).toBe(-32601);

    // 2. initialize + notifications/initialized -> launcher asks client for roots/list
    send({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { roots: { listChanged: true } } } });
    await waitFor(() => clientReceived.some((m) => m.id === 2));
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    // Send tools/list immediately BEFORE replying to roots/list to test buffering!
    send({ jsonrpc: "2.0", id: 3, method: "tools/list" });

    await waitFor(() => clientReceived.some((m) => m.method === "roots/list"));
    const rootsReq = clientReceived.find((m) => m.method === "roots/list")!;
    send({ jsonrpc: "2.0", id: rootsReq.id, result: { roots: [{ uri: pathToFileURL(workspaceDir).href }] } });

    await waitFor(() => clientReceived.some((m) => m.id === 3));
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.cmd).toBe("sparra-run-mcp");
    expect(spawned[0]!.args).toEqual(["--root", workspaceDir]);
    expect((clientReceived.find((m) => m.id === 3)?.result as { tools?: Array<{ name: string }> })?.tools?.[0]?.name).toBe("run_role");

    // 3. tools/call + notifications/progress pass through transparently
    send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "run_role", arguments: {} } });
    await waitFor(() => clientReceived.some((m) => m.id === 4));
    expect(clientReceived.some((m) => m.method === "notifications/progress")).toBe(true);
    clientToLauncher.end();
  });

  it("a child whose stdin dies with EPIPE mid-write goes through the exit path, not an uncaught exception", async () => {
    const workspaceDir = mkTempDir();
    const clientToLauncher = new PassThrough();
    const launcherToClient = new PassThrough();
    const launcherStderr = new PassThrough();
    launcherToClient.resume();
    launcherStderr.resume();

    const epipe = (): NodeJS.ErrnoException => Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    let writeAttempts = 0;
    // The launcher's very first write (its internal `initialize`) fails like a pipe to a dead child.
    // No `error` listener is attached here — only the launcher's own may handle it.
    const childStdin = new Writable({
      write(_chunk, _enc, cb) {
        writeAttempts++;
        cb(epipe());
      },
    });
    const fakeChild = Object.assign(new EventEmitter(), {
      stdin: childStdin,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    }) as unknown as ChildProcess;

    const exits: number[] = [];
    startLauncher({
      stdin: clientToLauncher,
      stdout: launcherToClient,
      stderr: launcherStderr,
      argv: ["--root", workspaceDir],
      env: {},
      cwd: workspaceDir,
      spawnFn: () => fakeChild,
      onExit: (code: number) => {
        exits.push(code);
      },
    });

    const waitFor = async (pred: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error("timed out waiting for launcher");
    };
    const send = (m: Record<string, unknown>) => clientToLauncher.write(`${JSON.stringify(m)}\n`);

    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    // The init write errored and the stream tore down (its `close` follows the async `error`).
    await waitFor(() => writeAttempts === 1 && childStdin.closed);
    expect(childStdin.errored).toMatchObject({ code: "EPIPE" });

    // A second error on the dead stdin, then client close → `end()` on it — both must be absorbed.
    childStdin.emit("error", epipe());
    clientToLauncher.end();
    await new Promise((r) => setImmediate(r));
    expect(exits).toEqual([]);

    // The outcome is owned by the existing exit handler.
    fakeChild.emit("exit", 1);
    expect(exits).toEqual([1]);
  });
});
