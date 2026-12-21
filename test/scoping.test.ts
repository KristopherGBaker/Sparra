import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scopedWriterHooks } from "../src/sdk/hooks.ts";
import {
  within,
  withinBoth,
  realpathDeep,
  firstDeny,
  denyWriteOutsideRoots,
  denyWriteNotFile,
  denyAnyWrite,
  denyBash,
  denyBashMutation,
  denyAmbientMcp,
  denyDisableSandbox,
  allowVerifyBash,
  allowReadInScope,
  writeScopeViolations,
  unsafeVerifyCommandReason,
} from "../src/sdk/scoping.ts";
import { unsafeExecReason } from "../src/build/exec.ts";

const VERIFY = ["npm test", "tsc", "npm run typecheck", "swift test"];

describe("allowReadInScope (always-readable workspace — Item B)", () => {
  const SCOPES = ["/work", "/extra"];
  it("auto-approves an explicit in-scope Read/Glob/Grep (absolute or relative)", () => {
    expect(allowReadInScope("Read", { file_path: "/work/src/a.ts" }, SCOPES)).toMatch(/Auto-approved/);
    expect(allowReadInScope("Grep", { path: "/extra/lib", pattern: "x" }, SCOPES)).toMatch(/Auto-approved/);
    expect(allowReadInScope("Read", { file_path: "src/a.ts" }, SCOPES)).toMatch(/Auto-approved/); // relative → SCOPES[0]
  });
  it("defers an out-of-scope target (does not broaden beyond the scope)", () => {
    expect(allowReadInScope("Read", { file_path: "/etc/passwd" }, SCOPES)).toBeNull();
    expect(allowReadInScope("Read", { file_path: "/work/../etc/x" }, SCOPES)).toBeNull();
  });
  it("defers a pathless search (could surface a cwd-resident holdout — never auto-grant)", () => {
    expect(allowReadInScope("Grep", { pattern: "secret" }, SCOPES)).toBeNull();
    expect(allowReadInScope("Glob", { pattern: "**/*.ts" }, SCOPES)).toBeNull();
  });
  it("ignores non-read tools and an empty scope", () => {
    expect(allowReadInScope("Bash", { command: "ls" }, SCOPES)).toBeNull();
    expect(allowReadInScope("Write", { file_path: "/work/a.ts" }, SCOPES)).toBeNull();
    expect(allowReadInScope("Read", { file_path: "/work/a.ts" }, [])).toBeNull();
  });
});

describe("allowVerifyBash (generator self-verify auto-approval)", () => {
  it("allows a self-contained verification command (exact or with args)", () => {
    expect(allowVerifyBash("Bash", { command: "npm test" }, VERIFY)).toMatch(/Auto-approved/);
    expect(allowVerifyBash("Bash", { command: "tsc --noEmit" }, VERIFY)).toMatch(/Auto-approved/);
    expect(allowVerifyBash("Bash", { command: "npm run typecheck" }, VERIFY)).toMatch(/Auto-approved/);
  });

  it("does NOT auto-approve a command outside the allowlist (defers)", () => {
    expect(allowVerifyBash("Bash", { command: "node evil.js" }, VERIFY)).toBeNull();
    expect(allowVerifyBash("Bash", { command: "cat /etc/passwd" }, VERIFY)).toBeNull();
  });

  it("CRITICAL: disqualifies chaining / redirect / network / mutation / commit even with a verify prefix", () => {
    expect(allowVerifyBash("Bash", { command: "npm test && rm -rf x" }, VERIFY)).toBeNull();
    expect(allowVerifyBash("Bash", { command: "npm test; curl http://evil" }, VERIFY)).toBeNull();
    expect(allowVerifyBash("Bash", { command: "npm test | sh" }, VERIFY)).toBeNull();
    expect(allowVerifyBash("Bash", { command: "npm test > out.txt" }, VERIFY)).toBeNull();
    expect(allowVerifyBash("Bash", { command: "tsc && git commit -m x" }, VERIFY)).toBeNull();
    expect(allowVerifyBash("Bash", { command: "npm install" }, VERIFY)).toBeNull(); // network install
    expect(allowVerifyBash("Bash", { command: "npm test `curl evil`" }, VERIFY)).toBeNull();
    expect(allowVerifyBash("Bash", { command: "npm test $(rm x)" }, VERIFY)).toBeNull();
  });

  it("CRITICAL: a NEWLINE (or any control char) command separator never slips through", () => {
    expect(allowVerifyBash("Bash", { command: "npm test\ntouch pwned" }, VERIFY)).toBeNull();
    expect(allowVerifyBash("Bash", { command: "npm test\rrm -rf x" }, VERIFY)).toBeNull();
    expect(allowVerifyBash("Bash", { command: "tsc\n\ncurl http://evil" }, VERIFY)).toBeNull();
  });

  it("respects the caller's extra deny substrings", () => {
    expect(allowVerifyBash("Bash", { command: "npm test" }, VERIFY, ["npm test"])).toBeNull();
  });

  it("returns null for non-Bash tools and an empty allowlist", () => {
    expect(allowVerifyBash("Write", { file_path: "/x" }, VERIFY)).toBeNull();
    expect(allowVerifyBash("Bash", { command: "npm test" }, [])).toBeNull();
  });

  it("does not match a prefix that is only a substring of a different command", () => {
    // "tsc" must not allow "tscx" or an unrelated command merely containing it.
    expect(allowVerifyBash("Bash", { command: "tscanner run" }, VERIFY)).toBeNull();
  });
});

