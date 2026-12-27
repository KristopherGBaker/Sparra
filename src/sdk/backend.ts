import type {
  CanUseTool,
  HookCallbackMatcher,
  HookEvent,
  McpServerConfig,
  Options,
  PermissionMode,
} from "@anthropic-ai/claude-agent-sdk";

/**
 * The agent-backend seam. Every model-driven step in the harness goes through an
 * AgentBackend, so the orchestration engine (plan/contract/generate/evaluate/pivot/
 * budget/memory) is independent of WHICH coding agent executes a task. The Claude
 * Agent SDK is one backend; Codex (and others) slot in as peers behind this same
 * interface.
 */

/** Structured event stream surfaced to non-console front-ends. */
export type SessionEvent =
  | { kind: "init"; sessionId: string; model: string }
  | { kind: "text"; text: string }
  | { kind: "tool"; name: string; summary: string }
  | { kind: "result"; ok: boolean; costUsd: number; subtype: string };

/** What a backend can do — the engine uses the richest path available and degrades. */
export interface BackendCapabilities {
  /** Can resume a prior session/thread by id. */
  resume: boolean;
  /** Streams incremental events (text/tool/usage) during a run. */
  streaming: boolean;
  /** Native structured output from a JSON Schema (vs. instruct-and-extract). */
  outputSchema: boolean;
  /** Can mount MCP servers as tools for the agent. */
  mcp: boolean;
  /**
   * Can host an IN-PROCESS `createSdkMcpServer` passed via `req.mcpServers` (an Agent-SDK
   * construct the harness builds live, e.g. the exercise server). DISTINCT from `mcp`, which is
   * "can call EXTERNALLY-configured MCP tools": a backend may be able to call external MCP servers
   * yet be unable to host an in-process one (Codex's `ThreadOptions` has no `mcpServers` field, so
   * an in-process server handed to it is silently dropped). Callers that attach an in-process MCP
   * server MUST gate on this flag and degrade (native command runner + honest self-report) when false.
   */
  inProcessMcp: boolean;
  /** Tool-call interception hooks (pre/post). */
  hooks: boolean;
  /** Native OS-level sandbox for write/exec scoping. */
  sandbox: boolean;
  /** Loads agent skills natively (vs. inlining their SKILL.md into the prompt). */
  skills: boolean;
  /** What cost figure the backend reports. */
  cost: "usd" | "tokens" | "none";
  /**
   * The cost/token figures of a RESUMED session are the session's running total, not this run's own
   * spend. True for Claude (the Agent SDK's `total_cost_usd`/`modelUsage`: "a resumed or forked
   * session continues from the total its transcript saved"); absent/false for a backend that reports
   * per-run usage (Codex's `turn.completed.usage` describes the turn). The role runner and the
   * autonomous build loop (generator resume + generator/evaluator re-asks) subtract the session's
   * prior total (`src/build/sessionCost.ts`) so `costUsd` is always this run's spend.
   */
  cumulativeUsageOnResume?: boolean;
}

/**
 * The remediation line for an `auth` limit, per backend. An expired login does not fix itself and a
 * fallback to another model would only hide it, so the role runner and the build loop stop on it and
 * print this instead. Holdout-safe (a fixed string per backend id).
 */
export function authRemediationHint(backend: string): string {
  if (backend === "codex") return "the Codex login has expired or is missing: run `codex logout && codex login`, then re-run";
  if (backend === "claude")
    return "the Claude login has expired or is missing: re-authenticate Claude Code (`claude` then `/login`) or check `ANTHROPIC_API_KEY`, then re-run";
  if (backend === "agy")
    return "the Antigravity (agy) login has expired or is missing: run `agy` to re-authenticate, then re-run";
  return `the ${backend} backend rejected its credentials: re-authenticate it, then re-run`;
}

