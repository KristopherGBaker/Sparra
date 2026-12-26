import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import ts from "typescript";
// This suite spawns plain Node on plain JavaScript (no loader, no socket), so it runs under the judge
// sandbox too — deliberately NOT gated. The import keeps it on the single judge-env helper.
import { isJudgeSandbox } from "./helpers/judgeEnv.ts";

/**
 * Real-process proofs for the simulator pool (src/build/simulatorPool.ts): atomic reservation under
 * contention, single-winner takeover of a dead owner, and release on SIGTERM after the holder's
 * process group has ended. The children import a JavaScript copy of the module (and its relative
 * imports) transpiled into a temp dir first, because CI also runs Node 20, which cannot import `.ts`.
 */

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const NODE = process.execPath;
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

const WORKER = `
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { acquireSimulator, tryReserve } from "./src/build/simulatorPool.js";
import { spawnGroup } from "./src/util/procGroup.js";

const [mode, dir, arg] = process.argv.slice(2);
const say = (o) => process.stdout.write(JSON.stringify({ pid: process.pid, ...o }) + "\\n");
const waitFor = async (f) => { while (!fs.existsSync(f)) await new Promise((r) => setTimeout(r, 5)); };
const A = { name: "iPhone 16e", udid: "CCCCCCCC-0000-4000-8000-000000000003" };
const B = { name: "iPad Air", udid: "EEEEEEEE-0000-4000-8000-000000000005" };

if (mode === "contend") {
  fs.writeFileSync(path.join(dir, "ready-" + process.pid), "");
  await waitFor(path.join(dir, "go"));
  let waited = false;
  const r = await acquireSimulator([A, B], { role: "generator" }, { dir, pollMs: 100, maxWaitMs: 120000, log: (m) => { if (m.includes("waiting")) waited = true; } });
  let violation = false;
  try { fs.mkdirSync(path.join(dir, "probe-" + r.udid)); } catch { violation = true; }
  say({ ev: "acquired", udid: r.udid, waited, violation });
  await new Promise((res) => setTimeout(res, Number(arg)));
  fs.rmSync(path.join(dir, "probe-" + r.udid), { recursive: true, force: true });
  r.release();
  say({ ev: "released", udid: r.udid });
} else if (mode === "takeover") {
  fs.writeFileSync(path.join(dir, "ready-" + process.pid), "");
  await waitFor(path.join(dir, "go"));
  const r = tryReserve(A, { role: "evaluator" }, { dir });
  say({ ev: "took", ok: r.ok, token: r.ok ? r.token : null });
  await waitFor(path.join(dir, "done"));
} else if (mode === "hold") {
  const r = await acquireSimulator([A], { role: "evaluator" }, { dir });
  const child = spawnGroup(spawn, process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  say({ ev: "holding", udid: r.udid, child: child.pid });
  setInterval(() => {}, 1000);
} else if (mode === "wait") {
  const p = acquireSimulator([A], { role: "generator" }, { dir, pollMs: 50, maxWaitMs: 120000, log: (m) => { if (m.includes("waiting")) say({ ev: "waiting" }); } });
  await p;
  say({ ev: "acquired" });
}
`;

interface Kid {
  proc: ChildProcess;
  lines: Array<Record<string, unknown>>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function kid(mode: string, dir: string, arg = ""): Kid {
  const proc = spawn(NODE, [path.join(work, "worker.mjs"), mode, dir, arg], { cwd: work, stdio: ["ignore", "pipe", "pipe"] });
  const lines: Array<Record<string, unknown>> = [];
  let buf = "";
  proc.stdout!.on("data", (d: Buffer) => {
    buf += d.toString();
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      lines.push(JSON.parse(buf.slice(0, i)) as Record<string, unknown>);
      buf = buf.slice(i + 1);
    }
  });
  proc.stderr!.on("data", (d: Buffer) => process.stderr.write(d));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => proc.on("exit", (code, signal) => res({ code, signal })));
  return { proc, lines, exited };
}

async function until(cond: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const readyCount = (dir: string) => fs.readdirSync(dir).filter((n) => n.startsWith("ready-")).length;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

beforeAll(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-simprocs-"));
  transpileTree("src/build/simulatorPool.ts");
  fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ type: "module" }));
  fs.writeFileSync(path.join(work, "worker.mjs"), WORKER);
});
afterAll(() => {
  fs.rmSync(work, { recursive: true, force: true });
});

