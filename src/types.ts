import type { Spore, SporesResult } from "./collect/spores.ts";
/**
 * The single shared contract. Collectors produce pieces of a Snapshot; the CLI,
 * the server, and the CTA rules all consume it. Nothing else is a public type.
 */

/** Values observed in ~/.claude/sessions/<pid>.json. Unknown values are preserved
 *  verbatim rather than coerced — a stale or new status must never read as `busy`. */
export type SessionStatus = "busy" | "idle" | "waiting" | "shell" | "unknown";

export type PermissionMode =
  | "auto"
  | "plan"
  | "default"
  | "acceptEdits"
  | "bypassPermissions"
  | "unknown";

export interface ClaudeSession {
  pid: number;
  /** Live per the sessions/ index AND a kill -0 liveness check. */
  alive: boolean;
  sessionId: string;
  cwd: string;
  status: SessionStatus;
  /** Display name from the session index, e.g. "credits-remaining-visibility". */
  name: string | null;
  /** ms epoch, from the index. Can lag the transcript; see `lastActivityAt`. */
  statusUpdatedAt: number | null;
  /** mtime of the transcript — the reliable last-activity signal. */
  lastActivityAt: number | null;
  /** Last `ai-title` row: the model's own summary of what this session is about. */
  title: string | null;
  /** Last `system`/`away_summary` — plain-English "what happened, what's next". */
  awaySummary: string | null;
  /** Last `permission-mode` row. `plan` means a plan is awaiting approval. */
  permissionMode: PermissionMode;
  /** Absolute path to the plan file this session last wrote, if any. */
  planFile: string | null;
  /** Branch per the transcript (may be "HEAD" when detached). */
  gitBranch: string | null;
  /** PRs this session touched, newest last. */
  prNumbers: number[];
  /** Final text of the last completed assistant turn — the actual question, when idle. */
  lastAssistantText: string | null;
  /** True when the last row is mid-turn (tool_use, or a pending tool_result). */
  midTurn: boolean;
  todos: SessionTodo[];
}

export interface SessionTodo {
  id: string;
  subject: string;
  status: "pending" | "in_progress" | "completed" | string;
}

/**
 * What Orca knows about a worktree, beyond what git can say.
 *
 * Kept as one nullable object rather than six loose fields because these facts
 * arrive from one source and are absent *together* — `null` says "git found this
 * tree, Orca did not describe it", which is a real and expected state: Orca hides
 * worktrees it did not create, so a `git worktree add` you typed yourself lands
 * here with no record.
 *
 * ALL LOCAL DISPLAY ONLY. None of it goes outbound.
 */
export interface OrcaWorktree {
  /** `<repoId>::<path>` — the handle to pass back to `orca` as `id:<…>`. */
  id: string;
  /** Orca's own label: `main` for the canonical checkout, else the worktree name.
   *  Worth preferring in prose, because a worktree's directory basename is a
   *  70-character branch slug. */
  displayName: string;
  /** The canonical repo checkout. Never a candidate for new work — switching it
   *  strands every other worktree that wants that branch. */
  isMain: boolean;
  /** Orca's board column: todo | in-progress | in-review | completed. User-maintained
   *  intent, so it is displayed and never ruled on. */
  workspaceStatus: string | null;
  /**
   * A Linear issue explicitly linked to this worktree.
   *
   * The only reliable ticket join under the worktree model: `orca worktree create`
   * prefixes the git user and flattens slashes, so `ticketFromBranch` — which needs
   * the key to follow a `/` — finds nothing in `bradley791/bradley-ent-1303-x`.
   */
  linearIssue: string | null;
  linkedPr: number | null;
}

