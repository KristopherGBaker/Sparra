import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cmdGc, type GcResult } from "../src/phases/gc.ts";
import { runCli } from "../src/cli.ts";
import { defaultConfig } from "../src/config.ts";
import { listBuildDirs } from "../src/build/buildDirs.ts";
import { createSandboxSessionEnv } from "../src/build/judgeScratch.ts";
import {
  TEMP_BUILD_DIR_BUDGET_MS,
  TEMP_BUILD_DIR_FOLDER_MAX_ENTRIES,
  TEMP_BUILD_DIR_MAX_ROWS,
  TEMP_BUILD_DIR_MIN_BYTES,
  TEMP_BUILD_DIR_ROOT_MAX_ENTRIES,
  TEMP_BUILD_DIRS_ROOTS_ENV,
  listTempBuildDirs,
  resolveTempRoots,
  type TempBuildDirDeps,
  type TempBuildDirStat,
} from "../src/build/tempBuildDirs.ts";

// Every root here is a fresh mkdtemp dir (realpath'd); big sizes are SPARSE files (apparent size only).
// The shared vitest setup turns the default roots off, so nothing here can reach the real /tmp.
const MB = 1024 * 1024;
const FLOOR = TEMP_BUILD_DIR_MIN_BYTES;
let tmp: string;
const noScratch = { scan: () => [], sizeOf: () => 0 };

