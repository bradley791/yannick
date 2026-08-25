import { describe, expect, test } from "bun:test";
import { collapseRepeats, deriveAttention } from "./cta/rules.ts";
import { applyNarration } from "./cta/narrate.ts";
import type { Attention } from "./cta/types.ts";
import type { Checkout, ClaudeSession, PullRequest, ReviewThread, Snapshot } from "./types.ts";
import type { Stream } from "./join.ts";

/**
 * The headline is the instruction and the subtitle is identity.
 *
 * The narrator used to write "Fix Bugbot 409 finding on #1001" — a gloss of one
 * comment, in the one place that has to stay uniform. The instruction is now
 * fixed by the rules layer and the PR's real title sits underneath it.
 */
const TITLE = "fix(app): honor the attribute on write and read";

const thread = (path: string): ReviewThread => ({
  id: `T_${path}`,
  path,
  line: 10,
  comments: [{ author: "cursor", at: "2026-08-11T10:00:00Z", body: "409 on write" }],
  commentCount: 1,
  isOutdated: false,
  lastCommentBy: "cursor",
  lastCommentAt: "2026-08-11T10:00:00Z",
  lastCommentBody: "409 on write",
  owed: "me",
});

const pullRequest = (over: Partial<PullRequest> = {}): PullRequest => ({
  number: 1012,
  title: TITLE,
  url: "https://github.com/o/r/pull/1012",
  graphiteUrl: "https://app.graphite.com/github/pr/o/r/1012",
  headRepo: "o/r",
  repo: "o/r",
  branch: "dev/abc-1137-the feature-externalid",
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
  updatedAt: "2026-08-11T10:00:00Z",
  unresolvedThreads: [thread("apps/backend/src/the feature/service.ts")],
  lastCommentBy: "cursor",
  role: "mine",
  ...over,
});

const snap = (prs: PullRequest[]): Snapshot => ({
  collectedAt: Date.parse("2026-08-11T12:00:00Z"),
  sessions: [],
  checkouts: [],
  portBlocks: [],
  spores: [],
  sporeStatus: "unavailable",
  sporeUnreadable: [],
  pullRequests: prs,
  graphite: [],
  issues: [],
  referencedIssues: [],
  linkedPrStates: {},
  requiredChecks: [],
  githubHealth: "ok",
  orcaReachable: true,
  viewer: "me",
  linearUser: "bradley",
  errors: [],
});

describe("a review-thread row says the same thing every time", () => {
  test("the headline is the instruction, not a summary of one comment", () => {
    const item = deriveAttention(snap([pullRequest()]), []).find((i) => i.verb === "WRITE_CODE");
    expect(item?.headline).toBe("Resolve comments on #1012");
  });

  test("the PR's own title rides underneath it", () => {
    const item = deriveAttention(snap([pullRequest()]), []).find((i) => i.verb === "WRITE_CODE");
    expect(item?.subtitle).toBe(TITLE);
  });

  test("the narrator may reword the steps but never that headline", () => {
    const item = deriveAttention(snap([pullRequest()]), []).find((i) => i.verb === "WRITE_CODE")!;
    const narrated = applyNarration(item, {
      headline: "Fix Bugbot 409 finding on #1001",
      detail: "Bugbot flagged a 409 on write.",
      suggestedSteps: ["Guard the externalId write path in service.ts"],
    });

    expect(narrated.headline).toBe("Resolve comments on #1012");
    expect(narrated.suggestedSteps).toEqual([
      "Guard the externalId write path in service.ts",
    ]);
    expect(narrated.detail).toBe("Bugbot flagged a 409 on write.");
    expect(narrated.narrated).toBe(true);
  });

  test("verbs whose headline is not fixed are still narrated", () => {
    const draft = pullRequest({ isDraft: true, unresolvedThreads: [] });
    const item = deriveAttention(snap([draft]), []).find((i) => i.verb === "FINISH_DRAFT")!;
    const narrated = applyNarration(item, { headline: "Publish #1014 when the parent lands" });
    expect(narrated.headline).toBe("Publish #1014 when the parent lands");
  });
});