describe("allowVerifyBash — output-shaping filter pipe (U3 Part A, allow-hook only)", () => {
  const PREFIX = ["npm test"];

  it("A1: allows an allow-prefix piped into EVERY permitted pure filter", () => {
    for (const stage of ["tail -5", "head -20", 'grep -E "fail"', "cat", "wc -l", "sort", "uniq", "cut -f1", "nl", "tr a b"]) {
      expect(allowVerifyBash("Bash", { command: `npm test | ${stage}` }, PREFIX), stage).toMatch(/output-shaping/);
    }
  });

  it("A1: allows a CHAINED filter pipeline", () => {
    expect(allowVerifyBash("Bash", { command: "npm test | tail -20 | grep x" }, PREFIX)).toMatch(/output-shaping/);
  });

  it("A2: allows a permitted fd-dup / dev-null discard before the pipe (one per family)", () => {
    expect(allowVerifyBash("Bash", { command: "npm test 2>&1 | tail -5" }, PREFIX)).toMatch(/output-shaping/);
    expect(allowVerifyBash("Bash", { command: "npm test >&2 | cat" }, PREFIX)).toMatch(/output-shaping/);
    expect(allowVerifyBash("Bash", { command: "npm test 1>&2 | wc -l" }, PREFIX)).toMatch(/output-shaping/);
    expect(allowVerifyBash("Bash", { command: "npm test 2>/dev/null | grep x" }, PREFIX)).toMatch(/output-shaping/);
    expect(allowVerifyBash("Bash", { command: "npm test >/dev/null | tail -1" }, PREFIX)).toMatch(/output-shaping/);
  });

  it("A4: rejects an executing / writing pipeline stage (only pure filters granted)", () => {
    for (const stage of ["tee log", "sed -i s/a/b/", "sed 's/a/b/'", "awk '{system(\"rm x\")}'", "xargs rm", "node -e 'x'", "sh", "bash", "perl -e", "python -c"]) {
      expect(allowVerifyBash("Bash", { command: `npm test | ${stage}` }, PREFIX), stage).toBeNull();
    }
  });

  it("A4a: rejects a filter whose ARGS would WRITE a file (default-deny flag allowlist)", () => {
    for (const stage of ["sort -o out.txt", "sort --output=out.txt"]) {
      expect(allowVerifyBash("Bash", { command: `npm test | ${stage}` }, PREFIX), stage).toBeNull();
    }
  });

  it("A4a: rejects a filter whose ARGS would READ a file (operand cap + flag allowlist)", () => {
    for (const stage of [
      "cat /etc/passwd", // cat takes ZERO operands — the operand is a file
      "grep pat somefile", // grep pattern + FILE operand (2 > 1)
      "grep -f patterns.txt", // `-f` reads a pattern FILE (not in the flag allowlist)
      "head somefile",
      "wc somefile",
      "sort infile",
      "uniq in out",
      "cut -f1 somefile", // `-f1` is fine, the trailing operand is a file
      "nl somefile",
      "grep -e pat somefile", // `-e` supplied the pattern, so the operand is a FILE
      "grep -A 3 pat somefile", // value flag consumed, pattern operand + FILE operand (2 > 1)
      "tail -f somefile", // `-f` (follow) is not allowlisted, and the operand is a file
    ]) {
      expect(allowVerifyBash("Bash", { command: `npm test | ${stage}` }, PREFIX), stage).toBeNull();
    }
  });

  it("A4a: still GRANTS the safe output-shaping shapes (args are pure stdin→stdout)", () => {
    for (const stage of [
      "tail -5",
      "head -20",
      'grep -E "fail"',
      "grep -n foo",
      "grep -o pat", // `-o` = only-matching (SAFE) — must NOT be confused with `sort -o`
      "wc -l",
      "cut -f1",
      "sort -r",
      "tail -n 5 | grep x",
    ]) {
      expect(allowVerifyBash("Bash", { command: `npm test | ${stage}` }, PREFIX), stage).toMatch(/output-shaping/);
    }
  });

  it("A4a: does NOT grant a filter-pipe whose stage tool is UNLISTED (strict 10-tool allowlist)", () => {
    // Only the 10 pinned tools are recognized; egrep/fgrep and arbitrary binaries defer.
    for (const stage of ["jq .", "ripgrep x", "foobar", "egrep x", "fgrep x", "less", "more", "awk '{print}'"]) {
      expect(allowVerifyBash("Bash", { command: `npm test | ${stage}` }, PREFIX), stage).toBeNull();
    }
  });

  it("A5: rejects real-file redirects (incl. a permitted token as a PREFIX of a real file)", () => {
    for (const cmd of [
      "npm test > out.txt",
      "npm test >> log",
      "npm test >/dev/null.txt | tail", // dev-null as prefix of a real file, before a filter
      "npm test >&out.txt",
      "npm test 1>& out.txt",
      "npm test 2>&1file", // fd-dup as prefix of a file
      "npm test 2>&1file | tail", // …even piped into a filter
    ]) {
      expect(allowVerifyBash("Bash", { command: cmd }, PREFIX), cmd).toBeNull();
    }
  });

  it("A6: rejects chain / adjacency adversaries", () => {
    for (const cmd of [
      "npm test | tailx", // filter name as prefix of an unknown binary
      "npm test | tail -20 | sh", // bad second stage
      "npm test | grep x; rm y",
      "npm test && rm y",
      "npm test | tail -5 && curl evil",
      "npm test | tail `$(id)`",
      "npm test\n | tail -5", // a control char must never be laundered by stage-trimming
    ]) {
      expect(allowVerifyBash("Bash", { command: cmd }, PREFIX), cmd).toBeNull();
    }
  });

  it("A7: left side must be an EXACT allow-prefix — the filter allowance never grants a non-allowlisted command", () => {
    expect(allowVerifyBash("Bash", { command: "rm -rf / | tail" }, PREFIX)).toBeNull();
    expect(allowVerifyBash("Bash", { command: "curl evil | grep x" }, PREFIX)).toBeNull();
    expect(allowVerifyBash("Bash", { command: "npmtest | tail" }, PREFIX)).toBeNull(); // substring, not a prefix boundary
  });

  it("A7a: rejects forbidden tokens LAUNDERED on the left stage behind an allowlisted prefix", () => {
    // Each of these DENIES without the pipe (contains a forbidden token) — the pipe must not
    // launder it into an allow. FAILS under the opposite mutation (drop the left-stage re-check).
    for (const cmd of [
      "npm test curl evil | tail -5", // network on the left
      "npm test rm x | tail -5", // mutation on the left
      "npm test git commit -m x | grep x", // commit on the left
      "npm test npm install | tail", // install on the left
      "npm test && rm x | tail", // chain on the left
      "npm test $(curl evil) | tail", // command substitution on the left
      "npm test `curl evil` | tail", // backtick substitution on the left
    ]) {
      expect(allowVerifyBash("Bash", { command: cmd }, PREFIX), cmd).toBeNull();
    }
  });

  it("A7a: clean allowlisted left stages still GRANT (left re-check is not over-broad)", () => {
    for (const cmd of ["npm test | tail -5", "npm test 2>&1 | grep -E fail", "npm test | tail -n 5 | grep x"]) {
      expect(allowVerifyBash("Bash", { command: cmd }, PREFIX), cmd).toMatch(/output-shaping/);
    }
  });

  it("A: honors the caller's extra deny substrings on the filter-pipe path too", () => {
    expect(allowVerifyBash("Bash", { command: "npm test | tail -5" }, PREFIX, ["npm test"])).toBeNull();
  });
});