export interface Checkout {
  /** Absolute path, e.g. ~/orca/workspaces/repo/ent-1303-thing. */
  path: string;
  /** Directory basename — LOCAL DISPLAY ONLY. Never send outbound. */
  name: string;
  /** Orca's record for this worktree, or null if it has none. LOCAL DISPLAY ONLY. */
  orca: OrcaWorktree | null;
  branch: string | null;
  /** Count of entries in `git status --porcelain`. */
  dirtyCount: number;
  /**
   * How many of those are untracked (`??`).
   *
   * A different kind of dirty, and the difference decides whether a checkout can
   * be borrowed: no branch refers to an untracked file, `git switch` carries it
   * along untouched, and nothing can lose it. `dirtyCount - untrackedCount` is the
   * number that means "uncommitted work a branch switch would drag with it".
   */
  untrackedCount: number;
  dirtyFiles: string[];
  /**
   * Commits on this branch that are not on its remote. Non-zero means switching
   * away could strand work; -1 means the branch has no upstream at all, which
   * is the same risk.
   */
  unpushed: number;
  /**
   * Was the git inspection believed?
   *
   * False means `dirtyCount`, `untrackedCount` and `unpushed` are **UNKNOWN**, not
   * zero. A failed `git status` used to yield 0 entries, which reads as *clean* —
   * the worst possible false answer for a rule deciding whether it is safe to write
   * in a tree. Same reasoning as `githubHealth`: absence is not evidence.
   */
  gitKnown: boolean;
  /** owner/repo from the origin remote. */
  repo: string | null;
  headSha: string | null;
}

export interface PortBlock {
  /** Instance index; ports are base + index*100. */
  index: number;
  listeners: PortListener[];
  /** Distinct owning checkouts. Resolved at join time, since the port collector
   *  has no view of which checkouts exist. */
  owners: string[];
  /** True when ports in this block resolve to more than one *checkout* — the
   *  brad-local trap where an app silently serves mixed code from two branches.
   *  Services legitimately run from different subdirectories of one checkout,
   *  so this compares owning checkouts, never raw cwds. */
  contended: boolean;
}

export interface PortListener {
  port: number;
  pid: number;
  /** The listening process's working directory — often a subdirectory. */
  cwd: string | null;
  /** Owning checkout path, resolved at join time. */
  checkout: string | null;
}

/** Rolled-up CI verdict. Only available via `commit.statusCheckRollup`, not `gh pr list`. */
export type CiState =
  | "SUCCESS"
  | "FAILURE"
  | "PENDING"
  | "ERROR"
  | "EXPECTED"
  | "NONE";

export type ReviewDecision =
  | "APPROVED"
  | "CHANGES_REQUESTED"
  | "REVIEW_REQUIRED"
  | null;

/** Who owes the next move on a review thread. */
export type Owed = "me" | "reviewer" | "unknown";

export interface ReviewThread {
  /**
   * The GraphQL node id, which is what a reply or a resolve is addressed to.
   *
   * Nullable because a degraded detail fetch yields threads without one, and a thread
   * that cannot be addressed must be visible as unanswerable rather than silently
   * skipped — an agent that cannot reply to it should say so.
   */
  id: string | null;
  path: string | null;
  /** Line in the file, when the thread is anchored to one. */
  line: number | null;
  /** The conversation in order, up to the first ten. */
  comments: { author: string | null; at: string; body: string }[];
  /** How many it really has. Larger than `comments.length` means truncated. */
  commentCount: number;
  isOutdated: boolean;
  lastCommentBy: string | null;
  lastCommentAt: string | null;
  lastCommentBody: string | null;
  /**
   * A human reviewer speaking last means the ball is here; the agent
   * (its bot login) or you speaking last means it is back with the reviewer.
   */
  owed: Owed;
}

export interface PullRequest {
  number: number;
  title: string;
  /** GitHub's URL. Kept for the facts dump; the UI links to Graphite. */
  url: string;
  /** Graphite's URL — where review actually happens, since every PR is stacked. */
  graphiteUrl: string;
  repo: string;
  /** headRefName — the join key back to a checkout. */
  branch: string;
  /**
   * `owner/name` of the repo the head branch lives in, or "" when unknown.
   *
   * Differs from `repo` when the PR comes from a fork — a branch you cannot push
   * to, and therefore one no automation may try to rewrite.
   */
  headRepo: string;
  /** Head commit, for looking up check runs. */
  headSha: string | null;
  /** REQUIRED checks that are failing. Empty when nothing gates the merge. */
  requiredFailures: string[];
  /** REQUIRED checks still running. Empty when nothing gates the merge. */
  requiredPending: string[];
  base: string;
  author: string;
  isDraft: boolean;
  reviewDecision: ReviewDecision;
  /** Reviewers GitHub is currently waiting on. From REST, so always available. */
  requestedReviewers: string[];
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  /** CLEAN | BEHIND | DIRTY | BLOCKED | UNSTABLE | UNKNOWN */
  mergeStateStatus: string;
  ci: CiState;
  /** Sitting in Graphite's merge queue: it will land on its own. */
  inMergeQueue: boolean;
  /** Human stamp from Graphite's comment, e.g. "Aug 10, 7:55 PM UTC". */
  mergeQueuedAt: string | null;
  updatedAt: string;
  unresolvedThreads: ReviewThread[];
  lastCommentBy: string | null;
  /** `mine` = authored by you; `toReview` = review requested from him. */
  role: "mine" | "toReview";
}

