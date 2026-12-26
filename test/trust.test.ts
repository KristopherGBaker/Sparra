import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Never a live model/probe: every session + the auto-permission probe are recording spies. The gate
// must refuse BEFORE any of them (or any command function) is reached.
const sessionCalls: unknown[] = [];
const probeCalls: unknown[] = [];
vi.mock("../src/sdk/session.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/sdk/session.ts")>();
  return {
    ...orig,
    runSession: vi.fn(async (p: unknown) => {
      sessionCalls.push(p);
      throw new Error("runSession must not be reached in trust tests");
    }),
  };
});
vi.mock("../src/sdk/guard.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/sdk/guard.ts")>();
  return {
    ...orig,
    ensureAutoProbed: vi.fn(async (...a: unknown[]) => {
      probeCalls.push(a);
    }),
  };
});
// Command functions are spies (never the real body) so "refused before the command runs" is provable.
vi.mock("../src/phases/role.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/phases/role.ts")>();
  return { ...orig, cmdRoleRun: vi.fn(async () => {}) };
});

import { runCli } from "../src/cli.ts";
import { cmdRoleRun } from "../src/phases/role.ts";
import { loadCtx, loadCtxForRole } from "../src/context.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { cmdInit } from "../src/phases/init.ts";
import { cmdTrust, trustWrittenConfig } from "../src/phases/trust.ts";
import { handleRunRole } from "../src/mcp/runRoleServer.ts";
import {
  COMMAND_BEARING_FIELDS,
  ConfigNotTrustedError,
  commandBearingSubset,
  configTrustHash,
  evaluateConfigTrust,
  isHashTrusted,
  trustStorePath,
} from "../src/trust.ts";
import YAML from "yaml";

const SETUP_STORE = process.env.SPARRA_TRUST_FILE;
let store: string;
const dirs: string[] = [];

function tmp(prefix = "sparra-trust-"): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

beforeEach(() => {
  store = path.join(tmp("sparra-truststore-"), "nested", "trust.json");
  process.env.SPARRA_TRUST_FILE = store;
  sessionCalls.length = 0;
  probeCalls.length = 0;
  vi.mocked(cmdRoleRun).mockClear();
});

