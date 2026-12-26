import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unsafeVerifyCommandReason } from "../sdk/scoping.ts";
import { stringProcessEnv } from "./env.ts";
import { createLeaseStreamRedactor, redactLeaseSecrets } from "./touchstoneLease.ts";
import { endGroup, groupAlive, isRegisteredGroup, spawnGroup, unregisterGroup, type ProcGroupDeps } from "../util/procGroup.ts";

/**
 * Harness-side (NO-model) command executor + the pure helpers around it:
 *   - `runVerifyCommand` — run ONE contract verify command with cwd=workspace, bounded
 *     output and a timeout. NO SHELL: the command is tokenized (whitespace split after
 *     validation) and spawned as argv directly, so shell expansion (`rm${IFS}x`, `$(…)`,
 *     backticks) never executes. It inherits the generator self-verify SAFETY rule
 *     (`unsafeVerifyCommandReason` in src/sdk/scoping.ts — shared, not duplicated) PLUS
 *     executor-only rejections (shell metacharacters; argv[0] ALLOWLIST — unknown tools
 *     are rejected by default): a command that fails any rule is REPORTED as unsafe and
 *     never spawned.
 *   - `extractVerifyEntries` / `extractVerifyCommands` — pull the commands out of a
 *     contract's "## I will verify by" section: inline backtick spans, shell fences and
 *     plain lines that are a configured gate plus argument tokens (prose list items, bold
 *     labels, table label cells, lone file paths and post-arrow output are not commands; a
 *     script fence is skipped as a "script block"), bounded to that section; every line
 *     that gave no command is reported in `rejected` with why.
 *   - `lintVerifyCommands` — the static (no-spawn) lint of those commands.
 *   - `classifyExec` — usage error (command not found / unknown flag / usage text)
 *     vs. behavioral failure vs. ok.
 * Consumers: the contract verify-PROBE (src/build/contract.ts), the flakiness RERUN gate
 * (src/phases/build.ts), the harness evidence bundle (src/build/evidence.ts) and the
 * run_role lint (src/build/roleRun.ts). The probe and the gate take the executor as an
 * injectable dep; all of them share the one extractor.
 */

/** Outcome of one executor invocation. `ran: false` ⇒ the safety rule rejected it (never spawned). */
export type ExecOutcome =
  | { ran: false; command: string; unsafeReason: string }
  | {
      ran: true;
      command: string;
      exitCode: number | null;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      /** The EFFECTIVE timeout this run was bounded by (ms) — carried so every renderer can say
       *  "timed out after Ns" instead of a bare `exit null`. Optional: fakes may omit it. */
      timeoutMs?: number;
    };

/** The injectable executor seam shared by the probe and the rerun gate. `opts.allowPrefixes`
 *  carries the project's `build.verifyCommands` — the explicit opt-in past the argv[0]
 *  allowlist (fakes in tests may ignore it). */
export type CommandExecutor = (
  workspace: string,
  command: string,
  opts?: { allowPrefixes?: string[]; env?: Record<string, string>; timeoutMs?: number }
) => Promise<ExecOutcome>;

/** Per-stream output cap (chars) — enough to diagnose, small enough for a prompt. */
export const EXEC_OUTPUT_CAP = 8_000;
/** Default per-command timeout. Verify commands are typecheck/test-sized, not builds-of-the-world.
 *  Projects with slower suites raise it via `build.verifyTimeoutSeconds` (config.ts). */
export const EXEC_TIMEOUT_MS = 300_000;
/** Once a gate's group has been ended, how long to wait for the pipes to `close` before resolving
 *  anyway (a descendant that started its own session can hold them open indefinitely). */
const CLOSE_BOUND_MS = 500;

/** `build.verifyTimeoutSeconds` → ms. Tolerates an absent value (hand-built test configs, callers
 *  that predate the knob) by falling back to {@link EXEC_TIMEOUT_MS}; real configs are validated
 *  as a positive integer in config.ts. */
export function verifyTimeoutMs(build: { verifyTimeoutSeconds?: number } | undefined): number {
  const s = build?.verifyTimeoutSeconds;
  return typeof s === "number" && s > 0 ? s * 1000 : EXEC_TIMEOUT_MS;
}

/** "timed out after Ns" — the one phrase every timeout surface uses, so a conductor can tell a
 *  TIMEOUT from a failing exit. Falls back to a bare "timed out" when the effective timeout is
 *  unknown (a fake executor, or an older evidence bundle that predates `timeoutMs`). */
export function timedOutText(timeoutMs?: number): string {
  return typeof timeoutMs === "number" && timeoutMs > 0 ? `timed out after ${Math.round(timeoutMs / 1000)}s` : "timed out";
}

/**
 * Shell metacharacters / expansion tokens. The executor spawns argv DIRECTLY (no shell), so any
 * command that NEEDS shell syntax is not a safe contracted verify command (npm test, tsc --noEmit,
 * vitest run x.ts are all plain invocations) — reject it pre-spawn rather than pass it through
 * where a shell somewhere might interpret it. `rm${IFS}victim.txt` dies here on the `$`.
 */
