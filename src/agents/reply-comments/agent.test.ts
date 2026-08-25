import { describe, expect, test } from "bun:test";
import { type CommentAudience, DEFAULT_COMMENTS } from "../../config.ts";
import type { PullRequest, ReviewThread, Snapshot } from "../../types.ts";
import { type DecideInput, decide } from "./decide.ts";
import { escalationEmail } from "./escalate.ts";
import { answerable, findOwedThreads } from "./probe.ts";
import { type CommentsFile, MAX_ATTEMPTS, recordSightings } from "./state.ts";
import { commentThreadTask } from "./task.ts";
import { readVerdict } from "./watcher.ts";

const NOW = 1_000_000_000;

const thread = (over: Partial<ReviewThread> = {}): ReviewThread => ({
  id: "T_1",
  path: "useAlerts.ts",
  line: 42,
  comments: [{ author: "colleague", at: "2026-08-24T10:00:00Z", body: "why is this memoised?" }],
  commentCount: 1,
  isOutdated: false,
  lastCommentBy: "colleague",
  lastCommentAt: "2026-08-24T10:00:00Z",
  lastCommentBody: "why is this memoised?",
  owed: "me",
  ...over,
});

const pr = (threads: ReviewThread[]): PullRequest =>
  ({
    number: 45367,
    title: "feat: credits",
    url: "https://github.com/o/r/pull/45367",
    branch: "08-10-feat",
    base: "main",
    author: "me",
    repo: "o/r",
    headRepo: "o/r",
    isDraft: false,
    unresolvedThreads: threads,
  }) as PullRequest;

const snap = (threads: ReviewThread[], over: Partial<Snapshot> = {}): Snapshot =>
  ({
    githubHealth: "ok",
    viewer: "me",
    pullRequests: [pr(threads)],
    ...over,
  }) as Snapshot;

describe("findOwedThreads", () => {
  test("a human question on my PR is a candidate", () => {
    const { candidates } = findOwedThreads(snap([thread()]), "humans");
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.threadId).toBe("T_1");
    // The key carries the last comment's time, so a reviewer speaking again is new work.
    expect(candidates[0]?.key).toBe("T_1@2026-08-24T10:00:00Z");
  });

  // Every PR link on this board goes to Graphite, where a stack is legible. This one
  // shipped pointing at GitHub and was caught on the live panel.
  test("links to Graphite when there is a Graphite url", () => {
    const g = snap([thread()]);
    (g.pullRequests[0] as { graphiteUrl?: string }).graphiteUrl = "https://app.graphite.com/x/1";
    expect(findOwedThreads(g, "humans").candidates[0]?.prUrl).toBe("https://app.graphite.com/x/1");
  });

  /**
   * Every refusal is reported, never dropped. A thread this agent will not look at is
   * still a thread somebody is waiting on, and a silent skip makes "nothing to answer"
   * and "would not answer" the same row.
   */
  test.each([
    ["the reviewer is owed, not me", thread({ owed: "reviewer" }), "reviewer"],
    ["no thread id to address", thread({ id: null }), "no thread id"],
    ["the code moved under it", thread({ isOutdated: true }), "outdated"],
    ["a review bot spoke last", thread({ lastCommentBy: "cursor" }), "review-bot"],
    ["the thread was truncated", thread({ commentCount: 30 }), "only 1 fetched"],
  ])("skips and says why: %s", (_name, t, expected) => {
    const { candidates, skipped } = findOwedThreads(snap([t]), "humans");
    expect(candidates).toHaveLength(0);
    expect(skipped[0]?.why).toContain(expected);
  });

  test("a long thread is a disagreement, not a question", () => {
    const long = thread({
      commentCount: 5,
      comments: Array.from({ length: 5 }, (_, i) => ({
        author: "colleague",
        at: `2026-08-24T1${i}:00:00Z`,
        body: "no",
      })),
    });
    expect(findOwedThreads(snap([long]), "humans").skipped[0]?.why).toContain("too long");
  });

  test("someone else's PR is never touched, whatever the thread says", () => {
    const theirs = { ...pr([thread()]), author: "colleague" } as PullRequest;
    const s = snap([], { pullRequests: [theirs] });
    expect(findOwedThreads(s, "humans").candidates).toHaveLength(0);
  });

  test("degraded GitHub data yields nothing at all", () => {
    const s = snap([thread()], { githubHealth: "degraded" as Snapshot["githubHealth"] });
    expect(findOwedThreads(s, "humans").candidates).toHaveLength(0);
  });
});

