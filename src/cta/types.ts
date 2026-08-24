import type { Scrubbed } from "../scrub.ts";

/**
 * What kind of move this is. Assigned deterministically by `rules.ts` — the
 * narrator may rewrite the prose, never the verb.
 */
export type CtaVerb =
  | "REVIEW_PLAN"
  /** Session is blocked on you right now — a permission prompt or a question. */
  | "UNBLOCK_CLAUDE"
  /** Session finished its turn and stopped. Nothing is hanging; the ball is yours. */
  | "RESUME_CLAUDE"
  | "WRITE_CODE"
  /**
   * Nothing emits this today. Drift whose only move is telling Linear about it is
   * bookkeeping rather than work, so it stays in the Drift panel instead of taking
   * a queue row. Kept because the action and capability for it still exist.
   */
  | "COMMENT_LINEAR"
  | "REVIEW_PR"
  | "FIX_CI"
  | "RESOLVE_CONFLICT"
  | "MERGE"
  /** Your own draft PR: in flight, nobody waiting, still yours to finish. */
  | "FINISH_DRAFT"
  | "START_TICKET"
  | "RECONCILE"
  | "PORT_CONFLICT";

export type Urgency = "now" | "soon" | "later";

export type ArtifactKind =
  | "plan"
  | "file"
  | "thread"
  | "pr"
  | "ticket"
  | "session"
  | "ports";

export interface Artifact {
  kind: ArtifactKind;
  /** Path, URL, or identifier — the exact thing to open. */
  ref: string;
  /** Optional human label for the button. */
  label?: string;
}

export interface Attention {
  /** Stable across refreshes while the underlying facts are unchanged, so the
   *  narrator cache hits and a snooze can stick. */
  id: string;
  verb: CtaVerb;
  urgency: Urgency;
  /** Imperative. Local display — may name a checkout. */
  headline: string;
  /**
   * What the row is about, shown small under the headline: for a PR row, the
   * PR's own title.
   *
   * The split matters. The headline is the instruction and should read the same
   * on every row of a kind ("Resolve comments on #1001"); the subtitle is
   * identity, and it is the PR's real title rather than anyone's summary of it.
   * The narrator used to fold a gloss of one finding into the headline instead
   * ("Fix Bugbot 409 finding on #1001"), which made identical chores look like
   * unrelated ones.
   */
  subtitle?: string;
  /** One or two sentences of why, citing the artifact. Local display. */
  detail: string;
  /** 1–3 concrete moves. Local display. */
  suggestedSteps: string[];
  artifact: Artifact;
  /**
   * Extra links, used when one card covers several things (a grouped review
   * queue, a batch of restacks). One chip per PR beats a single button that can
   * only open one of them.
   */
  links?: { label: string; url: string }[];
  /**
   * Which PR blockers this row covers, in the order to deal with them.
   *
   * One entry on a plain row, several once `collapsePrWork` has merged a PR's
   * blockers into one. The UI reads it to offer the right per-blocker action —
   * "fix conflicts" only appears when `RESOLVE_CONFLICT` is genuinely in here.
   */
  blockers?: CtaVerb[];
  /**
   * 1–10 importance, 10 being most important. Absolute rather than relative to
   * the current queue, so "an 8" means the same thing on a busy and a quiet day.
   */
  rank: number;
  /** Raw score behind the rank; higher sorts first. */
  score: number;
  /** What the score is made of. Shown by `yannick why <id>`. */
  factors: ScoreFactor[];
  /**
   * The person waiting on a review row — the PR's author, or every author when a
   * stack of theirs is grouped into one row.
   *
   * Set only for other people's PRs, because that is the case where the name is
   * the point: a review row is a person blocked on you, and knowing who decides
   * whether it jumps the queue. `withAuthor()` guarantees the headline says it,
   * whether the prose is templated or narrated.
   */
  author?: string;
  /**
   * A Claude session is mid-turn on this row's work right now.
   *
   * Not the same question as `sessionIsActive`, which asks whether a tree is safe
   * to write in and counts `waiting` and `shell`. This is narrower and is only
   * about display: something is *moving*, so the row should not read as untouched.
   * A `waiting` session is not working — it needs you, and says so in its own row.
   */
  working?: { checkout: string; lastActivityAt: number | null };
  /** Checkout this concerns, when any. Local display only. */
  checkoutPath?: string;
  ticket?: string;
  /** Linear URL for `ticket`, so the identifier can be a link wherever shown. */
  ticketUrl?: string;
  pr?: number;
  /** Head branch of `pr`, so a terminal can be opened on it. */
  branch?: string;
  /** ISO instant this is due — a Linear dueDate or a running SLA. */
  deadline?: string;
  /** Which clock it is, so the tooltip can say. */
  deadlineKind?: "due" | "sla";
  /** Command that puts you in position to act. */
  jump?: string;
  /**
   * A body destined for Linear or GitHub. Separate from the display fields and
   * always scrubbed, because those may name a checkout and this may not.
   */
  outboundDraft?: Scrubbed;
  /** Everything the verb was derived from, for `yannick why <id>`. */
  facts: Record<string, unknown>;
  /** True when a model wrote the prose; false when it is the template. */
  narrated: boolean;
}