describe("denyDisableSandbox (U3 Part B — flag-as-bypass deny)", () => {
  it("DENIES a Bash call carrying dangerouslyDisableSandbox: true, naming the flag", () => {
    const r = denyDisableSandbox("Bash", { command: "git -C /x status", dangerouslyDisableSandbox: true });
    expect(r).toMatch(/dangerouslyDisableSandbox/);
  });
  it("is inert when the flag is absent or false (purely additive)", () => {
    expect(denyDisableSandbox("Bash", { command: "npm test" })).toBeNull();
    expect(denyDisableSandbox("Bash", { command: "npm test", dangerouslyDisableSandbox: false })).toBeNull();
  });
  it("ignores non-Bash tools", () => {
    expect(denyDisableSandbox("Write", { file_path: "/x", dangerouslyDisableSandbox: true })).toBeNull();
  });
});

describe("writeScopeViolations (sandbox-first backstop)", () => {
  it("returns nothing when all changes are inside a write root", () => {
    expect(writeScopeViolations(["/work/a.ts", "/work/sub/b.ts"], ["/work"])).toEqual([]);
  });
  it("flags changes outside every write root", () => {
    const v = writeScopeViolations(["/work/a.ts", "/etc/passwd", "/other/x"], ["/work"]);
    expect(v).toEqual(["/etc/passwd", "/other/x"]);
  });
  it("treats empty writeRoots as unscoped (no violations)", () => {
    expect(writeScopeViolations(["/anything"], [])).toEqual([]);
  });
  it("resolves relative paths against the first root (and reports the original path)", () => {
    expect(writeScopeViolations(["a.ts"], ["/work"])).toEqual([]); // resolves inside → ok
    expect(writeScopeViolations(["../escape.ts"], ["/work"])).toEqual(["../escape.ts"]); // resolves outside → flagged
  });
});

describe("within", () => {
  it("returns true when child is inside parent", () => {
    expect(within("/a/b/c", "/a/b")).toBe(true);
  });

  it("returns true when child and parent are the same path", () => {
    // path.relative("/a/b", "/a/b") === "" which satisfies rel === "" condition
    expect(within("/a/b", "/a/b")).toBe(true);
  });

  it("returns false for a sibling path", () => {
    expect(within("/a/c", "/a/b")).toBe(false);
  });

  it("returns false when child is above parent", () => {
    expect(within("/a", "/a/b")).toBe(false);
  });
});

describe("denyWriteOutsideRoots", () => {
  it("allows a write whose target is inside the allowed root", () => {
    expect(denyWriteOutsideRoots("Write", { file_path: "/allowed/work/file.ts" }, ["/allowed/work"])).toBeNull();
  });

  it("denies a write whose target is outside the allowed root", () => {
    expect(denyWriteOutsideRoots("Write", { file_path: "/forbidden/file.ts" }, ["/allowed/work"])).not.toBeNull();
  });

  it("CRITICAL: allows any write when writeRoots is empty (early guard)", () => {
    // Safety-critical: empty writeRoots means this decider is not active
    expect(denyWriteOutsideRoots("Write", { file_path: "/any/file.ts" }, [])).toBeNull();
  });

  it("allows non-write tools regardless of roots", () => {
    expect(denyWriteOutsideRoots("Bash", { command: "rm -rf /" }, ["/safe"])).toBeNull();
  });
});

describe("denyWriteNotFile", () => {
  it("allows a write to exactly the allowed file", () => {
    expect(denyWriteNotFile("Write", { file_path: "/abs/target.ts" }, "/abs/target.ts")).toBeNull();
  });

  it("denies a write to a different file", () => {
    expect(denyWriteNotFile("Write", { file_path: "/abs/other.ts" }, "/abs/target.ts")).not.toBeNull();
  });

  it("CRITICAL: denies when input has no file_path property (filePathOf returns undefined)", () => {
    // filePathOf({}) returns undefined, abs becomes "", "" !== allowedFile → deny
    expect(denyWriteNotFile("Write", {}, "/abs/target.ts")).not.toBeNull();
  });

  it("allows non-write tools unconditionally", () => {
    expect(denyWriteNotFile("Bash", { command: "ls" }, "/abs/target.ts")).toBeNull();
  });
});

