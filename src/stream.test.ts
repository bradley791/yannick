import { describe, expect, test } from "bun:test";
import {
  actionablePrNumbers,
  collapsePrWork,
  collapseRepeats,
  collapseStreamWork,
} from "./cta/rules.ts";
import type { Attention, CtaVerb } from "./cta/types.ts";
import type { Checkout, ClaudeSession, PullRequest } from "./types.ts";
import type { Stream } from "./join.ts";

/**
 * The real duplicate this collapses, as observed on the board: one checkout, one
 * branch, one PR, and a session that had already started the same review.
 */
const BRANCH = "dev/abc-572-enforce-org-model-blocks";
const BLUE = "~/source/repo-blue";

const checkout = (path: string, branch: string | null): Checkout => ({
  path,
  name: path.split("/").pop()!,
  orca: null,
  gitKnown: true,
  branch,
  dirtyCount: 10,
  untrackedCount: 0,
  dirtyFiles: ["apps/frontend/src/common/hooks/user/useDefaultAgentModel.ts"],
  unpushed: 0,
  repo: "owner/<repo>",
  headSha: "abc",
});

const session = (gitBranch: string | null): ClaudeSession => ({
  pid: 1,
  alive: true,
  sessionId: "s-1",
  cwd: BLUE,
  status: "idle",
  name: null,
  statusUpdatedAt: null,
  lastActivityAt: 1,
  title: "Checkout branch for PR 1007",
  awaySummary:
    "You're reviewing PR #1007; I've implemented the entitlement guard fix, all uncommitted.",
  permissionMode: "default",
  planFile: null,
  gitBranch,
  prNumbers: [],
  lastAssistantText: null,
  midTurn: false,
  todos: [],
});

const pullRequest = (number: number, branch: string): PullRequest => ({
  number,
  title: `t${number}`,
  url: `https://github.com/o/r/pull/${number}`,
  graphiteUrl: `https://app.graphite.com/github/pr/o/r/${number}`,
  headRepo: "o/r",
  repo: "o/r",
  branch,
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
  updatedAt: "2026-08-10T00:00:00Z",
  unresolvedThreads: [],
  lastCommentBy: null,
  role: "mine",
});

const stream = (over: Partial<Stream> = {}): Stream => ({
  checkout: checkout(BLUE, BRANCH),
  session: session(BRANCH),
  otherSessions: [],
  ticket: "ABC-572",
  pr: pullRequest(1007, BRANCH),
  stack: null,
  ...over,
});

/** The WRITE_CODE row: a Bugbot thread on #1007 owed a reply. */
const prCard = (over: Partial<Attention> = {}): Attention => ({
  id: "write-code-sysvf6",
  verb: "WRITE_CODE",
  urgency: "now",
  headline: "Review comments on #1007",
  detail: "cursor commented last on useDefaultAgentModel.ts and is waiting.",
  suggestedSteps: [
    "Address the comment in useDefaultAgentModel.ts",
    "Continue in repo-blue — it is already on this branch",
    "Reply in the thread and resolve it",
  ],
  artifact: { kind: "thread", ref: "https://app.graphite.com/github/pr/o/r/1007" },
  rank: 7,
  score: 130,
  factors: [{ name: "verb", points: 85, note: "write code" }],
  checkoutPath: BLUE,
  ticket: "ABC-572",
  pr: 1007,
  branch: BRANCH,
  facts: { pr: 1007, threads: [{ path: "useDefaultAgentModel.ts" }] },
  narrated: false,
  ...over,
});

/** The RESUME_CLAUDE row: the same work, mid-flight in the same checkout. */
const sessionCard = (over: Partial<Attention> = {}): Attention => ({
  id: "resume-claude-1ck7wzi",
  verb: "RESUME_CLAUDE",
  urgency: "soon",
  headline: "Pick up where repo-blue left off",
  detail: "You're reviewing PR #1007; I've implemented the entitlement guard fix.",
  suggestedSteps: ["Continue in repo-blue"],
  artifact: { kind: "session", ref: "s-1" },
  rank: 6,
  score: 117,
  factors: [{ name: "verb", points: 72, note: "resume claude" }],
  checkoutPath: BLUE,
  ticket: "ABC-572",
  facts: { sessionId: "s-1", awaySummary: "…" },
  narrated: false,
  ...over,
});

