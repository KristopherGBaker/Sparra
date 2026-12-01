#!/usr/bin/env node
/**
 * Antigravity (`agy`) PreToolUse / PostToolUse safety hook for `/sparra-loop`.
 *
 * Ports the two safety-critical behaviors from Claude Code's `sparra-loop-guard` and
 * `sparra-loop-discipline` mods (zero external dependencies, Node 20+):
 *   1. Host-side holdout wall: denies reading/editing/searching/shelling `HOLDOUT.md`,
 *      `HOLDOUT.frozen.md`, or evaluator trace dirs (`traces/role-run-evaluator-*`), across both
 *      lexical paths and resolved symlinks, and blocks holdout leakage in MCP tool calls (while
 *      permitting `run_role` with `roleKind: "evaluator"` to pass `holdoutPath` by path).
 *   2. Live-run git guard: always denies `git checkout --ours/--theirs` and switching a linked
 *      worktree to `main`/`master`; while a role-run or `sparra build` is live, denies
 *      work-discarding git (`reset --hard`, file `checkout`, `restore`, `clean -f`, `stash`).
 *
 * Fails closed (`decision: "deny"`) on unexpected PreToolUse errors; fails open (`{}`) on
 * PostToolUse cleanup errors.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN = "sparra-agy-guard";

// ---------------------------------------------------------------- holdout wall

const HOLDOUT_BASENAME = /^holdout(\.frozen)?\.md$/i;
/** A holdout NAME in a command: a whole basename, not a word inside another file's (`sec-b-holdout.md`). */
const HOLDOUT_MENTION = /(^|[^\w.-])holdout(\.frozen)?\.md(?![\w.-])/i;
/** Only a dir under `traces/` counts as an evaluator trace; `verdicts/role-run-evaluator-*.verdict.md` stays readable. */
const EVAL_TRACE = /(^|\/)traces\/role-run-evaluator-[^/\s]*/i;

const HOLDOUT_SPOTS = [
  "HOLDOUT.md",
  ".sparra/HOLDOUT.md",
  ".sparra/frozen/HOLDOUT.frozen.md",
  "frozen/HOLDOUT.frozen.md",
];

export function basenameOf(p) {
  return p.replace(/\/+$/, "").split("/").pop() ?? "";
}

export function isHoldoutName(p) {
  return HOLDOUT_BASENAME.test(basenameOf(p));
}

export function isEvalTracePath(p) {
  return EVAL_TRACE.test(p.split(path.sep).join("/"));
}