/**
 * One named contribution to an item's score.
 *
 * The score is a sum of these rather than a formula, so `yannick why <id>`
 * can show exactly why something ranked where it did — which is the only way to
 * tune the weights honestly rather than guessing.
 */
export interface ScoreFactor {
  /** Stable key: "verb", "priority", "staleness", "blocking-others". */
  name: string;
  points: number;
  /** Human phrase for the breakdown: "Urgent", "5 days idle". */
  note: string;
}

/**
 * Ranking weights. Config rather than code because the right order is only
 * judgeable against real data — see the config file, `CONFIG_PATH`.
 *
 * Defaults favour unblocking other people over your own in-flight work.
 */
export interface Weights {
  verb: Record<CtaVerb, number>;
  /**
   * Points by Linear priority value: 0 No priority, 1 Urgent … 4 Low.
   * Note the scale is inverted — 1 is the most important, and 0 means unset
   * rather than lowest.
   */
  priority: Record<number, number>;
  /**
   * Points by how close a deadline is. Keyed by an upper bound in hours; the
   * first bucket a deadline falls into wins. `overdue` applies once it passes.
   */
  deadline: { overdue: number; within24h: number; within72h: number; within7d: number; later: number };
  /**
   * Minimum rank an imminent deadline forces, regardless of verb.
   *
   * A deadline is the one attribute that can outrank everything else: a chore
   * verb with a hard date tomorrow still has to be done tomorrow. Without a
   * floor, START_TICKET's low weight would bury it no matter how many points
   * the deadline added.
   */
  deadlineRankFloor: { overdue: number; within24h: number; within72h: number };
  /** Added per whole day since the underlying thing last moved. */
  stalenessPerDay: number;
  /** Cap on the staleness contribution, so an ancient item can't dominate. */
  stalenessMax: number;
  /**
   * Raw score that maps to rank 10. Absolute, not relative to today's queue:
   * a quiet day should show low ranks, not a 10 at the top of a short list.
   */
  rankScale: number;
}

export const DEFAULT_WEIGHTS: Weights = {
  // Priority is a first-class ranking input, not a tiebreak. An Urgent ticket
  // adds more than the gap between most verbs, so it can lift work several
  // ranks — while still not letting a merely-Urgent label outrank a person who
  // is actively blocked on you.
  priority: {
    1: 55, // Urgent
    2: 35, // High
    3: 16, // Medium
    4: 4, // Low
    0: 0, // No priority set — absent, not lowest
  },
  deadline: {
    overdue: 90,
    within24h: 70,
    within72h: 45,
    within7d: 22,
    later: 6,
  },
  deadlineRankFloor: { overdue: 10, within24h: 9, within72h: 8 },
  // Max realistic score is ~verb 100 + priority 55 + staleness 30.
  rankScale: 185,
  verb: {
    // Someone or something is actively blocked.
    REVIEW_PR: 100,
    UNBLOCK_CLAUDE: 95,
    // Approved and unblocked: a minute of work that ships the change and frees
    // everything stacked above it. Only a person actively waiting outranks it.
    MERGE: 92,
    REVIEW_PLAN: 90,
    WRITE_CODE: 85,
    // A recap, which never stands on its own row — it only ever rides along on a
    // PR row for the same branch, and never leads one. The number is kept for
    // `why`, which still prints the folded half's factors.
    RESUME_CLAUDE: 72,
    // Silent-corruption classes: always surfaced regardless of position.
    PORT_CONFLICT: 80,
    RECONCILE: 45,
    // Broken things you owns.
    RESOLVE_CONFLICT: 70,
    FIX_CI: 65,
    COMMENT_LINEAR: 35,
    // Further along than an unstarted ticket, but nobody is waiting on it.
    FINISH_DRAFT: 30,
    // New work comes last; finish what's open first.
    START_TICKET: 20,
  },
  stalenessPerDay: 3,
  stalenessMax: 30,
};
