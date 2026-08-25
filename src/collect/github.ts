import { DEFAULT_REPO } from "../config.ts";
import { run } from "../sh.ts";
import { graphitePrUrl } from "./graphite.ts";
import type {
  CiState,
  Owed,
  PullRequest,
  ReviewDecision,
  ReviewThread,
  SourceError,
} from "../types.ts";

/**
 * Bot logins seen on this repo. GraphQL and `gh --json` strip the `[bot]`
 * suffix while the REST API keeps it, so both forms are registered.
 *
 * The agent logins matter most: they are your own automation's identity, so a
 * thread where one spoke last is waiting on the *reviewer*, not on you. Set them
 * in `YANNICK_AGENT_LOGINS` (comma-separated) — a login is an organisation's own
 * detail, so there is no default.
 */
const AGENT_LOGINS = new Set(
  (process.env.YANNICK_AGENT_LOGINS ?? "")
    .split(",")
    .map((l) => l.trim())
    .filter(Boolean)
    .flatMap((l) => [l, `${l}[bot]`]),
);

const INFRA_BOTS = new Set([
  "graphite-app",
  "graphite-app[bot]",
  "vercel",
  "vercel[bot]",
  "linear",
  "linear[bot]",
  "github-actions",
  "github-actions[bot]",
  "datadog-official",
  "datadog-official[bot]",
]);

/** Automated reviewer. Its findings are real work, but it is not a human waiting. */
const REVIEW_BOTS = new Set(["cursor", "cursor[bot]"]);

/**
 * Who left a comment, at the granularity that decides whether it can be answered.
 *
 * `isBot` collapses four different things into one boolean, which is right for "is a
 * human waiting" and wrong for "may an agent reply to this". Cursor's findings are
 * answerable — they are automated review, and a wrong answer to a machine costs
 * nothing. `github-actions` is not asking anything, and our own agent talking to
 * itself is a loop. Those are three different answers, so this returns three.
 */
export type Commenter = "agent" | "infra-bot" | "review-bot" | "human" | "unknown";

export function classifyCommenter(login: string | null): Commenter {
  if (!login) return "unknown";
  if (AGENT_LOGINS.has(login)) return "agent";
  if (REVIEW_BOTS.has(login)) return "review-bot";
  if (INFRA_BOTS.has(login)) return "infra-bot";
  // An unrecognised `[bot]` is automation nobody has classified. Not a human, and not
  // a reviewer we know how to talk to.
  if (login.endsWith("[bot]")) return "infra-bot";
  return "human";
}

export function isBot(login: string | null): boolean {
  if (!login) return false;
  return (
    AGENT_LOGINS.has(login) ||
    INFRA_BOTS.has(login) ||
    REVIEW_BOTS.has(login) ||
    login.endsWith("[bot]")
  );
}

/**
 * How the PR collection went. Absence of PRs must never be read as "no PRs" —
 * see the rate-limit incident that motivated this: a failed fetch returned an
 * empty list, and downstream rules concluded tickets had shipped.
 */
export type GithubHealth = "ok" | "no-details" | "failed";

export interface PrCollection {
  pullRequests: PullRequest[];
  /** Checks that gate merging. Empty means red CI does not block anything. */
  requiredChecks: string[];
  viewer: string | null;
  /** `ok` — full data. `no-details` — PRs listed but CI/threads unknown.
   *  `failed` — nothing was retrieved; treat the PR list as UNKNOWN, not empty. */
  health: GithubHealth;
  errors: SourceError[];
}

// --- Discovery: REST ------------------------------------------------------
// `gh pr list` and `search` both go through GraphQL, which has a 5000-point
// hourly budget that a 60s refresh can exhaust. REST /pulls has its own 5000
// request/hour budget, costs one request, and — unlike search — is immediately
// consistent, so a PR never vanishes from the list while it is open.