describe("a review row names the person waiting", () => {
  const toReview = pullRequest({
    number: 1014,
    title: "feat(app): stamp provider_cost_usd and tier-price computeCost",
    author: "author-a",
    role: "toReview",
    branch: "dev/metering-cost",
    unresolvedThreads: [],
  });

  test("the templated headline ends with the author", () => {
    const item = deriveAttention(snap([toReview]), []).find((i) => i.verb === "REVIEW_PR");
    expect(item?.headline).toBe("Review #1014 (author-a)");
    expect(item?.author).toBe("author-a");
  });

  test("a narrated headline keeps the author the narrator dropped", () => {
    const item = deriveAttention(snap([toReview]), []).find((i) => i.verb === "REVIEW_PR")!;
    const narrated = applyNarration(item, { headline: "Review #1014 provider cost metering" });
    expect(narrated.headline).toBe("Review #1014 provider cost metering (author-a)");
  });

  test("a headline that already names them is left alone", () => {
    const item = deriveAttention(snap([toReview]), []).find((i) => i.verb === "REVIEW_PR")!;
    const narrated = applyNarration(item, { headline: "Review author-a's cost metering" });
    expect(narrated.headline).toBe("Review author-a's cost metering");
  });

  test("your own rows never carry an author", () => {
    const items = deriveAttention(snap([pullRequest(), toReview]), []);
    const mine = items.find((i) => i.verb === "WRITE_CODE");
    expect(mine?.author).toBeUndefined();
    expect(mine?.headline).toBe("Resolve comments on #1012");
  });

  test("a grouped review stack says whose, without two parentheticals", () => {
    const second = pullRequest({
      number: 1015,
      author: "author-a",
      role: "toReview",
      branch: "dev/metering-cost-2",
      base: "dev/metering-cost",
      unresolvedThreads: [],
    });
    const item = deriveAttention(snap([toReview, second]), []).find(
      (i) => i.verb === "REVIEW_PR",
    );

    expect(item?.headline).toBe("Review author-a's stack (2 PRs)");
    expect(item?.headline).not.toContain("(author-a)");
  });
});

