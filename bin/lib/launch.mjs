// Shared launcher for the `bin/*.mjs` entrypoints: run a TypeScript entry through tsx as an ASYNC
// child, forward termination signals to it, wait, and leave with the child's outcome.
//
// Why async: blocked in a synchronous spawn the wrapper cannot run a signal handler while it waits, so
// `kill <wrapper pid>` ended only the wrapper and the tsx child (a generator still editing, an
// evaluator still building) kept going under pid 1.
//
// What tsx 4 does with signals (checked in node_modules/tsx/dist/cli.mjs, `relaySignals`): the tsx
// CLI runs the script in a node child and handles SIGINT and SIGTERM ONLY. On one, it waits ~30 ms
// for the child to report that it received the signal itself (a terminal Ctrl-C reaches the whole
// foreground group); if it did not, tsx relays the signal to the child, and if the child still does
// not acknowledge within another ~30 ms tsx SIGKILLs it and exits 128+n. SIGHUP has no handler, so
// tsx dies by default and leaves its child running. Consequences here:
//   - SIGHUP is forwarded to tsx as SIGTERM (which tsx relays), never as SIGHUP;
//   - a forward is DEFERRED by FORWARD_DELAY_MS and skipped if the child has already exited. When a
//     signal hit the whole group (terminal Ctrl-C, `kill -- -pgid`), tsx and Sparra already have it;
//     an immediate second copy would make tsx re-relay it and SIGKILL a Sparra still running its
//     synchronous exit cleanup. A signal aimed at the wrapper alone still reaches the child.
// stdio stays inherited, so an MCP client's stdin EOF reaches the server exactly as before; the
// wrapper never reads stdin itself.
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const FORWARDED = ["SIGTERM", "SIGINT", "SIGHUP"];
/** How long a forward waits for the child to act on a signal it may already have received. */
export const FORWARD_DELAY_MS = 250;
/** tsx relays SIGINT and SIGTERM only (see above). */
const AS_SENT = { SIGTERM: "SIGTERM", SIGINT: "SIGINT", SIGHUP: "SIGTERM" };

/** The repo's own tsx CLI, resolved from a bin file's `import.meta.url`. */
export function tsxBin(fromUrl) {
  return resolve(dirname(fileURLToPath(fromUrl)), "../node_modules/.bin/tsx");
}

/** A path relative to the bin file's directory. */
export function fromBin(fromUrl, rel) {
  return resolve(dirname(fileURLToPath(fromUrl)), rel);
}

/**
 * Spawn `command args` with inherited stdio, forward SIGTERM/SIGINT/SIGHUP, and when it ends exit
 * with its code, or re-raise its terminating signal on this process. `opts.signalMap` overrides the
 * signal each forwarded one is sent as (default: tsx's, above); `opts.exit`/`opts.proc` are seams.
 */
export function launch(command, args, opts = {}) {
  const proc = opts.proc ?? process;
  const delay = opts.forwardDelayMs ?? FORWARD_DELAY_MS;
  const signalMap = opts.signalMap ?? AS_SENT;
  const child = spawn(command, args, { stdio: "inherit" });
  let exited = false;
  const pending = new Set();
  const handlers = new Map();
  for (const sig of FORWARDED) {
    const handler = () => {
      const t = setTimeout(() => {
        pending.delete(t);
        if (exited) return;
        try {
          child.kill(signalMap[sig] ?? sig);
        } catch {
          // already gone
        }
      }, delay);
      pending.add(t);
    };
    handlers.set(sig, handler);
    proc.on(sig, handler);
  }
  const detach = () => {
    for (const t of pending) clearTimeout(t);
    pending.clear();
    for (const [sig, h] of handlers) proc.removeListener(sig, h);
  };
  child.on("error", (e) => {
    exited = true;
    detach();
    proc.stderr.write(`failed to start ${command}: ${e.message}\n`);
    proc.exit(1);
  });
  child.on("exit", (code, signal) => {
    exited = true;
    detach();
    if (signal) {
      // Die the way the child died, so a parent sees the same signal; exit 128+n if it is ignored.
      try {
        proc.kill(proc.pid, signal);
      } catch {
        // fall through
      }
      setTimeout(() => proc.exit(128 + (constants.signals[signal] ?? 0)), 100);
      return;
    }
    proc.exit(code ?? 1);
  });
  return child;
}
