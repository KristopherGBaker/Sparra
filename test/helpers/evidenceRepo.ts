import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EvidenceDeps } from "../../src/build/evidence.ts";
import type { ExecOutcome } from "../../src/build/exec.ts";

/**
 * rr-evidence fixtures shared by the two verdict paths' tests: a temp git repo whose tracked
 * `Package.resolved` carries an uncommitted generator edit (plus one other dirty file), and a fake
 * evidence runner whose `swift test` rewrites `Package.resolved` the way SwiftPM does.
 */
export function makeEvidenceRepo(): { ws: string; read: (rel: string) => string; cleanup: () => void } {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-evrepo-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", ws, ...a], { stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(ws, "Package.resolved"), "HEAD pins\n");
  fs.writeFileSync(path.join(ws, "Other.swift"), "HEAD other\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  fs.writeFileSync(path.join(ws, "Package.resolved"), "generator pins\n");
  fs.writeFileSync(path.join(ws, "Other.swift"), "generator other\n");
  return {
    ws,
    read: (rel) => fs.readFileSync(path.join(ws, rel), "utf8"),
    cleanup: () => fs.rmSync(ws, { recursive: true, force: true }),
  };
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
export const NO_TREE: EvidenceDeps["treeFn"] = { trackedChanges: () => null, headBytes: () => null, readBytes: () => null, restore: () => {} };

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
