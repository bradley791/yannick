import { describe, expect, test } from "bun:test";
import { stackRoot } from "./collect/graphite.ts";
import { collapseRepeats } from "./cta/rules.ts";
import type { Attention } from "./cta/types.ts";
import type { PullRequest } from "./types.ts";

/** Real shapes observed in <repo>. */
const pr = (number: number, branch: string, base: string): PullRequest => ({
  number,
  title: `t${number}`,
  url: `https://github.com/o/r/pull/${number}`,
  graphiteUrl: `https://app.graphite.com/github/pr/o/r/${number}`,
  headRepo: "o/r",
  repo: "o/r",
  branch,
  base,
  author: "me",
  isDraft: false,
  reviewDecision: null,
  requestedReviewers: [],
  headSha: "abc",
  requiredFailures: [],
  requiredPending: [],
  mergeable: "MERGEABLE",
  mergeStateStatus: "BEHIND",
  ci: "FAILURE",
  inMergeQueue: false,
  mergeQueuedAt: null,
  updatedAt: "2026-08-10T00:00:00Z",
  unresolvedThreads: [],
  lastCommentBy: null,
  role: "mine",
});

// The ABC-649 stack, plus two unrelated PRs that each base off main.
const PRS = [
  pr(1009, "a1", "main"),
  pr(1010, "a2", "a1"),
  pr(1011, "a3", "a2"),
  pr(1007, "solo1", "main"),
  pr(1005, "solo2", "main"),
  // Graphite sometimes bases a lone PR on a synthetic branch.
  pr(1001, "lone", "graphite-base/1001"),
];

describe("stackRoot", () => {
  test("walks a chain to its bottom PR", () => {
    expect(stackRoot(1011, PRS)).toBe(1009);
    expect(stackRoot(1010, PRS)).toBe(1009);
    expect(stackRoot(1009, PRS)).toBe(1009);
  });

  test("a PR based on main is its own stack", () => {
    expect(stackRoot(1007, PRS)).toBe(1007);
    expect(stackRoot(1005, PRS)).toBe(1005);
  });

  test("a synthetic graphite-base parent still counts as the bottom", () => {
    expect(stackRoot(1001, PRS)).toBe(1001);
  });

  test("an unknown PR is its own stack rather than throwing", () => {
    expect(stackRoot(99999, PRS)).toBe(99999);
  });

  test("a cycle terminates instead of hanging", () => {
    const cyclic = [pr(1, "x", "y"), pr(2, "y", "x")];
    expect([1, 2]).toContain(stackRoot(1, cyclic));
  });
});

const item = (n: number, verb: Attention["verb"] = "FIX_CI"): Attention => ({
  id: `${verb}-${n}`,
  verb,
  urgency: "soon",
  headline: `CI is failing on #${n}`,
  detail: "d",
  suggestedSteps: [],
  artifact: { kind: "pr", ref: `https://app.graphite.com/github/pr/o/r/${n}` },
  rank: 5,
  score: 70,
  factors: [],
  pr: n,
  facts: {},
  narrated: false,
});

describe("collapseRepeats groups by stack, never across stacks", () => {
  test("PRs in one stack become a single row", () => {
    const out = collapseRepeats([item(1009), item(1010), item(1011)], PRS);
    expect(out).toHaveLength(1);
    expect(out[0]!.headline).toContain("stack (3 PRs)");
    // Bottom-up, and every number still reachable.
    expect(out[0]!.links?.map((l) => l.label)).toEqual(["#1009", "#1010", "#1011"]);
  });

  test("unrelated PRs stay separate — the reported bug", () => {
    // "Fix CI on 2 PRs" merged two PRs from different stacks.
    const out = collapseRepeats([item(1007), item(1005)], PRS);
    expect(out).toHaveLength(2);
    expect(out.every((i) => i.headline.startsWith("CI is failing on"))).toBe(true);
  });

  test("a stack of one is left exactly as it was", () => {
    const only = item(1007);
    expect(collapseRepeats([only], PRS)[0]).toBe(only);
  });

  test("different verbs on the same stack do not merge with each other", () => {
    const out = collapseRepeats(
      [item(1009, "FIX_CI"), item(1010, "FIX_CI"), item(1009, "MERGE"), item(1010, "MERGE")],
      PRS,
    );
    expect(out).toHaveLength(2);
    expect(new Set(out.map((i) => i.verb))).toEqual(new Set(["FIX_CI", "MERGE"]));
  });

  test("items with no PR never group", () => {
    const a = { ...item(0, "START_TICKET"), pr: undefined, ticket: "ABC-1", id: "s1" };
    const b = { ...item(0, "START_TICKET"), pr: undefined, ticket: "ABC-2", id: "s2" };
    expect(collapseRepeats([a, b], PRS)).toHaveLength(2);
  });

  test("the grouped id is stable across refreshes", () => {
    const first = collapseRepeats([item(1009), item(1010)], PRS)[0]!;
    const second = collapseRepeats([item(1010), item(1009)], PRS)[0]!;
    expect(first.id).toBe(second.id);
    expect(first.id).toContain("1009");
  });
});