describe("answerable", () => {
  /**
   * The default, and the reason it is the default: a wrong sentence addressed to a
   * machine costs nothing, so Cursor's findings are where this agent earns trust
   * before it is ever pointed at a colleague.
   */
  test("review-bots answers Cursor and nobody else", () => {
    expect(answerable("cursor", "review-bots")).toBe(true);
    expect(answerable("colleague", "review-bots")).toBe(false);
  });

  test("humans is the mirror image", () => {
    expect(answerable("cursor", "humans")).toBe(false);
    expect(answerable("colleague", "humans")).toBe(true);
  });

  test("all means both", () => {
    expect(answerable("cursor", "all")).toBe(true);
    expect(answerable("colleague", "all")).toBe(true);
  });

  // Never, under any setting. One is a loop; the other is not asking anything.
  test.each<[string | null, CommentAudience]>([
    ["github-actions[bot]", "all"],
    ["graphite-app", "all"],
    ["dependabot[bot]", "all"],
    [null, "all"],
  ])("never answers %s", (login, audience) => {
    expect(answerable(login, audience)).toBe(false);
  });
});

// --- the ladder ----------------------------------------------------------

const state = (over: Partial<CommentsFile> = {}): CommentsFile => ({
  version: 1,
  records: {},
  actions: [],
  breaker: null,
  lastTickAt: null,
  ...over,
});

const candidate = () => findOwedThreads(snap([thread()]), "humans").candidates[0]!;
const confirmed = () => {
  const c = candidate();
  return recordSightings(recordSightings(state(), [c], NOW - 1000), [c], NOW);
};

const input = (over: Partial<DecideInput> = {}): DecideInput => ({
  now: NOW,
  capability: true,
  killSwitch: false,
  snapshotAge: 1_000,
  maxSnapshotAgeMs: 600_000,
  health: "ok",
  sessionsWorking: false,
  sinceStart: Number.POSITIVE_INFINITY,
  candidates: [candidate()],
  state: confirmed(),
  config: { ...DEFAULT_COMMENTS, dryRun: false },
  ...over,
});

describe("decide", () => {
  test("acts on a confirmed thread when every gate is clear", () => {
    expect(decide(input()).act).toBe(true);
  });

  test.each([
    ["capability", { capability: false }, "not granted"],
    ["kill switch", { killSwitch: true }, "paused"],
    ["stale snapshot", { snapshotAge: 10_000_000 }, "stale"],
    ["degraded github", { health: "degraded" as Snapshot["githubHealth"] }, "degraded"],
    ["a live session", { sessionsWorking: true }, "mid-turn"],
    ["settling", { sinceStart: 1_000 }, "settling"],
  ])("refuses on %s", (_n, over, expected) => {
    const d = decide(input(over as Partial<DecideInput>));
    expect(d.act).toBe(false);
    expect(!d.act && d.why).toContain(expected);
  });

  /** You may be typing the answer right now. Costs one interval, removes the race. */
  test("waits for a second sighting", () => {
    const c = candidate();
    const d = decide(input({ state: recordSightings(state(), [c], NOW) }));
    expect(!d.act && d.why).toContain("in case you answer it");
  });

  /**
   * The failure that would be most visible and least forgivable: two replies to one
   * question. The key includes the last comment's timestamp, so answering is
   * permanent for that state of the thread.
   */
  test("never answers the same thread state twice", () => {
    const c = candidate();
    const s = confirmed();
    s.records[c.key]!.lastOutcome = "replied";
    const d = decide(input({ state: s }));
    expect(!d.act && d.why).toContain("already answered");
  });

  test("stops after the attempt budget", () => {
    const c = candidate();
    const s = confirmed();
    s.records[c.key]!.attempts = MAX_ATTEMPTS;
    expect(decide(input({ state: s })).act).toBe(false);
  });

  test("honours the hourly ceiling", () => {
    const s = confirmed();
    s.actions = Array.from({ length: DEFAULT_COMMENTS.maxActionsPerHour }, () => NOW - 1000);
    const d = decide(input({ state: s }));
    expect(!d.act && d.why).toContain("this hour");
  });
});

