import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import readline from "node:readline";
import { color, detail } from "../../util/log.ts";
import { extractJson } from "../../util/extract.ts";
import { inlineSkillsBlock } from "../skills.ts";
import { TraceWriter } from "../trace.ts";
import {
  endChildGroup,
  endGroup,
  groupAlive,
  isRegisteredGroup,
  spawnGroup,
  unregisterGroup,
  type ProcGroupDeps,
} from "../../util/procGroup.ts";
import {
  registerBackend,
  type AgentBackend,
  type AgentRequest,
  type AgentResult,
  type BackendCapabilities,
  type LimitHit,
  type SessionEvent,
} from "../backend.ts";

export type AgySpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export type AgySandboxMode = "read-only" | "workspace-write" | "danger-full-access";

const STDERR_CAP = 4096;

/**
 * The Antigravity (`agy`) CLI backend — runs the unmodified `agy` binary in headless
 * `--input-format stream-json --output-format stream-json` mode, using the user's existing `agy`
 * login/subscription (Gemini 4 Neon/Carbon/Hydrogen and any other model `agy models` exposes).
 *
 * Normalized safety intent maps onto `agy`'s native controls:
 *   - `--sandbox` by default (lifted ONLY when `agySandboxMode(req) === "danger-full-access"`,
 *     which the caller gates on an isolated linked worktree — never on `build.branch`);
 *   - `--settings` `permissions.deny`: ALWAYS denies `mcp(*)` so roles cannot inherit ambient MCP
 *     servers or recursively invoke `sparra-run`; denies `write_file(*)` + `edit_file(*)` on every
 *     `readOnly` role (instead of `--mode plan`, which triggers agy's plan-approval workflow);
 *     denies all tools on text-only re-asks (`tools: []`);
 *   - `--mode accept-edits` on writer roles (never `--dangerously-skip-permissions`);
 *   - `--disable-slash-commands` so role prompts never trigger ambient slash commands/skills;
 *   - `--json-schema` for native `outputSchema` → `result.structured_output`;
 *   - `--resume <conversation_id>` for native session resume (reports cumulative session tokens).
 */
export class AgyBackend implements AgentBackend {
  readonly id = "agy";
  readonly capabilities: BackendCapabilities = {
    resume: true,
    streaming: true,
    outputSchema: true, // native: --json-schema → result.structured_output
    mcp: true,
    inProcessMcp: false, // CLI subprocess cannot host in-process createSdkMcpServer
    hooks: false, // Claude SDK JS HookCallbackMatcher hooks do not run in the agy subprocess
    sandbox: true, // native --sandbox + --settings permissions.deny
    skills: false, // SKILL.md bodies are inlined into the input (same as Codex)
    cost: "tokens", // subscription reports tokens, not USD
    // Verified live against `agy --resume`: `usage.total_tokens` is the session's cumulative total,
    // so `src/build/sessionCost.ts` subtracts the prior total to compute this run's own tokens.
    cumulativeUsageOnResume: true,
  };

  private readonly spawnFn: AgySpawnFn;
  private readonly group: ProcGroupDeps & { graceMs?: number };

  /** `group` carries the process-group seams (`kill`, platform, grace) for tests. */
  constructor(spawnFn: AgySpawnFn = spawn, group: ProcGroupDeps & { graceMs?: number } = {}) {
    this.spawnFn = spawnFn;
    this.group = group;
  }

  async runTask(req: AgentRequest): Promise<AgentResult> {
    const sandboxMode = agySandboxMode(req);
    const input = buildAgyInput(req);
    const args = buildAgyArgs(req);
    const header = `# ${req.role}\n\n- backend: \`agy\`\n- model: \`${req.model || "(default)"}\`${req.effort ? ` (effort: ${req.effort})` : ""}\n- cwd: \`${req.cwd}\`\n- sandbox: \`${sandboxMode}\`${req.skills?.length ? `\n- skills: ${req.skills.map((s) => s.name).join(", ")}` : ""}\n${req.resume ? `- resume: \`${req.resume}\`\n` : ""}\n## Input\n\n${input}\n\n---\n`;
    const trace = TraceWriter.for(req.traceDir, req.role, req.traceSeq, header);

    const result: AgentResult = {
      ok: false,
      subtype: "unknown",
      resultText: "",
      sessionId: "",
      costUsd: 0,
      tokens: 0,
      numTurns: 0,
      hitMaxTurns: false,
      hitBudget: false,
      errors: [],
      tracePath: trace.file,
    };

