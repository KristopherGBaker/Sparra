import child_process from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { acceptArgv } from "./helpers/argvAcceptance.ts";
import { roleRequestFromFlags, validateRoleRunFlags } from "../src/phases/role.ts";
import { parse } from "../src/util/args.ts";
import { resumeHintFor } from "../src/build/roleRun.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import { buildRoleSpec } from "../conductors/http/handlers/role.ts";

/**
 * `test/argvAcceptance.test.ts` — proves every role-run spec builder's argv (the bridge `/role`
 * handler) is ACCEPTED by the real
 * CLI parser + pre-model role-run validation layer, in-process and spend-free, via the seam in
 * `test/helpers/argvAcceptance.ts`. Includes the mutation-check for the historical missing-`--brief`
 * bug. Zero subprocess/model calls; the only FS writes are the revision-brief a builder legitimately
 * writes into a tmp dir.
 */

let tmp: string;
let briefPath: string;
let contractPath: string;
let holdoutPath: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "argv-accept-"));
  briefPath = path.join(tmp, "brief.md");
  contractPath = path.join(tmp, "contract.md");
  holdoutPath = path.join(tmp, "holdout.md");
  fs.writeFileSync(briefPath, "# Brief\nDo the thing.\n");
  fs.writeFileSync(contractPath, "# Contract\nAGREED\n");
  fs.writeFileSync(holdoutPath, "holdout assertions\n");
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Assert an argv is accepted; on failure surface the seam's reason for a readable diagnostic. */
function expectAccepted(argv: string[], label: string): void {
  const res = acceptArgv(argv, { root: tmp });
  expect(res.accepted, `${label} should be ACCEPTED but was rejected: ${res.reason}`).toBe(true);
}

describe("seam — pure, in-process, spend-free (assertion 1)", () => {
  it("accepts a valid generator role-run argv (fixture brief/contract) with zero subprocess/FS writes", () => {
    const spawn = vi.spyOn(child_process, "spawn");
    const spawnSync = vi.spyOn(child_process, "spawnSync");
    const execFile = vi.spyOn(child_process, "execFile");
    const writeSync = vi.spyOn(fs, "writeFileSync");

    const res = acceptArgv(
      ["role", "run", "--kind", "generator", "--brief", briefPath, "--contract", contractPath, "--json"],
      { root: tmp },
    );

    expect(res.accepted).toBe(true);
    expect(res.kind).toBe("generator");
    expect(spawn).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
    expect(writeSync).not.toHaveBeenCalled();

    spawn.mockRestore();
    spawnSync.mockRestore();
    execFile.mockRestore();
    writeSync.mockRestore();
  });
});

describe("seam — contrasting negatives (assertion 2)", () => {
  it("rejects an invalid --kind", () => {
    const res = acceptArgv(["role", "run", "--kind", "bogus", "--brief", briefPath], { root: tmp });
    expect(res.accepted).toBe(false);
    expect(res.reason).toMatch(/--kind must be one of/);
  });

  it("rejects a contract-evaluator argv missing --brief/--brief-text (reason names the brief rule)", () => {
    const res = acceptArgv(
      ["role", "run", "--kind", "contract-evaluator", "--contract", contractPath, "--json"],
      { root: tmp },
    );
    expect(res.accepted).toBe(false);
    expect(res.reason).toMatch(/provide a brief/);
  });

  it("rejects an unsupported command shape (not `role run` / `eval`)", () => {
    const res = acceptArgv(["conduct", "do something"], { root: tmp });
    expect(res.accepted).toBe(false);
    expect(res.reason).toMatch(/unsupported command/);
  });

  it("ACCEPTS --prior-critique for a contract-generator but REJECTS it for a generator (U1 assertion 6)", () => {
    const accepted = acceptArgv(
      ["role", "run", "--kind", "contract-generator", "--brief", briefPath, "--contract", contractPath, "--prior-critique", contractPath, "--json"],
      { root: tmp },
    );
    expect(accepted.accepted, `contract-generator + --prior-critique should be accepted: ${accepted.reason}`).toBe(true);
    const rejected = acceptArgv(
      ["role", "run", "--kind", "generator", "--brief", briefPath, "--contract", contractPath, "--prior-critique", contractPath, "--json"],
      { root: tmp },
    );
    expect(rejected.accepted).toBe(false);
    expect(rejected.reason).toMatch(/prior-critique/);
  });
});

