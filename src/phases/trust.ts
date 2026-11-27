import { configFromParsed, readConfigSource } from "../config.ts";
import { Paths } from "../paths.ts";
import { evaluateConfigTrust, recordTrust, revokeTrust, trustStorePath, type ConfigTrust } from "../trust.ts";

/**
 * `sparra trust [--yes|--revoke]` — review and approve a repo's command-bearing `.sparra/config.yaml`
 * (see `src/trust.ts`). No flags is a DRY RUN: it prints the command-bearing fields with their
 * values, the config hash, and whether it is trusted, and writes nothing. `--yes` records the hash
 * in the user trust store; `--revoke` removes it. Never runs a config command.
 */
export interface TrustCmdOpts {
  yes?: boolean;
  revoke?: boolean;
}

export interface TrustCmdDeps {
  /** Output sink (default stdout) — injected by tests. */
  write?: (line: string) => void;
  /** Trust store path (default `trustStorePath()`: `SPARRA_TRUST_FILE` / XDG / `~/.config`). */
  storePath?: string;
}

export interface TrustCmdResult {
  ok: boolean;
  action: "show" | "trusted" | "already-trusted" | "revoked" | "not-trusted" | "no-trust-needed" | "usage-error";
  trust?: ConfigTrust;
}

export async function cmdTrust(root: string, opts: TrustCmdOpts = {}, deps: TrustCmdDeps = {}): Promise<TrustCmdResult> {
  const write = deps.write ?? ((line: string) => void process.stdout.write(line + "\n"));
  if (opts.yes && opts.revoke) {
    write("sparra trust: pass at most one of --yes / --revoke");
    process.exitCode = 1;
    return { ok: false, action: "usage-error" };
  }
  const paths = new Paths(root);
  const parsed = await readConfigSource(paths);
  // An invalid config (e.g. a denied build.env key) is never trusted — surface the config error.
  configFromParsed(parsed, paths.config);
  const trust = evaluateConfigTrust(parsed, paths.config, deps.storePath ?? trustStorePath());

  write(`config: ${paths.config}`);
  write(`trust store: ${trust.storePath}`);
  if (trust.hash === null) {
    write("No command-bearing fields are set — this config needs no trust.");
    return { ok: true, action: "no-trust-needed", trust };
  }
  write("Command-bearing fields (Sparra runs these as you):");
  for (const field of trust.fields) write(`  ${field}: ${JSON.stringify(trust.subset[field])}`);
  write(`hash: ${trust.hash}`);

  if (opts.yes) {
    if (trust.trusted) {
      write("status: already trusted");
      return { ok: true, action: "already-trusted", trust };
    }
    recordTrust(trust.hash, { config: paths.config, fields: trust.fields }, trust.storePath);
    write("status: trusted (recorded)");
    return { ok: true, action: "trusted", trust: { ...trust, trusted: true } };
  }
  if (opts.revoke) {
    const removed = revokeTrust(trust.hash, trust.storePath);
    write(removed ? "status: trust revoked" : "status: not trusted (nothing to revoke)");
    return { ok: true, action: removed ? "revoked" : "not-trusted", trust: { ...trust, trusted: false } };
  }
  write(trust.trusted ? "status: trusted" : "status: NOT trusted — review the values above, then run `sparra trust --yes`");
  return { ok: true, action: "show", trust };
}

/**
 * `sparra init` auto-trust: record the hash of a config file `init` itself JUST WROTE (never a
 * pre-existing one — a cloned config must be reviewed with `sparra trust`). A config with no
 * command-bearing fields needs, and gets, no entry.
 */
export async function trustWrittenConfig(paths: Paths, storePath = trustStorePath()): Promise<ConfigTrust> {
  const parsed = await readConfigSource(paths);
  const trust = evaluateConfigTrust(parsed, paths.config, storePath);
  if (trust.hash !== null && !trust.trusted) {
    recordTrust(trust.hash, { config: paths.config, fields: trust.fields }, storePath);
    return { ...trust, trusted: true };
  }
  return trust;
}
