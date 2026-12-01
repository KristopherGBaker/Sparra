export interface AgyHookInput {
  hookEventName?: "PreToolUse" | "PostToolUse" | string;
  conversationId?: string;
  workspacePaths?: string[];
  cwd?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
}

export interface PreToolUseDecision {
  decision: "allow" | "deny";
  reason?: string;
}

export interface ExtractedMcpTool {
  serverName: string;
  mcpToolName: string;
  mcpArgs: Record<string, unknown>;
}

export type GitVerdict = { kind: "deny"; why: string } | { kind: "ok" };

export function basenameOf(p: string): string;
export function isHoldoutName(p: string): boolean;
export function isEvalTracePath(p: string): boolean;
export function realpathDeep(absPath: string): string;
export function fileHoldoutReason(rawPath: string | undefined, cwd: string): string | undefined;
export function globMatches(glob: string, name: string): boolean;
export function globPatternReason(pattern: string | undefined): string | undefined;
export function stripHoldoutArgs(cmd: string): string;
export function stripHeredocs(cmd: string): string;
export function stripCommitMessages(cmd: string): string;
export function bashHoldoutReason(cmd: string): string | undefined;
export function extractMcpTool(toolName: string, args: Record<string, unknown> | undefined): ExtractedMcpTool | undefined;
export function isSparraRunRole(mcp: ExtractedMcpTool | undefined): boolean;
export function judgeGit(cmd: string, live: boolean, inWorktree: boolean): GitVerdict;
export function inLinkedWorktree(cwd: string): boolean;
export function liveMarkerDir(root: string, baseTmpDir?: string): string;
export function markLiveRunStart(root: string, callId: string, opts?: { baseTmpDir?: string; now?: number }): void;
export function markLiveRunEnd(root: string, callId: string, opts?: { baseTmpDir?: string }): void;
export function liveRunReason(root: string, opts?: { baseTmpDir?: string; now?: number }): string | undefined;
export function evaluatePreToolUse(
  input: AgyHookInput,
  opts?: { baseTmpDir?: string; now?: number }
): PreToolUseDecision;
export function evaluatePostToolUse(
  input: AgyHookInput,
  opts?: { baseTmpDir?: string }
): Record<string, never>;