describe("seam — eval alias normalization shared with cli.ts (assertion 4)", () => {
  it("accepts `eval [dir] --contract … --json` as kind=evaluator with positional→workspace", () => {
    const res = acceptArgv(["eval", ".", "--contract", contractPath, "--json"], { root: tmp });
    expect(res.accepted).toBe(true);
    expect(res.kind).toBe("evaluator");
  });

  it("an evaluator via `eval` alias needs no brief (evaluator-exempt)", () => {
    const res = acceptArgv(["eval", tmp, "--json"], { root: tmp });
    expect(res.accepted).toBe(true);
    expect(res.kind).toBe("evaluator");
  });
});

describe("seam — U2 F2 `--report` (evaluator-only) (assertion 8)", () => {
  const reportPath = path.join(os.tmpdir(), "argv-report.md"); // existence not checked at validation

  it("`role run --kind evaluator … --report <p>` is ACCEPTED by the real parser + validator", () => {
    const res = acceptArgv(
      ["role", "run", "--kind", "evaluator", "--contract", contractPath, "--report", reportPath, "--json"],
      { root: tmp },
    );
    expect(res.accepted, `evaluator --report should be accepted: ${res.reason}`).toBe(true);
    expect(res.kind).toBe("evaluator");
  });

  it("`eval … --report <p>` (alias) is ACCEPTED", () => {
    const res = acceptArgv(["eval", tmp, "--report", reportPath, "--json"], { root: tmp });
    expect(res.accepted, `eval --report should be accepted: ${res.reason}`).toBe(true);
    expect(res.kind).toBe("evaluator");
  });

  it("the SAME `--report` on `--kind generator` is REJECTED (evaluator-only), naming the rule", () => {
    const res = acceptArgv(
      ["role", "run", "--kind", "generator", "--brief-text", "build it", "--report", reportPath, "--json"],
      { root: tmp },
    );
    expect(res.accepted).toBe(false);
    expect(res.reason).toMatch(/reportPath is the generator-report channel for an evaluator run only/i);
  });
});

describe("bridge role handler builder — every emitted argv accepted (assertion 7)", () => {
  it("buildRoleSpec argv (generator, briefPath) accepted", () => {
    const { spec } = buildRoleSpec(
      { workspace: tmp, kind: "generator", briefPath, contractPath },
      [tmp],
    );
    expectAccepted(spec.args, "bridge buildRoleSpec generator");
  });

  it("buildRoleSpec argv (evaluator, inline brief→--brief-text + holdout) accepted", () => {
    const { spec } = buildRoleSpec(
      { workspace: tmp, kind: "evaluator", brief: "do the thing", contractPath, holdoutPath },
      [tmp],
    );
    expect(spec.args).toContain("--brief-text");
    expectAccepted(spec.args, "bridge buildRoleSpec evaluator");
  });
});

describe("mutation-check — the historical missing-`--brief` bug is REJECTED (assertions 3, 8)", () => {
  it("a contract-evaluator argv WITHOUT --brief is rejected, naming the brief rule", () => {
    // The exact historical bad argv: a contract-evaluator spec shipped without `--brief` and the first
    // real run crashed at contract negotiation. The seam must catch it.
    const badArgv = [
      "role",
      "run",
      "--kind",
      "contract-evaluator",
      "--backend",
      "claude",
      "--model",
      "opus",
      "--contract",
      contractPath,
      "--json",
    ];
    const res = acceptArgv(badArgv, { root: tmp });
    expect(res.accepted).toBe(false);
    expect(res.reason).toMatch(/provide a brief/);

    // And the CORRECT argv (with --brief) IS accepted — proves this is a real discriminator, not an
    // always-reject harness.
    const goodArgv = [...badArgv];
    goodArgv.splice(goodArgv.indexOf("--contract"), 0, "--brief", briefPath);
    expect(acceptArgv(goodArgv, { root: tmp }).accepted).toBe(true);
  });
});

