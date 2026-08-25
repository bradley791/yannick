import { describe, expect, test } from "bun:test";
import type { Worktree } from "../../collect/gtmeta.ts";
import { DEFAULT_WATCH, mergeWatch } from "../../config.ts";
import { resolverPath } from "./worktree.ts";
import type { OwnedStack } from "../../own.ts";
import { type Candidate, type DecideInput, decide, pickCheckout } from "./decide.ts";
import {
  MAX_ATTEMPTS,
  type WatchFile,
  noteAttempt,
  noteOutcome,
  recordSightings,
} from "./state.ts";
import type { PullRequest } from "../../types.ts";

const NOW = 1_000_000_000;

const pr = (number: number, branch: string): PullRequest =>
  ({ number, branch, base: "main", author: "user-a", repo: "o/r", headRepo: "o/r" }) as PullRequest;

const stack = (branches: string[]): OwnedStack => {
  const members = branches.map((b, i) => pr(100 + i, b));
  return { root: members[0] as PullRequest, members };
};

const candidate = (branch: string, key = `${branch}@head+base`): Candidate => ({
  stack: stack([branch]),
  branch,
  conflict: { kind: "conflict", paths: ["a.ts"], messages: ["CONFLICT (content): a.ts"] },
  key,
  headSha: "head",
  baseSha: "base",
});

const wt = (branch: string | null, over: Partial<Worktree> = {}): Worktree => ({
  path: `/w/${branch ?? "detached"}`,
  branch,
  dirtyTracked: 0,
  untracked: 0,
  ...over,
});

const state = (over: Partial<WatchFile> = {}): WatchFile => ({
  version: 1,
  records: {},
  actions: [],
  breaker: null,
  lastTickAt: null,
  ...over,
});

/** A confirmed sighting, which is what every "should act" case needs. */
const confirmed = (c: Candidate): WatchFile =>
  recordSightings(recordSightings(state(), [c], NOW - 1000), [c], NOW);

const input = (over: Partial<DecideInput> = {}): DecideInput => ({
  now: NOW,
  capability: true,
  killSwitch: false,
  snapshotAge: 1_000,
  maxSnapshotAgeMs: 600_000,
  // Settled by default: almost every case here is about some other rung, and a
  // freshly-started watcher would mask all of them behind one reason.
  sinceStart: Number.POSITIVE_INFINITY,
  health: "ok",
  sessionsWorking: false,
  worktrees: [wt("b1")],
  candidates: [candidate("b1")],
  state: confirmed(candidate("b1")),
  config: { ...DEFAULT_WATCH },
  ...over,
});

describe("decide — every rung refuses", () => {
  test("acts when every gate is clear", () => {
    const d = decide(input());
    expect(d.act).toBe(true);
    expect(d.act === true && d.checkout).toBe("/w/b1");
  });

  test("capability off", () => {
    expect(decide(input({ capability: false })).act).toBe(false);
  });

  test("kill switch", () => {
    const d = decide(input({ killSwitch: true }));
    expect(d.act === false && d.why).toContain("paused");
  });

  test("breaker open", () => {
    const d = decide(
      input({ state: { ...confirmed(candidate("b1")), breaker: { openedAt: NOW, reason: "x" } } }),
    );
    expect(d.act === false && d.why).toContain("breaker");
  });

  test("stale snapshot", () => {
    expect(decide(input({ snapshotAge: 999_999 })).act).toBe(false);
  });

  test("degraded GitHub", () => {
    expect(decide(input({ health: "no-details" })).act).toBe(false);
    expect(decide(input({ health: "failed" })).act).toBe(false);
  });

  test("a session mid-turn", () => {
    const d = decide(input({ sessionsWorking: true }));
    expect(d.act === false && d.why).toContain("mid-turn");
  });

  test("rolling-hour ceiling", () => {
    const d = decide(input({ state: { ...confirmed(candidate("b1")), actions: [NOW - 1, NOW - 2] } }));
    expect(d.act === false && d.why).toContain("this hour");
  });

  test("nothing conflicting", () => {
    expect(decide(input({ candidates: [] })).act).toBe(false);
  });
});

describe("decide — two sightings before acting", () => {
  // Observed for real: a stack conflicted on one tick and was clean on the next,
  // because the branch was restacked by hand in between. One sighting is a race.
  test("a first sighting waits for confirmation", () => {
    const c = candidate("b1");
    const d = decide(input({ state: recordSightings(state(), [c], NOW) }));
    expect(d.act).toBe(false);
    expect(d.act === false && d.why).toContain("confirmation");
  });

  test("a conflict that goes away resets its streak", () => {
    const c = candidate("b1");
    let s = recordSightings(state(), [c], NOW - 2000);
    s = recordSightings(s, [], NOW - 1000);
    s = recordSightings(s, [c], NOW);
    expect(s.records[c.key]?.sightings).toBe(1);
    expect(decide(input({ state: s })).act).toBe(false);
  });

  test("the record survives so the panel can still show it", () => {
    const c = candidate("b1");
    const s = recordSightings(recordSightings(state(), [c], NOW - 1000), [], NOW);
    expect(s.records[c.key]).toBeDefined();
  });
});