interface RestPr {
  number: number;
  title: string;
  html_url: string;
  draft: boolean;
  state: string;
  updated_at: string;
  user: { login: string } | null;
  base: { ref: string } | null;
  head?: { ref: string; sha?: string; repo?: { full_name?: string } | null } | null;
  requested_reviewers?: { login: string }[] | null;
  requested_teams?: { slug: string }[] | null;
  /** true / false / null-while-GitHub-computes. */
  mergeable?: boolean | null;
  /** clean | behind | dirty | blocked | unstable | draft | unknown */
  mergeable_state?: string | null;
}

/** Review verdicts, derived from REST so they survive a GraphQL outage. */
interface RestReviewState {
  decision: ReviewDecision;
  requested: string[];
}

/** Details GraphQL adds on top of the REST listing. */
interface PrDetail {
  ci: string | undefined;
  /** In Graphite's merge queue — nothing left for a human to do. */
  inMergeQueue: boolean;
  mergeQueuedAt: string | null;
  threads: {
    id: string | null;
    isResolved: boolean;
    isOutdated: boolean;
    path: string | null;
    line: number | null;
    comments: {
      totalCount: number;
      nodes: { author: { login: string } | null; createdAt: string; body: string }[];
    };
  }[];
  lastCommentBy: string | null;
}

export async function collectPullRequests(
  repo = DEFAULT_REPO,
  opts: {
    /** Local checkout branches, so their PRs are found even if search misses them. */
    branches?: string[];
    /** PR numbers Linear links, for the same reason. */
    linkedPrNumbers?: number[];
  } = {},
): Promise<PrCollection> {
  const errors: SourceError[] = [];
  const viewer = await currentLogin(errors);

  // Discovery, then verification.
  //
  // This repo has ~1,600 open PRs, so enumerating them all to find your
  // fourteen cost 16 paginated requests and 12 seconds per refresh. Instead:
  // gather candidate numbers from three independent sources, then fetch each
  // one directly over REST — which is immediately consistent, unlike search.
  //
  // Using search only to ADD candidates is what makes its flakiness harmless:
  // a PR it drops is still found via its local branch or its Linear link, and
  // nothing anywhere concludes anything from a PR being absent.
  const [searched, fromBranches, toReview] = await Promise.all([
    searchMyPrs(repo, errors),
    prsForBranches(repo, opts.branches ?? [], errors),
    reviewRequested(errors),
  ]);

  const candidates = [
    ...new Set([
      ...searched,
      ...fromBranches,
      // Review requests must be fetched too, or they are discovered and then
      // silently dropped when the PR object is looked up and isn't there.
      ...toReview,
      ...(opts.linkedPrNumbers ?? []),
    ]),
  ];

  const fetched = await Promise.all(
    candidates.map((n) => fetchPr(repo, n)),
  );
  const all = fetched.filter((p): p is RestPr => p !== null && p.state === "open");

  if (all.length === 0 && candidates.length > 0) {
    // Every lookup failed — the list is UNKNOWN, not empty.
    return {
      pullRequests: [],
      requiredChecks: [],
      viewer,
      health: "failed",
      errors: [...errors, { source: "github", message: "could not fetch any pull requests" }],
    };
  }

  // "Mine" is not just "I typed the commits".
  //
  // A PR opened by a teammate or by an agent under another account can still be
  // your work — a PR opened under another account, on someone else's branch, can
  // still be attached to your Linear ticket, and you are the one who has to merge
  // it. Linear's own attachment is the authority on ownership here.
  const linked = new Set(opts.linkedPrNumbers ?? []);
  const mine = all.filter(
    (p) => (viewer && p.user?.login === viewer) || linked.has(p.number),
  );

  // One aliased GraphQL call for just my PRs — roughly a tenth the node count
  // of enumerating every open PR in the repo, which is what blew the budget.
  const wanted = [...new Set([...mine.map((p) => p.number), ...toReview])];

  const byNumber = new Map(all.map((p) => [p.number, p]));
  const theirs = toReview
    .filter((n) => !mine.some((m) => m.number === n))
    .map((n) => byNumber.get(n))
    .filter((p): p is RestPr => Boolean(p));

  // Review state comes from REST, in parallel with the GraphQL details. It is
  // the difference between "waiting for review" working always and only when
  // GraphQL is healthy — and REST additionally names WHO is being waited on,
  // which GraphQL's reviewDecision does not.
  //
  // Fetched for OTHER people's PRs too, which it was not: every review request
  // came back with `reviewDecision: null`, so the queue could not tell an
  // untouched PR from one somebody had already approved, and kept asking for a
  // review of a PR after someone else had approved it. A handful of extra REST calls per
  // refresh; the review-requested list is short by nature.
  const [detailsResult, reviewStates] = await Promise.all([
    fetchPrDetails(repo, wanted, errors),
    fetchReviewStates(repo, [...mine, ...theirs]),
  ]);
  const { details, ok } = detailsResult;

  const pullRequests: PullRequest[] = [
    ...mine.map((p) =>
      toPullRequest(p, details.get(p.number), "mine", viewer, repo, reviewStates.get(p.number)),
    ),
    ...theirs.map((p) =>
      toPullRequest(p, details.get(p.number), "toReview", viewer, repo, reviewStates.get(p.number)),
    ),
  ];

  // Which checks actually gate a merge, and which of those are red. Costs
  // nothing when the answer is "none are required", which it is here.
  const { contexts: requiredChecks, errors: ruleErrors } = await fetchRequiredChecks(repo);
  errors.push(...ruleErrors);
  const requiredState = await fetchRequiredCheckState(
    repo,
    pullRequests.map((p) => ({ number: p.number, headSha: p.headSha ?? undefined })),
    requiredChecks,
  );
  for (const p of pullRequests) {
    p.requiredFailures = requiredState.get(p.number)?.failing ?? [];
    p.requiredPending = requiredState.get(p.number)?.pending ?? [];
  }

  return {
    pullRequests,
    requiredChecks,
    viewer,
    health: ok ? "ok" : "no-details",
    errors,
  };
}

