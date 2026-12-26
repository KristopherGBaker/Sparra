import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import {
  runVerifyCommand,
  unsafeExecReason,
  extractVerifyCommands,
  extractVerifyEntries,
  SCRIPT_BLOCK,
  classifyExec,
  rerunVerifyCommands,
  spawnCpuLoad,
  renderExecOutcome,
  timedOutText,
  verifyTimeoutMs,
  lintVerifyCommands,
  isArgumentToken,
  VERIFY_LINT_MAX,
  type ExecOutcome,
  type LoadHandle,
} from "../src/build/exec.ts";
import { defaultConfig } from "../src/config.ts";
import { LEASE_REDACTED, registerLeaseSecret, resetTouchstoneForTests } from "../src/build/touchstoneLease.ts";
import { allowVerifyBash } from "../src/sdk/scoping.ts";

/**
 * Q3: the harness-side no-model executor. Real-command tests use ONLY local built-ins
 * (`true`/`false`/`echo`/`ls`) — no network, no model calls. `spawnFn` is dependency-injected
 * (a spy wrapping the real spawn) so the safety tests PROVE an unsafe command never spawns.
 */

describe("U3 Part A: the executor path stays strict where the allow-hook loosened (deliberate divergence)", () => {
  const spySpawn = () =>
    vi.fn((...args: Parameters<typeof spawn>) => spawn(...args)) as unknown as typeof spawn & { mock: { calls: unknown[] } };

  it("unsafeExecReason STILL rejects a filter pipe — the executor spawns argv directly, no shell", async () => {
    // The allow-hook grants the filter-pipe shape (Claude Bash runs a real shell)…
    expect(allowVerifyBash("Bash", { command: "npm test | tail -5" }, ["npm test"])).toMatch(/output-shaping/);
    // …but the harness executor must NOT — a pipe would become bogus argv to `npm`.
    expect(unsafeExecReason("npm test | tail -5", ["npm test"])).not.toBeNull();
    expect(unsafeExecReason("npm test 2>&1 | tail -5", ["npm test"])).not.toBeNull();
    // …and it never actually spawns the pipeline.
    const spawnFn = spySpawn();
    const o = await runVerifyCommand(os.tmpdir(), "npm test | tail -5", { spawnFn, allowPrefixes: ["npm test"] });
    expect(o.ran).toBe(false);
    expect(spawnFn).not.toHaveBeenCalled();
  });
});

