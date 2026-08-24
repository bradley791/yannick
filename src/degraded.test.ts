import { describe, expect, test } from "bun:test";
import { findDrift } from "./reconcile.ts";
import { findBlocked } from "./blocked.ts";
import { deriveAttention } from "./cta/rules.ts";
import type { Checkout, ClaudeSession, LinearIssue, PullRequest, Snapshot } from "./types.ts";

/**
 * The rate-limit incident: a failed GitHub fetch returned an empty PR list, and
 * rules that reason about what is MISSING concluded that shipped work was stale.
 * Absence of data must never be read as evidence.
 */
function issue(over: Partial<LinearIssue> = {}): LinearIssue {
  return {
    identifier: "ABC-1167",
    title: "Show labels in 2 more places",
    url: "https://linear.app/x/ABC-1167",
    state: "In Progress",
    stateType: "started",
    priority: 2,
    priorityName: "High",
    project: null,
    cycle: null,
    team: "ENT",
    branchName: null,
    parent: null,
    labels: [],
    updatedAt: "2026-08-10T00:00:00Z",
    prNumbers: [1006],
    blockedBy: [],
    deadline: null,
    deadlineKind: null,
    ...over,
  };
}

function snap(over: Partial<Snapshot> = {}): Snapshot {
  return {
    collectedAt: Date.parse("2026-08-10T18:00:00Z"),
    sessions: [],
    checkouts: [],
    portBlocks: [],
    pullRequests: [],
    graphite: [],
    issues: [issue()],
    referencedIssues: [],
    linkedPrStates: {},
    requiredChecks: [],
    githubHealth: "ok",
    orcaReachable: true,
    viewer: "me",
    linearUser: "bradley",
    errors: [],
    ...over,
  };
}

describe("a review request outlives the need for it", () => {
  const theirs = (over: Partial<PullRequest> = {}): PullRequest => ({
    number: 1020,
    title: "chore(app): generate publishConfig.exports",
    url: "https://github.com/o/r/pull/1020",
    graphiteUrl: "https://app.graphite.com/github/pr/o/r/1020",
    headRepo: "o/r",
    repo: "owner/<repo>",
    branch: "dev/generated-ui-exports",
    base: "main",
    author: "reviewer-a",
    isDraft: false,
    reviewDecision: null,
    requestedReviewers: ["me"],
    headSha: "abc",
    requiredFailures: [],
    requiredPending: [],
    mergeable: "MERGEABLE",
    mergeStateStatus: "BEHIND",
    ci: "SUCCESS",
    inMergeQueue: false,
    mergeQueuedAt: null,
    updatedAt: "2026-08-12T00:00:00Z",
    unresolvedThreads: [],
    lastCommentBy: null,
    role: "toReview",
    ...over,
  });
  const reviewRows = (pr: PullRequest) =>
    deriveAttention(snap({ pullRequests: [pr] }), []).filter((i) => i.verb === "REVIEW_PR");

  test("an ordinary request is a row", () => {
    expect(reviewRows(theirs())).toHaveLength(1);
  });

  test("a draft is not — GitHub allows the request, the author has not asked", () => {
    expect(reviewRows(theirs({ isDraft: true }))).toHaveLength(0);
  });

  test("nor is one somebody else already approved", () => {
    expect(reviewRows(theirs({ reviewDecision: "APPROVED" }))).toHaveLength(0);
  });

  test("changes-requested still counts — the second opinion may still be owed", () => {
    expect(reviewRows(theirs({ reviewDecision: "CHANGES_REQUESTED" }))).toHaveLength(1);
  });

  test("an unknown decision keeps its row: absence is not approval", () => {
    // A degraded review fetch must never hide a review that is genuinely owed.
    expect(reviewRows(theirs({ reviewDecision: null }))).toHaveLength(1);
    expect(reviewRows(theirs({ reviewDecision: "REVIEW_REQUIRED" }))).toHaveLength(1);
  });
});

