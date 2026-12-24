import { describe, it, expect } from "vitest";
import { extractJson, hasMarker } from "../src/util/extract.ts";
import {
  CONTRACT_AGREED_MARKER,
  CONTRACT_AGREED_WITH_CAVEATS_MARKER,
  contractMarkerMention,
  isContractAgreementMarkerLine,
  parseContractAgreement,
  stripTrailingAgreementMarker,
} from "../src/roleEnvelope.ts";

describe("extractJson", () => {
  it("returns parsed object from a fenced ```json block", () => {
    const text = "```json\n{\"key\":\"value\"}\n```";
    expect(extractJson(text)).toEqual({ key: "value" });
  });

  it("returns bare object when no fenced block present", () => {
    expect(extractJson("{}")).toEqual({});
  });

  it("returns bare array when no fenced block present", () => {
    expect(extractJson("[]")).toEqual([]);
  });

  it("last-block-wins: fenced block with invalid JSON falls back to lastBalanced []", () => {
    // Fenced block contains invalid JSON; lastBalanced finds the trailing []
    const text = "```json\n{invalid\n``` some text []";
    expect(extractJson(text)).toEqual([]);
  });

  it("returns null when there is no parseable JSON anywhere", () => {
    expect(extractJson("not json")).toBeNull();
  });

  it("returns null for empty string", () => {
    expect(extractJson("")).toBeNull();
  });

  it("last-block-wins: returns last valid fenced block when multiple are present", () => {
    const text = "```json\n{\"a\":1}\n```\n```json\n{\"b\":2}\n```";
    expect(extractJson(text)).toEqual({ b: 2 });
  });
});

describe("hasMarker", () => {
  it("matches a line that contains exactly the marker with surrounding whitespace", () => {
    expect(hasMarker("  CONTRACT: AGREED  ", "CONTRACT: AGREED")).toBe(true);
  });

  it("returns false when the marker appears as a substring mid-line (not at line boundary)", () => {
    expect(hasMarker("CONTRACT: AGREED in the middle", "CONTRACT: AGREED")).toBe(false);
  });

  it("returns false for empty string", () => {
    expect(hasMarker("", "CONTRACT: AGREED")).toBe(false);
  });

  it("matches across a multi-line string when the marker line is present", () => {
    const text = "some preamble\nCONTRACT: AGREED\ntrailing text";
    expect(hasMarker(text, "CONTRACT: AGREED")).toBe(true);
  });

  it("tolerates a stray trailing period (the recurring evaluator false-negative)", () => {
    expect(hasMarker("CONTRACT: AGREED.", "CONTRACT: AGREED")).toBe(true);
    expect(hasMarker("preamble\nCONTRACT: AGREED.\nmore", "CONTRACT: AGREED")).toBe(true);
  });

  it("tolerates trailing punctuation and leading/closing markdown decoration", () => {
    expect(hasMarker("CONTRACT: AGREED!", "CONTRACT: AGREED")).toBe(true);
    expect(hasMarker("**CONTRACT: AGREED**", "CONTRACT: AGREED")).toBe(true);
    expect(hasMarker("- CONTRACT: AGREED", "CONTRACT: AGREED")).toBe(true);
    expect(hasMarker("> CONTRACT: AGREED.", "CONTRACT: AGREED")).toBe(true);
  });

  it("still rejects trailing WORDS or a leading negation (no false positive on 'not agreed')", () => {
    expect(hasMarker("CONTRACT: AGREED, pending fixes", "CONTRACT: AGREED")).toBe(false);
    expect(hasMarker("CONTRACT: AGREED (with caveats)", "CONTRACT: AGREED")).toBe(false);
    expect(hasMarker("not CONTRACT: AGREED", "CONTRACT: AGREED")).toBe(false);
    expect(hasMarker("NOT CONTRACT: AGREED yet", "CONTRACT: AGREED")).toBe(false);
  });
});

