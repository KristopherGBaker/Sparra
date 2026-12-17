import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  snapshotArtifact,
  enforceArtifactIntegrity,
  isBuildCachePath,
  isBuildOutputDirSegment,
  isScratchDepSymlink,
  realIntegrityDeps,
  type IntegrityDeps,
} from "../src/build/integrity.ts";
import { integrityWriteClause, isSubmoduleEntry, splitIntegrityEntries, type SubmoduleState } from "../src/build/integrity.ts";
import { spawnSync } from "node:child_process";
import { addWipWorktree } from "../src/util/git.ts";
import { makeSubmoduleFixture, isolatedGitEnv, type SubmoduleFixture } from "./helpers/submoduleFixture.ts";

/** An in-memory fake IntegrityDeps so the guard is exercised with no real git/fs.
 *  `tracked` is the artifact surface (what `git ls-files …` would list, relative to ws).
 *  `files` is the on-disk content keyed by RELPATH (the test mutates this to simulate the
 *  evaluator writing during the exercise). */
function fakeDeps(ws: string, initial: Record<string, string | Buffer>, tracked: string[]) {
  const files = new Map<string, Buffer>(
    Object.entries(initial).map(([k, v]) => [k, Buffer.isBuffer(v) ? v : Buffer.from(v)])
  );
  const rel = (abs: string) => path.relative(ws, abs);
  const writes: string[] = [];
  const removes: string[] = [];
  const reads: string[] = [];
  const deps: IntegrityDeps = {
    // The surface = tracked names that still exist, PLUS any new (injected) non-ignored file.
    listArtifactFiles: () => {
      const set = new Set<string>(tracked.filter((t) => files.has(t)));
      for (const k of files.keys()) if (!IGNORED.some((ig) => k.startsWith(ig))) set.add(k);
      return [...set];
    },
    readFile: (abs) => {
      reads.push(rel(abs));
      return files.has(rel(abs)) ? files.get(rel(abs))! : null;
    },
    writeFile: (abs, content) => {
      writes.push(rel(abs));
      files.set(rel(abs), content);
    },
    removeFile: (abs) => {
      removes.push(rel(abs));
      files.delete(rel(abs));
    },
  };
  return { deps, files, writes, removes, reads };
}

// Scratch the lister would never surface (gitignored): node_modules, .vite-temp, coverage.
const IGNORED = ["node_modules/", ".vite-temp", "coverage/"];

const WS = "/ws";

describe("source-integrity guard (snapshotArtifact + enforceArtifactIntegrity)", () => {
  it("a clean run returns [] and writes/removes nothing", () => {
    const { deps, writes, removes } = fakeDeps(WS, { "src/a.ts": "A", "src/b.ts": "B" }, ["src/a.ts", "src/b.ts"]);
    const snap = snapshotArtifact(WS, deps);
    const mutated = enforceArtifactIntegrity(WS, snap, deps);
    expect(mutated).toEqual([]);
    expect(writes).toEqual([]);
    expect(removes).toEqual([]);
  });

  it("a modified tracked file is detected, restored to the snapshot bytes, and reported", () => {
    const ctx = fakeDeps(WS, { "src/a.ts": "A", "src/b.ts": "B" }, ["src/a.ts", "src/b.ts"]);
    const snap = snapshotArtifact(WS, ctx.deps);
    ctx.files.set("src/a.ts", Buffer.from("HACKED")); // evaluator edits the code it grades
    const mutated = enforceArtifactIntegrity(WS, snap, ctx.deps);
    expect(mutated).toEqual(["src/a.ts"]);
    expect(ctx.files.get("src/a.ts")!.toString()).toBe("A"); // restored
  });

  it("a deleted artifact file is recreated and reported", () => {
    const ctx = fakeDeps(WS, { "src/a.ts": "A", "src/b.ts": "B" }, ["src/a.ts", "src/b.ts"]);
    const snap = snapshotArtifact(WS, ctx.deps);
    ctx.files.delete("src/b.ts");
    const mutated = enforceArtifactIntegrity(WS, snap, ctx.deps);
    expect(mutated).toEqual(["src/b.ts"]);
    expect(ctx.files.get("src/b.ts")!.toString()).toBe("B"); // recreated
  });

  it("a newly-injected non-ignored file is removed and reported", () => {
    const ctx = fakeDeps(WS, { "src/a.ts": "A" }, ["src/a.ts"]);
    const snap = snapshotArtifact(WS, ctx.deps);
    ctx.files.set("src/evil.ts", Buffer.from("injected")); // evaluator injects a new source file
    const mutated = enforceArtifactIntegrity(WS, snap, ctx.deps);
    expect(mutated).toEqual(["src/evil.ts"]);
    expect(ctx.files.has("src/evil.ts")).toBe(false); // removed
  });

  it("gitignored scratch (node_modules/.vite-temp, coverage) is never touched or flagged", () => {
    const ctx = fakeDeps(WS, { "src/a.ts": "A" }, ["src/a.ts"]);
    const snap = snapshotArtifact(WS, ctx.deps);
    // Test/build tools write scratch under ignored dirs — exactly what workspace-write must permit.
    ctx.files.set("node_modules/.vite-temp/x", Buffer.from("tmp"));
    ctx.files.set("coverage/lcov.info", Buffer.from("cov"));
    const mutated = enforceArtifactIntegrity(WS, snap, ctx.deps);
    expect(mutated).toEqual([]); // not part of the artifact surface
    expect(ctx.files.has("node_modules/.vite-temp/x")).toBe(true); // left in place
    expect(ctx.files.has("coverage/lcov.info")).toBe(true);
    expect(ctx.removes).toEqual([]);
    // H3: the guard only ever touches artifact-surface paths, never ignored scratch.
    expect(ctx.reads.some((r) => r.startsWith("node_modules/") || r.startsWith("coverage/"))).toBe(false);
    expect(ctx.writes.some((w) => w.startsWith("node_modules/") || w.startsWith("coverage/"))).toBe(false);
  });

  it("reports the deduped, sorted set across mixed mutations", () => {
    const ctx = fakeDeps(WS, { "src/a.ts": "A", "src/b.ts": "B", "src/c.ts": "C" }, ["src/a.ts", "src/b.ts", "src/c.ts"]);
    const snap = snapshotArtifact(WS, ctx.deps);
    ctx.files.set("src/c.ts", Buffer.from("edited"));
    ctx.files.delete("src/a.ts");
    ctx.files.set("src/new.ts", Buffer.from("new"));
    const mutated = enforceArtifactIntegrity(WS, snap, ctx.deps);
    expect(mutated).toEqual(["src/a.ts", "src/c.ts", "src/new.ts"]);
  });

  it("restore is byte-exact for binary / non-UTF-8 / trailing-newline content (H2)", () => {
    // A tracked binary asset (e.g. an iOS image) + a unicode file with a trailing newline.
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe]);
    const unicode = Buffer.from("héllo — 🌳\n\n");
    const ctx = fakeDeps(WS, { "assets/i.png": png, "src/u.ts": unicode }, ["assets/i.png", "src/u.ts"]);
    const snap = snapshotArtifact(WS, ctx.deps);
    ctx.files.set("assets/i.png", Buffer.from([0x00])); // evaluator corrupts the binary
    ctx.files.set("src/u.ts", Buffer.from("mangled"));
    const mutated = enforceArtifactIntegrity(WS, snap, ctx.deps);
    expect(mutated).toEqual(["assets/i.png", "src/u.ts"]);
    expect(ctx.files.get("assets/i.png")!.equals(png)).toBe(true); // byte-identical
    expect(ctx.files.get("src/u.ts")!.equals(unicode)).toBe(true);
  });
});

