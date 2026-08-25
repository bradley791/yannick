import { stackMembers } from "./collect/graphite.ts";
import type { PullRequest, Snapshot } from "./types.ts";

/**
 * Who is allowed to have their branches rewritten by an automation.
 *
 * Pure, no I/O, and deliberately paranoid: every clause fails closed, because the
 * thing on the other side of this gate force-pushes. `Ownership` carries a reason
 * rather than a bare boolean so a refusal can name the branch that caused it —
 * "skipped" with no explanation is the kind of silence rule 4 exists to prevent.
 *
 * The one rule to keep in mind when editing this file: **`PullRequest.role` is not
 * ownership.** `collectPullRequests` sets `role: "mine"` for a PR authored by you
 * *or* merely attached to one of your Linear tickets, and says so in its own
 * comment — right for a queue you have to shepherd, catastrophic for something that
 * rewrites history. Authorship is `pr.author === snapshot.viewer` and nothing else.
 */
export type Ownership = { ok: true } | { ok: false; why: string };

const OK: Ownership = { ok: true };

/**
 * Automation accounts. A PR opened by your own bot is not a branch you authored,
 * and the bot may still be pushing to it.
 */
export const AGENT_LOGINS = new Set(
  (process.env.YANNICK_AGENT_LOGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);

/**
 * Optional tripwire: the login you expect to be authenticated as.
 *
 * Not the source of ownership — `snapshot.viewer` is — but a cheap way to catch
 * `gh` being logged in as somebody else, which would otherwise make every one of
 * *their* PRs look like yours. Absent by default; set `YANNICK_OWNER_LOGIN` in
 * `$STATE/env` to arm it. Deliberately not hardcoded: a login is an organisation's
 * own detail, and `hygiene.test.ts` fails on names from the local denylist.
 */
const OWNER_TRIPWIRE = (process.env.YANNICK_OWNER_LOGIN ?? "").trim() || null;

/**
 * How stale a snapshot may be before its authorship data stops counting.
 *
 * A cached ownership answer is a stale ownership answer: a PR can change hands,
 * and a branch can be deleted and recreated by someone else.
 */
export const MAX_SNAPSHOT_AGE_MS = 10 * 60_000;

/** One PR, on its own merits. */
export function prIsMine(pr: PullRequest | undefined, viewer: string | null): Ownership {
  if (!viewer) return { ok: false, why: "GitHub login unknown — cannot establish ownership" };
  if (OWNER_TRIPWIRE && OWNER_TRIPWIRE !== viewer) {
    return { ok: false, why: `authenticated as ${viewer}, expected ${OWNER_TRIPWIRE}` };
  }
  if (!pr) return { ok: false, why: "no open PR" };

  // `?? ""` upstream means an absent author arrives as the empty string. Comparing
  // it against a non-empty viewer would already refuse, but only by accident; say it.
  if (!pr.author) return { ok: false, why: `#${pr.number} has no known author` };
  if (pr.author !== viewer) return { ok: false, why: `#${pr.number} is ${pr.author}'s` };
  if (AGENT_LOGINS.has(pr.author)) return { ok: false, why: `#${pr.number} belongs to an agent` };
  if (pr.isDraft) return { ok: false, why: `#${pr.number} is a draft` };

  // A fork head cannot be pushed to, so it is never a branch to rewrite. Unknown
  // ("") is treated as a fork rather than as a match.
  if (!pr.headRepo || pr.headRepo !== pr.repo) {
    return { ok: false, why: `#${pr.number} is from a fork` };
  }
  return OK;
}

/**
 * A whole stack, which is the only unit that matters here.
 *
 * `gt submit --stack` force-pushes every branch in the stack, above and below the
 * one being fixed, so one foreign member disqualifies all of them. An empty member
 * list is a refusal too: it means the topology could not be established.
 */
export function stackIsMine(
  members: PullRequest[],
  viewer: string | null,
  health: Snapshot["githubHealth"],
): Ownership {
  if (health !== "ok") return { ok: false, why: `GitHub data is ${health}` };
  if (!members.length) return { ok: false, why: "stack has no open PRs" };

  for (const pr of members) {
    const verdict = prIsMine(pr, viewer);
    if (!verdict.ok) return verdict;
  }
  return OK;
}

/**
 * Do GitHub's base refs and Graphite's own metadata describe the same stack?
 *
 * Two independent views agreeing is what makes "every branch in the stack" a claim
 * worth anything. They can legitimately differ — Graphite tracks branches with no
 * PR, and GitHub knows nothing about local-only branches — so this compares only
 * the branches Graphite believes are reachable from the same root. A disagreement
 * means one of the two is wrong about what would get pushed, and that is a refusal.
 *
 * `gtParents` maps branch name to its Graphite parent; branches absent from it are
 * untracked and ignored.
 */
export function topologyAgrees(
  members: PullRequest[],
  gtParents: Map<string, string>,
): Ownership {
  const branches = new Set(members.map((p) => p.branch));
  const tracked = members.filter((p) => gtParents.has(p.branch));
  if (!tracked.length) return OK;

  for (const pr of tracked) {
    const gtParent = gtParents.get(pr.branch) as string;
    // The parent is either outside the stack entirely (a trunk, or a branch with no
    // open PR) or it is a member. A tracked parent that has an open PR which is NOT
    // in the member list means the two views disagree about the stack's extent.
    if (gtParent && !branches.has(gtParent)) {
      const parentHasPr = members.some((p) => p.base === gtParent);
      if (!parentHasPr && gtParents.has(gtParent)) {
        return {
          ok: false,
          why: `Graphite puts ${pr.branch} under ${gtParent}, which GitHub does not place in this stack`,
        };
      }
    }
  }
  return OK;
}

export interface OwnedStack {
  root: PullRequest;
  members: PullRequest[];
}

/**
 * Every stack in the snapshot that is entirely yours.
 *
 * Grouped by root so a caller acts on stacks, never on loose branches, and so a
 * refusal is recorded once per stack rather than once per branch.
 */
export function ownedStacks(
  snapshot: Snapshot,
  now: number,
  gtParents: Map<string, string> = new Map(),
): { owned: OwnedStack[]; refused: { root: number; why: string }[] } {
  const owned: OwnedStack[] = [];
  const refused: { root: number; why: string }[] = [];

  if (now - snapshot.collectedAt > MAX_SNAPSHOT_AGE_MS) {
    return { owned, refused: [{ root: 0, why: "snapshot is too old to judge ownership" }] };
  }

  const prs = snapshot.pullRequests;
  const seen = new Set<number>();

  for (const pr of prs) {
    if (seen.has(pr.number)) continue;
    const members = stackMembers(pr.number, prs);
    for (const m of members) seen.add(m.number);
    if (!members.length) continue;

    const root = members[0] as PullRequest;
    const mine = stackIsMine(members, snapshot.viewer, snapshot.githubHealth);
    if (!mine.ok) {
      refused.push({ root: root.number, why: mine.why });
      continue;
    }
    const agrees = topologyAgrees(members, gtParents);
    if (!agrees.ok) {
      refused.push({ root: root.number, why: agrees.why });
      continue;
    }
    owned.push({ root, members });
  }

  return { owned, refused };
}
