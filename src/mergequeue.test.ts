import { describe, expect, test } from "bun:test";
import { readMergeQueue } from "./collect/github.ts";

/**
 * `Merge #48133 — it is ready` sat in the queue on a PR that Graphite was
 * already merging, twice queued and mid-flight.
 *
 * Every bullet below is a real one, normalised from 122 of them across 60 PRs.
 * The one that broke it is the CI-optimization line: Graphite posts it right
 * after the entry bullet on every queued PR, so "the last bullet is the state"
 * was wrong for the whole common case.
 */
const QUEUED = "* **Aug 24, 5:47 PM UTC**: `bradley791` added this pull request to the [Graphite merge queue](https://app.graphite.com/merges?org=o&repo=r).";
const DRAFT_CI = "* **Aug 24, 5:48 PM UTC**: CI is running for this pull request on a draft pull request ([#48298](https://app.graphite.com/github/pr/o/r/48298)) due to your merge queue CI optimization settings.";
const UNSATISFIED = "* **Aug 24, 5:44 PM UTC**: The [Graphite merge queue](https://app.graphite.com/merges?org=o&repo=r) couldn't merge this PR because **it was not satisfying all requirements** (Failed CI (TypeScript CI Status)).";
const DOWNSTACK = "* **Aug 24, 6:01 PM UTC**: The [Graphite merge queue](https://app.graphite.com/merges?org=o&repo=r) removed this pull request due to **downstack failures on PR #[48133](https://app.graphite.com/github/pr/o/r/48133)**.";
const MERGED = "* **Aug 24, 6:12 PM UTC**: Merged by the [Graphite merge queue](https://app.graphite.com/merges?org=o&repo=r) via draft PR: [#48298](https://app.graphite.com/github/pr/o/r/48298).";

const activity = (...bullets: string[]) => [
  { author: { login: "graphite-app" }, body: ["### Merge activity", "", ...bullets].join("\n") },
];

describe("Graphite's merge-queue state is the last bullet that changes membership", () => {
  test("the reported bug: queued, then the CI-optimization line", () => {
    expect(readMergeQueue(activity(QUEUED, DRAFT_CI))).toEqual({
      queued: true,
      at: "Aug 24, 5:47 PM UTC",
    });
  });

  test("the whole 48133 history: failed once, requeued, still queued", () => {
    const { queued } = readMergeQueue(
      activity(QUEUED, DRAFT_CI, UNSATISFIED, QUEUED, DRAFT_CI),
    );
    expect(queued).toBe(true);
  });

  test("the stamp is the entry's, not the machinery's", () => {
    expect(readMergeQueue(activity(QUEUED, DRAFT_CI)).at).toBe("Aug 24, 5:47 PM UTC");
  });

  test("each way out takes it out of the queue", () => {
    for (const exit of [UNSATISFIED, DOWNSTACK, MERGED]) {
      expect(readMergeQueue(activity(QUEUED, DRAFT_CI, exit))).toEqual({
        queued: false,
        at: null,
      });
    }
  });

  test("an unrecognised bullet reads as out, never as queued", () => {
    // A "Merge #X" row on something already landing is visible and wrong; a
    // mergeable PR that never appears is invisible and wrong.
    const unknown = "* **Aug 24, 6:20 PM UTC**: Something Graphite has not said before.";
    expect(readMergeQueue(activity(QUEUED, unknown)).queued).toBe(false);
  });

  test("no merge-activity comment at all means not queued", () => {
    expect(readMergeQueue([])).toEqual({ queued: false, at: null });
    expect(readMergeQueue([{ author: { login: "bradley791" }, body: QUEUED }])).toEqual({
      queued: false,
      at: null,
    });
  });

  test("only Graphite's own comment counts, and the latest of them", () => {
    const stale = activity(QUEUED)[0]!;
    const current = activity(QUEUED, DRAFT_CI, MERGED)[0]!;
    expect(readMergeQueue([stale, current]).queued).toBe(false);
  });
});
