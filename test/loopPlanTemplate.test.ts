import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The PLAN.md template in `skills/sparra-loop/references/loop-plan.md` is what a conductor copies,
 * and the `sparra-loop-companion` mod's parser must read it. The mod's own suite (`make mods-check`,
 * not part of `npm test`) parses a VERBATIM copy; this test keeps the copy and the skill identical and
 * runs the mod's pure parser on the skill's template under vitest too.
 */

const root = process.cwd();
const SKILL_REF = path.join(root, "skills", "sparra-loop", "references", "loop-plan.md");
const MOD_TEST = path.join(root, "mods", "sparra-loop-companion", "tests", "companion.test.ts");
// A non-literal specifier keeps tsc from type-checking the mod (its types need the claude-code host).
const MOD_PLAN = path.join(root, "mods", "sparra-loop-companion", "hooks", "plan.ts");

function skillTemplate(): string {
  const m = /```markdown\n([\s\S]*?)```/.exec(fs.readFileSync(SKILL_REF, "utf8"));
  expect(m, "loop-plan.md has a ```markdown template block").not.toBeNull();
  return m![1]!;
}

function modTemplate(): string {
  const src = fs.readFileSync(MOD_TEST, "utf8");
  const m = /const TEMPLATE = `([\s\S]*?)`\n/.exec(src);
  expect(m, "companion.test.ts embeds const TEMPLATE").not.toBeNull();
  return m![1]!.replace(/\\`/g, "`");
}

interface ModPlan {
  parsePlan(md: string): { title: string; units: { id: string; status: string; score?: number }[]; handoff?: string; rules: string[] };
}

describe("loop-plan template ↔ companion mod parser", () => {
  it("the mod test's TEMPLATE is the skill's template, verbatim", () => {
    expect(modTemplate()).toBe(skillTemplate());
  });

  it("the mod parser reads the skill template: title, units incl. non-U<n> ids, rules, handoff", async () => {
    const { parsePlan } = (await import(MOD_PLAN)) as ModPlan;
    const p = parsePlan(skillTemplate());
    expect(p.title).toBe("Auth hardening — loop plan");
    expect(p.units.map((u) => [u.id, u.status, u.score])).toEqual([
      ["auth-i1", "done", 93],
      ["auth-i2", "open", undefined],
      ["U3", "later", undefined],
    ]);
    expect(p.rules).toHaveLength(3);
    expect(p.handoff).toMatch(/^## Handoff/);
  });
});