/**
 * A provider rate/usage/session/auth limit the backend hit. Surfaced so the build loop can
 * WAIT for the window to reopen (or fall back), rather than burning a round on a dead session.
 *   rate    → short backoff (HTTP 429 / overloaded), reopens in seconds–minutes
 *   usage   → a subscription window (Claude's 5-hour / 7-day plan limit), reopens in hours
 *   session → the session itself was limited/closed by the provider
 *   auth    → an authentication/transport failure (401 / missing bearer / not logged in). NOT
 *             a behavioral FAIL — the session never ran, so it's treated as a limit (pause-and-
 *             retry on the SAME backend) rather than a 0-score verdict that would pollute
 *             calibration. Never a reason to fall back to another backend/model: an expired login
 *             doesn't fix itself, and switching models hides it (see `authRemediationHint`).
 * `resetAt` is epoch-ms when the window reopens, when the backend tells us (Claude does for
 * plan limits); absent → the loop falls back to fixed-interval polling.
 */
export interface LimitHit {
  kind: "rate" | "usage" | "session" | "auth";
  resetAt?: number;
  /** Provider's own label for the window, when known (e.g. "five_hour", "seven_day"). */
  rateLimitType?: string;
  raw: string;
}

/** A resolved agent skill: its name, directory, and SKILL.md contents. */
export interface ResolvedSkill {
  name: string;
  dir: string;
  skillMd: string;
}

/**
 * A normalized request to a backend.
 *
 * Prefer the BACKEND-AGNOSTIC intent fields (`writeScope`, `readOnly`, `outputSchema`):
 * each backend satisfies them however it can — Claude via PreToolUse hooks + permission
 * mode, Codex via its OS sandbox. The Claude-specific fields below the divider are a
 * pass-through escape hatch the current Claude callers already use (pre-built hooks /
 * permission mode / MCP servers); a backend that doesn't understand them ignores them.
 */
export interface AgentRequest {
  /** Human-readable role; used for the trace filename and logs. */
  role: string;
  prompt: string;
  systemPrompt: string;
  model: string;
  effort?: Options["effort"];
  cwd: string;
  additionalDirectories?: string[];
  tools?: string[];
  /** Environment variables for the backend process; already merged over process.env by callers. */
  env?: Record<string, string>;
  /** Agent skills to make available to this role (native where supported, else inlined). */
  skills?: ResolvedSkill[];

  // ── Backend-agnostic safety intent ──
  /** Directories the agent may write to (Claude → scoped hooks, Codex → workspace-write). */
  writeScope?: string[];
  /** No writes at all — evaluator / plan-only roles (Claude → plan mode, Codex → read-only). */
  readOnly?: boolean;
  /**
   * Native-OS-sandbox scope for a backend that has one (Codex → ThreadOptions.sandboxMode).
   * Unset → "workspace-write". "danger-full-access" lifts the sandbox for native toolchains and
   * MUST be gated to a git worktree/branch boundary by the caller. `readOnly` wins over it —
   * EXCEPT alongside `exerciseScratch`, where this picks WHICH relaxed mode the exercising judge
   * gets. A backend without an OS sandbox (Claude) ignores it.
   */
  sandbox?: "workspace-write" | "danger-full-access";
  /** This read-only role EXERCISES the artifact and needs a relaxed sandbox for test/build tools.
   *  A backend with an OS sandbox (Codex) relaxes from "read-only" to the `sandbox` mode above —
   *  "workspace-write" (network off) so e.g. `npm test` can write node_modules/.vite-temp, or
   *  "danger-full-access" for a gate Seatbelt denies outright (an iOS exercise's
   *  CoreSimulatorService XPC), where network can no longer be withheld. `readOnly` otherwise still
   *  holds (no source-mutation tools). A backend without an OS sandbox (Claude) ignores it. The
   *  runner pairs this with a source-integrity guard that reverts any artifact write. */
  exerciseScratch?: boolean;
  /** Bash substrings always denied. */
  denyBashContains?: string[];
  /** Optional JSON Schema for structured output (native where supported, else emulated). */
  outputSchema?: Record<string, unknown>;

