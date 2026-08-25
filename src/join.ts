import { DEFAULT_REPO } from "./config.ts";
import { collectSessions } from "./collect/sessions.ts";
import { attributionRoots, collectCheckouts, collectPortBlocks } from "./collect/repos.ts";
import { collectGraphite } from "./collect/graphite.ts";
import { collectSpores } from "./collect/spores.ts";
import { collectPullRequests, fetchPrStates } from "./collect/github.ts";
import { collectLinear, collectLinearByIdentifiers } from "./collect/linear.ts";
import type {
  ClaudeSession,
  Checkout,
  GraphiteBranch,
  PortBlock,
  PullRequest,
  Snapshot,
} from "./types.ts";

/**
 * A stream is how the work actually feels: one checkout, on one branch, with a
 * Claude session in it, heading for one PR and one ticket. The dashboard's lanes
 * and the CTA rules both read streams, not raw collector output.
 */
export interface Stream {
  checkout: Checkout;
  /** Most recently active session whose cwd is this checkout. */
  session: ClaudeSession | null;
  /** Other sessions in the same checkout — usually stale, occasionally a surprise. */
  otherSessions: ClaudeSession[];
  /** Ticket identifier, from the branch name or failing that the PR body. */
  ticket: string | null;
  /** The PR for this checkout's current branch, if one is open. */
  pr: PullRequest | null;
  /** Graphite stack entry for the current branch. */
  stack: GraphiteBranch | null;
}

export async function collectSnapshot(): Promise<Snapshot> {
  // Checkouts gate the Graphite read (one cache per clone), so that pair is
  // sequenced; everything else overlaps.
  // Checkouts and Linear feed PR discovery (local branches and linked PR
  // numbers are the handles that survive a flaky search index), so they go
  // first; everything independent overlaps with them.
  const [sessions, checkoutsResult, ports, linear, extraRoots] = await Promise.all([
    collectSessions(),
    collectCheckouts(),
    collectPortBlocks(),
    collectLinear(),
    attributionRoots(),
  ]);

  const repo =
    checkoutsResult.checkouts.find((c) => c.repo)?.repo ?? DEFAULT_REPO;

  const [github, graphite, spores] = await Promise.all([
    collectPullRequests(repo, {
      branches: checkoutsResult.checkouts
        .map((c) => c.branch)
        .filter((b): b is string => Boolean(b)),
      linkedPrNumbers: linear.issues.flatMap((i) => i.prNumbers),
    }),
    collectGraphite(checkoutsResult.checkouts),
    collectSpores(checkoutsResult.checkouts),
  ]);

  // Any PR that Linear links but the search did not return: ask about it
  // directly rather than assuming it closed.
  const openNumbers = new Set(github.pullRequests.map((p) => p.number));
  const unverified = [
    ...new Set(linear.issues.flatMap((i) => i.prNumbers).filter((n) => !openNumbers.has(n))),
  ];
  const linked = await fetchPrStates(repo, unverified);

  // Priority is a heavy ranking factor, so a ticket we merely reference still
  // needs its priority looked up — otherwise it scores as "no priority".
  const assigned = new Set(linear.issues.map((i) => i.identifier));
  const referenced = [
    ...new Set(
      [
        ...checkoutsResult.checkouts.map((c) => ticketFromBranch(c.branch)),
        ...github.pullRequests.flatMap((p) => [
          ticketFromBranch(p.branch),
          ticketFromText(p.title),
        ]),
      ].filter((t): t is string => Boolean(t) && !assigned.has(t!)),
    ),
  ];
  const refIssues = await collectLinearByIdentifiers(referenced);

  return {
    collectedAt: Date.now(),
    sessions: sessions.sessions,
    checkouts: checkoutsResult.checkouts,
    portBlocks: resolvePortOwnership(ports.portBlocks, checkoutsResult.checkouts, extraRoots),
    spores: spores.spores,
    sporeStatus: spores.status,
    sporeUnreadable: spores.unreadable,
    orcaReachable: checkoutsResult.orcaReachable,
    pullRequests: github.pullRequests,
    graphite: graphite.graphite,
    issues: linear.issues,
    referencedIssues: refIssues.issues,
    linkedPrStates: Object.fromEntries(
      [...linked.states].map(([n, v]) => [n, { state: v.state, merged: v.merged, url: v.url }]),
    ),
    requiredChecks: github.requiredChecks,
    githubHealth: github.health,
    viewer: github.viewer,
    linearUser: linear.linearUser,
    errors: [
      ...sessions.errors,
      ...checkoutsResult.errors,
      ...ports.errors,
      ...spores.errors.map((message) => ({ source: "spore ls", message })),
      ...github.errors,
      ...graphite.errors,
      ...linear.errors,
      ...linked.errors,
      ...refIssues.errors,
    ],
  };
}

