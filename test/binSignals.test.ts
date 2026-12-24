import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { describeRealBin } from "./helpers/judgeEnv.ts";

/**
 * rr-procs: the `bin/*.mjs` launchers run their tsx child ASYNC, forward SIGTERM/SIGINT/SIGHUP, and
 * leave with the child's code (or its signal). The first block drives the shared helper
 * (`bin/lib/launch.mjs`) with a plain `node` child — no tsx, no IPC socket — so it runs under the
 * judge sandbox too. The `describeRealBin` block is the real-tsx smoke. Every signal a test sends goes
 * to a process the test itself started.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const launchUrl = pathToFileURL(path.join(root, "bin/lib/launch.mjs")).href;
const posix = process.platform !== "win32";

const started: ChildProcess[] = [];
const extraPids: number[] = [];
const tmpDirs: string[] = [];

afterEach(() => {
  for (const c of started.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  for (const pid of extraPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitFor(pred: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return pred();
}

function exitOf(c: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (c.exitCode !== null || c.signalCode !== null) return Promise.resolve({ code: c.exitCode, signal: c.signalCode });
  return new Promise((r) => c.on("exit", (code, signal) => r({ code, signal })));
}

/**
 * A driver that launches `node child.mjs <mode>` through the helper, plus the child. The child
 * writes its pid to `child.pid`, then behaves per mode:
 *   record → on any forwarded signal, write its name to `got` and exit 0
 *   code:N → exit N at once
 *   die    → no handlers; wait to be killed
 *   stdin  → exit 0 when stdin ends
 */
function rig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "binsig-"));
  tmpDirs.push(dir);
  const child = path.join(dir, "child.mjs");
  fs.writeFileSync(
    child,
    [
      `import fs from "node:fs";`,
      `const dir = ${JSON.stringify(dir)};`,
      `const mode = process.argv[2];`,
      `fs.writeFileSync(dir + "/child.pid", String(process.pid));`,
      `if (mode === "record") for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => { fs.writeFileSync(dir + "/got", s); process.exit(0); });`,
      `if (mode.startsWith("code:")) process.exit(Number(mode.slice(5)));`,
      `if (mode === "stdin") { process.stdin.resume(); process.stdin.on("end", () => process.exit(0)); }`,
      `else setInterval(() => {}, 1000);`,
    ].join("\n")
  );
  const driver = path.join(dir, "driver.mjs");
  fs.writeFileSync(
    driver,
    `import { launch } from ${JSON.stringify(launchUrl)};\nlaunch(process.execPath, [${JSON.stringify(child)}, ...process.argv.slice(2)]);\n`
  );
  const run = (mode: string, stdin: "ignore" | "pipe" = "ignore") => {
    const c = spawn(process.execPath, [driver, mode], { stdio: [stdin, "ignore", "inherit"] });
    started.push(c);
    return c;
  };
  const childPid = async () => {
    const f = path.join(dir, "child.pid");
    await waitFor(() => fs.existsSync(f) && fs.readFileSync(f, "utf8").trim() !== "", 10_000);
    const pid = Number(fs.readFileSync(f, "utf8"));
    extraPids.push(pid);
    return pid;
  };
  const got = () => {
    const f = path.join(dir, "got");
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : undefined;
  };
  return { run, childPid, got };
}

describe.skipIf(!posix)("bin launcher helper — plain node child (judge-runnable)", () => {
  for (const [sig, asSent] of [
    ["SIGTERM", "SIGTERM"],
    ["SIGINT", "SIGINT"],
    ["SIGHUP", "SIGTERM"], // tsx has no SIGHUP relay, so the helper sends SIGTERM in its place
  ] as const) {
    it(`forwards ${sig} sent to the wrapper alone (as ${asSent}) and exits with the child's code`, async () => {
      const r = rig();
      const w = r.run("record");
      const pid = await r.childPid();
      w.kill(sig);
      const { code, signal } = await exitOf(w);
      expect(r.got()).toBe(asSent);
      expect(signal).toBeNull();
      expect(code).toBe(0);
      expect(await waitFor(() => !alive(pid), 5_000)).toBe(true);
    }, 20_000);
  }

  it("exits 0 / nonzero with the child's own exit code", async () => {
    const r0 = rig();
    expect(await exitOf(r0.run("code:0"))).toEqual({ code: 0, signal: null });
    const r3 = rig();
    expect(await exitOf(r3.run("code:3"))).toEqual({ code: 3, signal: null });
  }, 20_000);

  it("re-raises the child's terminating signal on itself", async () => {
    const r = rig();
    const w = r.run("die");
    const pid = await r.childPid();
    w.kill("SIGTERM");
    const { code, signal } = await exitOf(w);
    expect(signal === "SIGTERM" || code === 143).toBe(true);
    expect(await waitFor(() => !alive(pid), 5_000)).toBe(true);
  }, 20_000);

  it("stdin EOF reaches the child (inherited stdio), which ends the wrapper", async () => {
    const r = rig();
    const w = r.run("stdin", "pipe");
    await r.childPid();
    w.stdin!.end();
    expect(await exitOf(w)).toEqual({ code: 0, signal: null });
  }, 20_000);

  it("no bin uses spawnSync, and all four go through the shared async launcher", () => {
    for (const b of ["sparra.mjs", "sparra-run-mcp.mjs", "sparra-bridge.mjs", "sparra-bridge-setup.mjs"]) {
      const src = fs.readFileSync(path.join(root, "bin", b), "utf8");
      expect(src, b).not.toContain("spawnSync");
      expect(src, b).toMatch(/import \{[^}]*\blaunch\b[^}]*\} from "\.\/lib\/launch\.mjs"/);
    }
    const helper = fs.readFileSync(path.join(root, "bin/lib/launch.mjs"), "utf8");
    expect(helper).toMatch(/spawn\(command, args, \{ stdio: "inherit" \}\)/);
    expect(helper).not.toContain("spawnSync");
  });
});