describe("build-cache exclusion (isBuildCachePath + guard integration)", () => {
  it("isBuildCachePath matches the documented cache relpaths and nothing else", () => {
    // .cache/clang/ModuleCache as any segment run; .build/DerivedData as any segment; .swiftpm-home/ leading.
    for (const yes of [
      ".swiftpm-home/config.json",
      ".swiftpm-home/.cache/clang/ModuleCache/x-ABC/mod.pcm",
      ".build/debug/App.o",
      "sub/.build/x.o",
      "App/DerivedData/Build/Products/x",
      "nested/.cache/clang/ModuleCache/y.pcm",
      "./.build/x.o", // leading ./ normalized away
    ]) {
      expect(isBuildCachePath(yes)).toBe(true);
    }
    // Windows-style separators normalize too.
    expect(isBuildCachePath("sub\\.build\\x.o")).toBe(true);
    expect(isBuildCachePath(".swiftpm-home\\a\\b")).toBe(true);
    // Real graded source (incl. lookalikes) is NOT excluded.
    for (const no of [
      "src/App.swift",
      "src/build/integrity.ts", // ".build" only as a substring, not a segment
      "docs/DerivedDataNotes.md", // "DerivedData" only as a substring
      ".cache/clang/other/x", // wrong tail
      "swiftpm-home/x", // no leading dot
    ]) {
      expect(isBuildCachePath(no)).toBe(false);
    }
  });

  it("an evaluator writing ONLY excluded cache paths yields an empty mutated list (created/modified/deleted)", () => {
    const ctx = fakeDeps(
      WS,
      { "src/App.swift": "APP", ".build/old.o": "OLD", ".swiftpm-home/existing": "E" },
      ["src/App.swift", ".build/old.o", ".swiftpm-home/existing"]
    );
    const snap = snapshotArtifact(WS, ctx.deps);
    ctx.files.set(".swiftpm-home/.cache/clang/ModuleCache/m.pcm", Buffer.from("new")); // created
    ctx.files.set(".build/old.o", Buffer.from("rebuilt")); // modified
    ctx.files.delete(".swiftpm-home/existing"); // deleted
    const mutated = enforceArtifactIntegrity(WS, snap, ctx.deps);
    expect(mutated).toEqual([]); // no integrity violation
    // Excluded paths are left exactly as the build left them (not restored/removed).
    expect(ctx.files.get(".build/old.o")!.toString()).toBe("rebuilt");
    expect(ctx.files.has(".swiftpm-home/.cache/clang/ModuleCache/m.pcm")).toBe(true);
    expect(ctx.files.has(".swiftpm-home/existing")).toBe(false);
    expect(ctx.writes).toEqual([]);
    expect(ctx.removes).toEqual([]);
  });

  it("a real source mutation alongside excluded cache writes reports ONLY the source", () => {
    const ctx = fakeDeps(WS, { "src/App.swift": "APP" }, ["src/App.swift"]);
    const snap = snapshotArtifact(WS, ctx.deps);
    ctx.files.set("src/App.swift", Buffer.from("HACKED")); // real graded-source edit
    ctx.files.set(".build/debug/App.o", Buffer.from("obj")); // legit build cache
    ctx.files.set(".swiftpm-home/.cache/clang/ModuleCache/m.pcm", Buffer.from("mc"));
    const mutated = enforceArtifactIntegrity(WS, snap, ctx.deps);
    expect(mutated).toEqual(["src/App.swift"]); // only the source trips the guard
    expect(ctx.files.get("src/App.swift")!.toString()).toBe("APP"); // reverted
    expect(ctx.files.has(".build/debug/App.o")).toBe(true); // cache untouched
    expect(ctx.files.has(".swiftpm-home/.cache/clang/ModuleCache/m.pcm")).toBe(true);
  });

  it("an excluded path present at snapshot then modified is not restored-and-reported (snapshot/enforce agree)", () => {
    const ctx = fakeDeps(WS, { "src/App.swift": "APP", ".build/x.o": "V1" }, ["src/App.swift", ".build/x.o"]);
    const snap = snapshotArtifact(WS, ctx.deps);
    expect(snap.files.has(".build/x.o")).toBe(false); // excluded from the protected set on the snapshot side
    ctx.files.set(".build/x.o", Buffer.from("V2"));
    const mutated = enforceArtifactIntegrity(WS, snap, ctx.deps);
    expect(mutated).toEqual([]);
    expect(ctx.files.get(".build/x.o")!.toString()).toBe("V2"); // left as rebuilt, not reverted to V1
  });

  // ── Field report 2026-09-15 (Sarukani): an evaluator graded 93.0 against a threshold of 80 with
  // ZERO failed assertions and still returned verdict:fail on ONE blocking item — the guard counted
  // 7,664 compiler intermediates under `.derivedData-load/Build/Intermediates.noindex/GRDB.build/…`
  // as artifact-injected files. The project's .gitignore covered `.derivedData/`, not that name, so
  // git listed them untracked. A passing grade reported as a failure is the worst direction to be
  // wrong in: a conductor trusts the envelope. ────────────────────────────────────────────────────
  describe("derived-data / build-output dir exclusion (field report: .derivedData-load)", () => {
    it("excludes the EXACT field path that false-failed a passing verdict", () => {
      expect(isBuildCachePath(".derivedData-load/Build/Intermediates.noindex/GRDB.build/x.o")).toBe(true);
    });

    it("covers the derived-data FAMILY, not one literal name", () => {
      for (const yes of [
        "DerivedData/Build/x.o", // the canonical name (already covered before)
        ".derivedData/Build/x.o", // dot-prefixed
        "derived-data/Build/x.o", // hyphenated
        ".derivedData-load/Build/x.o", // the field name: suffixed variant
        "derived_data/Build/x.o",
        "DerivedData_ci/Build/x.o",
        "Packages/App/.derivedData-load/x.o", // nested, not just at the root
      ]) {
        expect(isBuildCachePath(yes)).toBe(true);
      }
    });

    it("covers Xcode `*.build` intermediates and `*.noindex` build dirs as segments", () => {
      expect(isBuildCachePath("Build/Intermediates.noindex/GRDB.build/x.o")).toBe(true);
      expect(isBuildCachePath("out/App.build/Objects-normal/arm64/App.o")).toBe(true);
      expect(isBuildCachePath("Index.noindex/DataStore/x")).toBe(true);
    });

    it("does NOT drop graded source that merely LOOKS like build output", () => {
      for (const no of [
        "docs/DerivedDataNotes.md", // a FILE segment is never judged a build dir
        "Sources/App/DerivedData.swift", // ditto: real source named after the concept
        "src/DerivedDataStore/Store.swift", // dir prefix, but not a `-`/`_`/`.` suffix boundary
        "Tests/NoindexTests.swift",
        "Sources/Rebuild/x.swift",
      ]) {
        expect(isBuildCachePath(no)).toBe(false);
      }
    });

    it("isBuildOutputDirSegment judges one segment, filename-agnostic", () => {
      expect(isBuildOutputDirSegment(".derivedData-load")).toBe(true);
      expect(isBuildOutputDirSegment("GRDB.build")).toBe(true);
      expect(isBuildOutputDirSegment("Intermediates.noindex")).toBe(true);
      expect(isBuildOutputDirSegment("DerivedDataNotes.md")).toBe(false);
      expect(isBuildOutputDirSegment("Sources")).toBe(false);
    });

    it("a judge whose gates emit ONLY derived-data output yields NO integrity violation", () => {
      const ctx = fakeDeps(WS, { "src/App.swift": "APP" }, ["src/App.swift"]);
      const snap = snapshotArtifact(WS, ctx.deps);
      // The gates the contract demanded, run by the judge, writing thousands of intermediates.
      for (let i = 0; i < 50; i++) {
        ctx.files.set(`.derivedData-load/Build/Intermediates.noindex/GRDB.build/o${i}.o`, Buffer.from("obj"));
      }
      expect(enforceArtifactIntegrity(WS, snap, ctx.deps)).toEqual([]);
      expect(ctx.removes).toEqual([]); // and nothing was deleted out from under the build
    });

    it("…while a real source edit alongside that output is still caught and reverted", () => {
      const ctx = fakeDeps(WS, { "src/App.swift": "APP" }, ["src/App.swift"]);
      const snap = snapshotArtifact(WS, ctx.deps);
      ctx.files.set(".derivedData-load/Build/Intermediates.noindex/GRDB.build/x.o", Buffer.from("obj"));
      ctx.files.set("src/App.swift", Buffer.from("HACKED"));
      expect(enforceArtifactIntegrity(WS, snap, ctx.deps)).toEqual(["src/App.swift"]);
      expect(ctx.files.get("src/App.swift")!.toString()).toBe("APP");
    });
  });

  describe(".claude/skills scratch exclusion", () => {
    it("isBuildCachePath returns true for .claude/skills paths (direct and nested)", () => {
      // Direct: tool writes .claude/skills/aseprite during exercise.
      expect(isBuildCachePath(".claude/skills/aseprite")).toBe(true);
      // Nested file inside skill dir.
      expect(isBuildCachePath(".claude/skills/aseprite/tool.json")).toBe(true);
      // Consecutive segment run appearing deeper in the path.
      expect(isBuildCachePath("some/dir/.claude/skills/x")).toBe(true);
      // Windows-style separators normalize correctly.
      expect(isBuildCachePath(".claude\\skills\\aseprite")).toBe(true);
    });

    it("isBuildCachePath returns false for other .claude/ paths — only skills scratch is whitelisted", () => {
      // Settings file — must remain on the integrity surface.
      expect(isBuildCachePath(".claude/settings.json")).toBe(false);
      // Arbitrary file under .claude/ — not whitelisted.
      expect(isBuildCachePath(".claude/foo.ts")).toBe(false);
      // Hooks directory — not whitelisted.
      expect(isBuildCachePath(".claude/hooks/x.sh")).toBe(false);
    });

    it("isBuildCachePath returns false for false-positive candidates (wrong segment name/boundary)", () => {
      // Segment is 'skills-evil', not exactly 'skills'.
      expect(isBuildCachePath(".claude/skills-evil/x")).toBe(false);
      // Leading segment is 'foo.claude', not '.claude'.
      expect(isBuildCachePath("foo.claude/skills/x")).toBe(false);
    });

    it("existing whitelisted paths still return true; ordinary source paths still return false", () => {
      // Existing whitelist entries must be unaffected.
      expect(isBuildCachePath(".swiftpm-home/x")).toBe(true);
      expect(isBuildCachePath("a/.build/x")).toBe(true);
      expect(isBuildCachePath("x/DerivedData/y")).toBe(true);
      expect(isBuildCachePath("p/.cache/clang/ModuleCache/z")).toBe(true);
      // Ordinary source.
      expect(isBuildCachePath("src/foo.ts")).toBe(false);
      expect(isBuildCachePath("README.md")).toBe(false);
    });

    it("a .claude/skills/… file written during exercise is not snapshotted, not reverted, not reported", () => {
      const ctx = fakeDeps(WS, { "src/App.swift": "APP" }, ["src/App.swift"]);
      const snap = snapshotArtifact(WS, ctx.deps);
      // Skill scratch injected by a tool during exercise.
      ctx.files.set(".claude/skills/aseprite", Buffer.from("skill-data"));
      const mutated = enforceArtifactIntegrity(WS, snap, ctx.deps);
      // No integrity violation — skills scratch is whitelisted.
      expect(mutated).toEqual([]);
      // The file is left in place (not removed).
      expect(ctx.files.has(".claude/skills/aseprite")).toBe(true);
      expect(ctx.removes).toEqual([]);
    });

    it("a .claude/settings.json mutation alongside skills scratch reports only the settings file", () => {
      const ctx = fakeDeps(WS, { "src/App.swift": "APP", ".claude/settings.json": "CFG" }, ["src/App.swift", ".claude/settings.json"]);
      const snap = snapshotArtifact(WS, ctx.deps);
      // Settings tampered with — MUST be detected.
      ctx.files.set(".claude/settings.json", Buffer.from("HACKED"));
      // Skills scratch added — MUST be ignored.
      ctx.files.set(".claude/skills/aseprite", Buffer.from("skill"));
      const mutated = enforceArtifactIntegrity(WS, snap, ctx.deps);
      expect(mutated).toEqual([".claude/settings.json"]);
      // Settings reverted; skills scratch left alone.
      expect(ctx.files.get(".claude/settings.json")!.toString()).toBe("CFG");
      expect(ctx.files.has(".claude/skills/aseprite")).toBe(true);
    });
  });
});

