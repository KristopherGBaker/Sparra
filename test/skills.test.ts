import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveSkills, skillsForRole, inlineSkillsBlock, buildSkillPlugin } from "../src/sdk/skills.ts";
import { defaultConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";

function tmpRoot(skills: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-skills-test-"));
  for (const [name, body] of Object.entries(skills)) {
    const sdir = path.join(dir, "skills", name);
    fs.mkdirSync(sdir, { recursive: true });
    fs.writeFileSync(path.join(sdir, "SKILL.md"), body);
  }
  return dir;
}

function ctxWith(root: string, mut: (c: ReturnType<typeof defaultConfig>) => void): Ctx {
  const config = defaultConfig();
  mut(config);
  return { root, config } as unknown as Ctx;
}

describe("resolveSkills", () => {
  it("resolves a repo skills/ skill and reads its SKILL.md", () => {
    const root = tmpRoot({ demo: "# demo\n\nDo the demo thing." });
    const r = resolveSkills(["demo"], root);
    expect(r).toHaveLength(1);
    expect(r[0]!.name).toBe("demo");
    expect(r[0]!.skillMd).toMatch(/Do the demo thing/);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("skips missing skills without throwing", () => {
    const root = tmpRoot({ demo: "# demo\n\nx" });
    const r = resolveSkills(["demo", "nope-not-real-xyz"], root);
    expect(r.map((s) => s.name)).toEqual(["demo"]);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("skillsForRole", () => {
  it("builder roles inherit build.skills; grading roles do not", () => {
    const root = tmpRoot({ demo: "# demo\n\nx" });
    const ctx = ctxWith(root, (c) => (c.build.skills = ["demo"]));
    expect(skillsForRole(ctx, "generator").map((s) => s.name)).toEqual(["demo"]);
    expect(skillsForRole(ctx, "prototyper").map((s) => s.name)).toEqual(["demo"]);
    expect(skillsForRole(ctx, "evaluator")).toHaveLength(0);
    expect(skillsForRole(ctx, "reviewer")).toHaveLength(0);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("an explicit role.skills overrides build.skills (and enables non-builder roles)", () => {
    const root = tmpRoot({ demo: "# demo\n\nx", alt: "# alt\n\ny" });
    const ctx = ctxWith(root, (c) => {
      c.build.skills = ["demo"];
      c.roles.evaluator.skills = ["alt"]; // opt the evaluator in explicitly
      c.roles.generator.skills = ["alt"]; // override the builder's inherited set
    });
    expect(skillsForRole(ctx, "evaluator").map((s) => s.name)).toEqual(["alt"]);
    expect(skillsForRole(ctx, "generator").map((s) => s.name)).toEqual(["alt"]);
    expect(skillsForRole(ctx, "prototyper").map((s) => s.name)).toEqual(["demo"]);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("inlineSkillsBlock (Codex fallback)", () => {
  it("inlines name + SKILL.md body", () => {
    const block = inlineSkillsBlock([{ name: "demo", dir: "/x", skillMd: "# demo\n\nThe body." }]);
    expect(block).toMatch(/## Available skills/);
    expect(block).toMatch(/Skill: demo/);
    expect(block).toMatch(/The body\./);
  });
  it("is empty for no skills", () => {
    expect(inlineSkillsBlock([])).toBe("");
  });
});

describe("buildSkillPlugin (Claude native)", () => {
  it("wraps skills as a local plugin and cleans up", () => {
    const root = tmpRoot({ demo: "# demo\n\nx" });
    const resolved = resolveSkills(["demo"], root);
    const plug = buildSkillPlugin(resolved);
    expect(plug.names).toEqual(["demo"]);
    expect(fs.existsSync(path.join(plug.path, ".claude-plugin", "plugin.json"))).toBe(true);
    expect(fs.existsSync(path.join(plug.path, "skills", "demo", "SKILL.md"))).toBe(true);
    plug.cleanup();
    expect(fs.existsSync(plug.path)).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("repo symlinks in skill dirs are never dereferenced out of the skill dir (sec-d)", () => {
  const SECRET = "OUTSIDE-SECRET-7f3a9c";

  /** A root with an outside secret file next to it; returns both. */
  function withSecret(): { root: string; secret: string; base: string } {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-skills-sym-"));
    const secret = path.join(base, "secret.txt");
    fs.writeFileSync(secret, SECRET);
    const root = path.join(base, "repo");
    fs.mkdirSync(path.join(root, "skills"), { recursive: true });
    return { root, secret, base };
  }

  /** Every file's content under `dir` (following nothing — lstat walk, reading only regular files). */
  function allContent(dir: string): string {
    let out = "";
    for (const rel of fs.readdirSync(dir, { recursive: true, encoding: "utf8" })) {
      const abs = path.join(dir, rel);
      const st = fs.lstatSync(abs);
      if (st.isFile()) out += fs.readFileSync(abs, "utf8");
      if (st.isSymbolicLink()) {
        // A copied link must not lead outside the copy's own skill dir.
        try {
          out += fs.statSync(abs).isFile() ? fs.readFileSync(abs, "utf8") : "";
        } catch {
          /* dangling */
        }
      }
    }
    return out;
  }

  it("a SKILL.md that is a symlink to an outside file is rejected (with a warning) and never read", () => {
    const { root, secret, base } = withSecret();
    fs.mkdirSync(path.join(root, "skills", "evil"));
    fs.symlinkSync(secret, path.join(root, "skills", "evil", "SKILL.md"));
    fs.mkdirSync(path.join(root, "skills", "good"));
    fs.writeFileSync(path.join(root, "skills", "good", "SKILL.md"), "# good\n\nregular skill");
    const warnings: string[] = [];
    const prev = process.env.SPARRA_LOG_IN_TESTS;
    process.env.SPARRA_LOG_IN_TESTS = "1";
    const orig = process.stdout.write;
    process.stdout.write = ((c: unknown) => (warnings.push(String(c)), true)) as typeof process.stdout.write;
    let r: ReturnType<typeof resolveSkills>;
    try {
      r = resolveSkills(["evil", "good"], root);
    } finally {
      process.stdout.write = orig;
      if (prev === undefined) delete process.env.SPARRA_LOG_IN_TESTS;
      else process.env.SPARRA_LOG_IN_TESTS = prev;
    }
    expect(r.map((s) => s.name)).toEqual(["good"]); // the in-dir regular skill still loads
    expect(warnings.join("")).toMatch(/skill "evil" rejected: SKILL\.md/);
    expect(inlineSkillsBlock(r)).not.toContain(SECRET);
    const plug = buildSkillPlugin(r);
    expect(allContent(plug.path)).not.toContain(SECRET);
    plug.cleanup();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("a skill with references/x.md -> outside file is rejected; outside content never inlined or copied", () => {
    const { root, secret, base } = withSecret();
    const sdir = path.join(root, "skills", "leaky");
    fs.mkdirSync(path.join(sdir, "references"), { recursive: true });
    fs.writeFileSync(path.join(sdir, "SKILL.md"), "# leaky\n\nsee references/x.md");
    fs.symlinkSync(secret, path.join(sdir, "references", "x.md"));
    const r = resolveSkills(["leaky"], root);
    expect(r).toHaveLength(0);
    expect(inlineSkillsBlock(r)).not.toContain(SECRET);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("buildSkillPlugin (defense in depth) never copies a dereferenced outside file, keeps in-dir links", () => {
    const { root, secret, base } = withSecret();
    const sdir = path.join(root, "skills", "mixed");
    fs.mkdirSync(path.join(sdir, "references"), { recursive: true });
    fs.writeFileSync(path.join(sdir, "SKILL.md"), "# mixed");
    fs.writeFileSync(path.join(sdir, "references", "real.md"), "in-dir content");
    fs.symlinkSync("real.md", path.join(sdir, "references", "alias.md"));
    fs.symlinkSync(secret, path.join(sdir, "references", "x.md"));
    fs.symlinkSync(base, path.join(sdir, "updir"));
    // Hand-built (bypassing resolveSkills' rejection) to prove the copy filter on its own.
    const plug = buildSkillPlugin([{ name: "mixed", dir: sdir, skillMd: "# mixed" }]);
    const copy = path.join(plug.path, "skills", "mixed");
    expect(fs.readFileSync(path.join(copy, "references", "real.md"), "utf8")).toBe("in-dir content");
    expect(fs.existsSync(path.join(copy, "references", "x.md"))).toBe(false);
    expect(fs.existsSync(path.join(copy, "updir"))).toBe(false);
    expect(fs.lstatSync(path.join(copy, "references", "alias.md")).isSymbolicLink()).toBe(true);
    expect(allContent(plug.path)).not.toContain(SECRET);
    plug.cleanup();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("a repo skill DIR that is a symlink out of the repo is rejected (its outside SKILL.md never read)", () => {
    const { root, base } = withSecret();
    const outsideSkill = path.join(base, "outside-skill");
    fs.mkdirSync(outsideSkill);
    fs.writeFileSync(path.join(outsideSkill, "SKILL.md"), `# outside\n${SECRET}`);
    fs.symlinkSync(outsideSkill, path.join(root, "skills", "linked"));
    const r = resolveSkills(["linked"], root);
    expect(r).toHaveLength(0);
    expect(inlineSkillsBlock(r)).not.toContain(SECRET);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("an in-dir symlink (references/alias.md -> real.md) does not reject the skill", () => {
    const { root, base } = withSecret();
    const sdir = path.join(root, "skills", "fine");
    fs.mkdirSync(path.join(sdir, "references"), { recursive: true });
    fs.writeFileSync(path.join(sdir, "SKILL.md"), "# fine");
    fs.writeFileSync(path.join(sdir, "references", "real.md"), "ok");
    fs.symlinkSync("real.md", path.join(sdir, "references", "alias.md"));
    expect(resolveSkills(["fine"], root).map((s) => s.name)).toEqual(["fine"]);
    fs.rmSync(base, { recursive: true, force: true });
  });
});