describe("collapseStreamWork folds a session into its PR card", () => {
  test("the two reported rows become one", () => {
    const out = collapseStreamWork([prCard(), sessionCard()], [stream()]);

    expect(out).toHaveLength(1);
    // The blocker outscores the session, so its imperative is what survives.
    expect(out[0]!.verb).toBe("WRITE_CODE");
    expect(out[0]!.headline).toBe("Review comments on #1007");
    expect(out[0]!.pr).toBe(1007);
    expect(out[0]!.ticket).toBe("ABC-572");
    expect(out[0]!.checkoutPath).toBe(BLUE);
  });

  test("the session's recap survives on the merged row", () => {
    const out = collapseStreamWork([prCard(), sessionCard()], [stream()]);

    expect(out[0]!.detail).toContain("cursor commented last");
    expect(out[0]!.detail).toContain("entitlement guard fix");
    expect(out[0]!.detail).toContain("repo-blue");
    // And the facts of both halves stay available to `why` and the narrator.
    const members = out[0]!.facts.members as { verb: CtaVerb }[];
    expect(members.map((m) => m.verb)).toEqual(["WRITE_CODE", "RESUME_CLAUDE"]);
  });

  test("steps keep both moves and drop the near-duplicate", () => {
    const steps = collapseStreamWork([prCard(), sessionCard()], [stream()])[0]!.suggestedSteps;

    expect(steps).toHaveLength(3);
    // "Continue in repo-blue" is already said by the PR card's own step.
    expect(steps.filter((s) => s.startsWith("Continue in repo-blue"))).toHaveLength(1);
    expect(steps).toContain("Reply in the thread and resolve it");
  });

  test("the merged row is still an actionable PR, so Blocked stays disjoint", () => {
    const out = collapseStreamWork([prCard(), sessionCard()], [stream()]);
    expect(actionablePrNumbers(out).has(1007)).toBe(true);
  });

  test("the id is stable, order-independent, and not either half's", () => {
    const a = collapseStreamWork([prCard(), sessionCard()], [stream()])[0]!;
    const b = collapseStreamWork([sessionCard(), prCard()], [stream()])[0]!;

    expect(a.id).toBe(b.id);
    expect(a.id).toContain("write-code-stream-");
    expect(a.id).not.toBe(prCard().id);
    expect(a.id).not.toBe(sessionCard().id);
  });

  test("a changed fact on either half changes the merged id", () => {
    const base = collapseStreamWork([prCard(), sessionCard()], [stream()])[0]!;
    const newSession = collapseStreamWork(
      [prCard(), sessionCard({ id: "resume-claude-other" })],
      [stream()],
    )[0]!;
    expect(newSession.id).not.toBe(base.id);
  });
});

describe("collapseStreamWork keeps the base's verb honest", () => {
  test("a session blocked on a prompt outranks the thread and leads the row", () => {
    const unblock = sessionCard({
      id: "unblock-claude-x",
      verb: "UNBLOCK_CLAUDE",
      urgency: "now",
      headline: "Unblock the session in repo-blue",
      detail: "It is waiting on you — a permission prompt or a question.",
      suggestedSteps: ["Switch to repo-blue and answer it"],
      score: 140,
      factors: [{ name: "verb", points: 95, note: "unblock claude" }],
    });
    const out = collapseStreamWork([prCard(), unblock], [stream()]);

    expect(out).toHaveLength(1);
    expect(out[0]!.verb).toBe("UNBLOCK_CLAUDE");
    expect(out[0]!.headline).toBe("Unblock the session in repo-blue");
    // The PR is still reachable: the button points at a session, so it gets a chip.
    expect(out[0]!.links).toEqual([
      { label: "#1007", url: "https://app.graphite.com/github/pr/o/r/1007" },
    ]);
    expect(out[0]!.pr).toBe(1007);
    expect(actionablePrNumbers(out).has(1007)).toBe(true);
  });

  test("the merged row takes the more urgent of the two urgencies", () => {
    const out = collapseStreamWork([prCard(), sessionCard()], [stream()]);
    expect(out[0]!.urgency).toBe("now");
  });
});

