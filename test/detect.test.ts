import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { deriveVerifyCommands, detect, detectIosCli, isAppleProject, makefileTargets, onPath } from "../src/detect.ts";
import { unsafeExecReason } from "../src/build/exec.ts";

/** Create a fresh temporary directory and return its path. */
function makeTmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sparra-test-"));
}

const dirsToClean: string[] = [];

function tmpDir(): string {
  const d = makeTmp();
  dirsToClean.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirsToClean.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("detect", () => {
  it("returns greenfield with sourceFileCount:0 and no signals for an empty dir", () => {
    const dir = tmpDir();
    const result = detect(dir);
    expect(result.mode).toBe("greenfield");
    expect(result.sourceFileCount).toBe(0);
    expect(result.signals).toEqual([]);
    expect(result.light).toBe(false);
  });

  it("returns existing when dir has package.json + one .ts source file", () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, "package.json"), '{"name":"test"}', "utf8");
    fs.writeFileSync(path.join(dir, "index.ts"), "export {};", "utf8");
    const result = detect(dir);
    expect(result.mode).toBe("existing");
    expect(result.sourceFileCount).toBe(1);
  });

  it("CRITICAL: returns existing with 'git history present' when manifest + .git/refs/heads has a file", () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, "package.json"), '{"name":"test"}', "utf8");
    // Simulate git history: create .git/refs/heads/main
    const headsDir = path.join(dir, ".git", "refs", "heads");
    fs.mkdirSync(headsDir, { recursive: true });
    fs.writeFileSync(path.join(headsDir, "main"), "abc123\n", "utf8");

    const result = detect(dir);
    expect(result.mode).toBe("existing");
    expect(result.signals).toContain("git history present");
    // No source files were present; only manifest + git triggered existing
    expect(result.sourceFileCount).toBe(0);
  });

  it("CRITICAL: returns greenfield with light:true when only package.json present (no source, no .git)", () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, "package.json"), '{"name":"test"}', "utf8");
    const result = detect(dir);
    expect(result.mode).toBe("greenfield");
    expect(result.light).toBe(true);
    expect(result.sourceFileCount).toBe(0);
  });

  it("returns existing when 3 or more source files are present regardless of manifest", () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, "a.ts"), "", "utf8");
    fs.writeFileSync(path.join(dir, "b.ts"), "", "utf8");
    fs.writeFileSync(path.join(dir, "c.ts"), "", "utf8");
    const result = detect(dir);
    expect(result.mode).toBe("existing");
    expect(result.sourceFileCount).toBe(3);
  });

  it("skips Swift/Xcode/CocoaPods build-output dirs at ANY depth; other dot-dirs only at depth 0", () => {
    const dir = tmpDir();
    write(dir, "Package.swift", "//");
    write(dir, "Sources/a.swift", "//");
    write(dir, "Sources/b.swift", "//");
    write(dir, "pkg/.hidden/k.ts", "//"); // nested non-build dot-dir: still counted
    write(dir, ".github/x.ts", "//"); // depth-0 dot-dir: skipped as before
    write(dir, "pkg/.build/checkouts/dep/CMakeLists.txt", "x");
    for (const p of [".build", ".swiftpm", ".spm", "DerivedData", ".derivedData", "Pods", "Carthage"]) {
      write(dir, `pkg/${p}/deep/z.swift`, "//");
      write(dir, `${p}/z.swift`, "//");
    }
    const r = detect(dir);
    expect(r.sourceFileCount).toBe(4);
    const signals = r.signals.join("|");
    expect(signals).toContain("Package.swift");
    expect(signals).not.toContain("CMakeLists.txt");
  });
});

function write(root: string, rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text, "utf8");
}

