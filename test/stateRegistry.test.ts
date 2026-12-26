import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { Paths } from "../src/paths.ts";
import { StateStore, type UnitWorktreeRecord } from "../src/state.ts";
// The process test spawns plain Node on plain JavaScript (no loader, no socket), so it runs under the
// judge sandbox too — deliberately NOT gated. The import keeps it on the single judge-env helper.
import { isJudgeSandbox } from "./helpers/judgeEnv.ts";

/**
 * `build.unitWorktrees` shared by several processes (src/state.ts): every store holds its own copy of
 * state.json, so a store loaded earlier must never drop an entry another one wrote since.
 */

let root: string;
let paths: Paths;
const rec = (n: string): UnitWorktreeRecord => ({ dir: `/w/${n}`, branch: `sparra/${n}`, src: "/w/src" });
const load = async (): Promise<StateStore> => (await StateStore.load(paths))!;
const names = async (): Promise<string[]> => Object.keys((await load()).data.build.unitWorktrees ?? {}).sort();
const leftovers = (): string[] => fs.readdirSync(path.dirname(paths.state)).filter((f) => f.startsWith("state.json."));

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-registry-"));
  paths = new Paths(root);
  await StateStore.create(paths, "greenfield").save();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("unit-worktree registry shared by several stores", () => {
  it("two stores loaded before either registered: both entries survive", async () => {
    const [a, b] = [await load(), await load()];
    await a.setUnitWorktree("p2-server", rec("p2-server"));
    await b.setUnitWorktree("p2-agent", rec("p2-agent"));
    expect(await names()).toEqual(["p2-agent", "p2-server"]);
    expect(Object.keys(b.data.build.unitWorktrees!).sort()).toEqual(["p2-agent", "p2-server"]); // memory follows
  });

  it("a plain save() from a stale store neither drops a new entry nor brings a removed one back", async () => {
    await (await load()).setUnitWorktree("old", rec("old"));
    const build = await load(); // a long build: knows only `old`
    const other = await load();
    await other.setUnitWorktree("new", rec("new"));
    await other.setUnitWorktree("old", null);
    build.data.build.branch = "sparra/build";
    await build.save();
    expect(await names()).toEqual(["new"]);
    expect((await load()).data.build.branch).toBe("sparra/build");
  });

  it("registering from a stale store keeps another process's build progress", async () => {
    const roleRun = await load();
    const build = await load();
    build.data.build.branch = "sparra/build";
    build.data.phase = "build";
    await build.save();
    await roleRun.setUnitWorktree("u1", rec("u1"));
    const now = await load();
    expect(now.data.phase).toBe("build");
    expect(now.data.build.branch).toBe("sparra/build");
    expect(await names()).toEqual(["u1"]);
  });

  it("a dead process's lock is taken over at once; nothing is left behind", async () => {
    fs.writeFileSync(`${paths.state}.lock`, "2147483646 crashed");
    const t0 = Date.now();
    await (await load()).setUnitWorktree("a", rec("a"));
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(await names()).toEqual(["a"]);
    expect(leftovers()).toEqual([]);
  });

  it("a live owner's lock is not taken because its file is old, only after ~10 s of watching it", { timeout: 60_000 }, async () => {
    const lock = `${paths.state}.lock`;
    fs.writeFileSync(lock, `${process.pid} suspended`);
    const old = new Date(Date.now() - 3_600_000); // the Mac slept for an hour mid-write
    fs.utimesSync(lock, old, old);
    const t0 = Date.now();
    await (await load()).setUnitWorktree("b", rec("b"));
    expect(Date.now() - t0).toBeGreaterThan(9_000);
    expect(await names()).toEqual(["b"]);
    expect(leftovers()).toEqual([]);
  });

  it("a symlinked state.json stays a link and its target is updated", async () => {
    const target = path.join(root, "elsewhere.json");
    fs.renameSync(paths.state, target);
    fs.symlinkSync(target, paths.state);
    const s = await load();
    await s.setUnitWorktree("a", rec("a"));
    await s.save();
    expect(fs.lstatSync(paths.state).isSymbolicLink()).toBe(true);
    expect(Object.keys(JSON.parse(fs.readFileSync(target, "utf8")).build.unitWorktrees)).toEqual(["a"]);
  });

  it("real processes registering at the same moment lose nothing", { timeout: 60_000 }, async () => {
    expect(typeof isJudgeSandbox()).toBe("boolean");
    // Plain JavaScript copies, so the children need no loader (CI's Node 20 cannot import `.ts`).
    const src = fileURLToPath(new URL("../src/", import.meta.url));
    for (const rel of ["state.ts", "util/io.ts"]) {
      const js = ts
        .transpileModule(fs.readFileSync(path.join(src, rel), "utf8"), {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        })
        .outputText.replace(/(from\s+["']\.[^"']+)\.ts(["'])/g, "$1.mjs$2");
      const dest = path.join(root, "js", rel.replace(/\.ts$/, ".mjs"));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, js);
    }
    const worker = path.join(root, "js", "worker.mjs");
    fs.writeFileSync(
      worker,
      `import fs from "node:fs";
import { StateStore } from "./state.mjs";
const [state, id, go] = process.argv.slice(2);
const store = await StateStore.load({ state });
fs.writeFileSync(go + "-ready-" + id, "");
while (!fs.existsSync(go)) await new Promise((r) => setTimeout(r, 2));
for (let i = 0; i < 10; i++) {
  await store.setUnitWorktree("u" + id + "-" + i, { dir: "/w", branch: "b", src: "/s" });
  await store.save();
}
`
    );
    const go = path.join(root, "go");
    const kids = [0, 1, 2, 3].map((id) => {
      const p = spawn(process.execPath, [worker, paths.state, String(id), go], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      p.stderr.on("data", (d) => (err += d));
      return new Promise<string>((res) => p.on("close", (code) => res(code === 0 ? "" : `exit ${code}: ${err}`)));
    });
    while ([0, 1, 2, 3].some((id) => !fs.existsSync(`${go}-ready-${id}`))) await new Promise((r) => setTimeout(r, 5));
    fs.writeFileSync(go, "");
    expect(await Promise.all(kids)).toEqual(["", "", "", ""]);
    expect(await names()).toHaveLength(40);
    expect(leftovers()).toEqual([]);
  });
});