// rr-report: ONE marker rule behind `hasMarker` and the envelope's `parseContractAgreement`. A critique
// ending "…in revision 3. **CONTRACT: AGREED.**" came back rejected; a false agreement is worse than a
// false rejection, so every negated/quoted/conditional/mid-sentence shape stays refused.
describe("marker rule — closing a completed sentence (rr-report)", () => {
  const BARE = CONTRACT_AGREED_MARKER;
  const CAV = CONTRACT_AGREED_WITH_CAVEATS_MARKER;

  it("accepts the field report's shape in both functions, and the caveats form after a sentence", () => {
    const field = "I found no correctness-critical gap in revision 3. **CONTRACT: AGREED.**";
    expect(hasMarker(field, BARE)).toBe(true);
    expect(parseContractAgreement(field).status).toBe("agreed");
    expect(parseContractAgreement(`Preamble.\n\n${field}`).status).toBe("agreed");
    const cav = "Looks solid. CONTRACT: AGREED WITH CAVEATS\n- keep #4";
    expect(hasMarker(cav, CAV)).toBe(true);
    expect(parseContractAgreement(cav)).toEqual({ status: "agreed-with-caveats", caveats: ["keep #4"] });
  });

  it("keeps every own-line form", () => {
    for (const t of ["CONTRACT: AGREED", "**CONTRACT: AGREED**", "> CONTRACT: AGREED.", "CONTRACT: AGREED.", "- CONTRACT: AGREED", "_CONTRACT: AGREED_", "# CONTRACT: AGREED!", "* **CONTRACT: AGREED.**"]) {
      expect(hasMarker(t, BARE)).toBe(true);
      expect(parseContractAgreement(t).status).toBe("agreed");
    }
    expect(parseContractAgreement("CONTRACT: AGREED WITH CAVEATS\n- a").status).toBe("agreed-with-caveats");
  });

  it("accepts emphasis/whitespace between the sentence end and the marker, and terminal punctuation after it", () => {
    for (const t of ["Done! CONTRACT: AGREED", "Ready? _CONTRACT: AGREED_.", "Ship it.   **CONTRACT: AGREED**!", "All good.CONTRACT: AGREED"]) {
      expect(hasMarker(t, BARE)).toBe(true);
      expect(parseContractAgreement(t).status).toBe("agreed");
    }
  });

  const REFUSED = [
    "not CONTRACT: AGREED yet",
    "I would write CONTRACT: AGREED if #3 were fixed.",
    "CONTRACT: AGREED, pending fixes",
    "The marker is `CONTRACT: AGREED`.",
    'He said "CONTRACT: AGREED".',
    "Not CONTRACT: AGREED.",
    "If you fix #3, CONTRACT: AGREED.",
    "Fine. Not CONTRACT: AGREED WITH CAVEATS.",
    "Still broken. `CONTRACT: AGREED`.",
    'Still broken. "CONTRACT: AGREED."',
    "Do not emit: CONTRACT: AGREED.",
    // beyond the contract's floor: other operand shapes around an allowed prefix
    "Fine. Not CONTRACT: AGREED.",
    "Close. Then CONTRACT: AGREED.",
    "Done. CONTRACT: AGREED once #2 lands.",
    "Done. CONTRACT: AGREED. Not really.",
    "Done. 'CONTRACT: AGREED'",
    "Done. “CONTRACT: AGREED”",
    "Done. (CONTRACT: AGREED)",
    "`Fine. CONTRACT: AGREED.`",
    "Fine. **not** CONTRACT: AGREED",
    "Fine; CONTRACT: AGREED",
    "Fine, CONTRACT: AGREED",
    // a completed sentence that is itself only a refusal
    "Not yet. CONTRACT: AGREED.",
    "Good start. No. CONTRACT: AGREED",
    "**Never.** CONTRACT: AGREED",
    "Rejected! CONTRACT: AGREED",
  ];
  for (const line of REFUSED) {
    it(`refuses ${JSON.stringify(line)} (bare and caveats forms, both functions)`, () => {
      expect(hasMarker(line, BARE)).toBe(false);
      expect(parseContractAgreement(line).status).toBe("rejected");
      const caveated = line.replace(/CONTRACT: AGREED(?! WITH CAVEATS)/, CAV);
      expect(hasMarker(caveated, CAV)).toBe(false);
      expect(parseContractAgreement(`${caveated}\n- a caveat`).status).toBe("rejected");
    });
  }

  // Amended after grade 1: backticks QUOTE the marker, they don't decorate it — a backtick-wrapped
  // marker ALONE on its line is refused too, with any list/quote prefix or emphasis around it.
  const BACKTICKED = [
    "`CONTRACT: AGREED`",
    "`CONTRACT: AGREED`.",
    "  `CONTRACT: AGREED`  ",
    "- `CONTRACT: AGREED`",
    "* `CONTRACT: AGREED`",
    "1. `CONTRACT: AGREED`",
    "> `CONTRACT: AGREED`",
    "> - `CONTRACT: AGREED`.",
    "**`CONTRACT: AGREED`**",
    "_`CONTRACT: AGREED`_",
    "- **`CONTRACT: AGREED`**!",
    "``CONTRACT: AGREED``",
    "`CONTRACT: AGREED",
    "CONTRACT: AGREED`",
    "Fine. `CONTRACT: AGREED`",
  ];
  for (const line of BACKTICKED) {
    it(`refuses the backtick-quoted line ${JSON.stringify(line)} (bare and caveats, both functions)`, () => {
      expect(hasMarker(line, BARE)).toBe(false);
      expect(parseContractAgreement(line).status).toBe("rejected");
      const caveated = line.replace(BARE, CAV);
      expect(hasMarker(caveated, CAV)).toBe(false);
      expect(parseContractAgreement(`${caveated}\n- a caveat`).status).toBe("rejected");
      expect(isContractAgreementMarkerLine(line)).toBe(false);
      expect(isContractAgreementMarkerLine(caveated)).toBe(false);
    });
  }

  it("a backticked marker line draws the contractMarkerWarning, quoting that line", () => {
    expect(contractMarkerMention("1. fix #3\n\n- `CONTRACT: AGREED`")).toBe("- `CONTRACT: AGREED`");
    expect(contractMarkerMention("Ok.\n\n**`CONTRACT: AGREED WITH CAVEATS`**\n- keep #4")).toBe("**`CONTRACT: AGREED WITH CAVEATS`**");
  });

  it("stripTrailingAgreementMarker leaves a drafter's backticked trailing marker byte-identical — and it reads as NO agreement", () => {
    const draft = "## A\n1. x\n\n`CONTRACT: AGREED`";
    expect(stripTrailingAgreementMarker(draft)).toEqual({ text: draft, stripped: false });
    // Harmless by construction: the same shared rule that refuses to strip it refuses to read it as
    // agreement, so a contract-evaluator judging this draft is not handed an apparent sign-off.
    expect(parseContractAgreement(draft).status).toBe("rejected");
    expect(hasMarker(draft, BARE)).toBe(false);
    // A real own-line marker after it still goes, and the quoted line above it stays.
    expect(stripTrailingAgreementMarker(`${draft}\n\n**CONTRACT: AGREED**`)).toEqual({ text: draft, stripped: true });
  });

  it("the marker warning quotes a refused mention, and is absent on agreement / no mention", () => {
    expect(contractMarkerMention("1. fix #3\n\n  I would write CONTRACT: AGREED if #3 were fixed.  ")).toBe(
      "I would write CONTRACT: AGREED if #3 were fixed."
    );
    expect(contractMarkerMention("Solid. CONTRACT: AGREED.")).toBeUndefined();
    expect(contractMarkerMention("1. tighten #3")).toBeUndefined();
  });

  it("stripTrailingAgreementMarker keeps the sentence before a closing marker", () => {
    const contract = "## Item\nx\n\n## Assertions\n1. works\n\nShips as described. CONTRACT: AGREED.";
    const s = stripTrailingAgreementMarker(contract);
    expect(s.stripped).toBe(true);
    expect(s.text.endsWith("Ships as described.")).toBe(true);
    expect(s.text).not.toContain("CONTRACT: AGREED");
    // own-line marker lines still go; a refused mention on the last line is left byte-identical
    expect(stripTrailingAgreementMarker("## A\n1. x\n\n**CONTRACT: AGREED**\n").text).toBe("## A\n1. x");
    const refused = "## A\n1. x\n\nNot CONTRACT: AGREED.";
    expect(stripTrailingAgreementMarker(refused)).toEqual({ text: refused, stripped: false });
    expect(isContractAgreementMarkerLine("Ships as described. CONTRACT: AGREED.")).toBe(false);
    expect(isContractAgreementMarkerLine("**CONTRACT: AGREED**")).toBe(true);
  });
});