describe("collapseStreamWork refuses to merge what it cannot prove", () => {
  test("a session on another branch is other work — the transcript can lag", () => {
    const stale = [stream({ session: session("dev/abc-999-something-else") })];
    expect(collapseStreamWork([prCard(), sessionCard()], stale)).toHaveLength(2);
  });

  test("a session in a checkout with no PR stays its own row", () => {
    const noPr = [stream({ pr: null })];
    expect(collapseStreamWork([prCard(), sessionCard()], noPr)).toHaveLength(2);
  });

  test("a PR with no local checkout never absorbs a session", () => {
    const detached = prCard({ id: "write-code-detached", checkoutPath: undefined });
    expect(collapseStreamWork([detached, sessionCard()], [stream()])).toHaveLength(2);
  });

  test("disagreeing tickets mean the join is confused, so two rows stand", () => {
    const out = collapseStreamWork([prCard(), sessionCard({ ticket: "ABC-999" })], [stream()]);
    expect(out).toHaveLength(2);
  });

  test("two different moves on one PR stay two rows — the session joins the best", () => {
    const ci = prCard({
      id: "fix-ci-x",
      verb: "FIX_CI",
      urgency: "soon",
      headline: "Required check failing on #1007",
      detail: "build is required to merge #1007 and currently failing.",
      suggestedSteps: ["Open build on #1007"],
      score: 110,
      factors: [{ name: "verb", points: 65, note: "fix ci" }],
    });
    const out = collapseStreamWork([prCard(), ci, sessionCard()], [stream()]);

    expect(out).toHaveLength(2);
    expect(out.map((i) => i.verb)).toEqual(["WRITE_CODE", "FIX_CI"]);
    // Only the higher-scoring card carries the session.
    expect(out[0]!.facts.mergedStream).toBe(BLUE);
    expect(out[1]!.facts.mergedStream).toBeUndefined();
  });

  test("a recap never leads the merged row, whatever it outscores", () => {
    // RESUME_CLAUDE (72) beats FIX_CI (65) on score, but a recap is a passenger
    // by construction — `dropUnfoldedRecaps` deletes any that stands alone — so
    // a row led by one would headline "pick up where repo-blue left off" over a
    // PR whose required check is red.
    const ci = prCard({
      id: "fix-ci-x",
      verb: "FIX_CI",
      urgency: "soon",
      headline: "Required check failing on #1007",
      detail: "build is required to merge #1007 and currently failing.",
      suggestedSteps: ["Open build on #1007"],
      score: 110,
      factors: [{ name: "verb", points: 65, note: "fix ci" }],
    });
    const out = collapseStreamWork([ci, sessionCard({ score: 117 })], [stream()]);

    expect(out).toHaveLength(1);
    expect(out[0]!.verb).toBe("FIX_CI");
    expect(out[0]!.headline).toBe("Required check failing on #1007");
    // The recap is still on the row, as context.
    expect(out[0]!.detail).toContain("entitlement guard fix");
  });

  test("rows in other checkouts are untouched", () => {
    const elsewhere = prCard({
      id: "write-code-other",
      checkoutPath: "~/source/repo-red",
      branch: "dev/abc-1131-x",
      pr: 1004,
    });
    const out = collapseStreamWork([prCard(), sessionCard(), elsewhere], [stream()]);
    expect(out).toHaveLength(2);
    expect(out[1]!.id).toBe("write-code-other");
  });

  test("no eligible checkout leaves the list exactly as it was", () => {
    const items = [prCard(), sessionCard()];
    expect(collapseStreamWork(items, [])).toEqual(items);
  });
});

/** The conflict row that sat beside the comments row on the same PR. */
const conflictCard = (over: Partial<Attention> = {}): Attention => ({
  ...prCard(),
  id: "resolve-conflict-abc",
  verb: "RESOLVE_CONFLICT",
  urgency: "now",
  headline: "Resolve conflicts on #1007",
  detail: "#1007 conflicts with main and cannot merge until that is resolved.",
  suggestedSteps: ["In repo-blue, run gt sync then gt restack", "Resolve and resubmit"],
  artifact: { kind: "pr", ref: "https://app.graphite.com/github/pr/o/r/1007" },
  rank: 6,
  score: 105,
  factors: [{ name: "verb", points: 70, note: "resolve conflict" }],
  blockers: ["RESOLVE_CONFLICT"],
  ...over,
});