afterEach(() => {
  process.env.SPARRA_TRUST_FILE = SETUP_STORE;
  process.exitCode = 0;
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** An initialized project (state.json) whose config.yaml is `yaml`. */
async function project(yaml: string, dir = tmp()): Promise<{ dir: string; paths: Paths }> {
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  await StateStore.create(paths, "greenfield").save();
  fs.writeFileSync(paths.config, yaml);
  return { dir, paths };
}

function hookYaml(marker: string): string {
  const hook = JSON.stringify([`touch ${marker}`]);
  return `scriptHooks:\n  onPhaseStart: ${hook}\n  onRunStart: ${hook}\n  onUnitStart: ${hook}\nbuild:\n  maxRoundsPerItem: 4\n`;
}

/** Run `fn` with stdout captured (returned), so CLI output doesn't flood the runner. */
async function captured<T>(fn: () => Promise<T>): Promise<{ value: T; out: string }> {
  const orig = process.stdout.write;
  let out = "";
  process.stdout.write = ((chunk: unknown) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    return { value: await fn(), out };
  } finally {
    process.stdout.write = orig;
  }
}

async function expectUntrusted(p: Promise<unknown>): Promise<ConfigNotTrustedError> {
  const e = await p.then(
    () => null,
    (x: unknown) => x
  );
  expect(e).toBeInstanceOf(ConfigNotTrustedError);
  const msg = (e as Error).message;
  expect(msg).toContain("scriptHooks");
  expect(msg).toContain("sparra trust");
  return e as ConfigNotTrustedError;
}

describe("trust store location", () => {
  it("SPARRA_TRUST_FILE overrides; else $XDG_CONFIG_HOME/sparra/trust.json; else ~/.config/sparra/trust.json", () => {
    expect(trustStorePath({ SPARRA_TRUST_FILE: "/x/t.json" })).toBe("/x/t.json");
    expect(trustStorePath({ XDG_CONFIG_HOME: "/xdg" })).toBe("/xdg/sparra/trust.json");
    expect(trustStorePath({})).toBe(path.join(os.homedir(), ".config", "sparra", "trust.json"));
    // The vitest setup never lets a test touch the real store.
    expect(SETUP_STORE).toBeTruthy();
    expect(SETUP_STORE).not.toBe(path.join(os.homedir(), ".config", "sparra", "trust.json"));
    expect(trustStorePath()).toBe(store);
  });
});

describe("A1 — an untrusted command-bearing config is refused before any config command runs", () => {
  it("loadCtx / loadCtxForRole refuse it; the error names the fields and `sparra trust`", async () => {
    const marker = path.join(tmp(), "marker");
    const { dir } = await project(hookYaml(marker));
    await expectUntrusted(loadCtx(dir));
    await expectUntrusted(loadCtxForRole(dir, { deferAutoProbe: true }));
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(store)).toBe(false);
  });

  it("each consumer refuses through its real entry: a hookable phase, role run, eval, MCP run_role", async () => {
    const marker = path.join(tmp(), "marker");
    const { dir } = await project(hookYaml(marker));
    await captured(async () => {
      await expectUntrusted(runCli(["freeze", "--root", dir])); // hookable phase (onPhaseStart would touch)
      await expectUntrusted(runCli(["build", "--root", dir]));
      await expectUntrusted(runCli(["role", "run", "--kind", "evaluator", "--brief-text", "grade it", "--root", dir]));
      await expectUntrusted(runCli(["eval", dir, "--root", dir]));
    });
    const runRoleFn = vi.fn();
    const autoProbeFn = vi.fn();
    const mcp = await handleRunRole(dir, { roleKind: "evaluator", brief: "grade it" }, undefined, { runRoleFn, autoProbeFn });
    expect(mcp.isError).toBe(true);
    expect(mcp.content[0]!.text).toMatch(/config not trusted.*scriptHooks.*sparra trust/s);

    expect(runRoleFn).not.toHaveBeenCalled();
    expect(autoProbeFn).not.toHaveBeenCalled();
    expect(vi.mocked(cmdRoleRun)).not.toHaveBeenCalled();
    expect(sessionCalls).toHaveLength(0);
    expect(probeCalls).toHaveLength(0);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("every command-bearing field alone triggers the gate (and is named)", async () => {
    const samples: Record<string, string> = {
      scriptHooks: "scriptHooks:\n  onRunStart: ['echo hi']\n",
      "build.verifyCommands": "build:\n  verifyCommands: ['make evil']\n",
      "build.env": "build:\n  env:\n    MY_FLAG: '1'\n",
      "format.command": "format:\n  command: 'prettier --write {file}'\n",
      "measure.command": "measure:\n  command: 'npm run qa'\n",
      "exercise.existingTestCommand": "exercise:\n  existingTestCommand: 'npm test'\n",
      "exercise.web.startCommand": "exercise:\n  web:\n    startCommand: 'npm start'\n",
      "exercise.ios.simulatorEnv": "exercise:\n  ios:\n    simulatorEnv: MY_SIM\n",
    };
    expect(Object.keys(samples).sort()).toEqual([...COMMAND_BEARING_FIELDS].sort());
    for (const [field, yaml] of Object.entries(samples)) {
      const { dir } = await project(yaml);
      const e = await loadCtx(dir).then(() => null, (x: unknown) => x as Error);
      expect(e, field).toBeInstanceOf(ConfigNotTrustedError);
      expect(e!.message).toContain(field);
    }
  });
});

describe("A2 — `sparra trust --yes` approves; command edits need re-trust; knob edits don't; --revoke", () => {
  it("trusted → loads and the hook runs; verifyCommands/format edits → untrusted; maxRounds edit → trusted", async () => {
    const marker = path.join(tmp(), "marker");
    const { dir, paths } = await project(hookYaml(marker));
    const yes = await captured(() => cmdTrust(dir, { yes: true }));
    expect(yes.value.action).toBe("trusted");
    expect(fs.existsSync(store)).toBe(true);
    await expect(loadCtx(dir)).resolves.toBeTruthy();

    // The phase's onPhaseStart hook now really runs (no PLAN.md → the freeze body is a no-op).
    await captured(() => runCli(["freeze", "--root", dir]));
    expect(fs.existsSync(marker)).toBe(true);

    const base = fs.readFileSync(paths.config, "utf8");
    fs.writeFileSync(paths.config, base + "  verifyCommands: ['npm test', 'make extra']\n");
    await expectUntrusted(loadCtx(dir));
    fs.writeFileSync(paths.config, base + "format:\n  command: 'fmt {file}'\n");
    await expectUntrusted(loadCtx(dir));
    // A non-command knob changes nothing about trust.
    fs.writeFileSync(paths.config, base.replace("maxRoundsPerItem: 4", "maxRoundsPerItem: 9"));
    const ctx = await loadCtx(dir);
    expect(ctx.config.build.maxRoundsPerItem).toBe(9);

    const revoke = await captured(() => cmdTrust(dir, { revoke: true }));
    expect(revoke.value.action).toBe("revoked");
    await expectUntrusted(loadCtx(dir));
  });

  it("the hash covers values as written, canonically (key order / YAML layout don't matter)", () => {
    const a = YAML.parse("build:\n  env: { A: '1', B: '2' }\nscriptHooks:\n  onRunStart: ['x']\n");
    const b = YAML.parse("scriptHooks: { onRunStart: [x] }\nbuild:\n  env:\n    B: '2'\n    A: '1'\n");
    expect(configTrustHash(commandBearingSubset(a))).toBe(configTrustHash(commandBearingSubset(b)));
    const c = YAML.parse("build:\n  env: { A: '1', B: '3' }\nscriptHooks:\n  onRunStart: ['x']\n");
    expect(configTrustHash(commandBearingSubset(c))).not.toBe(configTrustHash(commandBearingSubset(a)));
    expect(configTrustHash(commandBearingSubset(a))).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("fk-queue A18: build.serialGates is not command-bearing — the subset has no serialGates key and the hash is unchanged", () => {
    const plain = YAML.parse("build:\n  verifyCommands: ['npm test']\n  env: { A: '1' }\n");
    const serial = YAML.parse("build:\n  verifyCommands: ['npm test']\n  env: { A: '1' }\n  serialGates: true\n");
    const subset = commandBearingSubset(serial);
    expect(Object.keys(subset).some((k) => k.includes("serialGates"))).toBe(false);
    expect(JSON.stringify(subset)).not.toContain("serialGates");
    expect(configTrustHash(subset)).toBe(configTrustHash(commandBearingSubset(plain)));
  });

  it("a corrupt trust store trusts nothing (fail closed) and is never overwritten by --yes", async () => {
    const { dir } = await project(hookYaml(path.join(tmp(), "m")));
    fs.mkdirSync(path.dirname(store), { recursive: true });
    fs.writeFileSync(store, "{not json");
    await expectUntrusted(loadCtx(dir));
    await expect(captured(() => cmdTrust(dir, { yes: true }))).rejects.toThrow(/corrupt/);
    expect(fs.readFileSync(store, "utf8")).toBe("{not json");
  });
});

describe("A3 — a config with no command-bearing field needs no trust (behavior unchanged)", () => {
  it("loads with an empty store, writes no entry, and keeps the default verifyCommands", async () => {
    const { dir } = await project(
      "build:\n  maxRoundsPerItem: 3\n  env: {}\n  verifyCommands: []\nformat:\n  command: ''\nmeasure:\n  command: '  '\nscriptHooks: {}\nexercise:\n  existingTestCommand: ''\n  web:\n    startCommand: ''\n"
    );
    // verifyCommands: [] replaces the default (as written, nothing to run) — still no trust needed.
    const ctx = await loadCtx(dir);
    expect(ctx.config.build.maxRoundsPerItem).toBe(3);
    expect(fs.existsSync(store)).toBe(false);

    const { dir: d2 } = await project("build:\n  maxRoundsPerItem: 2\nscriptHooks:\n  onRunStart: []\n");
    const ctx2 = await loadCtxForRole(d2, { deferAutoProbe: true });
    expect(ctx2.config.build.verifyCommands).toContain("npm test"); // the defaults' own commands don't count
    expect(evaluateConfigTrust(YAML.parse(fs.readFileSync(ctx2.paths.config, "utf8")), ctx2.paths.config).hash).toBeNull();
    expect(fs.existsSync(store)).toBe(false);
  });

  it("no config file at all → default config, no trust needed", async () => {
    const dir = tmp();
    await expect(loadCtxForRole(dir, { deferAutoProbe: true })).resolves.toBeTruthy();
    expect(fs.existsSync(store)).toBe(false);
  });
});

describe("A4 — trust is keyed by hash; the dry run writes nothing", () => {
  it("a byte-identical config in a second dir (a worktree) is trusted once the first is", async () => {
    const yaml = hookYaml(path.join(tmp(), "m"));
    const { dir: a } = await project(yaml);
    const { dir: b } = await project(yaml);
    await expectUntrusted(loadCtx(b));
    await captured(() => cmdTrust(a, { yes: true }));
    await expect(loadCtx(b)).resolves.toBeTruthy();
  });

  it("`sparra trust` with no flags prints the fields + hash + status and writes nothing", async () => {
    const { dir, paths } = await project(hookYaml(path.join(tmp(), "m")));
    const lines: string[] = [];
    const r = await cmdTrust(dir, {}, { write: (l) => lines.push(l) });
    const text = lines.join("\n");
    const expected = evaluateConfigTrust(YAML.parse(fs.readFileSync(paths.config, "utf8")), paths.config);
    expect(r.action).toBe("show");
    expect(text).toContain("scriptHooks");
    expect(text).toContain(expected.hash!);
    expect(text).toMatch(/NOT trusted/);
    expect(fs.existsSync(store)).toBe(false);
    // Via the CLI too.
    const cli = await captured(() => runCli(["trust", "--root", dir]));
    expect(cli.out).toContain(expected.hash!);
    expect(fs.existsSync(store)).toBe(false);
  });

  it("--yes together with --revoke is a usage error that writes nothing", async () => {
    const { dir } = await project(hookYaml(path.join(tmp(), "m")));
    const r = await cmdTrust(dir, { yes: true, revoke: true }, { write: () => {} });
    expect(r.action).toBe("usage-error");
    expect(fs.existsSync(store)).toBe(false);
  });
});

describe("A5 — init trusts only the config it writes; read-only commands work untrusted", () => {
  it("init in an empty repo records the hash of the config it wrote, so the gated loader accepts it", async () => {
    const dir = tmp();
    await captured(() => cmdInit(dir, {}));
    const paths = new Paths(dir);
    const trust = evaluateConfigTrust(YAML.parse(fs.readFileSync(paths.config, "utf8")), paths.config);
    expect(trust.hash).not.toBeNull(); // the written config lists the default verifyCommands
    expect(isHashTrusted(trust.hash!)).toBe(true);
    await expect(loadCtx(dir)).resolves.toBeTruthy();
  });

  it("init over a pre-existing command-bearing config (a clone) leaves it untrusted", async () => {
    const dir = tmp();
    const paths = new Paths(dir);
    fs.mkdirSync(path.dirname(paths.config), { recursive: true });
    fs.writeFileSync(paths.config, hookYaml(path.join(dir, "m")));
    await captured(() => cmdInit(dir, {}));
    expect(fs.readFileSync(paths.config, "utf8")).toContain("touch"); // untouched
    await expectUntrusted(loadCtx(dir));
    expect(fs.existsSync(store)).toBe(false);
  });

  it("a written config with no command-bearing field gets no trust entry", async () => {
    const dir = tmp();
    const paths = new Paths(dir);
    fs.mkdirSync(path.dirname(paths.config), { recursive: true });
    fs.writeFileSync(paths.config, "build:\n  maxRoundsPerItem: 2\n");
    const t = await trustWrittenConfig(paths);
    expect(t.hash).toBeNull();
    expect(fs.existsSync(store)).toBe(false);
  });

  it("status, trace, gc, worktree prune (dry run), conduct --list, trust and --help work untrusted and run nothing", async () => {
    const marker = path.join(tmp(), "marker");
    const { dir } = await project(hookYaml(marker));
    await captured(async () => {
      await runCli(["status", "--root", dir]);
      await runCli(["trace", "item-404", "--root", dir]);
      await runCli(["gc", "--json", "--root", dir]);
      await runCli(["worktree", "prune", "--merged", "--root", dir]);
      await runCli(["conduct", "--list", "--root", dir]);
      await runCli(["trust", "--root", dir]);
      await runCli(["build", "--help", "--root", dir]);
      await runCli(["help"]);
    });
    // A mutating housekeeping `--yes` stays gated (fail closed).
    await expectUntrusted(captured(() => runCli(["gc", "--yes", "--root", dir])));
    expect(fs.existsSync(marker)).toBe(false);
    expect(sessionCalls).toHaveLength(0);
    expect(probeCalls).toHaveLength(0);
    expect(fs.existsSync(store)).toBe(false);
  });
});
