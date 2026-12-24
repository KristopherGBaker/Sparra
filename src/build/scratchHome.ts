import os from "node:os";
import path from "node:path";
import type { SparraConfig } from "../config.ts";
import { mergedBuildEnv, stringProcessEnv } from "./env.ts";

/**
 * `scratchHome` (evaluator only, off by default): point the judge's home-directory env keys into the
 * session's existing `sprj-*` scratch, so a judge exercising a CLI that installs into `~/…` writes a
 * throwaway home instead of the person's real one.
 *
 * Why: grading a unit whose feature writes `~/.claude/skills`, a Codex evaluator ran the built CLI
 * without a temporary `HOME` and installed a skill folder into the real one. The contract said to use
 * temporary folders; an instruction was the only barrier.
 *
 * What is redirected: `HOME`, `CLAUDE_CONFIG_DIR`, `XDG_{CONFIG,DATA,CACHE,STATE}_HOME`, and on macOS
 * `CFFIXED_USER_HOME` — with `HOME` alone, Foundation (`NSHomeDirectory()`,
 * `FileManager.homeDirectoryForCurrentUser`, `~` expansion, Application Support) still returns the
 * REAL home, so a Swift CLI would have written the real `~/.claude` anyway. The home lives under the
 * scratch's `tmp/` (the dir Codex's workspace-write sandbox makes writable), starts EMPTY apart from
 * the subdirs below, and goes away with the scratch. No credential is ever copied into it.
 *
 * Per backend (DECIDED — see docs/backends.md):
 *   - Codex → `isolated`: the session env gets the scratch keys; `CODEX_HOME` stays on the real one
 *     (an existing value is kept, else `<real HOME>/.codex`), because without it `codex login status`
 *     reports "Not logged in" under a moved HOME.
 *   - Claude, agy (and any other backend) → `gates-only`: their CLIs may need the real home to sign
 *     in (the Claude CLI's macOS Keychain lookup, its `CLAUDE_CONFIG_DIR`), so the session env is left
 *     alone and the judge's own Bash sees the real home. Only the commands the RUNNER spawns — the
 *     evidence gates and the in-process exercise tool's `run_command` — get the scratch home, and the
 *     envelope says so in plain words (never a silent no-op).
 *
 * Not covered anywhere: `getpwuid` lookups, the Keychain, simulators/CoreSimulator, and any write
 * through an absolute path. `guardPaths` is the detector for those.
 *
 * Not command-bearing: this only redirects env values for commands that already run.
 */

/** Where the scratch home sits inside a scratch root (under `tmp/`, see the header). */
export const SCRATCH_HOME_REL = "tmp/home";

/** Sub-directories of the scratch home each redirected key points at. */
const HOME_KEYS = {
  CLAUDE_CONFIG_DIR: ".claude",
  XDG_CONFIG_HOME: ".config",
  XDG_DATA_HOME: ".local/share",
  XDG_CACHE_HOME: ".cache",
  XDG_STATE_HOME: ".local/state",
} as const;

/** The scratch sub-directories a scratch-home session needs (created with the scratch, re-created
 *  by `ensureScratch` on a retry). */
export const SCRATCH_HOME_SUBDIRS: readonly string[] = [
  SCRATCH_HOME_REL,
  ...Object.values(HOME_KEYS).map((sub) => `${SCRATCH_HOME_REL}/${sub}`),
];

/** Every env key the layer can set (stable order; `CFFIXED_USER_HOME` only on darwin). */
export const SCRATCH_HOME_ENV_KEYS = ["HOME", "CFFIXED_USER_HOME", ...Object.keys(HOME_KEYS)] as const;

/** How the evaluator SESSION's own commands were treated. */
export type ScratchHomeSession = "isolated" | "gates-only";

/** The envelope's `scratchHome` field: present whenever scratchHome was requested. */
export interface ScratchHomeReport {
  session: ScratchHomeSession;
  /** The runner's own commands (evidence gates, the exercise tool) — always isolated. */
  gates: "isolated";
  /** The backend of the attempt that actually ran. */
  backend: string;
  note?: string;
}

/** Pure: the home keys for a scratch root (no fs). */
export function scratchHomeEnvLayer(scratchDir: string, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const home = path.join(scratchDir, SCRATCH_HOME_REL);
  const out: Record<string, string> = { HOME: home };
  if (platform === "darwin") out.CFFIXED_USER_HOME = home;
  for (const [key, sub] of Object.entries(HOME_KEYS)) out[key] = path.join(home, sub);
  return out;
}