describe("--exercise-mechanism — accepted by the real parser + validation, an unknown value rejected", () => {
  it("role run and the eval alias accept every mechanism; a bogus or bare value is rejected pre-model", () => {
    for (const m of ["cli", "web", "ios", "computer-use", "custom"]) {
      expectAccepted(["role", "run", "--kind", "generator", "--brief", briefPath, "--exercise-mechanism", m, "--json"], `role run ${m}`);
      expectAccepted(["eval", tmp, "--contract", contractPath, "--exercise-mechanism", m], `eval ${m}`);
    }
    const bogus = acceptArgv(["eval", tmp, "--exercise-mechanism", "android"], { root: tmp });
    expect(bogus.accepted).toBe(false);
    expect(bogus.reason).toMatch(/--exercise-mechanism must be one of/);
    const bare = acceptArgv(["role", "run", "--kind", "evaluator", "--exercise-mechanism"], { root: tmp });
    expect(bare.accepted).toBe(false);
    expect(bare.reason).toMatch(/--exercise-mechanism must be one of/);
  });
});

describe("--evaluator-mode — accepted by the real parser + validation for an evaluator only", () => {
  it("eval and role run --kind evaluator accept a mode; a bogus, bare or non-evaluator use is rejected pre-model", () => {
    const ev = acceptArgv(["eval", "--evaluator-mode", "evidence"], { root: tmp });
    expect(ev.accepted, ev.reason).toBe(true);
    expect(ev.kind).toBe("evaluator");
    const rr = acceptArgv(["role", "run", "--kind", "evaluator", "--evaluator-mode", "inspect"], { root: tmp });
    expect(rr.accepted, rr.reason).toBe(true);
    for (const m of ["inspect", "evidence", "exercise", "auto"]) expectAccepted(["eval", tmp, "--evaluator-mode", m], `eval ${m}`);

    const bogus = acceptArgv(["eval", tmp, "--evaluator-mode", "bogus"], { root: tmp });
    expect(bogus.accepted).toBe(false);
    expect(bogus.reason).toMatch(/--evaluator-mode must be one of: inspect, evidence, exercise, auto/);
    const bare = acceptArgv(["role", "run", "--kind", "evaluator", "--evaluator-mode"], { root: tmp });
    expect(bare.accepted).toBe(false);
    expect(bare.reason).toMatch(/--evaluator-mode must be one of/);
    const reviewer = acceptArgv(["role", "run", "--kind", "reviewer", "--brief-text", "x", "--evaluator-mode", "evidence"], { root: tmp });
    expect(reviewer.accepted).toBe(false);
    expect(reviewer.reason).toMatch(/evaluatorMode is evaluator-only/);
  });
});

describe("--addendum (fs-plumbing #13)", () => {
  it("is accepted on role run and the eval alias, and forwarded onto the request", () => {
    expectAccepted(["role", "run", "--kind", "generator", "--brief-text", "x", "--addendum", "y"], "role run --addendum");
    expectAccepted(["eval", ".", "--addendum", "y"], "eval --addendum");
    const req = roleRequestFromFlags({} as never, "generator", { addendum: "use simulator B" }, { briefText: "x" });
    expect(req.addendum).toBe("use simulator B");
    expect(roleRequestFromFlags({} as never, "generator", { addendum: true }, { briefText: "x" })).not.toHaveProperty("addendum");
  });

  it("over the 4096-byte cap is rejected before launch", () => {
    const res = acceptArgv(["role", "run", "--kind", "generator", "--brief-text", "x", "--addendum", "z".repeat(4097)], { root: tmp });
    expect(res.accepted).toBe(false);
    expect(res.reason).toMatch(/4096-byte cap/);
  });
});

