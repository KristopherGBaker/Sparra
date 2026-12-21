import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The identity of the Sparra CODE answering a request — not the project it is working on.
 *
 * The `sparra-run` MCP server is a long-lived stdio subprocess: it imports `src/**` once, at launch,
 * and `tsx` does not hot-reload. So a guard/prompt/loop fix landed on disk does NOT reach a server
 * that was already running, and nothing in the envelope said which code produced it. Field cost: two
 * `degraded` contract-generator runs whose denials a holdout fix had already addressed, and no way to
 * tell whether the run had the fix — "confirm whether the fix covers this, AND whether the server
 * needs a restart" was unanswerable from the artifacts.
 *
 * Stamped into the `run_role` envelope so staleness is a fact you can read rather than a hypothesis:
 * compare it against `git -C <sparra> rev-parse --short HEAD` and restart the server if they differ.
 */

/** Sparra's own package root (where this file's package.json lives) — NOT the graded project. */
function packageRoot(): string {
  // src/runnerVersion.ts → <pkg>/src → <pkg>
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

/** Pure: the stamp for a version + optional commit. `0.1.0+20b5c9f`, or just `0.1.0`. */
export function formatRunnerVersion(version: string, commit?: string | null): string {
  return commit ? `${version}+${commit}` : version;
}

let cached: string | undefined;

/**
 * `<package version>+<short HEAD>` for the running code, computed once per process (the answer
 * cannot change without a restart, which is the whole point). Best-effort throughout: a missing
 * package.json yields `unknown`, and a non-git install simply omits the commit.
 */
export function runnerVersion(): string {
  if (cached !== undefined) return cached;
  const root = packageRoot();
  let version = "unknown";
  try {
    version = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version as string) || "unknown";
  } catch {
    // not installed from a readable package — the commit below is still worth having
  }
  let commit: string | null = null;
  try {
    commit = execFileSync("git", ["-C", root, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // installed from a tarball / no git — version alone
  }
  cached = formatRunnerVersion(version, commit || null);
  return cached;
}

/** `staleServer` envelope field: the running server's build differs from its install checkout. */
export interface StaleServer {
  running: string;
  installed: string;
  hint: string;
}

/** Injectable seams for {@link createStalenessCheck} — tests fake all three, so no git runs. */
export interface StalenessDeps {
  /** package.json version as it is on disk NOW (null when unreadable). */
  readVersionFn: () => string | null;
  /** `git rev-parse --short HEAD` of the install dir NOW (null/throw when not a git checkout). */
  readHeadFn: () => string | null;
  nowFn: () => number;
}

/** How long one installed-stamp read is reused — keeps the per-call cost to a cached compare. */
export const STALENESS_TTL_MS = 5_000;

const defaultStalenessDeps: StalenessDeps = {
  readVersionFn: () => {
    try {
      return (JSON.parse(fs.readFileSync(path.join(packageRoot(), "package.json"), "utf8")).version as string) || null;
    } catch {
      return null;
    }
  },
  readHeadFn: () =>
    execFileSync("git", ["-C", packageRoot(), "rev-parse", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null,
  nowFn: () => Date.now(),
};

/** Same `<version>+<commit>` build? Commits compare by PREFIX: git's auto-abbreviated short SHA
 *  can grow a character as the repo grows (`abc1234` → `abc12345` for the SAME commit), which must
 *  not read as a stale server. */
function sameBuild(a: string, b: string): boolean {
  const split = (s: string) => {
    const i = s.lastIndexOf("+");
    return { version: s.slice(0, i), commit: s.slice(i + 1) };
  };
  const x = split(a);
  const y = split(b);
  return x.version === y.version && !!x.commit && !!y.commit && (x.commit.startsWith(y.commit) || y.commit.startsWith(x.commit));
}

/**
 * A long-lived MCP server keeps serving the code it was launched with after the install checkout
 * moves on (fixes land, the user pulls). `running` is captured once at server launch; each check
 * re-reads the install's version + HEAD (cached for {@link STALENESS_TTL_MS}) and returns a
 * `staleServer` note while they differ. Returns undefined — omit the field — when the stamps match,
 * the install is not a git checkout (HEAD unreadable), or the running commit was never known.
 */
export function createStalenessCheck(running: string, deps: Partial<StalenessDeps> = {}): () => StaleServer | undefined {
  const d: StalenessDeps = { ...defaultStalenessDeps, ...deps };
  let memo: { at: number; installed: string | null } | undefined;
  const installedNow = (): string | null => {
    const now = d.nowFn();
    if (memo && now - memo.at < STALENESS_TTL_MS) return memo.installed;
    let head: string | null = null;
    try {
      head = d.readHeadFn();
    } catch {
      head = null;
    }
    const installed = head ? formatRunnerVersion(d.readVersionFn() ?? "unknown", head) : null;
    memo = { at: now, installed };
    return installed;
  };
  return () => {
    if (!running.includes("+")) return undefined; // running commit unknown — nothing to compare
    const installed = installedNow();
    if (!installed || sameBuild(running, installed)) return undefined;
    return {
      running,
      installed,
      hint: "this sparra-run MCP server is running older code than its install checkout — restart the sparra-run MCP server (or start a fresh Claude Code session) to load it",
    };
  };
}