describe("runVerifyCommand — safety rules (shared with the self-verify allow-path)", () => {
  /** Spy that passes through to the real spawn — counts every actual process launch. */
  const spySpawn = () =>
    vi.fn((...args: Parameters<typeof spawn>) => spawn(...args)) as unknown as typeof spawn & { mock: { calls: unknown[] } };
  const unsafe = [
    "echo a && echo b",
    "echo a; echo b",
    "cat x | grep y",
    "echo hi > out.txt",
    "curl https://example.com",
    "npm install left-pad",
    "git commit -m x",
    "rm -rf scratch",
  ];

  it("rejects chaining/redirect/network/mutation/commit commands WITHOUT spawning", async () => {
    const spawnFn = spySpawn();
    for (const cmd of unsafe) {
      const o = await runVerifyCommand(os.tmpdir(), cmd, { spawnFn });
      expect(o.ran).toBe(false);
      if (!o.ran) expect(o.unsafeReason).toBeTruthy();
    }
    expect(spawnFn).not.toHaveBeenCalled(); // the spy proves NO execution happened
  });

  it("executes a plain allowed command and returns exit 0 + stdout", async () => {
    const spawnFn = spySpawn();
    const o = await runVerifyCommand(os.tmpdir(), "echo ok", { spawnFn });
    expect(o.ran).toBe(true);
    if (o.ran) {
      expect(o.exitCode).toBe(0);
      expect(o.stdout).toContain("ok");
      expect(o.timedOut).toBe(false);
    }
    expect(spawnFn).toHaveBeenCalledTimes(1);
  });

  it("rejects a BARE `rm` (argv[0] basename allowlist, not substring) without spawning", async () => {
    const spawnFn = spySpawn();
    for (const cmd of ["rm", "/bin/rm", "git", "npx vitest run x.ts", "sh -c true", "bash", "sudo ls", "node -e 1+1", "node --eval 1+1"]) {
      const o = await runVerifyCommand(os.tmpdir(), cmd, { spawnFn });
      expect(o.ran, cmd).toBe(false);
      if (!o.ran) expect(o.unsafeReason).toBeTruthy();
    }
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("ALLOWLIST posture: mutating commands with clean argv0s are unsafe pre-spawn and the fs is untouched (real fs)", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-exec-allow-"));
    const victim = path.join(ws, "victim.txt");
    fs.writeFileSync(victim, "still here");
    const spawnFn = spySpawn();
    const find = await runVerifyCommand(ws, "find victim.txt -delete", { spawnFn });
    expect(find.ran).toBe(false); // find is not a build/test runner — never spawned…
    expect(fs.existsSync(victim)).toBe(true); // …and the victim survives
    const touch = await runVerifyCommand(ws, "touch created.txt", { spawnFn });
    expect(touch.ran).toBe(false);
    expect(fs.existsSync(path.join(ws, "created.txt"))).toBe(false); // no file created
    const perl = await runVerifyCommand(ws, "perl -e unlink victim.txt", { spawnFn });
    expect(perl.ran).toBe(false);
    expect(fs.existsSync(victim)).toBe(true);
    expect(spawnFn).not.toHaveBeenCalled(); // the spy proves NONE of them ever spawned
    fs.rmSync(ws, { recursive: true, force: true });
  });

  it("rejects interpreter eval escapes and unknown tools pre-spawn; `python -m <module>` passes the gate", async () => {
    const spawnFn = spySpawn();
    for (const cmd of ["python -c pass", "python3 -c pass", "python script.py", "tsx -e 1", "bun --eval 1", "mycooltool test", "awk -f x.awk", "sed -n 1p file", "ruby x.rb", "npm exec rm -rf x", "pnpm dlx cowsay hi"]) {
      const o = await runVerifyCommand(os.tmpdir(), cmd, { spawnFn });
      expect(o.ran, cmd).toBe(false);
      if (!o.ran) expect(o.unsafeReason).toBeTruthy();
    }
    expect(spawnFn).not.toHaveBeenCalled();
    // python ONLY with -m <module> as the first args — allowed and spawned tokenized (fake spawn).
    const fake = fakeSpawn();
    const py = await runVerifyCommand("/ws", "python -m pytest", { spawnFn: fake });
    expect(py.ran && py.exitCode === 0).toBe(true);
    expect(fake.mock.calls[0]![0]).toBe("python");
    expect(fake.mock.calls[0]![1]).toEqual(["-m", "pytest"]);
  });

  it("build.verifyCommands opt-in: the SAME unknown tool becomes allowed when the user declared it (prefix semantics)", async () => {
    const fake = fakeSpawn();
    const denied = await runVerifyCommand("/ws", "mycooltool test", { spawnFn: fake });
    expect(denied.ran).toBe(false); // unknown tool → unsafe by default…
    const optedIn = await runVerifyCommand("/ws", "mycooltool test --fast", { spawnFn: fake, allowPrefixes: ["mycooltool test"] });
    expect(optedIn.ran && optedIn.exitCode === 0).toBe(true); // …explicit opt-in allows it
    expect(fake.mock.calls).toHaveLength(1);
    expect(fake.mock.calls[0]![0]).toBe("mycooltool");
    // Prefix match is word-boundary shaped: "mycooltool testx" does NOT match "mycooltool test".
    const nearMiss = await runVerifyCommand("/ws", "mycooltool testx", { spawnFn: fake, allowPrefixes: ["mycooltool test"] });
    expect(nearMiss.ran).toBe(false);
    // The opt-in never bypasses the shared/metachar rules — a declared prefix still can't chain.
    const chained = await runVerifyCommand("/ws", "mycooltool test && rm -rf x", { spawnFn: fake, allowPrefixes: ["mycooltool test"] });
    expect(chained.ran).toBe(false);
    expect(fake.mock.calls).toHaveLength(1); // still only the opted-in spawn
  });

  it("rejects shell-expansion forms pre-spawn: rm${IFS}victim.txt never runs and the file survives (real fs)", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-exec-ifs-"));
    const victim = path.join(ws, "victim.txt");
    fs.writeFileSync(victim, "still here");
    const spawnFn = spySpawn();
    // NOT a template literal — the executor receives the literal ${IFS} expansion token.
    const o = await runVerifyCommand(ws, "rm${IFS}victim.txt", { spawnFn });
    expect(o.ran).toBe(false);
    if (!o.ran) expect(o.unsafeReason).toContain("$");
    expect(spawnFn).not.toHaveBeenCalled(); // never spawned…
    expect(fs.existsSync(victim)).toBe(true); // …and the workspace file survives
    fs.rmSync(ws, { recursive: true, force: true });
  });

  it("SUBCOMMAND safety: `npm version patch --no-git-tag-version` is unsafe pre-spawn and package.json is UNCHANGED (real fs)", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-exec-pm-"));
    const pkg = path.join(ws, "package.json");
    fs.writeFileSync(pkg, JSON.stringify({ name: "victim", version: "1.0.0" }));
    const spawnFn = spySpawn();
    const o = await runVerifyCommand(ws, "npm version patch --no-git-tag-version", { spawnFn });
    expect(o.ran).toBe(false); // a mutating subcommand through an allowlisted binary — never spawned…
    if (!o.ran) expect(o.unsafeReason).toContain("npm version");
    expect(spawnFn).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(pkg, "utf8")).version).toBe("1.0.0"); // …and the version survives
    fs.rmSync(ws, { recursive: true, force: true });
  });

  it("package managers permit ONLY test / run <script> / run-script <script>: every other verb and BARE invocations are unsafe", async () => {
    const spawnFn = spySpawn();
    const unsafePm = [
      "npm", "yarn", "pnpm", "bun", // bare invocation (yarn/pnpm/bun install by default)
      "npm version patch", "npm publish --dry-run", "npm link", "npm cache clean --force",
      "npm config set registry x", "npm pack", "npm ci", "npm install", "npm update",
      "yarn add left-pad", "yarn remove x", "yarn init", "pnpm update", "pnpm i", "pnpm add x",
      "bun install", "bun add x", "npm run", "yarn run-script", // run/run-script need a script name
    ];
    for (const cmd of unsafePm) {
      const o = await runVerifyCommand(os.tmpdir(), cmd, { spawnFn });
      expect(o.ran, cmd).toBe(false);
      if (!o.ran) expect(o.unsafeReason).toBeTruthy();
    }
    expect(spawnFn).not.toHaveBeenCalled(); // the spy proves NONE of them ever spawned
  });

  it("safe verb forms still spawn: npm test / npm run build / pnpm test / bun test / python -m pytest / tsc --noEmit", async () => {
    const fake = fakeSpawn();
    for (const cmd of ["npm test", "npm run build", "npm run-script lint", "pnpm test", "yarn test", "bun test", "python -m pytest", "tsc --noEmit"]) {
      const o = await runVerifyCommand("/ws", cmd, { spawnFn: fake });
      expect(o.ran && o.exitCode === 0, cmd).toBe(true);
    }
    expect(fake.mock.calls).toHaveLength(8);
    expect(fake.mock.calls[1]![0]).toBe("npm");
    expect(fake.mock.calls[1]![1]).toEqual(["run", "build"]);
  });

  it("denies the concrete mutating first verbs of the other runners (cargo publish, go clean, mvn deploy, …); their test/build verbs still spawn", async () => {
    const spawnFn = spySpawn();
    for (const cmd of ["cargo publish", "cargo install ripgrep", "go clean -cache", "go get x", "dotnet nuget push x.nupkg", "mvn deploy", "mvn install", "gradle publish", "gradle publishToMavenLocal"]) {
      const o = await runVerifyCommand(os.tmpdir(), cmd, { spawnFn });
      expect(o.ran, cmd).toBe(false);
      if (!o.ran) expect(o.unsafeReason).toContain("mutating");
    }
    expect(spawnFn).not.toHaveBeenCalled();
    const fake = fakeSpawn();
    for (const cmd of ["cargo test", "go test ./...", "dotnet test", "mvn verify", "gradle build"]) {
      const o = await runVerifyCommand("/ws", cmd, { spawnFn: fake });
      expect(o.ran && o.exitCode === 0, cmd).toBe(true);
    }
  });

  it("build.verifyCommands opt-in still works for a mutating subcommand the user EXPLICITLY declared", async () => {
    const fake = fakeSpawn();
    const optedIn = await runVerifyCommand("/ws", "npm version patch --no-git-tag-version", {
      spawnFn: fake,
      allowPrefixes: ["npm version"], // the user's explicit declaration, not the default
    });
    expect(optedIn.ran && optedIn.exitCode === 0).toBe(true);
    expect(fake.mock.calls).toHaveLength(1);
  });

  it("rejects command-substitution / chaining / backtick forms pre-spawn", async () => {
    const spawnFn = spySpawn();
    for (const cmd of ["echo $(whoami)", "npm test; rm x", "echo `whoami`", "echo ~/x", "echo a\\ b", 'echo "hi"', "echo {a,b}"]) {
      const o = await runVerifyCommand(os.tmpdir(), cmd, { spawnFn });
      expect(o.ran, cmd).toBe(false);
    }
    expect(spawnFn).not.toHaveBeenCalled();
  });

  /** Fake spawn: an EventEmitter child that exits 0 — proves WHAT would be spawned without running it. */
  const fakeSpawn = () =>
    vi.fn((..._args: unknown[]) => {
      const child = new EventEmitter() as any;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => {
        child.stdout.emit("data", Buffer.from("ok"));
        child.emit("close", 0);
      });
      return child;
    }) as unknown as typeof spawn & { mock: { calls: any[][] } };

  it("spawns argv DIRECTLY (no shell): `npm test` / `tsc --noEmit` pass the gate and spawn tokenized", async () => {
    const spawnFn = fakeSpawn();
    const npm = await runVerifyCommand("/ws", "npm test", { spawnFn });
    expect(npm.ran && npm.exitCode === 0).toBe(true);
    const tsc = await runVerifyCommand("/ws", "tsc --noEmit", { spawnFn });
    expect(tsc.ran && tsc.exitCode === 0).toBe(true);
    expect(spawnFn.mock.calls[0]![0]).toBe("npm");
    expect(spawnFn.mock.calls[0]![1]).toEqual(["test"]);
    expect(spawnFn.mock.calls[1]![0]).toBe("tsc");
    expect(spawnFn.mock.calls[1]![1]).toEqual(["--noEmit"]);
    for (const call of spawnFn.mock.calls) expect(call[2]).not.toHaveProperty("shell"); // no shell, ever
  });

  it("captures a nonzero exit (`false`) without throwing", async () => {
    const o = await runVerifyCommand(os.tmpdir(), "false");
    expect(o.ran).toBe(true);
    if (o.ran) expect(o.exitCode).not.toBe(0);
  });

  it("runs with cwd=workspace: a relative path resolves against the workspace (7b)", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-exec-ws-"));
    fs.writeFileSync(path.join(ws, "only-here.txt"), "x");
    // `ls` is not a build/test runner — opt it in via allowPrefixes (build.verifyCommands),
    // which also exercises the escape hatch against a REAL spawn.
    const allowPrefixes = ["ls"];
    const inWs = await runVerifyCommand(ws, "ls only-here.txt", { allowPrefixes });
    expect(inWs.ran && inWs.exitCode === 0).toBe(true);
    const elsewhere = await runVerifyCommand(os.tmpdir(), "ls only-here.txt", { allowPrefixes });
    expect(elsewhere.ran && elsewhere.exitCode !== 0).toBe(true);
    fs.rmSync(ws, { recursive: true, force: true });
  });

  it("bounds captured output to the cap", async () => {
    const o = await runVerifyCommand(os.tmpdir(), "echo aaaaaaaaaaaaaaaaaaaa", { outputCap: 5 });
    expect(o.ran).toBe(true);
    if (o.ran) expect(o.stdout.length).toBeLessThanOrEqual(5);
  });
});

describe("classifyExec — usage vs behavioral vs ok", () => {
  const c = (exitCode: number | null, stderr = "", stdout = "") => classifyExec({ exitCode, stdout, stderr });

  it("discriminates every contract case", () => {
    expect(c(127, "zsh: command not found: mytool")).toBe("usage"); // exit 127 → usage
    expect(c(2, "usage: mytool [--profile <p>]")).toBe("usage"); // exit 2 + usage text → usage
    expect(c(1, "error: unknown option --bogus")).toBe("usage"); // unknown-flag stderr → usage
    expect(c(2, "assertion failed: expected 5 got 3")).toBe("behavioral"); // exit 2, NON-usage → behavioral
    expect(c(1, "test suite failed: 3 failing")).toBe("behavioral"); // plain exit 1 → behavioral
    expect(c(0)).toBe("ok"); // exit 0 → ok
  });
});