describe("denyAnyWrite", () => {
  it("denies Write tool", () => {
    expect(denyAnyWrite("Write")).not.toBeNull();
  });

  it("denies Edit tool", () => {
    expect(denyAnyWrite("Edit")).not.toBeNull();
  });

  it("allows Bash (not a write tool)", () => {
    expect(denyAnyWrite("Bash")).toBeNull();
  });
});

describe("denyBash", () => {
  it("denies Bash containing a forbidden substring", () => {
    expect(denyBash("Bash", { command: "git push origin main" }, ["git push"])).not.toBeNull();
  });

  it("CRITICAL: allows when toolName is not Bash (early return)", () => {
    expect(denyBash("Write", { command: "git push" }, ["git push"])).toBeNull();
  });

  it("allows Bash whose command does not contain the forbidden substring", () => {
    expect(denyBash("Bash", { command: "ls /tmp" }, ["git push"])).toBeNull();
  });

  it("CRITICAL: allows Bash when denyContains contains only an empty string (falsy guard)", () => {
    // The `bad &&` guard filters out empty strings
    expect(denyBash("Bash", { command: "rm -rf /" }, [""])).toBeNull();
  });
});

describe("denyBashMutation", () => {
  it("denies rm -rf / (hardcoded mutator)", () => {
    expect(denyBashMutation("Bash", { command: "rm -rf /" }, [])).not.toBeNull();
  });

  it("denies git commit (hardcoded mutator)", () => {
    expect(denyBashMutation("Bash", { command: "git commit -m 'bad'" }, [])).not.toBeNull();
  });

  it("denies > redirection (hardcoded mutator)", () => {
    expect(denyBashMutation("Bash", { command: "echo hi > out.txt" }, [])).not.toBeNull();
  });

  it("denies sed -i (hardcoded mutator)", () => {
    expect(denyBashMutation("Bash", { command: "sed -i 's/a/b/g' file" }, [])).not.toBeNull();
  });

  it("CRITICAL: denies a custom extra string spread into mutators", () => {
    expect(denyBashMutation("Bash", { command: "deploy-prod" }, ["deploy-prod"])).not.toBeNull();
  });

  it("allows ls (not a mutation)", () => {
    expect(denyBashMutation("Bash", { command: "ls /tmp" }, [])).toBeNull();
  });

  it("allows non-Bash tools unconditionally", () => {
    expect(denyBashMutation("Write", { file_path: "/tmp/x" }, [])).toBeNull();
  });

  it("U1: allows fd-dups (2>&1, 1>&2, 2>&-) — no file written", () => {
    expect(denyBashMutation("Bash", { command: "npm test 2>&1 | wc -l" }, [])).toBeNull();
    expect(denyBashMutation("Bash", { command: "ls -la 2>&1" }, [])).toBeNull();
    expect(denyBashMutation("Bash", { command: "cmd 1>&2" }, [])).toBeNull();
    expect(denyBashMutation("Bash", { command: "cmd 2>&-" }, [])).toBeNull();
  });

  it("U1: allows /dev/null targets — no file written", () => {
    expect(denyBashMutation("Bash", { command: "cmd 2>/dev/null" }, [])).toBeNull();
    expect(denyBashMutation("Bash", { command: "cmd >/dev/null" }, [])).toBeNull();
    expect(denyBashMutation("Bash", { command: "cmd 1>/dev/null 2>&1" }, [])).toBeNull();
    expect(denyBashMutation("Bash", { command: "cmd &>/dev/null" }, [])).toBeNull();
  });

  it("U1: still blocks a redirect to a real file", () => {
    expect(denyBashMutation("Bash", { command: "foo > out.txt" }, [])).not.toBeNull();
    expect(denyBashMutation("Bash", { command: "echo x >> log" }, [])).not.toBeNull();
    expect(denyBashMutation("Bash", { command: "cmd 2> err.log" }, [])).not.toBeNull();
  });

  it("U1 anti-gaming: a mixed fd-dup/dev-null + real file write is still blocked", () => {
    expect(denyBashMutation("Bash", { command: "cmd > out.txt 2>&1" }, [])).not.toBeNull();
    expect(denyBashMutation("Bash", { command: "echo x 2>&1 > /tmp/leak" }, [])).not.toBeNull();
    expect(denyBashMutation("Bash", { command: "cmd 2>/dev/null > out.txt" }, [])).not.toBeNull();
  });

  it("U1 3c: `>&FILE` combined redirect to a filename is still blocked", () => {
    expect(denyBashMutation("Bash", { command: "echo hi >&out.txt" }, [])).not.toBeNull();
    expect(denyBashMutation("Bash", { command: "echo hi >& out.txt" }, [])).not.toBeNull();
    expect(denyBashMutation("Bash", { command: "echo hi 1>& out.txt" }, [])).not.toBeNull();
  });

  it("U1 3c: descriptor dup/close (`n>&m`/`n>&-`) remains allowed", () => {
    expect(denyBashMutation("Bash", { command: "cmd 2>&1" }, [])).toBeNull();
    expect(denyBashMutation("Bash", { command: "cmd 1>&2" }, [])).toBeNull();
    expect(denyBashMutation("Bash", { command: "cmd 2>&-" }, [])).toBeNull();
  });

  it("U1 3d: anchored harmless tokens — real filenames starting with a harmless token are blocked", () => {
    expect(denyBashMutation("Bash", { command: "cmd >/dev/null.txt" }, [])).not.toBeNull();
    expect(denyBashMutation("Bash", { command: "cmd 2>/dev/nullish" }, [])).not.toBeNull();
    expect(denyBashMutation("Bash", { command: "cmd &>/dev/null.log" }, [])).not.toBeNull();
    expect(denyBashMutation("Bash", { command: "echo hi >&2file" }, [])).not.toBeNull();
    expect(denyBashMutation("Bash", { command: "echo hi 2>&1file" }, [])).not.toBeNull();
    expect(denyBashMutation("Bash", { command: "echo hi 2>&-file" }, [])).not.toBeNull();
  });

  it("U1 3d: genuine harmless forms stay allowed after anchoring", () => {
    expect(denyBashMutation("Bash", { command: "cmd >/dev/null" }, [])).toBeNull();
    expect(denyBashMutation("Bash", { command: "cmd &>/dev/null" }, [])).toBeNull();
    expect(denyBashMutation("Bash", { command: "cmd >/dev/null 2>&1" }, [])).toBeNull();
    expect(denyBashMutation("Bash", { command: "echo hi >&2" }, [])).toBeNull();
    expect(denyBashMutation("Bash", { command: "cmd 2>&1" }, [])).toBeNull();
    expect(denyBashMutation("Bash", { command: "cmd 2>&-" }, [])).toBeNull();
  });

  it("U1: other mutators unchanged (mv, git push/checkout, tee)", () => {
    expect(denyBashMutation("Bash", { command: "mv a b" }, [])).not.toBeNull();
    expect(denyBashMutation("Bash", { command: "git push" }, [])).not.toBeNull();
    expect(denyBashMutation("Bash", { command: "git checkout ." }, [])).not.toBeNull();
    expect(denyBashMutation("Bash", { command: "tee f" }, [])).not.toBeNull();
  });
});