describe("--baseline-failing-gates (T8: evaluator-only, requires --eval-base) through the real parser", () => {
  // `--eval-base HEAD` is resolved pre-launch, so the accepted cases need a real repo with a HEAD.
  let repo: string;
  beforeAll(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "argv-accept-repo-"));
    const g = (...args: string[]) => child_process.execFileSync("git", args, { cwd: repo, stdio: "pipe" });
    g("init", "-q");
    g("-c", "user.email=t@example.com", "-c", "user.name=T", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-q", "-m", "init");
  }, 30_000);
  afterAll(() => fs.rmSync(repo, { recursive: true, force: true }));

  it("A16: role run --kind evaluator --baseline-failing-gates --eval-base HEAD is accepted and forwarded", () => {
    const res = acceptArgv(["role", "run", "--kind", "evaluator", "--brief-text", "grade", "--baseline-failing-gates", "--eval-base", "HEAD"], { root: repo });
    expect(res.accepted, res.reason).toBe(true);
    const req = roleRequestFromFlags({} as never, "evaluator", { "baseline-failing-gates": true, "eval-base": "HEAD" }, { briefText: "grade" });
    expect(req.baselineFailingGates).toBe(true);
    expect(roleRequestFromFlags({} as never, "evaluator", {}, { briefText: "grade" }).baselineFailingGates).toBeUndefined();
  });

  it("A16: role run --kind generator --baseline-failing-gates is rejected, naming the evaluator-only rule", () => {
    const res = acceptArgv(["role", "run", "--kind", "generator", "--brief-text", "x", "--baseline-failing-gates"], { root: repo });
    expect(res.accepted).toBe(false);
    expect(res.reason).toMatch(/baselineFailingGates is evaluator-only/);
  });

  it("A16b: role run --kind evaluator --baseline-failing-gates without --eval-base is rejected", () => {
    const res = acceptArgv(["role", "run", "--kind", "evaluator", "--brief-text", "grade", "--baseline-failing-gates"], { root: repo });
    expect(res.accepted).toBe(false);
    expect(res.reason).toMatch(/requires evalBaseRef/);
  });

  it("A16b: eval . --baseline-failing-gates --eval-base HEAD is accepted (and eval <repo> likewise)", () => {
    // `.` is the process cwd — this checkout, a git tree with a HEAD.
    const dot = acceptArgv(["eval", ".", "--baseline-failing-gates", "--eval-base", "HEAD"], { root: repo });
    expect(dot.accepted, dot.reason).toBe(true);
    expect(dot.kind).toBe("evaluator");
    const dir = acceptArgv(["eval", repo, "--baseline-failing-gates", "--eval-base", "HEAD"], { root: repo });
    expect(dir.accepted, dir.reason).toBe(true);
  });
});

describe("rr-report: a limit-stopped run's resumeHint.cliArgs are accepted by the real CLI", () => {
  it("role run --kind generator --brief f ...cliArgs → accepted, resumeSessionId s-1, resumeBackend claude", () => {
    const hint = resumeHintFor({ kind: "usage", resetAt: 1767225600000, raw: "limited" }, "s-1", "claude")!;
    const argv = ["role", "run", "--kind", "generator", "--brief", briefPath, ...hint.cliArgs];
    expectAccepted(argv, "resume hint argv");
    const { flags } = parse(argv);
    const req = validateRoleRunFlags(
      { root: tmp, paths: new Paths(tmp), config: defaultConfig(), store: StateStore.create(new Paths(tmp), "greenfield") },
      flags
    );
    expect(req.resumeSessionId).toBe("s-1");
    expect(req.resumeBackend).toBe("claude");
  });
});