    if (req.abortController?.signal.aborted) {
      result.subtype = "aborted";
      result.errors.push("Aborted before launch");
      emit(req.onEvent, { kind: "result", ok: false, costUsd: 0, subtype: result.subtype });
      return result;
    }

    const echo = req.echoActivity ?? !(req.onAssistantText || req.onEvent);
    let streamedText = "";
    let usage: Record<string, unknown> | undefined;
    let sawResult = false;
    let sawOutput = false;
    let stderrBuf = "";

    try {
      // agy runs as its own process-group leader, so an abort (caller, idle watchdog) or a session
      // end also reaches the shells and test runs it started, not just the CLI.
      const group = this.group;
      const child = spawnGroup(
        this.spawnFn as typeof spawn,
        "agy",
        args,
        { cwd: req.cwd, env: req.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] },
        group
      );

      let aborted = false;
      const onAbort = () => {
        aborted = true;
        endChildGroup(child, group);
      };
      req.abortController?.signal.addEventListener("abort", onAbort, { once: true });
      child.once("exit", () => {
        // A normal end with members left (a backgrounded server, a stray test run): end them too,
        // which also releases the stdout pipe they would otherwise hold open.
        const pgid = child.pid;
        if (!aborted && typeof pgid === "number" && isRegisteredGroup(pgid)) {
          if (groupAlive(pgid, group)) void endGroup(pgid, group);
          else unregisterGroup(pgid);
        }
      });

      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (stderrBuf.length < STDERR_CAP) {
          stderrBuf += String(chunk).slice(0, STDERR_CAP - stderrBuf.length);
        }
      });

      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnErr?: Error }>((resolve) => {
        child.once("error", (err) => resolve({ code: null, signal: null, spawnErr: err }));
        child.once("close", (code, signal) => resolve({ code, signal }));
      });

      // Deliver the prompt as a single NDJSON user event on stdin (avoids OS ARG_MAX limits).
      if (child.stdin) {
        child.stdin.on("error", () => {
          // EPIPE when child exits immediately (e.g. ENOENT / bad flag) — handled by exitPromise.
        });
        child.stdin.write(`${JSON.stringify({ event: "user", message: { content: input } })}\n`);
        child.stdin.end();
      }

      const traceQueue: Promise<void>[] = [];
      if (child.stdout) {
        const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        for await (const line of rl) {
          if (!line.trim()) continue;
          sawOutput = true;
          const ev = parseAgyStreamLine(line);
          if (!ev) continue;
          // The final `result` event carries the whole response: traced IN FULL (a truncated one left
          // reviewer findings as torn JSON). Streamed step/tool events keep the short slice.
          const evJson = JSON.stringify(ev);
          traceQueue.push(trace.write("```json\n" + (ev.event === "result" ? evJson : evJson.slice(0, 1500)) + "\n```\n\n"));

          if (ev.event === "init") {
            const init = asObj(ev.init);
            const convId = asStr(ev.conversation_id) || asStr(init?.conversation_id);
            if (convId) result.sessionId = convId;
            emit(req.onEvent, {
              kind: "init",
              sessionId: result.sessionId,
              model: asStr(init?.model) || req.model,
            });
          } else if (ev.event === "step_update") {
            const step = asObj(ev.step_update);
            if (!step) continue;
            const convId = asStr(step.conversation_id);
            if (convId && !result.sessionId) result.sessionId = convId;

            if (step.step_type === "tool" && step.state === "DONE") {
              const name = asStr(step.tool_name) || asStr(asObj(step.tool_info)?.name) || "tool";
              const summary = agyToolSummary(name, step.tool_info);
              if (echo) detail(`${color.gray("·")} ${color.cyan(name)} ${color.gray(summary)}`);
              emit(req.onEvent, { kind: "tool", name, summary });
            } else if (step.step_type === "agent_response") {
              const delta = asStr(step.text_delta);
              if (delta) {
                streamedText += delta;
                req.onAssistantText?.(delta);
                emit(req.onEvent, { kind: "text", text: delta });
              }
            }
          } else if (ev.event === "result") {
            sawResult = true;
            const res = asObj(ev.result) ?? ev;
            const convId = asStr(res.conversation_id);
            if (convId) result.sessionId = convId;
            const responseText = asStr(res.response);
            if (responseText !== undefined) result.resultText = responseText;
            if (res.structured_output !== undefined) result.structured = res.structured_output;
            const resUsage = asObj(res.usage);
            if (resUsage) usage = resUsage;
            if (typeof res.num_turns === "number") result.numTurns = res.num_turns;
            const status = asStr(res.status);
            const errStr = asStr(res.error);
            if (errStr) result.errors.push(errStr);
            else if (status && status !== "SUCCESS") result.errors.push(`agy exited with status ${status}`);
          }
        }
      }

      await Promise.allSettled(traceQueue);
      const exit = await exitPromise;
      req.abortController?.signal.removeEventListener("abort", onAbort);

      // A spawn `error` before any output: the CLI never started, so the session never ran.
      const spawnRefused = !!exit.spawnErr && !sawOutput && !aborted;
      if (exit.spawnErr) {
        const code = (exit.spawnErr as NodeJS.ErrnoException).code;
        const msg =
          code === "ENOENT"
            ? "agy backend requires the Antigravity CLI (`agy`) on PATH."
            : `Failed to spawn agy: ${exit.spawnErr.message}`;
        result.errors.push(msg);
      } else if (aborted) {
        result.errors.push("agy session aborted");
      } else if (exit.code && exit.code !== 0 && result.errors.length === 0) {
        const detailErr = stderrBuf.trim().slice(0, 400);
        result.errors.push(detailErr ? `agy exited with code ${exit.code}: ${detailErr}` : `agy exited with code ${exit.code}`);
      } else if (!sawResult && !streamedText.trim() && result.errors.length === 0 && stderrBuf.trim()) {
        result.errors.push(stderrBuf.trim().slice(0, 400));
      }

      if (!result.resultText && streamedText) result.resultText = streamedText;
      result.tokens = totalTokens(usage);
      if (result.numTurns === 0 && (sawResult || result.tokens > 0)) result.numTurns = 1;
      result.ok = result.errors.length === 0 && !aborted;

      if (spawnRefused) {
        // Pre-spend refusal: a signal callers stop on — never a limit or an empty completion.
        result.ok = false;
        result.subtype = "error";
        result.sessionNotStarted = { kind: "backend_unavailable", reason: result.errors[0]! };
        await trace.write(`> ${result.errors[0]!}\n\n`);
        emit(req.onEvent, { kind: "result", ok: false, costUsd: 0, subtype: result.subtype });
        return result;
      }
      markEmptyCompletion(result);
      result.subtype = aborted ? "aborted" : result.ok ? "success" : "error";
      if (!result.ok && !result.limitHit) result.limitHit = limitFromErrors(result.errors);
      if (req.outputSchema && result.structured === undefined && result.resultText) {
        result.structured = extractJson(result.resultText) ?? undefined;
      }
      emit(req.onEvent, { kind: "result", ok: result.ok, costUsd: 0, subtype: result.subtype });
    } catch (e) {
      result.ok = false;
      result.subtype = "error";
      result.errors = [...result.errors, (e as Error).message];
      result.limitHit = limitFromErrors(result.errors);
      await trace.write(`> agy run failed: ${(e as Error).message}\n\n`);
      emit(req.onEvent, { kind: "result", ok: false, costUsd: 0, subtype: result.subtype });
    }

    return result;
  }
}

