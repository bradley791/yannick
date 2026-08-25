import { describe, expect, test } from "bun:test";
import { stackMembers } from "./collect/graphite.ts";
import { MAX_SNAPSHOT_AGE_MS, ownedStacks, prIsMine, stackIsMine, topologyAgrees } from "./own.ts";
import type { PullRequest, Snapshot } from "./types.ts";

const ME = "user-a";
const THEM = "user-b";

const pr = (over: Partial<PullRequest> & { number: number }): PullRequest => ({
  title: `t${over.number}`,
  url: `https://github.com/o/r/pull/${over.number}`,
  graphiteUrl: `https://app.graphite.com/github/pr/o/r/${over.number}`,
  repo: "o/r",
  headRepo: "o/r",
  branch: `b${over.number}`,
  base: "main",
  headSha: "abc",
  requiredFailures: [],
  requiredPending: [],
  author: ME,
  isDraft: false,
  reviewDecision: null,
  requestedReviewers: [],
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  ci: "NONE",
  inMergeQueue: false,
  mergeQueuedAt: null,
  updatedAt: "2026-08-18T00:00:00Z",
  unresolvedThreads: [],
  lastCommentBy: null,
  role: "mine",
  ...over,
});

const snapshot = (prs: PullRequest[], over: Partial<Snapshot> = {}): Snapshot =>
  ({
    collectedAt: 1_000_000,
    pullRequests: prs,
    viewer: ME,
    githubHealth: "ok",
    sessions: [],
    checkouts: [],
    portBlocks: [],
    spores: [],
    sporeStatus: "unavailable",
    sporeUnreadable: [],
    graphite: [],
    issues: [],
    referencedIssues: [],
    linkedPrStates: {},
    orcaReachable: true,
    requiredChecks: [],
    linearUser: null,
    errors: [],
    ...over,
  }) as Snapshot;

const NOW = 1_000_000;

describe("prIsMine", () => {
  test("a PR I authored passes", () => {
    expect(prIsMine(pr({ number: 1 }), ME).ok).toBe(true);
  });

  // The fail-open bug: currentLogin() returns null on any `gh` failure, and the
  // upstream `mine` filter then degenerates to the Linear-linked set — which is
  // entirely other people's PRs. Least evidence must mean least permission.
  test("an unknown viewer refuses everything", () => {
    const verdict = prIsMine(pr({ number: 1 }), null);
    expect(verdict.ok).toBe(false);
    expect(verdict.ok === false && verdict.why).toContain("login unknown");
  });

  // role: "mine" also covers PRs merely attached to one of my Linear tickets.
  // Right for a queue, catastrophic for something that force-pushes.
  test('role: "mine" does not make a foreign PR mine', () => {
    const foreign = pr({ number: 2, author: THEM, role: "mine" });
    expect(prIsMine(foreign, ME).ok).toBe(false);
  });

  test("an absent author is never mine", () => {
    expect(prIsMine(pr({ number: 3, author: "" }), ME).ok).toBe(false);
  });

  test("a missing PR is never mine", () => {
    expect(prIsMine(undefined, ME).ok).toBe(false);
  });

  test("a draft is out of scope", () => {
    expect(prIsMine(pr({ number: 4, isDraft: true }), ME).ok).toBe(false);
  });

  test("a fork head is refused, and so is an unknown head repo", () => {
    expect(prIsMine(pr({ number: 5, headRepo: "fork/r" }), ME).ok).toBe(false);
    expect(prIsMine(pr({ number: 6, headRepo: "" }), ME).ok).toBe(false);
  });
});