const SHELL_METACHARS = /[$`;&|><(){}'"~\\\n\r]/;

/**
 * argv[0] basenames ALLOWED by default — known build/test runners only. A deny list here is
 * unwinnable: `find x -delete`, `perl -e unlink`, `touch pwned` all mutate the tree with clean
 * argv0s, and there is always one more tool. So the posture is ALLOWLIST-BY-DEFAULT: anything
 * not on this list (find, touch, perl, ruby, awk, sed, ANY unknown tool) is unsafe pre-spawn.
 * BASENAME match, not substring: `./node_modules/.bin/vitest` hits `vitest`; `rm` never matches.
 *
 * Escape hatch: a command that string-prefix-matches an entry in the project's
 * `build.verifyCommands` is also allowed — the user explicitly declared it a verify command
 * (same prefix semantics as the self-verify guard), so exotic toolchains stay workable
 * without weakening the default.
 *
 * Allowed runners may legitimately write scratch (`npm test` creates .vite-temp, cargo writes
 * target/) — containment for THAT is the worktree/scratch boundary. What this allowlist
 * prevents is direct file-manipulation/interpreter-eval commands as the contracted verify
 * command itself.
 *
 * SCOPE BOUNDARY (deliberate): this guard vets the SHAPE of the command it is handed, not the
 * CONTENTS of a project-defined recipe an allowlisted runner dispatches to — `npm run <script>`,
 * `make <target>`, `gradle <task>` all execute whatever the workspace's own package.json/
 * Makefile/build.gradle defines. Policing every recipe would be unbounded (make → rake → just →
 * a shipped shell script) and is not this layer's job: a recipe's mutations are contained by the
 * same worktree + source-integrity guard that reverts any exercise write. So a destructive
 * `make <target>` is out of scope here exactly as a destructive `npm run <script>` is — the
 * executor blocks unsafe *invocations*, the boundary contains unsafe *recipes*.
 */
const ALLOW_ARGV0 = new Set([
  "npm", "yarn", "pnpm", "bun", "node", "tsc", "tsx", "vitest", "jest", "mocha", "pytest",
  "python", "python3", "go", "cargo", "rustc", "swift", "swiftc", "xcodebuild", "xcrun",
  "make", "cmake", "gradle", "gradlew", "mvn", "dotnet", "echo", "true", "false",
]);

/** Interpreters on the allowlist whose inline-code flags (`-e/--eval`) are eval escapes —
 *  `node -e "…"` would reintroduce the very interpretation dropping `shell: true` removes. */
const INTERPRETER_ARGV0 = new Set(["node", "bun", "tsx", "python", "python3"]);

/** Package-runner subcommands that resolve-and-execute ARBITRARY packages (npx-shaped) —
 *  `npm exec rm …` would tunnel an unknown tool through an allowed argv[0]. */
const RUNNER_ESCAPE_SUBCOMMANDS = new Set(["exec", "x", "dlx", "create", "init"]);

/**
 * Package managers get SUBCOMMAND-level safety, superseding binary-only allowance: an
 * allowlisted binary can still mutate through a mutating VERB (`npm version patch
 * --no-git-tag-version` bumps package.json and exits 0 — the rerun gate would read [0,0]
 * as clean). Enumerating mutating verbs is as unwinnable as a binary deny list (version,
 * publish, install/i/ci/add/remove/rm/update/up, link, cache, config, pack, …), so ONLY
 * known non-mutating verb forms run: `<pm> test …`, `<pm> run <script> …`,
 * `<pm> run-script <script> …`. Every other subcommand — and a BARE invocation (`yarn`
 * alone installs) — is unsafe pre-spawn; `build.verifyCommands` stays the explicit opt-in.
 */
const PACKAGE_MANAGER_ARGV0 = new Set(["npm", "yarn", "pnpm", "bun"]);
const PM_SAFE_VERBS = new Set(["test", "run", "run-script"]);

/** Obvious mutating FIRST-arg verbs reachable through the remaining allowlisted runners
 *  (they are test/build verbs by nature, so these stay a short concrete list, not an
 *  exhaustive enumeration — `build.verifyCommands` opts in anything unusual). */
const DENY_FIRST_VERB: Record<string, RegExp> = {
  cargo: /^(publish|install|uninstall|yank|login|owner)$/,
  go: /^(clean|install|get|generate|mod)$/, // go get/mod rewrite go.mod; generate runs arbitrary commands
  dotnet: /^(nuget|add|remove|new|tool|workload)$/, // dotnet nuget push, dotnet add package, …
  mvn: /^(deploy|install|release:.+)$/, // mvn install/deploy write to the local/remote repo
  gradle: /^publish/, // publish, publishToMavenLocal, publishPlugins, …
  gradlew: /^publish/,
};

/**
 * The executor's full pre-spawn safety rule: the shared self-verify disqualifiers
 * ({@link unsafeVerifyCommandReason}) PLUS the executor-only rejections that exist because this
 * runner tokenizes and spawns argv itself — shell metacharacters/expansion tokens, then
 * ALLOWLIST-BY-DEFAULT on the argv[0] basename ({@link ALLOW_ARGV0}) with interpreter-eval and
 * package-runner escapes closed, SUBCOMMAND safety for the package managers
 * ({@link PACKAGE_MANAGER_ARGV0} — only test/run/run-script forms), and the concrete mutating
 * first verbs of the other runners denied ({@link DENY_FIRST_VERB} — cargo publish, go clean,
 * mvn deploy, …). `allowPrefixes` (the project's `build.verifyCommands`) is the
 * explicit opt-in past the allowlist — prefix match, applied AFTER the shared + metachar rules
 * so an opted-in prefix still can't chain/redirect/expand. Returns the human-readable reason,
 * or null when safe to spawn.
 */
export function unsafeExecReason(cmd: string, allowPrefixes: string[] = []): string | null {
  if (!cmd) return "empty command";
  const shared = unsafeVerifyCommandReason(cmd);
  if (shared) return shared;
  const meta = cmd.match(SHELL_METACHARS);
  if (meta) return `contains shell metacharacter "${meta[0]}" — the executor spawns argv directly (no shell), so shell syntax/expansion is never interpreted`;
  // Explicit opt-in: the user declared this exact command shape in build.verifyCommands
  // (same prefix semantics as the self-verify guard) — allowed past the argv[0] allowlist.
  if (allowPrefixes.some((p) => p && (cmd === p || cmd.startsWith(p + " ")))) return null;
  const argv = cmd.split(/\s+/);
  const base = path.basename(argv[0]!);
  if (!ALLOW_ARGV0.has(base)) {
    return `argv[0] "${base}" is not a known build/test runner — the harness executor rejects unknown tools by default (declare the command in build.verifyCommands to opt in)`;
  }
  if (INTERPRETER_ARGV0.has(base)) {
    const evalFlag = argv.find(
      (a) => a === "-e" || a === "--eval" || ((base === "python" || base === "python3") && a === "-c")
    );
    if (evalFlag) return `"${base} ${evalFlag}" is an interpreter eval escape — denied for the harness executor`;
  }
  if ((base === "python" || base === "python3") && (argv[1] !== "-m" || !argv[2])) {
    return `"${base}" is only allowed as "${base} -m <module>" (e.g. python -m pytest) for the harness executor`;
  }
  if (PACKAGE_MANAGER_ARGV0.has(base)) {
    const verb = argv[1];
    if (verb && RUNNER_ESCAPE_SUBCOMMANDS.has(verb)) {
      return `"${base} ${verb}" resolves and runs arbitrary packages — denied for the harness executor`;
    }
    if (!verb) {
      return `bare "${base}" installs by default — only "${base} test", "${base} run <script>", "${base} run-script <script>" are allowed for the harness executor (declare anything else in build.verifyCommands to opt in)`;
    }
    if (!PM_SAFE_VERBS.has(verb)) {
      return `"${base} ${verb}" is not a known non-mutating subcommand — only "test", "run <script>", "run-script <script>" are allowed for the harness executor (declare anything else in build.verifyCommands to opt in)`;
    }
    if ((verb === "run" || verb === "run-script") && !argv[2]) {
      return `"${base} ${verb}" needs a script name — only "${base} ${verb} <script>" is allowed for the harness executor`;
    }
  }
  const denyVerb = DENY_FIRST_VERB[base];
  if (denyVerb && denyVerb.test(argv[1] ?? "")) {
    return `"${base} ${argv[1]}" is a mutating subcommand — denied for the harness executor (declare it in build.verifyCommands to opt in)`;
  }
  return null;
}

/** The real executor. Safety rule first (never spawn an unsafe command — see
 *  {@link unsafeExecReason}), then a NO-SHELL child process: the validated command is
 *  whitespace-tokenized and spawned as argv with cwd=workspace, so nothing is ever
 *  shell-interpreted (no chaining, no redirect, no `${IFS}`/`$(…)` expansion). */
export async function runVerifyCommand(
  workspace: string,
  command: string,
  opts: {
    timeoutMs?: number;
    outputCap?: number;
    spawnFn?: typeof spawn;
    allowPrefixes?: string[];
    env?: Record<string, string>;
    capFrom?: "head" | "tail";
    /** Process-group seams (`kill`, platform, grace) — tests fake them; see `src/util/procGroup.ts`. */
    group?: ProcGroupDeps & { graceMs?: number };
    /** Receives EVERY output chunk, uncapped (the evidence bundle's full log). The returned
     *  stdout/stderr stay capped exactly as without it; a throwing sink is ignored. */
    sink?: (chunk: string, stream: "stdout" | "stderr") => void;
  } = {}
): Promise<ExecOutcome> {
  const cmd = command.trim();
  const unsafe = unsafeExecReason(cmd, opts.allowPrefixes ?? []);
  if (unsafe) return { ran: false, command: cmd, unsafeReason: unsafe };
  const cap = opts.outputCap ?? EXEC_OUTPUT_CAP;
  const capFrom = opts.capFrom ?? "head";
  const spawnFn = opts.spawnFn ?? spawn; // injectable so tests can PROVE an unsafe command never spawns
  const argv = cmd.split(/\s+/); // safe: SHELL_METACHARS already rejected anything quote/expansion-shaped
  const group = opts.group ?? {};
  return await new Promise<ExecOutcome>((resolve) => {
    // A group leader, so a timeout (or a survivor of a normal exit) is ended with ONE group signal
    // that reaches every descendant — killing only the child left grandchildren holding the pipe.
    const child = spawnGroup(
      spawnFn,
      argv[0]!,
      argv.slice(1),
      { cwd: workspace, stdio: ["ignore", "pipe", "pipe"], env: opts.env ?? stringProcessEnv() },
      group
    );
    const pgid = isRegisteredGroup(child.pid) ? child.pid : undefined;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let exitCode: number | null = null;
    let settled = false;
    let bound: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = opts.timeoutMs ?? EXEC_TIMEOUT_MS;
    // After the group has been ended, a descendant that escaped it (its own session) can still hold
    // the pipe: resolve after a short bound instead of waiting on `close` forever.
    const settleSoon = () => {
      if (settled || bound) return;
      bound = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(exitCode);
      }, CLOSE_BOUND_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (pgid !== undefined) void endGroup(pgid, group).then(settleSoon);
      else {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    child.on("exit", (code) => {
      exitCode = code;
      // Normal exit with members left (a backgrounded server, a stray watcher): end them too.
      if (pgid !== undefined && !timedOut) {
        if (groupAlive(pgid, group)) {
          clearTimeout(timer); // the command itself finished in time; only its leftovers are ended
          void endGroup(pgid, group).then(settleSoon);
        } else unregisterGroup(pgid);
      }
    });
    // Head mode: stop accumulating after cap chars (memory bounded to cap).
    // Tail mode: rolling buffer — keep only the last cap chars so memory stays bounded to cap.
    const toSink = (chunk: string, stream: "stdout" | "stderr") => {
      try {
        opts.sink?.(chunk, stream);
      } catch {
        // a broken sink must never change the run's outcome
      }
    };
    // A Touchstone lease handle the command echoes is redacted BEFORE the sink and the cap, with a
    // per-stream holdback so a handle split across two chunks is still caught (pass-through when no
    // lease was ever held).
    const outRedactor = createLeaseStreamRedactor();
    const errRedactor = createLeaseStreamRedactor();
    const onStdout = (text: string) => {
      if (!text) return;
      toSink(text, "stdout");
      if (capFrom === "tail") { stdout = (stdout + text).slice(-cap); }
      else { if (stdout.length < cap) stdout += text; }
    };
    const onStderr = (text: string) => {
      if (!text) return;
      toSink(text, "stderr");
      if (capFrom === "tail") { stderr = (stderr + text).slice(-cap); }
      else { if (stderr.length < cap) stderr += text; }
    };
    child.stdout!.on("data", (d: Buffer) => onStdout(outRedactor.push(d.toString())));
    child.stderr!.on("data", (d: Buffer) => onStderr(errRedactor.push(d.toString())));
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      onStdout(outRedactor.flush());
      onStderr(errRedactor.flush());
      clearTimeout(timer);
      if (bound) clearTimeout(bound);
      // Head: slice(0, cap) to trim the final chunk that pushed over cap.
      // Tail: already bounded to cap by the rolling buffer — no further clip needed.
      resolve({ ran: true, command: cmd, exitCode, stdout: stdout.slice(0, cap), stderr: stderr.slice(0, cap), timedOut, timeoutMs });
    };
    child.on("error", (e) => {
      // Spawn-level failure (ENOENT — argv[0] not on PATH) — treat like "command not found".
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (bound) clearTimeout(bound);
      unregisterGroup(pgid);
      resolve({ ran: true, command: cmd, exitCode: 127, stdout: "", stderr: redactLeaseSecrets(String(e.message ?? e)).slice(0, cap), timedOut, timeoutMs });
    });
    child.on("close", (code) => finish(code));
  });
}

/** Options for {@link extractVerifyEntries}. `root` is the workspace the commands run in — the lone
 *  path rule resolves against it (absent ⇒ that rule is off). `isFile` is the seam for that rule:
 *  true when the absolute path is an existing, regular, NON-executable file (real fs by default). */
export interface VerifyExtractOptions {
  root?: string;
  isFile?: (absPath: string) => boolean;
  /** The project's `build.verifyCommands`. A PLAIN line (no backticks) whose whole text is one of
   *  these followed only by argument-shaped tokens (`make test FILTER=X`) is a command. */
  gates?: string[];
}

/** A verify-section block the extractor recognised but will not hand to the executor. */
export interface VerifySkip {
  text: string;
  reason: string;
}

/** A verify-section line the extractor read and found no command in, and why. */
export interface VerifyReject {
  text: string;
  reason: string;
}

/** What {@link extractVerifyEntries} found. `scanText` is the section's text with non-shell fences,
 *  script fences and every post-arrow annotation removed — what a configured gate may be NAMED in.
 *  `rejected` names each line that yielded no command (the `auto` mode reason quotes it);
 *  `missingSection` is set when the contract has no `## I will verify by` heading at all. */
export interface VerifyEntries {
  commands: string[];
  skipped: VerifySkip[];
  scanText: string;
  rejected: VerifyReject[];
  missingSection: boolean;
}

/**
 * A token that may follow a configured gate as its ARGUMENT — `KEY=VALUE`, a flag, or a path — so
 * `make test FILTER=X` is a narrower run of `make test`, while `make test passes` is prose about it.
 */
export function isArgumentToken(tok: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || /^-{1,2}[A-Za-z0-9]/.test(tok) || tok.includes("/") || /^[\w.-]+\.[A-Za-z0-9]{1,5}$/.test(tok);
}

/** Skip reason for a fence that only makes sense as one shell script (see {@link isScriptFence}). */
export const SCRIPT_BLOCK = "script block";
const SKIP_TEXT_CAP = 80;

function realIsDataFile(absPath: string): boolean {
  try {
    const st = fs.statSync(absPath);
    return st.isFile() && (st.mode & 0o111) === 0;
  } catch {
    return false;
  }
}

/** Fence info strings whose lines are shell commands. Anything else (`text`, `json`, …) is output or
 *  data shown for the reader, never a command. */
const SHELL_FENCE_INFO = new Set(["", "sh", "bash", "shell", "zsh", "console"]);
/** First words that mark a line as part of a multi-line control construct. */
const CONTROL_KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac"]);

/** A fence is a SCRIPT when its lines cannot run one-by-one as separate argv commands: a heredoc
 *  (`<<`), a line continuation (trailing `\`), or a control construct spread over lines. Splitting it
 *  would run fragments (`EOF`, `done`) as commands, so the whole fence is skipped instead. */
function isScriptFence(lines: string[]): boolean {
  return lines.some((l) => {
    const t = l.trim();
    if (t.includes("<<") || t.endsWith("\\") || t === "{" || t === "}") return true;
    const first = t.split(/[\s;]+/)[0] ?? "";
    return CONTROL_KEYWORDS.has(first);
  });
}

/** Masks every backtick span with spaces, so an arrow INSIDE a span (`a -> b`) is not an annotation. */
function maskSpans(line: string): string {
  return line.replace(/`[^`]*`/g, (m) => " ".repeat(m.length));
}

/** Index of the first `→`/`->` outside backtick spans, or the line length when there is none. */
function arrowIndex(line: string): number {
  const m = maskSpans(line).match(/→|->/);
  return m?.index ?? line.length;
}

const BOLD_LABEL = /^\*\*[^*]+\*\*:?$/;

/** True when the text before a span is only list scaffolding — a list marker, a checkbox, bold
 *  labels (plain or backticked). A single-token span counts as a command only there: mid-prose, a
 *  one-word span (`cmp`, `tsc`) is a mention, not an instruction. */
function isLeadingPosition(prefix: string): boolean {
  return stripScaffolding(prefix).trim() === "";
}

/** The text after the list scaffolding: list marker, checkbox, and any bold labels. */
function stripScaffolding(text: string): string {
  let rest = text.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/^\[[ xX]\]\s*/, "");
  for (;;) {
    const next = rest.replace(/^\s*(?:\*\*[^*]+\*\*:?|`\*\*[^`]*\*\*:?`:?)\s*/, "");
    if (next === rest) break;
    rest = next;
  }
  return rest;
}