/**
 * Map a normalized request's safety intent onto agy's sandbox decision. Pure + exported for tests.
 * Mirrors `codexSandboxMode`: `readOnly` without `exerciseScratch` is always `"read-only"`;
 * `"danger-full-access"` (lifting `--sandbox`) is accepted only when requested (which the caller
 * gates on an isolated linked worktree).
 */
export function agySandboxMode(req: Pick<AgentRequest, "readOnly" | "sandbox" | "exerciseScratch">): AgySandboxMode {
  if (req.readOnly) {
    if (!req.exerciseScratch) return "read-only";
    return req.sandbox === "danger-full-access" ? "danger-full-access" : "workspace-write";
  }
  return req.sandbox ?? "workspace-write";
}

/**
 * Per-session `--settings` permission deny rules for `agy`.
 *   - Every role denies `mcp(*)` to prevent ambient MCP leaks and recursive `sparra-run` calls.
 *   - `tools: []` (text-only JSON re-ask) denies file reads/writes, commands, and MCP.
 *   - `readOnly` denies `write_file(*)` and `edit_file(*)` (preferred over `--mode plan`, which
 *     triggers agy's interactive plan-approval workflow).
 */
export function buildAgySettings(req: Pick<AgentRequest, "readOnly" | "tools">): {
  permissions: { deny: string[] };
} {
  if (Array.isArray(req.tools) && req.tools.length === 0) {
    return { permissions: { deny: ["write_file(*)", "edit_file(*)", "command(*)", "read_file(*)", "mcp(*)"] } };
  }
  if (req.readOnly) {
    return { permissions: { deny: ["write_file(*)", "edit_file(*)", "mcp(*)"] } };
  }
  return { permissions: { deny: ["mcp(*)"] } };
}