describe("bookkeeping drift is reported, not queued", () => {
  // "Post status update on ABC-1197" sat among real work. Nothing was waiting on
  // it, and the same fact was already on screen in the Drift panel.
  const noWork = snap({ issues: [issue({ prNumbers: [] })] });

  test("a ticket in the wrong state is still detected", () => {
    expect(findDrift(noWork, []).some((d) => d.kind === "ticket-no-branch")).toBe(true);
  });

  test("but it produces no queue row", () => {
    const items = deriveAttention(noWork, []);
    expect(items.some((i) => i.verb === "COMMENT_LINEAR")).toBe(false);
    expect(items.some((i) => i.ticket === "ABC-1167")).toBe(false);
  });

  test("a PR with no ticket is reported too, not queued", () => {
    // "Link a ticket to #1017" was the same chore in a different costume: plenty
    // of branches are deliberately ticketless, and nothing waits on the link.
    const orphan = snap({
      pullRequests: [
        {
          number: 1017,
          title: "feat(app): resolve a temporary boost",
          url: "https://github.com/o/r/pull/1017",
          graphiteUrl: "https://app.graphite.com/github/pr/o/r/1017",
          headRepo: "o/r",
          repo: "owner/<repo>",
          branch: "08-11-feat_credits_resolve_a_temporary_boost",
          base: "main",
          author: "me",
          isDraft: false,
          reviewDecision: null,
          requestedReviewers: [],
          headSha: "abc",
          requiredFailures: [],
          requiredPending: [],
          mergeable: "MERGEABLE",
          mergeStateStatus: "BEHIND",
          ci: "SUCCESS",
          inMergeQueue: false,
          mergeQueuedAt: null,
          updatedAt: "2026-08-11T00:00:00Z",
          unresolvedThreads: [],
          lastCommentBy: null,
          role: "mine",
        },
      ],
    });
    expect(findDrift(orphan, []).some((d) => d.kind === "pr-no-ticket")).toBe(true);
    expect(deriveAttention(orphan, []).some((i) => i.verb === "RECONCILE")).toBe(false);
  });
});

describe("a ticket is never called stale on missing evidence", () => {
  test("no claim when the linked PR's state is unverified", () => {
    // The exact ABC-1167 bug: PR absent from the list, state unknown.
    const drift = findDrift(snap(), []);
    expect(drift.filter((d) => d.kind === "ticket-stale-vs-pr")).toHaveLength(0);
  });

  test("no claim when the PR is verified OPEN", () => {
    const s = snap({
      linkedPrStates: { 1006: { state: "OPEN", merged: false, url: "u" } },
    });
    expect(findDrift(s, []).filter((d) => d.kind === "ticket-stale-vs-pr")).toHaveLength(0);
  });

  test("it DOES fire once the PR is verified merged", () => {
    const s = snap({
      linkedPrStates: { 1006: { state: "MERGED", merged: true, url: "u" } },
    });
    const hit = findDrift(s, []).find((d) => d.kind === "ticket-stale-vs-pr");
    expect(hit?.ticket).toBe("ABC-1167");
    expect(hit?.summary).toContain("merged");
  });

  test("a ticket with a linked PR is never 'no branch or PR anywhere'", () => {
    expect(findDrift(snap(), []).filter((d) => d.kind === "ticket-no-branch")).toHaveLength(0);
  });
});

/**
 * The ENT-572 incident: a ticket was marked Done overnight, and the next collect
 * produced nine "PR has no ticket" rows — one per still-open PR attached to it.
 * Nothing about those PRs had changed. `findDrift` was checking the attachment
 * against `snapshot.issues`, which holds only the tickets assigned to you and
 * still open, so completing one made its attachments invisible.
 */