// --- what it says --------------------------------------------------------

describe("the task text", () => {
  const facts = {
    pr: 45367,
    prTitle: "feat: credits",
    path: "useAlerts.ts",
    line: 42,
    comments: [{ author: "colleague", at: "t", body: "why memoised?" }],
    escalateTo: "someone@example.com",
  };

  test("tells it that handing the thread back is the successful outcome", () => {
    expect(commentThreadTask(facts)).toContain("SUCCESSFUL outcome");
  });

  test("tells it that it cannot post, because it cannot", () => {
    expect(commentThreadTask(facts)).toContain("cannot post anything");
  });

  /**
   * An agent that believes it can hand a thread to a human when nothing is listening
   * will hand over threads that then sit unread — so it is told the truth either way.
   */
  test("says so when escalation reaches nobody", () => {
    expect(commentThreadTask({ ...facts, escalateTo: null })).toContain("not configured to reach anyone");
  });

  /**
   * The one thing it must never say to Cursor. It cannot change code, so "fixed in the
   * latest commit" would be a lie posted publicly on a PR — and a plausible-sounding
   * one, because that is exactly what a human would write there.
   */
  test("a review-bot thread is forbidden from claiming a fix", () => {
    const t = commentThreadTask({ ...facts, fromReviewBot: true });
    expect(t).toContain("Never claim something has been fixed");
    expect(t).toContain("automated reviewer");
  });

  test("a review-bot thread is told a right finding is not its to close", () => {
    expect(commentThreadTask({ ...facts, fromReviewBot: true })).toContain("might be RIGHT");
  });

  // The resolve caution is about a person's view of their own review. It does not
  // apply to a bot, and leaving it in would argue against closing false positives —
  // the entire job in this mode.
  test("the human resolve caution is not shown to a review-bot thread", () => {
    expect(commentThreadTask({ ...facts, fromReviewBot: true })).not.toContain("looks like agreement");
    expect(commentThreadTask(facts)).toContain("looks like agreement");
  });

  test("carries the whole conversation, not just the last line", () => {
    const two = commentThreadTask({
      ...facts,
      comments: [
        { author: "colleague", at: "t1", body: "first point" },
        { author: "me", at: "t2", body: "second point" },
      ],
    });
    expect(two).toContain("first point");
    expect(two).toContain("second point");
  });
});

describe("readVerdict", () => {
  test("accepts the shape it asked for", () => {
    expect(readVerdict({ verdict: "answer", reply: "because x", resolve: true, reason: "r" })).toEqual({
      verdict: "answer",
      reply: "because x",
      resolve: true,
      reason: "r",
    });
  });

  /** Anything unrecognisable becomes an escalation upstream, never a silent skip. */
  test.each([[null], [{}], [{ verdict: "maybe", reason: "r" }], [{ verdict: "answer" }], ["prose"]])(
    "rejects %p",
    (raw) => {
      expect(readVerdict(raw)).toBeNull();
    },
  );

  test("resolve defaults to false rather than to truthy nonsense", () => {
    expect(readVerdict({ verdict: "answer", reply: "x", resolve: "yes", reason: "r" })?.resolve).toBe(false);
  });
});

describe("escalationEmail", () => {
  const e = {
    pr: 45367,
    prTitle: "feat: credits",
    prUrl: "https://github.com/o/r/pull/45367",
    path: "useAlerts.ts",
    line: 42,
    reviewer: "colleague",
    comment: "why is this memoised?",
    reason: "needs a product decision",
  };

  test("says where, who, what and why in the subject and body", () => {
    const { subject, body } = escalationEmail(e);
    expect(subject).toContain("#45367");
    expect(subject).toContain("useAlerts.ts:42");
    expect(body).toContain("why is this memoised?");
    expect(body).toContain("needs a product decision");
    expect(body).toContain("colleague");
  });

  /** The whole point of the escalation: it must be obvious nothing was said for you. */
  test("states plainly that nothing was posted", () => {
    expect(escalationEmail(e).body).toContain("Nothing has been posted");
  });
});