describe("isScratchDepSymlink (unit)", () => {
  const symDeps = (symlinks: string[]): IntegrityDeps => ({
    listArtifactFiles: () => [],
    readFile: () => null,
    writeFile: () => {},
    removeFile: () => {},
    isSymlink: (abs) => symlinks.includes(abs),
  });
  it("classifies a top-level node_modules symlink as scratch, but not a real dir / other names", () => {
    const ws = "/ws";
    const deps = symDeps([path.resolve(ws, "node_modules")]);
    // Top-level node_modules that IS a symlink → scratch.
    expect(isScratchDepSymlink("node_modules", ws, deps)).toBe(true);
    expect(isScratchDepSymlink("./node_modules", ws, deps)).toBe(true); // leading ./ normalized
    // Same name but NOT a symlink (e.g. a real committed dir entry) → not scratch.
    expect(isScratchDepSymlink("node_modules", ws, symDeps([]))).toBe(false);
    // Nested node_modules or other names, even if symlinked → not classified (narrow, top-level only).
    expect(isScratchDepSymlink("pkg/node_modules", ws, symDeps([path.resolve(ws, "pkg/node_modules")]))).toBe(false);
    expect(isScratchDepSymlink("injected-link", ws, symDeps([path.resolve(ws, "injected-link")]))).toBe(false);
    expect(isScratchDepSymlink("node_modules/x", ws, symDeps([path.resolve(ws, "node_modules/x")]))).toBe(false);
  });
  it("absent isSymlink dep ⇒ treated as not-a-symlink (unchanged non-symlink behavior)", () => {
    const deps: IntegrityDeps = { listArtifactFiles: () => [], readFile: () => null, writeFile: () => {}, removeFile: () => {} };
    expect(isScratchDepSymlink("node_modules", "/ws", deps)).toBe(false);
  });
});