describe("a completed ticket does not orphan the PRs attached to it", () => {
  const mine = (over: Partial<PullRequest> = {}): PullRequest => ({
    number: 45727,
    // Deliberately carries no key in either — the attachment is the only link.
    title: "feat(felix): refuse a chat send when the org blocklist applies",
    url: "https://github.com/o/r/pull/45727",
    graphiteUrl: "https://app.graphite.com/github/pr/o/r/45727",
    headRepo: "o/r",
    repo: "owner/<repo>",
    branch: "08-14-feat_felix_refuse_a_chat_send",
    base: "main",
    author: "me",
    isDraft: false,
    reviewDecision: null,
    requestedReviewers: [],
    headSha: "abc",
    requiredFailures: [],
    requiredPending: [],
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    ci: "SUCCESS",
    inMergeQueue: false,
    mergeQueuedAt: null,
    updatedAt: "2026-08-12T00:00:00Z",
    unresolvedThreads: [],
    lastCommentBy: null,
    role: "mine",
    ...over,
  });

  const done = issue({
    identifier: "ENT-572",
    title: "Give admins ability to turn on / off models",
    state: "Done",
    stateType: "completed",
    prNumbers: [45727],
  });

  test("an attachment on a referenced issue still counts", () => {
    // The issue has left `issues` for `referencedIssues`; the link has not moved.
    const s = snap({ issues: [], referencedIssues: [done], pullRequests: [mine()] });
    expect(findDrift(s, []).filter((d) => d.kind === "pr-no-ticket")).toHaveLength(0);
  });

  test("and a PR nothing claims is still reported", () => {
    // The guard must not swallow the real case it exists for.
    const s = snap({ issues: [], referencedIssues: [], pullRequests: [mine()] });
    const hit = findDrift(s, []).find((d) => d.kind === "pr-no-ticket");
    expect(hit?.pr).toBe(45727);
  });
});

/**
 * Under the clone model a checkout was one of five long-lived trees, so "a session
 * or uncommitted files" meant real work worth accounting for. Under worktrees every
 * scratch tree is a checkout — an investigation, a spike, the canonical checkout —
 * each with a session sitting in it, and the row could never be cleared.
 */
describe("a ticketless branch is only drift once it has a PR", () => {
  const checkout = (over: Partial<Checkout> = {}): Checkout => ({
    path: "/w/investigation",
    name: "investigation",
    orca: null,
    gitKnown: true,
    branch: "bradley791/auth0_callback_urls-investiagtion",
    dirtyCount: 4,
    untrackedCount: 0,
    dirtyFiles: [],
    unpushed: 0,
    repo: "owner/<repo>",
    headSha: "abc",
    ...over,
  });
  const busy = {
    pid: 1, alive: true, sessionId: "s", cwd: "/w/investigation", status: "busy",
    name: null, statusUpdatedAt: null, lastActivityAt: 1, title: null, awaySummary: null,
    permissionMode: "auto", planFile: null, gitBranch: null, prNumbers: [],
    lastAssistantText: null, midTurn: true, todos: [],
  } as ClaudeSession;
  const stream = (over: Record<string, unknown> = {}) =>
    ({ checkout: checkout(), session: busy, otherSessions: [], ticket: null, pr: null,
       stack: null, ...over }) as Parameters<typeof findDrift>[1][number];

  test("a scratch worktree being worked in is not drift", () => {
    // Session open and four dirty files — the old test fired here, permanently.
    const found = findDrift(snap(), [stream()]);
    expect(found.filter((d) => d.kind === "branch-no-ticket")).toHaveLength(0);
  });

  test("but the same branch with a PR is", () => {
    // A PR has been proposed to someone, so the missing ticket now costs you.
    const pr = { number: 46748, branch: "bradley791/auth0_callback_urls-investiagtion" };
    const found = findDrift(snap(), [stream({ pr })]);
    expect(found.filter((d) => d.kind === "branch-no-ticket")).toHaveLength(1);
  });
});

describe("degraded GitHub suppresses rules rather than inventing answers", () => {
  test("failed fetch produces no drift at all", () => {
    expect(findDrift(snap({ githubHealth: "failed" }), [])).toHaveLength(0);
  });

  test("failed fetch produces no blocked items", () => {
    expect(findBlocked(snap({ githubHealth: "failed" }), [])).toHaveLength(0);
  });

  test("review state survives a GraphQL outage, because it comes from REST", () => {
    // An open, unapproved PR is blocked on review whether or not the details
    // call succeeded — REST supplies reviewDecision and the requested reviewers.
    const pr: PullRequest = {
      number: 1006,
      title: "t",
      url: "u",
      graphiteUrl: "g",
      headRepo: "o/r",
      repo: "o/r",
      branch: "b",
      base: "main",
      author: "me",
      isDraft: false,
      reviewDecision: null,
      requestedReviewers: [],
      headSha: "abc",
      requiredFailures: [],
      requiredPending: [],
      mergeable: "UNKNOWN",
      mergeStateStatus: "UNKNOWN",
      ci: "NONE",
      inMergeQueue: false,
      mergeQueuedAt: null,
      updatedAt: "2026-08-10T00:00:00Z",
      unresolvedThreads: [],
      lastCommentBy: null,
      role: "mine",
    };
    const withReviewer = { ...pr, requestedReviewers: ["reviewer-d"] };
    const degraded = snap({ githubHealth: "no-details", pullRequests: [withReviewer] });
    const found = findBlocked(degraded, []);
    expect(found.map((b) => b.reason)).toContain("awaiting-review");
    expect(found[0]!.waitingOn).toBe("reviewer-d");

    // An approved PR is not blocked on review.
    const approved = snap({
      githubHealth: "ok",
      pullRequests: [{ ...pr, reviewDecision: "APPROVED" as const }],
    });
    expect(findBlocked(approved, []).filter((b) => b.reason === "awaiting-review")).toHaveLength(0);
  });
});

