import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * A real superproject with one real submodule, built entirely from local repos (a `file://` remote),
 * so no test touches the network. Shared by the submodule provisioning / integrity / worktree-removal
 * tests.
 *
 *   <base>/sub    — the submodule's upstream repo (one commit: `lib.txt`, plus a second commit
 *                   `lib.txt` = "v2" on branch `next`, so tests can move the submodule to a real
 *                   non-pinned commit)
 *   <base>/super  — the superproject: `app.txt`, `.gitmodules`, and the gitlink `vendor/Lib` pinned
 *                   at the sub's first commit; the submodule is INITIALIZED in this checkout
 *
 * Every git call runs with an isolated environment (no global/system config, a fixed identity) and
 * `protocol.file.allow=always` passed on the command line only.
 */
export interface SubmoduleFixture {
  /** Temp dir holding everything; remove with `cleanup()`. */
  base: string;
  /** The submodule's upstream repo. */
  subRepo: string;
  /** The superproject checkout (submodule initialized). */
  superRepo: string;
  /** The submodule's path inside the superproject. */
  subPath: string;
  /** The commit the superproject pins the submodule at. */
  pinned: string;
  /** A different, real commit in the submodule repo (branch `next`). */
  other: string;
  /** Run git with the fixture's isolated env; throws on failure; returns trimmed stdout. */
  git: (cwd: string, args: string[]) => string;
  cleanup: () => void;
}

/** The env every fixture git call uses (also handy for tests that shell out themselves). */
export function isolatedGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "fixture",
    GIT_AUTHOR_EMAIL: "fixture@localhost",
    GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "fixture@localhost",
    GIT_TERMINAL_PROMPT: "0",
  };
}

export function makeSubmoduleFixture(): SubmoduleFixture {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-submod-")));
  const env = isolatedGitEnv();
  const git = (cwd: string, args: string[]): string => {
    const r = spawnSync("git", ["-c", "protocol.file.allow=always", "-c", "init.defaultBranch=main", ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} (in ${cwd}) failed: ${r.stdout}${r.stderr}`);
    return (r.stdout || "").trim();
  };

  const subRepo = path.join(base, "sub");
  fs.mkdirSync(subRepo);
  git(subRepo, ["init", "-q"]);
  fs.writeFileSync(path.join(subRepo, "lib.txt"), "v1\n");
  git(subRepo, ["add", "."]);
  git(subRepo, ["commit", "-qm", "lib v1"]);
  const pinned = git(subRepo, ["rev-parse", "HEAD"]);
  git(subRepo, ["checkout", "-qb", "next"]);
  fs.writeFileSync(path.join(subRepo, "lib.txt"), "v2\n");
  git(subRepo, ["commit", "-qam", "lib v2"]);
  const other = git(subRepo, ["rev-parse", "HEAD"]);
  git(subRepo, ["checkout", "-q", "main"]);

  const superRepo = path.join(base, "super");
  fs.mkdirSync(superRepo);
  git(superRepo, ["init", "-q"]);
  fs.writeFileSync(path.join(superRepo, "app.txt"), "app\n");
  const subPath = "vendor/Lib";
  git(superRepo, ["submodule", "add", "-q", `file://${subRepo}`, subPath]);
  git(superRepo, ["add", "."]);
  git(superRepo, ["commit", "-qm", "init with submodule"]);

  return {
    base,
    subRepo,
    superRepo,
    subPath,
    pinned,
    other,
    git,
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}