/** Resolve symlinks even if trailing path segments do not exist yet. */
export function realpathDeep(absPath) {
  const missing = [];
  let cur = path.resolve(absPath);
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return missing.length ? path.join(real, ...missing.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return absPath;
      missing.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function fileHoldoutReason(rawPath, cwd) {
  if (!rawPath) return undefined;
  const abs = path.resolve(cwd, rawPath);
  const real = realpathDeep(abs);
  if (isHoldoutName(abs) || isHoldoutName(real)) return `${rawPath} is a holdout file`;
  if (isEvalTracePath(abs) || isEvalTracePath(real)) return `${rawPath} is inside an evaluator trace dir`;
  return undefined;
}

export function globMatches(glob, name) {
  const g = glob.replace(/^\*\*\//, "").split("/").pop() ?? glob;
  const braces = g.replace(/\{([^}]*)\}/g, (_, alt) => `(${alt.split(",").join("|")})`);
  const re = braces
    .replace(/[.+^$()|[\]\\]/g, (c) => (c === "(" || c === ")" || c === "|" ? c : `\\${c}`))
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  try {
    return new RegExp(`^${re}$`, "i").test(name);
  } catch {
    return true;
  }
}

export function globPatternReason(pattern) {
  if (!pattern) return undefined;
  if (pattern.split("/").some((seg) => HOLDOUT_BASENAME.test(seg) || HOLDOUT_MENTION.test(seg))) {
    return `the pattern ${pattern} names a holdout file`;
  }
  if (EVAL_TRACE.test(pattern)) {
    return `the pattern ${pattern} reaches into an evaluator trace dir`;
  }
  return undefined;
}

/**
 * Strip the one legitimate holdout mention in a shell command: passing its PATH to Sparra's runner
 * (`sparra role run … --holdout <path>` / `"holdoutPath": …`).
 */
export function stripHoldoutArgs(cmd) {
  return cmd
    .replace(/--holdout(=|\s+)("[^"]*"|'[^']*'|\S+)/g, "--holdout <path>")
    .replace(/"holdoutPath"\s*:\s*"[^"]*"/g, '"holdoutPath":"<path>"');
}

const SWEEP_TOOL = /(^|[;&|(\s])(rg|ag|ack|grep\s+-[a-zA-Z]*[rR][a-zA-Z]*|cat|head|tail|less|more|bat)\b/;
const SWEEP_OPERAND = /(^|\s|=|['"])(\S*\/)?\.sparra(\/frozen)?\/?(\*\S*)?(['"]|\s|$)/;
const FROZEN_OPERAND =
  /(^|\s|=|['"])(\S*\/)?\.sparra\/frozen\/(?!(?:PLAN|CODEBASE_MAP)\.frozen\.md(?:['"]|\s|$))\S/;

const unquote = (c) => c.replace(/\\(.)/g, "$1").replace(/["'`]/g, "");

const pipelines = (c) =>
  c
    .split(/&&|\|\||;|\n/)
    .map((l) => l.split("|").map((s) => s.trim()).filter(Boolean))
    .filter((p) => p.length);

const EXECUTORS =
  /^(?:sh|bash|zsh|dash|ksh|fish|source|eval|exec|xargs|env|sudo|python[\d.]*|node|deno|bun|tsx|ruby|perl|php|lua|osascript|awk|gawk|sed|make|npm|npx)$/;

const commandWords = (c) =>
  c
    .split(/&&|\|\||;|\||\n|\$\(|[(`]/)
    .map((s) => s.trim().replace(/^(?:\w+=\S*\s+)*/, "").split(/\s+/)[0] ?? "")
    .filter(Boolean);

const runsCode = (c) => commandWords(c).some((w) => EXECUTORS.test(w) || w.includes("/"));

const HEREDOC = /(?<!<)<<(?!<)(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][\w.-]*))/g;

export function stripHeredocs(cmd) {
  const lines = cmd.split("\n");
  const docs = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    let j = i + 1;
    for (const op of line.matchAll(HEREDOC)) {
      const delim = op[2] ?? op[3] ?? op[4] ?? "";
      const start = j;
      while (j < lines.length && (op[1] === "-" ? (lines[j] ?? "").replace(/^\t+/, "") : lines[j]) !== delim) j++;
      const before = line.slice(0, op.index).split(/&&|\|\||;|\||\$\(|\(/).pop() ?? "";
      const owner = before.trim().replace(/^(?:\w+=\S*\s+)*/, "").split(/\s+/)[0] ?? "";
      const piped = /(^|[^|])\|(?!\|)/.test(line.slice((op.index ?? 0) + op[0].length));
      const literal = op[2] !== undefined || op[3] !== undefined || op[0].includes("\\");
      const body = lines.slice(start, j).join("\n");
      const file = (owner === "cat" || owner === "tee") && !piped;
      const data = (owner === "git" || owner === "gh" || file) && (literal || !/\$\(|`/.test(body));
      docs.push({ start, end: j, data, file });
      j += 1;
    }
    if (j > i + 1) i = j - 1;
  }
  if (!docs.length) return cmd;
  const inBody = (n) => docs.some((d) => n >= d.start && n < d.end);
  const execs = runsCode(lines.filter((_, n) => !inBody(n)).join("\n"));
  const strip = docs.filter((d) => d.data && !(d.file && execs));
  return lines.filter((_, n) => !strip.some((d) => n >= d.start && n < d.end)).join("\n");
}

function wordEnd(s, i) {
  let q;
  for (; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === q) q = undefined;
      else if (ch === "\\" && q === '"') i++;
    } else if (ch === '"' || ch === "'") q = ch;
    else if (ch === "\\") i++;
    else if (/[\s;&|()]/.test(ch ?? "")) break;
  }
  return i;
}

const inert = (msg) => !/\$\(|`|<\(/.test(msg.replace(/'[^']*'/g, ""));

export function stripCommitMessages(cmd) {
  let out = "";
  let last = 0;
  for (const m of cmd.matchAll(/\bgit\s+(?:-[Cc]\s+\S+\s+)*commit\b/g)) {
    if ((m.index ?? 0) < last) continue;
    let i = (m.index ?? 0) + m[0].length;
    out += cmd.slice(last, i);
    let takeNext = false;
    while (i < cmd.length) {
      const ws = /^[ \t]*/.exec(cmd.slice(i))?.[0] ?? "";
      out += ws;
      i += ws.length;
      if (i >= cmd.length || /[;&|()\n]/.test(cmd[i] ?? "")) break;
      const end = wordEnd(cmd, i);
      const word = cmd.slice(i, end);
      const attached = /^(-[a-zA-Z]*m|--message=)(.+)$/s.exec(word);
      if (takeNext) out += inert(word) ? "<msg>" : word;
      else if (attached?.[1] && attached[2] && /^-[a-zA-Z]*m$|^--message=$/.test(attached[1])) {
        out += inert(attached[2]) ? `${attached[1]}<msg>` : word;
      } else {
        out += word;
      }
      takeNext = !takeNext && /^(-[a-zA-Z]*m|--message)$/.test(word);
      i = end;
    }
    last = i;
  }
  return out + cmd.slice(last);
}

function sweepsSparra(c) {
  const hit = (s) => SWEEP_OPERAND.test(s) || FROZEN_OPERAND.test(s);
  return pipelines(c).some((p) =>
    p.some((s, i) => hit(s) && (SWEEP_TOOL.test(s) || p.slice(i + 1).some((n) => /^xargs\b/.test(n))))
  );
}

export function bashHoldoutReason(cmd) {
  const c = unquote(stripCommitMessages(stripHeredocs(stripHoldoutArgs(cmd))));
  if (HOLDOUT_MENTION.test(c)) return "the command names a holdout file";
  if (sweepsSparra(c)) {
    return "the command sweeps `.sparra/` or `.sparra/frozen/` whole (or reads a file under `.sparra/frozen/`), which holds the holdout — target a subdir such as `.sparra/verdicts/`";
  }
  if (/traces\/role-run-evaluator-/i.test(c)) return "the command touches an evaluator trace dir";
  return undefined;
}

// ---------------------------------------------------------------- MCP inspection

/**
 * Normalize agy's two MCP tool invocation forms:
 *   1. Lazy:  toolName === "call_mcp_tool", args = { ServerName, ToolName, Arguments }
 *   2. Eager: toolName === "mcp_<server>_<tool>", args = { ...toolArgs }
 */
export function extractMcpTool(toolName, args) {
  const a = args && typeof args === "object" ? args : {};
  if (toolName === "call_mcp_tool") {
    return {
      serverName: typeof a.ServerName === "string" ? a.ServerName : "",
      mcpToolName: typeof a.ToolName === "string" ? a.ToolName : "",
      mcpArgs: a.Arguments && typeof a.Arguments === "object" ? a.Arguments : {},
    };
  }
  if (typeof toolName === "string" && toolName.startsWith("mcp_")) {
    const rest = toolName.slice(4);
    const known = /^(.+)_(run_role|remove_unit_worktree)$/.exec(rest);
    if (known) {
      return { serverName: known[1], mcpToolName: known[2], mcpArgs: a };
    }
    const idx = rest.lastIndexOf("_");
    return {
      serverName: idx > 0 ? rest.slice(0, idx) : rest,
      mcpToolName: idx > 0 ? rest.slice(idx + 1) : "",
      mcpArgs: a,
    };
  }
  return undefined;
}

export function isSparraRunRole(mcp) {
  if (!mcp || mcp.mcpToolName !== "run_role") return false;
  return mcp.serverName === "sparra-run" || mcp.serverName.endsWith("_sparra-run");
}

function collectStrings(value, out = []) {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectStrings(v, out);
  }
  return out;
}

function mcpHoldoutReason(mcp, cwd) {
  if (isSparraRunRole(mcp)) {
    const a = mcp.mcpArgs;
    if (typeof a.holdoutPath === "string" && a.holdoutPath.trim() && a.roleKind !== "evaluator") {
      return `holdoutPath is evaluator-only (roleKind=${String(a.roleKind ?? "unset")})`;
    }
    const pathArgs = [
      a.briefPath,
      a.contractPath,
      a.reportPath,
      a.workspace,
      a.out,
      ...(Array.isArray(a.priorCritiquePaths) ? a.priorCritiquePaths : []),
      ...(Array.isArray(a.priorBlockingPaths) ? a.priorBlockingPaths : []),
    ];
    for (const p of pathArgs) {
      if (typeof p !== "string" || !p.trim()) continue;
      const why = fileHoldoutReason(p, cwd);
      if (why) return `run_role non-holdout path argument ${why}`;
    }
    return undefined;
  }

  for (const s of collectStrings(mcp.mcpArgs)) {
    if (HOLDOUT_MENTION.test(s)) return `MCP tool ${mcp.serverName}/${mcp.mcpToolName} arguments reference a holdout file`;
    if (EVAL_TRACE.test(s)) return `MCP tool ${mcp.serverName}/${mcp.mcpToolName} arguments reference an evaluator trace dir`;
  }
  return undefined;
}

// ---------------------------------------------------------------- git guard

const segments = (cmd) =>
  cmd
    .split(/&&|\|\||;|\||\n/)
    .map((s) => s.trim())
    .filter(Boolean);

const gitArgs = (seg) => {
  const m = /^(?:\w+=\S*\s+)*git\s+(?:-C\s+\S+\s+)?(.*)$/.exec(seg);
  return m?.[1]?.split(/\s+/).filter(Boolean);
};

/**
 * Port of `mods/sparra-loop-discipline/hooks/register.ts#judgeGit`.
 * @param {string} cmd
 * @param {boolean} live
 * @param {boolean} inWorktree
 */
export function judgeGit(cmd, live, inWorktree) {
  let cdWorktree = inWorktree;
  for (const seg of segments(cmd)) {
    const cd = /^cd\s+(\S+)/.exec(seg);
    if (cd?.[1]) cdWorktree = cdWorktree || /worktrees?\//.test(cd[1]);
    const a = gitArgs(seg);
    if (!a || !a.length) continue;
    const [sub, ...rest] = a;
    const has = (f) => rest.includes(f);

    if (sub === "checkout" && (has("--ours") || has("--theirs"))) {
      return {
        kind: "deny",
        why: "`git checkout --ours/--theirs` discards the auto-merged regions of a conflicted file — resolve the hunks by hand",
      };
    }
    if (
      (sub === "checkout" || sub === "switch") &&
      cdWorktree &&
      /^(main|master)$/.test(rest.filter((r) => !r.startsWith("-"))[0] ?? "")
    ) {
      return {
        kind: "deny",
        why: "switching a worktree to main — merge from the MAIN checkout, never `git checkout main && merge` inside a worktree",
      };
    }

    if (!live) continue;
    const discard =
      (sub === "reset" && has("--hard")) ||
      (sub === "checkout" &&
        !has("-b") &&
        !has("-B") &&
        (has("--") || has(".") || rest.some((r) => !r.startsWith("-") && /\.[a-z]{1,5}$/i.test(r)))) ||
      (sub === "restore" && !has("--staged")) ||
      (sub === "clean" && rest.some((r) => /^-\w*f/.test(r))) ||
      (sub === "stash" && !/^(list|show|apply)$/.test(rest[0] ?? ""));
    if (discard) {
      return {
        kind: "deny",
        why: `\`git ${a.slice(0, 3).join(" ")}\` can discard uncommitted work while a Sparra run is live — commit the generator's work first, or wait for the run to settle`,
      };
    }
  }
  return { kind: "ok" };
}

export function inLinkedWorktree(cwd) {
  try {
    return fs.lstatSync(path.join(cwd, ".git")).isFile();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- live-run tracking

const STATE_LIVE_WINDOW_MS = 2 * 60 * 1000;
const MARKER_STALE_MS = 30 * 60 * 1000;
const CLI_ROLE_RE = /\bsparra(?:\.mjs)?\b(?:\s+--\s+)?\s+(?:role\s+run|eval)\b/;

export function liveMarkerDir(root, baseTmpDir = os.tmpdir()) {
  const hash = crypto.createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16);
  return path.join(baseTmpDir, "sparra-agy-live", hash);
}

function safeCallId(id) {
  return String(id || "unknown").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
}

export function markLiveRunStart(root, callId, { baseTmpDir = os.tmpdir(), now = Date.now() } = {}) {
  try {
    const dir = liveMarkerDir(root, baseTmpDir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, `${safeCallId(callId)}.json`), JSON.stringify({ startedAt: now }));
  } catch {
    // best-effort marker
  }
}

export function markLiveRunEnd(root, callId, { baseTmpDir = os.tmpdir() } = {}) {
  try {
    fs.rmSync(path.join(liveMarkerDir(root, baseTmpDir), `${safeCallId(callId)}.json`), { force: true });
  } catch {
    // best-effort cleanup
  }
}

export function liveRunReason(root, { baseTmpDir = os.tmpdir(), now = Date.now() } = {}) {
  try {
    const dir = liveMarkerDir(root, baseTmpDir);
    if (fs.existsSync(dir)) {
      let active = 0;
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith(".json")) continue;
        const p = path.join(dir, name);
        try {
          const st = fs.statSync(p);
          if (now - st.mtimeMs > MARKER_STALE_MS) {
            fs.rmSync(p, { force: true });
          } else {
            active += 1;
          }
        } catch {
          // ignore concurrent removal
        }
      }
      if (active > 0) return `${active} sparra role-run(s) in flight`;
    }
  } catch {
    // ignore
  }
  try {
    const statePath = path.join(root, ".sparra", "state.json");
    if (fs.existsSync(statePath)) {
      const st = fs.lstatSync(statePath);
      if (now - st.mtimeMs < STATE_LIVE_WINDOW_MS) {
        return "sparra build state.json was written in the last 2 minutes";
      }
    }
  } catch {
    // ignore
  }
  return undefined;
}

// ---------------------------------------------------------------- dispatch

const FILE_READ_OR_EDIT_TOOLS = new Set([
  "read_file",
  "view_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
]);
const FILE_WRITE_TOOLS = new Set(["write_file", "write_to_file"]);
const SEARCH_TOOLS = new Set(["grep_search", "find_by_name", "list_dir", "Grep", "Glob"]);

function deny(why) {
  return {
    decision: "deny",
    reason: `${PLUGIN}: holdout wall — ${why}. Pass only the holdout PATH to the evaluator and consume the redacted verdict (verdictPath).`,
  };
}

function denyGit(why, live) {
  return {
    decision: "deny",
    reason: `${PLUGIN}: ${why}.${live ? ` (live: ${live})` : ""}`,
  };
}

function firstString(obj, keys) {
  for (const k of keys) {
    if (typeof obj[k] === "string" && obj[k].length > 0) return obj[k];
  }
  return undefined;
}

function dirHasHoldout(dir) {
  return HOLDOUT_SPOTS.some((spot) => {
    try {
      return fs.existsSync(path.join(dir, spot));
    } catch {
      return false;
    }
  });
}

export function evaluatePreToolUse(input, opts = {}) {
  const toolName = input?.toolCall?.name ?? "";
  const callId = input?.toolCall?.id ?? "";
  const args = input?.toolCall?.args && typeof input.toolCall.args === "object" ? input.toolCall.args : {};
  const cwd = input?.cwd || input?.workspacePaths?.[0] || process.cwd();
  const root = input?.workspacePaths?.[0] || cwd;
  const baseTmpDir = opts.baseTmpDir ?? os.tmpdir();
  const now = opts.now ?? Date.now();

  // 1. File reads / edits
  if (FILE_READ_OR_EDIT_TOOLS.has(toolName)) {
    const rawPath = firstString(args, ["Path", "AbsolutePath", "TargetFile", "file_path"]);
    const why = fileHoldoutReason(rawPath, cwd);
    if (why) return deny(why);
    return { decision: "allow" };
  }

  // 2. File writes: authoring HOLDOUT.md is allowed, writing into evaluator traces is denied
  if (FILE_WRITE_TOOLS.has(toolName)) {
    const rawPath = firstString(args, ["Path", "TargetFile", "file_path"]);
    if (rawPath) {
      const abs = path.resolve(cwd, rawPath);
      const real = realpathDeep(abs);
      if (isEvalTracePath(abs) || isEvalTracePath(real)) {
        return deny(`${rawPath} is inside an evaluator trace dir`);
      }
    }
    return { decision: "allow" };
  }

  // 3. Search / listing tools
  if (SEARCH_TOOLS.has(toolName)) {
    const rawRoot = firstString(args, ["SearchPath", "SearchDirectory", "DirectoryPath", "path"]) ?? ".";
    const direct = fileHoldoutReason(rawRoot, cwd);
    if (direct) return deny(direct);

    const pattern = firstString(args, ["Pattern", "pattern", "glob"]);
    if (pattern) {
      const patWhy = globPatternReason(pattern);
      if (patWhy) return deny(patWhy);
      if (
        (toolName === "grep_search" || toolName === "Grep") &&
        dirHasHoldout(path.resolve(cwd, rawRoot)) &&
        (globMatches(pattern, "HOLDOUT.md") || globMatches(pattern, "HOLDOUT.frozen.md"))
      ) {
        return deny(`search glob ${pattern} under ${rawRoot} would read a holdout file`);
      }
    }
    if (Array.isArray(args.Includes)) {
      const rootHasHoldout = dirHasHoldout(path.resolve(cwd, rawRoot));
      for (const inc of args.Includes) {
        if (typeof inc !== "string") continue;
        const patWhy = globPatternReason(inc);
        if (patWhy) return deny(patWhy);
        if (rootHasHoldout && (globMatches(inc, "HOLDOUT.md") || globMatches(inc, "HOLDOUT.frozen.md"))) {
          return deny(`search include ${inc} under ${rawRoot} would read a holdout file`);
        }
      }
    }
    if (toolName === "grep_search" || toolName === "Grep") {
      const absRoot = path.resolve(cwd, rawRoot);
      const norm = absRoot.split(path.sep).join("/");
      if (/\/\.sparra(\/frozen)?\/?$/.test(norm)) {
        return deny(`searching ${rawRoot} sweeps a holdout-bearing directory — target a subdir such as .sparra/verdicts/`);
      }
    }
    return { decision: "allow" };
  }

  // 4. MCP tools (lazy call_mcp_tool or eager mcp_*)
  const mcp = extractMcpTool(toolName, args);
  if (mcp) {
    const why = mcpHoldoutReason(mcp, cwd);
    if (why) return deny(why);
    if (isSparraRunRole(mcp)) {
      markLiveRunStart(root, callId, { baseTmpDir, now });
    }
    return { decision: "allow" };
  }

  // 5. Shell commands: holdout wall + live-run git guard
  if (toolName === "run_command") {
    const cmd = firstString(args, ["CommandLine", "command"]) ?? "";
    const holdoutWhy = bashHoldoutReason(cmd);
    if (holdoutWhy) return deny(`${holdoutWhy} (best-effort shell check)`);

    if (/\bgit\b/.test(cmd)) {
      const live = liveRunReason(root, { baseTmpDir, now });
      const verdict = judgeGit(cmd, live !== undefined, inLinkedWorktree(cwd));
      if (verdict.kind === "deny") return denyGit(verdict.why, live);
    }

    if (CLI_ROLE_RE.test(cmd)) {
      markLiveRunStart(root, callId, { baseTmpDir, now });
    }
    return { decision: "allow" };
  }

  return { decision: "allow" };
}

export function evaluatePostToolUse(input, opts = {}) {
  const toolName = input?.toolCall?.name ?? "";
  const callId = input?.toolCall?.id ?? "";
  const cwd = input?.cwd || input?.workspacePaths?.[0] || process.cwd();
  const root = input?.workspacePaths?.[0] || cwd;
  const baseTmpDir = opts.baseTmpDir ?? os.tmpdir();

  if (toolName === "run_command" || toolName === "call_mcp_tool" || toolName.startsWith("mcp_")) {
    markLiveRunEnd(root, callId, { baseTmpDir });
  }
  return {};
}

async function runCli() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  let input;
  try {
    input = JSON.parse(raw);
  } catch (err) {
    process.stdout.write(
      JSON.stringify({ decision: "deny", reason: `${PLUGIN}: invalid hook payload (${err.message})` })
    );
    return;
  }

  if (input.hookEventName === "PostToolUse") {
    try {
      process.stdout.write(JSON.stringify(evaluatePostToolUse(input)));
    } catch {
      process.stdout.write("{}");
    }
    return;
  }

  try {
    process.stdout.write(JSON.stringify(evaluatePreToolUse(input)));
  } catch (err) {
    process.stdout.write(
      JSON.stringify({ decision: "deny", reason: `${PLUGIN}: guard failed (${err.message})` })
    );
  }
}

const isEntry = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  void runCli();
}
