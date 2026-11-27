import fs from "node:fs";
import path from "node:path";
import { warn } from "../util/log.ts";
import { isLinkedWorktree } from "../util/git.ts";
import type { RoleConfig } from "../config.ts";

/** A write role's requested native-sandbox scope (the `roles.<role>.sandbox` knob). */
export type SandboxIntent = NonNullable<RoleConfig["sandbox"]>;

/**
 * Safety gate for the native-sandbox knob, applied at the request-construction layer — the
 * only place that knows the writer's actual workspace. The Codex backend runs `hooks:false` +
 * `approvalPolicy:"never"`, so a separate git worktree IS the only boundary; the gate therefore
 * can't live in the backend.
 *
 * "danger-full-access" lifts the OS sandbox, so it is honored ONLY when the writer's workspace is a
 * real isolation boundary (`isolated`, computed by the caller from the workspace itself via
 * {@link isIsolatedWorkspace} — never from persisted state such as `build.branch`, which a stale
 * earlier build can leave behind). Otherwise it is downgraded to "workspace-write" with a LOUD
 * warning — never silently granted. "workspace-write" (and unset) pass through unchanged, so the
 * default path is provably identical to today. Pure.
 */
export function gateSandbox(args: {
  requested?: SandboxIntent;
  /** Whether the writer's workspace is a real isolation boundary (see `isIsolatedWorkspace`). */
  isolated: boolean;
  /** Role label for the warning (e.g. "generator-item-001"). */
  roleLabel: string;
}): SandboxIntent | undefined {
  const { requested, isolated, roleLabel } = args;
  if (requested === "danger-full-access" && !isolated) {
    warn(
      `Refusing 'danger-full-access' sandbox for ${roleLabel}: its workspace is not a separate git worktree ` +
        `(in-place, main-checkout or greenfield-no-git run), which is the only safety boundary for full access. ` +
        `Downgrading to 'workspace-write'. Run the writer in a worktree (git.strategy: worktree, or a unit worktree) to enable it.`
    );
    return "workspace-write";
  }
  return requested;
}

function samePath(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(a) === real(b);
}

/**
 * Whether `workspace` is a real isolation boundary for a full-access writer: a LINKED git worktree
 * (git ground truth, `isLinkedWorktree`), and — when `notRoot` is given (the build loop) — not that
 * root checkout itself. Only probed when full access is actually requested, so the default path
 * spawns no git subprocess.
 */
export function isIsolatedWorkspace(
  workspace: string,
  opts: { notRoot?: string; isLinkedWorktreeFn?: (dir: string) => boolean } = {}
): boolean {
  if (opts.notRoot !== undefined && samePath(workspace, opts.notRoot)) return false;
  return (opts.isLinkedWorktreeFn ?? ((d: string) => isLinkedWorktree(d)))(workspace);
}
