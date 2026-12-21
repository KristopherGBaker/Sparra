import fs from "node:fs";
import path from "node:path";
import { isSparraControlPath } from "../paths.ts";

/** Tools that write to the filesystem. */
export const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** Read-only tools a build role may always use within its read scope. */
export const READ_TOOLS = new Set(["Read", "Glob", "Grep"]);

export function within(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * The path a tool call would REALLY touch: `p` with every symlink resolved. When `p` (or a tail of
 * it) does not exist yet — a new write target — the deepest existing ancestor is resolved and the
 * missing tail re-joined, so `<ws>/new/dir/file.ts` maps to `<real ws>/new/dir/file.ts`. A DANGLING
 * symlink on the way is followed through its link text (a write would create its target), bounded
 * so a loop terminates. Returns null on any other error (EACCES, ELOOP, a loop) — callers must treat
 * null as "cannot prove where this lands", never as inside.
 */
export function realpathDeep(p: string): string | null {
  let cur = path.resolve(p);
  let tail: string[] = [];
  for (let hops = 0; hops < 64; hops++) {
    try {
      return path.join(fs.realpathSync(cur), ...tail);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
    }
    let link: string | null = null;
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) link = fs.readlinkSync(cur);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
    }
    if (link !== null) {
      cur = path.resolve(path.dirname(cur), link); // dangling link: continue from where it points
      continue;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    tail = [path.basename(cur), ...tail];
    cur = parent;
  }
  return null;
}

/**
 * Symlink-aware containment: `child` is within one of `parents` BOTH lexically AND after resolving
 * symlinks on both sides (`realpathDeep`). The lexical view alone let `<ws>/link -> /elsewhere` pass
 * for `<ws>/link/x`; the real view alone would mis-handle macOS `/var` vs `/private/var` if only one
 * side were resolved. Fail-safe: an unresolvable child (null) is never inside.
 */
export function withinBoth(child: string, parents: string[]): boolean {
  if (!parents.some((r) => within(child, r))) return false;
  const real = realpathDeep(child);
  if (real === null) return false;
  return parents.some((r) => {
    const rr = realpathDeep(r);
    return rr !== null && within(real, rr);
  });
}

function filePathOf(input: any): string | undefined {
  return (input?.file_path ?? input?.path ?? input?.notebook_path) as string | undefined;
}

/**
 * Pure decision helpers shared by both the PreToolUse deny-hooks and the
 * canUseTool callbacks. Each returns a deny-reason string, or null to allow.
 */

/** Deny a write whose target is outside any of writeRoots — lexically OR after symlink resolution
 *  (a `<ws>/link -> /elsewhere` must not carry a write out of scope; see {@link withinBoth}). */
export function denyWriteOutsideRoots(toolName: string, input: any, writeRoots: string[]): string | null {
  if (!WRITE_TOOLS.has(toolName) || writeRoots.length === 0) return null;
  const fp = filePathOf(input);
  if (!fp) return null;
  const abs = path.isAbsolute(fp) ? fp : path.resolve(writeRoots[0]!, fp);
  const ok = withinBoth(abs, writeRoots);
  return ok ? null : `Write blocked: ${abs} is outside the allowed work scope (${writeRoots.join(", ")}). If this change is genuinely needed, log it as a proposal instead.`;
}

/** Deny any write whose target is not exactly allowedFile. */
export function denyWriteNotFile(toolName: string, input: any, allowedFile: string): string | null {
  if (!WRITE_TOOLS.has(toolName)) return null;
  const fp = filePathOf(input);
  const abs = fp ? (path.isAbsolute(fp) ? fp : path.resolve(path.dirname(allowedFile), fp)) : "";
  return abs === allowedFile ? null : `This phase may only write ${path.basename(allowedFile)} (got ${abs || "?"}).`;
}

/** Deny any write at all (read-only roles). */
export function denyAnyWrite(toolName: string): string | null {
  return WRITE_TOOLS.has(toolName) ? `Read-only phase: ${toolName} is not permitted.` : null;
}

/**
 * Deny ambient MCP tools that leak into a session despite `settingSources: []` — most
 * notably claude.ai cloud connectors (Google Drive, Gmail, Calendar), which are auto-fetched
 * from the logged-in account rather than from a settings file. Sparra's own in-process
 * server (`mcp__exercise__*`) is the only MCP an autonomous build agent should ever call.
 */
export function denyAmbientMcp(toolName: string): string | null {
  if (toolName.startsWith("mcp__") && !toolName.startsWith("mcp__exercise__")) {
    return `MCP tool "${toolName}" is not available to Sparra build agents (ambient connectors are blocked; only the exercise tools are allowed).`;
  }
  return null;
}

/**
 * Deny TREE-MUTATING git via raw Bash (for the read-only evaluator). The evaluator may freely run
 * inspecting git (`git status`/`diff`/`ls-files`/`log`) to read the artifact, but must NOT clobber
 * the worktree it grades — a `git clean -xfd` / `git checkout -- .` / `git reset --hard` would wipe
 * the generator's output and trip the source-integrity guard. BEST-EFFORT, exactly like {@link denyBash}:
 * a shell can evade substring matching (the authoritative wall is the isolated worktree + integrity
 * snapshot), so this only shrinks the obvious raw-Bash residual.
 */
export const TREE_MUTATING_GIT = ["git clean", "git checkout", "git reset", "git restore", "git stash"];
export function denyTreeMutatingGit(toolName: string, input: any): string | null {
  if (toolName !== "Bash") return null;
  const cmd = String(input?.command ?? "");
  const hit = TREE_MUTATING_GIT.find((bad) => cmd.includes(bad));
  return hit ? `Read-only evaluator: tree-mutating git blocked ("${hit}"). Use non-mutating git (status/diff/log) to inspect.` : null;
}

