import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scopedWriterHooks } from "../src/sdk/hooks.ts";
import type { HookConfig } from "../src/sdk/hooks.ts";
import { unsafeVerifyCommandReason } from "../src/sdk/scoping.ts";
import { unsafeExecReason } from "../src/build/exec.ts";
import { makeHoldoutReadDecider } from "../src/build/holdout.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";

/**
 * What a Silverpoint-shaped unit-worktree generator (`unitWorktree`, `allowVerify: true`,
 * `git.agentCommits: agent`) may run without a permission prompt — the matrix `docs/role-runner.md`
 * documents. The fixture is the REAL layout `runRoleInUnitWorktree` produces: the project at
 * `<tmp>/proj` and the generator's workspace at the sibling `<tmp>/proj-unit-u1`, so `ctx.root !== ws`.
 * The hook is composed exactly as `roleRun.ts` composes it for that run (write root = ws, the default
 * deny list, two verify commands, the unit-worktree git allow, ws read scope, the holdout-read deny).
 *
 * "allow" = the hook approves; "not allow" = it denies or defers to the permission mode.
 */

async function decide(cfg: HookConfig, tool_name: string, tool_input: unknown): Promise<string> {
  const cb = cfg.PreToolUse![0]!.hooks[0]!;
  const out: any = await cb({ hook_event_name: "PreToolUse", tool_name, tool_input } as any, "tool_use_id", {} as any);
  return out?.hookSpecificOutput?.permissionDecision ?? "defer";
}

const VERIFY = ["npm test", "make test"];
let tmp: string;
let ctx: Ctx;
let ws: string;
let cfg: HookConfig;

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sparra-genmatrix-")));
  const root = path.join(tmp, "proj");
  ws = path.join(tmp, "proj-unit-u1");
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(ws, ".sparra", "reports"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".sparra", "reports", "r1.md"), "# report\n");
  const paths = new Paths(root);
  await paths.ensureScaffold();
  fs.mkdirSync(path.join(paths.dir, "reports"), { recursive: true });
  fs.writeFileSync(path.join(paths.dir, "reports", "r1.md"), "# report\n");
  ctx = { root, paths, config: defaultConfig(), store: StateStore.create(paths, "existing") };
  cfg = scopedWriterHooks([ws], ctx.config.permission.denyBashContains, VERIFY, {
    unitWorktreeGit: true,
    readScopes: [ws],
    extraDeny: [makeHoldoutReadDecider(ctx, ws)],
  });
});

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const bash = (command: string) => decide(cfg, "Bash", { command });