describe("stackIsMine", () => {
  test("a stack that is entirely mine passes", () => {
    expect(stackIsMine([pr({ number: 1 }), pr({ number: 2 })], ME, "ok").ok).toBe(true);
  });

  // The observed case: branches sharing a naming prefix with mine, in my own local
  // Graphite metadata, whose PRs belong to a colleague. One member is enough.
  test("one foreign member disqualifies the whole stack and names it", () => {
    const members = [
      pr({ number: 1, branch: "shared-prefix/mine" }),
      pr({ number: 2, branch: "shared-prefix/theirs", author: THEM }),
      pr({ number: 3, branch: "shared-prefix/also-mine" }),
    ];
    const verdict = stackIsMine(members, ME, "ok");
    expect(verdict.ok).toBe(false);
    expect(verdict.ok === false && verdict.why).toContain("#2");
  });

  test("degraded GitHub data refuses every stack", () => {
    expect(stackIsMine([pr({ number: 1 })], ME, "no-details").ok).toBe(false);
    expect(stackIsMine([pr({ number: 1 })], ME, "failed").ok).toBe(false);
  });

  test("an empty stack is a refusal, not a pass", () => {
    expect(stackIsMine([], ME, "ok").ok).toBe(false);
  });
});

describe("stackMembers", () => {
  // gt submit --stack force-pushes children too, so ownership must look upward.
  test("includes branches stacked above, not just downstack", () => {
    const prs = [
      pr({ number: 1, branch: "one", base: "main" }),
      pr({ number: 2, branch: "two", base: "one" }),
      pr({ number: 3, branch: "three", base: "two" }),
    ];
    expect(stackMembers(2, prs).map((p) => p.number).sort()).toEqual([1, 2, 3]);
  });

  test("a colleague's branch stacked on top of mine is a member", () => {
    const prs = [
      pr({ number: 1, branch: "mine", base: "main" }),
      pr({ number: 2, branch: "theirs", base: "mine", author: THEM }),
    ];
    const members = stackMembers(1, prs);
    expect(members.map((p) => p.number)).toContain(2);
    expect(stackIsMine(members, ME, "ok").ok).toBe(false);
  });

  test("a lone PR is its own stack", () => {
    expect(stackMembers(1, [pr({ number: 1 })]).map((p) => p.number)).toEqual([1]);
  });
});

describe("topologyAgrees", () => {
  test("agreeing views pass", () => {
    const members = [
      pr({ number: 1, branch: "one", base: "main" }),
      pr({ number: 2, branch: "two", base: "one" }),
    ];
    const gt = new Map([
      ["one", "main"],
      ["two", "one"],
    ]);
    expect(topologyAgrees(members, gt).ok).toBe(true);
  });

  test("untracked branches are ignored rather than refused", () => {
    const members = [pr({ number: 1, branch: "one", base: "main" })];
    expect(topologyAgrees(members, new Map()).ok).toBe(true);
  });

  test("a Graphite parent GitHub does not know about refuses", () => {
    const members = [
      pr({ number: 1, branch: "one", base: "main" }),
      pr({ number: 2, branch: "two", base: "main" }),
    ];
    const gt = new Map([
      ["one", "main"],
      ["two", "hidden"],
      ["hidden", "main"],
    ]);
    const verdict = topologyAgrees(members, gt);
    expect(verdict.ok).toBe(false);
    expect(verdict.ok === false && verdict.why).toContain("hidden");
  });
});

describe("ownedStacks", () => {
  test("groups by stack and reports each refusal once", () => {
    const prs = [
      pr({ number: 1, branch: "mine-a", base: "main" }),
      pr({ number: 2, branch: "mine-b", base: "mine-a" }),
      pr({ number: 3, branch: "theirs", base: "main", author: THEM }),
    ];
    const { owned, refused } = ownedStacks(snapshot(prs), NOW);
    expect(owned).toHaveLength(1);
    expect(owned[0]?.members.map((p) => p.number).sort()).toEqual([1, 2]);
    expect(refused).toHaveLength(1);
    expect(refused[0]?.root).toBe(3);
  });

  test("a stale snapshot yields nothing at all", () => {
    const prs = [pr({ number: 1 })];
    const { owned, refused } = ownedStacks(snapshot(prs), NOW + MAX_SNAPSHOT_AGE_MS + 1);
    expect(owned).toHaveLength(0);
    expect(refused[0]?.why).toContain("too old");
  });

  test("a foreign branch stacked above mine takes the whole stack out", () => {
    const prs = [
      pr({ number: 1, branch: "mine", base: "main" }),
      pr({ number: 2, branch: "theirs", base: "mine", author: THEM }),
    ];
    expect(ownedStacks(snapshot(prs), NOW).owned).toHaveLength(0);
  });
});
