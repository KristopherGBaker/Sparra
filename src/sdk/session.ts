import fs from "node:fs";
import path from "node:path";
import { getBackend } from "./backend.ts";
import "./backends/claude.ts"; // side-effect: registers the "claude" backend
import "./backends/codex.ts"; // side-effect: registers the "codex" backend (SDK loaded lazily)
import "./backends/agy.ts"; // side-effect: registers the "agy" backend (Antigravity CLI subprocess)
import type { AgentRequest, AgentResult, IdleTimeout, SessionEvent } from "./backend.ts";
import { boundIdleTimeout, IDLE_RAW_LEN } from "./backend.ts";
import { warn } from "../util/log.ts";
import { ensureScratch, isOwnedScratch, releaseScratch, SCRATCH_DIR_ENV, SCRATCH_SUBDIRS } from "../util/scratch.ts";
import { makeGuardHook, mergeHooks } from "./hooks.ts";
import { allowScratchRm } from "./scoping.ts";

// Back-compat names: the rest of the harness still talks in terms of "sessions".
export type { SessionEvent, AgentBackend, AgentRequest, AgentResult, BackendCapabilities } from "./backend.ts";
export { getBackend, listBackends, registerBackend } from "./backend.ts";
export type RunSessionParams = AgentRequest;
export type RunResult = AgentResult;

/**
 * One session's identity, written the moment the backend reports it — NOT when the session ends.
 *
 * A session id returned only in the result is lost exactly when it is worth the most. Three field
 * deaths in two days (two MCP client aborts after 1800s of silence, one provider session limit)
 * each returned NO `sessionId`, so `resumeSessionId` was unavailable and the only recovery was to
 * re-invoke fresh — in one case abandoning 442 lines of compiling production code, in another 864
 * lines of tests plus captures and a real layout bug already fixed. The work always survived in the
 * unit worktree; only the handle to the session that produced it did not. Written at INIT, an
 * aborted run is RESUMABLE rather than merely restartable.
 */
export interface SessionStartRecord {
  /** Role label (also the trace filename stem). */
  role: string;
  backend: string;
  model: string;
  /** What to pass back as `resume` / `resumeSessionId`. */
  sessionId: string;
  traceSeq: number;
  cwd: string;
  /** ISO timestamp of the backend's init event. */
  startedAt: string;
  /** Present when this session itself resumed another (a re-ask, a continued generator). */
  resumedFrom?: string;
}

/** The append-only sidecar every session's start record lands in, beside that run's trace files. */
export const SESSIONS_FILE = "sessions.jsonl";

/** Where `SESSIONS_FILE` lives for a trace dir. Exported so diagnostics/tests agree on the path. */
export function sessionsPath(traceDir: string): string {
  return path.join(traceDir, SESSIONS_FILE);
}

/** Pure: one JSONL line for a record (stable key order, newline-terminated). */
export function formatSessionRecord(r: SessionStartRecord): string {
  return JSON.stringify(r) + "\n";
}

/** Best-effort read of a trace dir's start records (skipping any unparseable line). Empty when the
 *  sidecar is absent — a run that died before its backend ever reported an init. */
export function readSessionRecords(traceDir: string): SessionStartRecord[] {
  let raw: string;
  try {
    raw = fs.readFileSync(sessionsPath(traceDir), "utf8");
  } catch {
    return [];
  }
  const out: SessionStartRecord[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as SessionStartRecord);
    } catch {
      // a torn final line (killed mid-append) is not a reason to lose the records before it
    }
  }
  return out;
}

/** Append a start record. Best-effort and SYNCHRONOUS: the point is that it survives a kill -9 a
 *  moment later, and a sidecar failure must never take down the session it is describing. */
function appendSessionRecord(traceDir: string, r: SessionStartRecord): void {
  try {
    fs.mkdirSync(traceDir, { recursive: true });
    fs.appendFileSync(sessionsPath(traceDir), formatSessionRecord(r));
  } catch {
    // best-effort only
  }
}

/**
 * Wrap a request's `onEvent` so the backend's `init` event ALSO persists the session identity to
 * `<traceDir>/sessions.jsonl` before any work happens. Backend-agnostic by construction — it hangs
 * off the one event every backend already emits (Claude's `system/init`, Codex's `thread.started`),
 * so a new backend inherits it. Exported for the unit test; `runSession` applies it to every call.
 */
