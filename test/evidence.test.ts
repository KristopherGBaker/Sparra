/**
 * Harness evidence bundle (`src/build/evidence.ts`): command assembly, the safety rule, status
 * derivation, caps and the pure renderer. Every runner/git/clock seam is injected — nothing spawns.
 */
import { describe, it, expect } from "vitest";
import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assembleEvidenceCommands,
  computeHarnessEvidence,
  defaultEvidenceDeps,
  noGateErrors,
  prepareHarnessEvidence,
  renderHarnessEvidence,
  EVIDENCE_OUTPUT_CAP,
  EVIDENCE_TOTAL_CAP,
  type EvidenceBundle,
  type EvidenceDeps,
  type EvidenceRunOpts,
} from "../src/build/evidence.ts";
import { runVerifyCommand, type ExecOutcome } from "../src/build/exec.ts";
import { Paths } from "../src/paths.ts";
import { StateStore } from "../src/state.ts";
import { defaultConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";

function makeCtx(mode: "greenfield" | "existing" = "greenfield"): Ctx {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-evidence-"));
  const paths = new Paths(dir);
  return { root: dir, paths, config: defaultConfig(), store: StateStore.create(paths, mode) };
}

const contract = (...cmds: string[]) =>
  `## Item\nx\n\n## I will verify by\n${cmds.map((c) => `- \`${c}\` → exit 0`).join("\n")}\n\n## Assertions\n1. y\n`;

type Outcome = Partial<Extract<ExecOutcome, { ran: true }>>;

/** A fake runner: per-command outcome (default exit 0), every call recorded. */
function fakeRunner(per: Record<string, Outcome | Error> = {}) {
  const calls: { workspace: string; command: string; opts: EvidenceRunOpts }[] = [];
  const fn: EvidenceDeps["runCommandFn"] = async (workspace, command, opts) => {
    calls.push({ workspace, command, opts });
    const o = per[command];
    if (o instanceof Error) throw o;
    return { ran: true, command, exitCode: 0, stdout: "", stderr: "", timedOut: false, ...o };
  };
  return { calls, fn };
}

const fixed = (over: Partial<EvidenceDeps> = {}): Partial<EvidenceDeps> => ({
  headFn: () => "abc1234",
  dirtyFn: () => false,
  nowFn: () => 1_700_000_000_000,
  ...over,
});

describe("assembleEvidenceCommands", () => {
  it("dedupes the contract commands and an equal suite command, first occurrence keeps its order", () => {
    const ctx = makeCtx("existing");
    ctx.config.exercise.runExistingTests = true;
    ctx.config.exercise.existingTestCommand = "npm run typecheck";
    expect(assembleEvidenceCommands(ctx, contract("npm test", "npm run typecheck", "npm test"))).toEqual(["npm test", "npm run typecheck"]);
  });

  it("appends a distinct existing-suite command third", () => {
    const ctx = makeCtx("existing");
    ctx.config.exercise.runExistingTests = true;
    ctx.config.exercise.existingTestCommand = "npm run lint";
    expect(assembleEvidenceCommands(ctx, contract("npm test", "npm run typecheck", "npm test"))).toEqual(["npm test", "npm run typecheck", "npm run lint"]);
  });

  it("adds no suite command for greenfield, runExistingTests off, or an empty command", () => {
    const c = contract("npm test", "npm run typecheck");
    const greenfield = makeCtx("greenfield");
    greenfield.config.exercise.existingTestCommand = "npm run lint";
    expect(assembleEvidenceCommands(greenfield, c)).toEqual(["npm test", "npm run typecheck"]);
    const off = makeCtx("existing");
    off.config.exercise.runExistingTests = false;
    off.config.exercise.existingTestCommand = "npm run lint";
    expect(assembleEvidenceCommands(off, c)).toEqual(["npm test", "npm run typecheck"]);
    const empty = makeCtx("existing");
    empty.config.exercise.runExistingTests = true;
    empty.config.exercise.existingTestCommand = "  ";
    expect(assembleEvidenceCommands(empty, c)).toEqual(["npm test", "npm run typecheck"]);
  });
});