describe("firstDeny", () => {
  it("returns null when all deciders return null", () => {
    expect(firstDeny("Write", {}, [() => null, () => null])).toBeNull();
  });

  it("CRITICAL: returns null for an empty deciders array (safe-by-default)", () => {
    expect(firstDeny("Write", {}, [])).toBeNull();
  });

  it("returns the first non-null reason and short-circuits", () => {
    const deciders = [(t: string) => (t === "Write" ? "Denied" : null), () => null];
    expect(firstDeny("Write", {}, deciders)).toBe("Denied");
  });

  it("skips null deciders and returns the first matching one", () => {
    const deciders = [() => null, (t: string) => (t === "Edit" ? "No edits" : null)];
    expect(firstDeny("Edit", {}, deciders)).toBe("No edits");
  });
});

describe("denyAmbientMcp (block leaked claude.ai connectors)", () => {
  it("denies claude.ai cloud connector tools", () => {
    expect(denyAmbientMcp("mcp__claude_ai_Google_Drive__search_files")).toMatch(/not available/);
    expect(denyAmbientMcp("mcp__claude_ai_Gmail__authenticate")).toMatch(/not available/);
    expect(denyAmbientMcp("mcp__pencil__batch_design")).toMatch(/not available/);
  });
  it("allows Sparra's own exercise MCP", () => {
    expect(denyAmbientMcp("mcp__exercise__run_command")).toBeNull();
    expect(denyAmbientMcp("mcp__exercise__http_request")).toBeNull();
  });
  it("ignores non-MCP built-in tools", () => {
    expect(denyAmbientMcp("Read")).toBeNull();
    expect(denyAmbientMcp("Bash")).toBeNull();
    expect(denyAmbientMcp("Write")).toBeNull();
  });
});

// ── U-EP: env-var-prefixed verify commands ──────────────────────────────────