/** The env for a command the RUNNER spawns (evidence gate, baseline rerun, exercise tool): today's
 *  gate env (`process.env` < `build.env`) with the scratch home layered LAST, so `build.env` can't
 *  undo it. */
export function scratchHomeGateEnv(
  config: SparraConfig,
  scratchDir: string,
  opts: { platform?: NodeJS.Platform; src?: NodeJS.ProcessEnv } = {}
): Record<string, string> {
  const base = mergedBuildEnv(config, opts.src) ?? stringProcessEnv(opts.src);
  return { ...base, ...scratchHomeEnvLayer(scratchDir, opts.platform) };
}

/** How `backendId`'s session is treated (see the header). */
export function scratchHomeSessionMode(backendId: string): ScratchHomeSession {
  return backendId === "codex" ? "isolated" : "gates-only";
}

/**
 * The session env for one attempt on `backendId`: unchanged for a `gates-only` backend; for Codex the
 * scratch keys plus `CODEX_HOME` pinned to the real Codex home so the CLI stays signed in.
 */
export function scratchHomeSessionEnv(
  sessionEnv: Record<string, string>,
  scratchDir: string,
  backendId: string,
  opts: { platform?: NodeJS.Platform; realHome?: string } = {}
): Record<string, string> {
  if (scratchHomeSessionMode(backendId) !== "isolated") return sessionEnv;
  const realHome = opts.realHome ?? sessionEnv.HOME ?? os.homedir();
  return {
    ...sessionEnv,
    ...scratchHomeEnvLayer(scratchDir, opts.platform),
    CODEX_HOME: sessionEnv.CODEX_HOME ?? path.join(realHome, ".codex"),
  };
}

/** The `errors` line a `gates-only` run carries. */
export function scratchHomeGatesOnlyError(backendId: string): string {
  return (
    `scratchHome: only the commands Sparra runs were isolated on ${backendId} (the evidence gates and the exercise tool); ` +
    `the ${backendId} judge's own commands still saw the real home, because its CLI signs in through it. ` +
    `Add guardPaths to detect writes there.`
  );
}

/** The envelope field for an attempt that ran on `backendId`. */
export function scratchHomeReport(backendId: string): ScratchHomeReport {
  const session = scratchHomeSessionMode(backendId);
  return session === "isolated"
    ? { session, gates: "isolated", backend: backendId, note: "CODEX_HOME kept on the real Codex home so the CLI stays signed in" }
    : { session, gates: "isolated", backend: backendId, note: `the ${backendId} CLI may sign in through the real home, so its session keeps it` };
}

/** The effective setting: a per-run value (either way) wins over `evaluator.scratchHome`. */
export function resolveScratchHome(config: SparraConfig, perRun: boolean | undefined): boolean {
  return perRun ?? config.evaluator?.scratchHome ?? false;
}

/**
 * The closed role rule, enforced in core `runRole` (and surfaced earlier by the CLI validator and the
 * MCP adapter): `scratchHome` and `guardPaths` are evaluator-only — PRESENT on any other role (even
 * `scratchHome: false`) is an error before any spend. `cli` names the flags instead of the fields.
 */
export function validateEvaluatorHomeOptions(
  req: { roleKind: string; scratchHome?: boolean; guardPaths?: string[] },
  opts: { cli?: boolean } = {}
): void {
  const home = opts.cli ? "--scratch-home" : "scratchHome";
  const guard = opts.cli ? "--guard-path" : "guardPaths";
  if (req.roleKind !== "evaluator") {
    for (const [present, name] of [
      [req.scratchHome !== undefined, home],
      [req.guardPaths !== undefined, guard],
    ] as const) {
      if (present) throw new Error(`${name} is evaluator-only; rejected for "${req.roleKind}". Drop ${name}, or use an evaluator role.`);
    }
    return;
  }
  if (req.scratchHome !== undefined && typeof req.scratchHome !== "boolean") {
    throw new Error(`${home} must be a boolean (got ${JSON.stringify(req.scratchHome)})`);
  }
  if (req.guardPaths !== undefined) {
    if (!Array.isArray(req.guardPaths) || req.guardPaths.some((p) => typeof p !== "string" || !p.trim())) {
      throw new Error(`${guard} takes one or more non-empty paths (got ${JSON.stringify(req.guardPaths)})`);
    }
  }
}
