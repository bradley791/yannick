import { describe, expect, test } from "bun:test";
import { actionablePrNumbers, deriveAttention } from "./cta/rules.ts";
import { buildStreams } from "./join.ts";
import type { Checkout, ClaudeSession, LinearIssue, PullRequest, Snapshot } from "./types.ts";

/**
 * The ABC-1125 row: "Resume ABC-1125: chase 1002/1003 review", still in the
 * queue after the ticket was marked Done, both PRs merged and the branch pushed.
 *
 * A session's recap lives as long as the session does. Nothing in the session
 * rules asked whether there was anything left to resume.
 */
const BRANCH = "dev/abc-1125-refetch-after-partial-bulk-resolve";
const ORANGE = "~/source/repo-orange";

const checkout = (over: Partial<Checkout> = {}): Checkout => ({
  path: ORANGE,
  name: "repo-orange",
  orca: null,
  gitKnown: true,
  branch: BRANCH,
  dirtyCount: 0,
  untrackedCount: 0,
  dirtyFiles: [],
  unpushed: 0,
  repo: "owner/<repo>",
  headSha: "abc",
  ...over,
});

const session = (over: Partial<ClaudeSession> = {}): ClaudeSession => ({
  pid: 8891,
  alive: true,
  sessionId: "8891fd8c",
  cwd: ORANGE,
  status: "idle",
  name: null,
  statusUpdatedAt: null,
  lastActivityAt: Date.parse("2026-08-11T09:00:00Z"),
  title: "Resolve PR comments on admin alert rows",
  awaySummary:
    "Resolved all three review comments on the ABC-1125 alerts multi-select stack " +
    "(PRs 1002 and 1003). Both PRs are pushed and threads resolved.",
  permissionMode: "default",
  planFile: null,
  gitBranch: BRANCH,
  prNumbers: [],
  lastAssistantText: null,
  midTurn: false,
  todos: [],
  ...over,
});

const issue = (over: Partial<LinearIssue> = {}): LinearIssue => ({
  identifier: "ABC-1125",
  title: "Alerts multi-select UI",
  url: "https://linear.app/example/issue/ABC-1125",
  state: "Done",
  stateType: "completed",
  priority: 0,
  priorityName: "No priority",
  project: null,
  cycle: null,
  team: "ENT",
  branchName: null,
  parent: null,
  labels: [],
  updatedAt: "2026-08-11T08:00:00Z",
  deadline: null,
  deadlineKind: null,
  prNumbers: [],
  blockedBy: [],
  ...over,
});

const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
  collectedAt: Date.parse("2026-08-11T12:00:00Z"),
  sessions: [session()],
  checkouts: [checkout()],
  portBlocks: [],
  pullRequests: [],
  graphite: [],
  issues: [],
  // Not assigned any more, but referenced by the branch — exactly how a Done
  // ticket reaches the snapshot.
  referencedIssues: [issue()],
  linkedPrStates: {},
  requiredChecks: [],
  githubHealth: "ok",
  orcaReachable: true,
  viewer: "me",
  linearUser: "bradley",
  errors: [],
  ...over,
});

const resumeRows = (s: Snapshot) =>
  deriveAttention(s, buildStreams(s)).filter((i) => i.verb === "RESUME_CLAUDE");

describe("a session is not worth resuming once the work is done", () => {
  test("the reported row is gone: Done ticket, clean branch, no open PR", () => {
    expect(resumeRows(snap())).toHaveLength(0);
  });

  test("canceled and duplicate count as done too", () => {
    for (const stateType of ["canceled", "duplicate"]) {
      expect(resumeRows(snap({ referencedIssues: [issue({ stateType })] }))).toHaveLength(0);
    }
  });

  test("an open ticket still produces the row", () => {
    const open = snap({ referencedIssues: [issue({ state: "In Review", stateType: "started" })] });
    expect(resumeRows(open)).toHaveLength(1);
    expect(resumeRows(open)[0]!.ticket).toBe("ABC-1125");
  });

  test("a ticket we know nothing about still produces the row", () => {
    // Silence needs positive evidence that the work finished, not missing data.
    expect(resumeRows(snap({ referencedIssues: [] }))).toHaveLength(1);
  });
});