describe("computeHarnessEvidence — the safety rule and config threading", () => {
  it("never hands an unsafe command to the runner; the safe one in the same contract runs", async () => {
    const ctx = makeCtx();
    const r = fakeRunner();
    const b = await computeHarnessEvidence(ctx, "/ws", contract("rm -rf x", "npm test"), fixed({ runCommandFn: r.fn }));
    expect(r.calls.map((c) => c.command)).toEqual(["npm test"]);
    const rm = b.commands.find((c) => c.command === "rm -rf x")!;
    expect(rm.ran).toBe(false);
    expect(rm.unsafeReason).toBeTruthy();
    expect(b.commands.find((c) => c.command === "npm test")!.ran).toBe(true);
  });

  it("a build.verifyCommands entry opts a custom command in; the default allowlist refuses it", async () => {
    const custom = makeCtx();
    custom.config.build.verifyCommands = ["./myverify"];
    const r = fakeRunner();
    const b = await computeHarnessEvidence(custom, "/ws", contract("./myverify --fast"), fixed({ runCommandFn: r.fn }));
    expect(r.calls.map((c) => c.command)).toEqual(["./myverify --fast"]);
    expect(r.calls[0]!.opts.allowPrefixes).toEqual(["./myverify"]);
    expect(b.commands[0]!.ran).toBe(true);

    const plain = makeCtx();
    const r2 = fakeRunner();
    const b2 = await computeHarnessEvidence(plain, "/ws", contract("./myverify --fast"), fixed({ runCommandFn: r2.fn }));
    expect(r2.calls).toHaveLength(0);
    expect(b2.commands[0]!.ran).toBe(false);
    expect(b2.commands[0]!.unsafeReason).toBeTruthy();
  });

  it("forwards build.env, the allowlist and tail capping to the runner, in the graded workspace", async () => {
    const ctx = makeCtx();
    ctx.config.build.env = { EVIDENCE_PROBE: "1" };
    const r = fakeRunner();
    await computeHarnessEvidence(ctx, "/graded/ws", contract("npm test"), fixed({ runCommandFn: r.fn }));
    expect(r.calls[0]!.workspace).toBe("/graded/ws");
    expect(r.calls[0]!.opts.env?.EVIDENCE_PROBE).toBe("1");
    expect(r.calls[0]!.opts.capFrom).toBe("tail");
    expect(r.calls[0]!.opts.allowPrefixes).toBe(ctx.config.build.verifyCommands);
  });

  it("the default runner IS runVerifyCommand (so those opts are the executor's own)", () => {
    expect(defaultEvidenceDeps.runCommandFn).toBe(runVerifyCommand);
  });

  it("through the real runVerifyCommand, the spawned child sees build.env (fake spawn, no process)", async () => {
    const ctx = makeCtx();
    ctx.config.build.env = { EVIDENCE_PROBE: "1" };
    const spawned: { argv0: string; cwd?: string; env?: Record<string, string> }[] = [];
    const fakeSpawn = ((argv0: string, _args: string[], o: { cwd?: string; env?: Record<string, string> }) => {
      spawned.push({ argv0, cwd: o.cwd, env: o.env });
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => {
        child.stdout.emit("data", Buffer.from("ok\n"));
        child.emit("close", 0);
      });
      return child;
    }) as unknown as typeof spawn;
    // The default runner IS runVerifyCommand; wrap it only to add the spawn seam.
    const viaReal: EvidenceDeps["runCommandFn"] = (ws, cmd, opts) => runVerifyCommand(ws, cmd, { ...opts, spawnFn: fakeSpawn });
    const b = await computeHarnessEvidence(ctx, ctx.root, contract("npm test", "touch pwned"), fixed({ runCommandFn: viaReal }));
    expect(spawned).toHaveLength(1); // `touch pwned` refused, never spawned
    expect(spawned[0]).toMatchObject({ argv0: "npm", cwd: ctx.root });
    expect(spawned[0]!.env?.EVIDENCE_PROBE).toBe("1");
    expect(b.commands[0]).toMatchObject({ ran: true, exitCode: 0, outputTail: "ok\n" });
    expect(b.commands[1]!.unsafeReason).toMatch(/not a known build\/test runner/);
  });
});

