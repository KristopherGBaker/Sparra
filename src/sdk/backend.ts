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
   * Honors `AgentRequest.spendGuard`: refuses the request before any model call when its worst case
   * can't fit the limit (or it can't be priced), and otherwise enforces the guard's per-call output
   * cap + full-price input structurally (Claude: `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, thinking disabled,
   * prompt caching and compaction off), with a mid-stream watchdog as defense-in-depth. A backend
   * without it must refuse a guarded request. Optional so an existing third-party backend degrades
   * to "unsupported" (absent = false).
   */
  spendGuard?: boolean;
}

/**
 * What a later, bounded resume of this session needs to price itself — derived from the run's own
 * billed usage, so there is no hard-coded price table to rot. Claude only today.
 */
export interface SpendProfile {
  /** Tokens the resumed turn re-reads: the LAST model call's full input (uncached + cache-write +
   *  cache-read) plus that call's output, which becomes input on resume. */
  lastContextTokens: number;
  /** Upper bound (tokens) on what the session appended AFTER that last call (tool results): their
   *  UTF-8 byte length, since a token is never shorter than a byte. 0/absent when nothing followed. */
  trailingInputTokensUpper?: number;
  /** This run's BILLED totals per model (`ModelUsage.costUSD` + its token counts). The price is NOT
   *  pinned to one output/input ratio: `src/sdk/spendGuard.ts` infers it under every ratio in a
   *  conservative range and bounds the re-ask by the worst case. */
  billing: ModelBilling[];
}

/** One model's billed totals from a result's `modelUsage`. */
export interface ModelBilling {
  costUsd: number;
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}

/**
 * A hard spend bound on ONE request, fixed STRUCTURALLY before it is sent. The Claude SDK's own
 * `maxBudgetUsd` is checked once spend accrues, so a single long turn can overrun it; a guarded
 * request instead carries a per-call output cap sized so the worst case fits (`src/sdk/spendGuard.ts`).
 */
export interface SpendGuard {
  /** The run must not spend more than this (USD). */
  limitUsd: number;
  /** Pricing for the run (normally the profile of the session being resumed). Absent → the backend
   *  cannot price the run and refuses it without starting a session. */
  profile?: SpendProfile;
  /** Per-model-call output cap N chosen so `worstCaseReaskUsd(profile, N) ≤ limitUsd`. The Claude
   *  backend sends it as `CLAUDE_CODE_MAX_OUTPUT_TOKENS` with thinking disabled; absent/too small →
   *  refused. */
  maxOutputTokens?: number;
}

/** Why a backend stopped a guarded request (`AgentResult.spendGuardStop`). */
export interface SpendGuardStop {
  /** `unsupported`: the backend can't guard spend · `unpriced`: no profile to price it ·
   *  `preflight`: the estimate exceeded the limit, no session started · `aborted`: the streamed
   *  estimate reached the limit and the session was aborted mid-turn. */
  reason: "unsupported" | "unpriced" | "preflight" | "aborted";
  /** The estimate that tripped it (USD), when there was one. */
  estimatedUsd?: number;
  limitUsd: number;
}

/**
 * A provider rate/usage/session/auth limit the backend hit. Surfaced so the build loop can
 * WAIT for the window to reopen (or fall back), rather than burning a round on a dead session.
 *   rate    → short backoff (HTTP 429 / overloaded), reopens in seconds–minutes
 *   usage   → a subscription window (Claude's 5-hour / 7-day plan limit), reopens in hours
 *   session → the session itself was limited/closed by the provider
 *   auth    → an authentication/transport failure (401 / missing bearer / not logged in). NOT
 *             a behavioral FAIL — the session never ran, so it's treated as a limit (pause-and-
 *             retry / fall back) rather than a 0-score verdict that would pollute calibration.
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
  /** Hard spend bound for THIS request (structural output cap + pre-flight refusal; a mid-stream
   *  watchdog as defense-in-depth). Only a backend whose
   *  `capabilities.spendGuard` is true honors it; any other refuses the request. */
  spendGuard?: SpendGuard;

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
  /** Pricing a later bounded resume of this session can use (absent when the backend can't derive it). */
  spendProfile?: SpendProfile;
  /** The backend's own estimate of THIS request's spend from streamed usage — set on a guarded
   *  request. Unlike `costUsd` it never includes totals a resumed transcript carried over. */
  streamedCostUsd?: number;
  /** Present when a `spendGuard` refused or aborted the request. */
  spendGuardStop?: SpendGuardStop;
  errors: string[];
  tracePath: string;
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