describe("extractVerifyCommands — bounded to the 'I will verify by' section", () => {
  it("extracts backticked commands only — a plain list item is NOT a command (back-compat, fv-evidence A6)", () => {
    const md = [
      "# Contract — x",
      "## I will build",
      "- stuff with `not-a-verify-command`",
      "## I will verify by",
      "Run `npm run typecheck` first (exit 0).",
      "- npm test → exit 0",
      "- `mytool add 2 3` prints `5`, exits 0",
      "## Assertions",
      "1. `some-other-command --flag` exits 0.",
      "- assertion list item command",
    ].join("\n");
    expect(extractVerifyCommands(md)).toEqual(["npm run typecheck", "mytool add 2 3"]);
  });

  it("yields [] when the section is absent (no probe)", () => {
    expect(extractVerifyCommands("# Contract\n## Assertions\n- `npm test` exits 0\n")).toEqual([]);
  });

  it("yields [] for an empty section (stops at the immediately-following heading)", () => {
    expect(extractVerifyCommands("## I will verify by\n## Assertions\n- `npm test`\n")).toEqual([]);
  });
});

describe("extractVerifyEntries — backtick spans and shell fences only (fv-evidence)", () => {
  const REPO = path.resolve(__dirname, "..");
  const section = (lines: string[]) => `# C\n\n## I will verify by\n${lines.join("\n")}\n\n## Assertions\n1. \`npm run never\` exits 0\n`;

  it("A1: the Silverpoint shapes extract exactly the four real commands", () => {
    const md = section([
      "- **Suite:** make test",
      "- **Touched suites:**",
      "- `**Suite:**`",
      "- `**Lint:**` `npm run lint`",
      "- **Build:** `tsc`",
      "- backs up the files the patch touches and applies it;",
      "  then compare each with `cmp` against the backup",
      "  → `RED refusal`",
      "- `src/build/exec.ts`",
      "- `make build`",
      "Run `npm run typecheck` first",
    ]);
    expect(fs.statSync(path.join(REPO, "src/build/exec.ts")).isFile()).toBe(true); // the fixture's premise
    expect(extractVerifyCommands(md, { root: REPO })).toEqual(["npm run lint", "tsc", "make build", "npm run typecheck"]);
  });

  it("A2: lone-path contrast — a non-file span, an executable script and a line-leading token are kept", () => {
    expect(extractVerifyCommands(section(["- `src/build/exec.ts`"]), { root: REPO, isFile: () => false })).toEqual(["src/build/exec.ts"]);
    expect(fs.statSync(path.join(REPO, "scripts/bump-version.sh")).mode & 0o111).not.toBe(0);
    expect(extractVerifyCommands(section(["- `./scripts/bump-version.sh`"]), { root: REPO })).toEqual(["./scripts/bump-version.sh"]);
    expect(extractVerifyCommands(section(["- `tsc`"]), { root: REPO })).toEqual(["tsc"]);
    // No root ⇒ the lone-path rule is off (nothing to resolve against).
    expect(extractVerifyCommands(section(["- `src/build/exec.ts`"]))).toEqual(["src/build/exec.ts"]);
  });

  it("A3: a bash fence splits per line ($ stripped, # skipped) and its # line does not end the section; a text fence gives nothing", () => {
    const md = section(["```bash", "npm test", "# comment", "", "$ npm run lint", "```", "- `swift build`"]);
    expect(extractVerifyCommands(md)).toEqual(["npm test", "npm run lint", "swift build"]);
    for (const info of ["text", "json"]) {
      const e = extractVerifyEntries(section([`\`\`\`${info}`, "npm test", "```"]));
      expect(e.commands).toEqual([]);
      expect(e.skipped).toEqual([]);
    }
    expect(extractVerifyCommands(section(["~~~sh", "make test", "~~~"]))).toEqual(["make test"]);
    expect(extractVerifyCommands(section(["```console", "$ go test ./...", "```"]))).toEqual(["go test ./..."]);
  });

  it("A4: heredoc, line-continuation and control-construct fences are one 'script block' skip each", () => {
    const fences = [
      ["```bash", "cat <<EOF > x.txt", "hello", "EOF", "```"],
      ["```sh", "npm test -- \\", "  --reporter dot", "```"],
      ["```", "for f in a b; do", "  echo $f", "done", "```"],
      ["```bash", "if true; then", "  npm test", "fi", "```"],
      ["```bash", "{", "  npm test", "}", "```"],
    ];
    for (const f of fences) {
      const e = extractVerifyEntries(section(f));
      expect(e.commands).toEqual([]);
      expect(e.skipped).toHaveLength(1);
      expect(e.skipped[0]!.reason).toBe(SCRIPT_BLOCK);
      expect(e.skipped[0]!.text).toBe(f[1]!.trim());
    }
    expect(SCRIPT_BLOCK).toBe("script block");
  });

  it("adversaries: arrows, spans after the arrow, mid-prose tokens, label prefixes, checkboxes, numbered lists", () => {
    expect(extractVerifyCommands(section(["- `npm test` → `exit 0`"]))).toEqual(["npm test"]);
    expect(extractVerifyCommands(section(["- expect -> `npm test`"]))).toEqual([]); // the span is output
    expect(extractVerifyCommands(section(["- `echo a->b` prints it"]))).toEqual(["echo a->b"]); // arrow inside the span
    expect(extractVerifyCommands(section(["- then run `tsc` again"]))).toEqual([]);
    expect(extractVerifyCommands(section(["- then run `tsc --noEmit` again"]))).toEqual(["tsc --noEmit"]);
    expect(extractVerifyCommands(section(["- **Types**: `tsc`"]))).toEqual(["tsc"]);
    expect(extractVerifyCommands(section(["- `**Types:**` `tsc`"]))).toEqual(["tsc"]);
    expect(extractVerifyCommands(section(["- [ ] `tsc`"]))).toEqual(["tsc"]);
    expect(extractVerifyCommands(section(["1. `make`", "2) `cargo test`"]))).toEqual(["make", "cargo test"]);
    // A lone path to an existing file is skipped wherever it is; the next qualifying span still counts.
    expect(extractVerifyCommands(section(["- `package.json` `npm test`"]), { root: REPO })).toEqual(["npm test"]);
    // A lone path to a DIRECTORY is not a "file" — kept as written (the executor/lint judges it).
    expect(extractVerifyCommands(section(["- `src`"]), { root: REPO })).toEqual(["src"]);
    // A path WITH arguments is a command, never the lone-path rule.
    expect(extractVerifyCommands(section(["- `package.json --x`"]), { root: REPO })).toEqual(["package.json --x"]);
  });

  it("fence adversaries: a heading inside a fence, an unclosed fence, a longer closing marker, an empty fence", () => {
    const inFence = section(["```bash", "## not a heading", "npm test", "```", "- `npm run lint`"]);
    expect(extractVerifyCommands(inFence)).toEqual(["npm test", "npm run lint"]);
    // An unclosed fence runs to the end of the document: nothing in it (or after it) is a command.
    const unclosed = extractVerifyEntries("## I will verify by\n```bash\nnpm test\n## Assertions\n1. `npm run x`\n");
    expect(unclosed.commands).toEqual([]);
    expect(unclosed.skipped.map((s) => s.reason)).toEqual(["unclosed fence"]);
    expect(extractVerifyCommands(section(["```bash", "npm test", "````", "- `tsc --noEmit`"]))).toEqual(["npm test", "tsc --noEmit"]);
    expect(extractVerifyEntries(section(["```bash", "", "# only a comment", "```"]))).toMatchObject({ commands: [], skipped: [] });
  });

  it("scanText drops non-shell fences, script fences and post-arrow text, keeps prose and shell lines", () => {
    const e = extractVerifyEntries(
      section(["- run make test → then cargo test", "```text", "go test ./...", "```", "```bash", "cat <<EOF", "EOF", "```", "```bash", "npm run lint", "```"])
    );
    expect(e.scanText).toContain("run make test");
    expect(e.scanText).toContain("npm run lint");
    expect(e.scanText).not.toContain("cargo test");
    expect(e.scanText).not.toContain("go test");
    expect(e.scanText).not.toContain("cat <<EOF");
  });
});

