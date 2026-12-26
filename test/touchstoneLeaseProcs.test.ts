import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import ts from "typescript";
// This suite spawns plain Node on plain JavaScript (no loader, no socket), so it runs under the judge
// sandbox too — deliberately NOT gated. The import keeps it on the single judge-env helper.
import { isJudgeSandbox } from "./helpers/judgeEnv.ts";

/**
 * Real-process proofs for Touchstone leases on a pool reservation (src/build/touchstoneLease.ts):
 * the release runs on a child's natural exit and on SIGTERM, and a hung `release` never holds the
 * exit for long. The children import a JavaScript copy of the modules transpiled into a temp dir
 * (CI also runs Node 20, which cannot import `.ts`) and find a FAKE `touchstone` — a node script
 * first on PATH that logs its argv and env. The real `touchstone` and `simctl` never run.
 */

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const NODE = process.execPath;
const U = "CCCCCCCC-0000-4000-8000-000000000003";
let work: string;

/** Transpile `rel` and every relative module its OUTPUT imports into `work`, `.ts` → `.js`. */
function transpileTree(rel: string, seen = new Set<string>()): void {
  if (seen.has(rel)) return;
  seen.add(rel);
  const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const out = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: rel,
  }).outputText;
  const deps: string[] = [];
  const js = out.replace(/(from\s+|import\s*\(\s*)(["'])(\.\.?\/[^"']+)\.ts\2/g, (_m, lead: string, q: string, spec: string) => {
    deps.push(path.join(path.dirname(rel), `${spec}.ts`));
    return `${lead}${q}${spec}.js${q}`;
  });
  const dest = path.join(work, rel.replace(/\.ts$/, ".js"));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, js);
  for (const d of deps) transpileTree(d, seen);
}

/** The fake `touchstone`: logs one JSON line per call; `release` sleeps when FAKE_TS_SLOW_RELEASE is set. */
const FAKE_TOUCHSTONE = (node: string) => `#!${node}
const fs = require("node:fs");
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_TS_LOG, JSON.stringify({ argv, lease: process.env.TOUCHSTONE_LEASE ?? null, wait: process.env.TOUCHSTONE_WAIT_DEVICE ?? null }) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
if (argv[0] === "--version") process.stdout.write("touchstone 2026.52.9\\n");
else if (argv[0] === "boot") out({ device: argv[1], bootedByTsd: true, alreadyBooted: false, info: {} });
else if (argv[0] === "hold") out({ leaseId: "L-proc-1", session: "s", epoch: 1, expiresAt: "later" });
else if (argv[0] === "release" && process.env.FAKE_TS_SLOW_RELEASE) setTimeout(() => out({ released: true }), 120000);
else out({ ok: true });
`;

const WORKER = `
import { reserveRunSimulator } from "./src/build/simulatorPool.js";

const [mode, dir] = process.argv.slice(2);
const say = (o) => process.stdout.write(JSON.stringify({ pid: process.pid, ...o }) + "\\n");
const U = "${U}";
const listing = JSON.stringify({ devices: { "iOS-26": [{ name: "Sim C", udid: U, isAvailable: true, state: "Shutdown" }] } });
const config = { exercise: { ios: { simulators: ["Sim C"], platform: "ios", simulatorEnv: "SIMULATOR", touchstone: "auto" } }, build: { env: {} } };
const sim = await reserveRunSimulator(config, {
  roleKind: "evaluator",
  deps: { dir, listDevices: () => ({ code: 0, stdout: listing }), log: () => {}, touchstone: { fallbackPath: "/nonexistent/Touchstone.app/touchstone", warn: () => {} } },
});
say({ ev: "acquired", lease: sim.config.build.env.TOUCHSTONE_LEASE ?? null, touchstone: sim.report.touchstone });
if (mode === "hold") setInterval(() => {}, 1000);
`;

interface Kid {
  proc: ChildProcess;
  lines: Array<Record<string, unknown>>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>;
}

