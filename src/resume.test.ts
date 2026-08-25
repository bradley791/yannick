import { describe, expect, test } from "bun:test";
import { actionablePrNumbers, deriveAttention } from "./cta/rules.ts";
import { buildStreams } from "./join.ts";
import type { Checkout, ClaudeSession, LinearIssue, PullRequest, Snapshot } from "./types.ts";

/**
 * An idle session's recap is context, not an errand.
 *
 * Two of four rows on the board were built from one: "Pick up where
 * ask-rogo-orca left off" (a terminal left open on a finished conversation) and
 * "Resume ENT-608: watch CI, then PR 3" (the session's own account of work whose
 * next step was CI finishing). An `away_summary` says what happened, not what is
 * owed — so a row built from one reads as a task while asking for nothing.
 *
 * Before this, the rule tried to silence only the demonstrably-finished ones:
 * "Resume ABC-1125: chase 1002/1003 review" outlived the ticket being marked
 * Done, both PRs merging and the branch being pushed, because a recap lives as
 * long as its session does. Positive evidence of doneness was the wrong cut — the
 * open-ticket recap above is noise too.
 *
 * So RESUME_CLAUDE is a passenger now: it folds into a PR row on its branch, and
 * `dropUnfoldedRecaps` deletes it when there is nothing to fold into. The session
 * is still in Streams, with its status and its checkout's dirty count.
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
  spores: [],
  sporeStatus: "unavailable",
  sporeUnreadable: [],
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

const rows = (s: Snapshot) => deriveAttention(s, buildStreams(s));
const resumeRows = (s: Snapshot) => rows(s).filter((i) => i.verb === "RESUME_CLAUDE");

/** The branch's PR, with nothing owed on it: reviewers have it, CI is green. */
const quietPr: PullRequest = {
  number: 1016,
  title: "fix(app): echo the feature attributes we already store",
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
};

/** Open ticket, recap on the session: the case the old rule kept. */
const inProgress = (over: Partial<Snapshot> = {}) =>
  snap({ referencedIssues: [issue({ state: "In Review", stateType: "started" })], ...over });

describe("a recap is never a row of its own", () => {
  test("the ask-rogo-orca row: an idle session with a recap and no PR", () => {
    expect(resumeRows(inProgress())).toHaveLength(0);
    expect(rows(inProgress()).filter((i) => i.checkoutPath === ORANGE)).toHaveLength(0);
  });

  test("nor with a PR that is merely awaiting review — the ENT-608 row", () => {
    // "PRs are pushed and reviewed; next is to watch CI." Nothing here is a move,
    // and the PR belongs in Blocked, which is what awaiting review means.
    const s = inProgress({ pullRequests: [quietPr] });
    expect(resumeRows(s)).toHaveLength(0);
    expect(actionablePrNumbers(rows(s)).has(1016)).toBe(false);
  });

  test("outstanding todos are not a row either", () => {
    const s = inProgress({
      sessions: [session({ todos: [{ id: "1", subject: "write PR 3", status: "pending" }] })],
    });
    expect(resumeRows(s)).toHaveLength(0);
  });

  test("a Done ticket, a clean branch, a degraded GitHub — all the same silence", () => {
    // The old rule needed positive evidence of doneness to say nothing. It no
    // longer has to prove anything, so none of these inputs matter.
    expect(resumeRows(snap())).toHaveLength(0);
    expect(resumeRows(snap({ githubHealth: "failed" }))).toHaveLength(0);
  });

  test("and uncommitted work is not hidden by that — it is in Streams", () => {
    // The row was never what kept it visible: Streams shows the dirty count for
    // every checkout, whether or not anything is queued against it.
    const dirty = inProgress({ checkouts: [checkout({ dirtyCount: 4, dirtyFiles: ["a.ts"] })] });
    expect(resumeRows(dirty)).toHaveLength(0);
    expect(buildStreams(dirty)[0]!.checkout.dirtyCount).toBe(4);
  });
});

describe("but it rides along on a row that is really owed", () => {
  const owedPr: PullRequest = {
    ...quietPr,
    unresolvedThreads: [
      {
        id: "T_service",
        path: "service.ts",
        line: 42,
        comments: [
          { author: "reviewer-a", at: "2026-08-11T10:00:00Z", body: "is the feature+json safe here?" },
        ],
        commentCount: 1,
        isOutdated: false,
        lastCommentBy: "reviewer-a",
        lastCommentAt: "2026-08-11T10:00:00Z",
        lastCommentBody: "is the feature+json safe here?",
        owed: "me" as const,
      },
    ],
  };

  test("the blocker leads, the recap is context, the PR titles the row", () => {
    const s = inProgress({ pullRequests: [owedPr] });
    const items = rows(s);
    const row = items.find((i) => i.facts.mergedStream);

    // One row, not two: the session does not stand beside its own PR's blocker.
    expect(resumeRows(s)).toHaveLength(0);
    expect(row?.verb).toBe("WRITE_CODE");
    expect(row?.pr).toBe(1016);
    expect(row?.detail).toContain("reviewer-a commented last");
    expect(row?.detail).toContain("Resolved all three review comments");
    expect(row?.subtitle).toContain("echo the feature attributes");
  });

  test("a recap never leads, even when it outscores the blocker", () => {
    // RESUME_CLAUDE (72) beats FIX_CI (65), and the ENT-608 row is exactly this
    // shape — a merged row headlined "pick up where the checkout left off" would
    // bury the broken check it is carrying.
    const red = { ...quietPr, ci: "FAILURE" as const, requiredFailures: ["TypeScript CI"] };
    const s = inProgress({ pullRequests: [red] });
    const row = rows(s).find((i) => i.facts.mergedStream);

    expect(row?.verb).toBe("FIX_CI");
    expect(row?.headline).toContain("#1016");
    expect(row?.detail).toContain("Resolved all three review comments");
  });
});

describe("the session verbs that are moves keep their rows", () => {
  test("a waiting session is asking a question, closed ticket or not", () => {
    const waiting = snap({ sessions: [session({ status: "waiting" })] });
    const items = rows(waiting);
    expect(items.some((i) => i.verb === "UNBLOCK_CLAUDE")).toBe(true);
  });

  test("and it still names the PR its checkout is on", () => {
    // The 45696 bug: a session row with no way to open the PR it is about, while
    // that PR sat in Blocked as "awaiting review".
    const s = inProgress({ pullRequests: [quietPr], sessions: [session({ status: "waiting" })] });
    const row = rows(s).find((i) => i.verb === "UNBLOCK_CLAUDE");
    expect(row?.pr).toBe(1016);
    expect(row?.subtitle).toBe("fix(app): echo the feature attributes we already store");
    expect(actionablePrNumbers(rows(s)).has(1016)).toBe(true);
  });
});