describe("decide — backoff and giving up", () => {
  test("respects nextEligibleAt", () => {
    const c = candidate("b1");
    const s = confirmed(c);
    const record = s.records[c.key];
    if (!record) throw new Error("missing record");
    s.records[c.key] = { ...record, nextEligibleAt: NOW + 60_000 };
    expect(decide(input({ state: s })).act === false).toBe(true);
  });

  test("stops after the last attempt", () => {
    const c = candidate("b1");
    const s = confirmed(c);
    const record = s.records[c.key];
    if (!record) throw new Error("missing record");
    s.records[c.key] = { ...record, attempts: MAX_ATTEMPTS };
    const d = decide(input({ state: s }));
    expect(d.act === false && d.why).toContain("gave up");
  });

  test("noteAttempt schedules the next window and counts the action", () => {
    const c = candidate("b1");
    const after = noteAttempt(confirmed(c), c.key, NOW);
    expect(after.records[c.key]?.attempts).toBe(1);
    expect(after.records[c.key]?.nextEligibleAt).toBeGreaterThan(NOW);
    expect(after.actions).toContain(NOW);
  });
});

describe("noteOutcome — the breaker", () => {
  test("a timeout opens it immediately, naming the rebase risk", () => {
    const c = candidate("b1");
    const after = noteOutcome(confirmed(c), c.key, "timeout", NOW);
    expect(after.breaker?.reason).toContain("rebase");
  });

  test("one failure alone does not open it", () => {
    const c = candidate("b1");
    expect(noteOutcome(confirmed(c), c.key, "failed", NOW).breaker).toBeNull();
  });

  test("a second failure on a different stack does", () => {
    const a = candidate("b1", "k1");
    const b = candidate("b2", "k2");
    let s = recordSightings(state(), [a, b], NOW - 1000);
    s = recordSightings(s, [a, b], NOW);
    s = noteOutcome(s, "k1", "failed", NOW);
    s = noteOutcome(s, "k2", "failed", NOW);
    expect(s.breaker).not.toBeNull();
  });

  test("success never opens it", () => {
    const c = candidate("b1");
    expect(noteOutcome(confirmed(c), c.key, "resolved", NOW).breaker).toBeNull();
  });

  // The dry-run path reads lastOutcome to avoid writing an identical log line every
  // tick for a conflict that has been sitting there all week.
  test("records would-act without opening the breaker", () => {
    const c = candidate("b1");
    const after = noteOutcome(confirmed(c), c.key, "would-act", NOW);
    expect(after.records[c.key]?.lastOutcome).toBe("would-act");
    expect(after.breaker).toBeNull();
  });
});

describe("the settle window", () => {
  /**
   * Split out of the old two-minute first-tick delay. That delayed the *scan*, so the
   * panel said "not started" for two minutes after every restart — a board about
   * in-flight work showing nothing. The hazard was only ever about acting.
   */
  test("refuses to act inside the window, and says how long is left", () => {
    const c = candidate("b1");
    const d = decide(
      input({ candidates: [c], state: confirmed(c), sinceStart: 30_000, worktrees: [wt("b1")] }),
    );
    expect(d.act).toBe(false);
    expect(!d.act && d.why).toContain("settling after restart");
    expect(!d.act && d.why).toContain("90s");
  });

  test("acts once the window has passed", () => {
    const c = candidate("b1");
    const d = decide(
      input({ candidates: [c], state: confirmed(c), sinceStart: 130_000, worktrees: [wt("b1")] }),
    );
    expect(d.act).toBe(true);
  });

  // `yannick watch --once` is a decision you just made by hand; there is nothing to
  // settle from, so the loop's protection must not silently apply to it.
  test("a one-shot tick has nothing to settle from", () => {
    const c = candidate("b1");
    const d = decide(
      input({
        candidates: [c],
        state: confirmed(c),
        sinceStart: Number.POSITIVE_INFINITY,
        worktrees: [wt("b1")],
      }),
    );
    expect(d.act).toBe(true);
  });

  test("settleMs 0 removes the window entirely", () => {
    const c = candidate("b1");
    const d = decide(
      input({
        candidates: [c],
        state: confirmed(c),
        sinceStart: 0,
        worktrees: [wt("b1")],
        config: mergeWatch({ settleMs: 0 }),
      }),
    );
    expect(d.act).toBe(true);
  });
});