describe("a row says when something is working on it", () => {
  const BRANCH = "dev/abc-1137-the feature-externalid";
  const mine = pullRequest({ branch: BRANCH });

  const checkout = (over: Partial<Checkout> = {}): Checkout => ({
    path: "~/source/repo-purple",
    name: "repo-purple",
    orca: null,
    gitKnown: true,
    branch: BRANCH,
    dirtyCount: 0,
    untrackedCount: 0,
    dirtyFiles: [],
    unpushed: 0,
    repo: "o/r",
    headSha: "abc",
    ...over,
  });
  const session = (over: Partial<ClaudeSession> = {}): ClaudeSession => ({
    pid: 1, alive: true, sessionId: "s", cwd: "~/source/repo-purple",
    status: "busy", name: null, statusUpdatedAt: null, lastActivityAt: 1_700_000,
    title: null, awaySummary: null, permissionMode: "default", planFile: null,
    gitBranch: BRANCH, prNumbers: [], lastAssistantText: null, midTurn: false,
    todos: [], ...over,
  });
  const stream = (over: Partial<Stream> = {}): Stream => ({
    checkout: checkout(), session: session(), otherSessions: [], ticket: "ABC-1137",
    pr: mine, stack: null, ...over,
  });

  const commentRow = (streams: Stream[]) =>
    deriveAttention(snap([mine]), streams).find((i) => i.pr === 1012 && i.verb === "WRITE_CODE");

  test("a busy session on the branch marks the row, and names where", () => {
    const row = commentRow([stream()]);
    expect(row?.working).toEqual({ checkout: "repo-purple", lastActivityAt: 1_700_000 });
  });

  test("so does a session mid-turn between statuses", () => {
    const row = commentRow([stream({ session: session({ status: "idle", midTurn: true }) })]);
    expect(row?.working?.checkout).toBe("repo-purple");
  });

  test("a waiting session is not progress — it is blocked on you", () => {
    // It gets its own UNBLOCK_CLAUDE row; a spinner here would say the opposite.
    expect(commentRow([stream({ session: session({ status: "waiting" }) })])?.working).toBeUndefined();
    expect(commentRow([stream({ session: session({ status: "idle" }) })])?.working).toBeUndefined();
    expect(commentRow([stream({ session: null })])?.working).toBeUndefined();
  });

  test("a permission prompt is mid-turn but is NOT working", () => {
    // The bug the live board caught: a pending prompt leaves the transcript's last
    // row a tool_use with no result, so `midTurn` is true while the session is in
    // fact stopped, waiting for a human. `busy || midTurn` spun on that row.
    const prompt = session({ status: "waiting", midTurn: true });
    expect(commentRow([stream({ session: prompt })])?.working).toBeUndefined();
  });

  test("neither a shell nor an unknown status claims progress", () => {
    expect(commentRow([stream({ session: session({ status: "shell", midTurn: true }) })])?.working)
      .toBeUndefined();
    expect(commentRow([stream({ session: session({ status: "unknown", midTurn: true }) })])?.working)
      .toBeUndefined();
  });

  test("a session busy on another branch does not mark this row", () => {
    // `pr: null` because that is the invariant `buildStreams` holds: a stream
    // carries a PR only when its checkout is actually on that PR's branch.
    const elsewhere = stream({
      checkout: checkout({
        path: "~/source/repo-red",
        name: "repo-red",
        branch: "other",
      }),
      pr: null,
    });
    expect(commentRow([elsewhere])?.working).toBeUndefined();
  });

  test("rows with no branch of their own are untouched", () => {
    const items = deriveAttention(snap([mine]), [stream()]);
    expect(items.filter((i) => !i.branch && !i.checkoutPath).every((i) => !i.working)).toBe(true);
  });
});

describe("subtitles follow the PR, not the row", () => {
  test("every row that names a PR carries that PR's own title", () => {
    // Two PRs, so the rows stay separate and each has to find its own title.
    const other = pullRequest({
      number: 1013,
      title: "feat(app): alert bulk actions",
      branch: "dev/abc-1125-alerts",
    });
    const items = deriveAttention(snap([pullRequest(), other]), []);
    const byPr = new Map(items.filter((i) => i.pr).map((i) => [i.pr, i.subtitle]));

    expect(byPr.get(1012)).toBe(TITLE);
    expect(byPr.get(1013)).toBe("feat(app): alert bulk actions");
  });

  test("a row with no PR has no subtitle to give", () => {
    const items = deriveAttention(snap([pullRequest()]), []);
    expect(items.filter((i) => !i.pr).every((i) => i.subtitle === undefined)).toBe(true);
  });

  test("a stacked group drops it — one title would misdescribe several PRs", () => {
    const base: Attention = {
      id: "merge-a",
      verb: "MERGE",
      urgency: "soon",
      headline: "Merge #1012 — it is ready",
      subtitle: TITLE,
      detail: "d",
      suggestedSteps: [],
      artifact: { kind: "pr", ref: "https://app.graphite.com/github/pr/o/r/1012" },
      rank: 5,
      score: 92,
      factors: [],
      pr: 1012,
      facts: {},
      narrated: false,
    };
    const prs = [
      pullRequest({ number: 1012, base: "main" }),
      pullRequest({ number: 1013, branch: "b2", base: "dev/abc-1137-the feature-externalid" }),
    ];
    const out = collapseRepeats([base, { ...base, id: "merge-b", pr: 1013 }], prs);

    expect(out).toHaveLength(1);
    expect(out[0]!.subtitle).toBeUndefined();
  });
});
