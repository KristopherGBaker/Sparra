import { spawn } from "node:child_process";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type {
  JsonSchemaOutputFormat,
  Options,
  PermissionMode,
  SDKMessage,
  SpawnedProcess,
  SpawnOptions as SdkSpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import {
  endChildGroup,
  endGroup,
  groupAlive,
  isRegisteredGroup,
  signalGroup,
  spawnGroup,
  unregisterGroup,
  type ProcGroupDeps,
} from "../../util/procGroup.ts";
import { color, detail } from "../../util/log.ts";
import { extractJson } from "../../util/extract.ts";
import { TraceWriter } from "../trace.ts";
import { denialTarget, readOnlyHooks, scopedWriterHooks } from "../hooks.ts";
import { buildSkillPlugin } from "../skills.ts";
import {
  registerBackend,
  type AgentBackend,
  type AgentRequest,
  type AgentResult,
  type BackendCapabilities,
  type LimitHit,
  type PermissionDenied,
  PERMISSION_DENIED_INPUT_LEN,
} from "../backend.ts";

/**
 * The Claude Agent SDK backend. This is the original `runSession` implementation,
 * now behind the AgentBackend seam. Behavior is unchanged for callers that pass the
 * Claude-specific fields (permissionMode/hooks/mcpServers/etc.); it ALSO honors the
 * backend-agnostic intent (writeScope/readOnly/outputSchema) so the same calling
 * convention the Codex backend uses works here (`outputSchema` → native `outputFormat`).
 */
class ClaudeBackend implements AgentBackend {
  readonly id = "claude";
  readonly capabilities: BackendCapabilities = {
    resume: true,
    streaming: true,
    outputSchema: true, // native: Options.outputFormat json_schema → the result's structured_output
    mcp: true,
    inProcessMcp: true, // hosts in-process createSdkMcpServer via Options.mcpServers (the exerciser)
    hooks: true,
    sandbox: false,
    skills: true, // native: declared skills load via plugins + skills, settingSources stays []
    cost: "usd",
    // sdk.d.ts `total_cost_usd`/`modelUsage`: a resumed session "continues from the total its
    // transcript saved, so the first result already carries the earlier turns".
    cumulativeUsageOnResume: true,
  };

  async runTask(req: AgentRequest): Promise<AgentResult> {
    // Resolve safety: prefer caller-supplied native settings; else derive from intent.
    const permissionMode: PermissionMode =
      req.permissionMode ?? (req.readOnly ? "plan" : req.writeScope?.length ? "acceptEdits" : "default");
    let hooks = req.hooks;
    if (!hooks) {
      const deny = req.denyBashContains ?? [];
      if (req.readOnly) hooks = readOnlyHooks(deny);
      else if (req.writeScope?.length) hooks = scopedWriterHooks(req.writeScope, deny);
    }

    const header = `# ${req.role}\n\n- backend: \`claude\`\n- model: \`${req.model}\`${req.effort ? ` (effort: ${req.effort})` : ""}\n- cwd: \`${req.cwd}\`\n- permissionMode: \`${permissionMode}\`\n${req.resume ? `- resume: \`${req.resume}\`${req.forkSession ? " (forked)" : ""}\n` : ""}\n## Task\n\n${req.prompt}\n\n---\n`;
    const trace = TraceWriter.for(req.traceDir, req.role, req.traceSeq, header);

    const options: Options = {
      systemPrompt: req.systemPrompt,
      model: req.model,
      cwd: req.cwd,
      permissionMode,
      settingSources: [], // isolate from ambient user/project settings; FS state is explicit
      strictMcpConfig: true, // only Sparra's own MCP (the exerciser); ignore ambient/config MCP.
      // NB: settingSources:[]+strictMcpConfig still don't suppress auto-fetched claude.ai cloud
      // connectors (Drive/Gmail/Calendar), so the PreToolUse deny-hook (denyAmbientMcp) is the
      // authoritative block — it rejects any mcp__* call that isn't mcp__exercise__*.
    };
    if (req.effort) options.effort = req.effort;
    if (req.additionalDirectories) options.additionalDirectories = req.additionalDirectories;
    if (req.tools) options.tools = req.tools;
    if (req.allowedTools) options.allowedTools = req.allowedTools;
    if (req.disallowedTools) options.disallowedTools = req.disallowedTools;
    if (req.env) options.env = req.env;
    if (req.canUseTool) options.canUseTool = req.canUseTool;
    if (hooks) options.hooks = hooks;
    if (req.mcpServers) options.mcpServers = req.mcpServers;
    if (req.resume) options.resume = req.resume;
    if (req.forkSession) options.forkSession = req.forkSession;
    if (req.maxTurns) options.maxTurns = req.maxTurns;
    if (req.maxBudgetUsd && req.maxBudgetUsd > 0) options.maxBudgetUsd = req.maxBudgetUsd;
    if (req.abortController) options.abortController = req.abortController;
    // Native structured output (sdk.d.ts `Options.outputFormat: OutputFormat` = `JsonSchemaOutputFormat`):
    // the SDK validates the reply against the schema and returns it as the result's `structured_output`.
    if (req.outputSchema) options.outputFormat = { type: "json_schema", schema: req.outputSchema } satisfies JsonSchemaOutputFormat;

    // Declared skills load as a throwaway local plugin so settingSources can stay [] (no
    // ambient leak): only these skills become discoverable, then enabled by name.
    let skillPlugin: ReturnType<typeof buildSkillPlugin> | undefined;
    if (req.skills?.length) {
      skillPlugin = buildSkillPlugin(req.skills);
      options.plugins = [{ type: "local", path: skillPlugin.path }];
      options.skills = skillPlugin.names;
    }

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

    // Console echo is suppressed when a front-end consumes events/text instead.
    const echo = req.echoActivity ?? !(req.onAssistantText || req.onEvent);

    // The CLI runs as its own process-group leader so a session end / abort also ends the shells
    // and builds it started (see `groupSpawnClaudeCode`).
    const spawner = groupSpawnClaudeCode();
    options.spawnClaudeCodeProcess = spawner.spawn;

    try {
      // Delegate the per-message consumption to the testable seam below; it tolerates the
      // SDK's trailing exit-throw once a terminal `result` has been observed (see consumeQuery).
      await consumeQuery(withStderrTail(query({ prompt: req.prompt, options }), spawner.stderrTail), { result, trace, req, echo });
    } finally {
      skillPlugin?.cleanup();
    }

    // Fallback only: a success result without `structured_output` (e.g. an older CLI) still yields
    // `structured` when its text carries the JSON.
    if (req.outputSchema && result.ok && result.structured === undefined) {
      result.structured = extractJson(result.resultText) ?? undefined;
    }

    return result;
  }
}

