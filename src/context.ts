import { configFromParsed, readConfigSource, type SparraConfig } from "./config.ts";
import { Paths } from "./paths.ts";
import { StateStore } from "./state.ts";
import { ensureAutoProbed } from "./sdk/guard.ts";
import { exists, stampFromDate } from "./util/io.ts";
import { assertConfigTrusted } from "./trust.ts";

/** The deferred auto-permission probe, injectable for tests (default: the real live SDK probe). */
export type ProbeAuto = (ctx: Ctx, persisted: boolean) => Promise<void>;
const defaultProbeAuto: ProbeAuto = (c, persisted) => ensureAutoProbed(c, { persist: persisted });

/** Trust-gate opt-out for read-only/zero-spend surfaces (`status`, `trace`, `gc`, `worktree prune`, …). */
export interface TrustGateOpts {
  /** Load an UNTRUSTED command-bearing config anyway — only for callers that never run a config command. */
  allowUntrusted?: boolean;
}

/**
 * Read the config file ONCE, validate it, and — unless `allowUntrusted` — refuse a command-bearing
 * config whose hash is not in the user trust store (`src/trust.ts`), BEFORE any caller can run a
 * hook, a verify/format/measure/exercise command, or inject `build.env`.
 */
async function loadTrustedConfig(root: string, opts: TrustGateOpts): Promise<SparraConfig> {
  const paths = new Paths(root);
  const parsed = await readConfigSource(paths);
  const config = configFromParsed(parsed, paths.config);
  if (!opts.allowUntrusted) assertConfigTrusted(parsed, paths.config);
  return config;
}

export interface Ctx {
  root: string;
  paths: Paths;
  config: SparraConfig;
  store: StateStore;
}

/** Load full context; throws if the project hasn't been `sparra init`-ed, or (unless
 *  `allowUntrusted`) when a command-bearing config is not trusted. */
export async function loadCtx(root: string, opts: TrustGateOpts = {}): Promise<Ctx> {
  // config.yaml lives at root/.sparra (independent of docsDir), so load it first
  // to learn the docs subfolder, then build Paths with it.
  const config = await loadTrustedConfig(root, opts);
  const paths = new Paths(root, config.docsDir);
  const store = await StateStore.load(paths);
  if (!store) {
    throw new Error(`Not a Sparra project (no .sparra/state.json). Run \`sparra init\` first.`);
  }
  return { root, paths, config, store };
}

/**
 * Load context for the STANDALONE role-runner surfaces (`sparra eval`, `sparra role
 * run`, the MCP `run_role` tool) — works in a repo with NO `.sparra/` directory,
 * without requiring `sparra init` first.
 *
 * Unlike `loadCtx` (which requires an initialized project for the full phase loop),
 * this never throws on a fresh repo: `loadConfig` already falls back to
 * `defaultConfig()` when `.sparra/config.yaml` is absent (and uses the file unchanged
 * when present), and built-in `DEFAULT_PROMPTS` cover any missing prompt files. When
 * there is no `.sparra/state.json` we synthesize an IN-MEMORY greenfield store — we do
 * NOT `save()` it or scaffold `.sparra/`, so a config-less read never litters the
 * user's repo root. (`.sparra/` may still be created LAZILY by a writer when the run
 * actually emits a trace/verdict — that's fine.)
 *
 * Like the build PHASE (`src/phases/build.ts`), this probes whether `auto` permission mode is
 * available so interactive writer roles get the richer model-classifier mode — but only when
 * `config.permission.mode` wants auto. The probe is cached in `state.autoSupported` when a real
 * `state.json` exists, and set IN MEMORY only (never persisted) for a synthesized greenfield
 * store, so a config-less read never litters `.sparra/`. Inject `opts.probeAuto` in tests to
 * stay offline (the default calls the live SDK probe via `ensureAutoProbed`).
 *
 * `opts.deferAutoProbe` SKIPS the probe at load time so the caller can run request validation FIRST
 * (the role-run surfaces do this — a rejected request must abort with ZERO model tokens, and the
 * probe is a live SDK `query`). The caller then runs `autoProbeCtx(ctx)` only for a valid request.
 *
 * Trust-gated like `loadCtx`: an untrusted command-bearing config throws before the probe or any
 * role/conduct work (`opts.allowUntrusted` is for the zero-spend housekeeping surfaces only).
 */
export async function loadCtxForRole(
  root: string,
  opts: { probeAuto?: ProbeAuto; deferAutoProbe?: boolean } & TrustGateOpts = {}
): Promise<Ctx> {
  const config = await loadTrustedConfig(root, opts);
  const paths = new Paths(root, config.docsDir);
  // An existing state.json is honored; otherwise an in-memory greenfield store (no save).
  const loaded = await StateStore.load(paths);
  const store = loaded ?? StateStore.create(paths, "greenfield");
  const ctx: Ctx = { root, paths, config, store };
  // Persist the probe result only when backed by a real state.json (else memory-only: no litter).
  if (!opts.deferAutoProbe) await (opts.probeAuto ?? defaultProbeAuto)(ctx, !!loaded);
  return ctx;
}

/**
 * Run the deferred auto-permission probe (see `loadCtxForRole` `deferAutoProbe`). The persist
 * decision mirrors load time: write to `state.json` only when a real one exists on disk (else the
 * synthesized greenfield store stays memory-only, so a config-less read never litters `.sparra/`).
 * Idempotent — `ensureAutoProbed` no-ops once `autoSupported` is known. Inject `opts.probeAuto` in
 * tests to stay offline.
 */
export async function autoProbeCtx(ctx: Ctx, opts: { probeAuto?: ProbeAuto } = {}): Promise<void> {
  await (opts.probeAuto ?? defaultProbeAuto)(ctx, exists(ctx.paths.state));
}

/** A run id / trace dir for a phase invocation. */
export function newRunId(prefix: string): string {
  return `${prefix}-${stampFromDate(new Date())}`;
}
