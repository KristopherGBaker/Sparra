import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Paths } from "../src/paths.ts";
import {
  seedPrompts,
  promptDrift,
  syncPrompts,
  DEFAULT_PROMPTS,
  hashPrompt,
  readBaseline,
  writeBaselineEntries,
  summarizePromptDrift,
  buildPromptDriftNote,
  promptChangeSummary,
  renderPromptChange,
} from "../src/prompts.ts";
import { cmdPrompts } from "../src/phases/prompts.ts";
import { cmdRoleRun } from "../src/phases/role.ts";
import { handleRunRole } from "../src/mcp/runRoleServer.ts";
import { defaultConfig } from "../src/config.ts";
import { StateStore } from "../src/state.ts";
import type { Ctx } from "../src/context.ts";

/** Compare two dotted numeric versions (e.g. "2026.7.5.2"): >0 if a>b, 0 if equal, <0 if a<b.
 *  Segment-wise numeric so the plugin-version assertions tolerate forward bumps. */
function cmpDottedVersion(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

async function tmpPaths(): Promise<{ dir: string; paths: Paths }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-prompts-"));
  const paths = new Paths(dir);
  await paths.ensureScaffold();
  await seedPrompts(paths);
  return { dir, paths };
}

describe("evaluator prompt — environmental blockers route to notes, not `blocking` (H3)", () => {
  const ev = DEFAULT_PROMPTS.evaluator;
  it("keeps the could-not-run → exerciseStatus='blocked' inability path", () => {
    expect(ev).toContain("exerciseStatus='blocked'");
    expect(ev).toContain("could not EXECUTE due to ENVIRONMENT");
  });
  it("routes the environmental blocker into `notes`, NOT `blocking`", () => {
    // (a) new distinction present.
    expect(ev).toContain("name the blocker in `notes`");
    // (b) the old contradictory routing is GONE — without this, a builder could append (a) while
    // leaving the self-contradictory "name the blocker in `blocking`" text and still grep green.
    expect(ev).not.toContain("name the blocker in `blocking`");
  });
  it("carries UN-RUN ids in the schema and requires stating the un-run set", () => {
    expect(ev).toContain("unrunAssertionIds");
    expect(ev).toContain("State the un-run set explicitly");
    expect(ev).toContain('"exerciseStatus": "ran" | "blocked" | "mixed"');
  });
});

describe("evaluator prompt — U6 structured evidence on failed/un-run assertions", () => {
  const ev = DEFAULT_PROMPTS.evaluator!;
  const output = ev.slice(ev.indexOf("OUTPUT —"));
  it("asks for expected/actual/repro/files, scoped to FAILED (and useful UN-RUN) assertions, inside the OUTPUT rules", () => {
    for (const k of ['"expected"', '"actual"', '"repro"', '"files"']) expect(output).toContain(k);
    expect(output).toContain("On a FAILED (or, where useful, UN-RUN) assertion also add");
    expect(output).toContain("omit them on passes");
  });
  it("keeps `evidence` required in the example and states the clause ONCE", () => {
    expect(output).toContain('"evidence": "ran X, saw Y"');
    expect(ev.match(/"repro"/g)?.length).toBe(1);
  });
  it("adds the clause to NO other role prompt", () => {
    for (const [role, body] of Object.entries(DEFAULT_PROMPTS)) {
      if (role !== "evaluator") expect(body, role).not.toContain('"repro"');
    }
  });
});

describe("contract-generator prompt — teardown-crashy sentinel output guidance", () => {
  const cg = DEFAULT_PROMPTS["contract-generator"]!;
  it("prefers artifact-emitted sentinel output once, in the existing verify-command clause", () => {
    expect(cg).toContain("artifact-emitted sentinel output");
    expect(cg).toContain("printed PASS/FAIL lines or result files");
    expect(cg).toContain("exit code secondary");
    expect(cg.match(/artifact-emitted sentinel output/g)?.length).toBe(1);
  });
});

describe("capability-gap reflect clauses folded into DEFAULT_PROMPTS", () => {
  const cg = DEFAULT_PROMPTS["contract-generator"]!;
  const gen = DEFAULT_PROMPTS.generator;
  it("contract-generator requires mandated side-effect layers named up front", () => {
    expect(cg).toContain("MANDATED SIDE-EFFECTS UP FRONT");
    expect(cg).toContain("plugin-version bump");
  });
  it("contract-generator + generator require a FLOOR compare on monotonic values, never an exact pin", () => {
    expect(cg).toContain("MONOTONIC VALUES");
    expect(cg).toContain("never an exact pin");
    expect(gen).toContain("monotonic values");
    expect(gen).toContain("never exact equality");
  });
  it("reset/clear degenerate-test guard is present on both the drafting and building sides", () => {
    expect(cg).toContain("RESET/CLEAR semantics");
    expect(cg).toContain("previously-tracked key ABSENT");
    expect(gen).toContain("previously-tracked key ABSENT");
  });
});

describe("git-lifecycle state is harness-owned — contracts gate on worktree CONTENT only", () => {
  const cg = DEFAULT_PROMPTS["contract-generator"]!;
  const ce = DEFAULT_PROMPTS["contract-evaluator"]!;
  it("contract-generator's satisfiability bullet names commit/branch-history/clean-tree/landing state as harness-owned (post-acceptance committer+merge)", () => {
    expect(cg).toContain("clean-tree/landing state");
    expect(cg).toContain("committer + merge run AFTER acceptance");
    expect(cg).toContain("main...HEAD");
    expect(cg).toContain("worktree CONTENT only");
  });
  it("contract-evaluator's SATISFIABILITY bullet rejects such assertions during negotiation", () => {
    expect(ce).toContain("REJECT any such assertion during negotiation");
    expect(ce).toContain("harness-owned and unsatisfiable by the generator");
    expect(ce).toContain("main...HEAD");
  });
  it("stated ONCE per role — no new top-level section, no restatement in PROCESS/steps", () => {
    // Each role's clause appears exactly once (folded into the existing bullet, not duplicated).
    expect(cg.match(/committer \+ merge run AFTER acceptance/g)?.length).toBe(1);
    expect(ce.match(/harness-owned and unsatisfiable by the generator/g)?.length).toBe(1);
    // No new "## " / all-caps standalone section header was introduced for this rule.
    expect(cg).not.toMatch(/^HARNESS-OWNED/m);
    expect(ce).not.toMatch(/^HARNESS-OWNED/m);
  });
});

describe("U3 four-finding folds — present exactly once in the corresponding role string", () => {
  const cg = DEFAULT_PROMPTS["contract-generator"]!;
  const ce = DEFAULT_PROMPTS["contract-evaluator"]!;
  const ev = DEFAULT_PROMPTS.evaluator!;
  const once = (s: string, re: RegExp) => (s.match(re) ?? []).length;

  it("fold 1 — host-only post-merge carve-out lands in BOTH contract-evaluator and contract-generator, once each", () => {
    const clause = /Post-merge HOST-ONLY steps \(main-checkout-only registration, a sync needing untracked harness state\)/g;
    // contract-evaluator: rejects an assertion demanding worktree evidence for such a step.
    expect(ce).toMatch(clause);
    expect(ce).toContain("REJECT an assertion demanding worktree evidence");
    expect(once(ce, clause)).toBe(1);
    // contract-generator: conductor-owned post-merge, deviation note at most.
    expect(cg).toMatch(clause);
    expect(cg).toContain("conductor-owned post-merge too");
    expect(once(cg, clause)).toBe(1);
  });

  it("fold 2 — same-env suite-health / REJECT absolute pass-count, once each; the old count-floor form is GONE", () => {
    // contract-evaluator: rejects absolute pass-count thresholds; env-dependent counts.
    const ceClause = /REJECT any absolute pass-count threshold/g;
    expect(ce).toMatch(ceClause);
    expect(once(ce, ceClause)).toBe(1);
    // The removed floor form must not survive on either role (env-gated skips lower the judge's count).
    expect(ce).not.toContain("count ≥ N");
    expect(ce).not.toContain("count >= N");
    // contract-generator: same-env zero/no-NEW failure form, never an absolute pass-count.
    const cgClause = /Suite-health assertions gate on zero \/ no-NEW failures vs a SAME-environment baseline, never an absolute pass-count/g;
    expect(cg).toMatch(cgClause);
    expect(once(cg, cgClause)).toBe(1);
  });

  it("fold 3 — verify-command form (rg over grep; expected exit status stated as the outcome) in contract-generator, once", () => {
    // fl-prompts replaced the old "END in a `test` carrying the status" (`cmd; rc=$?; test …`)
    // recipe: verify lines are bare argv now, so an expected status is stated as the outcome.
    const clause = /state an expected exit status as the check's expected outcome/g;
    expect(cg).toMatch(clause);
    expect(cg).toContain("Prefer `rg` over `grep` for doc/long-line sweeps");
    expect(cg).toContain("a trailing `; echo $?` always exits 0 and voids the gate");
    expect(once(cg, clause)).toBe(1);
  });

  it("fold 4 — evaluator scope rule (blocking item must be in-scope; out-of-scope gap is a NOTE) in evaluator, once", () => {
    const clause = /A BLOCKING item must itself be satisfiable WITHIN the contract's declared scope/g;
    expect(ev).toMatch(clause);
    expect(ev).toContain("non-blocking NOTE/finding, not a FAIL");
    expect(once(ev, clause)).toBe(1);
  });
});