/** What may sit BETWEEN two command spans on one line for the second to be a command too:
 *  `` `a`, `b` ``, `` `a` and `b` ``, `` `a` then `b` ``. Anything else (`prints`, `exits`) ends the list. */
const SPAN_SEPARATOR = /^[\s,]*(?:(?:and|or|then)\b[\s,]*)?$/i;

/** A plain (unbackticked) line that IS a configured gate, optionally narrowed by argument tokens.
 *  A bare `--` passes too when an argument token follows it (`npm test -- test/a.test.ts`); with
 *  nothing argument-shaped after it (`npm test -- passes`, `npm test --`) the line stays prose. */
function plainGateCommand(text: string, gates: readonly string[]): string | null {
  const words = stripScaffolding(text).trim().split(/\s+/).filter(Boolean);
  for (const raw of gates) {
    const gate = raw.trim().split(/\s+/).filter(Boolean);
    if (!gate.length || words.length < gate.length) continue;
    if (!gate.every((g, i) => words[i] === g)) continue;
    const args = words.slice(gate.length);
    if (args.every((tok, i) => isArgumentToken(tok) || (tok === "--" && args.slice(i + 1).some(isArgumentToken)))) return words.join(" ");
  }
  return null;
}

/** A table cell's command must start like one: a known runner, a path to a tool, or a configured
 *  gate. A label cell (`` `Suite 1` ``) is not a command. */