describe("unit-worktree generator command matrix (Silverpoint #4)", () => {
  it("the fixture is the real unit-worktree layout (ctx.root !== ws)", () => {
    expect(ctx.root).not.toBe(ws);
    expect(path.basename(ws)).toBe(`${path.basename(ctx.root)}-unit-u1`);
  });

  const rows: [group: string, command: string, allowed: boolean][] = [
    // git add / commit — the d3e5a35 unit-worktree allow
    ["git add/commit", "git add Sources/A.swift", true],
    ["git add/commit", 'git commit -m "wip" Sources/A.swift', true],
    // not in build.verifyCommands — expected refusals
    ["unconfigured", "swift build", false],
    ["unconfigured", "swift test --filter Foo", false],
    // read-only git apply (new)
    ["git apply", "git apply --numstat p.diff", true],
    ["git apply", "git apply --stat p.diff", true],
    ["git apply", "git apply --check p.diff", true],
    ["git apply", "git apply p.diff", false],
    ["git apply", "git apply --stat --apply p.diff", false],
    ["git apply", "git apply --numstat --index p.diff", false],
    ["git apply", "git apply -R p.diff", false],
    ["git apply", "git apply --numstat", false],
    ["git apply", "git -C /other apply --numstat p.diff", false],
    ["git apply", "git apply --numstat p.diff --apply", false],
    ["git apply", "git apply --numstat ../outside.diff", false],
    ["git apply", "git apply --numstat /abs/p.diff", false],
    ["git apply", "git apply --numstat *.diff", false],
    ["git apply", "git apply --numstat .sparra/config.yaml", false],
    ["git apply", "git apply --numstat p.diff; touch x", false],
    // a configured verify command with a fully-quoted `|` / `;` / `&` argument (new)
    ["quoted verify", "make test FILTER='a|b'", true],
    ["quoted verify", 'make test FILTER="a|b"', true],
    ["quoted verify", "make test FILTER='a;b&c'", true],
    ["quoted verify", "make test 'a|b'", true],
    ["quoted verify", "make test FILTER=a|b", false],
    ["quoted verify", "make test FILTER='a|b'; touch x", false],
    ["quoted verify", "make test FILTER='a|b' && echo x", false],
    ["quoted verify", 'make test FILTER="a|$(id)"', false],
    ["quoted verify", 'make test FILTER="a|`id`"', false],
    ["quoted verify", "make test FILTER='a|b", false],
    ["quoted verify", "make test FILTER=a'|'b", false],
    ["quoted verify", "rm FILTER='a|b'", false],
    ["quoted verify", 'make test FILTER="a\\" ; touch x"', false],
    ["quoted verify", 'make test FILTER="a\\\\b"', false],
    ["quoted verify", 'make test FILTER="a|${IFS}"', false],
    ["quoted verify", "make test FILTER='a\nb'", false],
    ["quoted verify", "make test FILTER='a|b'tail", false],
    ["quoted verify", "make test FILTER='a|b''c'", false],
    ["quoted verify", "make test FILTER='a|b' > out", false],
    ["quoted verify", "make test FILTER='a|b' | sh", false],
    ["quoted verify", "make test FILTER='rm -rf x'", false],
    ["quoted verify", "make test FILTER='curl http://evil'", false],
    // boundary probes beyond the floor
    ["probe", "git apply --numstat ./.SPARRA/state.json", false],
    ["probe", "git apply --numstat=x p.diff", false],
    ["probe", "git apply --check -- p.diff", false],
    ["probe", "git apply --numstat src/../../x.diff", false],
    ["probe", "git apply --stat --check p.diff q.diff", true],
    ["probe", "make test FILTER='a|b' &", false],
    ["probe", `make test FILTER='a|b'"c"`, false],
    ["probe", "make test -DX='a|b'", false],
    ["probe", "make testx FILTER='a|b'", false],
    ["probe", "make test X='$(id)|'", false],
    ["probe", "make test FILTER='a|b' 'c;d'", true],
    // red-run shell frames stay refused — contracts must not need them
    ["shell frame", "set -e; npm test", false],
    ["shell frame", "trap 'rm -f x' EXIT", false],
    ["shell frame", "out=$(mktemp)", false],
    ["shell frame", "cmp a b", false],
  ];

  for (const [group, command, allowed] of rows)
    it(`${group}: ${JSON.stringify(command)} → ${allowed ? "allow" : "not allow"}`, async () => {
      const d = await bash(command);
      if (allowed) expect(d).toBe("allow");
      else expect(d).not.toBe("allow");
    });

  it("the newline row really carries a newline (a control char, not the two characters \\n)", () => {
    expect(rows.find(([, c]) => c.startsWith("make test FILTER='a\nb"))).toBeDefined();
  });

  it("reads of .sparra/reports — recorded as they are today (holdout.ts unchanged)", async () => {
    expect(await decide(cfg, "Read", { file_path: path.join(ws, ".sparra", "reports", "r1.md") })).toBe("allow");
    expect(await decide(cfg, "Read", { file_path: path.join(ctx.root, ".sparra", "reports", "r1.md") })).toBe("deny");
    expect(await decide(cfg, "Glob", { path: ws, pattern: ".sparra/reports/*.md" })).toBe("deny");
    expect(await bash("cat .sparra/reports/r1.md")).not.toBe("allow");
  });

  it("the executor stays strict on the quoted-argument shape", () => {
    expect(unsafeVerifyCommandReason("make test FILTER='a|b'")).not.toBeNull();
    expect(unsafeExecReason("make test FILTER='a|b'", ["make test"])).not.toBeNull();
  });

  it("read-only git apply is gated on unitWorktreeGit", async () => {
    const plain = scopedWriterHooks([ws], ctx.config.permission.denyBashContains, VERIFY, {
      readScopes: [ws],
      extraDeny: [makeHoldoutReadDecider(ctx, ws)],
    });
    expect(await decide(plain, "Bash", { command: "git apply --numstat p.diff" })).not.toBe("allow");
    expect(await decide(plain, "Bash", { command: "git add Sources/A.swift" })).not.toBe("allow");
  });
});