describe("prompt-auditor / reflector — audit for readability, not just terseness", () => {
  it("prompt-auditor scores READABILITY alongside low redundancy and won't cram into a denser wall", () => {
    const pa = DEFAULT_PROMPTS["prompt-auditor"]!;
    expect(pa).toContain("READABILITY");
    expect(pa).toContain("one idea per bullet/line");
    expect(pa).toContain("EARN their tokens");
  });
  it("reflector edits stay low-redundancy AND readable", () => {
    expect(DEFAULT_PROMPTS.reflector).toContain("LOW-REDUNDANCY AND READABLE");
  });
});

describe("docs + skill sync for UN-RUN / mixed verdict semantics", () => {
  it("documents verdict semantics and bumps the plugin version above 2026.7.3.2", () => {
    const buildLoop = fs.readFileSync(path.join(process.cwd(), "docs/build-loop.md"), "utf8");
    const skill = fs.readFileSync(path.join(process.cwd(), "skills/sparra/SKILL.md"), "utf8");
    const diagnose = fs.readFileSync(path.join(process.cwd(), "skills/sparra/subskills/diagnose.md"), "utf8");
    const marketplace = JSON.parse(fs.readFileSync(path.join(process.cwd(), ".claude-plugin/marketplace.json"), "utf8"));

    expect(buildLoop).toContain("UN-RUN");
    expect(buildLoop).toContain("ran+blocked");
    expect(buildLoop).toContain("`mixed`");
    expect(skill).toContain("unrunAssertionIds");
    expect(skill).toContain("exerciseStatus: mixed");
    expect(diagnose).toContain("Verdict lists `unrunAssertionIds`");
    expect(diagnose).toContain("all-UN-RUN verdict is inconclusive");
    // The plugin version only moves forward — assert it is strictly ABOVE the floor this test
    // documents, not pinned to one exact string (later items legitimately bump it further).
    expect(cmpDottedVersion(marketplace.metadata.version, "2026.7.3.2")).toBeGreaterThan(0);
  });
});