function runnerLike(cmd: string, gates: readonly string[]): boolean {
  const argv0 = cmd.split(/\s+/)[0] ?? "";
  return ALLOW_ARGV0.has(path.basename(argv0)) || argv0.includes("/") || gates.some((g) => g.trim() && (cmd === g.trim() || cmd.startsWith(`${g.trim()} `)));
}

/** A markdown table's header/body separator row (`|---|:---:|`). */
const TABLE_SEPARATOR = /^\|?[\s:|-]+\|?$/;

interface LineRules {
  isLonePath: (span: string) => boolean;
  gates: readonly string[];
}

/** True when prose follows the separator-joined chain of spans that starts at `spans[i]`: a gap
 *  that is not a {@link SPAN_SEPARATOR}, or any non-blank text between the chain's end and `cut`. */
function proseAfterChain(line: string, spans: RegExpMatchArray[], i: number, cut: number): boolean {
  let end = spans[i]!.index! + spans[i]![0].length;
  for (const next of spans.slice(i + 1)) {
    if (!SPAN_SEPARATOR.test(line.slice(end, next.index))) return true;
    end = next.index! + next[0].length;
  }
  return line.slice(end, cut).trim() !== "";
}

/**
 * The commands on one non-fence line (or one table cell), or why it gave none. Spans before the
 * first `→`/`->` only. The first qualifying span is a command; a later span is one too when only
 * separators ({@link SPAN_SEPARATOR}) sit between it and the previous command. On an ordinary line
 * (not a `cell`), a leading one-word first span that is not {@link runnerLike} is a command only
 * when nothing but separator-joined spans follows it (`` `mytool` ``, `` `mytool` → exits 0 ``) —
 * the lint then says it won't run; followed by prose (`` `ArtifactRouteTests` runs twice ``) the
 * whole line is prose. A table cell skips that rule: its caller keeps only runner-like commands.
 * A line with no backtick span counts only through {@link plainGateCommand}.
 */