describe("collapsePrWork makes one PR one row", () => {
  const withBlockers = (i: Attention): Attention => ({ ...i, blockers: [i.verb] });

  test("comments and conflicts on #1007 become one row", () => {
    const out = collapsePrWork([withBlockers(prCard()), conflictCard()]);

    expect(out).toHaveLength(1);
    // The headline names every blocker: hiding one is the failure mode here.
    expect(out[0]!.headline).toBe("Get #1007 mergeable: conflicts, comments");
    expect(out[0]!.blockers).toEqual(["RESOLVE_CONFLICT", "WRITE_CODE"]);
    expect(out[0]!.pr).toBe(1007);
    // Rank and verb come from the highest-scoring half.
    expect(out[0]!.verb).toBe("WRITE_CODE");
    expect(out[0]!.rank).toBe(7);
    expect(out[0]!.urgency).toBe("now");
  });

  test("the steps are the working order — conflicts before comments", () => {
    const steps = collapsePrWork([withBlockers(prCard()), conflictCard()])[0]!.suggestedSteps;
    expect(steps[0]).toBe("In repo-blue, run gt sync then gt restack");
    expect(steps[1]).toBe("Address the comment in useDefaultAgentModel.ts");
  });

  test("both halves' facts survive for `why`", () => {
    const out = collapsePrWork([withBlockers(prCard()), conflictCard()]);
    expect(out[0]!.facts.mergedPr).toBe(1007);
    const members = out[0]!.facts.members as { verb: string }[];
    expect(members.map((m) => m.verb)).toEqual(["RESOLVE_CONFLICT", "WRITE_CODE"]);
  });

  test("blockers on different PRs stay different rows", () => {
    const other = conflictCard({ id: "resolve-conflict-other", pr: 1013, branch: "b2" });
    expect(collapsePrWork([withBlockers(prCard()), other])).toHaveLength(2);
  });

  test("a lone blocker is left exactly as it was", () => {
    const only = withBlockers(prCard());
    expect(collapsePrWork([only])[0]).toBe(only);
  });

  test("the id is stable across refreshes and order", () => {
    const a = collapsePrWork([withBlockers(prCard()), conflictCard()])[0]!;
    const b = collapsePrWork([conflictCard(), withBlockers(prCard())])[0]!;
    expect(a.id).toBe(b.id);
    expect(a.id).toStartWith("pr-1007-");
  });

  test("a session then folds into that single row, not two", () => {
    const merged = collapsePrWork([withBlockers(prCard()), conflictCard()]);
    const out = collapseStreamWork([...merged, sessionCard()], [stream()]);

    expect(out).toHaveLength(1);
    expect(out[0]!.headline).toBe("Get #1007 mergeable: conflicts, comments");
    expect(out[0]!.blockers).toEqual(["RESOLVE_CONFLICT", "WRITE_CODE"]);
    expect(out[0]!.detail).toContain("entitlement guard fix");
  });
});

describe("stream and stack collapsing compose", () => {
  const prs = () => {
    const list = [pullRequest(1007, BRANCH), pullRequest(1008, "b2")];
    list[1]!.base = BRANCH;
    return list;
  };

  test("a stack group absorbs a session-merged row, and keeps its context", () => {
    const merged = collapseStreamWork(
      [prCard({ verb: "MERGE", id: "merge-x" }), sessionCard()],
      [stream()],
    );
    const sibling = prCard({ verb: "MERGE", id: "merge-y", pr: 1008, branch: "b2" });

    const out = collapseRepeats([...merged, sibling], prs());

    // One stack, one row — but the session it absorbed is still named on it, and
    // the row still points at the checkout the work is in.
    expect(out).toHaveLength(1);
    expect(out[0]!.headline).toContain("stack (2 PRs)");
    expect(out[0]!.detail).toContain("A session in repo-blue is already working in it");
    expect(out[0]!.checkoutPath).toBe(BLUE);
  });

  test("a group speaks for every member's blockers and anything moving", () => {
    // Otherwise the hand-off buttons and the wip chip disappear on collapse.
    const a = { ...conflictCard(), verb: "MERGE" as const, id: "merge-a" };
    const b = {
      ...prCard(),
      verb: "MERGE" as const,
      id: "merge-b",
      pr: 1008,
      branch: "b2",
      blockers: ["WRITE_CODE" as const],
      working: { checkout: "repo-blue", lastActivityAt: 7 },
    };
    const out = collapseRepeats([a, b], prs());

    expect(out).toHaveLength(1);
    expect(new Set(out[0]!.blockers)).toEqual(new Set(["RESOLVE_CONFLICT", "WRITE_CODE"]));
    expect(out[0]!.working).toEqual({ checkout: "repo-blue", lastActivityAt: 7 });
    // It claims no single branch: the stack's members each have their own.
    expect(out[0]!.branch).toBeUndefined();
  });

  test("but a row that merged two blockers still stands alone", () => {
    // A stack summary names one kind of work; folding "conflicts, comments" into
    // "resolve comments on the stack" would hide the conflict.
    const merged = collapsePrWork([{ ...prCard(), blockers: ["WRITE_CODE"] }, conflictCard()]);
    const sibling = prCard({ id: "write-code-y", pr: 1008, branch: "b2" });

    const out = collapseRepeats([...merged, sibling], prs());
    expect(out).toHaveLength(2);
    expect(out.some((i) => i.facts.mergedPr)).toBe(true);
  });
});