function sparse(file: string, bytes: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  fs.truncateSync(file, bytes);
}
function mkdirs(...dirs: string[]): void {
  for (const d of dirs) fs.mkdirSync(d, { recursive: true });
}
/** Xcode derived-data markers in `dir` (each optional), plus a sparse `Build/blob.bin` of `bytes`. */
function derivedData(dir: string, bytes: number, markers: { moduleCache?: boolean; infoPlist?: boolean } = { moduleCache: true, infoPlist: true }): void {
  sparse(path.join(dir, "Build", "blob.bin"), bytes);
  if (markers.moduleCache) mkdirs(path.join(dir, "ModuleCache.noindex"));
  if (markers.infoPlist) fs.writeFileSync(path.join(dir, "info.plist"), "");
}
function freshRoot(name: string): string {
  const d = path.join(tmp, name);
  mkdirs(d);
  return d;
}
/** A real lstat whose uid is faked for `foreign` paths. */
function fakeUidLstat(foreign: string[]): (p: string) => TempBuildDirStat {
  const uid = process.getuid!();
  return (p) => {
    const st = fs.lstatSync(p);
    return {
      size: st.size,
      mtimeMs: st.mtimeMs,
      uid: foreign.includes(p) ? uid + 1 : st.uid,
      isDirectory: () => st.isDirectory(),
      isFile: () => st.isFile(),
      isSymbolicLink: () => st.isSymbolicLink(),
    };
  };
}
/** Run `fn` with the loggers on, returning its stdout text (ANSI colors stripped). */
function captureText(fn: () => unknown): string {
  let out = "";
  process.env.SPARRA_LOG_IN_TESTS = "1";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => {
    out += String(s);
    return true;
  });
  try {
    fn();
  } finally {
    spy.mockRestore();
    delete process.env.SPARRA_LOG_IN_TESTS;
  }
  return out.replace(/\x1b\[[0-9;]*m/g, "");
}
const gcJson = (deps: TempBuildDirDeps, extra: Parameters<typeof cmdGc>[2] = {}, opts: Parameters<typeof cmdGc>[1] = {}): GcResult =>
  cmdGc(defaultConfig(), { json: true, ...opts }, { ...noScratch, out: () => {}, tempBuildDirs: deps, ...extra });

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-gctemp-")));
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("temp-dir build folders: detection", () => {
  let root: string;
  beforeAll(() => {
    root = freshRoot("a1");
    derivedData(path.join(root, "dd1"), 900 * MB);
    sparse(path.join(root, "dd1", "node_modules", "x.bin"), 300 * MB); // nested: dd1 is listed once, not this
    sparse(path.join(root, "dd1", ".build", "x.bin"), 300 * MB);
    sparse(path.join(root, "proj", ".build", "debug", "x.bin"), 600 * MB);
    sparse(path.join(root, "node_modules", "pkg", "x.bin"), 400 * MB);
  });

  it("A1: cmdGc --json lists the three fixtures biggest first, with kind, size and lstat mtime; nothing under dd1", () => {
    const r = gcJson({ roots: [root] });
    expect(r.tempBuildDirs.map((d) => [path.relative(root, d.dir), d.kind])).toEqual([
      ["dd1", "xcode-derived-data"],
      ["proj/.build", "swiftpm"],
      ["node_modules", "name"],
    ]);
    const [dd1, spm, nm] = r.tempBuildDirs;
    expect(dd1!.sizeBytes).toBeGreaterThanOrEqual(1500 * MB);
    expect(spm!.sizeBytes).toBeGreaterThanOrEqual(600 * MB);
    expect(nm!.sizeBytes).toBeGreaterThanOrEqual(400 * MB);
    for (const d of r.tempBuildDirs) expect(d.mtimeMs).toBe(fs.lstatSync(d.dir).mtimeMs);
    expect(r.tempBuildDirs.filter((d) => d.dir.startsWith(path.join(root, "dd1") + path.sep))).toEqual([]);
    expect(r.tempBuildDirsPartial).toBe(false);
  });

  it("A2: recognised by content, not name; lookalikes are not listed", () => {
    const r2 = freshRoot("a2");
    derivedData(path.join(r2, "random-name-123"), FLOOR + 4 * MB);
    derivedData(path.join(r2, "ddA"), FLOOR + 3 * MB, { infoPlist: true });
    derivedData(path.join(r2, "ddB"), FLOOR + 2 * MB, { moduleCache: true });
    fs.mkdirSync(path.join(r2, "spm-xyz", "checkouts"), { recursive: true });
    fs.writeFileSync(path.join(r2, "spm-xyz", "workspace-state.json"), "{}");
    sparse(path.join(r2, "spm-xyz", "checkouts", "dep", "x.bin"), FLOOR + 1 * MB);
    // Lookalikes, all above the floor.
    derivedData(path.join(r2, "lookalike"), FLOOR + 5 * MB, {});
    sparse(path.join(r2, "lookalike2", "Build"), FLOOR + 5 * MB); // a FILE named Build
    fs.writeFileSync(path.join(r2, "lookalike2", "info.plist"), "");
    sparse(path.join(r2, "spm-lookalike", "workspace-state.json"), FLOOR + 5 * MB);

    const rows = listTempBuildDirs({ roots: [r2] }).rows;
    expect(rows.map((d) => [path.relative(r2, d.dir), d.kind])).toEqual([
      ["random-name-123", "xcode-derived-data"],
      ["ddA", "xcode-derived-data"],
      ["ddB", "xcode-derived-data"],
      ["spm-xyz", "swiftpm"],
    ]);
  });

  it("A3: one byte under the exported floor gets no row; at the floor it does", () => {
    const r3 = freshRoot("a3");
    derivedData(path.join(r3, "under"), FLOOR - 1);
    derivedData(path.join(r3, "at"), FLOOR);
    expect(listTempBuildDirs({ roots: [r3] }).rows.map((d) => path.basename(d.dir))).toEqual(["at"]);
    const doc = fs.readFileSync(new URL("../docs/configuration.md", import.meta.url), "utf8");
    expect(FLOOR).toBe(256 * MB);
    expect(doc).toContain("256 MB");
  });

  it("A4: a match one level below a folder is listed; two levels below is not", () => {
    const r4 = freshRoot("a4");
    derivedData(path.join(r4, "a", "b", "DerivedDataLike"), FLOOR + MB);
    derivedData(path.join(r4, "a", "dd"), FLOOR + MB);
    expect(listTempBuildDirs({ roots: [r4] }).rows.map((d) => path.relative(r4, d.dir))).toEqual(["a/dd"]);
  });
});