export function withSessionRecording(p: AgentRequest): AgentRequest {
  if (!p.traceDir) return p; // nowhere durable to put it
  const traceDir = p.traceDir;
  const inner = p.onEvent;
  const onEvent = (e: SessionEvent) => {
    if (e.kind === "init" && e.sessionId) {
      appendSessionRecord(traceDir, {
        role: p.role,
        backend: p.backend ?? "claude",
        model: e.model || p.model,
        sessionId: e.sessionId,
        traceSeq: p.traceSeq,
        cwd: p.cwd,
        startedAt: new Date().toISOString(),
        ...(p.resume ? { resumedFrom: p.resume } : {}),
      });
    }
    inner?.(e);
  };
  // Both backends derive their console echo from whether a front-end is consuming events
  // (`req.echoActivity ?? !(onAssistantText || onEvent)`). Adding an onEvent here would silently
  // mute every autonomous role's activity log, so PIN the decision the caller's own request made.
  const echoActivity = p.echoActivity ?? !(p.onAssistantText || p.onEvent);
  return { ...p, onEvent, echoActivity };
}

/**
 * The single choke point for talking to a coding agent. Every role goes through here,
 * so tracing, usage accounting, session-id persistence, and result extraction are uniform — and the
 * backend (Claude today; Codex/others next) is a pluggable detail. The filesystem (cwd) is the
 * shared state between sessions; nothing is held in memory across calls.
 */
export async function runSession(p: AgentRequest): Promise<AgentResult> {
  const scratch = p.env?.[SCRATCH_DIR_ENV];
  // Only a scratch THIS process created is managed — never one inherited through process.env from
  // a parent Sparra (a role running Sparra's own tests), which belongs to that parent's session.
  if (!isOwnedScratch(scratch)) {
    const req = withSessionRecording(p);
    return runWithIdleWatchdog(req, runOnBackend);
  }
  ensureScratch(scratch); // a retry reusing the same env gets its folder back
  try {
    const req = withSessionRecording(withScratchCleanupAllow(p, scratch));
    return await runWithIdleWatchdog(req, runOnBackend);
  } finally {
    // Success, failure, limit, cancel or throw: the scratch (its TMPDIR, clang cache, and any
    // isolated verify copies a role made under $TMPDIR) goes with the session.
    releaseScratch(scratch);
  }
}

const runOnBackend = (req: AgentRequest): Promise<AgentResult> => getBackend(req.backend).runTask(req);

/** After the watchdog aborts, how long the backend gets to wind down before `runSession` returns
 *  without it. A backend whose CLI was killed can still hang on a pipe a surviving grandchild holds
 *  (the Codex SDK reads its child's stdout to EOF), so the idle stop must not depend on it. */
export const IDLE_ABORT_GRACE_MS = 30_000;

/** A tool event that is a shell command (Claude `Bash`, Codex `command_execution`, agy `run_command`). */
function isCommandTool(name: string): boolean {
  return /bash|shell|command|exec/i.test(name);
}

const clip = (s: string): string => s.slice(0, IDLE_RAW_LEN);
/** The log lines quote at most an envelope's worth of the last activity. */
const short = (s: string | undefined): string => (s ? boundIdleTimeout({ minutes: 0, lastActivity: s }).lastActivity! : "none");

/**
 * The run-level idle watchdog. Why: a Codex evaluator logged nothing for 37 minutes at 0% CPU until
 * stopped by hand. Every backend event (through the `onEvent` wrap — the one stream every backend
 * already emits) re-arms two timers: at half the limit ONE warning line naming the role, the minutes
 * and the last activity; at the limit the session is aborted through a LINKED controller handed to
 * the backend (a caller-supplied `abortController` still aborts it, and only that path behaves as it
 * did before). The result is then `ok: false` with `idleTimeout` and no `limitHit`/`emptyCompletion`/`sessionNotStarted`
 * — the abort can look like an empty or failed session to a backend's own classifier, but it is an
 * infrastructure stop, not a provider limit. A backend that THROWS on the abort, or does not settle
 * within {@link IDLE_ABORT_GRACE_MS}, still yields that result. Every timer is cleared on every exit.
 * Disabled when `req.idleTimeoutMs` is 0/absent.
 */