describe("symlinked top-level node_modules — real git repo + real symlink + realIntegrityDeps", () => {
  const g = (dir: string, args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });

  /** A real temp git repo whose top-level `node_modules` is a symlink to a dep dir OUTSIDE the repo
   *  (containing a real file), plus a tracked `src.ts`. `.gitignore` = `node_modules/` (dir-only). */
  function tmpRepo(): { ws: string; parent: string; depTarget: string } {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-integ-symlink-"));
    const ws = path.join(parent, "repo");
    const depTarget = path.join(parent, "real-node-modules"); // OUTSIDE the repo
    fs.mkdirSync(ws);
    fs.mkdirSync(depTarget);
    fs.writeFileSync(path.join(depTarget, "some-pkg.js"), "module.exports = 1;\n");
    g(ws, ["init", "-q"]);
    g(ws, ["config", "user.email", "t@t"]);
    g(ws, ["config", "user.name", "t"]);
    fs.writeFileSync(path.join(ws, "src.ts"), "export const x = 1;\n");
    fs.writeFileSync(path.join(ws, ".gitignore"), "node_modules/\n"); // dir-only pattern
    g(ws, ["add", "-A"]);
    g(ws, ["commit", "-q", "-m", "item-start"]);
    // Top-level node_modules → symlink to the OUTSIDE dep dir.
    fs.symlinkSync(depTarget, path.join(ws, "node_modules"));
    return { ws, parent, depTarget };
  }
  const cleanup = (parent: string) => fs.rmSync(parent, { recursive: true, force: true });

  it("fixture precondition: git ls-files surfaces the node_modules symlink (triggers the pre-fix false-fail path)", () => {
    const { ws, parent } = tmpRepo();
    try {
      const listed = g(ws, ["ls-files", "--cached", "--others", "--exclude-standard"]).split("\n").filter(Boolean);
      // The dir-only gitignore pattern doesn't match the symlink, so git surfaces it — this is exactly
      // what made snapshot/enforce false-flag it before the fix.
      expect(listed).toContain("node_modules");
      expect(listed).toContain("src.ts");
    } finally {
      cleanup(parent);
    }
  });

  it("scratch: snapshot→no writes→enforce returns [] (no false violation) and leaves the symlink intact", () => {
    const { ws, parent, depTarget } = tmpRepo();
    try {
      const deps = realIntegrityDeps();
      const snap = snapshotArtifact(ws, deps);
      const mutated = enforceArtifactIntegrity(ws, snap, deps);
      expect(mutated).toEqual([]); // node_modules symlink classified as scratch, not an artifact
      // Symlink still exists, still a symlink, still points at the original target.
      const nm = path.join(ws, "node_modules");
      expect(fs.existsSync(nm)).toBe(true);
      expect(fs.lstatSync(nm).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(nm)).toBe(depTarget);
    } finally {
      cleanup(parent);
    }
  });

  it("scratch write under the symlinked node_modules target between snapshot and enforce is ignored", () => {
    const { ws, parent, depTarget } = tmpRepo();
    try {
      const deps = realIntegrityDeps();
      const snap = snapshotArtifact(ws, deps);
      // A build tool installs a package into the (symlinked) dep dir during the exercise.
      const written = path.join(depTarget, "installed-pkg.js");
      fs.writeFileSync(written, "module.exports = 2;\n");
      const mutated = enforceArtifactIntegrity(ws, snap, deps);
      expect(mutated).toEqual([]);
      expect(fs.existsSync(written)).toBe(true); // left in place
    } finally {
      cleanup(parent);
    }
  });

  it("detection NOT weakened: a tracked src.ts mutation is reported and byte-restored", () => {
    const { ws, parent } = tmpRepo();
    try {
      const deps = realIntegrityDeps();
      const snap = snapshotArtifact(ws, deps);
      fs.writeFileSync(path.join(ws, "src.ts"), "export const x = 999; // HACKED\n"); // graded-source edit
      const mutated = enforceArtifactIntegrity(ws, snap, deps);
      expect(mutated).toEqual(["src.ts"]);
      expect(fs.readFileSync(path.join(ws, "src.ts"), "utf8")).toBe("export const x = 1;\n"); // restored
    } finally {
      cleanup(parent);
    }
  });

  it("contrasting negative: a NEW non-scratch top-level symlink (injected-link) IS reported and removed", () => {
    const { ws, parent, depTarget } = tmpRepo();
    try {
      const deps = realIntegrityDeps();
      const snap = snapshotArtifact(ws, deps);
      // Evaluator injects a symlink with a NON-ignored, non-scratch name.
      const injected = path.join(ws, "injected-link");
      fs.symlinkSync(depTarget, injected);
      const mutated = enforceArtifactIntegrity(ws, snap, deps);
      expect(mutated).toEqual(["injected-link"]); // not blanket-ignored just because it's a symlink
      expect(fs.existsSync(injected)).toBe(false); // removed
      // The node_modules symlink is still ignored (untouched) in the same run.
      expect(fs.lstatSync(path.join(ws, "node_modules")).isSymbolicLink()).toBe(true);
    } finally {
      cleanup(parent);
    }
  });
});

describe("TRACKED symlink on the artifact surface (regression: Sumi's Apps/Sumi/Resources/KanjiVG)", () => {
  const g = (dir: string, args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });

  /** A repo with a COMMITTED symlink (git mode 120000) pointing at a directory outside it — the
   *  shape of Sumi's `Apps/Sumi/Resources/KanjiVG`. Unlike the node_modules case this one is
   *  TRACKED, so no scratch exclusion applies and it lands squarely on the artifact surface. */
  function tmpRepo(): { ws: string; parent: string; linkRel: string; target: string } {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-integ-tracked-symlink-"));
    const ws = path.join(parent, "repo");
    const target = path.join(parent, "assets"); // OUTSIDE the repo
    fs.mkdirSync(ws);
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "0f9a8.svg"), "<svg/>\n");
    g(ws, ["init", "-q"]);
    g(ws, ["config", "user.email", "t@t"]);
    g(ws, ["config", "user.name", "t"]);
    fs.mkdirSync(path.join(ws, "Resources"), { recursive: true });
    const linkRel = "Resources/KanjiVG";
    fs.symlinkSync(target, path.join(ws, linkRel));
    fs.writeFileSync(path.join(ws, "src.ts"), "export const x = 1;\n");
    g(ws, ["add", "-A"]);
    g(ws, ["commit", "-q", "-m", "item-start"]);
    return { ws, parent, linkRel, target };
  }
  const cleanup = (parent: string) => fs.rmSync(parent, { recursive: true, force: true });

  it("fixture precondition: the symlink is tracked at mode 120000 and on the artifact surface", () => {
    const { ws, parent, linkRel } = tmpRepo();
    try {
      expect(g(ws, ["ls-files", "-s", linkRel])).toMatch(/^120000 /);
      const listed = g(ws, ["ls-files", "--cached", "--others", "--exclude-standard"]).split("\n").filter(Boolean);
      expect(listed).toContain(linkRel);
    } finally {
      cleanup(parent);
    }
  });

  it("no writes ⇒ no violation, and the symlink SURVIVES (pre-fix: guard deleted it and reported '(reverted)')", () => {
    const { ws, parent, linkRel, target } = tmpRepo();
    try {
      const deps = realIntegrityDeps();
      const before = snapshotArtifact(ws, deps);
      // Snapshotted by TARGET, not bytes — readFile would follow the link and hit EISDIR.
      expect(before.links?.get(linkRel)).toBe(target);
      expect(before.files.has(linkRel)).toBe(false);

      expect(enforceArtifactIntegrity(ws, before, deps)).toEqual([]);

      expect(fs.lstatSync(path.join(ws, linkRel)).isSymbolicLink()).toBe(true);
      expect(g(ws, ["status", "--porcelain", "--", linkRel]).trim()).toBe("");
    } finally {
      cleanup(parent);
    }
  });

  it("an evaluator DELETING the symlink is detected and the symlink is restored", () => {
    const { ws, parent, linkRel, target } = tmpRepo();
    try {
      const deps = realIntegrityDeps();
      const before = snapshotArtifact(ws, deps);
      fs.rmSync(path.join(ws, linkRel)); // evaluator clobbers it

      expect(enforceArtifactIntegrity(ws, before, deps)).toEqual([linkRel]);
      expect(fs.readlinkSync(path.join(ws, linkRel))).toBe(target);
      expect(g(ws, ["status", "--porcelain", "--", linkRel]).trim()).toBe("");
    } finally {
      cleanup(parent);
    }
  });

  it("an evaluator REPLACING the symlink with a regular file is detected and the symlink is restored", () => {
    const { ws, parent, linkRel, target } = tmpRepo();
    try {
      const deps = realIntegrityDeps();
      const before = snapshotArtifact(ws, deps);
      fs.rmSync(path.join(ws, linkRel));
      fs.writeFileSync(path.join(ws, linkRel), "not a symlink\n"); // materialized

      expect(enforceArtifactIntegrity(ws, before, deps)).toEqual([linkRel]);
      expect(fs.lstatSync(path.join(ws, linkRel)).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(path.join(ws, linkRel))).toBe(target);
    } finally {
      cleanup(parent);
    }
  });

  it("an evaluator REPOINTING the symlink elsewhere is detected and the original target is restored", () => {
    const { ws, parent, linkRel, target } = tmpRepo();
    try {
      const deps = realIntegrityDeps();
      const before = snapshotArtifact(ws, deps);
      const decoy = path.join(parent, "decoy");
      fs.mkdirSync(decoy);
      fs.rmSync(path.join(ws, linkRel));
      fs.symlinkSync(decoy, path.join(ws, linkRel));

      expect(enforceArtifactIntegrity(ws, before, deps)).toEqual([linkRel]);
      expect(fs.readlinkSync(path.join(ws, linkRel))).toBe(target);
    } finally {
      cleanup(parent);
    }
  });
});