describe("temp-dir build folders: exclusions, roots, list-only", () => {
  it("A5: sprj-*, symlinks (both levels, and as a marker) and other-uid folders are neither listed nor descended into", () => {
    const r5 = freshRoot("a5");
    const outside = freshRoot("a5-outside");
    derivedData(path.join(outside, "bigdd"), 3 * FLOOR);
    const outsideBytes = 3 * FLOOR;
    derivedData(path.join(r5, "sprj-deadbeef"), FLOOR + MB);
    sparse(path.join(r5, "sprj-deadbeef", "node_modules", "x.bin"), FLOOR + MB);
    fs.symlinkSync(path.join(outside, "bigdd"), path.join(r5, "link"));
    derivedData(path.join(r5, "foreign"), FLOOR + MB);
    sparse(path.join(r5, "wrap-foreign", ".build", "x.bin"), FLOOR + MB);
    mkdirs(path.join(r5, "wrap"));
    fs.symlinkSync(path.join(outside, "bigdd"), path.join(r5, "wrap", "link"));
    mkdirs(path.join(r5, "ddSym"));
    fs.symlinkSync(path.join(outside, "bigdd", "Build"), path.join(r5, "ddSym", "Build"));
    fs.writeFileSync(path.join(r5, "ddSym", "info.plist"), "");
    // A listed match holding a link to the big outside dir: the link is counted at link size only.
    sparse(path.join(r5, "node_modules", "real.bin"), FLOOR + MB);
    fs.symlinkSync(path.join(outside, "bigdd"), path.join(r5, "node_modules", "ln"));

    const rows = listTempBuildDirs({ roots: [r5], lstat: fakeUidLstat([path.join(r5, "foreign"), path.join(r5, "wrap-foreign")]) }).rows;
    expect(rows.map((d) => path.relative(r5, d.dir))).toEqual(["node_modules"]);
    expect(rows[0]!.sizeBytes).toBeLessThan(FLOOR + 2 * MB);
    for (const d of rows) expect(d.sizeBytes).toBeLessThan(outsideBytes);
  });

  it("A6: two roots where one is a symlink to the other are scanned once", () => {
    const r6 = freshRoot("a6");
    derivedData(path.join(r6, "dd"), FLOOR + MB);
    fs.symlinkSync(r6, path.join(tmp, "a6-alias"));
    const rows = listTempBuildDirs({ roots: [path.join(tmp, "a6-alias"), r6] }).rows;
    expect(rows.map((d) => d.dir)).toEqual([path.join(r6, "dd")]);
  });

  it("A7: --yes deletes only the sprj-* orphan; every temp build folder stays with its contents", () => {
    const r7 = freshRoot("a7");
    derivedData(path.join(r7, "dd"), FLOOR + MB);
    sparse(path.join(r7, "node_modules", "x.bin"), FLOOR + MB);
    const orphan = path.join(r7, "sprj-0000aaaa");
    mkdirs(orphan);
    const r = gcJson(
      { roots: [r7] },
      { scan: () => [{ dir: orphan, state: "orphan", reason: "test", idleMs: 0 }], sizeOf: () => 0 },
      { yes: true }
    );
    expect(r.removed).toEqual([orphan]);
    expect(fs.existsSync(orphan)).toBe(false);
    expect(r.tempBuildDirs.length).toBe(2);
    for (const d of r.tempBuildDirs) expect(fs.existsSync(d.dir)).toBe(true);
    expect(fs.statSync(path.join(r7, "dd", "Build", "blob.bin")).size).toBe(FLOOR + MB);
    expect(fs.statSync(path.join(r7, "node_modules", "x.bin")).size).toBe(FLOOR + MB);
  });
});