function rateLimited(text: string): boolean {
  return /rate limit/i.test(text);
}

/** One request. Only ever used to ADD candidates, never to rule anything out. */
async function searchMyPrs(repo: string, errors: SourceError[]): Promise<number[]> {
  const r = await run(
    [
      "gh",
      "api",
      "-X",
      "GET",
      "search/issues",
      "-f",
      `q=is:open is:pr author:@me repo:${repo}`,
      "-f",
      "per_page=100",
      "--jq",
      "[.items[].number]",
    ],
    { timeoutMs: 30_000 },
  );
  if (!r.ok) {
    errors.push({ source: "github/search", message: r.stderr.trim().slice(0, 150) });
    return [];
  }
  try {
    return JSON.parse(r.stdout) as number[];
  } catch {
    return [];
  }
}

/** PRs whose head is one of the local checkout branches. Exact, not indexed. */
async function prsForBranches(
  repo: string,
  branches: string[],
  errors: SourceError[],
): Promise<number[]> {
  const owner = repo.split("/")[0]!;
  const found = await Promise.all(
    branches.filter(Boolean).map(async (branch) => {
      const r = await run(
        [
          "gh",
          "api",
          "-X",
          "GET",
          `repos/${repo}/pulls`,
          "-f",
          `head=${owner}:${branch}`,
          "-f",
          "state=open",
          "--jq",
          "[.[].number]",
        ],
        { timeoutMs: 20_000 },
      );
      if (!r.ok) return [];
      try {
        return JSON.parse(r.stdout) as number[];
      } catch {
        return [];
      }
    }),
  );
  return found.flat();
}

/** One PR by number. Immediately consistent, unlike the search index. */
async function fetchPr(repo: string, n: number): Promise<RestPr | null> {
  const r = await run(["gh", "api", `repos/${repo}/pulls/${n}`], { timeoutMs: 20_000 });
  if (!r.ok) return null;
  try {
    return JSON.parse(r.stdout) as RestPr;
  } catch {
    return null;
  }
}

async function currentLogin(errors: SourceError[]): Promise<string | null> {
  const r = await run(["gh", "api", "user", "--jq", ".login"], { timeoutMs: 15_000 });
  if (!r.ok) {
    errors.push({ source: "github/user", message: r.stderr.trim().slice(0, 150) });
    return null;
  }
  return r.stdout.trim() || null;
}