describe("deriveVerifyCommands", () => {
  const derive = (files: Record<string, string>) => {
    const dir = tmpDir();
    for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
    return deriveVerifyCommands(dir);
  };
  const commands = (files: Record<string, string>) => derive(files).map((e) => e.command);

  const MAKEFILE = "VAR := 1\nX ?= 2\nY += 3\nZ ::= 4\nW = a:b\n.PHONY: test build\n%.o: %.c\n\tcc\ntest:\n\tswift test\nbuild: deps\nserver-test:\ncurl-test:\nhelp:\ninstall:\n$(OUT): x\n";

  it("Makefile: verb and -test/test- targets → make <t>; skips assignments, pattern rules, .-targets, others", () => {
    expect(derive({ Makefile: MAKEFILE })).toEqual([
      { command: "make test", source: "Makefile" },
      { command: "make build", source: "Makefile" },
      { command: "make server-test", source: "Makefile" },
    ]);
    expect(makefileTargets(MAKEFILE)).toContain("curl-test"); // parsed — then dropped by the validator
    expect(commands({ GNUmakefile: "check lint: a\ntest-unit::\n" })).toEqual(["make check", "make lint", "make test-unit"]);
    expect(derive({ makefile: "verify:\n" })).toEqual([{ command: "make verify", source: "makefile" }]);
  });

  it("package.json scripts → npm by default, pnpm/yarn by lockfile (pnpm wins); other scripts not emitted", () => {
    const pkg = JSON.stringify({ scripts: { test: "vitest", typecheck: "tsc", lint: "eslint", build: "tsc -b", check: "x", dev: "vite", start: "node ." } });
    expect(commands({ "package.json": pkg })).toEqual(["npm test", "npm run typecheck", "npm run build", "npm run lint", "npm run check"]);
    expect(commands({ "package.json": pkg, "pnpm-lock.yaml": "" })[0]).toBe("pnpm test");
    expect(commands({ "package.json": pkg, "yarn.lock": "" })).toEqual(["yarn test", "yarn run typecheck", "yarn run build", "yarn run lint", "yarn run check"]);
    expect(commands({ "package.json": pkg, "yarn.lock": "", "pnpm-lock.yaml": "" })[1]).toBe("pnpm run typecheck");
    expect(derive({ "package.json": '{"scripts":{"test":"x"}}' })).toEqual([{ command: "npm test", source: "package.json" }]);
  });

  it("a malformed package.json or non-object scripts is skipped without throwing; other sources still derive", () => {
    expect(commands({ "package.json": "{not json", Makefile: "test:\n" })).toEqual(["make test"]);
    expect(commands({ "package.json": '{"scripts":["test"]}', Makefile: "test:\n" })).toEqual(["make test"]);
    expect(commands({ "package.json": '{"scripts":"test"}' })).toEqual([]);
    expect(commands({ "package.json": "null" })).toEqual([]);
    expect(commands({ "package.json": "{not json" })).toEqual([]);
  });

  it("Package.swift / Cargo.toml / go.mod → build + test; pytest config → python -m pytest", () => {
    expect(derive({ "Package.swift": "//" })).toEqual([
      { command: "swift build", source: "Package.swift" },
      { command: "swift test", source: "Package.swift" },
    ]);
    expect(commands({ "Cargo.toml": "" })).toEqual(["cargo build", "cargo test"]);
    expect(commands({ "go.mod": "" })).toEqual(["go build", "go test"]);
    expect(derive({ "pyproject.toml": "[tool.pytest.ini_options]\n" })).toEqual([{ command: "python -m pytest", source: "pyproject.toml" }]);
    expect(commands({ "pyproject.toml": "[project]\nname='x'\n" })).toEqual([]);
    expect(derive({ "pytest.ini": "" })).toEqual([{ command: "python -m pytest", source: "pytest.ini" }]);
    expect(derive({ "setup.cfg": "[metadata]\n[tool:pytest]\n" })).toEqual([{ command: "python -m pytest", source: "setup.cfg" }]);
    expect(commands({ "setup.cfg": "[metadata]\n" })).toEqual([]);
  });

  it("follows the source order, dedups, and reads the ROOT only", () => {
    expect(commands({ Makefile: "test:\n", "package.json": '{"scripts":{"test":"x"}}', "Package.swift": "//", "go.mod": "" })).toEqual([
      "make test", "npm test", "swift build", "swift test", "go build", "go test",
    ]);
    expect(commands({ "sub/Makefile": "test:\n", "sub/Package.swift": "//" })).toEqual([]);
  });

  it("a lone XcodeGen project.yml derives nothing (xcodegen is not an allowlisted argv[0])", () => {
    expect(commands({ "project.yml": "name: App\n" })).toEqual([]);
    expect(unsafeExecReason("xcodegen generate")).not.toBeNull();
  });

  it("fs is injectable", () => {
    const files: Record<string, string> = { "/r/Makefile": "lint:\n", "/r/Cargo.toml": "" };
    const r = deriveVerifyCommands("/r", {
      exists: (p) => p in files,
      readFile: (p) => files[p],
      readdir: () => Object.keys(files).map((p) => path.basename(p)),
    });
    expect(r.map((e) => e.command)).toEqual(["make lint", "cargo build", "cargo test"]);
  });

  it("EVERY derived entry from every fixture passes the executor validator; make curl-test is dropped", () => {
    const fixtures: Record<string, string>[] = [
      { Makefile: MAKEFILE },
      { "package.json": JSON.stringify({ scripts: { test: "", typecheck: "", build: "", lint: "", check: "" } }) },
      { "package.json": '{"scripts":{"test":"","lint":""}}', "pnpm-lock.yaml": "" },
      { "package.json": '{"scripts":{"test":"","lint":""}}', "yarn.lock": "" },
      { "Package.swift": "//", "Cargo.toml": "", "go.mod": "", "pytest.ini": "" },
      { "pyproject.toml": "pytest" },
      { "setup.cfg": "[tool:pytest]\n" },
      { Makefile: "test:\ncurl-test:\n" },
    ];
    let total = 0;
    for (const f of fixtures) {
      for (const e of derive(f)) {
        total++;
        expect(unsafeExecReason(e.command), e.command).toBeNull();
      }
    }
    expect(total).toBeGreaterThan(15);
    expect(commands({ Makefile: "test:\ncurl-test:\n" })).toEqual(["make test"]);
  });
});

