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
 * Real-process proofs for the machine-wide gate slot (src/build/gateSlot.ts), mirroring
 * simulatorPoolProcs.test.ts: single-winner takeover of a SIGKILLed holder, and release on every exit
 * path (normal return, a thrown command, SIGTERM/SIGINT after the holder's gate group ended) while a
 * signalled waiter leaves the holder's file alone. The children import a JavaScript copy of the
 * module (and its relative imports) transpiled into a temp dir, because CI also runs Node 20.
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
import path from "node:path";
import { spawn } from "node:child_process";
import { acquireGateSlot, withGateSlot } from "./src/build/gateSlot.js";
import { spawnGroup } from "./src/util/procGroup.js";

const [mode, dir] = process.argv.slice(2);
const on = { build: { serialGates: true } };
const say = (o) => process.stdout.write(JSON.stringify({ pid: process.pid, ...o }) + "\\n");
const waitFor = async (f) => { while (!fs.existsSync(f)) await new Promise((r) => setTimeout(r, 5)); };
const slotToken = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, "slot.json"), "utf8")).token; } catch { return null; } };
const base = { dir, env: {}, log: () => {}, warn: () => {} };

if (mode === "hold") {
  await acquireGateSlot(base);
  const child = spawnGroup(spawn, process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  say({ ev: "holding", child: child.pid, token: slotToken() });
  setInterval(() => {}, 1000);
} else if (mode === "race") {
  fs.writeFileSync(path.join(dir, "ready-" + process.pid), "");
  await waitFor(path.join(dir, "go"));
  const lease = await acquireGateSlot({ ...base, pollMs: 10, maxWaitMs: 1500 });
  say({ ev: "took", expired: lease.result.expired === true, token: lease.result.expired ? null : slotToken() });
  await waitFor(path.join(dir, "done"));
  lease.release();
} else if (mode === "wait") {
  await acquireGateSlot({ ...base, pollMs: 20, maxWaitMs: 120000, onWaiting: () => say({ ev: "waiting" }) });
  say({ ev: "acquired" });
} else if (mode === "run") {
  await withGateSlot(on, async () => say({ ev: "running", token: slotToken() }), base);
  say({ ev: "done" });
} else if (mode === "throw") {
  try {
    await withGateSlot(on, async () => { say({ ev: "running", token: slotToken() }); throw new Error("gate broke"); }, base);
  } catch (e) {
    say({ ev: "caught", message: e.message });
  }
}
`;

interface Kid {
  proc: ChildProcess;
  lines: Array<Record<string, unknown>>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function kid(mode: string, dir: string): Kid {
  // The children must not inherit this suite's slot env: each test names its own dir explicitly.
  const env = { ...process.env };
  delete env.SPARRA_GATE_SLOT_HELD;
  const proc = spawn(NODE, [path.join(work, "worker.mjs"), mode, dir], { cwd: work, stdio: ["ignore", "pipe", "pipe"], env });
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
const tickets = (dir: string) => fs.readdirSync(dir).filter((n) => n.startsWith("wait-"));
const tokenOf = (file: string) => (JSON.parse(fs.readFileSync(file, "utf8")) as { token: string }).token;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

beforeAll(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-gateslotprocs-"));
  transpileTree("src/build/gateSlot.ts");
  transpileTree("src/util/procGroup.ts");
  fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ type: "module" }));
  fs.writeFileSync(path.join(work, "worker.mjs"), WORKER);
});
afterAll(() => {
  fs.rmSync(work, { recursive: true, force: true });
});

describe("gate slot — real concurrent processes", () => {
  it("A16: runs under the judge sandbox too, and the children load only transpiled JavaScript", () => {
    expect(typeof isJudgeSandbox()).toBe("boolean");
    const files = fs.readdirSync(work, { recursive: true }).map(String);
    expect(files.some((f) => f.endsWith(".ts"))).toBe(false);
    expect(files).toContain(path.join("src", "build", "gateSlot.js"));
    expect(files).toContain(path.join("src", "build", "reservation.js"));
  });

  it("A8: a SIGKILLed holder, ≥3 racing waiters — exactly one takes over, over 10 trials, and its record survives", async () => {
    for (let trial = 0; trial < 10; trial++) {
      const dir = fs.mkdtempSync(path.join(work, `take-${trial}-`));
      const file = path.join(dir, "slot.json");
      const holder = kid("hold", dir);
      await until(() => holder.lines.some((l) => l.ev === "holding"));
      const groupChild = holder.lines[0]!.child as number;
      holder.proc.kill("SIGKILL"); // no cleanup runs: the record stays behind with a dead pid
      expect((await holder.exited).signal).toBe("SIGKILL");
      try {
        process.kill(-groupChild, "SIGKILL"); // the orphaned gate group (its leader died without teardown)
      } catch {
        // already gone
      }
      expect(fs.existsSync(file)).toBe(true);

      const kids = Array.from({ length: 4 }, () => kid("race", dir));
      await until(() => readyCount(dir) === 4);
      fs.writeFileSync(path.join(dir, "go"), "");
      await until(() => kids.every((k) => k.lines.length > 0));
      const took = kids.map((k) => k.lines[0]!);
      const winners = took.filter((t) => !t.expired);
      expect(winners, `trial ${trial}`).toHaveLength(1);
      expect(took.filter((t) => t.expired), `trial ${trial}`).toHaveLength(3);
      expect(tokenOf(file)).toBe(winners[0]!.token);
      fs.writeFileSync(path.join(dir, "done"), "");
      const exits = await Promise.all(kids.map((k) => k.exited));
      expect(exits.every((e) => e.code === 0)).toBe(true);
      expect(fs.existsSync(file)).toBe(false); // the winner released it on its way out
      expect(tickets(dir)).toEqual([]);
    }
  }, 180_000);

  it("A9: a normal return and a thrown command both leave no slot file (and no ticket)", async () => {
    for (const mode of ["run", "throw"]) {
      const dir = fs.mkdtempSync(path.join(work, `${mode}-`));
      const k = kid(mode, dir);
      const e = await k.exited;
      expect(e.code).toBe(0);
      expect(k.lines[0]).toMatchObject({ ev: "running" });
      expect(typeof k.lines[0]!.token).toBe("string");
      expect(k.lines[1]).toMatchObject(mode === "run" ? { ev: "done" } : { ev: "caught", message: "gate broke" });
      expect(fs.readdirSync(dir).filter((n) => n.endsWith(".json"))).toEqual([]);
    }
  }, 60_000);

  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    it(`A9: ${sig} to a holder ends its gate group, then removes its slot file; a signalled waiter leaves the holder's file`, async () => {
      const dir = fs.mkdtempSync(path.join(work, `signal-${sig}-`));
      const file = path.join(dir, "slot.json");
      const holder = kid("hold", dir);
      await until(() => holder.lines.some((l) => l.ev === "holding"));
      const childPid = holder.lines[0]!.child as number;
      const holderToken = holder.lines[0]!.token as string;
      expect(tokenOf(file)).toBe(holderToken);
      expect(alive(childPid)).toBe(true);

      const waiter = kid("wait", dir);
      await until(() => waiter.lines.some((l) => l.ev === "waiting"));
      expect(tickets(dir)).toHaveLength(1);
      waiter.proc.kill(sig);
      const w = await waiter.exited;
      expect(w.signal).toBe(sig);
      expect(waiter.lines.some((l) => l.ev === "acquired")).toBe(false);
      expect(tokenOf(file)).toBe(holderToken);
      expect(tickets(dir)).toEqual([]); // the waiter removed only its own ticket

      holder.proc.kill(sig);
      const h = await holder.exited;
      expect(h.signal).toBe(sig);
      await until(() => !alive(childPid), 10_000);
      expect(fs.existsSync(file)).toBe(false);
    }, 60_000);
  }
});