describe("rr-inputs — --extra-input (any role) and --existing-test-command (evaluator only)", () => {
  const ctxFor = () => ({ root: tmp, paths: new Paths(tmp), config: defaultConfig(), store: StateStore.create(new Paths(tmp), "greenfield") });

  it("repeatable --extra-input is accepted and parses to extraInputs [A, B], for a contract-generator and an evaluator", () => {
    const argv = ["role", "run", "--kind", "contract-generator", "--brief", briefPath, "--extra-input", "A", "--extra-input", "B", "--json"];
    expectAccepted(argv, "role run --extra-input ×2");
    expect(validateRoleRunFlags(ctxFor(), parse(argv).flags).extraInputs).toEqual(["A", "B"]);
    expectAccepted(["role", "run", "--kind", "evaluator", "--extra-input", "A", "--json"], "evaluator --extra-input");
    expect(validateRoleRunFlags(ctxFor(), parse(["role", "run", "--kind", "evaluator", "--extra-input", "A"]).flags).extraInputs).toEqual(["A"]);
    const bare = acceptArgv(["role", "run", "--kind", "generator", "--brief", briefPath, "--extra-input"], { root: tmp });
    expect(bare.accepted).toBe(false);
  });

  it("eval --existing-test-command is accepted; \"\" is kept; the bare flag and a non-evaluator kind are rejected", () => {
    expectAccepted(["eval", ".", "--existing-test-command", "npm test"], "eval --existing-test-command");
    const { flags } = parse(["eval", ".", "--existing-test-command", "npm test"]);
    expect(validateRoleRunFlags(ctxFor(), { ...flags, kind: "evaluator" }).existingTestCommand).toBe("npm test");
    const empty = parse(["role", "run", "--kind", "evaluator", "--existing-test-command", ""]);
    expect(empty.flags["existing-test-command"]).toBe("");
    expect(validateRoleRunFlags(ctxFor(), empty.flags).existingTestCommand).toBe("");
    expect(acceptArgv(["eval", ".", "--existing-test-command"], { root: tmp }).accepted).toBe(false);
    expect(() => validateRoleRunFlags(ctxFor(), parse(["role", "run", "--kind", "evaluator", "--existing-test-command"]).flags)).toThrow(/needs one value/);
    const gen = acceptArgv(["role", "run", "--kind", "generator", "--brief", briefPath, "--existing-test-command", "npm test"], { root: tmp });
    expect(gen.accepted).toBe(false);
    expect(gen.reason).toMatch(/existingTestCommand is evaluator-only/);
    expect(acceptArgv(["eval", ".", "--existing-test-command", "npm test; rm -rf ."], { root: tmp }).accepted).toBe(false);
  });

  it("the bridge maps extraInputs (each path-guarded) and existingTestCommand to flags the validator accepts", () => {
    const extra = path.join(tmp, "notes.md");
    fs.writeFileSync(extra, "notes\n");
    const { spec } = buildRoleSpec({ workspace: tmp, kind: "evaluator", extraInputs: [extra], existingTestCommand: "" }, [tmp]);
    const at = spec.args.indexOf("--extra-input");
    expect(fs.realpathSync(spec.args[at + 1]!)).toBe(fs.realpathSync(extra));
    expect(spec.args.slice(spec.args.indexOf("--existing-test-command"))).toEqual(["--existing-test-command", "", "--json"]);
    expectAccepted(spec.args, "bridge buildRoleSpec evaluator + rr-inputs");
    expect(() => buildRoleSpec({ workspace: tmp, kind: "evaluator", extraInputs: ["/etc/passwd"] }, [tmp])).toThrow();
  });
});

