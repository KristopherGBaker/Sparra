import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

/** Antigravity (`agy`) loads only the first 24,000 bytes of a skill's SKILL.md; anything after that
 *  is silently cut off. `make agy-check` validates the staged plugin but does not enforce this, so
 *  pin it here for every bundled skill. */
const AGY_SKILL_BYTE_LIMIT = 24_000;

describe("bundled skills fit agy's SKILL.md load limit", () => {
  const root = path.join(process.cwd(), "skills");
  for (const name of fs.readdirSync(root)) {
    const file = path.join(root, name, "SKILL.md");
    if (!fs.existsSync(file)) continue;
    it(`skills/${name}/SKILL.md is under ${AGY_SKILL_BYTE_LIMIT} bytes`, () => {
      expect(fs.statSync(file).size).toBeLessThan(AGY_SKILL_BYTE_LIMIT);
    });
  }
});
