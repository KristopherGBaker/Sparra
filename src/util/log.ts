// Tiny console logger with ANSI color. No deps.
import { redactLeaseSecrets } from "../build/touchstoneLease.ts";

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);

// Silence phase-log noise under vitest so the runner's pass/fail summary stays readable.
// Escape hatch: set SPARRA_LOG_IN_TESTS=1 to restore output while debugging tests.
const silenced = (): boolean => !!process.env.VITEST && !process.env.SPARRA_LOG_IN_TESTS;
// Every writer scrubs Touchstone lease handles (a bearer secret) before anything reaches a stream.
const r = redactLeaseSecrets;

export const color = {
  dim: c("2"),
  bold: c("1"),
  red: c("31"),
  green: c("32"),
  yellow: c("33"),
  blue: c("34"),
  magenta: c("35"),
  cyan: c("36"),
  gray: c("90"),
};

export function banner(title: string): void {
  if (silenced()) return;
  const t = r(title);
  const line = "─".repeat(Math.max(8, t.length + 2));
  process.stdout.write(`\n${color.cyan("┌" + line)}\n${color.cyan("│")} ${color.bold(t)}\n${color.cyan("└" + line)}\n`);
}

export function info(msg: string): void {
  if (silenced()) return;
  process.stdout.write(`${color.blue("›")} ${r(msg)}\n`);
}
export function ok(msg: string): void {
  if (silenced()) return;
  process.stdout.write(`${color.green("✓")} ${r(msg)}\n`);
}
export function warn(msg: string): void {
  if (silenced()) return;
  process.stdout.write(`${color.yellow("!")} ${r(msg)}\n`);
}
export function err(msg: string): void {
  if (silenced()) return;
  process.stderr.write(`${color.red("✗")} ${r(msg)}\n`);
}
export function step(msg: string): void {
  if (silenced()) return;
  process.stdout.write(`${color.magenta("◆")} ${color.bold(r(msg))}\n`);
}
export function detail(msg: string): void {
  if (silenced()) return;
  process.stdout.write(`  ${color.gray(r(msg))}\n`);
}

/**
 * Passthrough writer for already-formatted content (e.g. reflect's unified diffs) that would
 * otherwise bypass the silence gate with a bare process.stdout.write. Same VITEST +
 * SPARRA_LOG_IN_TESTS gate as the other loggers, so diff noise stays out of `npm test`.
 */
export function raw(msg: string): void {
  if (silenced()) return;
  process.stdout.write(r(msg));
}
