import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { Readable, Writable } from "node:stream";

export interface McpRoot {
  uri: string;
  name?: string;
}

export interface ResolveRootOpts {
  explicitRoot?: string;
  roots?: McpRoot[];
  pwdEnv?: string;
  pluginRoot?: string;
  cwd: string;
  isDir?: (p: string) => boolean;
}

export function parseExplicitRoot(argv: string[]): string | undefined;
export function resolveRootFromCandidates(opts: ResolveRootOpts): string;
export function startLauncher(opts?: {
  stdin?: Readable;
  stdout?: Writable;
  stderr?: Writable;
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  spawnFn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  rootsTimeoutMs?: number;
  onExit?: (code: number) => void;
}): void;