describe("rerunVerifyCommands — the rerun-gate core over an injected executor", () => {
  const ran = (exitCode: number, command = "npm test"): ExecOutcome => ({ ran: true, command, exitCode, stdout: "", stderr: exitCode ? "boom" : "", timedOut: false });

  it("mixed exits → flaky; all nonzero → failing; all zero → ok; unsafe → unsafe (not retried, demotes like failing)", async () => {
    const seq = [0, 1]; // flaky
    let i = 0;
    const flaky = await rerunVerifyCommands("/ws", ["npm test"], 2, async () => ran(seq[i++]!));
    expect(flaky[0]!.status).toBe("flaky");

    const failing = await rerunVerifyCommands("/ws", ["npm test"], 2, async () => ran(1));
    expect(failing[0]!.status).toBe("failing");

    const okRes = await rerunVerifyCommands("/ws", ["npm test"], 2, async () => ran(0));
    expect(okRes[0]!.status).toBe("ok");

    const spy = vi.fn(async (): Promise<ExecOutcome> => ({ ran: false, command: "a && b", unsafeReason: "chain" }));
    const unsafe = await rerunVerifyCommands("/ws", ["a && b"], 3, spy);
    expect(unsafe[0]!.status).toBe("unsafe"); // its own non-ok class — the gate demotes it like failing
    expect(unsafe[0]!.detail).toContain("a && b"); // detail names the command for the blocking feedback
    expect(spy).toHaveBeenCalledTimes(1); // unsafe is deterministic — no retry
  });

  it("a mutating SUBCOMMAND as the contracted verify command is demoted by the REAL executor — never a silent [0,0]-clean (real fs)", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-exec-rerun-pm-"));
    const pkg = path.join(ws, "package.json");
    fs.writeFileSync(pkg, JSON.stringify({ name: "victim", version: "1.0.0" }));
    const results = await rerunVerifyCommands(ws, ["npm version patch --no-git-tag-version"], 2, runVerifyCommand);
    expect(results[0]!.status).toBe("unsafe"); // demoted — the gate treats any non-ok as blocking
    expect(results[0]!.exitCodes).toEqual([]); // never ran, so never the silent [0,0]
    expect(results[0]!.detail).toContain("npm version"); // blocking feedback names the command
    expect(JSON.parse(fs.readFileSync(pkg, "utf8")).version).toBe("1.0.0"); // and nothing mutated
    fs.rmSync(ws, { recursive: true, force: true });
  });
});

describe("rerunVerifyCommands — concurrent-LOAD rerun (build.flakinessLoadRerun) over injected fakes", () => {
  const ran = (exitCode: number, command = "npm test"): ExecOutcome => ({ ran: true, command, exitCode, stdout: "", stderr: exitCode ? "boom" : "", timedOut: false });

  /** A fake load spawner that flips a shared `active` flag on spawn/stop — NO real process, NO
   *  real timing — so a fake command runner can key its result on whether load is "active". */
  const fakeLoad = () => {
    const state = { active: false, spawns: 0, teardowns: 0 };
    const spawnLoad = (): LoadHandle => {
      state.spawns++;
      state.active = true;
      return {
        stop() {
          state.teardowns++;
          state.active = false;
        },
      };
    };
    return { state, spawnLoad };
  };

  it("adds ONE concurrent-load pass ON TOP OF the quiet reruns, tearing the load down on the PASS path", async () => {
    const { state, spawnLoad } = fakeLoad();
    let calls = 0;
    // A robust command: exit 0 whether or not load is active.
    const res = await rerunVerifyCommands("/ws", ["npm test"], 2, async () => { calls++; return ran(0); }, [], undefined, { enabled: true, spawnLoad });
    expect(calls).toBe(3); // 2 quiet reruns + 1 load pass (quiet reruns NOT dropped)
    expect(state.spawns).toBe(1);
    expect(state.teardowns).toBe(1); // torn down on the pass path
    expect(state.active).toBe(false); // no leak
    expect(res[0]!.status).toBe("ok");
    expect(res[0]!.exitCodes).toEqual([0, 0, 0]);
  });

  it("a command that fails ONLY while load is active is FLAKY (quiet reruns green); teardown on the FAIL path", async () => {
    const { state, spawnLoad } = fakeLoad();
    const exec = async (): Promise<ExecOutcome> => ran(state.active ? 1 : 0); // result depends on load, no timing
    const res = await rerunVerifyCommands("/ws", ["npm test"], 2, exec, [], undefined, { enabled: true, spawnLoad });
    expect(res[0]!.exitCodes).toEqual([0, 0, 1]); // 2 quiet green + 1 load-active fail
    expect(res[0]!.status).toBe("flaky");
    expect(state.spawns).toBe(1);
    expect(state.teardowns).toBe(1); // torn down even though the load pass failed
    expect(state.active).toBe(false);
  });

  it("a command that fails on EVERY pass (quiet + load) is FAILING, not flaky", async () => {
    const { state, spawnLoad } = fakeLoad();
    const res = await rerunVerifyCommands("/ws", ["npm test"], 2, async () => ran(1), [], undefined, { enabled: true, spawnLoad });
    expect(res[0]!.exitCodes).toEqual([1, 1, 1]);
    expect(res[0]!.status).toBe("failing");
    expect(state.spawns).toBe(1);
    expect(state.teardowns).toBe(1);
  });

  it("tears the load down on the THROW path (exec rejects while load is active) and re-throws", async () => {
    const { state, spawnLoad } = fakeLoad();
    // First 2 quiet reruns resolve ok; the load pass (load active) throws.
    const exec = async (): Promise<ExecOutcome> => {
      if (state.active) throw new Error("load-only hang");
      return ran(0);
    };
    await expect(rerunVerifyCommands("/ws", ["npm test"], 2, exec, [], undefined, { enabled: true, spawnLoad })).rejects.toThrow("load-only hang");
    expect(state.spawns).toBe(1);
    expect(state.teardowns).toBe(1); // finally still tore it down on the throw path
    expect(state.active).toBe(false); // no leak on throw
  });

  it("no-op with the knob OFF (default): zero spawns and byte-identical RerunResult to the plain path", async () => {
    const { state, spawnLoad } = fakeLoad();
    const seq = [0, 1]; // would be flaky if a 3rd (load) pass ran
    const run = (opts?: Parameters<typeof rerunVerifyCommands>[6]) => {
      let i = 0;
      return rerunVerifyCommands("/ws", ["npm test"], 2, async () => ran(seq[i++]!), [], undefined, opts);
    };
    const off = await run(undefined); // knob absent
    const disabled = await run({ enabled: false, spawnLoad }); // knob present but off
    expect(state.spawns).toBe(0); // never spawned
    expect(off).toEqual(disabled); // same statuses + details + exitCodes
    expect(off[0]!.status).toBe("flaky");
    expect(off[0]!.exitCodes).toEqual([0, 1]); // only the 2 quiet reruns
  });

  it("no-op when flakinessReruns is 0 even with the knob ON (gate does not run → no spawn)", async () => {
    const { state, spawnLoad } = fakeLoad();
    const exec = vi.fn(async (): Promise<ExecOutcome> => ran(0));
    const res = await rerunVerifyCommands("/ws", ["npm test"], 0, exec, [], undefined, { enabled: true, spawnLoad });
    expect(state.spawns).toBe(0); // gate off → the load rerun is a strict no-op
    expect(exec).toHaveBeenCalledTimes(0); // no quiet reruns and no load pass
    expect(res[0]!.exitCodes).toEqual([]);
    expect(res[0]!.status).toBe("ok"); // empty exitCodes → ok, unchanged from before
  });

  it("an UNSAFE command is NOT given a load pass (deterministic) — spawn 0, still unsafe", async () => {
    const { state, spawnLoad } = fakeLoad();
    const exec = vi.fn(async (): Promise<ExecOutcome> => ({ ran: false, command: "a && b", unsafeReason: "chain" }));
    const res = await rerunVerifyCommands("/ws", ["a && b"], 2, exec, [], undefined, { enabled: true, spawnLoad });
    expect(res[0]!.status).toBe("unsafe");
    expect(state.spawns).toBe(0); // no load pass on an unsafe command
    expect(exec).toHaveBeenCalledTimes(1); // unsafe short-circuits the quiet loop too
  });

  it("spawnCpuLoad spawns bounded workers via an injected spawnFn and stop() SIGKILLs them once (idempotent)", () => {
    const kills: string[] = [];
    const fakeChild = () => {
      const e = new EventEmitter() as EventEmitter & { kill: (s: string) => void };
      e.kill = (s: string) => { kills.push(s); };
      return e;
    };
    const spawnFn = vi.fn(() => fakeChild()) as unknown as typeof spawn;
    const handle = spawnCpuLoad({ workers: 2, maxMs: 1000, spawnFn });
    expect(spawnFn).toHaveBeenCalledTimes(2); // bounded worker count honored
    // Each spawned child got the self-terminate `node -e` deadline script.
    const firstArgs = (spawnFn as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]!;
    expect(firstArgs[0]).toBe("node");
    expect((firstArgs[1] as string[])[0]).toBe("-e");
    expect((firstArgs[1] as string[])[1]).toContain("Date.now()+1000");
    handle.stop();
    handle.stop(); // idempotent — no double kill
    expect(kills).toEqual(["SIGKILL", "SIGKILL"]); // one kill per worker, once
  });
});

// ── capFrom: "tail" — baseline manifest needs the TAIL of output ─────────────────────────────────

