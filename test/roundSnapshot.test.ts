import { describe, it, expect, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  snapshotRound,
  restoreSnapshot,
  pruneSnapshotRefs,
  listSnapshotRefs,
  snapshotRefName,
  SNAPSHOT_NAMESPACE,
  type RestoreInput,
} from "../src/build/snapshot.ts";
import { maybeResetWorkspace } from "../src/build/reset.ts";
import { cmdClean } from "../src/phases/clean.ts";
import { cmdFinish, type FinishDeps } from "../src/phases/finish.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";

// Real temp git repos (no network, no model). Generous timeouts: every case spawns many git processes.
const T = 60_000;

const REDIRECT = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"];
function git(dir: string, args: string[], env: Record<string, string> = {}): string {
  const e: NodeJS.ProcessEnv = { ...process.env };
  for (const k of REDIRECT) delete e[k];
  const r = spawnSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
    env: { ...e, ...env },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

/** Verify step 5's command: absent temp index initialised from HEAD, GIT_INDEX_FILE on every call. */
function fullTreeOid(ws: string): string {
  const idx = path.join(os.tmpdir(), `sparra-test-idx-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    git(ws, ["read-tree", "HEAD"], { GIT_INDEX_FILE: idx });
    git(ws, ["add", "-A"], { GIT_INDEX_FILE: idx });
    return git(ws, ["write-tree"], { GIT_INDEX_FILE: idx }).trim();
  } finally {
    fs.rmSync(idx, { force: true });
  }
}

const read = (ws: string, rel: string) => fs.readFileSync(path.join(ws, rel), "utf8");
const has = (ws: string, rel: string) => fs.existsSync(path.join(ws, rel));
const write = (ws: string, rel: string, body: string) => {
  fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
  fs.writeFileSync(path.join(ws, rel), body);
};

/** Every non-.git file → its bytes (ignored files included) — the "worktree byte-identical" probe. */
function worktreeBytes(ws: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (ent.name === ".git") continue;
      const abs = path.join(d, ent.name);
      if (ent.isDirectory()) walk(abs);
      else out[path.relative(ws, abs)] = fs.readFileSync(abs, "base64");
    }
  };
  walk(ws);
  return out;
}

function anchors(ws: string) {
  return {
    head: git(ws, ["rev-parse", "HEAD"]).trim(),
    branch: git(ws, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
    index: git(ws, ["ls-files", "-s"]),
  };
}

/** Base repo on `sparra/x`: a.txt, c.txt, .gitignore = scratch/. */
function makeRepo(): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-snap-")));
  git(ws, ["init", "-q", "-b", "sparra/x"]);
  write(ws, "a.txt", "A-HEAD\n");
  write(ws, "c.txt", "C-HEAD\n");
  write(ws, ".gitignore", "scratch/\n");
  git(ws, ["add", "-A"]);
  git(ws, ["commit", "-q", "-m", "base"]);
  return ws;
}

/** State S1: edit a.txt (staged), add new/b.txt, delete c.txt, ignored scratch/k present. */
function toS1(ws: string): void {
  write(ws, "a.txt", "A-S1\n");
  git(ws, ["add", "a.txt"]); // dirty index
  write(ws, "new/b.txt", "B-S1\n");
  fs.rmSync(path.join(ws, "c.txt"));
  write(ws, "scratch/k", "KEEP\n");
}

/** State S2 (from S1): different a.txt, re-create c.txt, add extra.txt, drop new/b.txt. */
function toS2(ws: string): void {
  write(ws, "a.txt", "A-S2\n");
  write(ws, "c.txt", "C-S2\n");
  write(ws, "extra.txt", "EXTRA\n");
  fs.rmSync(path.join(ws, "new"), { recursive: true });
}

const gate = (ws: string, over: Partial<RestoreInput> = {}): Omit<RestoreInput, "ref"> => ({
  workspaceDir: ws,
  persistedWorkspaceDir: ws,
  recordedBranch: "sparra/x",
  branchPrefix: "sparra/",
  ...over,
});

describe("snapshotRound — assertion 1: non-invasive (real git)", () => {
  it("captures tracked+staged+untracked+deletion, excludes ignored; HEAD/branch/index/worktree untouched", () => {
    const ws = makeRepo();
    try {
      toS1(ws);
      const before = { ...anchors(ws), bytes: worktreeBytes(ws) };
      const res = snapshotRound({ workspaceDir: ws, runId: "run1", itemId: "item-001", round: 1 });
      expect(res.ok).toBe(true);
      const ref = "refs/sparra/snapshots/run1/item-001/r1";
      expect(res.ok && res.ref).toBe(ref);
      expect(git(ws, ["for-each-ref", "--format=%(refname)", "refs/sparra/snapshots"]).trim()).toBe(ref);
      expect({ ...anchors(ws), bytes: worktreeBytes(ws) }).toEqual(before);
      // The snapshot tree: edited a.txt + new/b.txt; no c.txt; no scratch/k.
      expect(git(ws, ["cat-file", "-t", ref]).trim()).toBe("commit");
      expect(git(ws, ["show", `${ref}:a.txt`])).toBe("A-S1\n");
      expect(git(ws, ["show", `${ref}:new/b.txt`])).toBe("B-S1\n");
      const files = git(ws, ["ls-tree", "-r", "--name-only", ref]).split("\n").filter(Boolean);
      expect(files).not.toContain("c.txt");
      expect(files).not.toContain("scratch/k");
      expect(git(ws, ["rev-parse", `${ref}^{tree}`]).trim()).toBe(fullTreeOid(ws));
      // The snapshot commit's parent is HEAD (reachable history, nothing rewritten).
      expect(git(ws, ["rev-parse", `${ref}^`]).trim()).toBe(before.head);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, T);

  it("never throws: a non-git dir and a repo SUBDIR both return ok:false (no refs written)", () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-nogit-"));
    const ws = makeRepo();
    try {
      const a = snapshotRound({ workspaceDir: plain, runId: "r", itemId: "i", round: 1 });
      expect(a.ok).toBe(false);
      fs.mkdirSync(path.join(ws, "sub"));
      const b = snapshotRound({ workspaceDir: path.join(ws, "sub"), runId: "r", itemId: "i", round: 1 });
      expect(b.ok).toBe(false);
      if (!b.ok) expect(b.reason).toMatch(/toplevel/);
      expect(listSnapshotRefs(ws)).toEqual([]);
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, T);

  it("excluded (holdout) paths are never captured and survive a restore untouched", () => {
    const ws = makeRepo();
    try {
      write(ws, "HOLDOUT.md", "SECRET-1\n");
      write(ws, "a.txt", "A-R1\n");
      const r1 = snapshotRound({ workspaceDir: ws, runId: "run", itemId: "it", round: 1, exclude: [path.join(ws, "HOLDOUT.md")] });
      expect(r1.ok).toBe(true);
      const ref = snapshotRefName("run", "it", 1);
      expect(git(ws, ["ls-tree", "-r", "--name-only", ref])).not.toContain("HOLDOUT.md");
      write(ws, "HOLDOUT.md", "SECRET-2\n");
      write(ws, "a.txt", "A-R2\n");
      const rr = restoreSnapshot({ ...gate(ws), ref, exclude: [path.join(ws, "HOLDOUT.md")] });
      expect(rr.restored).toBe(true);
      expect(read(ws, "a.txt")).toBe("A-R1\n");
      expect(read(ws, "HOLDOUT.md")).toBe("SECRET-2\n"); // neither deleted nor rewritten
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, T);

  it("sanitizes model-chosen item ids into a valid ref component (still inside the namespace)", () => {
    expect(snapshotRefName("build-1", "item 1/../x", 3)).toMatch(/^refs\/sparra\/snapshots\/build-1\/[A-Za-z0-9._-]+\/r3$/);
    expect(snapshotRefName("build-1", "item 1/../x", 3)).not.toContain("..");
  });
});

describe("restoreSnapshot — assertion 2: reproduces the snapshot, not HEAD (real git)", () => {
  it("restoring r1 from S2 yields r1's full tree; ignored + HEAD/branch/index untouched; r2 contrast", () => {
    const ws = makeRepo();
    try {
      toS1(ws);
      expect(snapshotRound({ workspaceDir: ws, runId: "run", itemId: "item-001", round: 1 }).ok).toBe(true);
      toS2(ws);
      expect(snapshotRound({ workspaceDir: ws, runId: "run", itemId: "item-001", round: 2 }).ok).toBe(true);
      const r1 = "refs/sparra/snapshots/run/item-001/r1";
      const r2 = "refs/sparra/snapshots/run/item-001/r2";
      const before = anchors(ws);

      const res = restoreSnapshot({ ...gate(ws), ref: r1 });
      expect(res).toEqual({ restored: true, tree: git(ws, ["rev-parse", `${r1}^{tree}`]).trim() });
      expect(fullTreeOid(ws)).toBe(git(ws, ["rev-parse", `${r1}^{tree}`]).trim());
      expect(has(ws, "extra.txt")).toBe(false);
      expect(has(ws, "c.txt")).toBe(false);
      expect(read(ws, "new/b.txt")).toBe("B-S1\n");
      expect(read(ws, "a.txt")).toBe("A-S1\n");
      expect(read(ws, "a.txt")).not.toBe(git(ws, ["show", "HEAD:a.txt"]));
      expect(read(ws, "scratch/k")).toBe("KEEP\n");
      expect(anchors(ws)).toEqual(before);

      // Contrast: restoring r2 instead yields r2's tree (not r1's, not HEAD's).
      const res2 = restoreSnapshot({ ...gate(ws), ref: r2 });
      expect(res2.restored).toBe(true);
      expect(fullTreeOid(ws)).toBe(git(ws, ["rev-parse", `${r2}^{tree}`]).trim());
      expect(fullTreeOid(ws)).not.toBe(git(ws, ["rev-parse", `${r1}^{tree}`]).trim());
      expect(read(ws, "c.txt")).toBe("C-S2\n");
      expect(read(ws, "extra.txt")).toBe("EXTRA\n");
      expect(has(ws, "new")).toBe(false); // emptied dir pruned
      expect(read(ws, "scratch/k")).toBe("KEEP\n");
      expect(anchors(ws)).toEqual(before);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, T);

  it("a missing (vanished) snapshot ref THROWS — never reported as restored", () => {
    const ws = makeRepo();
    try {
      expect(() => restoreSnapshot({ ...gate(ws), ref: "refs/sparra/snapshots/run/i/r9" })).toThrow();
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, T);

  it("refuses a ref outside the Sparra snapshot namespace, touching nothing", () => {
    const ws = makeRepo();
    try {
      write(ws, "a.txt", "DIRTY\n");
      const r = restoreSnapshot({ ...gate(ws), ref: "refs/heads/sparra/x" });
      expect(r.restored).toBe(false);
      if (!r.restored) expect(r.reason).toMatch(/outside the Sparra snapshot namespace/);
      expect(read(ws, "a.txt")).toBe("DIRTY\n");
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, T);
});

describe("restoreSnapshot — assertion 8: ownership gates (real git; dirty files untouched on refusal)", () => {
  /** Snapshot a clean-ish r1, then dirty the tree so a wrongful restore would be visible. */
  function fixture(): { ws: string; ref: string; dirty: () => void; assertUntouched: () => void } {
    const ws = makeRepo();
    write(ws, "a.txt", "A-R1\n");
    expect(snapshotRound({ workspaceDir: ws, runId: "run", itemId: "it", round: 1 }).ok).toBe(true);
    const dirty = () => {
      write(ws, "a.txt", "A-DIRTY\n");
      write(ws, "untracked.txt", "U\n");
    };
    dirty();
    const assertUntouched = () => {
      expect(read(ws, "a.txt")).toBe("A-DIRTY\n");
      expect(read(ws, "untracked.txt")).toBe("U\n");
    };
    return { ws, ref: snapshotRefName("run", "it", 1), dirty, assertUntouched };
  }

  it("in-place (no recorded branch) → refused", () => {
    const f = fixture();
    try {
      const r = restoreSnapshot({ ...gate(f.ws, { recordedBranch: undefined }), ref: f.ref });
      expect(r).toEqual({ restored: false, reason: expect.stringMatching(/no recorded Sparra branch/) });
      f.assertUntouched();
    } finally {
      fs.rmSync(f.ws, { recursive: true, force: true });
    }
  }, T);

  it("recorded `main` (not Sparra-prefixed) while live branch is main → refused", () => {
    const f = fixture();
    try {
      git(f.ws, ["checkout", "-q", "-b", "main"]);
      const r = restoreSnapshot({ ...gate(f.ws, { recordedBranch: "main" }), ref: f.ref });
      expect(r).toEqual({ restored: false, reason: expect.stringMatching(/not Sparra-owned/) });
      f.assertUntouched();
    } finally {
      fs.rmSync(f.ws, { recursive: true, force: true });
    }
  }, T);

  it("detached HEAD → refused", () => {
    const f = fixture();
    try {
      git(f.ws, ["checkout", "-q", "--detach"]);
      const r = restoreSnapshot({ ...gate(f.ws), ref: f.ref });
      expect(r).toEqual({ restored: false, reason: expect.stringMatching(/detached/) });
      f.assertUntouched();
    } finally {
      fs.rmSync(f.ws, { recursive: true, force: true });
    }
  }, T);

  it("live sparra/other ≠ recorded sparra/x → refused", () => {
    const f = fixture();
    try {
      git(f.ws, ["checkout", "-q", "-b", "sparra/other"]);
      const r = restoreSnapshot({ ...gate(f.ws), ref: f.ref });
      expect(r).toEqual({ restored: false, reason: expect.stringMatching(/sparra\/other.*≠ recorded Sparra branch "sparra\/x"/) });
      f.assertUntouched();
    } finally {
      fs.rmSync(f.ws, { recursive: true, force: true });
    }
  }, T);

  it("workspace ≠ persisted workspace → refused", () => {
    const f = fixture();
    try {
      const r = restoreSnapshot({ ...gate(f.ws, { persistedWorkspaceDir: "/somewhere/else" }), ref: f.ref });
      expect(r).toEqual({ restored: false, reason: expect.stringMatching(/not the persisted build workspace/) });
      f.assertUntouched();
    } finally {
      fs.rmSync(f.ws, { recursive: true, force: true });
    }
  }, T);

  it("mutation contrast: autoCommit OFF + every ownership gate holding → reset.ts refuses, restore PROCEEDS", () => {
    const f = fixture();
    try {
      // The pivot reset requires git.autoCommit; the restore deliberately does not.
      const reset = maybeResetWorkspace({ ...gate(f.ws), resetWorkspaceEnabled: true, autoCommit: false });
      expect(reset).toEqual({ reset: false, reason: expect.stringMatching(/autoCommit/) });
      f.assertUntouched();
      const r = restoreSnapshot({ ...gate(f.ws), ref: f.ref });
      expect(r.restored).toBe(true);
      expect(read(f.ws, "a.txt")).toBe("A-R1\n");
      expect(has(f.ws, "untracked.txt")).toBe(false);
    } finally {
      fs.rmSync(f.ws, { recursive: true, force: true });
    }
  }, T);
});

describe("pruneSnapshotRefs — assertion 11 (real git): item-scoped, never outside the namespace", () => {
  it("deletes only <run>/<item>/*, keeps the other item's refs + a decoy ref", () => {
    const ws = makeRepo();
    try {
      for (const [item, round] of [["item-001", 1], ["item-001", 2], ["item-002", 1]] as const) {
        expect(snapshotRound({ workspaceDir: ws, runId: "run", itemId: item, round }).ok).toBe(true);
      }
      // A prefix-sibling item id (item-0010) must NOT be swept up by item-001's prune.
      expect(snapshotRound({ workspaceDir: ws, runId: "run", itemId: "item-0010", round: 1 }).ok).toBe(true);
      git(ws, ["update-ref", "refs/other/keep", "HEAD"]);
      const pr = pruneSnapshotRefs(ws, { runId: "run", itemId: "item-001" });
      expect(pr.ok).toBe(true);
      expect(pr.deleted.sort()).toEqual(["refs/sparra/snapshots/run/item-001/r1", "refs/sparra/snapshots/run/item-001/r2"]);
      const left = git(ws, ["for-each-ref", "--format=%(refname)"]).split("\n").filter(Boolean);
      expect(left).toContain("refs/sparra/snapshots/run/item-002/r1");
      expect(left).toContain("refs/sparra/snapshots/run/item-0010/r1");
      expect(left).toContain("refs/other/keep");
      expect(left.filter((r) => r.startsWith("refs/sparra/snapshots/run/item-001/"))).toEqual([]);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, T);

  it("whole-namespace prune deletes every snapshot ref and nothing else; a non-git dir is a no-op", () => {
    const ws = makeRepo();
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-nogit-"));
    try {
      snapshotRound({ workspaceDir: ws, runId: "a", itemId: "i", round: 1 });
      snapshotRound({ workspaceDir: ws, runId: "b", itemId: "j", round: 4 });
      git(ws, ["update-ref", "refs/other/keep", "HEAD"]);
      git(ws, ["update-ref", "refs/sparra/other/keep", "HEAD"]); // Sparra-adjacent, but NOT the snapshot namespace
      const pr = pruneSnapshotRefs(ws);
      expect(pr.deleted.length).toBe(2);
      const left = git(ws, ["for-each-ref", "--format=%(refname)"]).split("\n").filter(Boolean);
      expect(left.filter((r) => r.startsWith(`${SNAPSHOT_NAMESPACE}/`))).toEqual([]);
      expect(left).toContain("refs/other/keep");
      expect(left).toContain("refs/sparra/other/keep");
      expect(pruneSnapshotRefs(plain)).toEqual({ ok: true, deleted: [] });
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(plain, { recursive: true, force: true });
    }
  }, T);
});

describe("sparra clean / finish --teardown — assertion 12 (real git refs)", () => {
  async function ctxFor(root: string): Promise<Ctx> {
    const paths = new Paths(root);
    await paths.ensureScaffold();
    const store = StateStore.create(paths, "greenfield");
    await store.save();
    return { root, paths, config: defaultConfig(), store } as unknown as Ctx;
  }
  // Worktree/branch listing faked to empty so ONLY the snapshot-ref path runs against real git.
  const noWorktrees = { listWorktrees: () => [], listBranches: () => [] };

  it("dry-run lists every snapshot ref with 'would delete' and deletes none; --yes deletes all, decoy survives", async () => {
    const ws = makeRepo();
    try {
      snapshotRound({ workspaceDir: ws, runId: "run", itemId: "item-001", round: 1 });
      snapshotRound({ workspaceDir: ws, runId: "run", itemId: "item-002", round: 2 });
      git(ws, ["update-ref", "refs/other/keep", "HEAD"]);
      const ctx = await ctxFor(ws);
      process.env.SPARRA_LOG_IN_TESTS = "1";
      const out: string[] = [];
      const spy = vi.spyOn(process.stdout, "write").mockImplementation((s) => (out.push(String(s)), true));
      let dry;
      try {
        dry = await cmdClean(ctx, {}, noWorktrees);
      } finally {
        spy.mockRestore();
        delete process.env.SPARRA_LOG_IN_TESTS;
      }
      expect(dry.snapshotRefs.sort()).toEqual(["refs/sparra/snapshots/run/item-001/r1", "refs/sparra/snapshots/run/item-002/r2"]);
      expect(dry.deletedSnapshotRefs).toEqual([]);
      const text = out.join("");
      expect(text).toContain("would delete snapshot ref refs/sparra/snapshots/run/item-001/r1");
      expect(text).toContain("would delete snapshot ref refs/sparra/snapshots/run/item-002/r2");
      expect(listSnapshotRefs(ws).length).toBe(2);

      const res = await cmdClean(ctx, { yes: true }, noWorktrees);
      expect(res.deletedSnapshotRefs.sort()).toEqual(["refs/sparra/snapshots/run/item-001/r1", "refs/sparra/snapshots/run/item-002/r2"]);
      expect(listSnapshotRefs(ws)).toEqual([]);
      expect(git(ws, ["for-each-ref", "--format=%(refname)"])).toContain("refs/other/keep");
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, T);

  it("finish --teardown prunes the namespace (real git), decoy survives; injected dep is invoked", async () => {
    const ws = makeRepo();
    try {
      snapshotRound({ workspaceDir: ws, runId: "run", itemId: "item-001", round: 1 });
      git(ws, ["update-ref", "refs/other/keep", "HEAD"]);
      const ctx = await ctxFor(ws);
      ctx.store.data.build.branch = "sparra/x";
      const fake: Partial<FinishDeps> = {
        isDirty: () => false,
        worktreeForBranch: () => null,
        defaultBranch: () => "main",
        checkout: () => ({ ok: true, out: "" }),
        deleteBranch: () => ({ ok: true, out: "" }),
        branchExists: () => true,
        currentBranch: () => null,
        isTracked: () => false,
      };
      // (a) the REAL prune (default dep) against real refs.
      const r = await cmdFinish(ctx, { teardown: true }, fake);
      expect(r.tornDown).toBe(true);
      expect(listSnapshotRefs(ws)).toEqual([]);
      expect(git(ws, ["for-each-ref", "--format=%(refname)"])).toContain("refs/other/keep");

      // (b) the injected seam is what teardown calls.
      const ctx2 = await ctxFor(ws);
      ctx2.store.data.build.branch = "sparra/x";
      const prune = vi.fn(() => ({ ok: true as const, deleted: [] }));
      await cmdFinish(ctx2, { teardown: true }, { ...fake, pruneSnapshotRefs: prune });
      expect(prune).toHaveBeenCalledWith(ws);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, T);
});