/** PRs awaiting your review. REST search has its own budget. */
async function reviewRequested(errors: SourceError[]): Promise<number[]> {
  const r = await run(
    [
      "gh",
      "api",
      "-X",
      "GET",
      "search/issues",
      "-f",
      "q=is:open is:pr review-requested:@me archived:false",
      "--jq",
      "[.items[].number]",
    ],
    { timeoutMs: 30_000 },
  );
  if (!r.ok) {
    errors.push({ source: "github/review-requested", message: r.stderr.trim().slice(0, 150) });
    return [];
  }
  try {
    return JSON.parse(r.stdout) as number[];
  } catch {
    return [];
  }
}

/**
 * Review threads and rolled-up CI for specific PRs.
 *
 * Only these fields need GraphQL — REST exposes neither a single CI verdict nor
 * unresolved-thread ownership. Scoped by number so the node count stays small.
 */
async function fetchPrDetails(
  repo: string,
  numbers: number[],
  errors: SourceError[],
): Promise<{ details: Map<number, PrDetail>; ok: boolean }> {
  const details = new Map<number, PrDetail>();
  if (numbers.length === 0) return { details, ok: true };

  const [owner, name] = repo.split("/") as [string, string];
  const fields = numbers
    .map(
      (n) => `p${n}: pullRequest(number: ${n}) {
      number
      # Review-thread resolution is the ONLY thing here REST cannot answer.
      reviewThreads(first: 50) {
        # id is what a reply or a resolve is addressed to — without it an agent can
        # read a thread and not answer it. first:10 rather than last:1 because
        # answering needs the conversation, not its final line; totalCount says when
        # that was truncated, and a thread longer than ten is one to hand back anyway.
        nodes { id isResolved isOutdated path line
          comments(first: 10) { totalCount nodes { author { login } createdAt body } } }
      }
      # Rolled-up CI. REST would need combined-status AND check-runs merged by
      # hand (two more requests per PR), so it stays here for now.
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      # Graphite announces its merge queue as a running "Merge activity" comment.
      # GitHub's own merge queue is disabled on this repo, so isInMergeQueue is
      # always false and this comment is the only signal there is.
      comments(last: 15) { nodes { author { login } body } }
    }`,
    )
    .join("\n    ");

  const r = await run(
    [
      "gh",
      "api",
      "graphql",
      "-f",
      `query=query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    ${fields}
  }
}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
    ],
    { timeoutMs: 45_000 },
  );

  if (!r.ok) {
    // Degraded, not fatal: the PR list from REST is still correct and useful.
    errors.push({
      source: "github/details",
      message: rateLimited(r.stderr)
        ? "GraphQL rate limited — CI and review-thread state unavailable"
        : r.stderr.trim().slice(0, 200),
    });
    return { details, ok: false };
  }

  try {
    const payload = JSON.parse(r.stdout) as {
      data?: { repository?: Record<string, Record<string, unknown> | null> };
      errors?: { message?: string }[];
    };
    if (payload.errors?.length) {
      errors.push({
        source: "github/details",
        message: payload.errors.map((e) => e.message).join("; ").slice(0, 200),
      });
    }
    for (const value of Object.values(payload.data?.repository ?? {})) {
      if (!value || typeof value.number !== "number") continue;
      const v = value as {
        number: number;
        reviewThreads?: { nodes?: PrDetail["threads"] };
        commits?: { nodes?: { commit?: { statusCheckRollup?: { state?: string } | null } }[] };
        comments?: { nodes?: { author?: { login?: string } | null; body?: string }[] };
      };
      const queue = readMergeQueue(v.comments?.nodes ?? []);
      details.set(v.number, {
        ci: v.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state,
        threads: v.reviewThreads?.nodes ?? [],
        lastCommentBy: null,
        inMergeQueue: queue.queued,
        mergeQueuedAt: queue.at,
      });
    }
  } catch (err) {
    errors.push({
      source: "github/details",
      message: err instanceof Error ? err.message : String(err),
    });
    return { details, ok: false };
  }

  return { details, ok: details.size > 0 };
}

/**
 * Latest verdict per human reviewer, plus who is still requested.
 *
 * COMMENTED is not a verdict — a review bot comments on everything, and a human
 * leaving notes without approving still means the PR is waiting.
 */
async function fetchReviewStates(
  repo: string,
  prs: RestPr[],
): Promise<Map<number, RestReviewState>> {
  const out = new Map<number, RestReviewState>();

  await Promise.all(
    prs.map(async (p) => {
      const requested = [
        ...(p.requested_reviewers ?? []).map((r) => r.login),
        ...(p.requested_teams ?? []).map((t) => t.slug),
      ];

      const r = await run(
        [
          "gh",
          "api",
          `repos/${repo}/pulls/${p.number}/reviews`,
          "--jq",
          "[.[] | {user: .user.login, state, at: .submitted_at}]",
        ],
        { timeoutMs: 20_000 },
      );

      let decision: ReviewDecision = requested.length > 0 ? "REVIEW_REQUIRED" : null;
      if (r.ok) {
        try {
          const reviews = JSON.parse(r.stdout) as {
            user: string;
            state: string;
            at: string;
          }[];
          const latest = new Map<string, string>();
          for (const rv of reviews) {
            if (isBot(rv.user)) continue;
            // COMMENTED carries no verdict, so it must not overwrite one.
            if (rv.state !== "APPROVED" && rv.state !== "CHANGES_REQUESTED" && rv.state !== "DISMISSED") {
              continue;
            }
            latest.set(rv.user, rv.state);
          }
          const verdicts = [...latest.values()];
          if (verdicts.includes("CHANGES_REQUESTED")) decision = "CHANGES_REQUESTED";
          else if (verdicts.includes("APPROVED")) decision = "APPROVED";
        } catch {
          // keep the requested-reviewers fallback
        }
      }

      out.set(p.number, { decision, requested });
    }),
  );

  return out;
}

/**
 * Read Graphite's merge-queue state from its "Merge activity" comment.
 *
 * The comment accumulates bullets over time, so the current state is the last
 * one that actually *changes membership* — which is not the same as the last
 * bullet. `Merge #48133 — it is ready` sat in the queue on a PR Graphite was
 * already merging, because the entry bullet is followed on every queued PR by
 *
 *     CI is running for this pull request on a draft pull request (#48298) due
 *     to your merge queue CI optimization settings.
 *
 * and reading only the final bullet saw that instead. Of 122 bullets across 60
 * PRs it was the single most common line — the bug fired on every PR that had
 * ever been queued with CI optimization on.
 *
 * So the noise line is skipped by name and everything else is read as a state:
 * `added this pull request to the … merge queue` puts it in, and the three ways
 * out (a user or Graphite removing it, requirements not met, merged via the
 * draft PR) all take it out. An unrecognised bullet counts as *out* rather than
 * being skipped: the cost of that is a "Merge #X" row on something already
 * landing, which is visible and wrong. The cost of guessing the other way is a
 * mergeable PR that never appears at all.
 */
export function readMergeQueue(
  comments: { author?: { login?: string } | null; body?: string }[],
): { queued: boolean; at: string | null } {
  const activity = comments
    .filter((c) => (c.author?.login ?? "").startsWith("graphite-app"))
    .map((c) => c.body ?? "")
    .filter((b) => /###\s*Merge activity/i.test(b))
    .pop();
  if (!activity) return { queued: false, at: null };

  const bullets = activity.split("\n").filter((l) => l.trim().startsWith("*"));

  for (let i = bullets.length - 1; i >= 0; i--) {
    const bullet = bullets[i]!;
    // Queue machinery, not a membership change: Graphite tests the merge on a
    // throwaway draft PR and says so on the way in.
    if (/CI is running for this pull request on a draft pull request/i.test(bullet)) continue;
    if (!/added this pull request to the .*merge queue/i.test(bullet)) break;
    // "* **Aug 10, 7:55 PM UTC**: ..." — keep the stamp for an age column.
    return { queued: true, at: bullet.match(/\*\*([^*]+)\*\*/)?.[1]?.trim() ?? null };
  }

  return { queued: false, at: null };
}

function toPullRequest(
  p: RestPr,
  detail: PrDetail | undefined,
  role: "mine" | "toReview",
  viewer: string | null,
  repo: string,
  reviewState?: RestReviewState,
): PullRequest {
  const unresolvedThreads = (detail?.threads ?? [])
    .filter((t) => !t.isResolved)
    .map((t) => {
      const nodes = t.comments?.nodes ?? [];
      // The query now asks for the thread in order, so "last" is the end of it.
      // It used to ask for `last: 1`, where the only element WAS the last.
      const last = nodes[nodes.length - 1];
      const login = last?.author?.login ?? null;
      return {
        id: t.id ?? null,
        path: t.path,
        line: t.line ?? null,
        isOutdated: t.isOutdated,
        lastCommentBy: login,
        lastCommentAt: last?.createdAt ?? null,
        lastCommentBody: last?.body ?? null,
        comments: nodes.map((c) => ({
          author: c.author?.login ?? null,
          at: c.createdAt,
          body: c.body,
        })),
        /** What the thread actually holds, which may exceed what was fetched. */
        commentCount: t.comments?.totalCount ?? nodes.length,
        owed: whoOwes(login, viewer),
      } satisfies ReviewThread;
    });

  return {
    number: p.number,
    title: p.title,
    url: p.html_url,
    graphiteUrl: graphitePrUrl(repo, p.number),
    repo,
    branch: p.head?.ref ?? "",
    headSha: p.head?.sha ?? null,
    // Empty when GitHub omits it. A caller deciding whether it may *write* to this
    // branch must treat that as "not mine", never as "same repo".
    headRepo: p.head?.repo?.full_name ?? "",
    base: p.base?.ref ?? "",
    author: p.user?.login ?? "",
    isDraft: p.draft === true,
    // GraphQL's verdict when available, else the REST-derived one. The REST
    // path is what keeps "waiting for review" working during a GraphQL outage.
    reviewDecision: reviewState?.decision ?? null,
    requestedReviewers: reviewState?.requested ?? [],
    // Mergeability comes from the REST PR object we already fetched — the same
    // vocabulary as GraphQL, just lower-cased — so conflict and behind-main
    // detection keep working when GraphQL is unavailable. Zero extra requests.
    mergeable: restMergeable(p) ?? "UNKNOWN",
    mergeStateStatus: p.mergeable_state ? p.mergeable_state.toUpperCase() : "UNKNOWN",
    ci: normalizeCi(detail?.ci),
    inMergeQueue: detail?.inMergeQueue === true,
    mergeQueuedAt: detail?.mergeQueuedAt ?? null,
    // Filled in after the required-checks lookup; empty means nothing required
    // is broken.
    requiredFailures: [],
    requiredPending: [],
    updatedAt: p.updated_at,
    unresolvedThreads,
    lastCommentBy: detail?.lastCommentBy ?? null,
    role,
  };
}

/**
 * Status checks that actually gate merging into `branch`.
 *
 * Read from repository rulesets (classic branch protection returns 404 here).
 * An empty list means nothing is required — every red check is advisory, and
 * GitHub itself says "Check not required to succeed to merge into main".
 */
export async function fetchRequiredChecks(
  repo: string,
  branch = "main",
): Promise<{ contexts: string[]; errors: SourceError[] }> {
  const r = await run(
    [
      "gh",
      "api",
      `repos/${repo}/rules/branches/${branch}`,
      "--jq",
      "[.[] | select(.type==\"required_status_checks\") | .parameters.required_status_checks[].context]",
    ],
    { timeoutMs: 20_000 },
  );
  if (!r.ok) {
    return {
      contexts: [],
      errors: [{ source: "github/rules", message: r.stderr.trim().slice(0, 150) }],
    };
  }
  try {
    const parsed = JSON.parse(r.stdout) as string[];
    return { contexts: Array.isArray(parsed) ? parsed : [], errors: [] };
  } catch {
    return { contexts: [], errors: [] };
  }
}

/**
 * Which REQUIRED checks are failing or still running on each PR.
 *
 * Short-circuits to nothing when no check is required — the case in this repo
 * today — so it costs zero requests unless a ruleset actually gates the merge.
 * That short-circuit is the point: an advisory check being red or pending is
 * not something anyone is waiting on.
 */
export async function fetchRequiredCheckState(
  repo: string,
  prs: { number: number; headSha?: string }[],
  requiredContexts: string[],
): Promise<Map<number, { failing: string[]; pending: string[] }>> {
  const out = new Map<number, { failing: string[]; pending: string[] }>();
  if (requiredContexts.length === 0) return out;

  const required = new Set(requiredContexts);
  await Promise.all(
    prs.map(async (pr) => {
      if (!pr.headSha) return;
      const r = await run(
        [
          "gh",
          "api",
          `repos/${repo}/commits/${pr.headSha}/check-runs?per_page=100`,
          "--jq",
          "[.check_runs[] | {name, status, conclusion}]",
        ],
        { timeoutMs: 20_000 },
      );
      if (!r.ok) return;
      try {
        const runs = JSON.parse(r.stdout) as {
          name: string;
          status: string;
          conclusion: string | null;
        }[];
        const mine = runs.filter((c) => required.has(c.name));
        const failing = mine
          .filter((c) => ["failure", "timed_out", "cancelled"].includes(c.conclusion ?? ""))
          .map((c) => c.name);
        const pending = mine.filter((c) => c.status !== "completed").map((c) => c.name);
        if (failing.length || pending.length) out.set(pr.number, { failing, pending });
      } catch {
        /* leave unset */
      }
    }),
  );
  return out;
}

export interface PrState {
  number: number;
  /** OPEN | CLOSED | MERGED */
  state: string;
  merged: boolean;
  url: string;
}

/**
 * Look up specific PRs by number, over REST.
 *
 * Anything concluding "this shipped" must ask about the PR directly rather than
 * inferring it from a PR's absence in some list.
 */
export async function fetchPrStates(
  repo: string,
  numbers: number[],
): Promise<{ states: Map<number, PrState>; errors: SourceError[] }> {
  const states = new Map<number, PrState>();
  const errors: SourceError[] = [];
  if (numbers.length === 0 || !repo.includes("/")) return { states, errors };

  const unique = [...new Set(numbers)].filter((n) => Number.isInteger(n) && n > 0);
  const results = await Promise.all(
    unique.map(async (n) => {
      const r = await run(
        ["gh", "api", `repos/${repo}/pulls/${n}`, "--jq", "{number,state,merged,html_url}"],
        { timeoutMs: 20_000 },
      );
      if (!r.ok) return null;
      try {
        const v = JSON.parse(r.stdout) as {
          number: number;
          state: string;
          merged: boolean;
          html_url: string;
        };
        return {
          number: v.number,
          state: v.state.toUpperCase(),
          merged: v.merged === true,
          url: v.html_url,
        } satisfies PrState;
      } catch {
        return null;
      }
    }),
  );

  for (const v of results) if (v) states.set(v.number, v);
  return { states, errors };
}

/**
 * A human reviewer speaking last means the ball is on this side. you or the
 * agent speaking last means it is back with the reviewer.
 */
export function whoOwes(lastCommentBy: string | null, viewer: string | null): Owed {
  if (!lastCommentBy) return "unknown";
  if (viewer && lastCommentBy === viewer) return "reviewer";
  if (AGENT_LOGINS.has(lastCommentBy)) return "reviewer";
  if (INFRA_BOTS.has(lastCommentBy)) return "unknown";
  return "me";
}

/** REST reports `mergeable: null` while GitHub is still computing — not a conflict. */
function restMergeable(p: RestPr): PullRequest["mergeable"] | null {
  if (p.mergeable === true) return "MERGEABLE";
  if (p.mergeable === false) return "CONFLICTING";
  return null;
}

function normalizeCi(raw: string | undefined): CiState {
  switch (raw) {
    case "SUCCESS":
    case "FAILURE":
    case "PENDING":
    case "ERROR":
    case "EXPECTED":
      return raw;
    default:
      return "NONE";
  }
}