describe("docs-sync gains a named repo-map layer (CLAUDE.md / prompts.ts / SKILL.md / marketplace)", () => {
  it("CLAUDE.md's docs-sync section names a 4th layer: its own Architecture map + docs/phases.md's phase overview, triggered by add/rename of a command/phase/module/directory", () => {
    const claudeMd = fs.readFileSync(path.join(process.cwd(), "CLAUDE.md"), "utf8");
    const idx = claudeMd.indexOf("Keep docs in sync");
    expect(idx).toBeGreaterThan(-1);
    const section = claudeMd.slice(idx);
    expect(section).toMatch(/four layers/i);
    expect(section).toContain("docs/phases.md");
    expect(section).toMatch(/adds? or renames?/i);
    expect(section).toMatch(/command, phase, module, or directory/i);
    // The now-stale "three layers" claim must be gone.
    expect(section).not.toMatch(/three layers/i);
  });

  it("no stale 'three layers' claim survives across CLAUDE.md, README.md, docs/, or skills/", () => {
    const docsDir = path.join(process.cwd(), "docs");
    const files = [
      path.join(process.cwd(), "CLAUDE.md"),
      path.join(process.cwd(), "README.md"),
      path.join(process.cwd(), "skills/sparra/SKILL.md"),
      ...fs.readdirSync(docsDir).filter((f) => f.endsWith(".md")).map((f) => path.join(docsDir, f)),
    ];
    for (const f of files) {
      expect(fs.readFileSync(f, "utf8").toLowerCase()).not.toContain("three layers");
    }
  });

  it("skills/sparra/SKILL.md's docs-sync rule matches CLAUDE.md's list, incl. the repo-map layer + marketplace bump", () => {
    const skill = fs.readFileSync(path.join(process.cwd(), "skills/sparra/SKILL.md"), "utf8");
    expect(skill).toMatch(/keep docs in sync/i);
    expect(skill).toContain("README.md");
    expect(skill).toMatch(/docs\//);
    expect(skill).toContain("skills/sparra/");
    expect(skill).toContain("marketplace.json");
    expect(skill).toContain("docs/phases.md");
    expect(skill).toMatch(/adds? or renames?/i);
  });

  it("the plugin version exceeds this item's start value 2026.7.15.4 (floor compare, never an exact pin)", () => {
    const marketplace = JSON.parse(fs.readFileSync(path.join(process.cwd(), ".claude-plugin/marketplace.json"), "utf8"));
    expect(cmpDottedVersion(marketplace.metadata.version, "2026.7.15.4")).toBeGreaterThan(0);
  });

  it("contract-generator's MANDATED SIDE-EFFECTS bullet generalizes: a doc enumerating modules/phases/commands is itself a doc layer, stale on add/rename — stated ONCE, no Sparra-specific names", () => {
    const cg = DEFAULT_PROMPTS["contract-generator"]!;
    // Semantic presence: the generalized principle, not a byte-exact sentence.
    expect(cg).toMatch(/enumerat(es|ing)[^.]*modules,\s*phases,?\s*or\s*commands/i);
    expect(cg).toMatch(/adds? or renames?/i);
    // Appears exactly once — folded into the existing bullet, not restated elsewhere.
    const hits = cg.match(/enumerat(es|ing)[^.]*modules,\s*phases,?\s*or\s*commands/gi) ?? [];
    expect(hits.length).toBe(1);
    // No new top-level section was added for this rule.
    expect(cg).not.toMatch(/^ENUMERATING DOCS/m);
  });

  it("src/prompts.ts stays cross-project: zero Sparra-specific doc references (docs/phases.md, skills/sparra, 'Keep docs in sync')", () => {
    const promptsSrc = fs.readFileSync(path.join(process.cwd(), "src/prompts.ts"), "utf8");
    expect(promptsSrc).not.toContain("docs/phases.md");
    expect(promptsSrc).not.toContain("skills/sparra");
    expect(promptsSrc).not.toContain("Keep docs in sync");
  });

  it("boundary: the generalized enumerating-doc principle was folded into ONLY contract-generator, not restated in any other role's prompt", () => {
    const pattern = /enumerat(es|ing)[^.]*modules,\s*phases,?\s*or\s*commands/i;
    for (const [role, text] of Object.entries(DEFAULT_PROMPTS)) {
      if (role === "contract-generator") continue;
      expect(text, `unexpected restatement in role "${role}"`).not.toMatch(pattern);
    }
  });

  it("CLAUDE.md's docs-sync list keeps sequential 1-4 numbering with no stray 5th layer or renumbered gap", () => {
    const claudeMd = fs.readFileSync(path.join(process.cwd(), "CLAUDE.md"), "utf8");
    const idx = claudeMd.indexOf("Keep docs in sync");
    const section = claudeMd.slice(idx, idx + 2000);
    expect(section).toMatch(/^1\.\s/m);
    expect(section).toMatch(/^2\.\s/m);
    expect(section).toMatch(/^3\.\s/m);
    expect(section).toMatch(/^4\.\s/m);
    expect(section).not.toMatch(/^5\.\s/m);
  });

  it("skills/sparra/SKILL.md states the four-layer docs-sync rule exactly once (no duplicated restatement)", () => {
    const skill = fs.readFileSync(path.join(process.cwd(), "skills/sparra/SKILL.md"), "utf8");
    const hits = skill.match(/keep docs in sync/gi) ?? [];
    expect(hits.length).toBe(1);
  });
});

describe("contract-evaluator prompt — named-plan cross-check without cross-project contamination (E1)", () => {
  const ce = DEFAULT_PROMPTS["contract-evaluator"]!;
  it("PERMITS cross-checking a plan doc the item explicitly NAMES + existing shipped behavior", () => {
    // The grant lives in ANCHOR; the check itself lives in FIDELITY — both must survive.
    expect(ce).toContain("explicitly NAMES");
    expect(ce).toContain("cross-check contract vs that doc + existing cwd behavior");
    expect(ce).toContain("contradicts/outlaws an already-shipped feature");
  });
  it("STILL FORBIDS consulting unrelated sibling/parent projects' plans", () => {
    expect(ce).toContain("Do NOT search the filesystem");
    expect(ce).toContain("belongs to another project");
    // The old blanket ban ("judge ONLY against ... THIS message") must be gone, or the
    // grant above would contradict it.
    expect(ce).not.toContain("judge the contract ONLY against");
  });
  it("does not weaken the holdout wall — no text invites reading the holdout file", () => {
    expect(ce).not.toMatch(/holdout/i);
  });
});

describe("decomposer + reconciler prompts (Q7 a/b)", () => {
  it("DEFAULT_PROMPTS carries the decomposer prompt (moved out of decompose.ts)", () => {
    const d = DEFAULT_PROMPTS.decomposer;
    expect(d).toContain("decompose a frozen build plan");
    expect(d).toContain("SCALE THE COUNT TO THE PLAN'S SIZE");
    expect(d).toContain("Order items so dependencies come first");
  });

  it("DEFAULT_PROMPTS carries a short HEADLESS reconciler prompt — no interview/question language", () => {
    const r = DEFAULT_PROMPTS.reconciler!;
    expect(r).toBeTruthy();
    expect(r).toContain("PLAN.md");
    expect(r).toContain("NEVER ask questions");
    // The planner's interactive directives must be absent (grep-checkable headlessness).
    expect(r).not.toContain("Ask ONE question at a time");
    expect(r).not.toMatch(/interview/i);
    expect(r.length).toBeLessThan(DEFAULT_PROMPTS.planner!.length); // stays small
  });

  it("seedPrompts seeds both to disk matching the defaults, and promptDrift tracks them", async () => {
    const { dir, paths } = await tmpPaths();
    for (const role of ["decomposer", "reconciler"]) {
      expect(fs.readFileSync(paths.promptFile(role), "utf8").trim()).toBe(DEFAULT_PROMPTS[role]!.trim());
    }
    const byRole = Object.fromEntries((await promptDrift(paths)).map((d) => [d.role, d.state]));
    expect(byRole["decomposer"]).toBe("same");
    expect(byRole["reconciler"]).toBe("same");
    // Drift machinery sees an edit like any other role. seedPrompts recorded a baseline (==
    // the current default), so an edit AFTER seeding classifies as `local`, not the coarse `drifted`.
    fs.writeFileSync(paths.promptFile("decomposer"), "edited\n");
    const after = Object.fromEntries((await promptDrift(paths)).map((d) => [d.role, d.state]));
    expect(after["decomposer"]).toBe("local");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("prompt drift + sync", () => {
  it("reports every role in-sync right after seeding", async () => {
    const { dir, paths } = await tmpPaths();
    const drift = await promptDrift(paths);
    expect(drift.length).toBe(Object.keys(DEFAULT_PROMPTS).length);
    expect(drift.every((d) => d.state === "same")).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("detects local edits and missing prompts (edit after seed is `local`, not coarse `drifted`)", async () => {
    const { dir, paths } = await tmpPaths();
    fs.writeFileSync(paths.promptFile("evaluator"), "totally different\n");
    fs.rmSync(paths.promptFile("generator"));
    const byRole = Object.fromEntries((await promptDrift(paths)).map((d) => [d.role, d.state]));
    expect(byRole["evaluator"]).toBe("local"); // baseline == default, disk moved → your edit
    expect(byRole["generator"]).toBe("missing");
    expect(byRole["planner"]).toBe("same");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("syncs a single role and leaves others untouched", async () => {
    const { dir, paths } = await tmpPaths();
    fs.writeFileSync(paths.promptFile("evaluator"), "drifted\n");
    fs.writeFileSync(paths.promptFile("generator"), "also drifted\n");
    const written = await syncPrompts(paths, { roles: ["evaluator"] });
    expect(written).toEqual(["evaluator"]);
    const byRole = Object.fromEntries((await promptDrift(paths)).map((d) => [d.role, d.state]));
    expect(byRole["evaluator"]).toBe("same"); // synced
    expect(byRole["generator"]).toBe("local"); // untouched (edited after seed → local)
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("syncs all drifted/missing roles when none specified", async () => {
    const { dir, paths } = await tmpPaths();
    fs.writeFileSync(paths.promptFile("evaluator"), "drifted\n");
    fs.rmSync(paths.promptFile("generator"));
    const written = await syncPrompts(paths);
    expect(written).toContain("evaluator");
    expect(written).toContain("generator");
    expect((await promptDrift(paths)).every((d) => d.state === "same")).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("prompt-drift baseline (three-way classification)", () => {
  it("hashPrompt is a stable, whitespace-insensitive hex sha256", () => {
    expect(hashPrompt("x")).toMatch(/^[0-9a-f]{64}$/);
    expect(hashPrompt("x")).toBe(hashPrompt("  x\n")); // ends trimmed
    expect(hashPrompt("a")).not.toBe(hashPrompt("b"));
  });

  it("readBaseline defaults to {} when absent; writeBaselineEntries MERGES (never clobbers)", async () => {
    const { dir, paths } = await tmpPaths();
    fs.rmSync(paths.promptBaseline, { force: true }); // start clean
    expect(await readBaseline(paths)).toEqual({});
    await writeBaselineEntries(paths, { roleA: "aaa" });
    await writeBaselineEntries(paths, { roleB: "bbb" });
    expect(await readBaseline(paths)).toEqual({ roleA: "aaa", roleB: "bbb" }); // roleA survived
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("seedPrompts records .baseline.json = hashPrompt(default) for every seeded role", async () => {
    const { dir, paths } = await tmpPaths();
    expect(fs.existsSync(paths.promptBaseline)).toBe(true);
    const base = await readBaseline(paths);
    for (const [role, body] of Object.entries(DEFAULT_PROMPTS)) {
      expect(base[role]).toBe(hashPrompt(body));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it(".baseline.json is never treated as a role — promptDrift returns exactly DEFAULT_PROMPTS roles", async () => {
    const { dir, paths } = await tmpPaths();
    const roles = (await promptDrift(paths)).map((d) => d.role).sort();
    expect(roles).toEqual(Object.keys(DEFAULT_PROMPTS).sort());
    expect(roles).not.toContain(".baseline");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("promptDrift is a PURE read — it neither creates nor modifies .baseline.json", async () => {
    const { dir, paths } = await tmpPaths();
    fs.rmSync(paths.promptBaseline, { force: true });
    await promptDrift(paths);
    expect(fs.existsSync(paths.promptBaseline)).toBe(false); // no write on read
    // And with a baseline present, a read leaves it byte-identical.
    await writeBaselineEntries(paths, { generator: "zzz" });
    const before = fs.readFileSync(paths.promptBaseline, "utf8");
    await promptDrift(paths);
    expect(fs.readFileSync(paths.promptBaseline, "utf8")).toBe(before);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("classifies `stale` — disk matches baseline but the default moved past it (safe to adopt)", async () => {
    const { dir, paths } = await tmpPaths();
    const diskText = "an older default the project has never touched\n";
    fs.writeFileSync(paths.promptFile("reviewer"), diskText);
    // Baseline records THAT older default's hash — so disk == baseline, but baseline != current default.
    await writeBaselineEntries(paths, { reviewer: hashPrompt(diskText) });
    const byRole = Object.fromEntries((await promptDrift(paths)).map((d) => [d.role, d.state]));
    expect(byRole["reviewer"]).toBe("stale");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("classifies `local` — you edited it, the default is unchanged", async () => {
    const { dir, paths } = await tmpPaths();
    fs.writeFileSync(paths.promptFile("reviewer"), "my local tweak\n"); // baseline still == default
    const byRole = Object.fromEntries((await promptDrift(paths)).map((d) => [d.role, d.state]));
    expect(byRole["reviewer"]).toBe("local");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("classifies `conflict` — disk, baseline, and current default all differ (both moved)", async () => {
    const { dir, paths } = await tmpPaths();
    fs.writeFileSync(paths.promptFile("reviewer"), "my local edit\n"); // disk != default
    await writeBaselineEntries(paths, { reviewer: hashPrompt("some third older default\n") }); // baseline != default, != disk
    const byRole = Object.fromEntries((await promptDrift(paths)).map((d) => [d.role, d.state]));
    expect(byRole["reviewer"]).toBe("conflict");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("legacy fallback — no baseline entry ⇒ an edited role is `drifted`, never a wrong classification", async () => {
    const { dir, paths } = await tmpPaths();
    fs.rmSync(paths.promptBaseline, { force: true }); // legacy project: no baseline at all
    fs.writeFileSync(paths.promptFile("reviewer"), "edited with no baseline\n");
    const byRole = Object.fromEntries((await promptDrift(paths)).map((d) => [d.role, d.state]));
    expect(byRole["reviewer"]).toBe("drifted");
    // Never stale/local/conflict when unclassifiable.
    expect(["stale", "local", "conflict"]).not.toContain(byRole["reviewer"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("`same` wins even when the baseline is stale/absent (disk == current default)", async () => {
    const { dir, paths } = await tmpPaths();
    await writeBaselineEntries(paths, { reviewer: hashPrompt("a stale baseline\n") });
    // disk is untouched (== current default), so it must read `same` regardless of the baseline.
    const byRole = Object.fromEntries((await promptDrift(paths)).map((d) => [d.role, d.state]));
    expect(byRole["reviewer"]).toBe("same");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("sync adopts ONLY stale roles by default and refreshes the baseline → a re-check reads `same`", async () => {
    const { dir, paths } = await tmpPaths();
    // reviewer = stale (adoptable), planner = local (your edit, must be left alone by a bare sync).
    const staleText = "older reviewer default\n";
    fs.writeFileSync(paths.promptFile("reviewer"), staleText);
    await writeBaselineEntries(paths, { reviewer: hashPrompt(staleText) });
    fs.writeFileSync(paths.promptFile("planner"), "my planner edit\n");

    const drift = await promptDrift(paths);
    const summary = summarizePromptDrift(drift);
    expect(summary.stale).toContain("reviewer");
    expect(summary.local).toContain("planner");

    // Phase-level policy: a bare sync adopts stale only → pass exactly the stale roles.
    const written = await syncPrompts(paths, { roles: summary.stale });
    expect(written).toEqual(["reviewer"]);

    const after = Object.fromEntries((await promptDrift(paths)).map((d) => [d.role, d.state]));
    expect(after["reviewer"]).toBe("same"); // baseline refreshed on write
    expect(after["planner"]).toBe("local"); // your edit untouched
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cmdPrompts sync policy — stale-only vs --role vs --all (real phase, on-disk effect)", () => {
  const fakeCtx = (paths: Paths): Ctx => ({ root: paths.root, paths }) as unknown as Ctx;

  // Build a fixture with one role in each interesting state. Returns the on-disk texts so a test
  // can assert which files actually changed.
  async function scenario(): Promise<{ dir: string; paths: Paths; before: Record<string, string | null> }> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-cmdprompts-"));
    const paths = new Paths(dir);
    await paths.ensureScaffold();
    await seedPrompts(paths); // all `same`, baseline == default

    // stale: reviewer disk == baseline, baseline != current default.
    const staleText = "older reviewer default\n";
    fs.writeFileSync(paths.promptFile("reviewer"), staleText);
    // local: planner edited after seed (baseline stays == default).
    fs.writeFileSync(paths.promptFile("planner"), "my planner edit\n");
    // conflict: generator disk != baseline != default.
    fs.writeFileSync(paths.promptFile("generator"), "my generator edit\n");
    // drifted: evaluator edited AND its baseline entry removed (legacy).
    fs.writeFileSync(paths.promptFile("evaluator"), "evaluator edit no baseline\n");
    // missing: decomposer file absent.
    fs.rmSync(paths.promptFile("decomposer"));

    // Rewrite the baseline: reviewer→older hash, generator→a third hash, evaluator→removed.
    const base = await readBaseline(paths);
    base["reviewer"] = hashPrompt(staleText);
    base["generator"] = hashPrompt("some third older generator default\n");
    delete base["evaluator"];
    fs.writeFileSync(paths.promptBaseline, JSON.stringify(base, null, 2) + "\n");

    // Sanity: the states are what we intend.
    const st = Object.fromEntries((await promptDrift(paths)).map((d) => [d.role, d.state]));
    expect(st["reviewer"]).toBe("stale");
    expect(st["planner"]).toBe("local");
    expect(st["generator"]).toBe("conflict");
    expect(st["evaluator"]).toBe("drifted");
    expect(st["decomposer"]).toBe("missing");

    const before: Record<string, string | null> = {};
    for (const role of ["reviewer", "planner", "generator", "evaluator", "decomposer"])
      before[role] = fs.existsSync(paths.promptFile(role)) ? fs.readFileSync(paths.promptFile(role), "utf8") : null;
    return { dir, paths, before };
  }

  const read = (paths: Paths, role: string): string | null =>
    fs.existsSync(paths.promptFile(role)) ? fs.readFileSync(paths.promptFile(role), "utf8") : null;

  it("bare sync adopts ONLY `stale`; local/conflict/drifted/missing are left byte-identical", async () => {
    const { dir, paths, before } = await scenario();
    await cmdPrompts(fakeCtx(paths), ["sync"], {});
    // reviewer (stale) adopted → now the current default.
    expect(read(paths, "reviewer")).toBe(DEFAULT_PROMPTS.reviewer + "\n");
    // everything else untouched.
    expect(read(paths, "planner")).toBe(before["planner"]);
    expect(read(paths, "generator")).toBe(before["generator"]);
    expect(read(paths, "evaluator")).toBe(before["evaluator"]);
    expect(read(paths, "decomposer")).toBeNull(); // missing stays absent
    const st = Object.fromEntries((await promptDrift(paths)).map((d) => [d.role, d.state]));
    expect(st["reviewer"]).toBe("same"); // baseline refreshed
    expect(st["planner"]).toBe("local");
    expect(st["generator"]).toBe("conflict");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("--role X force-overwrites that one role regardless of state (a `conflict`), touching no other", async () => {
    const { dir, paths, before } = await scenario();
    await cmdPrompts(fakeCtx(paths), ["sync"], { role: "generator" });
    expect(read(paths, "generator")).toBe(DEFAULT_PROMPTS.generator + "\n"); // forced despite conflict
    expect(read(paths, "reviewer")).toBe(before["reviewer"]); // stale left (not this role)
    expect(read(paths, "planner")).toBe(before["planner"]);
    const st = Object.fromEntries((await promptDrift(paths)).map((d) => [d.role, d.state]));
    expect(st["generator"]).toBe("same");
    expect(st["reviewer"]).toBe("stale");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("--all overwrites EVERY non-`same` role (stale+local+conflict+drifted+missing)", async () => {
    const { dir, paths } = await scenario();
    await cmdPrompts(fakeCtx(paths), ["sync"], { all: true });
    for (const role of ["reviewer", "planner", "generator", "evaluator", "decomposer"])
      expect(read(paths, role)).toBe(DEFAULT_PROMPTS[role] + "\n");
    expect((await promptDrift(paths)).every((d) => d.state === "same")).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("zero-byte edge: a role truncated to '' is `local`, left by bare sync, adopted by --role", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-cmdprompts-empty-"));
    const paths = new Paths(dir);
    await paths.ensureScaffold();
    await seedPrompts(paths);
    fs.writeFileSync(paths.promptFile("reviewer"), ""); // zero-byte, baseline == default
    const st0 = Object.fromEntries((await promptDrift(paths)).map((d) => [d.role, d.state]));
    expect(st0["reviewer"]).toBe("local"); // NOT missing (file exists, just empty)

    await cmdPrompts(fakeCtx(paths), ["sync"], {}); // bare
    expect(fs.readFileSync(paths.promptFile("reviewer"), "utf8")).toBe(""); // untouched

    await cmdPrompts(fakeCtx(paths), ["sync"], { role: "reviewer" }); // force
    expect(fs.readFileSync(paths.promptFile("reviewer"), "utf8")).toBe(DEFAULT_PROMPTS.reviewer + "\n");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("summarizePromptDrift — buckets / actionable / line", () => {
  const drift = [
    { role: "reviewer", state: "stale" as const },
    { role: "planner", state: "local" as const },
    { role: "generator", state: "conflict" as const },
    { role: "evaluator", state: "drifted" as const },
    { role: "decomposer", state: "missing" as const },
    { role: "reconciler", state: "same" as const },
  ];

  it("buckets each state and is actionable when there are stale OR conflict roles", () => {
    const s = summarizePromptDrift(drift);
    expect(s.stale).toEqual(["reviewer"]);
    expect(s.local).toEqual(["planner"]);
    expect(s.conflict).toEqual(["generator"]);
    expect(s.drifted).toEqual(["evaluator"]);
    expect(s.missing).toEqual(["decomposer"]);
    expect(s.actionable).toBe(true);
  });

  it("the line NAMES stale roles (adoptable via sync) and mentions conflicts separately", () => {
    const { line } = summarizePromptDrift(drift);
    expect(line).toContain("reviewer"); // named as adoptable
    expect(line).toContain("sparra prompts sync");
    expect(line).toContain("generator"); // conflict mentioned separately
    expect(line).toMatch(/conflict/i);
  });

  it("is non-actionable with a null line when every role is `same`", () => {
    const s = summarizePromptDrift([{ role: "x", state: "same" as const }]);
    expect(s.actionable).toBe(false);
    expect(s.line).toBeNull();
  });

  it("is non-actionable when only local/drifted/missing (no adoptable update, no conflict)", () => {
    const s = summarizePromptDrift([
      { role: "a", state: "local" as const },
      { role: "b", state: "drifted" as const },
      { role: "c", state: "missing" as const },
    ]);
    expect(s.actionable).toBe(false);
    expect(s.line).toBeNull();
  });
});

describe("fs-prompts — field-use role-prompt fixes (#6 judge writes, #7 critic sandbox, #10 precondition)", () => {
  const cg = DEFAULT_PROMPTS["contract-generator"]!;
  const ce = DEFAULT_PROMPTS["contract-evaluator"]!;
  const rv = DEFAULT_PROMPTS["reviewer"]!;
  const count = (s: string, needle: string) => s.split(needle).length - 1;
  const lineWith = (s: string, needle: string) => s.split("\n").find((l) => l.includes(needle)) ?? "";
  /** A `- LABEL:` section's text, up to the next top-level `- X` bullet. */
  const section = (s: string, label: string) => {
    const start = s.indexOf(`- ${label}`);
    const next = s.slice(start + 2).search(/\n- [A-Z]/);
    return next < 0 ? s.slice(start) : s.slice(start, start + 2 + next);
  };

  it("contract-generator: the judge-write ban lives once, in the JUDGE-RUNNABLE FORM bullet, naming the integrity guard", () => {
    expect(count(cg, "integrity guard")).toBe(1);
    expect(count(cg, "The judge may not add or edit source/test files")).toBe(1);
    expect(lineWith(cg, "- JUDGE-RUNNABLE FORM:")).toContain(
      "The judge may not add or edit source/test files (the integrity guard reverts the write and voids the verdict)"
    );
  });

  it("contract-generator: routes checks through existing surfaces; an untested edge case is a GENERATOR test or a baseline finding, never a judge probe file", () => {
    const bullet = lineWith(cg, "- JUDGE-RUNNABLE FORM:");
    expect(bullet).toContain("route checks through existing tests, configured gates, the generator's own tests, and reading source");
    expect(bullet).toContain("an edge case nothing tests is a test the GENERATOR must write");
    expect(bullet).toContain("in a no-generator/baseline contract, a finding the judge records");
    expect(bullet).toContain("never a probe file the judge writes");
    // A scratch probe is allowed only under an ignored path (integrity.ts snapshots `--exclude-standard`).
    expect(count(cg, "scratch probe")).toBe(1);
    expect(bullet).toContain("a scratch probe only under a gitignored path");
  });

  it("contract-evaluator: SATISFIABILITY rejects a contract needing the judge to write a tracked or new non-ignored file, once", () => {
    const clause = "REJECT a contract whose verification needs the judge to write a tracked or new non-ignored file";
    expect(count(ce, clause)).toBe(1);
    expect(section(ce, "SATISFIABILITY:")).toContain(clause);
  });

  it("contract-evaluator: a gate its own sandbox can't run is checked from source, reported not run, not rejected — VERIFY sentences intact", () => {
    const verify = section(ce, "VERIFY AGAINST REAL SURFACE:");
    const clause = "When a configured gate can't run in YOUR sandbox";
    expect(count(ce, clause)).toBe(1);
    expect(verify).toContain(clause);
    expect(verify).toContain(
      "check from source that it exists and is correctly formed (Makefile target, script, test names), say it was not run, and don't reject over it"
    );
    for (const kept of [
      "EXECUTE it verbatim once",
      'NEVER report a command you could not execute as "confirmed runnable"',
      "the harness probes runnable-ness on agreement",
    ])
      expect(verify).toContain(kept);
  });

  it("reviewer: findings state a precondition, severity weighs it, the JSON shape carries the key — each once", () => {
    // rr-prompts generalized the precondition from security findings to every finding (Severity line).
    const enumText = "(`none` / `authenticated` / `local access` / `operator config`";
    expect(count(rv, enumText)).toBe(1);
    expect(lineWith(rv, "Severity: blocking =")).toContain(`every finding also states its precondition, separately: who can realistically hit it ${enumText}`);
    expect(lineWith(rv, "- Security (HIGH-severity)")).not.toMatch(/precondition/);
    const rule = "an issue needing credentials the attacker would already have is advisory unless it escalates privilege";
    expect(count(rv, rule)).toBe(1);
    expect(lineWith(rv, "Severity: blocking =")).toContain(rule);
    expect(count(rv, '"precondition":')).toBe(1);
    expect(lineWith(rv, '"severity": "blocking" | "advisory"')).toContain('"precondition":');
  });

  it("adds no section heading to the three edited roles", () => {
    const headings = (s: string) => s.split("\n").filter((l) => l.startsWith("#")).length;
    expect(headings(cg)).toBe(4); // the contract's own ## Item / I will build / I will verify by / Assertions
    expect(headings(ce)).toBe(0);
    expect(headings(rv)).toBe(0);
  });
});

describe("fl-prompts — Touchstone/Silverpoint field findings (T2 verify form, T6 CHANGELOG, T8 load attribution, T5 refusals, S1 one command per call)", () => {
  const cg = DEFAULT_PROMPTS["contract-generator"]!;
  const ce = DEFAULT_PROMPTS["contract-evaluator"]!;
  const gen = DEFAULT_PROMPTS.generator!;
  const ev = DEFAULT_PROMPTS.evaluator!;
  const rv = DEFAULT_PROMPTS.reviewer!;
  const count = (s: string, re: RegExp) => (s.match(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")) ?? []).length;
  const lineWith = (s: string, needle: string) => s.split("\n").find((l) => l.includes(needle)) ?? "";
  /** A `- LABEL` bullet's text, up to the next top-level `- X` bullet. */
  const section = (s: string, label: string) => {
    const start = s.indexOf(`- ${label}`);
    const next = s.slice(start + 2).search(/\n- [A-Z]/);
    return next < 0 ? s.slice(start) : s.slice(start, start + 2 + next);
  };
  const notInOtherRoles = (re: RegExp, owners: string[]) => {
    for (const [role, text] of Object.entries(DEFAULT_PROMPTS)) {
      if (!owners.includes(role)) expect(text, `unexpected restatement in role "${role}"`).not.toMatch(re);
    }
  };

  it("T2 contract-generator: ONE bare command per line, inside the EVERY VERIFY COMMAND bullet, with the full form rules", () => {
    const re = /one bare command per line/i;
    expect(count(cg, re)).toBe(1);
    const bullet = lineWith(cg, "- EVERY VERIFY COMMAND MUST RUN AS WRITTEN.");
    expect(bullet).toMatch(re);
    for (const forbidden of ["`&&`", "`;`", "`|`", "redirects", "subshells", "env-var prefixes", "shell variables"])
      expect(bullet).toContain(forbidden);
    expect(bullet).toContain('a repeat is "run it twice", not a chain');
    expect(bullet).toMatch(/each must exit 0 when done/);
    expect(bullet).toMatch(/Shell-only checks \([^)]*expected-nonzero checks\) go under a separate subheading AFTER the verify list/);
    expect(bullet).toContain("extraction stops at the next heading");
    // Shell-portability rules stay, now scoped to the shell-only checks.
    expect(bullet).toContain("zsh-reserved names");
    expect(bullet).toContain("MAIN checkout");
    notInOtherRoles(re, ["contract-generator"]);
  });

  it("T2 contract-generator: the contradicting chain advice is gone (no fail-fast, no rc=$? recipe)", () => {
    expect(cg).not.toMatch(/fail-fast/i);
    expect(cg).not.toContain("rc=$?");
  });

  it("T2 contract-evaluator: VERIFY AGAINST REAL SURFACE rejects a chain/pipe/shell-form or non-allowlisted argv[0] verify line, once; fail-fast gone", () => {
    const re = /REJECT a verify-section line that is a chain, pipe or other shell form[^.]*argv\[0\] is not an allowlisted build\/test runner/;
    expect(count(ce, re)).toBe(1);
    expect(section(ce, "VERIFY AGAINST REAL SURFACE:")).toMatch(re);
    expect(ce).not.toMatch(/fail-fast/i);
    notInOtherRoles(/REJECT a verify-section line/, ["contract-evaluator"]);
  });

  it("T6 generator: the blanket CHANGELOG ban is replaced by one contract-conditional rule", () => {
    expect(gen).not.toContain("Do NOT edit CHANGELOG.md or proposals yourself");
    const re = /Edit CHANGELOG\.md or a proposals file only when the agreed contract names it as a deliverable; otherwise REPORT deviations in the JSON block/;
    expect(count(gen, re)).toBe(1);
    expect(count(gen, /CHANGELOG/)).toBe(1);
  });

  it("T6 contract-generator: MANDATED SIDE-EFFECTS names CHANGELOG.md as a deliverable once; no other CHANGELOG rule in the role", () => {
    const re = /When conventions require a changelog entry, name CHANGELOG\.md explicitly as a deliverable/;
    expect(count(cg, re)).toBe(1);
    expect(lineWith(cg, "- MANDATED SIDE-EFFECTS UP FRONT")).toMatch(re);
    expect(count(cg, /CHANGELOG/)).toBe(1);
  });

  it("T8 evaluator: the load-attribution bullet carries the pre-existing load-sensitivity clause once, in no other role", () => {
    const re = /pre-existing load-sensitivity finding/i;
    expect(count(ev, re)).toBe(1);
    const bullet = lineWith(ev, "- Attribute a load-only failure to the ARTIFACT");
    expect(bullet).toMatch(re);
    expect(bullet).toContain("the change touches that test or what it exercises");
    expect(bullet).toContain("a `[VERIFIED BASELINE]` shows it passing at base");
    expect(bullet).toContain("fails only under the concurrent run, passes rerun alone");
    expect(bullet).toContain("in an untouched test with no such baseline");
    expect(bullet).toContain("not a failed assertion");
    expect(bullet).toMatch(/never run more than the one extra concurrent instance/i);
    // The CPU-saturation / runner-timeout attribution and its isolated re-run confirmation survive.
    expect(bullet).toContain("CPU saturation of the runner");
    expect(bullet).toContain("Confirm by re-running the aborted file(s) in isolation");
    notInOtherRoles(re, ["evaluator"]);
  });

  it("T8 evaluator: the concurrent-load probe is KEPT verbatim, and its ARTIFACT DEFECT verdict defers to the attribution bullet", () => {
    for (const kept of ["once QUIETLY and once while ANOTHER suite instance runs CONCURRENTLY", "your concurrent probe", "concurrent-load repetition"])
      expect(ev.split(kept).length - 1, kept).toBe(1);
    const probe = lineWith(ev, "once QUIETLY and once while ANOTHER suite instance runs CONCURRENTLY");
    expect(probe).toMatch(/ARTIFACT DEFECT \([^)]*\) when the next bullet attributes it to the artifact/);
  });

  it("T5 generator: a refused/approval-needing command is recorded and the task continues — never hold; the REQUIRED-input stop rule stays", () => {
    const re = /If a command is refused or needs approval \(e\.g\. a denied `git commit`\), record it in `deviations` or the report and carry on with the rest of the task/;
    expect(count(gen, re)).toBe(1);
    const line = lineWith(gen, "If a command is refused or needs approval");
    expect(line.startsWith("- ")).toBe(true); // a list item, not a new section
    // rr-prompts merged the never-hold clause with "nobody answers mid-run" (same bullet, stated once).
    expect(line).toMatch(/The run is headless and nobody answers mid-run: never stop to ask, wait or "hold" for a human or the conductor/);
    expect(count(gen, /"hold"/)).toBe(1);
    expect(gen).toContain("If a REQUIRED input is refused or missing");
    expect(gen).toContain("report it and stop rather than reconstructing it");
  });

  it("S1: 'one command per Bash call' appears exactly once in each of the four read-only roles and in no other role", () => {
    const re = /one command per Bash call/i;
    const owners = ["contract-generator", "contract-evaluator", "reviewer", "evaluator"];
    for (const role of owners) {
      const text = DEFAULT_PROMPTS[role]!;
      expect(count(text, re), role).toBe(1);
      const line = lineWith(text, "ne command per Bash call");
      const at = line.search(re);
      const clause = line.slice(at, at + 160);
      expect(clause, role).toContain("no shell variables");
      expect(clause, role).toContain("`;`/`&&` chains or pipes");
      expect(clause, role).toContain("prefer Read/Glob/Grep for reading");
    }
    // contract-evaluator folds it into the existing "run bare relative commands" sentence.
    expect(ce).toMatch(/run bare relative commands, one command per Bash call/);
    notInOtherRoles(re, owners);
  });

  it("each fold lands in existing structure: no new ALL-CAPS heading line", () => {
    // Standalone new lines are a plain sentence / a `- ` list item, never an ALL-CAPS section label.
    const capsHeading = /^[A-Z][A-Z0-9 &/'()-]{3,}[:.]/;
    expect(lineWith(cg, "one command per Bash call")).toMatch(/^Run one command per Bash call/);
    expect(lineWith(gen, "If a command is refused or needs approval")).toMatch(/^- If a command/);
    for (const line of [lineWith(cg, "one command per Bash call"), lineWith(gen, "If a command is refused")])
      expect(line).not.toMatch(capsHeading);
    // The other folds extend a pre-existing line (its original opening survives on the same line).
    expect(lineWith(ev, "one command per Bash call")).toMatch(/^ANCHOR ON THE ARTIFACT IN THE WORKING DIR\./);
    expect(lineWith(rv, "one command per Bash call")).toMatch(/^Read the actual change/);
    expect(lineWith(ce, "one command per Bash call")).toMatch(/^ANCHOR ON GIVEN INPUTS:/);
    expect(lineWith(ce, "REJECT a verify-section line")).toMatch(/^- VERIFY AGAINST REAL SURFACE:/);
    expect(lineWith(ev, "pre-existing load-sensitivity")).toMatch(/^- Attribute a load-only failure/);
    expect(lineWith(cg, "name CHANGELOG.md explicitly")).toMatch(/^- MANDATED SIDE-EFFECTS UP FRONT:/);
  });

  it("docs/build-loop.md documents the verify-section form and the load-only attribution rule, once each, keeping the probe text", () => {
    const doc = fs.readFileSync(path.join(process.cwd(), "docs/build-loop.md"), "utf8");
    expect(count(doc, /one bare command per line/i)).toBe(1);
    expect(count(doc, /pre-existing load-sensitivity finding/i)).toBe(1);
    expect(doc).toContain("the concurrent-load repetition belongs on the focused / diff-touched suites");
    for (const root of ["docs", "skills"]) {
      const walk = (dir: string): string[] =>
        fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
          e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith(".md") ? [path.join(dir, e.name)] : []
        );
      for (const f of walk(path.join(process.cwd(), root))) {
        const body = fs.readFileSync(f, "utf8");
        for (const stale of ["fail-fast", "rc=$?", "Do NOT edit CHANGELOG"]) expect(body, `${f}: ${stale}`).not.toContain(stale);
      }
    }
  });
});

describe("fv-prompts — Silverpoint #3 critique order + #5 the graded tree excludes .sparra/", () => {
  const cg = DEFAULT_PROMPTS["contract-generator"]!;
  const ce = DEFAULT_PROMPTS["contract-evaluator"]!;
  const ev = DEFAULT_PROMPTS.evaluator!;
  const once = (s: string, re: RegExp) => (s.match(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")) ?? []).length;
  const lineWith = (s: string, needle: string) => s.split("\n").find((l) => l.includes(needle)) ?? "";
  /** A `- LABEL` bullet's text, up to the next top-level `- X` bullet. */
  const section = (s: string, label: string) => {
    const start = s.indexOf(`- ${label}`);
    const next = s.slice(start + 2).search(/\n- [A-Z]/);
    return next < 0 ? s.slice(start) : s.slice(start, start + 2 + next);
  };

  it("#3 contract-evaluator: the FIRST critique lists scope/fidelity before mechanics, mechanics capped — once, on the batching line", () => {
    const re = /check scope and fidelity before mechanics: list contradictions with the brief, surfaces the change reaches that the contract misses, and missing selector\/edge cases first, then mechanical items \(command form, shell portability\) after them, at most 5, merging similar ones/;
    expect(once(ce, re)).toBe(1);
    const batchLine = lineWith(ce, "Batch ALL blocking issues into your FIRST critique");
    expect(batchLine).toMatch(re);
    // The ordering sits after the batch rule and before the RE-CRITIQUE clause on the same line.
    expect(batchLine.indexOf("Batch ALL blocking")).toBeLessThan(batchLine.search(re));
    expect(batchLine.search(re)).toBeLessThan(batchLine.indexOf("RE-CRITIQUE round"));
  });

  it("#3 contract-evaluator: a NEW re-critique item about text unchanged since round 1 says why it was missed — once, in the RE-CRITIQUE clause", () => {
    const re = /a NEW item about text unchanged since round 1 must say why it was missed/;
    expect(once(ce, re)).toBe(1);
    const batchLine = lineWith(ce, "Batch ALL blocking issues into your FIRST critique");
    expect(batchLine.search(re)).toBeGreaterThan(batchLine.indexOf("RE-CRITIQUE round"));
    expect(batchLine).toContain("raise nothing new outside the changed text unless correctness-critical");
  });

  it("#5 contract-evaluator: SATISFIABILITY rejects a contract that grades a gitignored .sparra/ file — once", () => {
    const re = /REJECT a contract that grades a gitignored `\.sparra\/` file/;
    expect(once(ce, re)).toBe(1);
    expect(section(ce, "SATISFIABILITY:")).toMatch(re);
    expect(ce).not.toMatch(/holdout/i); // E1 still holds
  });

  it("#5 contract-generator: never make a gitignored .sparra/ file a graded artifact; report inlined, red-run output in report/tracked test — once, in JUDGE-RUNNABLE FORM", () => {
    const re = /Never make a gitignored `\.sparra\/` file \(reports, red-run logs\) a graded artifact/;
    expect(once(cg, re)).toBe(1);
    const bullet = lineWith(cg, "- JUDGE-RUNNABLE FORM:");
    expect(bullet).toMatch(re);
    expect(bullet).toContain("the generator's report reaches the judge inlined (a `reportPath` / the loop default)");
    expect(bullet).toContain("red-run output belongs in the report or in a tracked test");
  });

  it("#5 evaluator: an inlined report's .sparra/ paths are outside the graded tree, judged from the report — once, in PROCESS step 2", () => {
    const re = /When a generator report is inlined, the `\.sparra\/` paths it names are outside the graded tree/;
    expect(once(ev, re)).toBe(1);
    const step2 = lineWith(ev, "2. Mark EVERY assertion PASS/FAIL");
    expect(step2).toMatch(re);
    expect(step2).toContain("judge them from the inlined report, never fail an assertion only because a `.sparra/` file is absent from the snapshot");
  });

  it("docs/build-loop.md documents the critique order and the not-graded .sparra/ rule, once each, beside the Delta-critique bullet", () => {
    const doc = fs.readFileSync(path.join(process.cwd(), "docs/build-loop.md"), "utf8");
    const order = /\*\*Critique order\.\*\*[^\n]*scope and fidelity before mechanics[^\n]*capped at 5[^\n]*why it was missed/;
    const graded = /\*\*Gitignored `\.sparra\/` files are not graded\.\*\*[^\n]*judged inlined/;
    expect(once(doc, order)).toBe(1);
    expect(once(doc, graded)).toBe(1);
    expect(once(doc, /why it was missed/i)).toBe(1);
    expect(once(doc, /not graded/i)).toBe(1);
    const lines = doc.split("\n");
    const delta = lines.findIndex((l) => l.includes("**Delta-critique protocol on re-critique rounds.**"));
    expect(lines[delta + 1]).toMatch(order);
    expect(lines[delta + 2]).toMatch(graded);
  });
});

// fl-signals S2 A19: the per-stale-role "what changed" is built ONCE (buildPromptDriftNote) and the
// MCP envelope, `role run --json` and `sparra prompts status` all show the same summary.
describe("promptDrift.changes — one shared builder across MCP, CLI --json and prompts status (A19)", () => {
  const SENTINEL = "PROJECT_SECRET_SENTINEL_9f3";

  /** evaluator = stale (disk == recorded baseline, default moved): the "old baseline" is the
   *  current default with line 3 edited and line 5 deleted. generator carries a local edit with a
   *  sentinel, and so does a non-prompt project file — neither may reach the note. */
  async function staleFixture() {
    const { dir, paths } = await tmpPaths();
    const lines = DEFAULT_PROMPTS["evaluator"]!.split("\n");
    const old = [...lines.slice(0, 2), "an older evaluator line", lines[3]!, ...lines.slice(5)].join("\n");
    fs.writeFileSync(paths.promptFile("evaluator"), old);
    await writeBaselineEntries(paths, { evaluator: hashPrompt(old) });
    fs.writeFileSync(paths.promptFile("generator"), `${DEFAULT_PROMPTS["generator"]}\n${SENTINEL}\n`);
    fs.writeFileSync(path.join(dir, "notes.md"), SENTINEL);
    const ctx = { root: dir, paths, config: defaultConfig(), store: StateStore.create(paths, "greenfield") } as unknown as Ctx;
    const expected = promptChangeSummary(old, DEFAULT_PROMPTS["evaluator"]!);
    return { dir, paths, ctx, expected };
  }

  const fakeRun = (async () => ({
    ok: true, roleKind: "evaluator", backend: "claude", model: "opus", resultText: "graded",
    traceDir: "/t/", sessionId: "s", costUsd: 0, tokens: 1, errors: [],
  })) as never;

  const captureStdout = async (fn: () => Promise<unknown>): Promise<string> => {
    let out = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
      return true;
    });
    try {
      await fn();
    } finally {
      spy.mockRestore();
    }
    return out;
  };

  it("MCP changes == CLI --json changes == the prompts status line; no project text beyond the prompt file", async () => {
    const { dir, ctx, expected } = await staleFixture();
    expect(expected.added).toBeGreaterThan(0);
    expect(expected.firstDiff?.line).toBe(3);

    const mcp = await handleRunRole(dir, { roleKind: "evaluator" }, undefined, {
      loadCtxFn: (async () => ctx) as never,
      autoProbeFn: async () => {},
      runRoleFn: fakeRun,
    });
    expect(mcp.isError).toBeFalsy();
    const mcpDrift = JSON.parse(mcp.content[0]!.text).promptDrift;
    expect(mcpDrift.stale).toEqual(["evaluator"]);
    expect(mcpDrift.changes).toEqual([{ role: "evaluator", ...expected }]);
    expect(JSON.stringify(mcpDrift)).not.toContain(SENTINEL);

    const cli = JSON.parse(await captureStdout(() => cmdRoleRun(ctx, { kind: "evaluator", json: true }, fakeRun, async () => {})));
    expect(cli.promptDrift.changes).toEqual(mcpDrift.changes);
    expect(cli.promptDrift).toEqual(mcpDrift);

    const prev = process.env.SPARRA_LOG_IN_TESTS;
    process.env.SPARRA_LOG_IN_TESTS = "1";
    let status: string;
    try {
      status = await captureStdout(() => cmdPrompts(ctx, ["status"], {}));
    } finally {
      if (prev === undefined) delete process.env.SPARRA_LOG_IN_TESTS;
      else process.env.SPARRA_LOG_IN_TESTS = prev;
    }
    const plain = status.replace(/\x1b\[[0-9;]*m/g, "");
    expect(plain).toContain(`evaluator: +${expected.added}/-${expected.removed} lines; first difference at line 3: "an older evaluator line"`);
    expect(plain).toContain(renderPromptChange("evaluator", expected));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the stale role's prompt file deleted → the note still builds, no throw, no changes entry for it", async () => {
    const { dir, paths } = await staleFixture();
    // Keep the drift state `stale` (the file is gone only by the time changes are read) — the
    // builder must degrade, not throw, on an unreadable file.
    const drift = await promptDrift(paths);
    fs.rmSync(paths.promptFile("evaluator"));
    const note = await buildPromptDriftNote(paths, async () => drift);
    expect(note).not.toBeNull();
    expect(note!.stale).toEqual(["evaluator"]);
    expect(note!.changes).toBeUndefined();
    // And with the real drift read the role is now `missing` — no note entry, still no throw.
    const real = await buildPromptDriftNote(paths);
    expect(real?.changes ?? []).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("promptChangeSummary — line-level LCS 'what changed' (A18)", () => {
  it("counts adds/removes, points at the first edited line, truncates to 120; identical → zeros/null", () => {
    const long = "L".repeat(200);
    const def = ["a", "b", long, "d", "e"].join("\n");
    const proj = ["a", "b", "EDITED", "e"].join("\n"); // line 3 edited, line 4 deleted
    const s = promptChangeSummary(proj, def);
    expect(s.added).toBe(2);
    expect(s.removed).toBe(1);
    expect(s.firstDiff?.line).toBe(3);
    expect(s.firstDiff!.project).toBe("EDITED");
    expect(s.firstDiff!.default.length).toBeLessThanOrEqual(120);
    expect(s.firstDiff!.default.length).toBeLessThan(long.length);
    expect(promptChangeSummary(def, def)).toEqual({ added: 0, removed: 0, firstDiff: null });
  });

  it("boundaries: a pure append points past the project's end; an empty project file counts every default line", () => {
    const appended = promptChangeSummary("a\nb", "a\nb\nc");
    expect(appended).toEqual({ added: 1, removed: 0, firstDiff: { line: 3, project: "", default: "c" } });
    const empty = promptChangeSummary("", "a\nb");
    expect(empty.added).toBe(2);
    expect(empty.removed).toBe(1); // the single empty line
    expect(empty.firstDiff?.line).toBe(1);
  });
});

describe("rr-prompts — no mid-run waits, no left-running background commands, no hook evasion; reviewer reachability + diagnosis evidence", () => {
  const gen = DEFAULT_PROMPTS.generator!;
  const rv = DEFAULT_PROMPTS.reviewer!;
  const count = (s: string, re: RegExp) => (s.match(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")) ?? []).length;
  const lineWith = (s: string, needle: string) => s.split("\n").find((l) => l.includes(needle)) ?? "";
  const onlyIn = (re: RegExp, owner: string) => {
    for (const [role, text] of Object.entries(DEFAULT_PROMPTS)) expect(count(text, re), role).toBe(role === owner ? 1 : 0);
  };
  const doc = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");

  it("generator: nobody answers mid-run — decide, note it, finish with the report — inside the refused-command bullet, once", () => {
    const re = /nobody answers mid-run: never stop to ask, wait or "hold" for a human or the conductor — decide, note the decision in `deviations`, finish, and end with the report/;
    onlyIn(re, "generator");
    const line = lineWith(gen, "nobody answers mid-run");
    expect(line).toMatch(/^- If a command is refused or needs approval/);
    expect(count(gen, /"hold"/)).toBe(1);
    expect(count(gen, /nobody answers/)).toBe(1);
  });

  it("generator: no background command left running at end of turn; report what was not run; the report is the final message — once", () => {
    const re = /Don't end a turn with a background command still running — wait for it or stop it, and report what was not run; the report is your final message/;
    onlyIn(re, "generator");
    expect(lineWith(gen, "background command still running")).toMatch(/^Emit the report JSON as soon as your gates verify/);
    expect(count(gen, /final message/)).toBe(1);
  });

  it("generator: a hook/guard refusal → another permitted tool or a report; never disguise, split or encode the command — once", () => {
    const re = /When a hook or guard refuses a command, use another permitted tool \(e\.g\. Edit for a file change\) or report it — never disguise, split or encode the command to get past it/;
    onlyIn(re, "generator");
    expect(lineWith(gen, "never disguise, split or encode")).toMatch(/^- If a command is refused or needs approval/);
  });

  it("reviewer: every finding states who can hit it via the one precondition key; severity is separate and blocking needs both", () => {
    expect(rv).not.toMatch(/security findings? only/i);
    expect(rv).not.toMatch(/security finding states its precondition/i);
    expect(count(rv, /"precondition":/)).toBe(1);
    expect(rv).toContain('"precondition": "who can realistically hit it"');
    // No parallel reachability field in the JSON shape.
    const shape = lineWith(rv, '"severity": "blocking" | "advisory"');
    expect(shape).not.toMatch(/"(reachability|reach|exposure|who)":/);
    const severity = lineWith(rv, "Severity: blocking =");
    expect(severity).toContain("Severity is how bad a finding is; every finding also states its precondition, separately: who can realistically hit it");
    expect(severity).toContain("blocking needs both a real severity and a realistic precondition — a narrow race or a safe-direction trade-off is advisory");
    expect(count(rv, /blocking needs both/)).toBe(1);
  });

  it("reviewer: check the evidence behind a brief's diagnosis before judging the fix — once, as a look-for bullet", () => {
    const re = /when the brief gives a diagnosis, check that the evidence \(logs, code\) supports it before judging the fix; a fix judged only against an unsupported diagnosis is a finding/;
    onlyIn(re, "reviewer");
    expect(lineWith(rv, "when the brief gives a diagnosis")).toMatch(/^- Unsupported diagnosis:/);
  });

  it("adds no heading or ALL-CAPS section line to the generator or reviewer", () => {
    const headings = (s: string) => s.split("\n").filter((l) => l.startsWith("#")).length;
    expect(headings(gen)).toBe(0);
    expect(headings(rv)).toBe(0);
    const capsHeading = /^[A-Z][A-Z0-9 &/'()-]{3,}[:.]/;
    for (const needle of ["nobody answers mid-run", "background command still running", "never disguise, split or encode"])
      expect(lineWith(gen, needle)).not.toMatch(capsHeading);
    expect(lineWith(rv, "Unsupported diagnosis")).not.toMatch(capsHeading);
  });

  it("loop skill: a joint-review step after all units merge, and the readable-inputs rule for walled roles", () => {
    const core = doc("skills/sparra-loop/references/loop-core.md");
    const joint = core.slice(core.indexOf("## Joint review"));
    expect(core.indexOf("## Joint review")).toBeGreaterThan(core.indexOf("## Decide"));
    for (const clause of ["after all units merge", "merged branch", "fix unit", "only the delta", "earlier findings attached", "no new blocking finding", "recorded acceptance", "single small unit"])
      expect(joint, clause).toContain(clause);
    expect(doc("skills/sparra-loop/references/loop-plan.md")).toMatch(/joint review/i);
    for (const rel of ["skills/sparra-loop/references/loop-plan.md", "skills/sparra-loop/references/interactive-build.md"]) {
      const body = doc(rel);
      expect(body, rel).toContain("outside `.sparra/`");
      expect(body, rel).toMatch(/only `\.sparra\/briefs\/` and\s+`\.sparra\/contracts\/`/);
    }
  });
});