/** Assemble the `agy` CLI argv for a normalized `AgentRequest`. Pure + exported for tests. */
export function buildAgyArgs(req: AgentRequest): string[] {
  const args = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
  ];
  if (req.model) args.push("--model", req.model);
  const effort = mapEffort(req.effort);
  if (effort) args.push("--effort", effort);
  if (!req.readOnly) args.push("--mode", "accept-edits");
  if (agySandboxMode(req) !== "danger-full-access") args.push("--sandbox");
  args.push("--settings", JSON.stringify(buildAgySettings(req)));
  for (const dir of req.additionalDirectories ?? []) {
    args.push("--add-dir", dir);
  }
  if (req.resume) args.push("--resume", req.resume);
  if (req.outputSchema) args.push("--json-schema", JSON.stringify(req.outputSchema));
  return args;
}

/** Fold systemPrompt + inlined skills ahead of prompt (agy CLI has no separate system-prompt flag). */
export function buildAgyInput(req: Pick<AgentRequest, "systemPrompt" | "skills" | "prompt">): string {
  const skillsBlock = req.skills?.length ? inlineSkillsBlock(req.skills) : "";
  return req.systemPrompt ? `${req.systemPrompt}${skillsBlock}\n\n---\n\n${req.prompt}` : `${skillsBlock}${req.prompt}`;
}

export function mapEffort(effort: AgentRequest["effort"]): string | undefined {
  switch (effort) {
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
      return effort;
    default:
      return undefined;
  }
}

export function isEmptyCompletion(r: { ok: boolean; tokens: number; resultText: string }): boolean {
  return r.ok && r.tokens === 0 && !r.resultText.trim();
}

export function markEmptyCompletion(result: AgentResult): void {
  // A session that never started is not an empty completion (and never carries a limit).
  if (result.sessionNotStarted || !isEmptyCompletion(result)) return;
  result.ok = false;
  result.errors.push("agy returned an empty completion (0 tokens, no output) — likely provider unavailability or a usage/session limit.");
  result.limitHit = { kind: "session", raw: result.errors[result.errors.length - 1]! };
  result.emptyCompletion = true;
}

export function isAuthFailure(blob: string): boolean {
  return (
    (/\b401\b/.test(blob) && /unauthorized|unauthenticated/.test(blob)) ||
    /not logged in|unauthenticated|authentication (failed|required)|credentials? (expired|missing|invalid)|please (log in|authenticate)|run `agy/.test(blob)
  );
}

export function limitFromErrors(errors: string[]): LimitHit | undefined {
  const blob = errors.join(" ").toLowerCase();
  if (/rate.?limit|too many requests|\b429\b|resource_exhausted|quota|usage limit|overloaded/.test(blob)) {
    return { kind: /usage limit|quota|resource_exhausted/.test(blob) ? "usage" : "rate", raw: errors.join("; ").slice(0, 300) };
  }
  if (isAuthFailure(blob)) return { kind: "auth", raw: errors.join("; ").slice(0, 300) };
  return undefined;
}

export function parseAgyStreamLine(line: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(line);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function totalTokens(usage: Record<string, unknown> | undefined): number {
  if (!usage) return 0;
  if (typeof usage.total_tokens === "number" && Number.isFinite(usage.total_tokens)) return usage.total_tokens;
  return (
    Number(usage.input_tokens ?? 0) +
    Number(usage.output_tokens ?? 0) +
    Number(usage.thinking_tokens ?? 0)
  );
}

function agyToolSummary(name: string, toolInfo: unknown): string {
  const info = asObj(toolInfo);
  const params = asObj(info?.parameters);
  if (!params) return "";
  if (name === "run_command") return String(params.CommandLine ?? "").slice(0, 80);
  if (typeof params.Path === "string") return params.Path.slice(0, 80);
  if (typeof params.TargetFile === "string") return params.TargetFile.slice(0, 80);
  if (typeof params.Query === "string") return params.Query.slice(0, 80);
  return "";
}

function asObj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function asStr(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function emit(onEvent: ((e: SessionEvent) => void) | undefined, e: SessionEvent): void {
  onEvent?.(e);
}

export const agyBackend = new AgyBackend();
registerBackend(agyBackend);
