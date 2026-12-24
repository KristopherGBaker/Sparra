import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EvidenceDeps } from "../../src/build/evidence.ts";
import type { ExecOutcome } from "../../src/build/exec.ts";

/** An evidence fixture: `ws` is the graded workspace; `cleanup` removes everything it made. */
export interface EvidenceRepo {
  ws: string;
  read: (rel: string) => string;
  cleanup: () => void;
}

/** A temp git repo at `dir` with a committed `Package.resolved` + `Other.swift`. */
function initRepo(dir: string): (dir: string, ...a: string[]) => Buffer {
  const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-C", cwd, ...a], { stdio: "pipe" });
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "Package.resolved"), "HEAD pins\n");
  fs.writeFileSync(path.join(dir, "Other.swift"), "HEAD other\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return git;
}

/** The uncommitted generator edits both fixtures carry before the gates. */
function dirty(ws: string): EvidenceRepo {
  fs.writeFileSync(path.join(ws, "Package.resolved"), "generator pins\n");
  fs.writeFileSync(path.join(ws, "Other.swift"), "generator other\n");
  return { ws, read: (rel) => fs.readFileSync(path.join(ws, rel), "utf8"), cleanup: () => {} };
}

/**
 * rr-evidence fixtures shared by the two verdict paths' tests: a LINKED git worktree (`git worktree
 * add` off a temp repo — an isolated checkout, so gate writes are put back) whose tracked
 * `Package.resolved` carries an uncommitted generator edit (plus one other dirty file).
 */
export function makeEvidenceRepo(): EvidenceRepo {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-evrepo-")));
  const main = path.join(base, "main");
  const git = initRepo(main);
  const ws = path.join(base, "wt");
  git(main, "worktree", "add", "-q", "-b", "sparra/evidence-wt", ws);
  return { ...dirty(ws), cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

/** The in-place variant: the same edits in a PLAIN repo (a person's own checkout — not isolated, so
 *  gate writes are left as they are). */
export function makePlainEvidenceRepo(): EvidenceRepo {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-evplain-")));
  initRepo(ws);
  return { ...dirty(ws), cleanup: () => fs.rmSync(ws, { recursive: true, force: true }) };
}

/** A fake evidence runner: per-command outcome (default exit 0); `swift test` rewrites the repo's
 *  `Package.resolved` when `ws` is given. Uses the real tree seam unless `treeFn` is overridden. */
export function evidenceRunner(per: Record<string, Partial<Extract<ExecOutcome, { ran: true }>>> = {}, ws?: string) {
  const calls: string[] = [];
  const deps: Partial<EvidenceDeps> = {
    runCommandFn: async (_w, command) => {
      calls.push(command);
      if (ws && command === "swift test") fs.writeFileSync(path.join(ws, "Package.resolved"), "rewritten by swift test\n");
      return { ran: true, command, exitCode: 0, stdout: "", stderr: "", timedOut: false, ...per[command] };
    },
    headFn: () => "abc1234",
    dirtyFn: () => true,
    nowFn: () => 0,
  };
  return { calls, deps };
}

/** The tree seam for a non-git workspace (no git spawned). */
export const NO_TREE: EvidenceDeps["treeFn"] = {
  trackedChanges: () => null,
  headState: () => ({ kind: "missing" }),
  readState: () => ({ kind: "missing" }),
  restore: () => {},
};

/** A model verdict over `total` assertions, the last `unrun` of them un-run, saying `pass` at ~90. */
export function passJson(total = 1, unrun = 0): string {
  const ids = Array.from({ length: total }, (_, i) => i + 1);
  const un = ids.slice(total - unrun);
  return (
    "```json\n" +
    JSON.stringify({
      assertions: ids.map((id) => ({ id, pass: true, evidence: "ok" })),
      unrunAssertionIds: un,
      scores: { design: 90, originality: 90, craft: 90, functionality: 90 },
      verdict: "pass",
      blocking: [],
      notes: "n",
    }) +
    "\n```"
  );
}