/**
 * Deny any Bash call carrying `dangerouslyDisableSandbox: true`. Autonomous Sparra Claude roles
 * have NO OS sandbox to disable (`capabilities.sandbox: false`), so the only thing this Bash-tool
 * input flag can do is flip a would-be-approval into an auto-run — a general bypass for any blocked
 * command. The string-based command deciders (mutation/holdout/verify/…) run regardless of the flag;
 * this closes the seam where the flag alone grants a call. A call WITHOUT the flag (or `false`) is
 * unaffected by this decider. Wired into every autonomous Claude hook constructor.
 */
export function denyDisableSandbox(toolName: string, input: any): string | null {
  if (toolName !== "Bash") return null;
  if (input?.dangerouslyDisableSandbox === true) {
    return `Bash blocked: "dangerouslyDisableSandbox: true" is not permitted for autonomous Sparra roles (there is no OS sandbox to disable — the flag can only bypass a guard).`;
  }
  return null;
}

/** Deny dangerous Bash by substring match. */
export function denyBash(toolName: string, input: any, denyContains: string[]): string | null {
  if (toolName !== "Bash") return null;
  const cmd = String(input?.command ?? "");
  const hit = denyContains.find((bad) => bad && cmd.includes(bad));
  return hit ? `Bash blocked: command contains forbidden pattern "${hit}".` : null;
}

/**
 * ALLOW-decider: auto-approve a SAFE, self-contained verification command (typecheck/test/build)
 * so the generator can verify its own work instead of writing blind. Returns an allow-reason when
 * the Bash command starts with one of `allowPrefixes` AND contains no command-chaining, redirect,
 * network, mutation, or commit token — otherwise null (defer to the permission mode; not granted).
 * The disqualifier list, not a sandbox, is the guarantee on a hooks-only backend (Claude); the
 * caller gates this to a worktree/branch boundary.
 *
 * ALLOW-HOOK-ONLY output-shaping carve-out (NOT shared with the executor). This grants the Claude
 * Bash tool, which runs the command in a REAL shell — so a generator trimming a giant test dump
 * (`npm test 2>&1 | tail -5`, `npm test 2>/dev/null | grep fail`) executes correctly instead of
 * being false-blocked and forced to spill ~1000 tests into its context every round. If the plain
 * single-command rule disqualifies the command PURELY because of a recognized filter-pipe shape —
 * an exact allow-prefix (with an optional permitted fd-dup / dev-null redirect) piped ONLY into
 * pure, non-executing text filters whose ARGS are validated arg-by-arg (allowlisted filter name AND
 * no file-reading/writing operand or flag — see {@link isPureFilterStage}) — it is re-checked and
 * granted. The
 * carve-out is DELIBERATELY not added to the shared {@link unsafeVerifyCommandReason}: the harness
 * executor ({@link "../build/exec.ts"!unsafeExecReason}) spawns argv with NO shell and literally
 * cannot run a pipe, so it must stay strict and keep rejecting this shape.
 *
 * ALLOW-HOOK-ONLY env-var-prefix carve-out (NOT shared with the executor). A command of the form
 * `KEY=VALUE … <core>` is granted iff the leading env assignments are all valid literal tokens
 * (see {@link stripEnvPrefix}) and `<core>` would itself be granted by the existing rules — i.e.
 * it passes the plain allowlist check OR the output-shaping filter-pipe check. This composes freely:
 * `TMPDIR=/tmp/sprj-x npm test | tail -20` strips the prefix, then routes `npm test | tail -20`
 * through `allowFilterPipe`. The executor ({@link "../build/exec.ts"!unsafeExecReason}) still rejects
 * the env-prefixed form because `unsafeVerifyCommandReason` sees the `=` in the first token
 * (the SHELL_METACHARS regex also blocks it); env-prefix support is intentionally allow-hook-only.
 */
