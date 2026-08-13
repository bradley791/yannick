import type { Snapshot } from "./types.ts";
import { resolveTicketForPr, type Stream } from "./join.ts";

/**
 * Work that is out of your hands.
 *
 * This is the deliberate complement to the Next queue: Next is what he can act
 * on, Blocked is what he is waiting on someone or something else for. Neither
 * list should contain the other, and together they should account for
 * everything in flight — otherwise work goes quiet and nobody notices.
 */
export type BlockedReason =
  | "awaiting-review"
  | "awaiting-rereview"
  | "awaiting-ci"
  | "awaiting-downstack"
  | "needs-input"
  | "paused"
  | "blocked-by-ticket";

export interface BlockedItem {
  ticket: string | null;
  pr: number | null;
  title: string;
  reason: BlockedReason;
  /** Short phrase for the UI: a reviewer's login, "CI", or a PR number. */
  waitingOn: string;
  /** ISO timestamp of the last movement, for an age column. */
  since: string;
  url: string | null;
  /** Local display only — never outbound. */
  checkoutPath?: string;
  /**
   * When a ticket has several PRs waiting, every one of them — oldest first.
   *
   * Present only on a grouped row. The row itself then speaks for the ticket, and
   * these are what it is standing in for.
   */
  parts?: { pr: number; title: string; url: string | null; reason: BlockedReason; waitingOn: string }[];
}

const LABEL: Record<BlockedReason, string> = {
  "awaiting-review": "waiting for review",
  "awaiting-rereview": "waiting for re-review",
  "awaiting-ci": "waiting on CI",
  "awaiting-downstack": "blocked downstack",
  "needs-input": "needs input",
  paused: "paused",
  "blocked-by-ticket": "blocked by another ticket",
};

export function blockedLabel(reason: BlockedReason): string {
  return LABEL[reason];
}