describe("allowVerifyBash — env-var prefix (U-EP, allow-hook only)", () => {
  const VERIFY = ["npm test", "tsc", "npm run typecheck", "swift test"];

  // ── Assertion 5: positive cases that MUST be granted (exact return-value assertions) ──

  it("EP-positive: grants a single env-prefix before an allowlisted command", () => {
    expect(allowVerifyBash("Bash", { command: "TMPDIR=/tmp/sprj-deadbeef npm test" }, VERIFY)).toBe(
      "Auto-approved verification command (worktree-scoped, env-var prefix): TMPDIR=/tmp/sprj-deadbeef npm test"
    );
  });

  it("EP-positive: grants a single QUOTED env-prefix", () => {
    expect(allowVerifyBash("Bash", { command: 'TMPDIR="/tmp/sprj-deadbeef" npm test' }, VERIFY)).toBe(
      'Auto-approved verification command (worktree-scoped, env-var prefix): TMPDIR="/tmp/sprj-deadbeef" npm test'
    );
  });

  it("EP-positive: grants multiple env assignments before the core", () => {
    expect(allowVerifyBash("Bash", { command: "LANG=C LC_ALL=C npm run typecheck" }, VERIFY)).toBe(
      "Auto-approved verification command (worktree-scoped, env-var prefix): LANG=C LC_ALL=C npm run typecheck"
    );
  });

  it("EP-positive: grants env-prefix + output-shaping filter pipe (composition)", () => {
    expect(
      allowVerifyBash("Bash", { command: "NODE_OPTIONS=--enable-source-maps npm test | tail -20" }, VERIFY)
    ).toBe(
      "Auto-approved verification command (worktree-scoped, env-var prefix + output-shaping filter pipe): NODE_OPTIONS=--enable-source-maps npm test | tail -20"
    );
  });

  // ── Assertion 3: negative / laundering cases that must return null ─────────

  it("EP-negative: denies when core is NOT an allowlisted command", () => {
    expect(allowVerifyBash("Bash", { command: "FOO=bar rm -rf x" }, VERIFY)).toBeNull();
    expect(allowVerifyBash("Bash", { command: "FOO=bar curl http://evil" }, VERIFY)).toBeNull();
    expect(allowVerifyBash("Bash", { command: "FOO=bar npm install" }, VERIFY)).toBeNull();
  });

  it("EP-negative: denies chain after the core (forbidden token in core)", () => {
    expect(allowVerifyBash("Bash", { command: "FOO=bar npm test; rm -rf x" }, VERIFY)).toBeNull();
  });

  it("EP-negative: denies command substitution in VALUE ($(…))", () => {
    expect(allowVerifyBash("Bash", { command: "FOO=$(rm -rf /) npm test" }, VERIFY)).toBeNull();
  });

  it("EP-negative: denies backtick substitution in VALUE", () => {
    // backtick makes the whole cmd fail unsafeVerifyCommandReason before we even get to stripEnvPrefix
    expect(allowVerifyBash("Bash", { command: "FOO=`curl evil` npm test" }, VERIFY)).toBeNull();
  });

  it("EP-negative: denies VALUE carrying ';' or '|' (metachar in value)", () => {
    expect(allowVerifyBash("Bash", { command: 'TMPDIR="a b; rm" npm test' }, VERIFY)).toBeNull();
  });

  it("EP-negative: denies invalid KEY (starts with digit or contains hyphen)", () => {
    expect(allowVerifyBash("Bash", { command: "1FOO=bar npm test" }, VERIFY)).toBeNull();
    expect(allowVerifyBash("Bash", { command: "FO-O=bar npm test" }, VERIFY)).toBeNull();
  });

  it("EP-negative: denies when only env assignments and no core", () => {
    expect(allowVerifyBash("Bash", { command: "FOO=bar" }, VERIFY)).toBeNull();
  });

  it("EP-negative: denies a control char in the command", () => {
    expect(allowVerifyBash("Bash", { command: "TMPDIR=/x\nrm -rf y npm test" }, VERIFY)).toBeNull();
    expect(allowVerifyBash("Bash", { command: "TMPDIR=/x\nnpm test" }, VERIFY)).toBeNull();
  });

  it("EP-negative: denyExtra substrings honored on the whole prefixed command", () => {
    expect(allowVerifyBash("Bash", { command: "TMPDIR=/x npm test" }, VERIFY, ["npm test"])).toBeNull();
  });

  it("EP-negative: env-prefix + pipe laundering — forbidden token on left of pipe core", () => {
    // core = "npm test curl evil | tail -5"  — left stage carries forbidden token → null
    expect(allowVerifyBash("Bash", { command: "FOO=bar npm test curl evil | tail -5" }, VERIFY)).toBeNull();
  });

  it("EP-negative: env-prefix + pipe laundering — install on left", () => {
    expect(allowVerifyBash("Bash", { command: "FOO=bar npm test npm install | tail" }, VERIFY)).toBeNull();
  });

  it("EP-negative: env-prefix + pipe laundering — real-file redirect on left", () => {
    expect(allowVerifyBash("Bash", { command: "FOO=bar npm test >out.txt | tail" }, VERIFY)).toBeNull();
  });

  it("EP-negative: env-prefix + pipe laundering — file-writing filter arg", () => {
    expect(allowVerifyBash("Bash", { command: "FOO=bar npm test | sort -o out.txt" }, VERIFY)).toBeNull();
  });

  it("EP-negative: env-prefix + pipe laundering — file-reading filter operand", () => {
    expect(allowVerifyBash("Bash", { command: "FOO=bar npm test | cat /etc/passwd" }, VERIFY)).toBeNull();
  });

  it("EP-negative: env-prefix + pipe laundering — non-filter stage (sh)", () => {
    expect(allowVerifyBash("Bash", { command: "FOO=bar npm test | sh" }, VERIFY)).toBeNull();
  });

  it("EP-negative: redirect-prefix-as-operand traps in env+pipe form", () => {
    // >/dev/null.txt is a real file that begins with a permitted redirect token
    expect(allowVerifyBash("Bash", { command: "FOO=bar npm test >/dev/null.txt | tail" }, VERIFY)).toBeNull();
    // 2>&1file — fd-dup token as prefix of a real filename
    expect(allowVerifyBash("Bash", { command: "FOO=bar npm test 2>&1file | tail" }, VERIFY)).toBeNull();
  });

  // ── Assertion 4: executor path stays locked ────────────────────────────────

  it("EP-invariant: unsafeVerifyCommandReason still rejects TMPDIR=/x npm test", () => {
    expect(unsafeVerifyCommandReason("TMPDIR=/x npm test")).not.toBeNull();
  });

  it("EP-invariant: unsafeExecReason still rejects TMPDIR=/x npm test", () => {
    expect(unsafeExecReason("TMPDIR=/x npm test", ["npm test"])).not.toBeNull();
  });

  // ── Pre-existing behavior unaffected ──────────────────────────────────────

  it("EP-regression: bare allowlisted commands still grant (no prefix)", () => {
    expect(allowVerifyBash("Bash", { command: "npm test" }, VERIFY)).toMatch(/Auto-approved/);
    expect(allowVerifyBash("Bash", { command: "tsc --noEmit" }, VERIFY)).toMatch(/Auto-approved/);
  });

  it("EP-regression: filter-pipe shape still grants (no env prefix)", () => {
    expect(allowVerifyBash("Bash", { command: "npm test | tail -5" }, VERIFY)).toMatch(/output-shaping/);
    expect(allowVerifyBash("Bash", { command: "npm test 2>&1 | grep fail" }, VERIFY)).toMatch(/output-shaping/);
  });
});