describeRealBin("real bins over tsx (POSIX)", () => {
  /** A NODE_OPTIONS preload that, in the Sparra node process only, records its pid and holds it open
   *  — so a short-lived CLI command becomes a long-running one without any model call. The tsx CLI
   *  process records its own pid too. */
  function holdPreload() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "binreal-"));
    tmpDirs.push(dir);
    const preload = path.join(dir, "hold.mjs");
    fs.writeFileSync(
      preload,
      [
        `import fs from "node:fs";`,
        `const a = process.argv[1] ?? "";`,
        `fs.appendFileSync(${JSON.stringify(dir)} + "/argv.log", JSON.stringify(process.argv) + "\\n");`,
        `if (/(tsx[\\\\/]dist[\\\\/]cli\\.mjs|\\.bin[\\\\/]tsx)$/.test(a)) fs.writeFileSync(${JSON.stringify(dir)} + "/tsx.pid", String(process.pid));`,
        `if (/src[\\\\/]cli\\.ts$/.test(a)) { fs.writeFileSync(${JSON.stringify(dir)} + "/cli.pid", String(process.pid)); setInterval(() => {}, 1000); await new Promise(() => {}); }`,
      ].join("\n")
    );
    const pidOf = async (name: string) => {
      const f = path.join(dir, name);
      const seen = await waitFor(() => fs.existsSync(f) && fs.readFileSync(f, "utf8").trim() !== "", 20_000);
      const log = path.join(dir, "argv.log");
      expect(seen, `${name} never written; argv seen: ${fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "(none)"}`).toBe(true);
      const pid = Number(fs.readFileSync(f, "utf8"));
      extraPids.push(pid);
      return pid;
    };
    return { env: { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` }, pidOf };
  }

  it.skipIf(!posix)("SIGTERM to the sparra.mjs WRAPPER only ends its tsx child (and the CLI under it)", async () => {
    const h = holdPreload();
    const w = spawn(process.execPath, [path.join(root, "bin/sparra.mjs"), "status"], { stdio: ["ignore", "ignore", "ignore"], env: h.env });
    started.push(w);
    const tsxPid = await h.pidOf("tsx.pid");
    const cliPid = await h.pidOf("cli.pid");
    expect(alive(tsxPid) && alive(cliPid)).toBe(true);
    w.kill("SIGTERM");
    const { code, signal } = await exitOf(w);
    expect(await waitFor(() => !alive(tsxPid), 5_000)).toBe(true);
    expect(await waitFor(() => !alive(cliPid), 5_000)).toBe(true);
    expect(signal === "SIGTERM" || code === 143).toBe(true);
  }, 40_000);

  it("`sparra.mjs --help` exits 0 and `sparra.mjs conduct` exits 1, as before", async () => {
    const help = spawn(process.execPath, [path.join(root, "bin/sparra.mjs"), "--help"], { stdio: "ignore" });
    started.push(help);
    expect((await exitOf(help)).code).toBe(0);
    const conduct = spawn(process.execPath, [path.join(root, "bin/sparra.mjs"), "conduct"], { stdio: "ignore" });
    started.push(conduct);
    expect((await exitOf(conduct)).code).toBe(1);
  }, 40_000);

  it.skipIf(!posix)("closing the MCP server's stdin ends the wrapper and its tsx child within 5 s", async () => {
    const h = holdPreload();
    const w = spawn(process.execPath, [path.join(root, "bin/sparra-run-mcp.mjs")], { stdio: ["pipe", "ignore", "ignore"], env: h.env });
    started.push(w);
    const tsxPid = await h.pidOf("tsx.pid");
    // Give the server a moment to start reading stdin before the EOF.
    await new Promise((r) => setTimeout(r, 1_500));
    const t0 = Date.now();
    w.stdin!.end();
    await exitOf(w);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(await waitFor(() => !alive(tsxPid), 5_000)).toBe(true);
  }, 40_000);
});