describe("a session row names the PR its checkout is on", () => {
  const pr: PullRequest = {
    number: 1016,
    title: "fix(app): echo the the feature attributes we already store",
    url: "https://github.com/o/r/pull/1016",
    graphiteUrl: "https://app.graphite.com/github/pr/o/r/1016",
    headRepo: "o/r",
    repo: "owner/<repo>",
    branch: BRANCH,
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
    updatedAt: "2026-08-11T09:00:00Z",
    unresolvedThreads: [],
    lastCommentBy: null,
    role: "mine",
    ...({} as Record<string, never>),
  };
  const open = () =>
    snap({
      pullRequests: [pr],
      referencedIssues: [issue({ state: "In Progress", stateType: "started" })],
    });

  test("so the row can link to it — half a card without", () => {
    // "Confirm the feature+json media type on PR 1016" with no way to open 1016.
    const row = resumeRows(open())[0];
    expect(row?.pr).toBe(1016);
    expect(row?.branch).toBe(BRANCH);
  });

  test("and the PR counts as actionable, so it leaves Blocked", () => {
    // Otherwise it sits in Blocked as "awaiting review" while a question about it
    // sits in Next, and the two lists are meant to be disjoint.
    const s = open();
    expect(actionablePrNumbers(deriveAttention(s, buildStreams(s))).has(1016)).toBe(true);
  });

  test("the PR's own title becomes the row's subtitle", () => {
    expect(resumeRows(open())[0]?.subtitle).toBe(
      "fix(app): echo the the feature attributes we already store",
    );
  });

  test("it is still the session half of a stream merge", () => {
    // The merge used to identify the session card by it having no PR.
    const s = open();
    const merged = deriveAttention(s, buildStreams(s)).find((i) => i.facts.mergedStream);
    expect(merged).toBeUndefined(); // nothing to merge with: this PR has no blockers
    // With a blocker on the same PR, the session folds into it rather than
    // standing beside it.
    const owed = {
      ...pr,
      unresolvedThreads: [
        {
          path: "service.ts",
          isOutdated: false,
          lastCommentBy: "reviewer-a",
          lastCommentAt: "2026-08-11T10:00:00Z",
          lastCommentBody: "is the feature+json safe here?",
          owed: "me" as const,
        },
      ],
    };
    const withThread = snap({
      pullRequests: [owed],
      referencedIssues: [issue({ state: "In Progress", stateType: "started" })],
    });
    const items = deriveAttention(withThread, buildStreams(withThread));
    const row = items.find((i) => i.facts.mergedStream);

    // One row, not two: the session no longer stands beside its own PR's blocker.
    expect(items.filter((i) => i.verb === "RESUME_CLAUDE")).toHaveLength(0);
    expect(row?.pr).toBe(1016);
    // The blocker leads, the session's recap rides along, the PR titles the row.
    expect(row?.detail).toContain("reviewer-a commented last");
    expect(row?.detail).toContain("Resolved all three review comments");
    expect(row?.subtitle).toContain("echo the the feature attributes");
  });
});

describe("but never at the cost of losing real work", () => {
  test("uncommitted files keep the row", () => {
    const dirty = snap({ checkouts: [checkout({ dirtyCount: 4, dirtyFiles: ["a.ts"] })] });
    expect(resumeRows(dirty)).toHaveLength(1);
  });

  test("so do unpushed commits, and a branch with no upstream", () => {
    expect(resumeRows(snap({ checkouts: [checkout({ unpushed: 2 })] }))).toHaveLength(1);
    expect(resumeRows(snap({ checkouts: [checkout({ unpushed: -1 })] }))).toHaveLength(1);
  });

  test("an open PR on the branch keeps the row", () => {
    const pr: PullRequest = {
      number: 1003,
      title: "feat(app): refetch after partial bulk resolve",
      url: "https://github.com/o/r/pull/1003",
      graphiteUrl: "https://app.graphite.com/github/pr/o/r/1003",
      headRepo: "o/r",
      repo: "owner/<repo>",
      branch: BRANCH,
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
      updatedAt: "2026-08-11T09:00:00Z",
      unresolvedThreads: [],
      lastCommentBy: null,
      role: "mine",
    };
    expect(resumeRows(snap({ pullRequests: [pr] }))).toHaveLength(1);
  });

  test("degraded GitHub keeps the row — absence of a PR proves nothing", () => {
    // The rate-limit class of bug: an empty PR list must never read as "merged".
    for (const githubHealth of ["failed", "no-details"] as const) {
      expect(resumeRows(snap({ githubHealth }))).toHaveLength(1);
    }
  });

  test("a session waiting on you are never silenced by a closed ticket", () => {
    // It is asking a question right now; the ticket's state does not answer it.
    const waiting = snap({ sessions: [session({ status: "waiting" })] });
    const items = deriveAttention(waiting, buildStreams(waiting));
    expect(items.some((i) => i.verb === "UNBLOCK_CLAUDE")).toBe(true);
  });
});