  // ── Limits ──
  maxTurns?: number;
  maxBudgetUsd?: number;
  /** Per-task token ceiling — the portable budget lever (Codex reports tokens, not USD). */
  maxTokens?: number;

  resume?: string;
  /** Which backend to run on (default "claude"). */
  backend?: string;
  /** Point the backend at an OpenAI-compatible endpoint (e.g. local LM Studio). Codex only. */
  baseUrl?: string;
  apiKey?: string;

  /** Where to write the transcript markdown, and the seq number within the run. */
  traceDir: string;
  traceSeq: number;

  onAssistantText?: (text: string) => void;
  onEvent?: (e: SessionEvent) => void;
  echoActivity?: boolean;
  abortController?: AbortController;
  /** Run-level idle limit (ms): `runSession` aborts the session when no backend event arrives for
   *  this long and returns `idleTimeout`. 0/absent disables. Derive it with `idleTimeoutMs(config.build)`. */
  idleTimeoutMs?: number;

  // ── Claude-specific pass-through (escape hatch; new code should prefer the intent fields) ──
  permissionMode?: PermissionMode;
  canUseTool?: CanUseTool;
  hooks?: Partial<Record<HookEvent, HookCallbackMatcher[]>>;
  mcpServers?: Record<string, McpServerConfig>;
  allowedTools?: string[];
  disallowedTools?: string[];
  forkSession?: boolean;
}

/** A normalized result from a backend. */
export interface AgentResult {
  ok: boolean;
  subtype: string;
  resultText: string;
  /** Every non-empty `success` result text the session yielded, in order (Claude backend; absent
   *  elsewhere). `resultText` is always the last of them. A later reply (e.g. after a background
   *  shell's notification) must not erase an earlier report — see `selectReportText`. */
  resultTexts?: string[];
  /** Parsed structured output when `outputSchema` was requested and produced. */
  structured?: unknown;
  sessionId: string;
  costUsd: number;
  /** Total tokens used (input+output+cache), summed across models. */
  tokens: number;
  numTurns: number;
  hitMaxTurns: boolean;
  hitBudget: boolean;
  /** Set when the run failed on a provider rate/usage/session limit (vs. our own caps). */
  limitHit?: LimitHit;
  /**
   * EXPLICIT empty-completion marker: the backend reported success but produced zero tokens and
   * no result text (the Codex `isEmptyCompletion` path sets this alongside promoting the run to
   * `limitHit`). Downstream classification MUST key on this marker — never re-infer
   * `tokens===0 && !resultText` — so a GENUINE provider limit that happens to have empty text is
   * distinguishable from a silent empty completion (whose work may have landed on disk).
   */
  emptyCompletion?: boolean;
  /** The model refused (Claude: `stop_reason: "refusal"` with no fallback retry). */
  refused?: boolean;
  /** Set when `runSession`'s idle watchdog stopped the session (no backend event for
   *  `req.idleTimeoutMs`). An INFRASTRUCTURE outcome: never a verdict, a writer fault or a limit, so
   *  it never comes with `limitHit`/`emptyCompletion`. */
  idleTimeout?: IdleTimeout;
  /** Set when the backend refused to START the session before any spend (Codex
   *  `error_mcp_isolation` / `error_backend_unavailable`, agy's CLI failing to spawn). An
   *  INFRASTRUCTURE outcome like an idle stop: never a verdict, a re-ask, a failed round or a
   *  fallback — the caller gives the round back and stops resumably. Never set together with
   *  `limitHit`/`emptyCompletion`/`idleTimeout`. */
  sessionNotStarted?: SessionNotStarted;
  /** Why the session ended, as the backend reported it — Claude's result `terminal_reason`
   *  (`completed`, `max_turns`, `aborted_tools`, `hook_stopped`, …) and final `stop_reason`
   *  (`end_turn`, `refusal`, …). Absent when the backend does not report one. */
  terminalReason?: string;
  stopReason?: string;
  /** Tool calls the permission layer refused during the session. The Claude CLI words each one to
   *  the model as the USER rejecting/interrupting the call, so a role's report may claim "the user
   *  stopped the session" when nobody did — this count is the ground truth. */
  permissionDenials?: number;
  /** WHICH calls were refused (Claude: the result's `permission_denials`): tool name + the first
   *  100 chars of its command / target, in stream order: all of them up to 10, else the first 5 and
   *  the last 5 around a `{ tool: "…", input: "<N> refusals omitted" }` gap marker. Absent when none were. */
  permissionDenied?: PermissionDenied[];
  /** The same refused calls with each input UNTRUNCATED (bounded at 4 KiB) — for the runner, which
   *  holdout-redacts BEFORE cutting to 100 chars so a holdout line split by the cut can't escape.
   *  Never surfaced on an envelope; read only by `sessionEndReason`. */
  permissionDeniedFull?: PermissionDenied[];
  errors: string[];
  tracePath: string;
}

