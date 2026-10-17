import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Options, PermissionMode, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { color, detail } from "../../util/log.ts";
import { extractJson } from "../../util/extract.ts";
import { TraceWriter } from "../trace.ts";
import { readOnlyHooks, scopedWriterHooks } from "../hooks.ts";
import { buildSkillPlugin } from "../skills.ts";
import {
  registerBackend,
  type AgentBackend,
  type AgentRequest,
  type AgentResult,
  type BackendCapabilities,
  type LimitHit,
} from "../backend.ts";

/**
 * The Claude Agent SDK backend. This is the original `runSession` implementation,
 * now behind the AgentBackend seam. Behavior is unchanged for callers that pass the
 * Claude-specific fields (permissionMode/hooks/mcpServers/etc.); it ALSO honors the
 * backend-agnostic intent (writeScope/readOnly/outputSchema) so the same calling
 * convention the Codex backend will use already works here.
 */
class ClaudeBackend implements AgentBackend {
  readonly id = "claude";
  readonly capabilities: BackendCapabilities = {
    resume: true,
    streaming: true,
    outputSchema: false, // emulated via instruct-and-extract below
    mcp: true,
    inProcessMcp: true, // hosts in-process createSdkMcpServer via Options.mcpServers (the exerciser)
    hooks: true,
    sandbox: false,
    skills: true, // native: declared skills load via plugins + skills, settingSources stays []
    cost: "usd",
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

    // Structured output: Claude has no native schema mode, so instruct + extract.
    let systemPrompt = req.systemPrompt;
    if (req.outputSchema) {
      systemPrompt += `\n\nIMPORTANT: respond with ONLY a single JSON object conforming to this JSON Schema (no prose, no code fences):\n${JSON.stringify(req.outputSchema)}`;
    }

    const header = `# ${req.role}\n\n- backend: \`claude\`\n- model: \`${req.model}\`${req.effort ? ` (effort: ${req.effort})` : ""}\n- cwd: \`${req.cwd}\`\n- permissionMode: \`${permissionMode}\`\n${req.resume ? `- resume: \`${req.resume}\`${req.forkSession ? " (forked)" : ""}\n` : ""}\n## Task\n\n${req.prompt}\n\n---\n`;
    const trace = TraceWriter.for(req.traceDir, req.role, req.traceSeq, header);

    const options: Options = {
      systemPrompt,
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

    try {
      // Delegate the per-message consumption to the testable seam below; it tolerates the
      // SDK's trailing exit-throw once a terminal `result` has been observed (see consumeQuery).
      await consumeQuery(query({ prompt: req.prompt, options }), { result, trace, req, echo });
    } finally {
      skillPlugin?.cleanup();
    }

    if (req.outputSchema && result.ok) {
      result.structured = extractJson(result.resultText) ?? undefined;
    }

    return result;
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
      } else if (msg.type === "system" && (msg as any).subtype === "init") {
        result.sessionId = (msg as any).session_id;
        req.onEvent?.({ kind: "init", sessionId: result.sessionId, model: (msg as any).model });
      } else if (msg.type === "assistant") {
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
        req.onEvent?.({ kind: "result", ok: m.subtype === "success", costUsd: result.costUsd, subtype: m.subtype });
        if (m.subtype === "success") {
          result.ok = true;
          result.resultText = m.result ?? "";
          // The provider can deliver a session/usage limit AS a "success" result whose whole text
          // is the notice (no error subtype). That is a limit, not a completion: fail it so
          // runRole's fallback chain runs. A pending REJECTED rate_limit_event supplies the
          // structured fields (kind/resetAt); a substantive reply stays a success.
          const notice = limitNoticeFromText(result.resultText);
          if (notice) {
            result.ok = false;
            result.errors = [result.resultText.trim()];
            result.limitHit = pendingLimit ?? notice;
          }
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

/** Longest text still treated as "essentially just the notice" (real notices are ~60 chars). */
const LIMIT_NOTICE_MAX_CHARS = 200;
// "You've hit your session limit · resets 12:30pm (Asia/Tokyo)", "You've hit your weekly limit",
// "You've reached your usage limit", "Claude usage limit reached|1760000000". Anchored at both ends,
// and the tail is the REAL notice grammar only — "resets <day/date/time> (<zone>)" or "try again
// <later | in N hours>" plus an optional period — never free prose, so a completion report that
// merely opens like the notice ("…limit · resets 12:30pm (Tokyo), but I finished…") is not a limit.
const DAY = String.raw`(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?`;
const MONTH_DAY = String.raw`(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?`;
const CLOCK = String.raw`\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{1,2}:\d{2}`;
const WHEN =
  String.raw`(?:(?:today|tomorrow|${DAY}|${MONTH_DAY})(?:\s*,\s*|\s+))?(?:at\s+)?(?:${CLOCK})` +
  String.raw`(?:\s*\(\s*[a-z][a-z0-9_+\-]*(?:/[a-z0-9_+\-]+)*\s*\))?`;
const RESET_TAIL = String.raw`resets?\s+(?:${WHEN}|in\s+\d+\s*(?:hours?|hrs?|minutes?|mins?|days?))`;
const RETRY_TAIL = String.raw`(?:please\s+)?try\s+again\s+(?:later|in\s+\d+\s*(?:hours?|hrs?|minutes?|mins?|days?))`;
// The scope before "limit" is an ALLOWLIST of real provider windows/plans (or none: "your limit") —
// never free words, so "You've hit your file size / patience / token / context limit" is not a notice.
const MODEL = String.raw`(?:opus|sonnet|haiku|fable)`;
const PERIOD = String.raw`(?:session|usage|weekly|daily|monthly|hourly|(?:5|five)[- ]hours?)`;
const SCOPE = String.raw`(?:${PERIOD}|${MODEL}(?:\s+(?:usage|weekly|daily|monthly))?|(?:weekly|daily|monthly)\s+${MODEL})`;
const LIMIT_NOTICE_RE = new RegExp(
  String.raw`^(?:you(?:['’]ve|\s+have)\s+(?:hit|reached)\s+(?:your|the)\s+(?:(${SCOPE})\s+)?limit|claude(?:\s+ai)?\s+(usage)\s+limit\s+reached)` +
    String.raw`(?:\s*[·•|–—:.,-]\s*(?:${RESET_TAIL}|${RETRY_TAIL})|\s+(?:${RESET_TAIL}|${RETRY_TAIL})|(?:\|\d+)?)\s*[.!]?$`,
  "i",
);

/** Classify a success-result text that is a provider limit NOTICE (kind from the wording; the
 *  reset time comes from the structured rate_limit_event, not parsed here). Pure + exported so the
 *  anchoring is unit-testable: only a SHORT single-line text that is essentially the notice
 *  matches — a long reply that merely mentions "session limit" does not. */
export function limitNoticeFromText(text: string | undefined | null): LimitHit | undefined {
  const t = (text ?? "").trim();
  if (!t || t.length > LIMIT_NOTICE_MAX_CHARS) return undefined;
  const m = LIMIT_NOTICE_RE.exec(t);
  if (!m) return undefined;
  const scope = (m[1] ?? m[2] ?? "").toLowerCase();
  return { kind: /session/.test(scope) ? "session" : "usage", raw: t.slice(0, 300) };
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