/** How much of the CLI's stderr the group spawner keeps (the SDK's own local spawn keeps a tail too). */
const STDERR_TAIL_CAP = 4_000;

/**
 * The Claude Code CLI spawned as a process-group leader, for `Options.spawnClaudeCodeProcess`.
 *
 * Why: the SDK's own local spawn ends only the CLI, so a `swift test` or `npm test` the model started
 * outlived an aborted or idle-stopped session. Checked against the installed SDK (`sdk.d.ts`
 * `SpawnedProcess`/`SpawnOptions`, and `ProcessTransport.spawnLocalProcess` in `sdk.mjs`):
 *   - the default spawn is `spawn(command, args, {cwd, env, signal, stdio: pipe×3, windowsHide})`;
 *     this one is the same plus `detached` (POSIX), via `src/util/procGroup.ts`;
 *   - `options.signal` is the SDK's FORWARDED abort: it fires only after the graceful path (stdin
 *     EOF, ~2 s grace) has run, so ending the group on it keeps the CLI's clean shutdown. It is not
 *     handed to `spawn()` (that would kill the CLI alone);
 *   - the SDK reads stderr only from its own local spawn and appends that tail to its exit errors
 *     (`getProcessExitError`), which the auth classifier reads — so stderr is drained here, its tail
 *     kept, and {@link withStderrTail} puts it back on a pre-result error.
 * Exit (normal or not) ends any members the CLI left behind. `kill(sig)` from the SDK signals the
 * whole group. Commands that start their own session (setsid) escape the group: see docs/backends.md.
 */