/**
 * Attribute each listener to a checkout, then judge contention.
 *
 * A dev instance legitimately runs its services from several subdirectories of
 * one checkout (`apps/frontend`, `apps/backend`, …), so comparing raw cwds
 * reports every healthy instance as contended. Only a block spanning two
 * distinct *checkouts* is the mixed-code trap.
 */
export function resolvePortOwnership(
  blocks: PortBlock[],
  checkouts: Checkout[],
  /**
   * Directories that may own a port without being in the queue — see
   * `attributionRoots`. Retiring the parallel clones from discovery would otherwise
   * make a service still running in one unattributable, and an unattributable
   * listener reads as "not contended" two lines below. The warning would vanish
   * exactly when a leftover instance is most likely.
   */
  extraRoots: string[] = [],
): PortBlock[] {
  const paths = [...checkouts.map((c) => c.path), ...extraRoots];

  return blocks.map((block) => {
    const listeners = block.listeners.map((l) => ({
      ...l,
      checkout: l.cwd ? longestPrefix(l.cwd, paths) : null,
    }));

    // An unattributable listener (null) is not evidence of contention — it is
    // usually a process outside the source tree entirely.
    const owners = [...new Set(listeners.map((l) => l.checkout).filter(isString))];
    return { ...block, listeners, owners, contended: owners.length > 1 };
  });
}

function longestPrefix(cwd: string, paths: string[]): string | null {
  let best: string | null = null;
  for (const p of paths) {
    if (cwd === p || cwd.startsWith(`${p}/`)) {
      if (!best || p.length > best.length) best = p;
    }
  }
  return best;
}

function isString(v: string | null): v is string {
  return v !== null;
}

/** Join sessions onto checkouts by cwd. Sessions are pre-sorted newest-first. */
export function buildStreams(snapshot: Snapshot): Stream[] {
  return snapshot.checkouts.map((checkout) => {
    const mine = snapshot.sessions.filter(
      (s) => owningCheckoutPath(s.cwd, snapshot) === checkout.path,
    );
    const [session, ...rest] = mine;

    const pr =
      snapshot.pullRequests.find(
        (p) => p.role === "mine" && checkout.branch && p.branch === checkout.branch,
      ) ?? null;

    const stack =
      snapshot.graphite.find(
        (g) => g.checkoutPath === checkout.path && g.branch === checkout.branch,
      ) ?? null;

    return {
      checkout,
      session: session ?? null,
      otherSessions: rest,
      // Four sources, most reliable first. Orca's own link leads because it is
      // *recorded* rather than inferred — and because it is the only one that
      // survives the worktree naming: `orca worktree create` prefixes the git user
      // and flattens slashes, so `bradley791/bradley-ent-1303-x` defeats
      // `ticketFromBranch`, which needs the key to follow a `/`. Graphite-generated
      // names carry no key at all, and their PR titles often don't either — but
      // Linear attaches the PR to its issue, so that link is the last fallback.
      ticket:
        checkout.orca?.linearIssue ??
        ticketFromBranch(checkout.branch) ??
        ticketFromText(pr?.title ?? null) ??
        ticketFromLinkedPr(pr?.number, snapshot),
      pr,
      stack,
    };
  });
}

/**
 * The ticket a PR belongs to — one implementation, used everywhere.
 *
 * There were three of these (the queue, Blocked, the merge-queue panel) and they
 * disagreed: Blocked only consulted local checkouts and Linear attachments, so
 * #1001 showed "—" even though its branch is literally
 * `<author>/<key>-<num>-<slug>`, which carries the key plainly.
 *
 * Candidates are tried in order of authority, and the first one we actually have
 * an issue for wins — a branch can name a ticket that is not in play while
 * Linear's own attachment names one that is.
 */
export function resolveTicketForPr(
  pr: PullRequest,
  snapshot: Snapshot,
  streamTicket?: string | null,
): string | null {
  const known = new Set([
    ...snapshot.issues.map((i) => i.identifier),
    ...snapshot.referencedIssues.map((i) => i.identifier),
  ]);

  const candidates = [
    streamTicket ?? null,
    snapshot.issues.find((i) => i.prNumbers.includes(pr.number))?.identifier ?? null,
    snapshot.referencedIssues.find((i) => i.prNumbers.includes(pr.number))?.identifier ?? null,
    ticketFromBranch(pr.branch),
    ticketFromText(pr.title),
  ];

  return candidates.find((c) => c && known.has(c)) ?? candidates.find(Boolean) ?? null;
}

/**
 * Ask Linear which issue owns this PR.
 *
 * Linear attaches the PR to its issue, so this resolves the Graphite-generated
 * branches that carry no ticket key anywhere in git or GitHub.
 */
