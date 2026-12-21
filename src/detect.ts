import fs from "node:fs";
import path from "node:path";
import type { Mode } from "./state.ts";
import { unsafeExecReason } from "./build/exec.ts";

const MANIFESTS = [
  "package.json",
  "Cargo.toml",
  "Package.swift",
  "go.mod",
  "pyproject.toml",
  "setup.py",
  "pom.xml",
  "build.gradle",
  "Gemfile",
  "composer.json",
  "CMakeLists.txt",
];

const SOURCE_EXT = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".rs", ".go", ".swift", ".java", ".kt", ".rb", ".php",
  ".c", ".cc", ".cpp", ".h", ".hpp", ".cs", ".scala", ".clj",
]);

// Things that are NOT evidence of an existing codebase.
const IGNORE_DIRS = new Set([".git", ".sparra", "node_modules", "prototypes", "dist", "build", ".venv", "venv", "target", ".next"]);
// Swift/Xcode/CocoaPods/Carthage build output and dependency checkouts — skipped at ANY depth (a
// nested SwiftPM `.build/checkouts` otherwise contributes its deps' manifests and sources).
const IGNORE_BUILD_DIRS = new Set([".build", ".spm", ".swiftpm", "DerivedData", ".derivedData", "Pods", "Carthage"]);
const IGNORE_FILES = new Set(["README.md", "LICENSE", "LICENSE.md", "CODEBASE_MAP.md", "PLAN.md", "CHANGELOG.md", ".gitignore", ".DS_Store"]);

export interface Detection {
  mode: Mode;
  light: boolean; // greenfield-light: partial scaffolding present
  signals: string[];
  sourceFileCount: number;
}

function countSources(dir: string, depth = 0, max = 6): { count: number; manifests: string[] } {
  let count = 0;
  const manifests: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { count, manifests };
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (IGNORE_DIRS.has(e.name) || IGNORE_BUILD_DIRS.has(e.name) || (e.name.startsWith(".") && depth === 0)) continue;
      if (depth < max) {
        const sub = countSources(path.join(dir, e.name), depth + 1, max);
        count += sub.count;
        manifests.push(...sub.manifests);
      }
    } else if (e.isFile()) {
      if (IGNORE_FILES.has(e.name)) continue;
      if (MANIFESTS.includes(e.name)) manifests.push(e.name);
      if (SOURCE_EXT.has(path.extname(e.name))) count++;
    }
  }
  return { count, manifests };
}

function hasGitHistory(root: string): boolean {
  try {
    const headsDir = path.join(root, ".git", "refs", "heads");
    if (fs.existsSync(headsDir) && fs.readdirSync(headsDir).length > 0) return true;
    // packed-refs covers repos with no loose heads
    return fs.existsSync(path.join(root, ".git", "packed-refs"));
  } catch {
    return false;
  }
}

/** Heuristic detection, overridable via --mode. */
export function detect(root: string, override?: Mode): Detection {
  const { count, manifests } = countSources(root);
  const git = hasGitHistory(root);
  const signals: string[] = [];
  if (count > 0) signals.push(`${count} source file(s)`);
  if (manifests.length) signals.push(`manifest(s): ${[...new Set(manifests)].join(", ")}`);
  if (git) signals.push("git history present");

  if (override) {
    return { mode: override, light: override === "greenfield" && (count > 0 || manifests.length > 0), signals, sourceFileCount: count };
  }

  // Existing if there is a meaningful body of source, OR a manifest + any git history.
  const existing = count >= 3 || (manifests.length > 0 && (count >= 1 || git));
  if (existing) {
    return { mode: "existing", light: false, signals, sourceFileCount: count };
  }
  // Greenfield-light: scaffolding (a manifest, or a couple of files) but ~no source.
  const light = manifests.length > 0 || count > 0;
  return { mode: "greenfield", light, signals, sourceFileCount: count };
}

/** How an Apple project's `.xcodeproj` is produced: a Tuist manifest, an XcodeGen spec, or neither. */
export type AppleProjectKind = "tuist" | "xcodegen";

/**
 * Cheap, side-effect-free probe of the workspace ROOT only (no walk): a `Tuist/` dir or a
 * `Project.swift` / `Workspace.swift` manifest → `tuist`; a `project.yml` → `xcodegen`; else
 * undefined. Tuist wins when both are present: its manifests are Tuist-only names, while a
 * `project.yml` can belong to another tool. `exists` is injectable for tests.
 */
export function detectAppleProject(root: string, exists: (p: string) => boolean = fs.existsSync): AppleProjectKind | undefined {
  if (["Tuist", "Project.swift", "Workspace.swift"].some((name) => exists(path.join(root, name)))) return "tuist";
  if (exists(path.join(root, "project.yml"))) return "xcodegen";
  return undefined;
}

/** One `build.verifyCommands` entry `sparra init` derived, and the root file it came from. */
export interface DerivedVerifyCommand {
  command: string;
  source: string;
}

/** The reads `deriveVerifyCommands` needs — injectable for tests, the real fs by default. */
export interface DeriveDeps {
  exists?: (p: string) => boolean;
  /** File text, or undefined when it can't be read. */
  readFile?: (p: string) => string | undefined;
  /** The root's entry names (case-exact — picks which Makefile spelling is present). */
  readdir?: (dir: string) => string[];
}

/** Makefile targets worth gating on: the usual verbs, plus `-test`/`test-` style names. */
const MAKE_TARGET_VERBS = new Set(["test", "build", "check", "verify", "lint", "typecheck"]);
const PACKAGE_SCRIPTS = ["test", "typecheck", "build", "lint", "check"];