export function groupSpawnClaudeCode(deps: { spawnFn?: typeof spawn; group?: ProcGroupDeps & { graceMs?: number } } = {}): {
  spawn: (o: SdkSpawnOptions) => SpawnedProcess;
  stderrTail: () => string;
} {
  const group = deps.group ?? {};
  let tail = "";
  const spawnCli = (o: SdkSpawnOptions): SpawnedProcess => {
    const child = spawnGroup(
      deps.spawnFn ?? spawn,
      o.command,
      o.args,
      { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      group
    );
    const pgid = isRegisteredGroup(child.pid) ? child.pid : undefined;
    let groupKilled = false;
    child.stderr?.on("data", (d: Buffer | string) => {
      tail = (tail + String(d)).slice(-STDERR_TAIL_CAP);
    });
    child.stderr?.on("error", () => {});
    const end = () => {
      groupKilled = true;
      endChildGroup(child, group);
    };
    if (o.signal?.aborted) end();
    else o.signal?.addEventListener("abort", end, { once: true });
    child.once("exit", () => {
      o.signal?.removeEventListener("abort", end);
      if (pgid === undefined) return;
      if (groupAlive(pgid, group)) void endGroup(pgid, group);
      else unregisterGroup(pgid);
    });
    return {
      stdin: child.stdin!,
      stdout: child.stdout!,
      get killed() {
        return child.killed || groupKilled;
      },
      get exitCode() {
        return child.exitCode;
      },
      get signalCode() {
        return child.signalCode;
      },
      kill(signal: NodeJS.Signals): boolean {
        if (pgid !== undefined && signalGroup(pgid, signal, group)) {
          groupKilled = true;
          return true;
        }
        return child.kill(signal);
      },
      on: (event: "exit" | "error", listener: (...args: any[]) => void) => void child.on(event, listener),
      once: (event: "exit" | "error", listener: (...args: any[]) => void) => void child.once(event, listener),
      off: (event: "exit" | "error", listener: (...args: any[]) => void) => void child.off(event, listener),
    } as SpawnedProcess;
  };
  return { spawn: spawnCli, stderrTail: () => tail };
}

/** Pass the SDK stream through; a throw that carries no stderr tail gets the captured one appended,
 *  matching the message the SDK's own local spawn would have produced. */
export async function* withStderrTail(stream: AsyncIterable<SDKMessage>, tail: () => string): AsyncGenerator<SDKMessage> {
  try {
    yield* stream;
  } catch (err) {
    const t = tail().trim();
    if (t && err instanceof Error && !err.message.includes(t)) err.message = `${err.message}\n${t}`;
    throw err;
  }
}

/** Inputs the message-consumption loop needs that aren't on the stream itself. */
interface ConsumeCtx {
  /** Pre-built result object; mutated in place as messages arrive and returned. */
  result: AgentResult;
  trace: TraceWriter;
  req: AgentRequest;
  /** Whether to echo tool activity to the console. */
  echo: boolean;
}

/**
 * Consume the Agent SDK's `query()` async iterator into an `AgentResult`. Extracted from
 * `runTask` as the testable seam (fed a hand-rolled `AsyncIterable<SDKMessage>` in tests).
 *
 * Observed SDK ordering — the fix rests on this, re-validate if `@anthropic-ai/claude-agent-sdk`
 * changes: on an error result `query()` yields the terminal `result` message FIRST (subtype
 * `error_max_turns` / `error_max_budget_usd`, `is_error:true`), THEN — because the CLI process
 * exits non-zero — the iterator THROWS a trailing `Error("Claude Code returned an error result:
 * <text>")` on the next pull. So once we've consumed a terminal `result` we RETURN the populated,
 * resumable result and swallow that trailing throw rather than rejecting (which would lose the
 * `sessionId`/`hitMaxTurns` the interactive resume path needs). The swallow is gated on an EXPLICIT
 * `gotResult` flag — NOT on `sessionId`/init (which is set before any result), so a genuine
 * pre-result failure (spawn/abort) still propagates.
 */
export async function consumeQuery(
  stream: AsyncIterable<SDKMessage>,
  { result, trace, req, echo }: ConsumeCtx,
): Promise<AgentResult> {
  // The SDK emits `rate_limit_event` (plan limits) and retries transient errors itself.
  // Record the latest REJECTED limit; only promote it to result.limitHit if the run
  // ultimately fails (so we don't flag a limit the SDK recovered from).
  let pendingLimit: LimitHit | undefined;
  // The same rejected limit, but CLEARED by anything showing the SDK recovered (a later assistant
  // turn, a later non-rejected rate_limit_event). Still set when a `success` result arrives ⇒ the
  // session was stopped by the limit and the "success" is the limit notice, not finished work.
  let unrecoveredLimit: LimitHit | undefined;
  // Set true ONLY when a terminal `result` message is processed — gates the trailing-throw swallow.
  let gotResult = false;

  try {
    for await (const msg of stream) {
      await trace.record(msg as SDKMessage);

      if (msg.type === "rate_limit_event") {
        const info = (msg as any).rate_limit_info ?? {};
        if (info.status === "rejected" || info.overageStatus === "rejected") {
          pendingLimit = limitFromRateInfo(info);
        }
        // Only a rejected STATUS stops the session. `overageStatus: "rejected"` with `status:
        // "allowed"` is routine (the plan simply has no overage) and must not turn a finished
        // "success" into a limit stop; it still feeds `pendingLimit` for a run that later fails.
        unrecoveredLimit = info.status === "rejected" ? pendingLimit : undefined;
      } else if (msg.type === "system" && (msg as any).subtype === "model_refusal_no_fallback") {
        result.refused = true;
      } else if (msg.type === "system" && (msg as any).subtype === "init") {
        result.sessionId = (msg as any).session_id;
        req.onEvent?.({ kind: "init", sessionId: result.sessionId, model: (msg as any).model });
      } else if (msg.type === "assistant") {
        unrecoveredLimit = undefined; // the model took another turn after the rejection
        const content = (msg as any).message?.content ?? [];
        for (const block of content) {
          if (block.type === "text" && block.text) {
            if (req.onAssistantText) req.onAssistantText(block.text);
            req.onEvent?.({ kind: "text", text: block.text });
          } else if (block.type === "tool_use") {
            if (echo) detail(`${color.gray("·")} ${color.cyan(block.name)} ${summarizeToolInput(block.name, block.input)}`);
            req.onEvent?.({ kind: "tool", name: block.name, summary: summarizeToolInput(block.name, block.input).replace(/\x1b\[[0-9;]*m/g, "") });
          }
        }
      } else if (msg.type === "result") {
        gotResult = true;
        const m = msg as any;
        result.subtype = m.subtype;
        result.sessionId = m.session_id ?? result.sessionId;
        result.costUsd = Number(m.total_cost_usd ?? 0);
        result.tokens = totalTokens(m.modelUsage);
        result.numTurns = Number(m.num_turns ?? 0);
        if (typeof m.terminal_reason === "string") result.terminalReason = m.terminal_reason;
        if (typeof m.stop_reason === "string") result.stopReason = m.stop_reason;
        if (m.stop_reason === "refusal") result.refused = true;
        if (Array.isArray(m.permission_denials)) {
          result.permissionDenials = m.permission_denials.length;
          const named = namePermissionDenials(m.permission_denials);
          if (named.length) {
            result.permissionDenied = named;
            result.permissionDeniedFull = namePermissionDenials(m.permission_denials, PERMISSION_DENIED_FULL_LEN);
          }
        }
        if (m.subtype === "success") {
          result.ok = true;
          result.resultText = m.result ?? "";
          // A "success" that was really a usage/rate stop (fl-signals T4): an is_error success,
          // an unrecovered rejected rate_limit_event, or a result that IS a known limit notice.
          // Classified here so the limit reaches the caller's fallback / wait-retry as limitHit.
          const text = String(m.result ?? "");
          const completedLimit = m.is_error === true
            ? pendingLimit ?? limitFromResultText(text) ?? limitFromErrors([text], m.api_error_status)
            : unrecoveredLimit ?? limitFromResultText(text);
          if (m.is_error === true || completedLimit) {
            result.ok = false;
            result.limitHit = completedLimit;
            result.errors = [text.trim() || (completedLimit ? `provider ${completedLimit.kind} limit (${completedLimit.raw ?? "rate_limit_event"})` : "result is_error")];
          }
          // Native structured output (`SDKResultSuccess.structured_output`, set under
          // `outputFormat`). A json_schema turn can end on the output tool with no trailing text,
          // so the validated object also stands in as the result text for text-reading callers.
          if (m.structured_output !== undefined && m.structured_output !== null) {
            result.structured = m.structured_output;
            if (!result.resultText.trim()) result.resultText = JSON.stringify(m.structured_output);
          }
          // A session can yield several `success` results: a background shell finishing after the
          // report opens another short turn, whose one-line reply would otherwise be all that
          // survives. `resultText` stays the LAST (verdict/critique/structured meaning unchanged);
          // the full ordered list lets a writer's caller keep its real report.
          if (result.resultText.trim()) (result.resultTexts ??= []).push(result.resultText);
        } else if (m.subtype === "error_max_structured_output_retries") {
          // The model never produced schema-valid output within the SDK's retries. A behavioral
          // failure of THIS request — not a usage/rate/auth limit, so no limitHit (a limit would
          // make the caller wait and retry, or fall back, as if the provider were the problem).
          result.errors = [
            "Claude could not produce structured output matching the requested JSON schema (error_max_structured_output_retries).",
            ...(Array.isArray(m.errors) ? m.errors : []),
          ];
        } else {
          result.errors = m.errors ?? [m.subtype];
          result.hitMaxTurns = m.subtype === "error_max_turns";
          result.hitBudget = m.subtype === "error_max_budget_usd";
          // A real provider limit (vs. our own maxTurns/maxBudget caps): prefer the
          // structured rate_limit_event, else sniff the error strings.
          if (!result.hitMaxTurns && !result.hitBudget) {
            result.limitHit = pendingLimit ?? limitFromErrors(result.errors, m.api_error_status);
          }
        }
        // Emitted AFTER classification so a progress consumer sees the final ok.
        req.onEvent?.({ kind: "result", ok: result.ok, costUsd: result.costUsd, subtype: m.subtype });
      }
    }
  } catch (err) {
    // Trailing exit-throw after a terminal result (see the ordering note above): the populated
    // result is the real, resumable outcome — return it rather than reject. If NO terminal result
    // was consumed (genuine pre-result failure: spawn error, abort, etc.) inspect the error first.
    if (!gotResult) {
      // Auth/transport failure before ANY result — the session never ran. Classify it as a
      // limitHit.kind="auth" so the build loop retries (INFRA path) rather than re-throwing
      // and letting evaluate.ts synthesize a forced-FAIL verdict. Non-auth pre-result throws
      // (spawn ENOENT, real bugs) still propagate unchanged to preserve existing behavior.
      const errMsg = err instanceof Error ? err.message : String(err);
      const authHit = limitFromErrors([errMsg]);
      if (authHit?.kind === "auth") {
        result.limitHit = authHit;
        result.errors = [errMsg];
        return result;
      }
      throw err;
    }
  }

  // "Never ran" predicate: ok:true + numTurns===0 + no result text — the SDK returned a
  // success message but no model turns were actually executed (provider unavailability or a
  // usage/session-window problem). Promote to limitHit + emptyCompletion:true so the build
  // loop retries (INFRA path) rather than scoring this as a zero verdict downstream.
  if (result.ok && result.numTurns === 0 && !result.resultText.trim()) {
    result.ok = false;
    result.errors.push(
      "Claude returned an empty completion (0 turns, no output) — likely provider unavailability or a usage/session limit."
    );
    result.limitHit = { kind: "session", raw: result.errors[result.errors.length - 1]! };
    result.emptyCompletion = true;
  }

  return result;
}

/** How many refused calls `permissionDenied` names in full: all of them up to this many; beyond it the
 *  first {@link PERMISSION_DENIED_HEAD} and last {@link PERMISSION_DENIED_TAIL} around a gap marker. */
export const MAX_PERMISSION_DENIED = 10;
export const PERMISSION_DENIED_HEAD = 5;
export const PERMISSION_DENIED_TAIL = 5;
/** The tool name of the gap marker between the kept head and tail refusals. */
export const PERMISSION_DENIED_GAP_TOOL = "…";
/** Bound on the UNTRUNCATED input kept for the runner's redact-then-truncate pass. */
export const PERMISSION_DENIED_FULL_LEN = 4096;

/** Name the refused calls in a result's `permission_denials` (`{ tool_name, tool_input }[]`): all of
 *  them when there are at most {@link MAX_PERMISSION_DENIED}; otherwise the first five and the LAST
 *  five (the ones that explain how the run ended), in order, around one gap marker
 *  `{ tool: "…", input: "<N> refusals omitted" }`. Each as tool + the first `maxLen` (default 100)
 *  chars of its Bash command, else its target path/pattern ({@link denialTarget}), else its compact
 *  JSON input. A missing input reads as `""`. The count stays the ground truth (`permissionDenials`). */
export function namePermissionDenials(denials: unknown[], maxLen = PERMISSION_DENIED_INPUT_LEN): PermissionDenied[] {
  if (denials.length <= MAX_PERMISSION_DENIED) return denials.map((d) => nameDenial(d, maxLen));
  const omitted = denials.length - PERMISSION_DENIED_HEAD - PERMISSION_DENIED_TAIL;
  return [
    ...denials.slice(0, PERMISSION_DENIED_HEAD).map((d) => nameDenial(d, maxLen)),
    { tool: PERMISSION_DENIED_GAP_TOOL, input: `${omitted} refusals omitted` },
    ...denials.slice(-PERMISSION_DENIED_TAIL).map((d) => nameDenial(d, maxLen)),
  ];
}

function nameDenial(d: unknown, maxLen: number): PermissionDenied {
  const { tool_name, tool_input } = (d ?? {}) as { tool_name?: unknown; tool_input?: unknown };
  const tool = typeof tool_name === "string" ? tool_name : "";
  let input = "";
  if (tool_input && typeof tool_input === "object") {
    const cmd = (tool_input as { command?: unknown }).command;
    input =
      tool === "Bash" && typeof cmd === "string"
        ? cmd
        : denialTarget(tool_input, maxLen) || (Object.keys(tool_input).length ? JSON.stringify(tool_input) : "");
  }
  return { tool, input: input.slice(0, maxLen) };
}

/** Normalize the SDK's epoch (seconds or ms) to ms. */
function toEpochMs(n: unknown): number | undefined {
  const v = Number(n);
  if (!isFinite(v) || v <= 0) return undefined;
  return v < 1e12 ? v * 1000 : v; // values below ~2001 in ms must be seconds
}

/** Build a LimitHit from a Claude SDKRateLimitInfo. */
function limitFromRateInfo(info: any): LimitHit {
  const type: string | undefined = info.rateLimitType;
  const kind: LimitHit["kind"] = type && /hour|day|overage/.test(type) ? "usage" : "rate";
  return {
    kind,
    resetAt: toEpochMs(info.overageResetsAt ?? info.resetsAt),
    rateLimitType: type,
    raw: JSON.stringify(info).slice(0, 300),
  };
}

/** Known Claude limit notices a session can END with as its `success` result text. Each is matched
 *  against the WHOLE trimmed text (anchored, single line), so a report that merely mentions a limit
 *  — quoted, prefixed, or followed by more prose — never trips it. */
// The separator is the notices' own middle-dot glyph only (never `-`/`|`), so one-line prose like
// "Weekly limit reached - resets now persist" stays a report, not a limit.
const LIMIT_RESULT_PATTERNS: RegExp[] = [
  /^you(?:'|’)ve hit your (?:[\w-]+ )?limit(?:\s*[·∙•]\s*resets\b[^\n]*)?$/i, // "5-hour" / "weekly" / none
  /^(?:\d+-hour|weekly|session|daily) limit reached(?:\s*[·∙•]\s*resets\b[^\n]*)?\.?$/i,
];

/** Fallback for a completed session whose result text IS a limit notice (no structured
 *  rate_limit_event arrived). Pure + exported for tests. `Claude AI usage limit reached|<epoch>`
 *  carries its reset time; the other notices carry only a human-readable reset. */
export function limitFromResultText(text: string): LimitHit | undefined {
  const t = text.trim();
  const epochForm = /^Claude AI usage limit reached\|(\d+)$/.exec(t);
  if (epochForm) return { kind: "usage", resetAt: toEpochMs(epochForm[1]), raw: t.slice(0, 300) };
  if (LIMIT_RESULT_PATTERNS.some((p) => p.test(t))) return { kind: "usage", raw: t.slice(0, 300) };
  return undefined;
}

/** Case-insensitive auth/transport failure signatures (session never ran → a limit, not a FAIL). */
function isAuthFailure(blob: string): boolean {
  return (
    (/\b401\b/.test(blob) && /unauthorized/.test(blob)) ||
    /missing bearer|not logged in|please run \/login|invalid api key|authentication (failed|required)/.test(blob)
  );
}

/** Fallback: classify a provider limit from error strings / HTTP status when no
 *  structured rate_limit_event arrived (the SDK exhausted its own retries). Exported (pure,
 *  no live calls) so the classification — including the auth/transport branch — is unit-testable. */
export function limitFromErrors(errors: string[], apiStatus?: number | null): LimitHit | undefined {
  if (apiStatus === 429) return { kind: "rate", raw: `http 429` };
  if (apiStatus === 401) return { kind: "auth", raw: `http 401` };
  const blob = errors.join(" ").toLowerCase();
  if (/rate.?limit|too many requests|429|overloaded|usage limit|quota/.test(blob)) {
    return { kind: /usage limit|quota/.test(blob) ? "usage" : "rate", raw: errors.join("; ").slice(0, 300) };
  }
  if (isAuthFailure(blob)) return { kind: "auth", raw: errors.join("; ").slice(0, 300) };
  return undefined;
}

/** Sum input+output+cache tokens across all models in a result's modelUsage map. */
function totalTokens(modelUsage: any): number {
  if (!modelUsage || typeof modelUsage !== "object") return 0;
  let total = 0;
  for (const u of Object.values(modelUsage) as any[]) {
    total +=
      Number(u?.inputTokens ?? 0) +
      Number(u?.outputTokens ?? 0) +
      Number(u?.cacheReadInputTokens ?? 0) +
      Number(u?.cacheCreationInputTokens ?? 0);
  }
  return total;
}

function summarizeToolInput(name: string, input: any): string {
  if (!input) return "";
  if (name === "Bash") return color.gray(String(input.command ?? "").slice(0, 80));
  if (input.file_path) return color.gray(String(input.file_path));
  if (input.path) return color.gray(String(input.path));
  if (input.pattern) return color.gray(String(input.pattern));
  return "";
}

export const claudeBackend = new ClaudeBackend();
registerBackend(claudeBackend);