describe("temp-dir build folders: gc output", () => {
  let root: string;
  beforeAll(() => {
    root = freshRoot("a8");
    derivedData(path.join(root, "dd"), 2 * FLOOR);
    sparse(path.join(root, "node_modules", "x.bin"), FLOOR + MB);
  });

  it("A8: text section — not Sparra's, check first, no rm, no 'made by Sparra'; rows biggest first with size, mtime, path", () => {
    let result!: GcResult;
    const text = captureText(() => {
      result = cmdGc(defaultConfig(), {}, { ...noScratch, tempBuildDirs: { roots: [root] } });
    });
    expect(text).toMatch(/not Sparra's to delete/);
    expect(text).toMatch(/check what made each one before removing it/);
    expect(text).not.toMatch(/(^|\s|`)rm\s/m);
    expect(text).not.toMatch(/(made|created|left) by Sparra|Sparra (made|created|left)/i);
    expect(text).not.toMatch(/PARTIAL/);
    const lines = result.tempBuildDirs.map((d) => {
      const at = text.indexOf(d.dir);
      expect(at, d.dir).toBeGreaterThan(-1);
      const line = text.slice(text.lastIndexOf("\n", at) + 1, text.indexOf("\n", at));
      expect(line).toContain(new Date(d.mtimeMs).toISOString().slice(0, 16));
      expect(line).toMatch(/\d+(\.\d+)? (MB|GB)/);
      return at;
    });
    expect(lines).toEqual([...lines].sort((a, b) => a - b));
    expect(result.tempBuildDirs.map((d) => path.basename(d.dir))).toEqual(["dd", "node_modules"]);
  });

  it("A8: PARTIAL when the budget ran out; no section at all when empty and not partial", () => {
    let t = 0;
    const partialText = captureText(() =>
      cmdGc(defaultConfig(), {}, { ...noScratch, tempBuildDirs: { roots: [root], now: () => (t += 1), budgetMs: 3 } })
    );
    expect(partialText).toMatch(/Big build folders in the temp dir.*PARTIAL/);
    const empty = freshRoot("a8-empty");
    const emptyText = captureText(() => cmdGc(defaultConfig(), {}, { ...noScratch, tempBuildDirs: { roots: [empty] } }));
    expect(emptyText).not.toMatch(/temp dir \(biggest first/);
    expect(emptyText).not.toMatch(/not Sparra's/);
  });

  it("A9: separate JSON fields; the existing fields equal what listBuildDirs alone gives", () => {
    const wt = freshRoot("a9-repo-unit-u1");
    sparse(path.join(wt, "node_modules", "x.bin"), 3 * MB);
    const registry = { u1: { dir: wt, branch: "sparra/u1", src: tmp } };
    const buildDeps = { verifyRecord: () => null, trackedFiles: () => [] };
    let out = "";
    const r = cmdGc(
      defaultConfig(),
      { json: true, unitWorktrees: registry },
      { ...noScratch, out: (s) => (out += s), buildDirs: buildDeps, tempBuildDirs: { roots: [root] } }
    );
    const parsed = JSON.parse(out);
    expect(Object.keys(parsed)).toEqual([
      "dryRun",
      "rows",
      "orphanBytes",
      "removed",
      "failed",
      "buildDirs",
      "buildDirsPartial",
      "removeCommands",
      "tempBuildDirs",
      "tempBuildDirsPartial",
    ]);
    const alone = listBuildDirs(registry, { deps: buildDeps });
    expect(parsed.buildDirs).toEqual(alone.rows);
    expect(parsed.buildDirsPartial).toBe(alone.partial);
    expect(parsed.removeCommands).toEqual(alone.removeCommands);
    expect(alone.rows.length).toBe(1);
    expect(parsed.tempBuildDirs).toEqual(r.tempBuildDirs);
    expect(parsed.tempBuildDirs.length).toBe(2);
  });

  it("A9/A13: runCli gc --json under the shared guard prints both fields and reads no real temp root", async () => {
    const project = freshRoot("a9-project");
    const fakeTmp = freshRoot("a9-tmp");
    const realRoots = [os.tmpdir(), fs.realpathSync(os.tmpdir()), "/tmp", fs.realpathSync("/tmp")];
    const read: string[] = [];
    const origReaddir = fs.readdirSync;
    const readSpy = vi.spyOn(fs, "readdirSync").mockImplementation(((p: fs.PathLike, o?: unknown) => {
      read.push(String(p));
      return (origReaddir as (p: fs.PathLike, o?: unknown) => unknown)(p, o);
    }) as typeof fs.readdirSync);
    let out = "";
    const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => {
      out += String(s);
      return true;
    });
    const prevTmp = process.env.TMPDIR;
    process.env.TMPDIR = fakeTmp; // the sprj-* scan reads os.tmpdir(): keep it on a fake dir too
    try {
      await runCli(["gc", "--json", "--root", project]);
    } finally {
      outSpy.mockRestore();
      readSpy.mockRestore();
      if (prevTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmp;
    }
    const parsed = JSON.parse(out.slice(out.indexOf("{")));
    expect(Array.isArray(parsed.tempBuildDirs)).toBe(true);
    expect(typeof parsed.tempBuildDirsPartial).toBe("boolean");
    for (const r of realRoots) expect(read, r).not.toContain(r);
  });

  it("A10: the temp listing's own budget runs out; the worktree listing in the same run keeps full sizes", () => {
    const wt = freshRoot("a10-repo-unit-u1");
    sparse(path.join(wt, "node_modules", "a.bin"), 3 * MB);
    sparse(path.join(wt, ".build", "b.bin"), 2 * MB);
    const r10 = freshRoot("a10");
    sparse(path.join(r10, "node_modules", "big-1.bin"), FLOOR + MB);
    sparse(path.join(r10, "node_modules", "big-2.bin"), FLOOR + MB);
    // One shared fake clock: it jumps far past any budget once the temp walk measures a big file.
    let t = 0;
    const now = () => t;
    const real = fakeUidLstat([]);
    const lstat = (p: string) => {
      const st = real(p);
      if (/big-\d\.bin$/.test(p)) t += 1e9;
      return st;
    };
    const r = gcJson(
      { roots: [r10], now, lstat },
      { buildDirs: { now, verifyRecord: () => null, trackedFiles: () => [] } },
      { unitWorktrees: { u1: { dir: wt, branch: "sparra/u1", src: tmp } } }
    );
    expect(r.tempBuildDirsPartial).toBe(true);
    expect(r.tempBuildDirs.length).toBe(1);
    expect(r.tempBuildDirs[0]!.partial).toBe(true);
    expect(r.tempBuildDirs[0]!.sizeBytes).toBe(FLOOR + MB); // one of the two files measured
    expect(r.buildDirsPartial).toBe(false);
    expect(r.buildDirs.map((d) => [d.rel, d.sizeBytes, d.partial])).toEqual([
      ["node_modules", 3 * MB, undefined],
      [".build", 2 * MB, undefined],
    ]);
  });
});

describe("temp-dir build folders: low-disk refusal and the root resolver", () => {
  const GB = 1024 ** 3;

  it("A12: createSandboxSessionEnv's refusal names the fake root's biggest build folder", () => {
    const r12 = freshRoot("a12");
    derivedData(path.join(r12, "big"), 3 * FLOOR);
    sparse(path.join(r12, "node_modules", "x.bin"), FLOOR + MB);
    const fakeTmp = freshRoot("a12-tmp");
    const cfg = defaultConfig();
    cfg.disk = { warnFreeGb: 50, minFreeGb: 10 };
    const prevTmp = process.env.TMPDIR;
    process.env.TMPDIR = fakeTmp;
    let message = "";
    try {
      createSandboxSessionEnv(cfg, fakeTmp, { freeFn: () => 1 * GB, tempHintDeps: { roots: [r12] } });
    } catch (e) {
      message = (e as Error).message;
    } finally {
      if (prevTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmp;
    }
    expect(message).toMatch(/Refusing to launch the role/);
    expect(message).toContain(`768.0 MB ${path.join(r12, "big")}`);
    expect(message).not.toContain(path.join(r12, "node_modules"));
    expect(message).toMatch(/not Sparra's to delete/);
    expect(fs.readdirSync(fakeTmp)).toEqual([]);
  });

  it("A13: with the shared guard and no injected roots, no root is read at all", () => {
    expect(process.env[TEMP_BUILD_DIRS_ROOTS_ENV]).toBe("off");
    const read: string[] = [];
    const r = listTempBuildDirs({ readdir: (p) => (read.push(p), fs.readdirSync(p)) });
    expect(r).toEqual({ rows: [], partial: false });
    expect(read).not.toContain(fs.realpathSync(os.tmpdir()));
    expect(read).not.toContain(fs.realpathSync("/tmp"));
    expect(read).toEqual([]);
    expect(resolveTempRoots()).toEqual([]);
  });

  it("A13: the default resolver — both roots when they differ, one when equal, a failing one skipped", () => {
    const real = (m: Record<string, string>) => (p: string) => {
      if (!(p in m)) throw new Error(`ENOENT ${p}`);
      return m[p]!;
    };
    expect(resolveTempRoots({ env: {}, tmpdir: () => "/fake/T", realpath: real({ "/fake/T": "/private/fake/T", "/tmp": "/private/tmp" }) })).toEqual([
      "/private/fake/T",
      "/private/tmp",
    ]);
    expect(resolveTempRoots({ env: {}, tmpdir: () => "/fake/T", realpath: real({ "/fake/T": "/same", "/tmp": "/same" }) })).toEqual(["/same"]);
    expect(resolveTempRoots({ env: {}, tmpdir: () => "/fake/T", realpath: real({ "/tmp": "/private/tmp" }) })).toEqual(["/private/tmp"]);
    expect(resolveTempRoots({ env: { [TEMP_BUILD_DIRS_ROOTS_ENV]: "off" }, tmpdir: () => "/fake/T", realpath: (p) => p })).toEqual([]);
  });
});

// A20: an in-memory temp tree (no real files) so a crowded root costs nothing to build.
interface FakeNode {
  dir: boolean;
  size: number;
  names: string[];
}
const FAKE_UID = 4242;
function fakeTree() {
  const nodes = new Map<string, FakeNode>();
  const add = (p: string, dir: boolean, size = 0): void => {
    if (nodes.has(p)) return;
    nodes.set(p, { dir, size, names: [] });
    const parent = path.dirname(p);
    if (parent !== p && nodes.has(parent)) nodes.get(parent)!.names.push(path.basename(p));
  };
  const tree = {
    lstatCalls: 0,
    readdirCalls: [] as string[],
    root(p: string) {
      add(p, true);
      return tree;
    },
    /** `p` and its missing parents below the root. */
    dir(p: string) {
      const parts = p.split("/");
      for (let i = 2; i <= parts.length; i++) add(parts.slice(0, i).join("/"), true);
      return tree;
    },
    file(p: string, size = 0) {
      tree.dir(path.dirname(p));
      add(p, false, size);
      return tree;
    },
    /** `n` plain 0-byte files `p-<i>` directly in `dir`. */
    plain(dir: string, n: number) {
      tree.dir(dir);
      for (let i = 0; i < n; i++) add(path.join(dir, `p-${String(i).padStart(6, "0")}`), false);
      return tree;
    },
    /** Xcode derived-data markers with a `bytes`-sized blob. */
    derived(dir: string, bytes: number) {
      tree.file(path.join(dir, "Build", "blob.bin"), bytes);
      return tree.file(path.join(dir, "info.plist"));
    },
    deps(roots: string[], extra: Partial<TempBuildDirDeps> = {}): TempBuildDirDeps {
      return {
        roots,
        realpath: (p) => p,
        uid: FAKE_UID,
        lstat: (p) => {
          tree.lstatCalls++;
          const n = nodes.get(p);
          if (!n) throw new Error(`ENOENT ${p}`);
          return { size: n.size, mtimeMs: 1_700_000_000_000, uid: FAKE_UID, isDirectory: () => n.dir, isFile: () => !n.dir, isSymbolicLink: () => false };
        },
        readdir: (p) => {
          tree.readdirCalls.push(p);
          const n = nodes.get(p);
          if (!n?.dir) throw new Error(`ENOTDIR ${p}`);
          return [...n.names];
        },
        ...extra,
      };
    },
  };
  return tree;
}

describe("temp-dir build folders: a crowded temp root doesn't hide the others (A20)", () => {
  it("one root over the per-root entry cap can't use up the other root's search, in either order", () => {
    const t = fakeTree().root("/A").plain("/A", TEMP_BUILD_DIR_ROOT_MAX_ENTRIES + 10).root("/B").derived("/B/dd", 2 * FLOOR);
    for (const roots of [
      ["/A", "/B"],
      ["/B", "/A"],
    ]) {
      const r = listTempBuildDirs(t.deps(roots));
      expect(
        r.rows.map((d) => [d.dir, d.kind]),
        roots.join(",")
      ).toEqual([["/B/dd", "xcode-derived-data"]]);
      expect(r.partial).toBe(true); // /A was cut at its cap
    }
  });

  it("every root's direct children are looked at before any second-level folder", () => {
    const t = fakeTree()
      .root("/A")
      .plain("/A/aaa-huge", 20_000)
      .plain("/A/bbb", 3)
      .derived("/A/zzz-dd", FLOOR)
      .root("/B")
      .plain("/B/aaa", 3)
      .file("/B/zzz/.build/x.bin", FLOOR);
    const r = listTempBuildDirs(t.deps(["/A", "/B"]));
    expect(r.rows.map((d) => d.dir).sort()).toEqual(["/A/zzz-dd", "/B/zzz/.build"]);
    expect(r.partial).toBe(false);
    const order = t.readdirCalls;
    const firstNested = Math.min(...["/A/aaa-huge", "/A/bbb", "/B/aaa", "/B/zzz"].map((p) => order.indexOf(p)));
    expect(firstNested).toBeGreaterThan(-1);
    expect(order.indexOf("/A")).toBeLessThan(firstNested);
    expect(order.indexOf("/B")).toBeLessThan(firstNested);
    // One folder from each root in turn: /B's first folder is read before /A's second.
    expect(order.indexOf("/B/aaa")).toBeLessThan(order.indexOf("/A/bbb"));
  });

  it("with a budget that ends during the second level, a match directly in a root behind a huge folder is still found", () => {
    const t = fakeTree().root("/A").plain("/A/aaa-huge", 20_000).derived("/A/zzz-dd", FLOOR);
    // Each lstat costs 1 ms: the root's own entries fit; the huge folder's 20,000 children don't.
    const r = listTempBuildDirs(t.deps(["/A"], { now: () => t.lstatCalls, budgetMs: 1_000 }));
    expect(r.partial).toBe(true);
    expect(t.lstatCalls).toBeLessThan(20_000); // the huge folder was cut short
    // Found and sized in the first pass, before the huge folder was opened.
    expect(r.rows.map((d) => [d.dir, d.sizeBytes, d.partial])).toEqual([["/A/zzz-dd", FLOOR, undefined]]);
    expect(t.readdirCalls.indexOf("/A/zzz-dd/Build")).toBeLessThan(t.readdirCalls.indexOf("/A/aaa-huge"));
  });

  it("a single folder over the per-folder cap can't hide a match in a sibling folder or in the root", () => {
    const t = fakeTree()
      .root("/A")
      .plain("/A/aaa-huge", TEMP_BUILD_DIR_FOLDER_MAX_ENTRIES + 10)
      .file("/A/mmm/.build/x.bin", FLOOR)
      .derived("/A/zzz-dd", 2 * FLOOR);
    const r = listTempBuildDirs(t.deps(["/A"]));
    expect(r.rows.map((d) => d.dir)).toEqual(["/A/zzz-dd", "/A/mmm/.build"]);
    expect(r.partial).toBe(true);
  });

  it("a real crowded temp dir (≈11,000 direct, 32,000 second-level, one folder of 16,700) is searched in full within the budget", () => {
    const t = fakeTree().root("/T").plain("/T", 10_900);
    t.plain("/T/folder-000", 16_700);
    for (let i = 1; i < 100; i++) t.plain(`/T/folder-${String(i).padStart(3, "0")}`, 155); // 99 × 155 = 15,345
    t.derived("/T/folder-000/zzz-dd", 2 * FLOOR).file("/T/folder-099/.build/x.bin", FLOOR).file("/T/zzz/node_modules/x.bin", FLOOR);
    t.derived("/T/zzzz-direct", 3 * FLOOR);
    // A fast lstat: 10 µs each on the clock, against the real default budget.
    const r = listTempBuildDirs(t.deps(["/T"], { now: () => t.lstatCalls * 0.01 }));
    expect(r.partial).toBe(false);
    expect(r.rows.map((d) => d.dir)).toEqual(["/T/zzzz-direct", "/T/folder-000/zzz-dd", "/T/folder-099/.build", "/T/zzz/node_modules"]);
    expect(t.lstatCalls * 0.01).toBeLessThan(TEMP_BUILD_DIR_BUDGET_MS);
    // The time budget is still the real bound: a slow lstat (1 ms each) stops the same search.
    t.lstatCalls = 0;
    const slow = listTempBuildDirs(t.deps(["/T"], { now: () => t.lstatCalls }));
    expect(slow.partial).toBe(true);
  });

  const headerOf = (text: string): string => text.split("\n").find((l) => l.includes("Big build folders in the temp dir")) ?? "";
  const gcText = (deps: TempBuildDirDeps): string => captureText(() => cmdGc(defaultConfig(), {}, { ...noScratch, tempBuildDirs: deps }));
  const expectHonestPartial = (header: string): void => {
    expect(header).toMatch(/PARTIAL/);
    expect(header).toMatch(/some folders may be missing/);
    expect(header).toMatch(/sizes may be lower bounds/);
    expect(header).not.toMatch(/time|budget/i);
  };

  it("PARTIAL text is true for an entry cap and for the row cap, and names no time budget", () => {
    const capped = fakeTree().root("/A").plain("/A", TEMP_BUILD_DIR_ROOT_MAX_ENTRIES + 1).derived("/A/aaa", FLOOR); // sorts before the cap
    const capHeader = headerOf(gcText(capped.deps(["/A"])));
    expectHonestPartial(capHeader);
    expect(capHeader.trimEnd().endsWith(":")).toBe(true); // rows follow

    const many = fakeTree().root("/R");
    for (let i = 0; i <= TEMP_BUILD_DIR_MAX_ROWS; i++) many.file(`/R/w${String(i).padStart(3, "0")}/node_modules/x.bin`, FLOOR + i);
    const listed = listTempBuildDirs(many.deps(["/R"]));
    expect(listed.rows.length).toBe(TEMP_BUILD_DIR_MAX_ROWS);
    expect(listed.partial).toBe(true);
    expectHonestPartial(headerOf(gcText(many.deps(["/R"]))));
  });

  it("PARTIAL text for a run out of time is the same honest text, and with no rows ends in a full stop, not a bare colon", () => {
    const t = fakeTree().root("/A").derived("/A/dd", 2 * FLOOR);
    let clock = 0;
    const header = headerOf(gcText(t.deps(["/A"], { now: () => (clock += 1e9) })));
    expectHonestPartial(header);
    expect(header.trimEnd().endsWith(":")).toBe(false);
    expect(header.trimEnd().endsWith(".")).toBe(true);
  });
});