describe("runVerifyCommand — capFrom: 'tail' keeps the tail, default 'head' keeps the head", () => {
  /** Fake spawn that emits a fixed stdout string then exits 0. */
  function makeDataSpawn(data: string) {
    return vi.fn((..._args: unknown[]) => {
      const child = new EventEmitter() as any;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => {
        child.stdout.emit("data", Buffer.from(data));
        child.emit("close", 0);
      });
      return child;
    }) as unknown as typeof spawn;
  }

  it("default (head) clips from the START — tail marker absent, head marker present", async () => {
    // HEAD_MARKER at start, then 200 filler chars, then TAIL_MARKER — total > cap (50)
    const output = "HEAD_MARKER" + "A".repeat(200) + "TAIL_MARKER";
    const spawnFn = makeDataSpawn(output);
    const o = await runVerifyCommand("/ws", "echo ok", { spawnFn, outputCap: 50 });
    expect(o.ran).toBe(true);
    if (!o.ran) return;
    expect(o.stdout).toContain("HEAD_MARKER");
    expect(o.stdout).not.toContain("TAIL_MARKER");
    expect(o.stdout.length).toBe(50);
  });

  it("capFrom:'tail' clips from the END — tail marker present, head marker absent", async () => {
    const output = "HEAD_MARKER" + "A".repeat(200) + "TAIL_MARKER";
    const spawnFn = makeDataSpawn(output);
    const o = await runVerifyCommand("/ws", "echo ok", { spawnFn, outputCap: 50, capFrom: "tail" });
    expect(o.ran).toBe(true);
    if (!o.ran) return;
    expect(o.stdout).toContain("TAIL_MARKER");
    expect(o.stdout).not.toContain("HEAD_MARKER");
    expect(o.stdout.length).toBe(50);
  });

  it("anti-no-op: with small output (< cap), head and tail agree — both markers present", async () => {
    // Short output — head and tail are the same; both markers visible regardless of direction.
    const output = "HEAD_MARKER" + "TAIL_MARKER";
    const head = await runVerifyCommand("/ws", "echo ok", { spawnFn: makeDataSpawn(output), outputCap: 500 });
    const tail = await runVerifyCommand("/ws", "echo ok", { spawnFn: makeDataSpawn(output), outputCap: 500, capFrom: "tail" });
    expect(head.ran && head.stdout.includes("HEAD_MARKER")).toBe(true);
    expect(head.ran && head.stdout.includes("TAIL_MARKER")).toBe(true);
    expect(tail.ran && tail.stdout.includes("HEAD_MARKER")).toBe(true);
    expect(tail.ran && tail.stdout.includes("TAIL_MARKER")).toBe(true);
  });
});

describe("TIMEOUT is its own outcome, distinct from a failing exit (fl-signals T3)", () => {
  it("a real `sleep 5` under timeoutMs 300 resolves fast as timedOut → classified timeout → rendered 'timed out after'", async () => {
    const t0 = Date.now();
    const o = await runVerifyCommand(os.tmpdir(), "sleep 5", { allowPrefixes: ["sleep"], timeoutMs: 300 });
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(o.ran && o.timedOut).toBe(true);
    expect(o.ran && o.timeoutMs).toBe(300);
    if (!o.ran) throw new Error("expected ran");
    expect(classifyExec(o)).toBe("timeout");
    const text = renderExecOutcome(o);
    expect(text).toContain("timed out after");
    expect(text).not.toMatch(/→ exit/);
  }, 15_000);

  it("classifyExec: timedOut beats the usage patterns; the same output un-timed-out on exit 2 is usage", () => {
    expect(classifyExec({ exitCode: null, timedOut: true, stdout: "", stderr: "Usage: x" })).toBe("timeout");
    expect(classifyExec({ exitCode: 2, timedOut: false, stdout: "", stderr: "Usage: x" })).toBe("usage");
  });

  it("timedOutText / verifyTimeoutMs: seconds rendering, bare fallback, absent-knob default", () => {
    expect(timedOutText(900_000)).toBe("timed out after 900s");
    expect(timedOutText(undefined)).toBe("timed out");
    expect(verifyTimeoutMs({ verifyTimeoutSeconds: 900 })).toBe(900_000);
    expect(verifyTimeoutMs({})).toBe(300_000);
    expect(verifyTimeoutMs(undefined)).toBe(300_000);
  });

  const timedOutRun = (command = "swift test"): ExecOutcome => ({ ran: true, command, exitCode: null, stdout: "", stderr: "", timedOut: true });
  const ok = (command = "swift test"): ExecOutcome => ({ ran: true, command, exitCode: 0, stdout: "", stderr: "", timedOut: false });

  it("rerun gate: timeoutMs reaches every run AND the load spawner's maxMs (900000); absent → 300000", async () => {
    for (const [arg, want] of [[900_000, 900_000], [undefined, 300_000]] as const) {
      const seen: (number | undefined)[] = [];
      const maxMs: (number | undefined)[] = [];
      const spawnLoad = (o?: { maxMs?: number }): LoadHandle => {
        maxMs.push(o?.maxMs);
        return { stop() {} };
      };
      await rerunVerifyCommands("/ws", ["swift test"], 2, async (_ws, cmd, opts) => {
        seen.push(opts?.timeoutMs);
        return ok(cmd);
      }, [], undefined, { enabled: true, spawnLoad }, arg);
      expect(seen).toEqual([want, want, want]);
      expect(maxMs).toEqual([want]);
    }
  });

  it("rerun gate: ONE timed-out run → status timeout (not ok, not failing) with 'timed out after <N>s' detail", async () => {
    let n = 0;
    const [r] = await rerunVerifyCommands("/ws", ["swift test"], 2, async (_ws, cmd) => (++n === 1 ? timedOutRun(cmd) : ok(cmd)), [], undefined, undefined, 900_000);
    expect(r!.status).toBe("timeout");
    expect(r!.detail).toContain("timed out after 900s");
    // Contrast: two nonzero non-timeout exits stay failing.
    const [f] = await rerunVerifyCommands("/ws", ["swift test"], 2, async (_ws, cmd) => ({ ...ok(cmd), exitCode: 1 }), []);
    expect(f!.status).toBe("failing");
  });
});

describe("lintVerifyCommands (T2: static verify-line lint, no spawn)", () => {
  const verify = (lines: string[]) =>
    `# C\n\n## I will verify by\n${lines.map((l) => `- \`${l}\``).join("\n")}\n\n## Assertions\n1. x\n`;

  it("flags exactly the unsafe lines, each with the executor's own reason (A1)", () => {
    const bad = ["npm run typecheck && npm test", "npm test | tail -5", "FOO=1 npm test", "nonexistent-tool-xyz --check"];
    const lint = lintVerifyCommands(verify([...bad, "npm test", "./node_modules/.bin/vitest run a.test.ts"]), []);
    expect(lint.map((l) => l.command)).toEqual(bad);
    for (const l of lint) expect(l.reason).toBe(unsafeExecReason(l.command, []));
    // The allowlist text, not a spawn outcome (ENOENT / exit 127) — nothing was spawned.
    expect(lint[3]!.reason).toMatch(/argv\[0\] "nonexistent-tool-xyz" is not a known build\/test runner/);
  });

  it("honors a non-default build.verifyCommands allowlist (A2)", () => {
    const custom = ["./scripts/verify"];
    const defaults = defaultConfig().build.verifyCommands;
    expect(lintVerifyCommands(verify(["./scripts/verify --quick"]), custom)).toEqual([]);
    expect(lintVerifyCommands(verify(["./scripts/verify --quick"]), defaults)).toHaveLength(1);
    expect(lintVerifyCommands(verify(["./scripts/verify && rm x"]), custom)).toHaveLength(1);
    expect(lintVerifyCommands(verify(["./scripts/verify && rm x"]), defaults)).toHaveLength(1);
  });

  it("caps the list at 20 and each command at 160 chars (A3)", () => {
    expect(lintVerifyCommands(verify(Array.from({ length: 25 }, (_, i) => `npm test && x${i}`)))).toHaveLength(VERIFY_LINT_MAX);
    expect(VERIFY_LINT_MAX).toBe(20);
    const long = lintVerifyCommands(verify([`npm test && ${"y".repeat(300)}`]));
    expect(long).toHaveLength(1);
    expect(long[0]!.command.length).toBeLessThanOrEqual(160);
  });

  it("a contract without a verify section lints clean", () => {
    expect(lintVerifyCommands("# C\n\n## Assertions\n1. x\n", [])).toEqual([]);
  });

  it("fv-evidence A8: a verify section of only prose list items lints clean (prose is not a command)", () => {
    const md = "# C\n\n## I will verify by\n- backs up the files the patch touches and applies it;\n- **Suite:** make test\n- npm test → exit 0\n\n## Assertions\n1. x\n";
    expect(lintVerifyCommands(md, [])).toEqual([]);
  });

  it("fv-evidence A13: a .sparra/ operand is flagged with the worktree-snapshot reason, under any allowlist", () => {
    const two = verify(["test -f .sparra/reports/x.md", "cat .sparra/contracts/a.md"]);
    const lint2 = lintVerifyCommands(two, ["test -f", "cat"]);
    expect(lint2).toHaveLength(2);
    for (const l of lint2) {
      expect(l.reason).toContain(".sparra/");
      expect(l.reason).toMatch(/worktree snapshot/);
    }
    expect(lintVerifyCommands(verify(["test -f docs/x.md"]), ["test -f", "cat"])).toEqual([]);

    const shapes = ["test -f .sparra/reports/x.md", "cat ./.sparra/contracts/a.md", "ls .sparra", "node scripts/check.mjs --file=.sparra/reports/x.md"];
    for (const allow of [defaultConfig().build.verifyCommands, ["test -f", "cat", "ls"]]) {
      const lint = lintVerifyCommands(verify(shapes), allow);
      expect(lint.map((l) => l.command)).toEqual(shapes);
      for (const l of lint) {
        expect(l.reason).toMatch(/\.sparra/);
        expect(l.reason).toMatch(/worktree snapshot/);
        expect(l.reason).not.toContain("is not a known build/test runner");
      }
    }
    // Near misses: `sparra` without the leading-dot path segment.
    expect(lintVerifyCommands(verify(["test -f docs/sparra-notes.md", "cat foo.sparra.txt"]), ["test -f", "cat", "ls"])).toEqual([]);
    // Quoted operands and an allowlisted runner are flagged too; `.sparra-old/` is not `.sparra/`.
    expect(lintVerifyCommands("## I will verify by\n```bash\nnpm test -- \".sparra/x\"\n```\n", [])).toHaveLength(1);
    expect(lintVerifyCommands(verify(["ls docs/.sparra-old/x"]), ["ls"])).toEqual([]);
  });
});