describe("simulator pool — real concurrent processes", () => {
  it("A27: runs under the judge sandbox too, and the children load only transpiled JavaScript", () => {
    expect(typeof isJudgeSandbox()).toBe("boolean");
    const files = fs.readdirSync(work, { recursive: true }).map(String);
    expect(files.some((f) => f.endsWith(".ts"))).toBe(false);
    expect(files).toContain(path.join("src", "build", "simulatorPool.js"));
  });

  it("A5: 4 processes on a 2-simulator pool — never two holders, 2 win at once, the rest wait and then win", async () => {
    const dir = fs.mkdtempSync(path.join(work, "contend-"));
    const kids = Array.from({ length: 4 }, () => kid("contend", dir, "1500"));
    await until(() => readyCount(dir) === 4);
    fs.writeFileSync(path.join(dir, "go"), "");
    const results = await Promise.all(kids.map((k) => k.exited));
    expect(results.every((r) => r.code === 0)).toBe(true);
    const acquired = kids.flatMap((k) => k.lines.filter((l) => l.ev === "acquired"));
    expect(acquired).toHaveLength(4);
    expect(acquired.some((a) => a.violation)).toBe(false);
    expect(acquired.filter((a) => !a.waited)).toHaveLength(2);
    expect(acquired.filter((a) => a.waited)).toHaveLength(2);
    expect(fs.readdirSync(dir).filter((n) => n.endsWith(".json"))).toEqual([]);
  }, 90_000);

  it("A6: ≥3 processes find one dead owner — exactly one takes over, over 10 trials, and its record survives", async () => {
    const dead = spawnSync(NODE, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    const deadPid = Number(dead.stdout);
    expect(alive(deadPid)).toBe(false);
    for (let trial = 0; trial < 10; trial++) {
      const dir = fs.mkdtempSync(path.join(work, `take-${trial}-`));
      const file = path.join(dir, "CCCCCCCC-0000-4000-8000-000000000003.json");
      fs.writeFileSync(file, JSON.stringify({ v: 1, udid: "x", name: "x", pid: deadPid, host: os.hostname(), token: "stale", createdAt: "t" }));
      const kids = Array.from({ length: 4 }, () => kid("takeover", dir));
      await until(() => readyCount(dir) === 4);
      fs.writeFileSync(path.join(dir, "go"), "");
      await until(() => kids.every((k) => k.lines.length > 0));
      const took = kids.map((k) => k.lines[0]!);
      const winners = took.filter((t) => t.ok);
      expect(winners, `trial ${trial}`).toHaveLength(1);
      expect((JSON.parse(fs.readFileSync(file, "utf8")) as { token: string }).token).toBe(winners[0]!.token);
      fs.writeFileSync(path.join(dir, "done"), "");
      await Promise.all(kids.map((k) => k.exited));
      expect((JSON.parse(fs.readFileSync(file, "utf8")) as { token: string }).token).toBe(winners[0]!.token);
    }
  }, 120_000);

  it("A9: SIGTERM to a holder ends its group child, then removes its file; a SIGTERM'd waiter exits and leaves the holder's file", async () => {
    const dir = fs.mkdtempSync(path.join(work, "signal-"));
    const holder = kid("hold", dir);
    await until(() => holder.lines.some((l) => l.ev === "holding"));
    const childPid = holder.lines[0]!.child as number;
    const file = path.join(dir, "CCCCCCCC-0000-4000-8000-000000000003.json");
    const holderToken = (JSON.parse(fs.readFileSync(file, "utf8")) as { token: string }).token;
    expect(alive(childPid)).toBe(true);

    const waiter = kid("wait", dir);
    await until(() => waiter.lines.some((l) => l.ev === "waiting"));
    const t0 = Date.now();
    waiter.proc.kill("SIGTERM");
    const w = await waiter.exited;
    expect(w.signal).toBe("SIGTERM");
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect((JSON.parse(fs.readFileSync(file, "utf8")) as { token: string }).token).toBe(holderToken);

    holder.proc.kill("SIGTERM");
    const h = await holder.exited;
    expect(h.signal).toBe("SIGTERM");
    await until(() => !alive(childPid), 10_000);
    expect(fs.existsSync(file)).toBe(false);
  }, 60_000);
});
