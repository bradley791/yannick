import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { applyNarration } from "./narrate.ts";
import type { Attention, CtaVerb } from "./types.ts";

function item(verb: CtaVerb = "COMMENT_LINEAR"): Attention {
  return {
    id: "test-1",
    verb,
    urgency: "soon",
    headline: "Template headline",
    detail: "Template detail",
    suggestedSteps: ["Template step"],
    artifact: { kind: "ticket", ref: "https://linear.app/x/ABC-1" },
    rank: 5,
    score: 75,
    factors: [{ name: "verb", points: 75, note: "test" }],
    facts: {},
    narrated: false,
  };
}

describe("applyNarration rewrites prose only", () => {
  test("takes headline, detail and steps", () => {
    const out = applyNarration(item(), {
      headline: "Move ABC-1134 to Done",
      detail: "Its PR merged three days ago.",
      suggestedSteps: ["Set ABC-1134 to Done", "Close the parent if empty"],
    });
    expect(out.headline).toBe("Move ABC-1134 to Done");
    expect(out.detail).toBe("Its PR merged three days ago.");
    expect(out.suggestedSteps).toHaveLength(2);
    expect(out.narrated).toBe(true);
  });

  test("never changes the verb, score, or artifact", () => {
    const before = item("FIX_CI");
    const out = applyNarration(before, {
      // A narrator trying to reclassify or re-rank must have no effect.
      headline: "Something else",
      ...({ verb: "MERGE", score: 999, artifact: { kind: "pr", ref: "evil" } } as object),
    });
    expect(out.verb).toBe("FIX_CI");
    expect(out.score).toBe(before.score);
    expect(out.artifact).toEqual(before.artifact);
    expect(out.id).toBe(before.id);
  });

  test("falls back to the template when fields are blank", () => {
    const out = applyNarration(item(), { headline: "  ", detail: "", suggestedSteps: [] });
    expect(out.headline).toBe("Template headline");
    expect(out.detail).toBe("Template detail");
    expect(out.suggestedSteps).toEqual(["Template step"]);
  });

  test("caps steps at three", () => {
    const out = applyNarration(item(), { suggestedSteps: ["a", "b", "c", "d", "e"] });
    expect(out.suggestedSteps).toEqual(["a", "b", "c"]);
  });
});

describe("outbound drafts are gated by verb and by the egress boundary", () => {
  test("a clean draft survives on a commentable verb", () => {
    const out = applyNarration(item("COMMENT_LINEAR"), {
      outboundDraft: "ABC-1134 shipped in #1001; moving to Done.",
    });
    expect(String(out.outboundDraft)).toBe("ABC-1134 shipped in #1001; moving to Done.");
  });

  test("a draft naming a checkout is dropped, not sanitised into nonsense", () => {
    const out = applyNarration(item("COMMENT_LINEAR"), {
      outboundDraft: "Picked this back up in blue",
    });
    expect(out.outboundDraft).toBeUndefined();
  });

  test("a draft with an absolute path is rewritten to repo-relative", () => {
    const out = applyNarration(item("COMMENT_LINEAR"), {
      outboundDraft: `Fixed ${homedir()}/source/repo/apps/frontend/src/x.tsx`,
    });
    expect(String(out.outboundDraft)).toBe("Fixed apps/frontend/src/x.tsx");
  });

  test("verbs that should never message anyone get no draft", () => {
    for (const verb of ["FIX_CI", "RESTACK", "MERGE", "REVIEW_PR", "PORT_CONFLICT"] as CtaVerb[]) {
      const out = applyNarration(item(verb), { outboundDraft: "Anything at all" });
      expect(out.outboundDraft, `${verb} must not carry a draft`).toBeUndefined();
    }
  });
});