export async function runWithIdleWatchdog(
  req: AgentRequest,
  run: (r: AgentRequest) => Promise<AgentResult>
): Promise<AgentResult> {
  const limitMs = req.idleTimeoutMs ?? 0;
  if (!(limitMs > 0)) return run(req);
  const minutes = Math.round((limitMs / 60_000) * 100) / 100;
  const ac = new AbortController();
  const outer = req.abortController;
  const onOuter = () => ac.abort(outer?.signal.reason);
  if (outer?.signal.aborted) ac.abort(outer.signal.reason);
  else outer?.signal.addEventListener("abort", onOuter, { once: true });

  let lastActivity: string | undefined;
  let lastCommand: string | undefined;
  let sessionId = "";
  let fired = false;
  let warnTimer: ReturnType<typeof setTimeout> | undefined;
  let fireTimer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let giveUp: (() => void) | undefined;
  const disarm = () => {
    clearTimeout(warnTimer);
    clearTimeout(fireTimer);
  };
  const arm = () => {
    disarm();
    if (fired) return;
    warnTimer = setTimeout(() => {
      const half = Math.round((limitMs / 2 / 60_000) * 100) / 100;
      warn(`${req.role}: no backend activity for ${half} min (idle limit ${minutes} min); last: ${short(lastActivity)}`);
    }, limitMs / 2);
    fireTimer = setTimeout(() => {
      fired = true;
      disarm();
      warn(`${req.role}: idle for ${minutes} min — stopping the session (last: ${short(lastActivity)})`);
      ac.abort(new Error(`idle timeout after ${minutes} min`));
      graceTimer = setTimeout(() => giveUp?.(), IDLE_ABORT_GRACE_MS);
    }, limitMs);
  };
  const inner = req.onEvent;
  const onEvent = (e: SessionEvent) => {
    if (e.kind === "init") {
      sessionId = e.sessionId;
      lastActivity ??= "session started";
    } else if (e.kind === "tool") {
      lastActivity = clip(`${e.name}: ${e.summary}`);
      if (isCommandTool(e.name)) lastCommand = clip(e.summary);
    }
    arm();
    inner?.(e);
  };
  // Adding an onEvent would flip the backends' echo default; pin what the caller's request decided.
  const echoActivity = req.echoActivity ?? !(req.onAssistantText || req.onEvent);

  type Outcome = { kind: "result"; r: AgentResult } | { kind: "threw"; e: unknown } | { kind: "gaveUp" };
  try {
    const pending = run({ ...req, abortController: ac, onEvent, echoActivity });
    arm();
    const outcome = await new Promise<Outcome>((resolve) => {
      giveUp = () => resolve({ kind: "gaveUp" });
      pending.then(
        (r) => resolve({ kind: "result", r }),
        (e) => resolve({ kind: "threw", e })
      );
    });
    if (!fired) {
      if (outcome.kind === "threw") throw outcome.e;
      if (outcome.kind === "result") return outcome.r;
    }
    // Finished cleanly in the same instant the limit hit: the work is real, keep it.
    if (outcome.kind === "result" && outcome.r.ok) return outcome.r;
    const idleTimeout: IdleTimeout = { minutes, ...(lastActivity ? { lastActivity } : {}), ...(lastCommand ? { lastCommand } : {}) };
    // The last activity rides on `idleTimeout` only (where callers bound + redact it), never in errors.
    const msg = `idle timeout: no backend activity for ${minutes} min — session stopped (infrastructure, not a verdict)`;
    const base: AgentResult =
      outcome.kind === "result"
        ? outcome.r
        : { ok: false, subtype: "", resultText: "", sessionId, costUsd: 0, tokens: 0, numTurns: 0, hitMaxTurns: false, hitBudget: false, errors: [], tracePath: "" };
    // A fired watchdog owns the classification: a backend's own limit / empty-completion /
    // never-started signal (e.g. a listing the abort cut short) must not ride along with it.
    const { limitHit: _limit, emptyCompletion: _empty, sessionNotStarted: _notStarted, ...rest } = base;
    return { ...rest, ok: false, subtype: "idle_timeout", sessionId: base.sessionId || sessionId, errors: [...base.errors, msg], idleTimeout };
  } finally {
    disarm();
    clearTimeout(graceTimer);
    outer?.signal.removeEventListener("abort", onOuter);
  }
}

/**
 * Let the role delete inside its own scratch TMPDIR (`allowScratchRm`) by merging one more PreToolUse
 * matcher onto the request. Deny-hooks on the request still win (the SDK resolves deny over allow).
 * Claude-only by construction (Codex ignores hooks; its sandbox already lets it write $TMPDIR).
 */
export function withScratchCleanupAllow(p: AgentRequest, scratch: string): AgentRequest {
  // No explicit hooks → the backend derives its default deny-hooks from readOnly/writeScope; adding
  // a matcher here would replace that default, so leave such a request alone.
  if (!p.hooks) return p;
  const tmpDir = path.join(scratch, SCRATCH_SUBDIRS[0]);
  const envTmp = p.env?.TMPDIR;
  const allow = makeGuardHook([], [(t, i) => allowScratchRm(t, i, tmpDir, envTmp)]);
  return { ...p, hooks: mergeHooks(p.hooks ?? {}, allow) };
}