export interface GraphiteBranch {
  /** Checkout this stack entry was read from — each clone has its own cache. */
  checkoutPath: string;
  branch: string;
  trunk: boolean;
  /** Parent moved; the branch needs a restack. NOT the same as "will conflict". */
  needsRestack: boolean;
  parent: string | null;
}

export interface LinearIssue {
  /** e.g. ABC-123 — the join key to branches and PR bodies. */
  identifier: string;
  title: string;
  url: string;
  /** State NAME, e.g. "In Review". Names are consistent across teams; ids are not. */
  state: string;
  /** State TYPE: unstarted | started | completed | canceled | duplicate | backlog | triage. */
  stateType: string;
  priority: number;
  priorityName: string;
  project: string | null;
  cycle: string | null;
  team: string | null;
  /** Linear's own suggested branch name — cross-checks the branch→ticket join. */
  branchName: string | null;
  parent: string | null;
  labels: string[];
  updatedAt: string;
  /** ISO instant this is due, from a dueDate or an SLA — whichever is sooner. */
  deadline: string | null;
  /** Which clock produced `deadline`, so the card can say which. */
  deadlineKind: "due" | "sla" | null;
  /** PR numbers parsed out of attachment URLs. */
  prNumbers: number[];
  /** Still-open issues that block this one. Empty means nothing is in the way. */
  blockedBy: { identifier: string; title: string; state: string; stateType: string }[];
}

export interface Snapshot {
  collectedAt: number;
  sessions: ClaudeSession[];
  checkouts: Checkout[];
  portBlocks: PortBlock[];
  /** Isolated local stacks from the product repo's own tool. See `collect/spores.ts`. */
  spores: Spore[];
  /** Whether the tool answered. "none" and "could not ask" are different facts. */
  sporeStatus: SporesResult["status"];
  /** Slugs whose manifest could not be parsed. They still hold their slots. */
  sporeUnreadable: string[];
  pullRequests: PullRequest[];
  graphite: GraphiteBranch[];
  issues: LinearIssue[];
  /**
   * Issues referenced by a branch or PR but not assigned to you. Used only
   * to supply priority and a URL — never shown as his work.
   */
  referencedIssues: LinearIssue[];
  /**
   * Verified state for PRs referenced by Linear but absent from the search
   * results. GitHub search is eventually consistent, so absence proves nothing —
   * these are looked up directly before anything concludes a PR has shipped.
   */
  linkedPrStates: Record<number, { state: string; merged: boolean; url: string }>;
  /**
   * Health of the PR data. `failed` means the PR list is UNKNOWN, not empty —
   * rules that would conclude something from a PR's absence must stay silent.
   * `no-details` means the list is right but CI and review threads are missing.
   */
  githubHealth: "ok" | "no-details" | "failed";
  /**
   * Did Orca answer when asked which repos exist?
   *
   * False makes the whole snapshot unusable rather than degraded, and that is the
   * deliberate choice: with no checkouts, `unstartedIssues` cannot tell what is
   * already in flight and offers every in-flight ticket as unstarted — up to five
   * rows telling you to begin work you are six minutes into. Suppressing rules one
   * by one was the alternative; refusing to render is the version that cannot be
   * got wrong later by a rule that forgets to check.
   *
   * Unlike `githubHealth`, no rule reads this. The server and CLI stop before any
   * rule runs.
   */
  orcaReachable: boolean;
  /**
   * Status checks that gate merging into main. Empty here — the repo's rulesets
   * require review, not checks — so a red check is advisory, not a blocker.
   */
  requiredChecks: string[];
  /** Login of the authenticated GitHub user, for ownership comparisons. */
  viewer: string | null;
  linearUser: string | null;
  /** Per-source failures, so a dead source degrades instead of crashing. */
  errors: SourceError[];
}

export interface SourceError {
  source: string;
  message: string;
}