describe("no card is manufactured from an absence of information", () => {
  const session = (over: Partial<ClaudeSession> = {}): ClaudeSession => ({
    pid: 1,
    alive: true,
    sessionId: "s1",
    cwd: "/src/repo-blue",
    status: "idle",
    name: null,
    statusUpdatedAt: null,
    lastActivityAt: Date.parse("2026-08-10T17:00:00Z"),
    title: null,
    awaySummary: null,
    permissionMode: "unknown",
    planFile: null,
    gitBranch: "dev/abc-1134-x",
    prNumbers: [],
    lastAssistantText: null,
    midTurn: false,
    todos: [],
    ...over,
  });

  const checkout: Checkout = {
    path: "/src/repo-blue",
    name: "repo-blue",
    orca: null,
    gitKnown: true,
    branch: "dev/abc-1134-x",
    dirtyCount: 1,
    untrackedCount: 0,
    dirtyFiles: ["a.tsx"],
    unpushed: 0,
    repo: "o/r",
    headSha: "abc",
  };

  const streamFor = (s: ClaudeSession) => [
    { checkout, session: s, otherSessions: [], ticket: "ABC-1134", pr: null, stack: null },
  ];

  test("an idle session with no recap, no closing message and no todos yields nothing", () => {
    // The real case: it produced "Re-establish state on ABC-1134", which sounds
    // like a task but only means "I know nothing about this session".
    const items = deriveAttention(snap(), streamFor(session()));
    expect(items.filter((i) => i.verb === "RESUME_CLAUDE")).toHaveLength(0);
  });

  test("uncommitted work alone is not a task — Streams already shows it", () => {
    const items = deriveAttention(snap(), streamFor(session()));
    expect(items.filter((i) => i.checkoutPath === checkout.path)).toHaveLength(0);
  });

  test("a recap IS evidence, so the card appears", () => {
    const items = deriveAttention(
      snap(),
      streamFor(session({ awaySummary: "Pushed PR 1005; next is the migration." })),
    );
    expect(items.filter((i) => i.verb === "RESUME_CLAUDE")).toHaveLength(1);
  });

  test("outstanding todos are evidence too", () => {
    const items = deriveAttention(
      snap(),
      streamFor(session({ todos: [{ id: "1", subject: "wire the route", status: "pending" }] })),
    );
    const card = items.find((i) => i.verb === "RESUME_CLAUDE");
    expect(card?.suggestedSteps[0]).toContain("wire the route");
  });

  test("suppressing the session card does not suppress the checkout's PR items", () => {
    const pr: PullRequest = {
      number: 1005,
      title: "t",
      url: "u",
      graphiteUrl: "g",
      headRepo: "o/r",
      repo: "o/r",
      branch: "dev/abc-1134-x",
      base: "main",
      author: "me",
      isDraft: false,
      reviewDecision: null,
      requestedReviewers: [],
      headSha: "abc",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      ci: "FAILURE",
      inMergeQueue: false,
      mergeQueuedAt: null,
      requiredFailures: ["TypeScript CI Status"],
      requiredPending: [],
      updatedAt: "2026-08-10T00:00:00Z",
      unresolvedThreads: [],
      lastCommentBy: null,
      role: "mine",
    };
    const stream = [{ ...streamFor(session())[0]!, pr }];
    const items = deriveAttention(snap({ pullRequests: [pr] }), stream);
    expect(items.map((i) => i.verb)).toContain("FIX_CI");
  });
});