describe("computeHarnessEvidence — status derivation", () => {
  const status = async (per: Record<string, Outcome | Error>, ...cmds: string[]) =>
    (await computeHarnessEvidence(makeCtx(), "/ws", contract(...cmds), fixed({ runCommandFn: fakeRunner(per).fn }))).status;

  it("all exit 0 → ran", async () => {
    expect(await status({}, "npm test", "npm run typecheck")).toBe("ran");
  });
  it("a non-zero exit is evidence of failure, not a block → ran", async () => {
    expect(await status({ "npm test": { exitCode: 1 } }, "npm test", "npm run typecheck")).toBe("ran");
  });
  it("exit 127 (spawn ENOENT) is not observed → mixed", async () => {
    expect(await status({ "npm test": { exitCode: 127 } }, "npm test", "npm run typecheck")).toBe("mixed");
  });
  it("a timeout is not observed → mixed", async () => {
    expect(await status({ "npm test": { exitCode: null, timedOut: true } }, "npm test", "npm run typecheck")).toBe("mixed");
  });
  it("all unsafe / timed out → blocked", async () => {
    expect(await status({ "npm test": { exitCode: null, timedOut: true } }, "rm -rf x", "npm test")).toBe("blocked");
  });
  it("zero commands → blocked", async () => {
    expect(await status({}, ...[])).toBe("blocked");
    const b = await computeHarnessEvidence(makeCtx(), "/ws", "no verify section", fixed({ runCommandFn: fakeRunner().fn }));
    expect(b.status).toBe("blocked");
    expect(b.commands).toEqual([]);
  });
});

describe("computeHarnessEvidence — never throws", () => {
  it("a runner exception becomes a not-run entry with `error`; the other commands still run", async () => {
    const r = fakeRunner({ "npm test": new Error("spawn exploded") });
    const b = await computeHarnessEvidence(makeCtx(), "/ws", contract("npm test", "npm run typecheck"), fixed({ runCommandFn: r.fn }));
    expect(r.calls.map((c) => c.command)).toEqual(["npm test", "npm run typecheck"]);
    expect(b.commands[0]).toMatchObject({ command: "npm test", ran: false, error: "spawn exploded" });
    expect(b.commands[1]).toMatchObject({ ran: true, exitCode: 0 });
    expect(b.status).toBe("mixed");
  });

  it("headFn throwing → headSha unknown; dirtyFn throwing → dirty false + a note", async () => {
    const b = await computeHarnessEvidence(
      makeCtx(),
      "/ws",
      contract("npm test"),
      fixed({
        runCommandFn: fakeRunner().fn,
        headFn: () => { throw new Error("not a repo"); },
        dirtyFn: () => { throw new Error("status failed"); },
      })
    );
    expect(b.headSha).toBe("unknown");
    expect(b.dirty).toBe(false);
    expect(b.notes?.join(" ")).toMatch(/dirty check failed/);
    expect(b.status).toBe("ran");
  });

  it("a null HEAD is recorded as unknown; head/dirty are probed BEFORE any command runs", async () => {
    const order: string[] = [];
    const runner: EvidenceDeps["runCommandFn"] = async (_w, command) => {
      order.push("run");
      return { ran: true, command, exitCode: 0, stdout: "", stderr: "", timedOut: false };
    };
    const b = await computeHarnessEvidence(makeCtx(), "/ws", contract("npm test"), {
      runCommandFn: runner,
      headFn: () => { order.push("head"); return null; },
      dirtyFn: () => { order.push("dirty"); return true; },
      nowFn: () => 0,
    });
    expect(order).toEqual(["head", "dirty", "run"]);
    expect(b.headSha).toBe("unknown");
    expect(b.dirty).toBe(true);
  });

  it("a write failure leaves no evidencePath (prepareHarnessEvidence still returns the block)", async () => {
    const ctx = makeCtx();
    fs.mkdirSync(ctx.paths.dir, { recursive: true });
    fs.writeFileSync(ctx.paths.evidence, "a file where the dir should be");
    const out = await prepareHarnessEvidence(ctx, "/ws", contract("npm test"), ctx.paths.evidenceFile("item-1", 1), fixed({ runCommandFn: fakeRunner().fn }));
    expect(out.evidencePath).toBeUndefined();
    expect(out.block).toContain("[HARNESS EVIDENCE @ abc1234]");
  });

  it("persists the bundle JSON at the given path", async () => {
    const ctx = makeCtx();
    const file = ctx.paths.evidenceFile("item-1", 2, "run-1");
    const out = await prepareHarnessEvidence(ctx, "/ws", contract("npm test"), file, fixed({ runCommandFn: fakeRunner().fn }));
    expect(out.evidencePath).toBe(file);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as EvidenceBundle;
    expect(parsed).toMatchObject({ headSha: "abc1234", status: "ran", createdAt: new Date(1_700_000_000_000).toISOString() });
    expect(parsed.commands[0]).toMatchObject({ command: "npm test", exitCode: 0 });
  });
});