function lineCommands(line: string, rules: LineRules, cell = false): { commands: string[]; reject?: string } {
  const cut = arrowIndex(line);
  const spans = [...line.matchAll(/`([^`]+)`/g)];
  const before = spans.filter((m) => m.index! < cut);
  const commands: string[] = [];
  let reject: string | undefined;
  let prevEnd = -1;
  for (const m of before) {
    if (prevEnd >= 0 && !SPAN_SEPARATOR.test(line.slice(prevEnd, m.index))) break;
    const span = m[1]!.trim();
    if (!span || BOLD_LABEL.test(span)) continue;
    if (rules.isLonePath(span)) {
      reject ??= `\`${clipSkip(span)}\` is a lone path to a data file, not a command`;
      continue;
    }
    if (prevEnd < 0 && !/\s/.test(span) && !isLeadingPosition(line.slice(0, m.index))) {
      reject ??= `one-word span \`${clipSkip(span)}\` mid-prose is a mention, not a command`;
      continue;
    }
    if (!cell && prevEnd < 0 && !/\s/.test(span) && !runnerLike(span, rules.gates) && proseAfterChain(line, before, before.indexOf(m), cut)) {
      return {
        commands: [],
        reject: `one-word span \`${clipSkip(span)}\` followed by prose is not a known runner, a path or a configured build.verifyCommands gate — prose, not a command`,
      };
    }
    commands.push(span);
    prevEnd = m.index! + m[0].length;
  }
  if (commands.length) return { commands };
  if (!before.length) {
    const plain = plainGateCommand(line.slice(0, cut), rules.gates);
    if (plain) return { commands: [plain] };
    if (spans.length) return { commands: [], reject: "only spans after →/-> (expected output, not a command)" };
    return { commands: [], reject: "prose with no backtick command span (and not a configured build.verifyCommands entry)" };
  }
  return { commands: [], reject: reject ?? "no backtick span is a command (bold labels only)" };
}