describe("detectIosCli / isAppleProject", () => {
  it("prefers mobilebuildmcp, then xcodebuildmcp; undefined when neither is installed", () => {
    const dir = tmpDir();
    write(dir, "Package.swift", "//");
    expect(detectIosCli(dir, () => true)).toBe("mobilebuildmcp");
    expect(detectIosCli(dir, (b) => b === "xcodebuildmcp")).toBe("xcodebuildmcp");
    expect(detectIosCli(dir, () => false)).toBeUndefined();
  });

  it("an Apple project is project.yml, Tuist, Package.swift or a root *.xcodeproj DIRECTORY; else no cli", () => {
    const yml = tmpDir();
    write(yml, "project.yml", "name: App\n");
    expect(detectIosCli(yml, () => true)).toBe("mobilebuildmcp");
    const xcodeproj = tmpDir();
    fs.mkdirSync(path.join(xcodeproj, "App.xcodeproj"));
    expect(isAppleProject(xcodeproj)).toBe(true);
    const plain = tmpDir();
    write(plain, "package.json", '{"scripts":{"test":"x"}}');
    write(plain, "sub/Package.swift", "//");
    expect(isAppleProject(plain)).toBe(false);
    expect(detectIosCli(plain, () => true)).toBeUndefined();
  });

  it("onPath scans PATH for an executable file (no subprocess)", () => {
    const bin = tmpDir();
    write(bin, "tool", "#!/bin/sh\n");
    fs.chmodSync(path.join(bin, "tool"), 0o755);
    write(bin, "noexec", "x");
    fs.mkdirSync(path.join(bin, "adir"));
    const envPath = ["/nonexistent", bin].join(path.delimiter);
    expect(onPath("tool", envPath)).toBe(true);
    expect(onPath("noexec", envPath)).toBe(false);
    expect(onPath("adir", envPath)).toBe(false);
    expect(onPath("missing", envPath)).toBe(false);
  });
});