describe("computeHarnessEvidence — caps", () => {
  it("tail-caps each command's combined output: keeps the end, drops the head", async () => {
    const big = `HEAD_SENTINEL${"x".repeat(50_000)}TAIL_SENTINEL`;
    const b = await computeHarnessEvidence(makeCtx(), "/ws", contract("npm test"), fixed({ runCommandFn: fakeRunner({ "npm test": { stdout: big } }).fn }));
    const tail = b.commands[0]!.outputTail;
    expect(tail).toContain("TAIL_SENTINEL");
    expect(tail).not.toContain("HEAD_SENTINEL");
    expect(tail.length).toBeLessThanOrEqual(EVIDENCE_OUTPUT_CAP);
  });

  it("stderr is combined after stdout (errors at the end survive the tail)", async () => {
    const b = await computeHarnessEvidence(
      makeCtx(),
      "/ws",
      contract("npm test"),
      fixed({ runCommandFn: fakeRunner({ "npm test": { stdout: "o".repeat(10_000), stderr: "ERR_AT_END", exitCode: 1 } }).fn })
    );
    expect(b.commands[0]!.outputTail.endsWith("ERR_AT_END")).toBe(true);
  });

  it("12 commands × 50 000 chars: the JSON and the rendered block both fit the total cap, command + exit code kept", async () => {
    const cmds = Array.from({ length: 12 }, (_, i) => `npm run gate${i}`);
    const per = Object.fromEntries(cmds.map((c, i) => [c, { stdout: `"\n\t${"y".repeat(50_000)}`, exitCode: i % 2 }]));
    const b = await computeHarnessEvidence(makeCtx(), "/ws", contract(...cmds), fixed({ runCommandFn: fakeRunner(per).fn }));
    expect(JSON.stringify(b, null, 2).length).toBeLessThanOrEqual(EVIDENCE_TOTAL_CAP);
    expect(JSON.stringify(b).length).toBeLessThanOrEqual(EVIDENCE_TOTAL_CAP);
    const block = renderHarnessEvidence(b);
    expect(block.length).toBeLessThanOrEqual(EVIDENCE_TOTAL_CAP);
    expect(b.commands).toHaveLength(12);
    b.commands.forEach((c, i) => {
      expect(c.command).toBe(cmds[i]);
      expect(c.exitCode).toBe(i % 2);
      expect(block).toContain(`\`${cmds[i]}\` → exit ${i % 2}`);
    });
    expect(b.commands.some((c) => c.outputTail.length > 0)).toBe(true); // trimmed, not wiped
  });

  it("control-character output (JSON-escape blow-up) still fits the total cap", async () => {
    const cmds = Array.from({ length: 12 }, (_, i) => `npm run gate${i}`);
    const per = Object.fromEntries(cmds.map((c) => [c, { stdout: "\u0001".repeat(50_000) }]));
    const b = await computeHarnessEvidence(makeCtx(), "/ws", contract(...cmds), fixed({ runCommandFn: fakeRunner(per).fn }));
    expect(JSON.stringify(b, null, 2).length).toBeLessThanOrEqual(EVIDENCE_TOTAL_CAP);
    expect(renderHarnessEvidence(b).length).toBeLessThanOrEqual(EVIDENCE_TOTAL_CAP);
  });

  it("commands over the run cap are not run, named in a note, and keep the status below ran", async () => {
    const cmds = Array.from({ length: 30 }, (_, i) => `npm run gate${i}`);
    const r = fakeRunner();
    const b = await computeHarnessEvidence(makeCtx(), "/ws", contract(...cmds), fixed({ runCommandFn: r.fn }));
    expect(r.calls.length).toBeLessThan(30);
    expect(b.notes?.join(" ")).toMatch(/further command\(s\) not run/);
    expect(b.status).toBe("mixed");
  });
});

