import { describe, expect, test } from "bun:test";
import { findBlocked } from "./blocked.ts";
import type { LinearIssue, PullRequest, Snapshot } from "./types.ts";

/**
 * Blocked answers one question: who or what am I waiting on? Every row names the
 * party — a reviewer by login, a downstack PR by number, a blocking ticket by
 * identifier — because every one of those was *observed*.
 *
 * ABC-1195 sat there on the strength of its Linear state alone, "waiting on:
 * input", which names nobody and cannot be chased.
 */
const issue = (over: Partial<LinearIssue> = {}): LinearIssue => ({
  identifier: "ABC-1195",
  title: "Credit center support turning off models by label",
  url: "https://linear.app/example/issue/ABC-1195",
  state: "Needs Input",
  stateType: "started",
  priority: 3,
  priorityName: "Medium",
  project: "Credit Center",
  cycle: null,
  team: "ENT",
  branchName: "dev/abc-1195-credit-center-support-turning-off-models-by-label",
  parent: null,
  labels: [],
  updatedAt: "2026-08-12T23:30:02.262Z",
  deadline: null,
  deadlineKind: null,
  prNumbers: [],
  blockedBy: [],
  ...over,
});

const snap = (issues: LinearIssue[]): Snapshot => ({
  collectedAt: Date.parse("2026-08-13T15:00:00Z"),
  sessions: [],
  checkouts: [],
  portBlocks: [],
  spores: [],
  sporeStatus: "unavailable",
  sporeUnreadable: [],
  pullRequests: [],
  graphite: [],
  issues,
  referencedIssues: [],
  linkedPrStates: {},
  requiredChecks: [],
  githubHealth: "ok",
  orcaReachable: true,
  viewer: "me",
  linearUser: "bradley",
  errors: [],
});

describe("one row per ticket", () => {
  const pr = (number: number, over: Partial<PullRequest> = {}): PullRequest => ({
    number,
    title: `feat(app): part ${number}`,
    url: `https://github.com/o/r/pull/${number}`,
    graphiteUrl: `https://app.graphite.com/github/pr/o/r/${number}`,
    headRepo: "o/r",
    repo: "owner/<repo>",
    branch: `dev/abc-649-part-${number}`,
    base: "main",
    author: "me",
    isDraft: false,
    reviewDecision: "REVIEW_REQUIRED",
    requestedReviewers: [],
    headSha: "abc",
    requiredFailures: [],
    requiredPending: [],
    mergeable: "MERGEABLE",
    mergeStateStatus: "BEHIND",
    ci: "SUCCESS",
    inMergeQueue: false,
    mergeQueuedAt: null,
    updatedAt: "2026-08-10T18:19:12Z",
    unresolvedThreads: [],
    lastCommentBy: null,
    role: "mine",
    ...over,
  });

  const stack = () =>
    ({
      ...snap([issue({ identifier: "ABC-649", title: "Member limit-increase requests", state: "In Review" })]),
      pullRequests: [
        pr(1009, { updatedAt: "2026-08-10T19:40:04Z", requestedReviewers: ["reviewer-a"] }),
        pr(1010, { updatedAt: "2026-08-10T18:48:41Z" }),
        pr(1011, { updatedAt: "2026-08-10T18:19:37Z" }),
      ],
    }) as Snapshot;

  test("a ticket's five waiting PRs are one row, not five", () => {
    // ABC-649 filled five of sixteen rows saying the same sentence.
    const rows = findBlocked(stack(), []);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ticket).toBe("ABC-649");
    expect(rows[0]!.parts).toHaveLength(3);
  });

  test("the row takes the oldest age, because that is what the sort means", () => {
    const [row] = findBlocked(stack(), []);
    expect(row!.since).toBe("2026-08-10T18:19:37Z");
    // …and its members are listed oldest first, the order to chase them in.
    expect(row!.parts!.map((p) => p.pr)).toEqual([1011, 1010, 1009]);
  });

  test("it names every distinct party, so it is still chaseable", () => {
    const [row] = findBlocked(stack(), []);
    expect(row!.waitingOn).toContain("reviewer-a");
    expect(row!.waitingOn).toContain("a reviewer");
  });

  test("the row is about the ticket, so it wears the ticket's title", () => {
    const [row] = findBlocked(stack(), []);
    expect(row!.title).toBe("Member limit-increase requests");
    expect(row!.pr).toBeNull();
  });

  test("a lone PR is left exactly as it was", () => {
    const one = {
      ...snap([issue({ identifier: "ABC-649", state: "In Review" })]),
      pullRequests: [pr(1009)],
    } as Snapshot;
    const [row] = findBlocked(one, []);
    expect(row!.pr).toBe(1009);
    expect(row!.parts).toBeUndefined();
  });
});

describe("Blocked names who it is waiting on, or says nothing", () => {
  test("a ticket in Needs Input is not blocked on anyone", () => {
    expect(findBlocked(snap([issue()]), [])).toHaveLength(0);
  });

  test("nor is a Paused one", () => {
    expect(findBlocked(snap([issue({ state: "Paused" })]), [])).toHaveLength(0);
  });

  test("but a hard dependency is, and it names the blocker", () => {
    // This one was observed: Linear says which issue is in the way.
    const dependent = issue({
      state: "In Progress",
      blockedBy: [
        { identifier: "ABC-1190", title: "the blocking work", state: "In Progress", stateType: "started" },
      ],
    });
    const [row] = findBlocked(snap([dependent]), []);

    expect(row?.reason).toBe("blocked-by-ticket");
    expect(row?.waitingOn).toBe("ABC-1190");
  });

  test("a dependency still counts when the ticket is also Needs Input", () => {
    // The state is not the reason; the open blocker is.
    const both = issue({
      blockedBy: [
        { identifier: "ABC-1190", title: "the blocking work", state: "Todo", stateType: "unstarted" },
      ],
    });
    expect(findBlocked(snap([both]), []).map((b) => b.reason)).toEqual(["blocked-by-ticket"]);
  });
});