describe("pickCheckout", () => {
  test("uses the worktree holding the stack when everything is clean", () => {
    const picked = pickCheckout([pr(1, "b1")], [wt("b1"), wt("other")], "b1");
    expect("checkout" in picked && picked.checkout).toBe("/w/b1");
  });

  test("refuses when the target tree has any work, tracked or not", () => {
    expect("why" in pickCheckout([pr(1, "b1")], [wt("b1", { dirtyTracked: 1 })], "b1")).toBe(true);
    expect("why" in pickCheckout([pr(1, "b1")], [wt("b1", { untracked: 1 })], "b1")).toBe(true);
  });

  // The shared object store is the reason: a restack here can reach a dirty tree
  // that is nowhere near this stack.
  test("refuses when any other worktree is dirty", () => {
    const picked = pickCheckout([pr(1, "b1")], [wt("b1"), wt("other", { dirtyTracked: 3 })], "b1");
    expect("why" in picked && picked.why).toContain("other worktree");
  });

  test("refuses when the stack is spread across two worktrees", () => {
    const picked = pickCheckout([pr(1, "b1"), pr(2, "b2")], [wt("b1"), wt("b2")], "b1");
    expect("why" in picked && picked.why).toContain("spread across");
  });

  /**
   * The rule this replaces. It used to refuse outright, which was right about not
   * borrowing someone else's tree and wrong about the conclusion — the watcher sat
   * at thirteen sightings and zero attempts against a real conflict because of it.
   */
  test("asks for a disposable worktree when nothing holds the stack", () => {
    const picked = pickCheckout([pr(1, "b1")], [wt("unrelated")], "b1");
    expect("create" in picked && picked.create.branch).toBe("b1");
    expect("create" in picked && picked.create.path).toBe(resolverPath("b1"));
  });

  // Creating a tree does not make the shared object store any less shared, so the
  // hazard that blocks borrowing has to block creating too.
  test("still refuses to create while another worktree is dirty", () => {
    const picked = pickCheckout([pr(1, "b1")], [wt("unrelated", { dirtyTracked: 2 })], "b1");
    expect("why" in picked).toBe(true);
  });

  // Both paths, because a leftover lands on either side of the holder/bystander
  // split depending on whether it is the branch being retried.
  test("names a retained resolver tree on this branch", () => {
    const stale = wt("b1", { dirtyTracked: 1 });
    stale.path = resolverPath("b1");
    const picked = pickCheckout([pr(1, "b1")], [stale], "b1");
    expect("why" in picked && picked.why).toContain(resolverPath("b1"));
    expect("why" in picked && picked.why).toContain("previous resolution");
  });

  test("names a retained resolver tree left by another stack", () => {
    const stale = wt("someone-elses-branch", { dirtyTracked: 1 });
    stale.path = resolverPath("someone-elses-branch");
    const picked = pickCheckout([pr(1, "b1")], [wt("b1"), stale], "b1");
    expect("why" in picked && picked.why).toContain("previous resolution");
  });

  test("a branch with slashes becomes one directory", () => {
    const path = resolverPath("bradley/ent-608-a_b");
    expect(path.includes("bradley/ent-608")).toBe(false);
    expect(path.endsWith("bradley-ent-608-a_b")).toBe(true);
  });
});

/**
 * Which repo the watcher watches used to be an accident: it took the first checkout
 * that had a repo and a branch, which was stable only while yannick saw its own
 * clones and nothing else. Once discovery covered four repos, registering one whose
 * directory sorted earlier would have moved the watcher onto it without a word.
 */
describe("watch.repo — the scope is stated, not inferred", () => {
  test("unset means null, which keeps the old first-checkout behaviour", () => {
    expect(mergeWatch({}).repo).toBeNull();
    expect(DEFAULT_WATCH.repo).toBeNull();
  });

  test("a repo slug is honoured", () => {
    expect(mergeWatch({ repo: "Rogo-Technologies/ask-rogo" }).repo).toBe(
      "Rogo-Technologies/ask-rogo",
    );
  });

  test("a blank or non-string scope is no scope, never a repo named \"\"", () => {
    // Same asymmetry as dryRun: a malformed value must not quietly narrow or widen
    // what an unattended force-push is pointed at.
    for (const bad of ["", "   ", 42, true, null, {}]) {
      expect(mergeWatch({ repo: bad as never }).repo).toBeNull();
    }
  });

  test("it is trimmed, so a stray space cannot make it match nothing", () => {
    expect(mergeWatch({ repo: "  owner/name  " }).repo).toBe("owner/name");
  });
});
