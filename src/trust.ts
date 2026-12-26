import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * `src/trust.ts` — the hash-pinned trust gate for repo-sourced `.sparra/config.yaml`.
 *
 * `config.yaml` is git-tracked (the `.sparra/.gitignore` allowlist), so a cloned repo or a PR branch
 * can carry config that Sparra would run AS THE OPERATOR with the full environment. The fields that
 * do that — `COMMAND_BEARING_FIELDS` — are hashed (canonical sha256 over their values AS WRITTEN in
 * the file, never the merged defaults) and the hash must be in a USER-LEVEL trust store outside the
 * repo before any command that loads the config for real work proceeds. A file that sets none of
 * them needs no trust (behavior unchanged). Trust is keyed by hash, not path, so the same approved
 * config in a unit/build worktree is trusted too; any edit to a command-bearing value changes the
 * hash and needs re-trust.
 *
 * The ONE enforcement point is `assertConfigTrusted`, called by `loadCtx` / `loadCtxForRole`
 * (`src/context.ts`); read-only/zero-spend surfaces opt out there with `allowUntrusted`.
 */

/**
 * The config fields whose values Sparra executes (or injects into every spawned process).
 *
 * `exercise.ios.simulatorEnv` is here because it picks the NAME of a variable injected into every
 * gate and session of a reserved run: a key like `XCODE_XCCONFIG_FILE` pointed at a repo file named
 * like a simulator could change what xcodebuild runs. `exercise.ios.simulators` is NOT: it is inert,
 * charset-validated data that must match a real simulator on this Mac, and Sparra executes no part of it.
 */
export const COMMAND_BEARING_FIELDS = [
  "scriptHooks",
  "build.verifyCommands",
  "build.env",
  "format.command",
  "measure.command",
  "exercise.existingTestCommand",
  "exercise.web.startCommand",
  "exercise.ios.simulatorEnv",
] as const;

export type CommandBearingField = (typeof COMMAND_BEARING_FIELDS)[number];

/** Bumped only if the canonical form changes (re-trust needed then, by construction). */
const HASH_FORMAT = "sparra-config-trust/v1";

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function valueAt(parsed: unknown, dotted: string): unknown {
  let cur: unknown = parsed;
  for (const key of dotted.split(".")) {
    if (!isPlainObject(cur) || !Object.prototype.hasOwnProperty.call(cur, key)) return undefined;
    cur = cur[key];
  }
  return cur;
}

/**
 * Does a written value actually carry something to run? Absent/null, a blank string, an empty list
 * and an empty map carry nothing (the init-written `format.command: ""` / `build.env: {}` /
 * `scriptHooks: {}`). `scriptHooks` counts only when some event lists a hook. Anything else —
 * including a malformed value — counts (fail closed).
 */
function isSet(field: CommandBearingField, v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === "string") return v.trim() !== "";
  if (Array.isArray(v)) return v.length > 0;
  if (isPlainObject(v)) {
    if (field === "scriptHooks") return Object.values(v).some((specs) => !(Array.isArray(specs) && specs.length === 0));
    return Object.keys(v).length > 0;
  }
  return true;
}

/** The command-bearing subset of a parsed config file: only the fields the FILE sets, as written. */
export function commandBearingSubset(parsed: unknown): Partial<Record<CommandBearingField, unknown>> {
  const out: Partial<Record<CommandBearingField, unknown>> = {};
  for (const field of COMMAND_BEARING_FIELDS) {
    const v = valueAt(parsed, field);
    if (isSet(field, v)) out[field] = v;
  }
  return out;
}

/** JSON with object keys sorted at every depth (arrays keep their order) — the canonical form. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (isPlainObject(v)) {
    const keys = Object.keys(v).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
  }
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  return JSON.stringify(v) ?? "null";
}

/** `sha256:<hex>` over the canonical subset, or null when the subset is empty (no trust needed). */
export function configTrustHash(subset: Partial<Record<CommandBearingField, unknown>>): string | null {
  if (!Object.keys(subset).length) return null;
  const digest = createHash("sha256").update(canonicalJson({ format: HASH_FORMAT, fields: subset })).digest("hex");
  return `sha256:${digest}`;
}

// ── The user-level trust store ──

