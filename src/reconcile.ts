import type { LinearIssue, PullRequest, Snapshot } from "./types.ts";
import { checkoutLabel, ticketFromBranch, ticketFromText, type Stream } from "./join.ts";

/**
 * Drift between the three systems.
 *
 * Each source is authoritative about itself and wrong about the others: Linear
 * doesn't know a PR merged, a checkout doesn't know its ticket was closed, and a
 * Graphite branch name carries no ticket at all. These are the cases that stay
 * invisible precisely because no single tool is wrong.
 */
export type DriftKind =
  | "ticket-no-branch"
  | "ticket-stale-vs-pr"
  | "branch-no-ticket"
  | "pr-no-ticket"
  | "branch-checked-out-twice";

export interface Drift {
  kind: DriftKind;
  /** One-line, imperative-adjacent statement of what is inconsistent. */
  summary: string;
  ticket?: string;
  pr?: number;
  /** Checkout path. Local-only — never send outbound. */
  checkoutPath?: string;
}

export function findDrift(snapshot: Snapshot, streams: Stream[]): Drift[] {
  const drift: Drift[] = [];
  // Every rule here reasons about what is MISSING, so all of them are unsound
  // on an incomplete PR list. Silence beats invention.
  if (snapshot.githubHealth === "failed") return drift;
  const myPrs = snapshot.pullRequests.filter((p) => p.role === "mine");

  // Tickets in a started state with no branch anywhere — either not really
  // started, or the branch lives somewhere this machine can't see.
  const branchTickets = new Set(
    [
      ...streams.map((s) => s.ticket),
      ...snapshot.graphite.map((g) => ticketFromBranch(g.branch)),
      ...myPrs.map((p) => ticketFromBranch(p.branch) ?? ticketFromText(p.title)),
    ].filter((t): t is string => Boolean(t)),
  );

  for (const issue of snapshot.issues) {
    if (issue.stateType !== "started") continue;
    if (branchTickets.has(issue.identifier)) continue;
    // Linear links a PR to this issue, so a PR exists whether or not our PR
    // collection happened to return it. Never claim "no PR anywhere" over that.
    if (issue.prNumbers.length > 0) continue;
    // A parent tracking children is expected to have no branch of its own.
    if (snapshot.issues.some((i) => i.parent === issue.identifier)) continue;
    drift.push({
      kind: "ticket-no-branch",
      ticket: issue.identifier,
      summary: `${issue.identifier} is "${issue.state}" but has no branch or PR anywhere`,
    });
  }

  // Ticket still open while every linked PR has actually landed.
  //
  // This requires POSITIVE evidence that each PR merged or closed. It used to
  // infer that from a PR being absent from `is:open author:@me`, which is wrong:
  // GitHub's search index is eventually consistent and drops open PRs from
  // results intermittently. That produced "this ticket is In Progress but its PR is
  // no longer open" while #1001 was open and awaiting review.
  for (const issue of snapshot.issues) {
    if (issue.prNumbers.length === 0) continue;

    const stillOpen = issue.prNumbers.some(
      (n) =>
        myPrs.some((p) => p.number === n) ||
        snapshot.linkedPrStates[n]?.state === "OPEN",
    );
    if (stillOpen) continue;

    // Every linked PR must be confirmed gone. An unverifiable one (lookup
    // failed, wrong repo) means we stay quiet rather than guess.
    const settled = issue.prNumbers
      .map((n) => snapshot.linkedPrStates[n])
      .filter((v): v is NonNullable<typeof v> => Boolean(v));
    if (settled.length !== issue.prNumbers.length) continue;

    const merged = settled.filter((v) => v.merged).length;
    drift.push({
      kind: "ticket-stale-vs-pr",
      ticket: issue.identifier,
      pr: issue.prNumbers[0],
      summary:
        merged > 0
          ? `${issue.identifier} is "${issue.state}" but its PR ${merged > 1 ? "have" : "has"} merged`
          : `${issue.identifier} is "${issue.state}" but its PR was closed without merging`,
    });
  }

  // A checkout doing work that maps to no ticket at all.
  for (const stream of streams) {
    if (!stream.checkout.branch) continue;
    if (stream.checkout.branch === "main") continue;
    if (stream.ticket) continue;
    // Only once there is a PR.
    //
    // A branch with no PR has been proposed to nobody, so a missing ticket costs
    // nothing yet. The old test — a session, or uncommitted files, or a PR — was
    // written when a checkout meant one of five long-lived clones. Under the
    // worktree model every scratch tree is a checkout (an investigation, a spike,
    // a branch someone handed you), each with a session sitting in it, so it fired
    // permanently on trees that will never have a ticket and never should.
    //
    // What this gives up: uncommitted work on a ticketless branch with no PR.
    // Streams still reports that as a dirty count, which is the honest place for
    // it — a row that cannot be cleared is not a call to action.
    if (!stream.pr) continue;
    drift.push({
      kind: "branch-no-ticket",
      checkoutPath: stream.checkout.path,
      pr: stream.pr?.number,
      summary: `${checkoutLabel(stream.checkout)} is on "${stream.checkout.branch}" with no ticket — Graphite-generated name?`,
    });
  }

  // NOTE: there is deliberately no branch-name comparison against Linear's
  // `branchName`. Linear generates its own slug from the issue title
  // (a long branch name truncated by the tooling)
  // which almost never matches the branch actually used
  // (a shorter one for the same ticket) even though both carry
  // the same key. Comparing them produced a false alarm on every stream. The
  // key is the join; the slug is cosmetic.

  // The same branch in two clones: edits in one are invisible to the other and
  // whichever commits second will be rebasing over itself.
  const byBranch = new Map<string, string[]>();
  for (const s of streams) {
    if (!s.checkout.branch || s.checkout.branch === "main") continue;
    byBranch.set(s.checkout.branch, [
      ...(byBranch.get(s.checkout.branch) ?? []),
      checkoutLabel(s.checkout),
    ]);
  }
  for (const [branch, names] of byBranch) {
    if (names.length < 2) continue;
    drift.push({
      kind: "branch-checked-out-twice",
      summary: `${names.join(" and ")} are both on "${branch}" — edits in one are invisible to the other`,
      ticket: ticketFromBranch(branch) ?? undefined,
    });
  }

  // Open PR with no ticket reference — the /brad-push flow wants one on every PR.
  // Skipped where a branch-no-ticket entry already covers the same PR, since
  // that is one fact about one branch, not two problems.
  const alreadyCovered = new Set(
    drift.filter((d) => d.kind === "branch-no-ticket" && d.pr).map((d) => d.pr),
  );
  // Every PR Linear has attached to SOME issue, yours or not.
  //
  // `snapshot.issues` alone was the bug. That list holds only the tickets
  // assigned to you and still open, so the moment ENT-572 was marked Done its
  // nine still-open PRs all read as ticketless in the same collect — nine drift
  // rows produced by one state change, none of them true. The attachments never
  // went anywhere; the issue moved to `referencedIssues`, which is what that list
  // is for. `rules.ts` has merged both since it was written, for this reason.
  const attachedPrs = new Set(
    [...snapshot.referencedIssues, ...snapshot.issues].flatMap((i) => i.prNumbers),
  );
  for (const pr of myPrs) {
    if (ticketFromBranch(pr.branch) ?? ticketFromText(pr.title)) continue;
    // A Linear attachment counts as a reference: the link exists, just not in git.
    if (attachedPrs.has(pr.number)) continue;
    if (alreadyCovered.has(pr.number)) continue;
    drift.push({
      kind: "pr-no-ticket",
      pr: pr.number,
      summary: `#${pr.number} has no ticket in its branch or title`,
    });
  }

  return dedupeByTicket(drift);
}