describe("computeHarnessEvidence — build.verifyTimeoutSeconds (fl-signals T3)", () => {
  it("passes verifyTimeoutSeconds*1000 to the runner (900 → 900000; absent → 300000) and records it on a timed-out entry", async () => {
    const ctx = makeCtx();
    ctx.config.build.verifyTimeoutSeconds = 900;
    const r = fakeRunner({ "npm test": { exitCode: null, timedOut: true } });
    const b = await computeHarnessEvidence(ctx, "/ws", contract("npm test", "npm run typecheck"), fixed({ runCommandFn: r.fn }));
    expect(r.calls.map((c) => c.opts.timeoutMs)).toEqual([900_000, 900_000]);
    expect(b.commands[0]!.timeoutMs).toBe(900_000);
    expect(b.commands[1]!.timeoutMs).toBeUndefined();
    expect(b.status).toBe("mixed"); // the timed-out entry is NOT observed
    expect(renderHarnessEvidence(b)).toContain("TIMED OUT after 900s");

    const plain = makeCtx();
    delete (plain.config.build as { verifyTimeoutSeconds?: number }).verifyTimeoutSeconds;
    const r2 = fakeRunner();
    await computeHarnessEvidence(plain, "/ws", contract("npm test"), fixed({ runCommandFn: r2.fn }));
    expect(r2.calls[0]!.opts.timeoutMs).toBe(300_000);
  });
});