/** `SPARRA_TRUST_FILE`, else `$XDG_CONFIG_HOME/sparra/trust.json`, else `~/.config/sparra/trust.json`. */
export function trustStorePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.SPARRA_TRUST_FILE;
  if (override && override.trim()) return path.resolve(override);
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), ".config");
  return path.join(base, "sparra", "trust.json");
}

export interface TrustEntry {
  hash: string;
  trustedAt: string;
  /** The config path it was approved from (informational only — trust is keyed by `hash`). */
  config?: string;
  fields?: string[];
}

interface TrustStoreFile {
  version: 1;
  trusted: TrustEntry[];
}

type StoreRead = { ok: true; store: TrustStoreFile } | { ok: false; error: string };

function readStore(file: string): StoreRead {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, store: { version: 1, trusted: [] } };
    return { ok: false, error: `cannot read trust store ${file}: ${(e as Error).message}` };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainObject(parsed) || !Array.isArray(parsed.trusted)) throw new Error("expected {version, trusted: [...]}");
    const trusted = parsed.trusted.filter(
      (e): e is TrustEntry => isPlainObject(e) && typeof e.hash === "string" && typeof e.trustedAt === "string"
    );
    return { ok: true, store: { version: 1, trusted } };
  } catch (e) {
    return { ok: false, error: `trust store ${file} is corrupt (${(e as Error).message})` };
  }
}

function writeStore(file: string, store: TrustStoreFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Is `hash` in the store? A missing store is empty; an unreadable/corrupt one trusts nothing. */
export function isHashTrusted(hash: string, file = trustStorePath()): boolean {
  const r = readStore(file);
  return r.ok && r.store.trusted.some((e) => e.hash === hash);
}

/** Record `hash` (idempotent). Refuses to overwrite a corrupt store rather than drop its entries. */
export function recordTrust(hash: string, meta: { config?: string; fields?: string[] } = {}, file = trustStorePath()): void {
  const r = readStore(file);
  if (!r.ok) throw new Error(`${r.error} — fix or remove it, then re-run`);
  if (r.store.trusted.some((e) => e.hash === hash)) return;
  r.store.trusted.push({ hash, trustedAt: new Date().toISOString(), ...meta });
  writeStore(file, r.store);
}

/** Remove `hash`; returns whether an entry was removed. */
export function revokeTrust(hash: string, file = trustStorePath()): boolean {
  const r = readStore(file);
  if (!r.ok) throw new Error(`${r.error} — fix or remove it, then re-run`);
  const kept = r.store.trusted.filter((e) => e.hash !== hash);
  if (kept.length === r.store.trusted.length) return false;
  writeStore(file, { version: 1, trusted: kept });
  return true;
}

// ── The gate ──

export interface ConfigTrust {
  configPath: string;
  subset: Partial<Record<CommandBearingField, unknown>>;
  fields: CommandBearingField[];
  /** null when the file sets no command-bearing field (no trust needed). */
  hash: string | null;
  /** True when no trust is needed, or the hash is in the store. */
  trusted: boolean;
  storePath: string;
}

/** Evaluate a parsed config file (`undefined` = no file / empty file) against the trust store. */
export function evaluateConfigTrust(parsed: unknown, configPath: string, storePath = trustStorePath()): ConfigTrust {
  const subset = commandBearingSubset(parsed);
  const fields = COMMAND_BEARING_FIELDS.filter((f) => f in subset);
  const hash = configTrustHash(subset);
  const trusted = hash === null || isHashTrusted(hash, storePath);
  return { configPath, subset, fields, hash, trusted, storePath };
}

/** Thrown when a command-bearing config is not in the trust store. */
export class ConfigNotTrustedError extends Error {
  constructor(readonly trust: ConfigTrust) {
    super(
      `config not trusted: ${trust.configPath} sets command-bearing field(s) ${trust.fields.join(", ")} ` +
        `that Sparra would run as you, and this config (${trust.hash}) is not in your trust store (${trust.storePath}). ` +
        `Review it with \`sparra trust\`, then approve with \`sparra trust --yes\` (any edit to these fields needs re-trust).`
    );
    this.name = "ConfigNotTrustedError";
  }
}

/** The ONE trust assertion (`loadCtx` / `loadCtxForRole`): throws before any config command can run. */
export function assertConfigTrusted(parsed: unknown, configPath: string, storePath = trustStorePath()): void {
  const trust = evaluateConfigTrust(parsed, configPath, storePath);
  if (!trust.trusted) throw new ConfigNotTrustedError(trust);
}