export function ticketFromLinkedPr(
  prNumber: number | undefined,
  snapshot: Snapshot,
): string | null {
  if (!prNumber) return null;
  return (
    snapshot.issues.find((i) => i.prNumbers.includes(prNumber))?.identifier ?? null
  );
}

/**
 * Branch prefixes that look like a Linear key but aren't. Graphite and ad-hoc
 * branches produce plenty of these (`pr-3756`, `fix-1234`).
 */
const NOT_TEAM_KEYS = new Set([
  "PR",
  "FIX",
  "FEAT",
  "WIP",
  "CHORE",
  "REVERT",
  "HOTFIX",
  "RELEASE",
  "TEST",
  "DEBUG",
]);

/**
 * Pull a ticket key out of free text (a PR title or body).
 *
 * Used only as a fallback for Graphite-generated branches like
 * `08-06-fix_frontend_...`, which have no key in the branch name at all.
 */
export function ticketFromText(text: string | null): string | null {
  if (!text) return null;
  const match = text.match(/\b([A-Z]{2,})-(\d+)\b/);
  if (!match) return null;
  const key = match[1]!;
  if (NOT_TEAM_KEYS.has(key)) return null;
  return `${key}-${match[2]}`;
}

/**
 * `<author>/abc-123-some-slug` -> `ABC-123`.
 *
 * Linear's own `gitBranchName` is always `<author>/<key>-<num>-<slug>`, so the
 * key must follow a `/`. That requirement alone rejects `pr-3756` on
 * rogo-infra-common, and Graphite's `08-06-fix_frontend_...` names carry no key
 * at all — both resolve via Linear's own attachment instead.
 */
export function ticketFromBranch(branch: string | null): string | null {
  if (!branch) return null;
  const match = branch.match(/\/([A-Za-z]{2,})-(\d+)(?:[-_/]|$)/);
  if (!match) return null;
  const key = match[1]!.toUpperCase();
  if (NOT_TEAM_KEYS.has(key)) return null;
  return `${key}-${match[2]}`;
}

/**
 * What to call a checkout in prose.
 *
 * Orca's label beats the directory basename, because under the worktree model the
 * basename is a *branch slug*: `08-14-fix_metering_capture_openai_cache_writes_on_
 * the_crm_autofill_path` is 66 characters, and it went into headlines, refusal
 * messages and a table column that used to hold `repo-green`.
 *
 * Falls back to the basename for a tree Orca has no record of, which is the
 * externally-created case — there is nothing better to call it.
 *
 * Still LOCAL DISPLAY ONLY: `displayName` is as local as the directory was.
 */
export function checkoutLabel(checkout: Checkout): string {
  // Every repo's canonical checkout is called "main" by Orca, so using that label
  // put four indistinguishable `main` rows in the streams table. The directory
  // basename is the repo there, and unique — which is what it always was.
  if (checkout.orca?.isMain) return checkout.name;
  const label = checkout.orca?.displayName?.trim();
  // A worktree created from a pasted link keeps the URL as its display name, and a
  // 70-character Graphite URL in the checkout column reads as a broken cell. The
  // directory is derived from the branch, which is the useful thing anyway.
  if (!label || /^https?:\/\//i.test(label)) return checkout.name;
  return label;
}

/**
 * Which checkout does this cwd belong to?
 *
 * Sessions are routinely started in a subdirectory (`repo-orange/apps/frontend`),
 * so exact-match loses them. Longest matching prefix wins, which also keeps a
 * nested checkout from being captured by its parent.
 */
export function owningCheckoutPath(cwd: string, snapshot: Snapshot): string | null {
  let best: string | null = null;
  for (const c of snapshot.checkouts) {
    if (cwd === c.path || cwd.startsWith(`${c.path}/`)) {
      if (!best || c.path.length > best.length) best = c.path;
    }
  }
  return best;
}

/**
 * Is this session mid-turn — actually doing something right now?
 *
 * One definition, used by the queue's wip chip and by every hand-off. Narrower
 * than `sessionIsActive` in actions.ts, which asks the different question of
 * whether a working tree is safe to write in and so counts `waiting` and `shell`.
 *
 * `waiting` is not progress: it is stopped, needing an answer, and it has its own
 * row and verb. `midTurn` with an idle index is the collector lagging a finished
 * tool call. `shell` and `unknown` are not evidence of anything moving.
 */
export function sessionIsWorking(session: ClaudeSession | null | undefined): boolean {
  if (!session) return false;
  return session.status === "busy" || (session.status === "idle" && session.midTurn);
}

/** Sessions not attached to any known checkout (e.g. running in ~/source itself). */
export function orphanSessions(snapshot: Snapshot): ClaudeSession[] {
  return snapshot.sessions.filter((s) => owningCheckoutPath(s.cwd, snapshot) === null);
}