export function findBlocked(
  snapshot: Snapshot,
  streams: Stream[],
  /**
   * PRs the Next queue already offers an action on. A PR that is both behind
   * main and awaiting review is actionable — restack it — so it belongs in Next
   * only. Passing this keeps the two lists disjoint.
   */
  actionablePrs: Set<number> = new Set(),
): BlockedItem[] {
  const out: BlockedItem[] = [];
  // Without PR data there is nothing to say about what is blocked on review.
  if (snapshot.githubHealth === "failed") return out;

  // Gated per reason, not wholesale. Review state now comes from REST, so
  // "waiting for review" is always answerable; only unresolved threads and the
  // CI rollup depend on the GraphQL details call.
  const detailsKnown = snapshot.githubHealth === "ok";
  const myPrs = snapshot.pullRequests.filter((p) => p.role === "mine");

  // Which of my PRs are still open? A stack parent pointing at an open PR means
  // this one cannot land regardless of its own state.
  const openByBranch = new Map(myPrs.map((p) => [p.branch, p]));
  const streamByBranch = new Map(
    streams.filter((s) => s.checkout.branch).map((s) => [s.checkout.branch!, s]),
  );

  for (const pr of myPrs) {
    if (pr.isDraft) continue; // a draft is blocked on you, not on anyone else
    if (actionablePrs.has(pr.number)) continue; // there is something to do — see Next

    const stream = streamByBranch.get(pr.branch);
    const ticket = resolveTicketForPr(pr, snapshot, stream?.ticket);
    const title = pr.title;
    const base = {
      ticket,
      pr: pr.number,
      title,
      url: pr.graphiteUrl,
      checkoutPath: stream?.checkout.path,
    };

    // A downstack PR that hasn't landed blocks everything above it, and that
    // outranks the PR's own review state — approving this one changes nothing.
    const parentBranch = stream?.stack?.parent;
    const parentPr = parentBranch ? openByBranch.get(parentBranch) : undefined;
    if (parentPr) {
      out.push({
        ...base,
        reason: "awaiting-downstack",
        waitingOn: `#${parentPr.number}`,
        since: pr.updatedAt,
      });
      continue;
    }

    // Threads where the agent or you replied last: the reviewer owes a look.
    // Only meaningful when thread data was actually retrieved.
    const awaitingReviewer = detailsKnown
      ? pr.unresolvedThreads.filter((t) => t.owed === "reviewer")
      : [];
    if (awaitingReviewer.length > 0) {
      out.push({
        ...base,
        reason: "awaiting-rereview",
        waitingOn: `${awaitingReviewer.length} thread${awaitingReviewer.length > 1 ? "s" : ""}`,
        since: awaitingReviewer[0]!.lastCommentAt ?? pr.updatedAt,
      });
      continue;
    }

    // Only a REQUIRED check still running is something to wait on.
    //
    // The rolled-up state is not that. On #1001 the sole reason the rollup sat
    // at PENDING was `Graphite / mergeability_check`, Graphite's own bookkeeping
    // probe, which stays in_progress while a PR is stacked — every real status
    // was green. And since this repo requires no checks at all, a pending one
    // blocks nothing. FIX_CI already worked this way; Blocked did not, which is
    // how "waiting on CI" ended up on PRs that were really waiting on a review.
    if (pr.requiredPending.length > 0) {
      out.push({
        ...base,
        reason: "awaiting-ci",
        waitingOn: pr.requiredPending.slice(0, 2).join(", "),
        since: pr.updatedAt,
      });
      continue;
    }

    // Open, not approved, and nothing owed on this side: it is sitting in
    // someone's review queue. REST names the requested reviewers, so this can
    // say who rather than "a reviewer".
    const owedByMe = detailsKnown && pr.unresolvedThreads.some((t) => t.owed === "me");
    if (pr.reviewDecision !== "APPROVED" && !owedByMe) {
      out.push({
        ...base,
        reason: "awaiting-review",
        waitingOn:
          pr.requestedReviewers.length > 0
            ? pr.requestedReviewers.slice(0, 2).join(", ") +
              (pr.requestedReviewers.length > 2 ? ` +${pr.requestedReviewers.length - 2}` : "")
            : "a reviewer",
        since: pr.updatedAt,
      });
    }
  }

  // Tickets waiting on another open ticket. This is a hard dependency, so it
  // outranks the softer Linear-state reasons below.
  const listed = new Set(out.map((b) => b.ticket).filter(Boolean));
  for (const issue of snapshot.issues) {
    if (listed.has(issue.identifier) || issue.blockedBy.length === 0) continue;
    const blockers = issue.blockedBy;
    out.push({
      ticket: issue.identifier,
      pr: issue.prNumbers[0] ?? null,
      title: issue.title,
      reason: "blocked-by-ticket",
      waitingOn: blockers.map((b) => b.identifier).slice(0, 2).join(", "),
      since: issue.updatedAt,
      url: issue.url,
    });
    listed.add(issue.identifier);
  }

  // NOTE: `Needs Input` and `Paused` deliberately do NOT appear here.
  //
  // Everything above names the party being waited on — a reviewer's login, a
  // downstack PR, a blocking ticket — because it was observed: GitHub says who is requested,
  // Graphite says which PR is downstack, Linear says which ticket blocks. A Linear
  // *state* records no such thing, so such a ticket sat in Blocked "waiting on: input",
  // which names nobody and cannot be chased.
  //
  // They are self-declared statuses rather than external waits, and every ticket's
  // state is already visible in **All my tickets**. `BlockedReason` keeps both
  // variants so the type still describes the vocabulary if they come back.

  // Oldest first: the thing that has been stuck longest is the one to chase.
  return groupByTicket(out, snapshot).sort(
    (a, b) => Date.parse(a.since) - Date.parse(b.since),
  );
}

/**
 * One row per ticket.
 *
 * A stack of five PRs awaiting review is one thing to chase, with one person to
 * chase it with — one ticket filled five of sixteen rows saying the same sentence.
 * The row takes the **oldest** member's age and reason, because the sort and the
 * point of the panel are both "what has been stuck longest", and it names every
 * distinct party across the group so chasing it is still actionable.
 *
 * Rows with no ticket stay as they are: there is nothing to group them by, and
 * lumping them together would invent a relationship.
 */
function groupByTicket(items: BlockedItem[], snapshot: Snapshot): BlockedItem[] {
  const byTicket = new Map<string, BlockedItem[]>();
  const out: BlockedItem[] = [];

  for (const item of items) {
    if (!item.ticket) {
      out.push(item);
      continue;
    }
    byTicket.set(item.ticket, [...(byTicket.get(item.ticket) ?? []), item]);
  }

  for (const [ticket, group] of byTicket) {
    if (group.length === 1) {
      out.push(group[0]!);
      continue;
    }
    const oldest = [...group].sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
    const lead = oldest[0]!;
    const parties = [...new Set(oldest.map((b) => b.waitingOn))];
    const issue = snapshot.issues.find((i) => i.identifier === ticket);

    out.push({
      ...lead,
      // The ticket's own title, not one PR's: the row is about the ticket now.
      title: issue?.title ?? lead.title,
      url: issue?.url ?? lead.url,
      pr: null,
      waitingOn: parties.slice(0, 2).join(", ") + (parties.length > 2 ? ", …" : ""),
      parts: oldest
        .filter((b) => b.pr !== null)
        .map((b) => ({
          pr: b.pr!,
          title: b.title,
          url: b.url,
          reason: b.reason,
          waitingOn: b.waitingOn,
        })),
    });
  }

  return out;
}