/**
 * At most one entry per ticket.
 *
 * `ticket-no-branch` and `ticket-stale-vs-pr` both render as a single
 * "update this ticket" card, so a ticket matching both produced two rows saying
 * the same thing with different ids.
 */
function dedupeByTicket(drift: Drift[]): Drift[] {
  const seen = new Set<string>();
  return drift.filter((d) => {
    if (!d.ticket) return true;
    if (seen.has(d.ticket)) return false;
    seen.add(d.ticket);
    return true;
  });
}

/** Concrete moves that would settle each kind of drift. */
export function driftSteps(d: Drift): string[] {
  switch (d.kind) {
    case "branch-no-ticket":
      return [
        d.pr
          ? `Add a ticket reference to #${d.pr}'s title or body`
          : "Create or link a Linear ticket for this branch",
        "Or confirm this is throwaway work that needs no ticket",
      ];
    case "branch-checked-out-twice":
      return [
        "Move one of them off the branch before editing either",
        "Whichever commits second will be rebasing over its own work",
      ];
    case "pr-no-ticket":
      return [
        `Add "Resolves <TICKET>" to #${d.pr}'s body`,
        "Or create the ticket if none exists",
      ];
    case "ticket-no-branch":
      return [
        `Start a branch for ${d.ticket}, or move it back to Todo`,
        "Whichever is true — it is currently claiming to be in progress",
      ];
    case "ticket-stale-vs-pr":
      return [
        `Check whether ${d.ticket} shipped`,
        `If it did, move it to Done`,
      ];
  }
}

/**
 * Issues that could actually be picked up now: unstarted, not already checked
 * out, and not waiting on another open ticket.
 *
 * Linear's "blocked by" is a real dependency — a ticket cannot be started while
 * the one it waits on is still in review — so offering it under "next" would be telling
 * you to do something he cannot do. Those move to Blocked instead.
 */
export function unstartedIssues(snapshot: Snapshot, streams: Stream[]): LinearIssue[] {
  const active = new Set(streams.map((s) => s.ticket).filter(Boolean));
  return snapshot.issues
    .filter(
      (i) =>
        // Triage counts: an un-triaged bug assigned to you still needs a
        // decision, and that decision is the work.
        (i.stateType === "unstarted" || i.stateType === "triage") &&
        !active.has(i.identifier) &&
        i.blockedBy.length === 0,
    )
    .sort((a, b) => priorityRank(a) - priorityRank(b));
}

/** Urgent(1) first, then High(2)…Low(4), with No priority(0) last. */
function priorityRank(i: LinearIssue): number {
  return i.priority === 0 ? 99 : i.priority;
}