/**
 * Extract the runnable commands from a contract's "## I will verify by" section — and ONLY that
 * section (it ends at the next heading; a `#` line inside a fence is not a heading). Commands come
 * from three places only, because everything else in the section is prose a model wrote for a reader
 * and the executor refusing 13 "commands" of it hides the real gates:
 *   - inline lines: the FIRST qualifying backtick span before any `→`/`->` annotation, plus each later
 *     span joined to the previous command only by separators (`,`, `and`, `or`, `then`); any other
 *     word ends the list ("prints \`5\`" is expected output). Not qualifying: a span that is only a
 *     bold label, a lone path to an existing non-executable file, a single-token span after prose
 *     words, and (on an ordinary line, not a table cell) a leading single-token span that is not
 *     {@link runnerLike} (a known runner, a path, a configured gate) when prose follows it — then
 *     the whole line is prose ("\`ArtifactRouteTests\` runs twice"). Alone (or with only an
 *     annotation or separator-joined spans after it) such a span stays a command, so the lint tells
 *     the author it won't run. A table row is read cell by cell, and only a cell that starts like a
 *     command ({@link runnerLike}) counts — a label cell (`` `Suite 1` ``) does not;
 *   - plain lines with NO backtick span: only a configured `build.verifyCommands` entry followed by
 *     argument-shaped tokens, a bare `--` included when an argument follows it ({@link plainGateCommand},
 *     e.g. `make test FILTER=X`, `npm test -- test/a.test.ts`). Other prose ("then run make test") is
 *     never a command;
 *   - shell fences (no info string, or sh/bash/shell/zsh/console): each non-empty, non-`#` line is
 *     one command, a leading `$ ` stripped. A script fence ({@link isScriptFence}) gives no
 *     commands and one {@link SCRIPT_BLOCK} skip; any other fence gives nothing and is `rejected`.
 * A contract without the section (or with no commands) yields no commands — no probe, no gate.
 * Every non-blank line that gave no command is in `rejected` with its reason.
 */
export function extractVerifyEntries(contractMd: string, opts: VerifyExtractOptions = {}): VerifyEntries {
  const out: VerifyEntries = { commands: [], skipped: [], scanText: "", rejected: [], missingSection: false };
  const lines = contractMd.split("\n");
  const start = lines.findIndex((l) => /^#{1,6}\s+I will verify by\b/i.test(l.trim()));
  if (start < 0) return { ...out, missingSection: true };
  const isFile = opts.isFile ?? realIsDataFile;
  const isLonePath = (span: string) => opts.root !== undefined && !/\s/.test(span) && isFile(path.resolve(opts.root, span));
  const rules: LineRules = { isLonePath, gates: opts.gates ?? [] };
  const reject = (text: string, reason: string) => out.rejected.push({ text: clipSkip(text), reason });
  const scan: string[] = [];
  let fence: { marker: string; info: string; shell: boolean; body: string[] } | undefined;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    const t = line.trim();
    if (fence) {
      const close = t.match(/^(`{3,}|~{3,})$/);
      if (close && close[1]![0] === fence.marker[0] && close[1]!.length >= fence.marker.length) {
        const body = fence.body.filter((l) => l.trim() && !l.trim().startsWith("#"));
        if (!body.length) {
          // an empty fence contributes nothing
        } else if (!fence.shell) {
          reject(`${fence.marker}${fence.info} ${body[0]!.trim()}`, `a \`${fence.info}\` fence is output/data, not a shell fence`);
        } else if (isScriptFence(body)) {
          out.skipped.push({ text: clipSkip(body[0]!.trim()), reason: SCRIPT_BLOCK });
        } else {
          for (const l of body) {
            const cmd = l.trim().replace(/^\$\s+/, "").trim();
            if (cmd) out.commands.push(cmd);
          }
          scan.push(...body);
        }
        fence = undefined;
      } else {
        fence.body.push(line);
      }
      continue;
    }
    const open = t.match(/^(`{3,}|~{3,})\s*([^\s`]*)/);
    if (open) {
      fence = { marker: open[1]!, info: open[2]!, shell: SHELL_FENCE_INFO.has(open[2]!.toLowerCase()), body: [] };
      continue;
    }
    if (/^#{1,6}\s/.test(t)) break; // next heading → section over
    const cut = arrowIndex(line);
    scan.push(line.slice(0, cut));
    if (!t) continue;
    if (t.startsWith("|")) {
      if (TABLE_SEPARATOR.test(t)) continue;
      // Cell by cell: a label cell never shadows the command cell beside it.
      const cells = t.replace(/^\|/, "").replace(/\|$/, "").split("|");
      const found = cells.flatMap((cell) => lineCommands(cell, rules, true).commands.filter((c) => runnerLike(c, rules.gates)));
      if (found.length) out.commands.push(...found);
      else reject(t, "table row with no cell that starts like a command (label cells are not commands)");
      continue;
    }
    const got = lineCommands(line, rules);
    if (got.commands.length) out.commands.push(...got.commands);
    else if (got.reject) reject(t, got.reject);
  }
  // An unclosed fence runs to the end of the document in markdown, so none of it is verify prose.
  if (fence?.shell && fence.body.some((l) => l.trim())) {
    out.skipped.push({ text: clipSkip(fence.body.find((l) => l.trim())!.trim()), reason: "unclosed fence" });
  }
  out.scanText = scan.join("\n");
  return out;
}

function clipSkip(text: string): string {
  return text.length > SKIP_TEXT_CAP ? `${text.slice(0, SKIP_TEXT_CAP - 1)}…` : text;
}

/** The commands of {@link extractVerifyEntries} — what the probe, the rerun gate and the lint run on. */
export function extractVerifyCommands(contractMd: string, opts: VerifyExtractOptions = {}): string[] {
  return extractVerifyEntries(contractMd, opts).commands;
}

/** One "I will verify by" line the harness executor would refuse, and why. */
export interface VerifyLintFinding {
  command: string;
  reason: string;
}

/** Caps on {@link lintVerifyCommands}: findings kept, and the command text length of each. */
export const VERIFY_LINT_MAX = 20;
export const VERIFY_LINT_COMMAND_LEN = 160;

/** A `.sparra` path operand: `.sparra/x`, `./.sparra/x`, bare `.sparra`, `--file=.sparra/x`. */
const SPARRA_OPERAND = /(?:^|[=/])\.sparra(?:\/|$)/;

/** The reason a verify command reads a `.sparra/` path, or null. Checked BEFORE the executor rule:
 *  such a command may be allowlisted and still prove nothing, because `.sparra/` is gitignored and so
 *  absent from the worktree snapshot the evaluator grades — the file is simply not there. */