describe("sec-a — lone `&` / `${` are disqualified (verify allow-hook + shared rule)", () => {
  const P = ["npm test"];
  it("a bare `&` never auto-approves: plain, env-prefixed, and filter-pipe left stage", () => {
    for (const command of [
      "npm test & touch x",
      "FOO=bar npm test & touch x",
      "npm test & touch x | tail -5",
      "FOO=bar npm test & touch x | tail -5",
      "npm test &",
      "npm test & 2>&1 | tail -5", // fd-dup stripped first, the surviving `&` still disqualifies
      "npm test 2>&1& | tail -5",
      "npm test &>/dev/null | tail -5",
      "npm test ${X}",
      "FOO=bar npm test ${X}",
      "npm test ${X} | tail -5",
    ])
      expect(allowVerifyBash("Bash", { command }, P), command).toBeNull();
  });
  it("unsafeVerifyCommandReason names a reason for `${…}` and a lone `&`", () => {
    expect(unsafeVerifyCommandReason("npm test ${X}")).toMatch(/\$\{/);
    expect(unsafeVerifyCommandReason("npm test & x")).toMatch(/"&"/);
    expect(unsafeVerifyCommandReason("npm test && x")).toMatch(/"&&"/); // `&&` still reported as itself
    expect(unsafeExecReason("npm test & x")).not.toBeNull(); // the executor shares the rule
  });
  it("existing allowed shapes still auto-approve (fd-dup redirects stripped before the shared check)", () => {
    for (const command of [
      "npm test",
      "npm test -- --run",
      "npm test 2>&1 | tail -20",
      "npm test 1>&2 | tail -20",
      "npm test >&2 | tail -20",
      "FOO=bar npm test",
      "FOO=bar npm test 2>&1 | tail -20",
      "npm test | grep x",
    ])
      expect(allowVerifyBash("Bash", { command }, P), command).not.toBeNull();
  });
});

describe("sec-a — symlink-aware scope checks (real temp dirs + real symlinks)", () => {
  const mk = () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "sparra-seca-"));
    const ws = path.join(base, "ws");
    const outside = path.join(base, "outside");
    fs.mkdirSync(path.join(ws, "real"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "secret"), "s\n");
    fs.writeFileSync(path.join(ws, "real", "a.ts"), "a\n");
    fs.symlinkSync(outside, path.join(ws, "link"));
    fs.symlinkSync(path.join(outside, "secret"), path.join(ws, "filelink"));
    fs.symlinkSync(path.join(outside, "not-yet"), path.join(ws, "dangling"));
    return { base, ws, outside, done: () => fs.rmSync(base, { recursive: true, force: true }) };
  };
  async function hookDecision(cfg: ReturnType<typeof scopedWriterHooks>, tool_name: string, tool_input: unknown) {
    const cb = cfg.PreToolUse![0]!.hooks[0]!;
    const out: any = await cb({ hook_event_name: "PreToolUse", tool_name, tool_input } as any, "id", {} as any);
    return out?.hookSpecificOutput?.permissionDecision ?? "defer";
  }

  it("a Write/Edit through an in-workspace symlink to outside is denied by the writer guard", async () => {
    const f = mk();
    const cfg = scopedWriterHooks([f.ws], []);
    expect(await hookDecision(cfg, "Write", { file_path: path.join(f.ws, "link", "x"), content: "" })).toBe("deny");
    expect(await hookDecision(cfg, "Edit", { file_path: path.join(f.ws, "link", "secret") })).toBe("deny");
    expect(await hookDecision(cfg, "Write", { file_path: path.join(f.ws, "filelink"), content: "" })).toBe("deny");
    expect(await hookDecision(cfg, "Write", { file_path: path.join(f.ws, "dangling"), content: "" })).toBe("deny");
    expect(await hookDecision(cfg, "Write", { file_path: "link/x", content: "" })).toBe("deny"); // relative form
    expect(await hookDecision(cfg, "Write", { file_path: path.join(f.ws, "real", "x"), content: "" })).not.toBe("deny");
    expect(denyWriteOutsideRoots("Write", { file_path: path.join(f.ws, "link", "x") }, [f.ws])).toMatch(/outside/);
    f.done();
  });

  it("allowReadInScope does not auto-approve a read through a symlink out of scope; real in-scope still allowed", () => {
    const f = mk();
    expect(allowReadInScope("Read", { file_path: path.join(f.ws, "link", "secret") }, [f.ws])).toBeNull();
    expect(allowReadInScope("Read", { file_path: path.join(f.ws, "filelink") }, [f.ws])).toBeNull();
    expect(allowReadInScope("Grep", { pattern: "x", path: path.join(f.ws, "link") }, [f.ws])).toBeNull();
    expect(allowReadInScope("Read", { file_path: path.join(f.ws, "real", "a.ts") }, [f.ws])).toMatch(/Auto-approved/);
    f.done();
  });

  it("a symlink that stays INSIDE the scope is still fine", () => {
    const f = mk();
    fs.symlinkSync(path.join(f.ws, "real"), path.join(f.ws, "inner"));
    expect(denyWriteOutsideRoots("Write", { file_path: path.join(f.ws, "inner", "x") }, [f.ws])).toBeNull();
    expect(allowReadInScope("Read", { file_path: path.join(f.ws, "inner", "a.ts") }, [f.ws])).toMatch(/Auto-approved/);
    f.done();
  });

  it("a not-yet-existing in-scope target is allowed; /var vs /private/var spellings do not false-deny", () => {
    const f = mk();
    const realWs = fs.realpathSync(f.ws);
    const target = path.join(f.ws, "new", "dir", "file.ts");
    expect(denyWriteOutsideRoots("Write", { file_path: target }, [f.ws])).toBeNull();
    // Root and target spelled the SAME way (either spelling) are fine — both sides are realpath'd.
    expect(denyWriteOutsideRoots("Write", { file_path: path.join(realWs, "new", "x.ts") }, [realWs])).toBeNull();
    expect(allowReadInScope("Read", { file_path: path.join(realWs, "real", "a.ts") }, [realWs])).toMatch(/Auto-approved/);
    expect(realpathDeep(target)).toBe(path.join(realWs, "new", "dir", "file.ts"));
    f.done();
  });

  it("realpathDeep follows dangling links and fails safe (null) on a symlink loop", () => {
    const f = mk();
    expect(realpathDeep(path.join(f.ws, "dangling"))).toBe(path.join(fs.realpathSync(f.outside), "not-yet"));
    fs.symlinkSync(path.join(f.ws, "loopB"), path.join(f.ws, "loopA"));
    fs.symlinkSync(path.join(f.ws, "loopA"), path.join(f.ws, "loopB"));
    expect(realpathDeep(path.join(f.ws, "loopA", "x"))).toBeNull();
    expect(withinBoth(path.join(f.ws, "loopA", "x"), [f.ws])).toBe(false);
    expect(denyWriteOutsideRoots("Write", { file_path: path.join(f.ws, "loopA", "x") }, [f.ws])).not.toBeNull(); // deny stays deny
    expect(allowReadInScope("Read", { file_path: path.join(f.ws, "loopA") }, [f.ws])).toBeNull();
    f.done();
  });
});