export function allowVerifyBash(toolName: string, input: any, allowPrefixes: string[], denyExtra: string[] = []): string | null {
  if (toolName !== "Bash" || allowPrefixes.length === 0) return null;
  const cmd = String(input?.command ?? "").trim();
  if (!cmd) return null;
  // A backslash beside quoting can re-shape where a quoted word ends (`FILTER="a\" ; touch x"`), so
  // the allow-hook does not reason about that mix at all: quote + backslash defers to the permission mode.
  if (/\\/.test(cmd) && /['"]/.test(cmd)) return null;

  if (!unsafeVerifyCommandReason(cmd, denyExtra)) {
    // Command is safe — check the plain allowlist prefix match first.
    if (allowPrefixes.some((p) => cmd === p || cmd.startsWith(p + " "))) {
      return `Auto-approved verification command (worktree-scoped, no chain/redirect/network/mutation): ${cmd.slice(0, 80)}`;
    }
    // Plain match failed — try env-prefix stripping: a "safe" command that starts with KEY=VALUE
    // (not yet rejected by unsafeVerifyCommandReason) still needs prefix stripping.
    return allowEnvPrefixedCmd(cmd, allowPrefixes, denyExtra);
  }

  // Disqualified by the plain rule — try the output-shaping filter-pipe carve-out (legacy path).
  const filterResult = allowFilterPipe(cmd, allowPrefixes, denyExtra);
  if (filterResult) return filterResult;

  // Also try the env-prefix carve-out: strip leading env assigns and re-check the core.
  const envResult = allowEnvPrefixedCmd(cmd, allowPrefixes, denyExtra);
  if (envResult) return envResult;

  // Last: a `|`/`;`/`&` that sits INSIDE one fully-quoted argument (`make test FILTER='a|b'`).
  return allowQuotedArgCmd(cmd, allowPrefixes, denyExtra);
}

/**
 * ALLOW-HOOK-ONLY quoted-argument carve-out (NOT shared with the executor, which spawns argv with no
 * shell and keeps rejecting the shape). A verify command whose ONLY disqualifier is a `|`, `;` or `&`
 * inside a quoted argument — `make test FILTER='a|b'`, `make test 'a;b'` — is a single command to a
 * real shell: the quotes make the character literal. Granted iff, on the RAW command:
 *   1. there is no control char and no `denyExtra` substring;
 *   2. every quoted span is one WHOLE whitespace-delimited word — `'…'`, `"…"`, `KEY='…'` or
 *      `KEY="…"` — balanced, with nothing glued after the closing quote (`a'|'b`, `'a|b'tail` and
 *      `'a|b''c'` are refused);
 *   3. a double-quoted span holds no `$`, backtick or `\` (no expansion, no escaped quote);
 * and then, with ONLY the `|`/`;`/`&` inside those spans masked, the command passes the shared
 * {@link unsafeVerifyCommandReason} AND the exact allow-prefix match — so every other forbidden
 * token (a chain or redirect outside the quotes, `rm `, `curl`, …) still disqualifies it.
 */
function allowQuotedArgCmd(cmd: string, allowPrefixes: string[], denyExtra: string[]): string | null {
  if (!/['"]/.test(cmd) || /[\x00-\x1f]/.test(cmd)) return null;
  if (denyExtra.some((b) => b && cmd.includes(b))) return null;
  let masked = "";
  let i = 0;
  while (i < cmd.length) {
    if (cmd[i] === " ") {
      masked += cmd[i++];
      continue;
    }
    const start = i;
    while (i < cmd.length && cmd[i] !== " " && cmd[i] !== "'" && cmd[i] !== '"') i++;
    if (i >= cmd.length || cmd[i] === " ") {
      masked += cmd.slice(start, i); // a plain word
      continue;
    }
    const lead = cmd.slice(start, i);
    if (lead && !/^[A-Za-z_][A-Za-z0-9_]*=$/.test(lead)) return null; // a quote glued to a bare word
    const q = cmd[i]!;
    const close = cmd.indexOf(q, i + 1);
    if (close < 0) return null; // unbalanced
    const body = cmd.slice(i + 1, close);
    if (q === '"' && /[$`\\]/.test(body)) return null; // expansion / escaping inside double quotes
    if (close + 1 < cmd.length && cmd[close + 1] !== " ") return null; // glued after the closing quote
    masked += `${lead}${q}${body.replace(/[|;&]/g, "_")}${q}`;
    i = close + 1;
  }
  if (masked === cmd || unsafeVerifyCommandReason(masked, denyExtra)) return null;
  if (!allowPrefixes.some((p) => masked === p || masked.startsWith(p + " "))) return null;
  return `Auto-approved verification command (worktree-scoped, quoted argument): ${cmd.slice(0, 80)}`;
}

/**
 * Strip a valid leading env-var prefix from `cmd` and return `[envTokens, core]`, or null if
 * the prefix is absent or invalid. A valid env-assign token is `KEY=VALUE` where:
 *   - `KEY` matches `^[A-Za-z_][A-Za-z0-9_]*$`
 *   - `VALUE`, after stripping at most ONE surrounding matched quote pair (`'…'` or `"…"`),
 *     matches `^[A-Za-z0-9_./:@%+,=-]*$` (metacharacter-free; empty value is valid).
 * Tokenization is by whitespace so a space-bearing value is never treated as one token.
 * Returns null when there is no valid env prefix, or when stripping would leave no core, or when
 * the raw command contains a control character.
 */
function stripEnvPrefix(cmd: string): { envTokens: string[]; core: string } | null {
  if (/[\x00-\x1f]/.test(cmd)) return null;
  const tokens = cmd.split(/\s+/);
  const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
  // VALUE charset after unquoting: letters, digits, and _./:@%+,=- — NO whitespace, $, backtick,
  // ;|&<>()\, unmatched quote, or control char.
  const VALUE_SAFE_RE = /^[A-Za-z0-9_./:@%+,=-]*$/;

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    const eq = tok.indexOf("=");
    if (eq < 0) break; // not an assignment token
    const key = tok.slice(0, eq);
    if (!KEY_RE.test(key)) break; // invalid KEY — stop stripping here
    let value = tok.slice(eq + 1);
    // Strip at most ONE surrounding matched quote pair.
    if ((value.startsWith("'") && value.endsWith("'")) ||
        (value.startsWith('"') && value.endsWith('"'))) {
      value = value.slice(1, -1);
    }
    if (!VALUE_SAFE_RE.test(value)) return null; // unsafe value — reject whole command
    i++;
  }
  if (i === 0) return null; // no env tokens stripped
  const core = tokens.slice(i).join(" ");
  if (!core) return null; // nothing after the prefix
  return { envTokens: tokens.slice(0, i), core };
}

/**
 * ALLOW-HOOK-ONLY: try to grant an env-prefixed command by stripping the prefix and routing
 * the core through the existing allow-hook rules. Returns an allow-reason or null.
 */
function allowEnvPrefixedCmd(cmd: string, allowPrefixes: string[], denyExtra: string[]): string | null {
  const stripped = stripEnvPrefix(cmd);
  if (!stripped) return null;
  const { core } = stripped;

  // The core must itself be safe by the shared rule — no laundering.
  if (unsafeVerifyCommandReason(core, denyExtra)) {
    // Core is disqualified — try the filter-pipe shape on the core (env-prefix + filter-pipe).
    return allowFilterPipe(core, allowPrefixes, denyExtra)
      ? `Auto-approved verification command (worktree-scoped, env-var prefix + output-shaping filter pipe): ${cmd.slice(0, 80)}`
      : null;
  }
  // Core is safe — apply the plain allowlist prefix check.
  const ok = allowPrefixes.some((p) => core === p || core.startsWith(p + " "));
  return ok ? `Auto-approved verification command (worktree-scoped, env-var prefix): ${cmd.slice(0, 80)}` : null;
}

/**
 * Per-filter ALLOWLIST spec for the {@link allowVerifyBash} output-shaping carve-out. Only these
 * text-shaping readers are permitted as a pipeline stage after an allow-prefix — anything that can
 * execute or write (`sed -i`, `awk system`, `xargs`, `tee`, `find -exec`, `perl`, `python`, `sh`,
 * `node`) is absent and therefore rejected. A filter NAME being present is NOT enough: its ARGS are
 * validated argument-by-argument by {@link isPureFilterStage} so a stage that would read or write a
 * FILE (`sort -o out`, `cat /etc/passwd`, `grep -f patterns.txt`) is rejected too.
 *
 * `maxOperands` caps non-flag tokens (a file path is a non-flag operand): the pattern-taking tools
 * allow their pattern/SETs, everything else allows ZERO operands. `boolShort`/`valueShort` are the
 * short flags KNOWN safe for that tool (default-deny: an unrecognized flag rejects); `valueShort`
 * flags take a following/glued value (a count, key, delimiter — never a file). `numericBare` permits
 * the bare `-<number>` form (`tail -5`). Long (`--…`) flags are default-denied wholesale.
 */
type FilterSpec = {
  maxOperands: number;
  boolShort: string; // single-char flags with NO value
  valueShort: string; // single-char flags that take a value (glued or next token; never a file)
  numericBare?: boolean; // permit the bare `-<number>` count form
  patternFlag?: boolean; // a `-e` value flag supplies the pattern, so drop the operand budget to 0
};
const FILTER_SPECS: Record<string, FilterSpec> = {
  // count/slice: `-n`/`-c` take a number; `-5` bare count; no file operands.
  tail: { maxOperands: 0, boolShort: "qvz", valueShort: "nc", numericBare: true },
  head: { maxOperands: 0, boolShort: "qvz", valueShort: "nc", numericBare: true },
  // grep family: ONE pattern operand (unless `-e` supplied it). `-f`/`--file` (pattern FILE) absent → rejected.
  grep: { maxOperands: 1, boolShort: "EFivncowxHhs", valueShort: "ABCem", patternFlag: true },
  wc: { maxOperands: 0, boolShort: "lwcmL", valueShort: "" },
  // sort: `-o`/`--output`, `-T`/`--temporary-directory`, `--files0-from` (write/read files) absent → rejected.
  sort: { maxOperands: 0, boolShort: "rnubfhdigMsz", valueShort: "ktS" },
  uniq: { maxOperands: 0, boolShort: "cduiz", valueShort: "fsw" },
  cut: { maxOperands: 0, boolShort: "snz", valueShort: "fdcb" },
  nl: { maxOperands: 0, boolShort: "p", valueShort: "bnwsviuld" },
  cat: { maxOperands: 0, boolShort: "nbsEeTtvAu", valueShort: "" },
  tr: { maxOperands: 2, boolShort: "dscC", valueShort: "" }, // SET1 [SET2] operands; tr never reads a file
};

/**
 * Validate a single filter STAGE (`<name> [args…]`) for the output-shaping carve-out: return true
 * only if the stage is provably a pure stdin→stdout filter whose args cannot read or write a file.
 * Default-deny — the filter NAME must be in {@link FILTER_SPECS}, non-flag operands are capped per
 * tool (a file path is an operand), and every flag must be a KNOWN-safe flag for that tool (an
 * unrecognized flag, any `--long` flag, or a bare `-` rejects). A `valueShort` flag consumes its
 * value (glued `-n5`, `=`-joined handled by the `--` reject, or the next token `-n 5`) so the value
 * is never miscounted as an operand.
 */
function isPureFilterStage(stage: string): boolean {
  const tokens = stage.split(/\s+/).filter((t) => t !== "");
  const name = tokens[0];
  if (!name) return false;
  const spec = FILTER_SPECS[name];
  if (!spec) return false; // not a permitted filter (`tailx`, `sh`, `tee`, …)
  let operands = 0;
  let patternFromFlag = false;
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok[0] !== "-") {
      operands++; // a non-flag token is an operand (candidate file path)
      continue;
    }
    if (tok === "-" || tok === "--") return false; // stdin-marker / end-of-options — reject to stay strict
    if (tok.startsWith("--")) return false; // default-deny ALL long flags (`--output`, `--file`, …)
    if (spec.numericBare && /^-[0-9]+$/.test(tok)) continue; // bare `-<number>` count
    // Walk the grouped short flags (`-in` = `-i` + `-n`); a value flag ends the group.
    let j = 1;
    let ok = true;
    while (j < tok.length) {
      const c = tok[j]!;
      if (spec.valueShort.includes(c)) {
        if (spec.patternFlag && c === "e") patternFromFlag = true;
        const glued = tok.slice(j + 1);
        if (glued === "" && i + 1 < tokens.length) i++; // value is the NEXT token — consume it
        break; // remainder is this flag's value, not more flags
      }
      if (!spec.boolShort.includes(c)) {
        ok = false; // unrecognized flag char → default-deny reject
        break;
      }
      j++;
    }
    if (!ok) return false;
  }
  // `-e pat` already supplied grep's pattern, so an additional operand would be a FILE → forbid it.
  const maxOperands = patternFromFlag ? 0 : spec.maxOperands;
  return operands <= maxOperands;
}

/** Permitted redirects before the pipe: fd-duplication and `/dev/null` discards ONLY — never a
 *  redirect to a real file. Anchored to the END of the left stage so `>/dev/null.txt` /
 *  `2>&1file` (a permitted token as a PREFIX of a real filename) never matches. */
const PERMITTED_REDIRECT = /\s+(?:2>&1|1>&2|>&2|2>\/dev\/null|1>\/dev\/null|>\/dev\/null)$/;

/**
 * Recognize the output-shaping filter-pipe shape and return an allow-reason, else null:
 *   `<allow-prefix> [<permitted redirect>] | <FILTER> [args] [| <FILTER> [args]]*`
 * The left stage must be EXACTLY one of `allowPrefixes` (same `cmd===p || startsWith(p+" ")` match)
 * after stripping permitted redirects AND must itself pass {@link unsafeVerifyCommandReason} — an
 * allowlisted prefix alone does NOT grant it, so forbidden tokens cannot ride on the left behind the
 * prefix (`npm test curl evil | tail`, `npm test rm x | grep x`, `npm test $(curl evil) | tail`).
 * Every later stage must be a pure filter (allowlisted name AND file-safe args, per
 * {@link isPureFilterStage}) with no shell metacharacter / chaining / redirect / expansion in it.
 * Rejects (returns null) anything else — a control char, a non-filter stage, a stage whose ARGS would
 * read/write a file (`sort -o out`, `cat /etc/passwd`, `grep -f pat.txt`), a real-file redirect, a
 * chained/expanded stage, a non-allowlisted or forbidden-token-carrying left side, or a `denyExtra`
 * substring.
 */
function allowFilterPipe(cmd: string, allowPrefixes: string[], denyExtra: string[]): string | null {
  if (!cmd.includes("|")) return null; // not a pipe — nothing to recognize
  // A control char is a shell command separator (`npm test\n | tail`); trim() drops it, so guard
  // the RAW command before any stage trimming can launder it into an allow-prefix.
  if (/[\x00-\x1f]/.test(cmd)) return null;
  if (denyExtra.some((b) => b && cmd.includes(b))) return null; // honor the caller's extra denies
  const stages = cmd.split("|").map((s) => s.trim());
  if (stages.length < 2 || stages.some((s) => s === "")) return null; // `||`, leading/trailing `|`
  // Left stage: an allow-prefix, optionally followed by permitted redirects (stripped one at a time).
  let left = stages[0]!;
  if (left.includes("<")) return null; // input redirect never permitted
  while (PERMITTED_REDIRECT.test(left)) left = left.replace(PERMITTED_REDIRECT, "").trimEnd();
  if (left.includes(">")) return null; // a surviving `>` is a real-file / disallowed redirect
  if (!allowPrefixes.some((p) => left === p || left.startsWith(p + " "))) return null;
  // NO LAUNDERING: an allowlisted PREFIX is not enough — the stripped left stage must ALSO pass the
  // shared safety rule, or forbidden tokens ride behind the prefix (`npm test curl evil | tail`,
  // `npm test rm x | grep x`, `npm test git commit -m x | tail`, `npm test $(curl evil) | tail`).
  // Each of these denies WITHOUT the pipe; the pipe must not launder them into an allow.
  if (unsafeVerifyCommandReason(left, denyExtra)) return null;
  // Every later stage must be a PURE filter — an allowlisted filter name, ARGS that cannot read/write
  // a file, and no shell metachar/chain/expand.
  for (const stage of stages.slice(1)) {
    if (/[<>;&$`()]/.test(stage)) return null; // redirect, chaining, subshell, or expansion
    if (!isPureFilterStage(stage)) return null; // bad filter name OR a file-reading/writing arg
  }
  return `Auto-approved verification command (worktree-scoped, output-shaping filter pipe): ${cmd.slice(0, 80)}`;
}

/**
 * THE self-verify safety rule, shared by the generator's `allowVerifyBash` allow-hook and the
 * harness-side command executor (`src/build/exec.ts`): only a single, self-contained verification
 * command qualifies. Returns a human-readable reason when `cmd` is DISQUALIFIED (chaining incl. a
 * bare `&`, redirect `|`/`>`/`<`, `$(`/`${`/backtick expansion, network install, mutation, commit,
 * control chars), or null when it is safe.
 *
 * DELIBERATELY strict — `|` and `>` always disqualify HERE. The output-shaping filter-pipe carve-out
 * ({@link allowVerifyBash} → `allowFilterPipe`) lives ONLY in the allow-hook, which grants the Claude
 * Bash tool (a real shell that can run `npm test | tail -5`). The executor
 * ({@link "../build/exec.ts"!unsafeExecReason}) also calls THIS function and spawns argv with NO shell,
 * so it literally cannot run a pipeline (`| tail` would be bogus argv to `npm`) — it must keep
 * rejecting the pipe shape. Loosening this shared rule would break the executor; the carve-out stays
 * out of it on purpose so the two paths never silently diverge into broken argv execution.
 */
export function unsafeVerifyCommandReason(cmd: string, denyExtra: string[] = []): string | null {
  // Any ASCII control char (newline, CR, tab, …) disqualifies — a newline is a shell command
  // separator, so `npm test\ntouch pwned` must NOT slip through a prefix/safety check.
  if (/[\x00-\x1f]/.test(cmd)) return "contains a control character (shell command separator)";
  // A shell env-var assignment prefix (`KEY=VALUE cmd`) requires a shell to interpret — it is NOT
  // a single self-contained command the harness executor can spawn as argv. The executor's own
  // argv[0]-allowlist also rejects it (the first token would parse as a path, not a known tool),
  // but catching it here keeps the shared rule and the executor consistent. The allow-hook
  // (`allowVerifyBash` → `allowEnvPrefixedCmd`) provides the generator's carve-out.
  const firstToken = cmd.slice(0, cmd.indexOf(" ") < 0 ? cmd.length : cmd.indexOf(" "));
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(firstToken)) {
    return "starts with a shell env-var assignment (KEY=VALUE …) which requires shell interpretation";
  }
  // Anything that could chain, redirect, reach the network, mutate the tree, install, or commit
  // disqualifies — only a single, self-contained verification command is granted.
  const disqualify = [
    // A bare `&` backgrounds and SEPARATES commands (`npm test & touch x`); `${…}` is runtime
    // expansion. The filter-pipe carve-out strips its permitted fd-dups (`2>&1`) BEFORE calling this.
    "&&", "||", ";", "|", "&", "`", "$(", "${", ">", "<", "rm ", "mv ", "cp ", "tee ", "sed -i", "chmod ", "chown ",
    "git commit", "git push", "git reset", "git checkout", "git clean", "git rm",
    "curl", "wget", "nc ", "ssh ", "scp ", "npm install", "npm i ", "npm ci", "npm publish",
    "yarn add", "pnpm add", "pip install", "sudo ",
    ...denyExtra,
  ];
  const hit = disqualify.find((b) => b && cmd.includes(b));
  return hit ? `contains forbidden token "${hit}" (chain/redirect/network/mutation/commit)` : null;
}

/**
 * ALLOW-decider: auto-approve a READ tool (Read/Glob/Grep) whose explicit target is within the
 * role's read scope, so a generator/evaluator can ALWAYS read its own workspace regardless of the
 * resolved permission mode or a model classifier (the failure mode where a writer had every
 * Read/Grep denied and produced nothing). Deny-deciders run FIRST in the same hook, so a holdout /
 * `.sparra` read is still denied before this can grant it — keep the holdout decider in the deny
 * list. A read with NO explicit path (a Glob/Grep over the cwd) is NOT auto-granted here (it could
 * surface a cwd-resident holdout); it defers to the permission mode, so this never broadens scope
 * beyond an explicit in-scope target. The target must be in scope both lexically AND after symlink
 * resolution ({@link withinBoth}) — `<ws>/link -> /elsewhere` is not auto-approved. A Glob whose
 * `pattern` is absolute or has a `..` segment can enumerate outside its `path`, so it is not
 * auto-approved either (Grep's `glob` is an rg filter WITHIN the search path and needs no check).
 */
export function allowReadInScope(toolName: string, input: any, readScopes: string[]): string | null {
  if (!READ_TOOLS.has(toolName) || readScopes.length === 0) return null;
  const target = (input?.file_path ?? input?.path) as string | undefined;
  if (!target) return null; // pathless search → defer to the permission mode (don't broaden)
  if (toolName === "Glob" && globPatternEscapes(input?.pattern)) return null;
  const abs = path.isAbsolute(target) ? target : path.resolve(readScopes[0]!, target);
  return withinBoth(abs, readScopes) ? `Auto-approved in-scope ${toolName}: ${abs}` : null;
}

/** Can a Glob `pattern` reach outside the dir it is rooted at — absolute (`/etc/*`, `~/x`) or carrying
 *  a `..` segment (`../../**`, `src/../../x`, also inside a brace alternative `{a,..}/x`)? A
 *  non-string pattern is treated as escaping (default-deny: never auto-approved). */
function globPatternEscapes(pattern: unknown): boolean {
  if (pattern === undefined) return false;
  if (typeof pattern !== "string") return true;
  // An absolute/home-rooted pattern, or a brace alternative that is one (`{/etc,src}/*`).
  if (path.isAbsolute(pattern) || /(?:^|[{,])\s*[/\\~]/.test(pattern)) return true;
  return pattern.split(/[/\\{},]/).some((seg) => seg.trim() === "..");
}

/** Deny Bash that mutates the filesystem (for read-only / read-mostly roles). */
export function denyBashMutation(toolName: string, input: any, extra: string[]): string | null {
  if (toolName !== "Bash") return null;
  const cmd = String(input?.command ?? "");
  const mutators = ["rm ", "mv ", "git commit", "git push", "git checkout", "tee ", "sed -i", ...extra];
  const hit = mutators.find((bad) => bad && cmd.includes(bad));
  if (hit) return `Read-mostly phase: Bash mutation blocked ("${hit}").`;
  // A redirect only mutates when it targets a real file — strip harmless fd-dups (`2>&1`)
  // and `/dev/null` targets first, THEN a remaining bare `>`/`>>` means a file write.
  const stripped = cmd.replace(/\d*>&(?:\d+|-)(?![\w.-])|[0-9&]*>{1,2}\s*\/dev\/null(?![\w.-])/g, "");
  if (/>/.test(stripped)) return `Read-mostly phase: Bash mutation blocked (file redirect ">").`;
  return null;
}

/**
 * Backend-independent backstop: given the files that actually changed, return those
 * outside every writeRoot. Works whether scoping was enforced by Claude PreToolUse
 * hooks or by Codex's OS sandbox — you verify the result, not the mechanism. Empty
 * writeRoots = unscoped (no violations). Paths are resolved against the first root.
 */
export function writeScopeViolations(changedPaths: string[], writeRoots: string[]): string[] {
  if (writeRoots.length === 0) return [];
  return changedPaths.filter((p) => {
    const abs = path.isAbsolute(p) ? p : path.resolve(writeRoots[0]!, p);
    return !writeRoots.some((r) => within(abs, r));
  });
}

/** Compose deciders: first non-null reason wins; null means allow. */
export function firstDeny(toolName: string, input: any, deciders: Array<(t: string, i: any) => string | null>): string | null {
  for (const d of deciders) {
    const r = d(toolName, input);
    if (r) return r;
  }
  return null;
}

/**
 * ALLOW-decider: auto-approve a role deleting its OWN temp files — `rm` whose every operand is
 * strictly inside the session's scratch `TMPDIR`. Roles make large isolated copies under `$TMPDIR`
 * (a `make verify` copy is ~14 GB) and the permission classifier declined their `rm -rf`, so the copy
 * stayed until a human cleared it. Scratch is per-session and never holds the artifact, so deleting
 * inside it is always safe.
 *
 * Grammar (default-deny): `rm` + only `-r`/`-R`/`-f` flag clusters + one or more operands, each one
 * of `$TMPDIR/<rel>`, `"$TMPDIR"/<rel>`, `"$TMPDIR/<rel>"`, `${TMPDIR}/<rel>` (only when the session's
 * `TMPDIR` really is the scratch dir), or an absolute path under `tmpDir`. `<rel>` is non-empty, has no
 * `.`/`..` segment and no segment that starts with `.` AND carries a glob char (`.*`, `.?`, `.[a-z]*` —
 * under bash 3.2 / `sh` `.*` matches `..`, so a `.*` segment repeated twice under `$TMPDIR` escapes the scratch), and uses only
 * `[A-Za-z0-9._+*@-/]` (a trailing glob like `m10-verify.*` is fine). An absolute operand's RAW
 * segments are checked the same way (before `path.relative` normalizes `..` away). Any
 * shell metacharacter, chaining, substitution or control char → not approved (falls back to the
 * permission mode). Deny-deciders run first, so e.g. `denyBashContains`' `rm -rf /` still wins for an
 * absolute operand — use the `$TMPDIR` form.
 */
export function allowScratchRm(toolName: string, input: any, tmpDir: string, envTmpDir: string | undefined): string | null {
  if (toolName !== "Bash" || !tmpDir) return null;
  const cmd = String(input?.command ?? "").trim();
  if (/[\x00-\x1f;&|<>`()\\]/.test(cmd) || cmd.includes("$(")) return null;
  const tokens = cmd.split(/\s+/);
  if (tokens[0] !== "rm") return null;
  let i = 1;
  while (i < tokens.length && tokens[i]!.startsWith("-")) {
    if (tokens[i] === "--") {
      i++;
      break;
    }
    if (!/^-[rRf]+$/.test(tokens[i]!)) return null;
    i++;
  }
  const operands = tokens.slice(i);
  if (!operands.length) return null;
  const tmpIsScratch = !!envTmpDir && path.resolve(envTmpDir) === path.resolve(tmpDir);
  const REL = /^[A-Za-z0-9._+*@\-/]+$/;
  for (const op of operands) {
    const m = /^(?:"\$TMPDIR"\/|"\$\{TMPDIR\}"\/|\$TMPDIR\/|\$\{TMPDIR\}\/)(.+)$/.exec(op) ?? /^"(?:\$TMPDIR|\$\{TMPDIR\})\/([^"]+)"$/.exec(op);
    let rel: string;
    if (m) {
      if (!tmpIsScratch) return null;
      rel = m[1]!;
    } else if (op.startsWith("/")) {
      const r = path.relative(tmpDir, op);
      if (!r || r.startsWith("..") || path.isAbsolute(r)) return null;
      rel = r;
    } else return null;
    if (!REL.test(rel) || unsafeRmSegment(rel) || (op.startsWith("/") && unsafeRmSegment(op))) return null;
    if (/^[*./]+$/.test(rel)) return null; // `$TMPDIR/*`, `$TMPDIR/.` — the whole scratch goes at session end anyway
  }
  return `Auto-approved scratch cleanup inside the session TMPDIR: ${cmd.slice(0, 80)}`;
}

/** An rm operand segment that can climb out of the scratch dir: `.`/`..` themselves, or a dot-prefixed
 *  glob (`.*`, `.?`, `.[ab]`) which a shell may expand to `..` (bash 3.2 / `sh` without `globskipdots`). */
function unsafeRmSegment(p: string): boolean {
  return p.split("/").some((seg) => seg === "." || seg === ".." || (seg.startsWith(".") && /[*?[]/.test(seg)));
}

/**
 * The plain `git add` / `git commit` forms a generator running in a Sparra UNIT WORKTREE may run
 * without a permission prompt (see {@link allowUnitWorktreeGit}). Parses ONE command:
 *   - `git add <pathspec>…` (an optional `--` before the pathspecs)
 *   - `git commit -m <msg> [--] [<pathspec>…]` (`<msg>` single- or double-quoted, or a bare word)
 * Returns the parsed pathspecs, or null when the command is anything else: shell syntax (`;&|<>`,
 * a newline, any `$` or backtick, a backslash), a global git option before the subcommand (`-c`,
 * `-C`, `--git-dir`, …), any flag other than the one leading `-m` (so `--amend`, `--no-verify`/`-n`,
 * `-a`, `-F`, clustered `-am`), a bare `git add` / `git commit`, or an unterminated quote. Pathspec
 * SAFETY is the caller's: this only says which tokens are pathspecs (the message never is one).
 */
export function parseUnitWorktreeGit(cmd: string): { sub: "add" | "commit"; pathspecs: string[] } | null {
  if (/[;&|<>\n\r$`\\]/.test(cmd)) return null;
  const tokens: { text: string; quoted: boolean }[] = [];
  const re = /\s*(?:'([^']*)'|"([^"]*)"|([^\s'"]+))/y;
  let rest = cmd.trim();
  while (rest) {
    re.lastIndex = 0;
    const m = re.exec(rest);
    if (!m) return null; // an unterminated quote
    const next = rest.slice(re.lastIndex);
    // A quote glued to a bare word (`a"b"`) is one shell word — refuse rather than mis-tokenize.
    if (next && !/^\s/.test(next)) return null;
    tokens.push(m[3] !== undefined ? { text: m[3], quoted: false } : { text: m[1] ?? m[2] ?? "", quoted: true });
    rest = next.trim();
  }
  // Unquoted words must not expand in the shell (glob, brace, tilde) — the message included.
  if (tokens.some((t) => !t.quoted && !/^[A-Za-z0-9_./@%+,:=-]+$/.test(t.text))) return null;
  if (tokens[0]?.text !== "git" || tokens[0].quoted) return null;
  const sub = tokens[1]?.text;
  if ((sub !== "add" && sub !== "commit") || tokens[1]!.quoted) return null;
  let i = 2;
  if (sub === "commit") {
    if (tokens[i]?.text !== "-m" || tokens[i]!.quoted || tokens[i + 1] === undefined) return null;
    i += 2;
  }
  if (tokens[i]?.text === "--" && !tokens[i]!.quoted) {
    i++;
    if (i >= tokens.length) return null;
  }
  const pathspecs = tokens.slice(i).map((t) => t.text);
  if (pathspecs.some((p) => p.startsWith("-"))) return null;
  if (sub === "add" && pathspecs.length === 0) return null;
  return { sub, pathspecs };
}

/** Why a unit-worktree pathspec is not an explicit in-workspace path (null = it is one): a sweep
 *  (`.`, `:/` or any pathspec magic, a glob), absolute, or normalizing outside the workspace. */
function unsafeCommitPathspec(p: string): string | null {
  if (!p) return "empty pathspec";
  if (p.startsWith(":")) return `pathspec magic "${p}"`;
  if (/[*?[]/.test(p)) return `glob pathspec "${p}"`;
  if (path.isAbsolute(p) || p.startsWith("~")) return `absolute pathspec "${p}"`;
  const norm = path.posix.normalize(p);
  if (norm === "." || norm === "./") return `whole-tree pathspec "${p}"`;
  if (norm === ".." || norm.startsWith("../")) return `pathspec "${p}" leaves the workspace`;
  return null;
}

/**
 * DENY-decider (unit-worktree generator runs only): a parsed `git add` / `git commit` naming a
 * Sparra CONTROL file (anything under `.sparra/`, via the shared {@link isSparraControlPath} rule the
 * harness commits use) is refused outright — even beside harmless pathspecs. A commit MESSAGE that
 * mentions `.sparra/` is not a pathspec and does not trip this.
 */
export function denyUnitWorktreeGitControl(toolName: string, input: any): string | null {
  if (toolName !== "Bash") return null;
  const parsed = parseUnitWorktreeGit(String(input?.command ?? ""));
  const hit = parsed?.pathspecs.find((p) => isSparraControlPath(p));
  return hit
    ? `git ${parsed!.sub} blocked: "${hit}" is a Sparra control file (.sparra/) — never committed by a role. Commit your work files only.`
    : null;
}

/**
 * ALLOW-decider (unit-worktree generator runs only — the caller gates it on the run having come
 * through `unitWorktree` AND the workspace being a real linked worktree): auto-approve a plain
 * `git add <paths>` / `git commit -m <msg> [paths]` (see {@link parseUnitWorktreeGit}) whose every
 * pathspec is an explicit relative path inside the workspace. Everything else defers to the
 * permission mode, exactly as before. The repo's git hooks still run: `--no-verify` is never
 * approved — a generator's commit is its own work and meets the repo's commit policy, unlike the
 * harness-authored `hooklessCommit`.
 */
export function allowUnitWorktreeGit(toolName: string, input: any): string | null {
  if (toolName !== "Bash") return null;
  const cmd = String(input?.command ?? "").trim();
  const parsed = parseUnitWorktreeGit(cmd);
  if (!parsed) return null;
  if (parsed.pathspecs.some((p) => unsafeCommitPathspec(p) || isSparraControlPath(p))) return null;
  return `Auto-approved unit-worktree git ${parsed.sub} (explicit paths, repo hooks run): ${cmd.slice(0, 80)}`;
}

/** The `git apply` flags that make it READ-ONLY: report on a patch, never apply it. */
const READ_ONLY_APPLY_FLAGS = new Set(["--numstat", "--stat", "--check"]);

/**
 * ALLOW-decider (unit-worktree generator runs only — composed beside {@link allowUnitWorktreeGit} under
 * the same gate): auto-approve a READ-ONLY `git apply` that inspects a patch file. Closed grammar
 * (default-deny): `git apply`, then one or more flags ALL from `--numstat`/`--stat`/`--check` (each
 * stops git applying the patch), then one or more operands, each an explicit relative in-workspace
 * path (not `/`-absolute, no `..` segment, no glob, not under `.sparra/`). Any global git option
 * (`-C`, `-c`, …), any other flag (`--apply`, `--index`, `-R`, a flag after an operand), quoting or
 * shell syntax → not approved (the permission mode decides, as before).
 */
export function allowUnitWorktreeGitApply(toolName: string, input: any): string | null {
  if (toolName !== "Bash") return null;
  const cmd = String(input?.command ?? "").trim();
  if (!/^[A-Za-z0-9_./@%+,:= -]+$/.test(cmd)) return null; // no quotes, globs, `$`, `;|&<>`, control chars
  const tokens = cmd.split(/ +/);
  if (tokens[0] !== "git" || tokens[1] !== "apply") return null;
  let i = 2;
  while (i < tokens.length && tokens[i]!.startsWith("-")) {
    if (!READ_ONLY_APPLY_FLAGS.has(tokens[i]!)) return null;
    i++;
  }
  const operands = tokens.slice(i);
  if (i === 2 || operands.length === 0) return null;
  for (const op of operands) {
    if (op.startsWith("-") || op.split("/").includes("..") || unsafeCommitPathspec(op) || isSparraControlPath(op)) return null;
  }
  return `Auto-approved read-only unit-worktree git apply (${tokens.slice(2, i).join(" ")}): ${cmd.slice(0, 80)}`;
}