export function sparraOperandReason(cmd: string): string | null {
  const hit = cmd.split(/\s+/).map((t) => t.replace(/^['"]+|['"]+$/g, "")).some((t) => SPARRA_OPERAND.test(t));
  return hit
    ? `reads a .sparra/ path — .sparra/ is gitignored, so its files are not in the evaluator's worktree snapshot ` +
        `and this check cannot see them; verify a tracked file or the command's own output instead`
    : null;
}

/**
 * STATIC lint of a contract's verify lines — no spawn. Each {@link extractVerifyCommands} command
 * (extracted against `opts.root`, the workspace the commands run in) is checked for a `.sparra/`
 * operand first, then goes through the executor's own {@link unsafeExecReason} with the same
 * allowlist (`build.verifyCommands`), so a line flagged there is exactly one the harness would refuse
 * to run. One finding per command. Capped at {@link VERIFY_LINT_MAX} findings, each command cut to
 * {@link VERIFY_LINT_COMMAND_LEN}.
 */
export function lintVerifyCommands(contractMd: string, allowPrefixes: string[] = [], opts: VerifyExtractOptions = {}): VerifyLintFinding[] {
  const out: VerifyLintFinding[] = [];
  // The allowlist IS the configured gates, so a plain `make test FILTER=X` line is linted too.
  for (const cmd of extractVerifyCommands(contractMd, { gates: allowPrefixes, ...opts })) {
    const reason = sparraOperandReason(cmd) ?? unsafeExecReason(cmd, allowPrefixes);
    if (reason) out.push({ command: cmd.slice(0, VERIFY_LINT_COMMAND_LEN), reason });
    if (out.length >= VERIFY_LINT_MAX) break;
  }
  return out;
}

/** How an executed verify command's outcome reads:
 *    usage      — the COMMAND ITSELF is broken as written (not found / unknown flag / usage text);
 *    behavioral — it ran but the thing it checks failed (expected pre-build, a real fail post-build);
 *    timeout    — the executor killed it at its timeout: NOT a verdict on the command or the work
 *                 (a slow suite under a too-low `build.verifyTimeoutSeconds`), never a usage error;
 *    ok         — exit 0. Unsafe (never-ran) outcomes are the caller's business, not classified here. */
export type ExecClass = "ok" | "usage" | "behavioral" | "timeout";

const USAGE_PATTERNS = [
  /command not found/i,
  /: not found\b/i,
  /is not recognized as an internal or external command/i,
  /unknown (?:option|flag|command|argument|subcommand)/i,
  /unrecognized (?:option|argument|subcommand)/i,
  /invalid (?:option|flag)/i,
  /illegal option/i,
  /^\s*usage:/im,
];

/** Classify an executed outcome. A timeout wins first — a killed run's partial output can carry
 *  a usage-looking line (`Usage:` from a nested tool) that says nothing about the command as
 *  written. Exit 127 is the shell's "command not found"; any nonzero exit whose output carries a
 *  usage signature is a usage error; other nonzero → behavioral. */
export function classifyExec(o: { exitCode: number | null; stdout: string; stderr: string; timedOut?: boolean }): ExecClass {
  if (o.timedOut) return "timeout";
  if (o.exitCode === 0) return "ok";
  if (o.exitCode === 127) return "usage";
  const text = `${o.stderr}\n${o.stdout}`;
  return USAGE_PATTERNS.some((p) => p.test(text)) ? "usage" : "behavioral";
}

/** Render one outcome for feedback/negotiation context (command + exit + capped output). */
export function renderExecOutcome(o: ExecOutcome, perStreamCap = 600): string {
  if (!o.ran) return `\`${o.command}\` — NOT RUN (unsafe for the harness executor: ${o.unsafeReason})`;
  const bits = [
    o.timedOut
      ? `\`${o.command}\` → TIMEOUT: ${timedOutText(o.timeoutMs)} (killed by the executor — not a failing exit)`
      : `\`${o.command}\` → exit ${o.exitCode}`,
  ];
  if (o.stderr.trim()) bits.push(`stderr: ${o.stderr.trim().slice(0, perStreamCap)}`);
  if (o.stdout.trim()) bits.push(`stdout: ${o.stdout.trim().slice(0, perStreamCap)}`);
  return bits.join("\n");
}

/** One command's rerun-gate summary across K runs. */
export interface RerunResult {
  command: string;
  /** Exit codes of the runs that actually executed (empty for unsafe — never run). */
  exitCodes: (number | null)[];
  /** all-zero → "ok"; all-nonzero → "failing" (failing-as-shipped); mixed → "flaky";
   *  "unsafe" = the safety rules rejected the CONTRACTED command (never ran) — the contract's
   *  "only all-runs-exit-0 keeps the pass" can never be witnessed, so it demotes like failing;
   *  "timeout" = ANY run was killed at the executor timeout — still not ok (a clean pass was not
   *  witnessed, so it demotes), but reported as a TIMEOUT, never as failing-as-shipped. */
  status: "ok" | "flaky" | "failing" | "unsafe" | "timeout";
  /** Rendered output of the worst (last failing) run, for feedback. */
  detail: string;
}

/** Handle to a running background-load process group — `stop()` tears it down (idempotent). */
export interface LoadHandle {
  stop(): void;
}

/** Injectable seam that STARTS a concurrent background load and returns its teardown handle.
 *  Fakes in tests can flip an "active" flag instead of spawning any real process. `maxMs` is the
 *  load workers' self-exit deadline — the gate passes the command timeout so a raised
 *  `build.verifyTimeoutSeconds` doesn't leave the tail of the loaded run unloaded. */
export type LoadSpawner = (opts?: { maxMs?: number }) => LoadHandle;

/** Opt-in concurrent-LOAD rerun for the flakiness gate (see `build.flakinessLoadRerun`). When
 *  `enabled`, the gate runs ≥1 further pass of each command while `spawnLoad()`'s process runs,
 *  so a suite that only times out under machine load fails deterministically. */
export interface LoadRerunOptions {
  enabled: boolean;
  /** Injectable spawner (tests fake it); defaults to {@link spawnCpuLoad}. */
  spawnLoad?: LoadSpawner;
}

/**
 * Default concurrent-load spawner: a handful of BOUNDED, self-terminating busy-loop `node`
 * processes that compete for CPU while a verify command reruns, surfacing load-only timeouts.
 * Each worker self-exits after `maxMs` (so a crash/leak can never peg the machine indefinitely);
 * `stop()` SIGKILLs any still running. A worker that fails to spawn is swallowed — a broken load
 * spawn must degrade the gate to a plain quiet rerun, never throw.
 */
export function spawnCpuLoad(
  opts: { workers?: number; maxMs?: number; spawnFn?: typeof spawn } = {}
): LoadHandle {
  const workers = Math.max(1, opts.workers ?? Math.max(1, (os.cpus()?.length ?? 2) - 1));
  const maxMs = opts.maxMs ?? EXEC_TIMEOUT_MS;
  const spawnFn = opts.spawnFn ?? spawn;
  // Inline busy-loop with a hard self-terminate deadline — never an unbounded hog.
  const script = `const end=Date.now()+${maxMs};while(Date.now()<end){Math.sqrt(Math.random()*1e9);}`;
  const children: ReturnType<typeof spawn>[] = [];
  for (let i = 0; i < workers; i++) {
    try {
      const c = spawnFn("node", ["-e", script], { stdio: "ignore" });
      c.on("error", () => {}); // best-effort: a failed load process must not break the gate
      children.push(c);
    } catch {
      // swallow — degrade to a quiet rerun rather than fail the gate on a spawn error
    }
  }
  let stopped = false;
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      for (const c of children) {
        try {
          c.kill("SIGKILL");
        } catch {
          // already gone
        }
      }
    },
  };
}

/** RERUN GATE core: run each verify command `reruns` times via the injected executor.
 *  ANY non-ok result — flaky, failing, or unsafe — prevents a clean pass (the caller demotes).
 *
 *  When `loadRerun.enabled` AND the gate itself runs (`reruns >= 1`), each command gets ≥1 FURTHER
 *  pass executed while a concurrent background CPU-load process runs — IN ADDITION to (never
 *  replacing) the quiet-determinism reruns — so a command that only fails/times out under machine
 *  load is classified flaky/failing exactly as a mixed/nonzero quiet rerun. The load process is
 *  always torn down on the pass, fail, AND throw paths (finally). When `reruns` is 0 (gate off) OR
 *  `loadRerun` is off/absent, NO load process is spawned — the load rerun is a strict no-op and the
 *  RerunResult is byte-identical to the pre-knob path. */
export async function rerunVerifyCommands(
  workspace: string,
  commands: string[],
  reruns: number,
  exec: CommandExecutor,
  /** Project `build.verifyCommands` — the explicit opt-in past the executor's argv[0] allowlist. */
  allowPrefixes: string[] = [],
  env?: Record<string, string>,
  loadRerun?: LoadRerunOptions,
  /** Per-run timeout (ms) — the project's `build.verifyTimeoutSeconds`; absent → EXEC_TIMEOUT_MS. */
  timeoutMs?: number,
  /** `build.serialGates`: wraps each run in the machine-wide gate slot (src/build/gateSlot.ts) — a
   *  plain run alone, a load pass as one unit (slot first, THEN the load starts, then the run), so no
   *  load runs and no `maxMs` passes while waiting. Absent → runs exactly as before. */
  withSlot?: <T>(run: () => Promise<T>) => Promise<T>
): Promise<RerunResult[]> {
  const results: RerunResult[] = [];
  const effectiveTimeoutMs = timeoutMs ?? EXEC_TIMEOUT_MS;
  const slotted = <T>(run: () => Promise<T>): Promise<T> => (withSlot ? withSlot(run) : run());
  for (const command of commands) {
    const exitCodes: (number | null)[] = [];
    let detail = "";
    let unsafe = false;
    // A timed-out run's detail is the headline (the fix is a knob, not the code), so a later
    // plain-failing run doesn't overwrite it.
    let timeoutDetail = "";
    const record = (o: Extract<ExecOutcome, { ran: true }>) => {
      exitCodes.push(o.exitCode);
      if (o.timedOut) timeoutDetail ||= renderExecOutcome({ ...o, timeoutMs: o.timeoutMs ?? effectiveTimeoutMs });
      else if (o.exitCode !== 0) detail = renderExecOutcome(o);
    };
    for (let i = 0; i < reruns; i++) {
      const o = await slotted(() => exec(workspace, command, { allowPrefixes, env, timeoutMs: effectiveTimeoutMs }));
      if (!o.ran) {
        unsafe = true;
        detail = renderExecOutcome(o);
        break; // unsafe is deterministic — don't retry it
      }
      record(o);
    }
    // Concurrent-load pass: opt-in, only when the gate itself runs (reruns >= 1) and the command
    // was not already rejected as unsafe (unsafe is deterministic — load can't change it). ADDS to
    // the quiet reruns above; the load process is torn down on every exit path via finally.
    if (loadRerun?.enabled && reruns >= 1 && !unsafe) {
      await slotted(async () => {
        const handle = (loadRerun.spawnLoad ?? spawnCpuLoad)({ maxMs: effectiveTimeoutMs });
        try {
          const o = await exec(workspace, command, { allowPrefixes, env, timeoutMs: effectiveTimeoutMs });
          if (!o.ran) {
            unsafe = true;
            detail = renderExecOutcome(o);
          } else {
            record(o);
          }
        } finally {
          handle.stop();
        }
      });
    }
    const status: RerunResult["status"] = unsafe
      ? "unsafe"
      : timeoutDetail
      ? "timeout"
      : exitCodes.every((c) => c === 0)
      ? "ok"
      : exitCodes.every((c) => c !== 0)
      ? "failing"
      : "flaky";
    results.push({ command, exitCodes, status, detail: status === "timeout" ? timeoutDetail : detail });
  }
  return results;
}