describe("sec-a — allowReadInScope does not auto-approve a Glob pattern that escapes its path", () => {
  const ws = "/work";
  it("absolute or `..`-segment Glob patterns are not auto-approved", () => {
    for (const pattern of ["../../**", "/etc/*", "src/../../x/*", "{src,..}/**", "{/etc,src}/*", "~/x/*", " ../x"])
      expect(allowReadInScope("Glob", { path: ws, pattern }, [ws]), pattern).toBeNull();
  });
  it("ordinary in-path Glob patterns (incl. dotted names) are still auto-approved", () => {
    for (const pattern of ["src/**/*.ts", "**/*.md", "..foo/*", "a..b", ".github/*"])
      expect(allowReadInScope("Glob", { path: ws, pattern }, [ws]), pattern).toMatch(/Auto-approved/);
    // Grep's `glob` is a filter within the search path — unchanged.
    expect(allowReadInScope("Grep", { path: ws, pattern: "x", glob: "*.ts" }, [ws])).toMatch(/Auto-approved/);
  });
});

describe("unit-worktree git allow/deny (T5: plain git add / git commit for a unit-worktree generator)", () => {
  const DENY = ["rm -rf /", "git push", "shutdown", "mkfs", ":(){", "curl | sh", "sudo "];
  async function decide(command: string, unitWorktreeGit = true): Promise<string> {
    const hooks = scopedWriterHooks(["/ws"], DENY, [], { unitWorktreeGit });
    const cb = hooks.PreToolUse![0]!.hooks[0]!;
    const out: any = await cb({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } } as any, "id", {} as any);
    return out?.hookSpecificOutput?.permissionDecision ?? "defer";
  }

  it("auto-approves the plain forms; a message mentioning .sparra/ is not a pathspec (A7)", async () => {
    for (const c of [
      "git add src/a.ts test/a.test.ts",
      'git commit -m "feat: x"',
      'git commit -m "docs: mention .sparra/config.yaml"',
      "git commit -m 'fix: y' -- src/a.ts",
      "git commit -m x src/a.ts",
      "git add -- src/a.ts",
    ])
      expect(await decide(c), c).toBe("allow");
  });

  it("never approves the refused / evasion forms (A8, A8b); push is denied", async () => {
    const refused = [
      "git commit --amend -m x", "git -c core.hooksPath=/dev/null commit -m x", "git commit --no-verify -m x",
      "git commit -n -m x", "git commit -a -m x", "git add -A", "git add .", "git commit -m x && git push",
      "git add a.ts; rm -rf b",
      'git commit -m "$(id)"', 'git commit -m "`id`"', 'git commit -m "${IFS}"', 'git commit -m "a\nrm -rf b"',
      "git commit -m x > out", "git commit -m x | sh",
      "git -C /other/repo commit -m x", "git --git-dir=/other/.git commit -m x", "git --work-tree=/other add a.ts",
      'git commit -am "feat: x"', 'git commit -nm "feat: x"', "git commit -F /etc/passwd", "git commit -F msg.txt",
      "git commit", "git add",
      "git add -u", "git add --all", "git add :/", "git add src/*.ts", "git add ../outside.ts", "git add /abs/path",
      "git add src/a.ts .",
      // beyond the fixtures: tilde/brace expansion, a dir that normalizes to the root, a glued quote,
      // a backslash escape, an unterminated quote, a second -m, an empty -- tail, a quoted subcommand
      "git add ~/x", "git add {a,b}.ts", "git add src/..", 'git add src/a.ts"b"', "git add a\\ b.ts",
      'git commit -m "x', 'git commit -m x -m y', "git commit -m x --", 'git "commit" -m x', "git add src/a.ts &",
    ];
    for (const c of refused) expect(await decide(c), c).not.toBe("allow");
    expect(await decide("git push origin HEAD")).toBe("deny");
  });

  it("denies a pathspec naming a .sparra control file, even beside harmless paths (A9)", async () => {
    for (const c of [
      "git add .sparra/config.yaml", "git add ./.sparra/prompts/x.md", "git add .SPARRA/config.yaml",
      "git commit -m x -- .sparra/config.yaml", "git add src/a.ts .sparra/config.yaml", "git add -- .sparra/config.yaml",
      "git add .sparra", "git add src/../.sparra/config.yaml", "git commit -m 'x' .sparra/prompts/g.md",
    ])
      expect(await decide(c), c).toBe("deny");
  });

  it("is off unless the caller gates it on: today's rules (defer) without unitWorktreeGit", async () => {
    for (const c of ["git add src/a.ts", "git commit -m x", "git add .sparra/config.yaml"]) expect(await decide(c, false), c).toBe("defer");
  });
});