// ── rr-procs: a gate runs in its own process group ───────────────────────────────────────────────

describe("runVerifyCommand — the gate is a process group (rr-procs)", () => {
  const posix = process.platform !== "win32";
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  const waitDead = async (pid: number, ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end && alive(pid)) await new Promise((r) => setTimeout(r, 50));
    return !alive(pid);
  };
  /** A node child that starts a `sleep 12` grandchild sharing its stdout, records the grandchild's
   *  pid, then either stays (`stay`) or exits 0 at once (`exit`). */
  function fixture(mode: "stay" | "exit") {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rrprocs-"));
    const pidFile = path.join(dir, "gc.pid");
    const script = path.join(dir, "child.mjs");
    fs.writeFileSync(
      script,
      [
        `import { spawn } from "node:child_process";`,
        `import fs from "node:fs";`,
        `const gc = spawn("sleep", ["12"], { stdio: ["ignore", "inherit", "inherit"] });`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
        `process.stdout.write("started\\n");`,
        mode === "stay" ? `setTimeout(() => {}, 20000);` : `gc.unref(); process.exit(0);`,
      ].join("\n")
    );
    return { dir, pidFile, cmd: `node ${script}` };
  }
  const readPid = (f: string) => Number(fs.readFileSync(f, "utf8").trim());

  it.skipIf(!posix)("A1: a timeout ends the whole group and returns promptly though a grandchild holds stdout", async () => {
    const { dir, pidFile, cmd } = fixture("stay");
    let gc = 0;
    try {
      const t0 = Date.now();
      const o = await runVerifyCommand(dir, cmd, { allowPrefixes: ["node"], timeoutMs: 1_000 });
      const wall = Date.now() - t0;
      expect(o.ran && o.timedOut).toBe(true);
      expect(wall).toBeLessThan(5_000);
      gc = readPid(pidFile);
      expect(gc).toBeGreaterThan(1);
      expect(await waitDead(gc, 1_000)).toBe(true);
      expect(() => process.kill(gc, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      if (o.ran) expect(classifyExec(o)).toBe("timeout");
    } finally {
      if (gc && alive(gc)) process.kill(gc, "SIGKILL");
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it.skipIf(!posix)("A2: a normal exit 0 that left a sleeping grandchild resolves exit 0 and the grandchild is ended", async () => {
    const { dir, pidFile, cmd } = fixture("exit");
    let gc = 0;
    try {
      const t0 = Date.now();
      const o = await runVerifyCommand(dir, cmd, { allowPrefixes: ["node"], timeoutMs: 30_000 });
      expect(o.ran && o.exitCode).toBe(0);
      expect(o.ran && o.timedOut).toBe(false);
      expect(o.ran && o.stdout).toContain("started");
      expect(Date.now() - t0).toBeLessThan(8_000);
      gc = readPid(pidFile);
      expect(await waitDead(gc, 3_000)).toBe(true); // ≤ grace (2 s) + 1 s
    } finally {
      if (gc && alive(gc)) process.kill(gc, "SIGKILL");
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("A3: spawns detached on POSIX; a timeout SIGTERMs -pgid then SIGKILLs after the grace; outcome shape kept", async () => {
    vi.useFakeTimers();
    try {
      const kill = vi.fn((_pid: number, _sig: NodeJS.Signals | 0) => {});
      const spawnFn = vi.fn((..._args: unknown[]) => {
        const child = new EventEmitter() as any;
        child.pid = 990_001;
        child.stdout = Object.assign(new EventEmitter(), { destroy: () => {} });
        child.stderr = Object.assign(new EventEmitter(), { destroy: () => {} });
        child.kill = vi.fn();
        return child; // never exits, never closes: the group kill + bound must resolve it
      }) as unknown as typeof spawn & { mock: { calls: any[][] } };
      const p = runVerifyCommand("/ws", "npm test", { spawnFn, timeoutMs: 1_000, group: { kill, platform: "darwin", graceMs: 2_000 } });
      expect(spawnFn.mock.calls[0]![2]).toMatchObject({ detached: true, cwd: "/ws" });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(kill).toHaveBeenCalledWith(-990_001, "SIGTERM");
      expect(kill.mock.calls.some((c) => c[1] === "SIGKILL")).toBe(false);
      await vi.advanceTimersByTimeAsync(2_100);
      const sigs = kill.mock.calls.map((c) => c[1]).filter((s) => s !== 0);
      expect(sigs).toEqual(["SIGTERM", "SIGKILL"]);
      expect(kill.mock.calls.every((c) => c[0] === -990_001)).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      const o = await p;
      expect(Object.keys(o).sort()).toEqual(["command", "exitCode", "ran", "stderr", "stdout", "timedOut", "timeoutMs"]);
      expect(o).toMatchObject({ ran: true, command: "npm test", timedOut: true, timeoutMs: 1_000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("A3: win32 spawns without detached and falls back to killing the child", async () => {
    vi.useFakeTimers();
    try {
      const kill = vi.fn();
      let child: any;
      const spawnFn = vi.fn((..._args: unknown[]) => {
        child = new EventEmitter() as any;
        child.pid = 990_002;
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = vi.fn(() => queueMicrotask(() => child.emit("close", null)));
        return child;
      }) as unknown as typeof spawn & { mock: { calls: any[][] } };
      const p = runVerifyCommand("/ws", "npm test", { spawnFn, timeoutMs: 1_000, group: { kill, platform: "win32" } });
      expect(spawnFn.mock.calls[0]![2]).not.toHaveProperty("detached");
      await vi.advanceTimersByTimeAsync(1_000);
      const o = await p;
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      expect(kill).not.toHaveBeenCalled();
      expect(o.ran && o.timedOut).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("rr-evidence — the output sink and the extraction shapes", () => {
  const section = (lines: string[]) => `## Item\nx\n\n## I will verify by\n${lines.join("\n")}\n\n## Assertions\n1. y\n`;
  const gates = ["make test"];

  it("A4: the sink receives every chunk — more than outputCap — while the returned stdout stays capped", async () => {
    const chunks = Array.from({ length: 10 }, (_, i) => `${String(i).repeat(1_000)}\n`);
    const spawnFn = vi.fn(() => {
      const child = new EventEmitter() as any;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => {
        for (const c of chunks) child.stdout.emit("data", Buffer.from(c));
        child.stderr.emit("data", Buffer.from("warn line"));
        child.emit("close", 1);
      });
      return child;
    }) as unknown as typeof spawn;
    const got: string[] = [];
    const o = await runVerifyCommand("/ws", "npm test", { spawnFn, outputCap: 2_000, capFrom: "tail", sink: (c, s) => got.push(`${s}:${c}`) });
    expect(got.filter((g) => g.startsWith("stdout:")).map((g) => g.slice(7)).join("")).toBe(chunks.join(""));
    expect(got).toContain("stderr:warn line");
    expect(got.join("").length).toBeGreaterThan(2_000);
    expect(o.ran && o.stdout.length).toBe(2_000);
    // A throwing sink never changes the outcome.
    const o2 = await runVerifyCommand("/ws", "npm test", { spawnFn, outputCap: 2_000, sink: () => { throw new Error("broken sink"); } });
    expect(o2).toMatchObject({ ran: true, exitCode: 1 });
  });

  it("A6: table rows (label cell skipped), sub-bullets, bold labels and separator-joined spans all extract", () => {
    const table = extractVerifyEntries(section(["| Suite | Command |", "|---|---|", "| `Suite 1` | `make test FILTER=A` |", "| Suite 2 | make test FILTER=B |"]), { gates });
    expect(table.commands).toEqual(["make test FILTER=A", "make test FILTER=B"]);
    expect(extractVerifyCommands(section(["- unit suites:", "  - `make test FILTER=A`", "    - `make test FILTER=B`"]))).toEqual(["make test FILTER=A", "make test FILTER=B"]);
    expect(extractVerifyCommands(section(["- **Suite A:** `make test FILTER=A`", "**Suite B**: make test FILTER=B"]), { gates })).toEqual([
      "make test FILTER=A",
      "make test FILTER=B",
    ]);
    expect(extractVerifyCommands(section(["- `make test FILTER=A`, `make test FILTER=B`", "- `swift build` then `swift test`"]))).toEqual([
      "make test FILTER=A",
      "make test FILTER=B",
      "swift build",
      "swift test",
    ]);
    // Quoted value: present (then refused by the executor with the metachar reason) — never silently absent.
    const quoted = extractVerifyCommands(section(['- `make test FILTER="A"`']));
    expect(quoted).toEqual(['make test FILTER="A"']);
    expect(unsafeExecReason(quoted[0]!, gates)).toMatch(/metacharacter/);
    // Contrast: an expected-output span after a prose verb is not a command.
    expect(extractVerifyCommands(section(["- `tool add 2 3` prints `hello world`"]))).toEqual(["tool add 2 3"]);
    // Plain prose stays prose; a plain gate line with a non-argument word is prose too.
    expect(extractVerifyCommands(section(["- then run make test", "- make test passes"]), { gates })).toEqual([]);
    expect(extractVerifyCommands(section(["make test FILTER=X --verbose test/Foo.swift"]), { gates })).toEqual(["make test FILTER=X --verbose test/Foo.swift"]);
    // Without the configured gate a plain line is never a command.
    expect(extractVerifyCommands(section(["make test FILTER=X"]))).toEqual([]);
  });

  it("A16 (extraction side): rejected lines carry their reasons; a missing section is flagged", () => {
    const e = extractVerifyEntries(section(["- run the whole suite", "```text", "exit 0", "```", "use `tsc` here"]));
    expect(e.commands).toEqual([]);
    expect(e.missingSection).toBe(false);
    expect(e.rejected).toEqual([
      { text: "- run the whole suite", reason: expect.stringMatching(/prose with no backtick command span/) },
      { text: "```text exit 0", reason: expect.stringMatching(/`text` fence is output\/data/) },
      { text: "use `tsc` here", reason: expect.stringMatching(/one-word span `tsc` mid-prose/) },
    ]);
    expect(extractVerifyEntries("## Item\nx\n")).toMatchObject({ commands: [], rejected: [], missingSection: true });
  });
});

describe("fk-lint — a leading one-word span followed by prose is not a command; bare `--` in a plain gate line", () => {
  const section = (lines: string[]) => `## Item\nx\n\n## I will verify by\n${lines.join("\n")}\n\n## Assertions\n1. y\n`;
  const BUG = "`ArtifactRouteTests` runs twice back to back and both pass";
  const proseOnly = (line: string, word: string, gates: string[] = []) => {
    const e = extractVerifyEntries(section([line]), { gates });
    expect(e.commands).toEqual([]);
    expect(e.rejected).toEqual([{ text: line.trim(), reason: expect.stringContaining(`\`${word}\``) }]);
    expect(e.rejected[0]!.reason).toMatch(/followed by prose/);
  };

  it("A1: the bug fixture — the fence command stays, the prose line is rejected quoting the word", () => {
    const e = extractVerifyEntries(section(["```", "npm test", "```", BUG]));
    expect(e.commands).toEqual(["npm test"]);
    expect(e.rejected).toEqual([{ text: BUG, reason: expect.stringContaining("`ArtifactRouteTests`") }]);
    // A later span is not leaked, a separator-joined span chain followed by prose, scaffolding before the span.
    proseOnly("`ArtifactRouteTests` runs twice and prints `0 failures`", "ArtifactRouteTests");
    proseOnly("- `ArtifactRouteTests` and `OtherTests` both pass", "ArtifactRouteTests");
    proseOnly("- **Determinism:** `ArtifactRouteTests` runs twice", "ArtifactRouteTests");
    proseOnly("- `**Lint:**` `ArtifactRouteTests` runs twice", "ArtifactRouteTests");
    proseOnly("- [ ] `ArtifactRouteTests` passes.", "ArtifactRouteTests");
    proseOnly("1. `mytool`.", "mytool"); // trailing punctuation is prose
  });

  it("A2: the bug fixture lints clean — no agreement downgrade", () => {
    expect(lintVerifyCommands(section(["```", "npm test", "```", BUG]), [])).toEqual([]);
    expect(lintVerifyCommands(section([BUG]), [])).toEqual([]);
  });

  it("A3: runner-like leading one-word spans with prose after them stay commands", () => {
    expect(extractVerifyCommands(section(["- `tsc` type-checks everything"]))).toEqual(["tsc"]);
    expect(extractVerifyCommands(section(["- `vitest` runs the suite"]))).toEqual(["vitest"]);
    expect(extractVerifyCommands(section(["- `./check.sh` checks it"]))).toEqual(["./check.sh"]);
    expect(extractVerifyCommands(section(["- `make` builds"]))).toEqual(["make"]);
    expect(extractVerifyCommands(section(["- `/usr/bin/true` exits 0"]))).toEqual(["/usr/bin/true"]);
    expect(extractVerifyCommands(section(["- `lintall` must be clean"]), { gates: ["lintall"] })).toEqual(["lintall"]);
    // Contrast: the same line without the gate, and with a multi-word gate matched in full only.
    proseOnly("- `lintall` must be clean", "lintall");
    proseOnly("- `lintall` must be clean", "lintall", ["lintall check"]);
    // A harmless runner as a PREFIX of the word is not the runner.
    proseOnly("- `tscFoo` runs", "tscFoo");
    proseOnly("- `makefile` builds", "makefile");
  });

  it("A4: the lone-span decision — a lone non-runner span stays a command and the lint says it won't run", () => {
    for (const line of ["- `mytool`", "- `mytool` → exits 0", "- `mytool` -> `0`", "`mytool`   "]) {
      const md = section([line]);
      expect(extractVerifyCommands(md)).toEqual(["mytool"]);
      const lint = lintVerifyCommands(md, []);
      expect(lint).toHaveLength(1);
      expect(lint[0]!.command).toBe("mytool");
      expect(lint[0]!.reason).toMatch(/not a known build\/test runner/);
      expect(lint[0]!.reason).toMatch(/build\.verifyCommands/);
    }
  });

  it("A5: separator-joined spans with no prose after them keep today's results", () => {
    expect(extractVerifyCommands(section(["- `mytool` then `npm test`"]))).toEqual(["mytool", "npm test"]);
    expect(extractVerifyCommands(section(["- `Foo` and `npm test`"]))).toEqual(["Foo", "npm test"]);
    expect(extractVerifyCommands(section(["- `tsc`, `mytool`"]))).toEqual(["tsc", "mytool"]);
    expect(extractVerifyCommands(section(["- `tsc` then `vitest`"]))).toEqual(["tsc", "vitest"]);
    expect(extractVerifyCommands(section(["- `Foo` then `npm test` → exit 0"]))).toEqual(["Foo", "npm test"]);
    // Decision: a non-runner chain followed by prose is prose, the whole line.
    proseOnly("- `Foo` then `npm test` passes", "Foo");
    proseOnly("- `Foo` then", "Foo");
  });

  it("A6: multi-word spans are unchanged — kept with prose after them, then linted as an unknown argv[0]", () => {
    const md = section(["- `mytool --check` runs it"]);
    expect(extractVerifyCommands(md)).toEqual(["mytool --check"]);
    const lint = lintVerifyCommands(md, []);
    expect(lint).toHaveLength(1);
    expect(lint[0]!.reason).toMatch(/argv\[0\] "mytool" is not a known build\/test runner/);
  });

  it("the mid-prose rule still wins over the new one, and later spans on a mid-prose line are unchanged", () => {
    const e = extractVerifyEntries(section(["- then run `Foo` again", "use `tsc` here"]));
    expect(e.commands).toEqual([]);
    expect(e.rejected.map((r) => r.reason)).toEqual([
      expect.stringMatching(/one-word span `Foo` mid-prose/),
      expect.stringMatching(/one-word span `tsc` mid-prose/),
    ]);
    expect(extractVerifyCommands(section(["- then run `tsc --noEmit` again"]))).toEqual(["tsc --noEmit"]);
  });

  it("table cells: a non-runner label cell beside a command cell still yields the command", () => {
    const t = extractVerifyEntries(section(["| Suite | Command |", "|---|---|", "| `Unit` tests | `npm test` |"]));
    expect(t.commands).toEqual(["npm test"]);
  });

  it("A9: table cells keep their own runner-like filter — the whole-line prose rule is for ordinary lines only", () => {
    // A cell's non-runner chain followed by prose still yields its runner-like span (as at c3bf247).
    const chained = extractVerifyEntries(section(["| `Foo` then `npm test` passes |"]));
    expect(chained.commands).toEqual(["npm test"]);
    expect(chained.rejected).toEqual([]);
    // A cell led by a non-runner word gives no command — the cell filter drops it.
    const bug = extractVerifyEntries(section(["| `ArtifactRouteTests` runs twice |"]));
    expect(bug.commands).toEqual([]);
    expect(bug.rejected).toEqual([{ text: "| `ArtifactRouteTests` runs twice |", reason: expect.stringMatching(/table row with no cell that starts like a command/) }]);
    // Contrast: the same chain on an ordinary line is prose, the whole line.
    proseOnly("- `Foo` then `npm test` passes", "Foo");
  });

  it("A16: a bare `--` followed by an argument token passes a plain gate line", () => {
    const gates = ["npm test"];
    expect(extractVerifyCommands(section(["npm test -- test/exec.test.ts"]), { gates })).toEqual(["npm test -- test/exec.test.ts"]);
    expect(extractVerifyCommands(section(["- npm test -- test/evidence.test.ts test/roleInputs.test.ts"]), { gates })).toEqual([
      "npm test -- test/evidence.test.ts test/roleInputs.test.ts",
    ]);
    expect(extractVerifyCommands(section(["npm test -- --reporter=dot"]), { gates })).toEqual(["npm test -- --reporter=dot"]);
    expect(lintVerifyCommands(section(["npm test -- test/exec.test.ts"]), gates)).toEqual([]);
  });

  it("A17: a bare `--` with nothing argument-shaped after it stays prose; no gate ⇒ never a command", () => {
    const gates = ["npm test"];
    const e = extractVerifyEntries(section(["npm test -- passes"]), { gates });
    expect(e.commands).toEqual([]);
    expect(e.rejected).toEqual([{ text: "npm test -- passes", reason: expect.stringMatching(/prose with no backtick command span/) }]);
    expect(extractVerifyCommands(section(["npm test --"]), { gates })).toEqual([]);
    expect(extractVerifyCommands(section(["npm test -- test/exec.test.ts passes"]), { gates })).toEqual([]);
    expect(extractVerifyCommands(section(["npm test -- -- passes"]), { gates })).toEqual([]);
    expect(extractVerifyCommands(section(["npm test -- test/exec.test.ts"]), { gates: [] })).toEqual([]);
    expect(isArgumentToken("--")).toBe(false);
  });
});

// ── sp-touchstone: a lease handle a gate echoes never reaches the sink or the capped output ──
describe("runVerifyCommand — Touchstone lease redaction (sp-touchstone A12)", () => {
  const S = "tslease-SENTINEL-7f3a";
  afterEach(() => resetTouchstoneForTests());

  /** A node script that writes `pre + S[0..cut]`, waits, then `S[cut..] + post` (two pipe chunks). */
  function splitter(dir: string, cut: number, pre: string, post: string, stream: "stdout" | "stderr"): string {
    const file = path.join(dir, `split-${stream}-${cut}-${pre.length}-${post.length}.cjs`);
    fs.writeFileSync(
      file,
      `process.${stream}.write(${JSON.stringify(pre + S.slice(0, cut))});\n` +
        `setTimeout(() => process.${stream}.write(${JSON.stringify(S.slice(cut) + post)}), 150);\n`
    );
    return file;
  }

  it("a handle split across two output chunks is absent from the sink log and the returned output, also past the cap", async () => {
    registerLeaseSecret(S);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-exec-lease-"));
    try {
      for (const stream of ["stdout", "stderr"] as const) {
        for (const [capFrom, cap, pre, post] of [
          ["head", 100_000, "before ", " after"],
          ["tail", 100_000, "before ", " after"],
          ["head", 40, "x".repeat(30), " after"],
          ["tail", 40, "before ", "y".repeat(60)],
        ] as const) {
          const file = splitter(dir, 9, pre, post, stream);
          const sunk: string[] = [];
          const o = await runVerifyCommand(dir, `node ${file}`, { capFrom, outputCap: cap, sink: (c) => sunk.push(c), timeoutMs: 30_000 });
          const label = `${stream} ${capFrom} cap ${cap}`;
          expect(o.ran, label).toBe(true);
          if (!o.ran) continue;
          expect(o.exitCode, label).toBe(0);
          expect(sunk.join(""), label).toBe(`${pre}${LEASE_REDACTED}${post}`);
          expect(o.stdout + o.stderr, label).not.toContain(S);
          expect(o.stdout + o.stderr, label).not.toContain(S.slice(0, 9) + S.slice(9, 10));
          expect((o.stdout + o.stderr).length, label).toBeLessThanOrEqual(cap);
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("with no lease ever held the output is byte-identical", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-exec-lease-"));
    try {
      const file = splitter(dir, 9, "before ", " after", "stdout");
      const sunk: string[] = [];
      const o = await runVerifyCommand(dir, `node ${file}`, { sink: (c) => sunk.push(c), timeoutMs: 30_000 });
      expect(o.ran && o.stdout).toBe(`before ${S} after`);
      expect(sunk.join("")).toBe(`before ${S} after`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("rerunVerifyCommands — withSlot (build.serialGates): no load and no timeout while waiting (fk-queue A19)", () => {
  const ran = (command: string): ExecOutcome => ({ ran: true, command, exitCode: 0, stdout: "", stderr: "", timedOut: false });

  /** The pre-knob call: no `withSlot`. Every exec/load call is logged with its arguments. */
  const drivePlain = async () => {
    const events: string[] = [];
    const execArgs: unknown[] = [];
    const loadArgs: unknown[] = [];
    const exec = async (ws: string, command: string, opts?: { allowPrefixes?: string[]; env?: Record<string, string>; timeoutMs?: number }) => {
      execArgs.push([ws, command, opts]);
      events.push("exec");
      return ran(command);
    };
    const spawnLoad = (o?: { maxMs?: number }): LoadHandle => {
      loadArgs.push(o);
      events.push("load");
      return { stop: () => void events.push("stop") };
    };
    await rerunVerifyCommands("/ws", ["npm test"], 2, exec, ["npm test"], { CI: "1" }, { enabled: true, spawnLoad }, 900_000);
    return { events, execArgs, loadArgs };
  };

  it("the slot is taken first, then the load starts, then the run — maxMs and timeoutMs are the full timeout; absent → the same calls as before", async () => {
    const WAIT_MS = 42_000; // N fake-clock seconds of waiting per slot, during which nothing may start
    const clock = { t: 0, held: false };
    const events: string[] = [];
    const loadArgs: unknown[] = [];
    const timeouts: unknown[] = [];
    const exec = async (_ws: string, command: string, opts?: { timeoutMs?: number }) => {
      timeouts.push(opts?.timeoutMs);
      events.push(`exec@${clock.t}:${clock.held ? "held" : "NOT-HELD"}`);
      return ran(command);
    };
    const spawnLoad = (o?: { maxMs?: number }): LoadHandle => {
      loadArgs.push(o);
      events.push(`load@${clock.t}:${clock.held ? "held" : "NOT-HELD"}`);
      return { stop: () => void events.push(`stop:${clock.held ? "held" : "NOT-HELD"}`) };
    };
    const wrap = async <T>(run: () => Promise<T>): Promise<T> => {
      events.push(`wait-from@${clock.t}`);
      clock.t += WAIT_MS;
      clock.held = true;
      try {
        return await run();
      } finally {
        clock.held = false;
      }
    };
    const res = await rerunVerifyCommands("/ws", ["npm test"], 2, exec, ["npm test"], undefined, { enabled: true, spawnLoad }, 900_000, wrap);
    expect(res[0]!.status).toBe("ok");
    expect(events).toEqual([
      "wait-from@0", "exec@42000:held",
      "wait-from@42000", "exec@84000:held",
      "wait-from@84000", "load@126000:held", "exec@126000:held", "stop:held",
    ]);
    expect(loadArgs).toEqual([{ maxMs: 900_000 }]);
    expect(timeouts).toEqual([900_000, 900_000, 900_000]);

    // withSlot absent: the same call order and arguments as before the knob.
    const plain = await drivePlain();
    expect(plain.events).toEqual(["exec", "exec", "load", "exec", "stop"]);
    expect(plain.loadArgs).toEqual([{ maxMs: 900_000 }]);
    const opts = { allowPrefixes: ["npm test"], env: { CI: "1" }, timeoutMs: 900_000 };
    expect(plain.execArgs).toEqual([["/ws", "npm test", opts], ["/ws", "npm test", opts], ["/ws", "npm test", opts]]);
  });
});