function readFileOrUndefined(p: string): string | undefined {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
}

function readdirOrEmpty(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Rule targets from a Makefile's text, in file order: `name:` lines (several names before one
 * colon all count). Skips recipe lines, comments, variable assignments (`=`, `:=`, `::=`, `?=`,
 * `+=`), pattern rules (`%`), `.`-targets (`.PHONY`, `.DEFAULT`) and names containing `$`.
 */
export function makefileTargets(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line || /^\s/.test(line) || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const head = line.slice(0, colon);
    const after = line.slice(colon + 1);
    if (head.includes("=") || after.startsWith("=") || after.startsWith(":=")) continue;
    for (const name of head.trim().split(/\s+/)) {
      if (!name || name.startsWith(".") || /[%$]/.test(name)) continue;
      out.push(name);
    }
  }
  return out;
}

/**
 * The verify commands a project's ROOT files imply, for `sparra init` to write into
 * `build.verifyCommands` (init falls back to the generic default list when this is empty). Pure
 * apart from the injectable reads: Makefile targets → `make <t>`; package.json scripts →
 * `npm`/`pnpm`/`yarn` (by lockfile; pnpm wins); Package.swift, Cargo.toml, go.mod → build + test;
 * pytest config → `python -m pytest`. Every entry must pass the harness executor's validator as a
 * bare command (no allow-prefixes), so one it rejects (e.g. `make curl-test`) is dropped. An
 * XcodeGen `project.yml` adds nothing: `xcodegen` is not an allowlisted argv[0].
 */
export function deriveVerifyCommands(root: string, deps: DeriveDeps = {}): DerivedVerifyCommand[] {
  const has = deps.exists ?? fs.existsSync;
  const read = deps.readFile ?? readFileOrUndefined;
  const out: DerivedVerifyCommand[] = [];
  const add = (command: string, source: string) => {
    if (out.some((e) => e.command === command) || unsafeExecReason(command) !== null) return;
    out.push({ command, source });
  };

  // Matched against the listing, not `exists`: on a case-insensitive fs (macOS) `makefile` would
  // "exist" for a `Makefile` and be reported as the wrong source name.
  const entries = (deps.readdir ?? readdirOrEmpty)(root);
  const makefile = ["GNUmakefile", "makefile", "Makefile"].find((n) => entries.includes(n));
  if (makefile) {
    for (const t of makefileTargets(read(path.join(root, makefile)) ?? "")) {
      if (MAKE_TARGET_VERBS.has(t) || /-test|test-/.test(t)) add(`make ${t}`, makefile);
    }
  }

  if (has(path.join(root, "package.json"))) {
    let scripts: unknown;
    try {
      scripts = (JSON.parse(read(path.join(root, "package.json")) ?? "") as { scripts?: unknown } | null)?.scripts;
    } catch {
      scripts = undefined; // malformed package.json — skip it; other sources still derive
    }
    if (scripts && typeof scripts === "object" && !Array.isArray(scripts)) {
      const pm = has(path.join(root, "pnpm-lock.yaml")) ? "pnpm" : has(path.join(root, "yarn.lock")) ? "yarn" : "npm";
      for (const s of PACKAGE_SCRIPTS) {
        if (Object.hasOwn(scripts, s)) add(s === "test" ? `${pm} test` : `${pm} run ${s}`, "package.json");
      }
    }
  }

  for (const [file, tool] of [["Package.swift", "swift"], ["Cargo.toml", "cargo"], ["go.mod", "go"]] as const) {
    if (has(path.join(root, file))) {
      add(`${tool} build`, file);
      add(`${tool} test`, file);
    }
  }

  const pytestSource = has(path.join(root, "pytest.ini"))
    ? "pytest.ini"
    : /pytest/.test(read(path.join(root, "pyproject.toml")) ?? "")
      ? "pyproject.toml"
      : /^\[tool:pytest\]/m.test(read(path.join(root, "setup.cfg")) ?? "")
        ? "setup.cfg"
        : undefined;
  if (pytestSource) add("python -m pytest", pytestSource);

  return out;
}

/** Whether `bin` is an executable file in one of `envPath`'s directories. A plain fs scan — no
 *  subprocess — so it is cheap and safe from init and guidance building. */
export function onPath(bin: string, envPath: string = process.env.PATH ?? ""): boolean {
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, bin);
    try {
      if (fs.statSync(p).isFile()) {
        fs.accessSync(p, fs.constants.X_OK);
        return true;
      }
    } catch {
      // not here (or not executable) — keep looking
    }
  }
  return false;
}

/** Apple-project probe for `sparra init`: a Tuist/XcodeGen root, a root `Package.swift`, or a root
 *  `*.xcodeproj` (a directory bundle on macOS, so any entry type counts). */
export function isAppleProject(root: string): boolean {
  if (detectAppleProject(root) || fs.existsSync(path.join(root, "Package.swift"))) return true;
  try {
    return fs.readdirSync(root).some((name) => name.endsWith(".xcodeproj"));
  } catch {
    return false;
  }
}

/** The Apple exercise CLI `sparra init` writes as `exercise.ios.cli`: `mobilebuildmcp` (the current
 *  install name) first, then `xcodebuildmcp`; undefined when neither is on PATH or the project
 *  isn't an Apple one. `lookup` is injectable for tests. */
export function detectIosCli(root: string, lookup: (bin: string) => boolean = (b) => onPath(b)): string | undefined {
  if (!isAppleProject(root)) return undefined;
  return ["mobilebuildmcp", "xcodebuildmcp"].find((bin) => lookup(bin));
}