describe("fk-unrun — --conductor-evidence / --conductor-evidence-commit (evaluator only, no file I/O)", () => {
  const ctxFor = () => ({ root: tmp, paths: new Paths(tmp), config: defaultConfig(), store: StateStore.create(new Paths(tmp), "greenfield") });

  it("role run and eval accept the flags and map them, in order, onto the request", () => {
    const argv = ["role", "run", "--kind", "evaluator", "--conductor-evidence", "a.log", "--conductor-evidence", "b.log", "--conductor-evidence-commit", "abc1234"];
    expectAccepted(argv, "role run --conductor-evidence ×2 + commit");
    const req = validateRoleRunFlags(ctxFor(), parse(argv).flags);
    expect(req.conductorEvidence).toEqual(["a.log", "b.log"]);
    expect(req.conductorEvidenceCommit).toBe("abc1234");
    const ev = ["eval", "--conductor-evidence", "a.log"];
    expectAccepted(ev, "eval --conductor-evidence");
    expect(validateRoleRunFlags(ctxFor(), { ...parse(ev).flags, kind: "evaluator" }).conductorEvidence).toEqual(["a.log"]);
    // Absent → no new request keys.
    const plain = validateRoleRunFlags(ctxFor(), parse(["role", "run", "--kind", "evaluator"]).flags);
    expect("conductorEvidence" in plain || "conductorEvidenceCommit" in plain).toBe(false);
  });

  it.each([
    [["role", "run", "--kind", "generator", "--brief-text", "x", "--conductor-evidence", "a.log"], /conductorEvidence \(--conductor-evidence\) is evaluator-only; rejected for "generator"/],
    [["role", "run", "--kind", "evaluator", "--conductor-evidence"], /--conductor-evidence needs a log file path/],
    [["role", "run", "--kind", "evaluator", "--conductor-evidence", "a.log", "--conductor-evidence"], /--conductor-evidence needs a log file path/],
    [["role", "run", "--kind", "evaluator", "--conductor-evidence", "a.log", "--conductor-evidence-commit"], /--conductor-evidence-commit needs one value/],
    [["role", "run", "--kind", "evaluator", "--conductor-evidence-commit", "abc1234"], /needs conductorEvidence \(--conductor-evidence <file>\)/],
    [["role", "run", "--kind", "evaluator", "--conductor-evidence", "a.log", "--conductor-evidence-commit", "not-a-sha"], /must be a commit sha/],
    [["eval", "--conductor-evidence", "a.log", "--conductor-evidence-commit", "abc12"], /must be a commit sha/],
  ])("rejects %j", (argv, reason) => {
    const r = acceptArgv(argv, { root: tmp });
    expect(r.accepted).toBe(false);
    expect(r.reason).toMatch(reason);
  });
});

describe("rr-home: --scratch-home / --guard-path through the real parser", () => {
  const root = os.tmpdir();
  const ctxOf = () => ({ root, paths: new Paths(root), config: defaultConfig(), store: StateStore.create(new Paths(root), "greenfield") });
  const flagsTail = ["--scratch-home", "--guard-path", "~/.claude/skills", "--guard-path", "/tmp/x"];

  for (const argv of [["role", "run", "--kind", "evaluator", ...flagsTail], ["eval", root, ...flagsTail]]) {
    it(`${argv[0]}: accepted, scratchHome true and both guard paths on the request`, () => {
      expect(acceptArgv(argv, { root }).accepted).toBe(true);
      const { positionals, flags } = parse(argv);
      const req = validateRoleRunFlags(ctxOf(), argv[0] === "eval" ? { ...flags, kind: "evaluator", workspace: positionals[1]! } : flags);
      expect(req.scratchHome).toBe(true);
      expect(req.guardPaths).toEqual(["~/.claude/skills", "/tmp/x"]);
    });
  }

  for (const kind of ["generator", "reviewer", "contract-evaluator"]) {
    for (const flag of [["--scratch-home"], ["--guard-path", "/tmp/x"]]) {
      it(`${kind} ${flag[0]} is rejected naming the flag`, () => {
        const r = acceptArgv(["role", "run", "--kind", kind, "--brief-text", "b", ...flag], { root });
        expect(r.accepted).toBe(false);
        expect(r.reason).toContain(`${flag[0]} is evaluator-only`);
      });
    }
  }

  it("a bare --guard-path and a valued --scratch-home are rejected", () => {
    expect(acceptArgv(["role", "run", "--kind", "evaluator", "--guard-path"], { root }).reason).toMatch(/--guard-path takes a path/);
    expect(acceptArgv(["role", "run", "--kind", "evaluator", "--scratch-home", "false"], { root }).reason).toMatch(/--scratch-home takes no value/);
  });
});