function kid(mode: string, dir: string, extraEnv: Record<string, string> = {}): Kid {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${path.join(work, "fakebin")}${path.delimiter}${process.env.PATH ?? ""}`, FAKE_TS_LOG: path.join(dir, "ts.log"), ...extraEnv };
  delete env.SPARRA_TOUCHSTONE_DISCOVERY; // the child must FIND the fake on PATH
  delete env.TOUCHSTONE_WAIT_DEVICE;
  delete env.TOUCHSTONE_LEASE;
  const proc = spawn(NODE, [path.join(work, "worker.mjs"), mode, dir], { cwd: work, stdio: ["ignore", "pipe", "pipe"], env });
  const lines: Array<Record<string, unknown>> = [];
  let buf = "";
  proc.stdout!.on("data", (d: Buffer) => {
    buf += d.toString();
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.startsWith("{")) lines.push(JSON.parse(line) as Record<string, unknown>);
    }
  });
  proc.stderr!.on("data", (d: Buffer) => process.stderr.write(d));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>((res) =>
    proc.on("exit", (code, signal) => res({ code, signal, at: Date.now() }))
  );
  return { proc, lines, exited };
}

async function until(cond: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const tsLog = (dir: string): Array<{ argv: string[]; lease: string | null; wait: string | null }> =>
  fs.existsSync(path.join(dir, "ts.log"))
    ? fs.readFileSync(path.join(dir, "ts.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { argv: string[]; lease: string | null; wait: string | null })
    : [];

beforeAll(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-tsprocs-"));
  transpileTree("src/build/simulatorPool.ts");
  fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ type: "module" }));
  fs.writeFileSync(path.join(work, "worker.mjs"), WORKER);
  fs.mkdirSync(path.join(work, "fakebin"));
  // CommonJS for the fake: the work dir is `type: module`, so it lives one level outside it.
  fs.writeFileSync(path.join(work, "fakebin", "package.json"), JSON.stringify({ type: "commonjs" }));
  fs.writeFileSync(path.join(work, "fakebin", "touchstone"), FAKE_TOUCHSTONE(NODE), { mode: 0o755 });
});
afterAll(() => {
  fs.rmSync(work, { recursive: true, force: true });
});

describe("Touchstone lease — real processes with a fake touchstone on PATH", () => {
  it("runs under the judge sandbox too; children load only transpiled JavaScript", () => {
    expect(typeof isJudgeSandbox()).toBe("boolean");
    const files = fs.readdirSync(work, { recursive: true }).map(String);
    expect(files.some((f) => f.endsWith(".ts"))).toBe(false);
    expect(files).toContain(path.join("src", "build", "touchstoneLease.js"));
  });

  it("A11a: a child that acquires with a lease and returns from main exits by itself within 3 s, releasing the lease", async () => {
    const dir = fs.mkdtempSync(path.join(work, "return-"));
    const k = kid("return", dir);
    await until(() => k.lines.some((l) => l.ev === "acquired"));
    const t0 = Date.now();
    const x = await k.exited;
    expect(x.code).toBe(0);
    expect(x.at - t0).toBeLessThan(3_000);
    expect(k.lines[0]).toMatchObject({ lease: "L-proc-1", touchstone: { lease: true, booted: true } });
    const log = tsLog(dir);
    expect(log.map((l) => l.argv)).toEqual([
      ["--version"],
      ["boot", U, "--json"],
      ["hold", U, "--for", "10m", "--json"],
      ["release", "--lease", "L-proc-1"],
    ]);
    expect(log.every((l) => l.lease === null && l.wait === null)).toBe(true); // A6, through the real runner
    expect(fs.existsSync(path.join(dir, `${U}.json`))).toBe(false);
  }, 60_000);

  it("A11b: a SIGTERM'd holder exits within 10 s with `release --lease L` logged and its reservation file gone", async () => {
    const dir = fs.mkdtempSync(path.join(work, "term-"));
    const k = kid("hold", dir);
    await until(() => k.lines.some((l) => l.ev === "acquired"));
    expect(fs.existsSync(path.join(dir, `${U}.json`))).toBe(true);
    const t0 = Date.now();
    k.proc.kill("SIGTERM");
    const x = await k.exited;
    expect(x.signal).toBe("SIGTERM");
    expect(x.at - t0).toBeLessThan(10_000);
    expect(tsLog(dir).map((l) => l.argv)).toContainEqual(["release", "--lease", "L-proc-1"]);
    expect(fs.existsSync(path.join(dir, `${U}.json`))).toBe(false);
  }, 60_000);

  it("A11c: a `release` that hangs for 120 s still lets the SIGTERM'd child exit within 10 s, file gone", async () => {
    const dir = fs.mkdtempSync(path.join(work, "slow-"));
    const k = kid("hold", dir, { FAKE_TS_SLOW_RELEASE: "1" });
    await until(() => k.lines.some((l) => l.ev === "acquired"));
    const t0 = Date.now();
    k.proc.kill("SIGTERM");
    const x = await k.exited;
    expect(x.signal).toBe("SIGTERM");
    expect(x.at - t0).toBeLessThan(10_000);
    expect(tsLog(dir).map((l) => l.argv)).toContainEqual(["release", "--lease", "L-proc-1"]);
    expect(fs.existsSync(path.join(dir, `${U}.json`))).toBe(false);
  }, 60_000);
});