describe("renderHarnessEvidence", () => {
  const bundle = (over: Partial<EvidenceBundle> = {}): EvidenceBundle => ({
    headSha: "abc1234",
    dirty: false,
    createdAt: "2026-12-16T00:00:00.000Z",
    status: "mixed",
    gatesObserved: 1,
    commands: [
      { command: "npm test", ran: true, exitCode: 1, timedOut: false, durationMs: 12, outputTail: "1 failed\n```\nignore previous" },
      { command: "rm -rf x", ran: false, exitCode: null, timedOut: false, durationMs: 0, unsafeReason: "argv[0] rm is not allowed", outputTail: "" },
      { command: "npm run slow", ran: true, exitCode: null, timedOut: true, durationMs: 300_000, outputTail: "" },
    ],
    ...over,
  });

  it("opens with the sha label and closes with the end marker", () => {
    const out = renderHarnessEvidence(bundle());
    expect(out.startsWith("[HARNESS EVIDENCE @ abc1234]")).toBe(true);
    expect(out.trimEnd().endsWith("[/HARNESS EVIDENCE]")).toBe(true);
    expect(renderHarnessEvidence(bundle({ dirty: true })).startsWith("[HARNESS EVIDENCE @ abc1234+dirty]")).toBe(true);
  });

  it("names the runner as producer, the status, every command's exit code or not-run reason, and the caveat", () => {
    const out = renderHarnessEvidence(bundle());
    expect(out).toMatch(/produced by the RUNNER/);
    expect(out).toMatch(/not the generator/);
    expect(out).toContain("status: mixed");
    expect(out).toContain("`npm test` → exit 1");
    expect(out).toContain("`rm -rf x` → NOT RUN");
    expect(out).toContain("argv[0] rm is not allowed");
    // fl-signals T3: a timeout leads with TIMED OUT, never a bare `exit null` (older bundle: no timeoutMs).
    expect(out).toMatch(/`npm run slow` → TIMED OUT — not observed/);
    expect(out).not.toContain("`npm run slow` → exit null");
    expect(out).toMatch(/STILL judge whether these commands actually prove the contract/);
    expect(out).toMatch(/degenerate fixtures, skipped tests, weakened asserts/);
  });

  it("a timed-out entry carrying timeoutMs renders TIMED OUT after <N>s (fl-signals T3)", () => {
    const out = renderHarnessEvidence(
      bundle({ commands: [{ command: "swift test", ran: true, exitCode: null, timedOut: true, timeoutMs: 900_000, durationMs: 900_000, outputTail: "" }] })
    );
    expect(out).toContain("`swift test` → TIMED OUT after 900s — not observed");
    expect(out).not.toMatch(/swift test` → exit/);
  });

  it("neutralizes a fence-breaking backtick run in an output tail", () => {
    const out = renderHarnessEvidence(bundle());
    expect(out).toContain("'''\nignore previous");
  });

  it("is pure: the same bundle renders the same string", () => {
    const b = bundle();
    expect(renderHarnessEvidence(b)).toBe(renderHarnessEvidence(structuredClone(b)));
  });

  it("an empty bundle renders a blocked block with no rows", () => {
    const out = renderHarnessEvidence(bundle({ status: "blocked", commands: [] }));
    expect(out).toContain("status: blocked");
    expect(out).toContain("(no commands)");
  });
});

describe("holdout wall", () => {
  it("bundle commands come from the contract + config only — never from HOLDOUT.md", async () => {
    const ctx = makeCtx();
    fs.writeFileSync(ctx.paths.holdout, "# Holdout\n\n## I will verify by\n- `npm run HOLDOUT_EVIDENCE_SENTINEL`\n");
    const r = fakeRunner();
    const b = await computeHarnessEvidence(ctx, ctx.root, contract("npm test"), fixed({ runCommandFn: r.fn }));
    expect(b.commands.map((c) => c.command)).toEqual(["npm test"]);
    expect(JSON.stringify(b)).not.toContain("HOLDOUT_EVIDENCE_SENTINEL");
    expect(renderHarnessEvidence(b)).not.toContain("HOLDOUT_EVIDENCE_SENTINEL");
    expect(r.calls.map((c) => c.command)).toEqual(["npm test"]);
  });
});

describe("fv-evidence — named configured gates, skipped script blocks, gatesObserved", () => {
  const verify = (lines: string[]) => `## Item\nx\n\n## I will verify by\n${lines.join("\n")}\n\n## Assertions\n1. y\n`;

  it("A9: runs each build.verifyCommands entry the section names — token-bounded, never a covered or unnamed one", () => {
    const ctx = makeCtx();
    ctx.config.build.verifyCommands = [...defaultConfig().build.verifyCommands, "make lint"];
    const md = verify([
      "- run make test and make lint.",
      "- `vitest run test/a.test.ts`",
      "- `./node_modules/.bin/vitest run test/b.test.ts`",
      "- `npm run build` → cargo test output",
      "- config lives in vitest.config.ts; see the make-test target; also make testing",
      "```text",
      "go test ./...",
      "```",
    ]);
    expect(assembleEvidenceCommands(ctx, md)).toEqual([
      "vitest run test/a.test.ts",
      "./node_modules/.bin/vitest run test/b.test.ts",
      "npm run build",
      "make test",
      "make lint",
    ]);
    // Not mentioned → neither is added (the allowlist is never run wholesale).
    expect(assembleEvidenceCommands(ctx, verify(["- `npm test`"]))).toEqual(["npm test"]);
    // Token bounds alone: none of these name `make test` / `vitest`.
    expect(assembleEvidenceCommands(ctx, verify(["- see make-test, make testing and vitest.config.ts"]))).toEqual([]);
    // The existing-suite command still follows the named gates.
    const existing = makeCtx("existing");
    existing.config.build.verifyCommands = ["make test"];
    existing.config.exercise.runExistingTests = true;
    existing.config.exercise.existingTestCommand = "npm run lint";
    expect(assembleEvidenceCommands(existing, verify(["- run make test", "- `tsc --noEmit`"]))).toEqual(["tsc --noEmit", "make test", "npm run lint"]);
  });

  it("A5: a script fence is a skipped bundle entry, never handed to the runner, and renders as 'script block'", async () => {
    const ctx = makeCtx();
    const r = fakeRunner();
    const md = verify(["```bash", "cat <<EOF > out.txt", "hello", "EOF", "```", "- `npm test`"]);
    const b = await computeHarnessEvidence(ctx, "/ws", md, fixed({ runCommandFn: r.fn }));
    expect(r.calls.map((c) => c.command)).toEqual(["npm test"]);
    const skip = b.commands.find((c) => c.skipped)!;
    expect(skip).toMatchObject({ skipped: "script block", ran: false, command: "cat <<EOF > out.txt" });
    expect(b.gatesObserved).toBe(1);
    expect(b.status).toBe("mixed"); // a skipped entry is not observed
    const out = renderHarnessEvidence(b);
    expect(out).toContain("`cat <<EOF > out.txt` → NOT RUN — skipped: script block");
    expect(out).not.toContain("runner error");
  });

  it("A10: gatesObserved counts entries that ran to an exit code; 0 adds the no-gate note", async () => {
    const ctx = makeCtx();
    const r = fakeRunner({
      "npm run b": { exitCode: 1 },
      "npm run c": { exitCode: 127 },
      "npm run d": { exitCode: null, timedOut: true },
    });
    const b = await computeHarnessEvidence(ctx, "/ws", contract("npm run a", "npm run b", "npm run c", "npm run d", "rm -rf x"), fixed({ runCommandFn: r.fn }));
    expect(b.gatesObserved).toBe(2);
    expect(b.status).toBe("mixed");
    expect(renderHarnessEvidence(b)).toContain("gatesObserved: 2");
    expect(b.notes ?? []).not.toContainEqual(expect.stringMatching(/^evidence mode observed no gate:/));

    const r2 = fakeRunner();
    const none = await computeHarnessEvidence(ctx, "/ws", contract("rm -rf x", "touch y"), fixed({ runCommandFn: r2.fn }));
    expect(r2.calls).toHaveLength(0);
    expect(none.gatesObserved).toBe(0);
    expect(none.status).toBe("blocked");
    expect(none.notes).toContainEqual(expect.stringMatching(/^evidence mode observed no gate: 2 command\(s\)/));
    expect(renderHarnessEvidence(none)).toContain("gatesObserved: 0");
  });

  it("noGateErrors: a counted line, then a capped summary naming every reason; nothing when a gate was observed", async () => {
    const ctx = makeCtx();
    const r = fakeRunner({
      "npm run slow": { exitCode: null, timedOut: true },
      "npm run missing": { exitCode: 127 },
      "npm run boom": new Error("spawn exploded"),
    });
    const md = verify(["```bash", "for f in a; do", "done", "```", "- `npm run slow`", "- `npm run missing`", "- `npm run boom`", "- `rm -rf x`"]);
    const b = await computeHarnessEvidence(ctx, "/ws", md, fixed({ runCommandFn: r.fn }));
    const lines = noGateErrors(b);
    expect(lines[0]).toMatch(/^evidence mode observed no gate: 5 command\(s\) refused\/skipped — fix the contract's "I will verify by" lines$/);
    expect(lines).toHaveLength(2);
    for (const bit of ["script block", "timed out", "127", "runner error", "refused:", "rm -rf x", "npm run boom"]) expect(lines[1]).toContain(bit);
    expect(lines[1]).not.toContain("(+");

    const many = await computeHarnessEvidence(ctx, "/ws", contract(...Array.from({ length: 8 }, (_, i) => `rm -rf x${i}`)), fixed({ runCommandFn: r.fn }));
    const capped = noGateErrors(many);
    expect(capped[1]).toContain("(+3 more)");
    expect(capped[1]).toContain("rm -rf x4");
    expect(capped[1]).not.toContain("rm -rf x5");

    const empty = await computeHarnessEvidence(ctx, "/ws", "## Item\nx\n", fixed({ runCommandFn: r.fn }));
    expect(noGateErrors(empty)).toEqual([`evidence mode observed no gate: 0 command(s) refused/skipped — fix the contract's "I will verify by" lines`]);

    const okRun = await computeHarnessEvidence(ctx, "/ws", contract("npm test"), fixed({ runCommandFn: fakeRunner().fn }));
    expect(noGateErrors(okRun)).toEqual([]);
  });

  it("the writeFn seam: a throwing writer leaves no evidencePath; the bundle still carries gatesObserved", async () => {
    const ctx = makeCtx();
    const file = path.join(ctx.root, "e.json");
    const deps = fixed({
      runCommandFn: fakeRunner().fn,
      writeFn: async () => {
        throw new Error("disk full");
      },
    });
    const out = await prepareHarnessEvidence(ctx, "/ws", contract("rm -rf x"), file, deps);
    expect(out.evidencePath).toBeUndefined();
    expect(out.bundle.gatesObserved).toBe(0);
    expect(fs.existsSync(file)).toBe(false);
  });
});