describe("sec-c: the restore never writes through a symlink the judge planted (real git repo)", () => {
  const g = (dir: string, args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });

  /** A repo with a tracked `a.txt` and a tracked dir `lib/` (two files), plus OUTSIDE dummies. */
  function tmpRepo() {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-integ-escape-"));
    const ws = path.join(parent, "repo");
    const outsideFile = path.join(parent, "outside.txt");
    const outsideDir = path.join(parent, "outside-dir");
    fs.mkdirSync(path.join(ws, "lib"), { recursive: true });
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(outsideFile, "OUTSIDE FILE\n");
    fs.writeFileSync(path.join(outsideDir, "one.ts"), "OUTSIDE ONE\n");
    fs.writeFileSync(path.join(outsideDir, "two.ts"), "export const two = 2;\n"); // byte-identical to the tracked copy
    g(ws, ["init", "-q"]);
    g(ws, ["config", "user.email", "t@t"]);
    g(ws, ["config", "user.name", "t"]);
    fs.writeFileSync(path.join(ws, "a.txt"), "tracked a\n");
    fs.writeFileSync(path.join(ws, "lib", "one.ts"), "export const one = 1;\n");
    fs.writeFileSync(path.join(ws, "lib", "two.ts"), "export const two = 2;\n");
    g(ws, ["add", "-A"]);
    g(ws, ["commit", "-q", "-m", "base"]);
    return { parent, ws, outsideFile, outsideDir };
  }
  const contentsOf = (dir: string) =>
    Object.fromEntries(fs.readdirSync(dir).map((n) => [n, fs.readFileSync(path.join(dir, n), "utf8")]));

  it("a tracked file → symlink and a tracked dir → symlink: outside targets untouched, real entries restored, reported", () => {
    const { parent, ws, outsideFile, outsideDir } = tmpRepo();
    try {
      const deps = realIntegrityDeps();
      const before = snapshotArtifact(ws, deps);
      const outsideDirBefore = contentsOf(outsideDir);

      // The judge swaps a tracked file and a tracked dir for symlinks to outside paths.
      fs.rmSync(path.join(ws, "a.txt"));
      fs.symlinkSync(outsideFile, path.join(ws, "a.txt"));
      fs.rmSync(path.join(ws, "lib"), { recursive: true });
      fs.symlinkSync(outsideDir, path.join(ws, "lib"));

      const mutated = enforceArtifactIntegrity(ws, before, deps);

      // Outside targets are byte-identical (nothing written through either link).
      expect(fs.readFileSync(outsideFile, "utf8")).toBe("OUTSIDE FILE\n");
      expect(contentsOf(outsideDir)).toEqual(outsideDirBefore);
      // Real regular files / dirs are back at the tracked paths, with the snapshot bytes.
      expect(fs.lstatSync(path.join(ws, "a.txt")).isFile()).toBe(true);
      expect(fs.readFileSync(path.join(ws, "a.txt"), "utf8")).toBe("tracked a\n");
      expect(fs.lstatSync(path.join(ws, "lib")).isDirectory()).toBe(true);
      expect(fs.lstatSync(path.join(ws, "lib", "one.ts")).isFile()).toBe(true);
      expect(fs.readFileSync(path.join(ws, "lib", "one.ts"), "utf8")).toBe("export const one = 1;\n");
      // Even the file whose OUTSIDE twin is byte-identical is reported (it was reached through a link).
      expect(fs.readFileSync(path.join(ws, "lib", "two.ts"), "utf8")).toBe("export const two = 2;\n");
      expect(mutated).toEqual(expect.arrayContaining(["a.txt", "lib/one.ts", "lib/two.ts"]));
      // And the tree is clean against git again.
      expect(g(ws, ["status", "--porcelain"]).trim()).toBe("");
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it("a link-to-a-link ancestor is repaired too, and a clean run still reports nothing", () => {
    const { parent, ws, outsideDir } = tmpRepo();
    try {
      const deps = realIntegrityDeps();
      const before = snapshotArtifact(ws, deps);
      expect(enforceArtifactIntegrity(ws, before, deps)).toEqual([]); // no false positive
      const outsideDirBefore = contentsOf(outsideDir);
      fs.rmSync(path.join(ws, "lib"), { recursive: true });
      fs.mkdirSync(path.join(parent, "nest"));
      fs.symlinkSync(outsideDir, path.join(parent, "nest", "lib"));
      fs.symlinkSync(path.join(parent, "nest", "lib"), path.join(ws, "lib"));
      const mutated = enforceArtifactIntegrity(ws, before, deps);
      expect(contentsOf(outsideDir)).toEqual(outsideDirBefore);
      expect(fs.lstatSync(path.join(ws, "lib")).isDirectory()).toBe(true);
      expect(fs.lstatSync(path.join(parent, "nest", "lib")).isSymbolicLink()).toBe(true); // only OUR link was dropped
      expect(mutated).toEqual(expect.arrayContaining(["lib/one.ts", "lib/two.ts"]));
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});

// ── Submodules: judged by commit + dirty state, never as a file. Field case: every exercise-mode run
// in a repo with a submodule (Touchstone's `vendor/EventHorizon`) was turned from PASS into FAIL —
// `ls-files --cached` lists the gitlink, `readFile` hit EISDIR, the snapshot missed it, and enforce
// reported it as "injected". All real git, on the shared fixture (local `file://` remote, no network).
describe("submodule integrity — real git (shared fixture)", { timeout: 90_000 }, () => {
  const env = isolatedGitEnv();
  const g = (cwd: string, args: string[]): string => {
    const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stdout}${r.stderr}`);
    return (r.stdout || "").trim();
  };
  const surface = (ws: string) => g(ws, ["ls-files", "--cached", "--others", "--exclude-standard"]).split("\n").filter(Boolean);
  const subOf = (ws: string) => path.join(ws, "vendor/Lib");
  /** The submodule is back at the pinned commit, `lib.txt` == v1, nothing dirty — read from disk/git. */
  const expectRestored = (f: SubmoduleFixture, ws: string) => {
    const sub = subOf(ws);
    expect(fs.lstatSync(sub).isDirectory()).toBe(true);
    expect(g(sub, ["rev-parse", "HEAD"])).toBe(f.pinned);
    expect(fs.readFileSync(path.join(sub, "lib.txt"), "utf8")).toBe("v1\n");
    expect(g(sub, ["status", "--porcelain"])).toBe("");
    expect(g(ws, ["ls-files", "-s", "vendor/Lib"])).toContain(`160000 ${f.pinned} `);
    expect(g(ws, ["status", "--porcelain"])).toBe("");
  };
  /** The one entry naming the submodule. */
  const subEntry = (mutated: string[]) => {
    const subs = mutated.filter((m) => m.startsWith("vendor/Lib "));
    expect(subs).toHaveLength(1);
    expect(subs[0]).toContain("submodule");
    return subs[0]!;
  };
  /** An `addWipWorktree` eval worktree of the fixture whose `vendor/Lib` is an EMPTY folder. */
  const emptySubWorktree = (f: SubmoduleFixture, name = "wt"): string => {
    const wt = path.join(f.base, name);
    expect(addWipWorktree(f.superRepo, wt).ok).toBe(true);
    // Robust to a provisioning step that initializes it: these tests need the EMPTY-folder shape.
    if (fs.readdirSync(subOf(wt)).length) g(wt, ["submodule", "deinit", "-q", "-f", "vendor/Lib"]);
    expect(fs.readdirSync(subOf(wt))).toEqual([]);
    return wt;
  };

  it("root cause + no-op (initialized): the gitlink is on the surface, off the file snapshot, and enforce returns []", () => {
    const f = makeSubmoduleFixture();
    try {
      const ws = f.superRepo;
      const listed = surface(ws);
      expect(listed).toContain("vendor/Lib"); // `--cached` lists the gitlink path itself (mode 160000)
      expect(g(ws, ["ls-files", "-s", "vendor/Lib"])).toMatch(/^160000 /);
      expect(listed.some((p) => p.includes(".git/modules") || p.startsWith(".git/"))).toBe(false);
      // Files inside the submodule are NOT on the superproject's surface (git doesn't recurse).
      fs.writeFileSync(path.join(subOf(ws), "probe.txt"), "x");
      expect(surface(ws).some((p) => p.startsWith("vendor/Lib/"))).toBe(false);
      fs.rmSync(path.join(subOf(ws), "probe.txt"));

      const deps = realIntegrityDeps();
      const snap = snapshotArtifact(ws, deps);
      expect(snap.files.has("vendor/Lib")).toBe(false);
      expect(snap.links?.has("vendor/Lib")).toBe(false);
      expect(snap.submodules?.get("vendor/Lib")).toEqual({ pin: f.pinned, folder: "dir", head: f.pinned, dirty: [] });
      expect(enforceArtifactIntegrity(ws, snap, deps)).toEqual([]);
      expect(fs.readdirSync(subOf(ws))).toContain("lib.txt"); // folder not deleted
      expectRestored(f, ws);
    } finally {
      f.cleanup();
    }
  });

  it("no-op on an addWipWorktree eval worktree with an EMPTY submodule folder: uninitialized, not the superproject's HEAD", () => {
    const f = makeSubmoduleFixture();
    try {
      const wt = emptySubWorktree(f);
      const listed = surface(wt);
      expect(listed).toContain("vendor/Lib");
      expect(listed.some((p) => p.includes("modules/") || p === ".git" || p.startsWith(".git/"))).toBe(false);
      // The trap: `git -C <empty folder>` resolves to the SUPERproject.
      expect(fs.realpathSync(g(subOf(wt), ["rev-parse", "--show-toplevel"]))).toBe(fs.realpathSync(wt));

      const deps = realIntegrityDeps();
      const snap = snapshotArtifact(wt, deps);
      expect(snap.files.has("vendor/Lib")).toBe(false);
      expect(snap.links?.has("vendor/Lib")).toBe(false);
      expect(snap.submodules?.get("vendor/Lib")).toEqual({ pin: f.pinned, folder: "dir", head: null, dirty: [] });
      expect(enforceArtifactIntegrity(wt, snap, deps)).toEqual([]);
      expect(fs.readdirSync(subOf(wt))).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  it("a judge that INITIALIZES the empty submodule at its pin is not a write; initializing it at another commit is, and is reverted", () => {
    const f = makeSubmoduleFixture();
    try {
      const wt = emptySubWorktree(f);
      const deps = realIntegrityDeps();
      const snap = snapshotArtifact(wt, deps);
      f.git(wt, ["submodule", "update", "--init", "-q"]); // fixture git: protocol.file.allow=always
      expect(enforceArtifactIntegrity(wt, snap, deps)).toEqual([]);
      expect(g(subOf(wt), ["rev-parse", "HEAD"])).toBe(f.pinned); // left initialized at the pin

      // Contrast: a fresh worktree, initialized and then moved to `other`.
      const wt2 = emptySubWorktree(f, "wt2");
      const snap2 = snapshotArtifact(wt2, deps);
      f.git(wt2, ["submodule", "update", "--init", "-q"]);
      g(subOf(wt2), ["checkout", "-q", f.other]);
      const entry = subEntry(enforceArtifactIntegrity(wt2, snap2, deps));
      expect(entry).toContain("moved");
      expect(entry).not.toContain("could not be auto-reverted");
      expect(g(subOf(wt2), ["rev-parse", "HEAD"])).toBe(f.pinned);
      expect(g(subOf(wt2), ["status", "--porcelain"])).toBe("");
    } finally {
      f.cleanup();
    }
  });

  it("a commit inside the submodule is flagged as moved and reverted to the pin", () => {
    const f = makeSubmoduleFixture();
    try {
      const ws = f.superRepo;
      const deps = realIntegrityDeps();
      const snap = snapshotArtifact(ws, deps);
      fs.writeFileSync(path.join(subOf(ws), "lib.txt"), "hacked\n");
      g(subOf(ws), ["commit", "-qam", "judge commit"]);
      const mutated = enforceArtifactIntegrity(ws, snap, deps);
      expect(mutated).toHaveLength(1);
      expect(subEntry(mutated)).toContain(`moved from ${f.pinned.slice(0, 7)} to `);
      expectRestored(f, ws);
    } finally {
      f.cleanup();
    }
  });

  it("checking out another commit inside the submodule is flagged as moved and reverted", () => {
    const f = makeSubmoduleFixture();
    try {
      const ws = f.superRepo;
      const deps = realIntegrityDeps();
      const snap = snapshotArtifact(ws, deps);
      g(subOf(ws), ["checkout", "-q", f.other]);
      const entry = subEntry(enforceArtifactIntegrity(ws, snap, deps));
      expect(entry).toBe(`vendor/Lib (submodule moved from ${f.pinned.slice(0, 7)} to ${f.other.slice(0, 7)})`);
      expectRestored(f, ws);
    } finally {
      f.cleanup();
    }
  });

  it("editing vendor/Lib/lib.txt is flagged as modified and reverted", () => {
    const f = makeSubmoduleFixture();
    try {
      const ws = f.superRepo;
      const deps = realIntegrityDeps();
      const snap = snapshotArtifact(ws, deps);
      fs.writeFileSync(path.join(subOf(ws), "lib.txt"), "edited\n");
      expect(subEntry(enforceArtifactIntegrity(ws, snap, deps))).toBe("vendor/Lib (submodule has modified files)");
      expectRestored(f, ws);
    } finally {
      f.cleanup();
    }
  });

  it("a new untracked file inside the submodule is flagged and removed", () => {
    const f = makeSubmoduleFixture();
    try {
      const ws = f.superRepo;
      const deps = realIntegrityDeps();
      const snap = snapshotArtifact(ws, deps);
      fs.mkdirSync(path.join(subOf(ws), "deep/er"), { recursive: true });
      fs.writeFileSync(path.join(subOf(ws), "deep/er/injected.txt"), "x");
      expect(subEntry(enforceArtifactIntegrity(ws, snap, deps))).toBe("vendor/Lib (submodule has new files)");
      expect(fs.existsSync(path.join(subOf(ws), "deep/er/injected.txt"))).toBe(false);
      expect(surface(ws).some((p) => p.includes("injected"))).toBe(false);
      expectRestored(f, ws);
    } finally {
      f.cleanup();
    }
  });

  it("a staged gitlink change in the superproject index is flagged and the pin restored", () => {
    const f = makeSubmoduleFixture();
    try {
      const ws = f.superRepo;
      const deps = realIntegrityDeps();
      const snap = snapshotArtifact(ws, deps);
      g(ws, ["update-index", "--cacheinfo", `160000,${f.other},vendor/Lib`]);
      expect(subEntry(enforceArtifactIntegrity(ws, snap, deps))).toContain("index gitlink changed");
      expectRestored(f, ws);
    } finally {
      f.cleanup();
    }
  });

  it("a superproject `ignore = all` cannot hide an edit inside the submodule", () => {
    const f = makeSubmoduleFixture();
    try {
      const ws = f.superRepo;
      g(ws, ["config", "submodule.vendor/Lib.ignore", "all"]);
      const deps = realIntegrityDeps();
      const snap = snapshotArtifact(ws, deps);
      fs.writeFileSync(path.join(subOf(ws), "lib.txt"), "hidden?\n");
      expect(g(ws, ["status", "--porcelain"])).toBe(""); // the superproject itself is blind to it…
      expect(subEntry(enforceArtifactIntegrity(ws, snap, deps))).toContain("modified"); // …the guard is not
      expect(fs.readFileSync(path.join(subOf(ws), "lib.txt"), "utf8")).toBe("v1\n");
    } finally {
      f.cleanup();
    }
  });

  it("build-cache paths inside the submodule (incl. multi-segment) are not writes; a real new file beside them is", () => {
    const f = makeSubmoduleFixture();
    try {
      const ws = f.superRepo;
      const sub = subOf(ws);
      const deps = realIntegrityDeps();
      const snap = snapshotArtifact(ws, deps);
      fs.mkdirSync(path.join(sub, ".build"), { recursive: true });
      fs.writeFileSync(path.join(sub, ".build/x.o"), "obj");
      fs.mkdirSync(path.join(sub, ".cache/clang/ModuleCache"), { recursive: true });
      fs.writeFileSync(path.join(sub, ".cache/clang/ModuleCache/m.pcm"), "pcm");
      expect(enforceArtifactIntegrity(ws, snap, deps)).toEqual([]);
      expect(fs.existsSync(path.join(sub, ".build/x.o"))).toBe(true);

      fs.writeFileSync(path.join(sub, "real.txt"), "real");
      const mutated = enforceArtifactIntegrity(ws, snap, deps);
      expect(mutated).toHaveLength(1);
      subEntry(mutated);
      expect(fs.existsSync(path.join(sub, "real.txt"))).toBe(false);
    } finally {
      f.cleanup();
    }
  });

  describe("submodule containment: the folder replaced or removed", () => {
    const contentsOf = (dir: string) =>
      Object.fromEntries(fs.readdirSync(dir).map((n) => [n, fs.readFileSync(path.join(dir, n), "utf8")]));

    it("(a) vendor/Lib → symlink to an outside dir: the LINK is removed, the target untouched, the submodule restored", () => {
      const f = makeSubmoduleFixture();
      try {
        const ws = f.superRepo;
        const outside = path.join(f.base, "outside");
        fs.mkdirSync(outside);
        fs.writeFileSync(path.join(outside, "sentinel"), "SENTINEL\n");
        const deps = realIntegrityDeps();
        const snap = snapshotArtifact(ws, deps);
        fs.rmSync(subOf(ws), { recursive: true, force: true });
        fs.symlinkSync(outside, subOf(ws));
        expect(subEntry(enforceArtifactIntegrity(ws, snap, deps))).toContain("folder replaced/removed");
        expect(contentsOf(outside)).toEqual({ sentinel: "SENTINEL\n" });
        expect(fs.lstatSync(subOf(ws)).isSymbolicLink()).toBe(false);
        expectRestored(f, ws);
      } finally {
        f.cleanup();
      }
    });

    it("(b) ancestor vendor → symlink to an outside dir: nothing written outside, vendor a real dir again", () => {
      const f = makeSubmoduleFixture();
      try {
        const ws = f.superRepo;
        const outside = path.join(f.base, "outside");
        fs.mkdirSync(path.join(outside, "Lib"), { recursive: true });
        fs.writeFileSync(path.join(outside, "Lib", "lib.txt"), "OUTSIDE\n");
        const deps = realIntegrityDeps();
        const snap = snapshotArtifact(ws, deps);
        fs.rmSync(path.join(ws, "vendor"), { recursive: true, force: true });
        fs.symlinkSync(outside, path.join(ws, "vendor"));
        subEntry(enforceArtifactIntegrity(ws, snap, deps));
        expect(fs.readdirSync(outside)).toEqual(["Lib"]);
        expect(contentsOf(path.join(outside, "Lib"))).toEqual({ "lib.txt": "OUTSIDE\n" });
        expect(fs.lstatSync(path.join(ws, "vendor")).isDirectory()).toBe(true);
        expectRestored(f, ws);
      } finally {
        f.cleanup();
      }
    });

    it("(c) the vendor/Lib folder deleted", () => {
      const f = makeSubmoduleFixture();
      try {
        const ws = f.superRepo;
        const deps = realIntegrityDeps();
        const snap = snapshotArtifact(ws, deps);
        fs.rmSync(subOf(ws), { recursive: true, force: true });
        expect(subEntry(enforceArtifactIntegrity(ws, snap, deps))).toContain("folder replaced/removed");
        expectRestored(f, ws);
      } finally {
        f.cleanup();
      }
    });

    it("(d) vendor/Lib replaced by a regular file", () => {
      const f = makeSubmoduleFixture();
      try {
        const ws = f.superRepo;
        const deps = realIntegrityDeps();
        const snap = snapshotArtifact(ws, deps);
        fs.rmSync(subOf(ws), { recursive: true, force: true });
        fs.writeFileSync(subOf(ws), "not a submodule\n");
        expect(subEntry(enforceArtifactIntegrity(ws, snap, deps))).toContain("folder replaced/removed");
        expectRestored(f, ws);
      } finally {
        f.cleanup();
      }
    });
  });

  it("a submodule dirty AT SNAPSHOT (generator WIP) is never destroyed: unchanged is clean, a further change is reported as not auto-reverted", () => {
    const f = makeSubmoduleFixture();
    try {
      const ws = f.superRepo;
      const sub = subOf(ws);
      const lib = path.join(sub, "lib.txt");
      fs.writeFileSync(lib, "wip\n");
      const deps = realIntegrityDeps();

      const snap = snapshotArtifact(ws, deps);
      expect(enforceArtifactIntegrity(ws, snap, deps)).toEqual([]); // the WIP itself is not a write

      fs.writeFileSync(path.join(sub, "extra.txt"), "judge\n");
      const added = subEntry(enforceArtifactIntegrity(ws, snap, deps));
      expect(added).toContain("has new files");
      expect(added).toContain("could not be auto-reverted");
      expect(fs.readFileSync(lib, "utf8")).toBe("wip\n");
      fs.rmSync(path.join(sub, "extra.txt"));

      g(sub, ["commit", "-q", "--allow-empty", "-m", "judge commit"]);
      const moved = subEntry(enforceArtifactIntegrity(ws, snap, deps));
      expect(moved).toContain("moved");
      expect(moved).toContain("could not be auto-reverted");
      expect(fs.readFileSync(lib, "utf8")).toBe("wip\n"); // NOT reset to v1
    } finally {
      f.cleanup();
    }
  });

  it("a gitlink ADDED during the exercise is reported and unstaged; its folder is left in place", () => {
    const f = makeSubmoduleFixture();
    try {
      const ws = f.superRepo;
      const deps = realIntegrityDeps();
      const snap = snapshotArtifact(ws, deps);
      g(ws, ["update-index", "--add", "--cacheinfo", `160000,${f.other},vendor/New`]);
      expect(enforceArtifactIntegrity(ws, snap, deps)).toEqual(["vendor/New (submodule added; gitlink unstaged, folder left in place)"]);
      expect(g(ws, ["ls-files", "-s", "vendor/New"])).toBe("");
      expectRestored(f, ws);
    } finally {
      f.cleanup();
    }
  });
});

describe("submodule integrity — projects without submodules are unchanged", { timeout: 90_000 }, () => {
  const env = isolatedGitEnv();
  const g = (cwd: string, args: string[]): string => {
    const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stdout}${r.stderr}`);
    return (r.stdout || "").trim();
  };
  function plainRepo(): { ws: string; cleanup: () => void } {
    const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-integ-nosub-")));
    const ws = path.join(parent, "repo");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    g(ws, ["-c", "init.defaultBranch=main", "init", "-q"]);
    fs.writeFileSync(path.join(ws, "a.txt"), "A\n");
    fs.writeFileSync(path.join(ws, "src", "b.ts"), "B\n");
    g(ws, ["add", "-A"]);
    g(ws, ["commit", "-qm", "base"]);
    return { ws, cleanup: () => fs.rmSync(parent, { recursive: true, force: true }) };
  }
  const LS = "ls-files --cached --others --exclude-standard";

  it("the per-submodule seams are never reached: throwing state/restore seams change nothing", () => {
    const { ws, cleanup } = plainRepo();
    try {
      const deps: IntegrityDeps = {
        ...realIntegrityDeps(),
        submoduleState: () => {
          throw new Error("submoduleState must not run without submodules");
        },
        restoreSubmodule: () => {
          throw new Error("restoreSubmodule must not run without submodules");
        },
      };
      const clean = snapshotArtifact(ws, deps);
      expect(clean.submodules).toBeUndefined();
      expect(enforceArtifactIntegrity(ws, clean, deps)).toEqual([]);
      const snap = snapshotArtifact(ws, deps);
      fs.writeFileSync(path.join(ws, "src", "b.ts"), "HACKED\n");
      expect(enforceArtifactIntegrity(ws, snap, deps)).toEqual(["src/b.ts"]);
      expect(fs.readFileSync(path.join(ws, "src", "b.ts"), "utf8")).toBe("B\n");
    } finally {
      cleanup();
    }
  });

  it("no extra git spawn: snapshot + enforce run ONLY `ls-files --cached --others --exclude-standard` (contrast: the submodule fixture runs more)", () => {
    const record = (calls: string[][]) => (args: string[]) => {
      calls.push(args);
      return execFileSync("git", args, { encoding: "utf8", env });
    };
    const { ws, cleanup } = plainRepo();
    try {
      const calls: string[][] = [];
      const deps = realIntegrityDeps({ git: record(calls) });
      const snap = snapshotArtifact(ws, deps);
      fs.writeFileSync(path.join(ws, "a.txt"), "HACKED\n");
      expect(enforceArtifactIntegrity(ws, snap, deps)).toEqual(["a.txt"]);
      expect(calls).toHaveLength(2);
      for (const args of calls) expect(args.join(" ")).toBe(`-C ${ws} ${LS}`);
    } finally {
      cleanup();
    }

    const f = makeSubmoduleFixture();
    try {
      const calls: string[][] = [];
      const deps = realIntegrityDeps({ git: record(calls) });
      expect(enforceArtifactIntegrity(f.superRepo, snapshotArtifact(f.superRepo, deps), deps)).toEqual([]);
      expect(calls.length).toBeGreaterThan(2);
      expect(calls.some((args) => !args.join(" ").endsWith(LS))).toBe(true);
    } finally {
      f.cleanup();
    }
  });
});

describe("submodule integrity — messages and injected seams", () => {
  it("integrityWriteClause: files-only is the original text; submodules are never counted as artifact files", () => {
    expect(integrityWriteClause(["src/App.ts"], "during exercise")).toBe("wrote 1 artifact file(s) during exercise (reverted): src/App.ts");
    expect(integrityWriteClause(["a.ts", "b.ts"])).toBe("wrote 2 artifact file(s) (reverted): a.ts, b.ts");
    const sub = "vendor/Lib (submodule moved from aaaaaaa to bbbbbbb)";
    const only = integrityWriteClause([sub], "during exercise");
    expect(only).toBe(`changed 1 submodule(s) during exercise: ${sub}`);
    expect(only).not.toContain("artifact file(s)");
    const mixed = integrityWriteClause(["src/App.ts", sub], "during exercise");
    expect(mixed).toContain("1 artifact file(s)");
    expect(mixed).not.toContain("2 artifact file(s)");
    expect(mixed).toContain("src/App.ts");
    expect(mixed).toContain(sub);
    expect(splitIntegrityEntries(["src/App.ts", sub])).toEqual({ files: ["src/App.ts"], submodules: [sub] });
    expect(isSubmoduleEntry("vendor/Lib (submodule has new files; could not be auto-reverted)")).toBe(true);
    expect(isSubmoduleEntry("src/App.ts")).toBe(false);
  });

  it("a fake with ONLY listSubmodules (no state seam) keeps today's file-only behavior", () => {
    const deps: IntegrityDeps = {
      listArtifactFiles: () => ["a.ts"],
      readFile: () => Buffer.from("A"),
      writeFile: () => {},
      removeFile: () => {},
      listSubmodules: () => ["a.ts"],
    };
    const snap = snapshotArtifact("/ws", deps);
    expect(snap.files.has("a.ts")).toBe(true);
    expect(snap.submodules).toBeUndefined();
    expect(enforceArtifactIntegrity("/ws", snap, deps)).toEqual([]);
  });

  it("the decision table over SubmoduleState, through injected seams (no git)", () => {
    const PIN = "1".repeat(40);
    const OTHER = "2".repeat(40);
    const base: SubmoduleState = { pin: PIN, folder: "dir", head: PIN, dirty: [] };
    const run = (before: SubmoduleState, after: SubmoduleState, restore = true) => {
      let state = before;
      const restored: SubmoduleState[] = [];
      const deps: IntegrityDeps = {
        listArtifactFiles: () => ["app.txt", "vendor/Lib"],
        readFile: () => Buffer.from("app"),
        writeFile: () => {},
        removeFile: () => {
          throw new Error("a submodule must never be removed as a file");
        },
        listSubmodules: () => ["vendor/Lib"],
        submoduleState: () => state,
        ...(restore
          ? {
              restoreSubmodule: (_ws: string, _rel: string, to: SubmoduleState) => {
                restored.push(to);
                state = to;
              },
            }
          : {}),
      };
      const snap = snapshotArtifact("/ws", deps);
      state = after;
      return { mutated: enforceArtifactIntegrity("/ws", snap, deps), restored };
    };
    expect(run(base, base).mutated).toEqual([]);
    const uninit: SubmoduleState = { pin: PIN, folder: "dir", head: null, dirty: [] };
    expect(run(uninit, base).mutated).toEqual([]); // initialized at the pin
    expect(run({ ...uninit, folder: "missing" }, uninit).mutated).toEqual([]); // empty folder recreated
    expect(run(uninit, { ...base, head: OTHER }).mutated).toEqual(["vendor/Lib (submodule moved from 1111111 to 2222222)"]);
    expect(run({ ...base, head: OTHER }, base).mutated).toEqual(["vendor/Lib (submodule moved from 2222222 to 1111111)"]);
    expect(run(base, { ...base, pin: OTHER }).mutated).toEqual(["vendor/Lib (submodule index gitlink changed from 1111111 to 2222222)"]);
    expect(run(base, { ...base, folder: "replaced", head: null }).mutated).toEqual(["vendor/Lib (submodule folder replaced/removed)"]);
    const wip: SubmoduleState = { ...base, dirty: [" M lib.txt abc"] };
    const r = run(wip, { ...wip, dirty: [" M lib.txt abc", "?? extra.txt def"] });
    expect(r.mutated).toEqual(["vendor/Lib (submodule has new files; could not be auto-reverted)"]);
    expect(r.restored).toEqual([]); // WIP is never handed to the restore
    expect(run(wip, base).mutated).toEqual(["vendor/Lib (submodule has modified files; could not be auto-reverted)"]);
    expect(run(base, { ...base, head: OTHER }, false).mutated).toEqual([
      "vendor/Lib (submodule moved from 1111111 to 2222222; could not be auto-reverted)",
    ]);
  });
});