/** Why a session was never started. `reason` is the backend's own error line (`errors[0]`), word
 *  for word — never listing output or a server's transport detail. */
export interface SessionNotStarted {
  kind: "mcp_isolation" | "backend_unavailable";
  reason: string;
}

/** What the idle watchdog saw before it stopped a session. Strings are length-bounded
 *  ({@link IDLE_TEXT_LEN}); the role runner holdout-redacts them on the evaluator path. */
export interface IdleTimeout {
  /** The effective limit, in minutes. */
  minutes: number;
  /** The last backend activity seen (`<tool>: <summary>`, or "session started"). */
  lastActivity?: string;
  /** The last shell command the role ran, when one was seen. */
  lastCommand?: string;
}

/** Max chars of `IdleTimeout.lastActivity` / `lastCommand` on an envelope. */
export const IDLE_TEXT_LEN = 200;
/** What the watchdog itself keeps (UNtruncated up to this), so a redactor sees whole lines before
 *  {@link boundIdleTimeout} cuts them to {@link IDLE_TEXT_LEN}. */
export const IDLE_RAW_LEN = 4_096;

/** Redact (optional), then cut each string to {@link IDLE_TEXT_LEN} — the one shaping of an
 *  `IdleTimeout` before it reaches an envelope or a report. Redacting first means a holdout line the
 *  cut would split is still caught whole. */
export function boundIdleTimeout(t: IdleTimeout, redact: (s: string) => string = (s) => s): IdleTimeout {
  const cut = (s: string) => {
    const r = redact(s);
    return r.length > IDLE_TEXT_LEN ? `${r.slice(0, IDLE_TEXT_LEN - 1)}…` : r;
  };
  return {
    minutes: t.minutes,
    ...(t.lastActivity ? { lastActivity: cut(t.lastActivity) } : {}),
    ...(t.lastCommand ? { lastCommand: cut(t.lastCommand) } : {}),
  };
}

/** How many chars of each refused call's input reach an envelope (`endReason.permissionDenied`). */
export const PERMISSION_DENIED_INPUT_LEN = 100;

/** One tool call the permission layer refused — the role's own tool input, truncated. */
export interface PermissionDenied {
  tool: string;
  input: string;
}

export interface AgentBackend {
  readonly id: string;
  readonly capabilities: BackendCapabilities;
  runTask(req: AgentRequest): Promise<AgentResult>;
}

const registry = new Map<string, AgentBackend>();

/** Register a backend implementation under its id (e.g. "claude", "codex"). */
export function registerBackend(backend: AgentBackend): void {
  registry.set(backend.id, backend);
}

/** Look up a backend by id (defaults to "claude"). Throws if not registered. */
export function getBackend(id = "claude"): AgentBackend {
  const b = registry.get(id);
  if (!b) {
    throw new Error(`Unknown agent backend "${id}". Registered: ${[...registry.keys()].join(", ") || "(none)"}`);
  }
  return b;
}

/** Ids of all registered backends. */
export function listBackends(): string[] {
  return [...registry.keys()];
}
