import { DEFAULT_REPO } from "../config.ts";
import type { LinearIssue, PullRequest, Snapshot } from "../types.ts";
import { checkoutLabel, resolveTicketForPr, sessionIsWorking, type Stream } from "../join.ts";
import {
  driftSteps,
  findDrift,
  unstartedIssues,
  type Drift,
  type DriftKind,
} from "../reconcile.ts";
import { graphitePrUrl, stackRoot } from "../collect/graphite.ts";
import {
  DEFAULT_WEIGHTS,
  type Attention,
  type CtaVerb,
  type ScoreFactor,
  type Urgency,
  type Weights,
} from "./types.ts";

/**
 * Facts -> verbs. Entirely deterministic and testable: no model runs here, and
 * the queue must be fully usable with the templated prose these produce.
 *
 * The narrator (`narrate.ts`) only rewrites `headline`/`detail`/`suggestedSteps`
 * afterwards. It can never invent, drop, or reorder an item.
 */
export function deriveAttention(
  snapshot: Snapshot,
  streams: Stream[],
  weights: Weights = DEFAULT_WEIGHTS,
): Attention[] {
  const items: Attention[] = [];
  const now = snapshot.collectedAt;
  // Referenced issues are included so priority resolves for tickets that are
  // not your own; they are never offered as work to start.
  const issuesByKey = new Map(
    [...snapshot.referencedIssues, ...snapshot.issues].map((i) => [i.identifier, i]),
  );
  const coveredPrs = new Set<number>();
  const workspace = linearWorkspace(snapshot);

  // Two clones can sit on the same branch, so PR-derived rules must run once
  // per PR, not once per stream. Prefer the checkout with uncommitted work —
  // that is where the work actually is, and the cards say "continue there".
  const byActivity = [...streams].sort((a, b) => b.checkout.dirtyCount - a.checkout.dirtyCount);

  for (const stream of byActivity) {
    const { checkout, session, ticket, pr, stack } = stream;
    const where = checkoutLabel(checkout);
    // Linear's priority for this stream's ticket feeds every item it produces.
    const issue = ticket ? issuesByKey.get(ticket) : undefined;

    // --- Sessions -------------------------------------------------------
    //
    // A session row names the PR its checkout is on, when there is one. Two
    // things follow, and both were missing: the row can link to it — "Confirm
    // the feature+json media type on PR 45696" with no way to open 45696 is half a
    // card — and `actionablePrNumbers` counts it, so the PR stops appearing in
    // Blocked as "awaiting review" while a question about it sits in Next. The
    // two lists are meant to be disjoint, and something to decide beats
    // something to wait for.
    const sessionPr = pr ? { pr: pr.number, branch: pr.branch } : {};

    if (session) {
      // A plan awaiting approval is the most specific thing we can point at.
      if (session.status === "waiting" && session.permissionMode === "plan" && session.planFile) {
        items.push(
          make({
            verb: "REVIEW_PLAN",
            urgency: "now",
            headline: `Review the plan in ${where}`,
            detail:
              `The session in ${where} is in plan mode and blocked on your approval` +
              (session.title ? `: “${session.title}”.` : "."),
            suggestedSteps: [
              `Read ${session.planFile}`,
              "Approve it, or say what to change",
            ],
            artifact: { kind: "plan", ref: session.planFile, label: "Open plan" },
            ...sessionPr,
            checkoutPath: checkout.path,
            ticket: ticket ?? undefined,
            issue,
          ticketUrl: ticketUrl(ticket, issue, workspace),
            jump: `cd ${checkout.path}`,
            facts: {
              sessionId: session.sessionId,
              status: session.status,
              permissionMode: session.permissionMode,
              planFile: session.planFile,
              title: session.title,
            },
            weights,
            movedAt: session.lastActivityAt,
            now,
          }),
        );
      } else if (session.status === "waiting") {
        // Blocked on a permission prompt. The specific prompt is not persisted
        // anywhere on disk, so the honest CTA is "go look".
        items.push(
          make({
            verb: "UNBLOCK_CLAUDE",
            urgency: "now",
            headline: `Unblock the session in ${where}`,
            detail:
              `It is waiting on you — a permission prompt or a question. ` +
              `The prompt itself isn't written to disk, so it's only visible in the session.`,
            suggestedSteps: [
              `Switch to ${where} and answer it`,
              ...(session.title ? [`Context: ${session.title}`] : []),
            ],
            artifact: { kind: "session", ref: session.sessionId, label: "Go to session" },
            checkoutPath: checkout.path,
            ...sessionPr,
            ticket: ticket ?? undefined,
            issue,
          ticketUrl: ticketUrl(ticket, issue, workspace),
            jump: `cd ${checkout.path}`,
            facts: {
              sessionId: session.sessionId,
              status: session.status,
              permissionMode: session.permissionMode,
              lastPrompt: session.lastAssistantText,
            },
            weights,
            movedAt: session.lastActivityAt,
            now,
          }),
        );
      } else if (session.status === "idle" && !session.midTurn) {
        // Finished its turn and left the ball with you. `away_summary` is
        // the model's own account of what it did and what is next.
        //
        // This card is *context only*: it can ride along on a PR row for the
        // same branch, and `dropUnfoldedRecaps` deletes it otherwise. See the
        // comment there for why it stopped being a row of its own.
        const recap = session.awaySummary ?? session.lastAssistantText;
        const pending = session.todos.filter((t) => t.status !== "completed");

        // An idle session with no recap, no closing message and no todos tells
        // us nothing — it is usually just a terminal someone left open. Emitting
        // a card for it manufactures a task out of missing information, and the
        // narrator then dresses the emptiness up as something that sounds real
        // ("Re-establish state on the ticket"). Say nothing instead.
        //
        // Uncommitted work in such a checkout is still visible in Streams as a
        // dirty count, which is the honest place for it.
        //
        // Scoped to the card, not the stream: this checkout's PR still deserves
        // its own items.
        if (recap || pending.length > 0) {
          items.push(
            make({
              verb: "RESUME_CLAUDE",
              urgency: "soon",
              headline: `Pick up where ${where} left off`,
              // `recap` is non-null here by the guard above; the fallback exists
              // only for the todos-without-recap case.
              detail: recap
                ? truncate(recap, 260)
                : `${pending.length} todo(s) left from the last session in ${where}.`,
              suggestedSteps: [
                ...(pending.length
                  ? [`${pending.length} todo(s) left, next: ${pending[0]!.subject}`]
                  : []),
                `Continue in ${where}`,
              ],
              artifact: { kind: "session", ref: session.sessionId, label: "Go to session" },
              checkoutPath: checkout.path,
              ...sessionPr,
              ticket: ticket ?? undefined,
              issue,
          ticketUrl: ticketUrl(ticket, issue, workspace),
              jump: `cd ${checkout.path}`,
              facts: {
                sessionId: session.sessionId,
                status: session.status,
                awaySummary: session.awaySummary,
                todos: session.todos,
              },
              weights,
              movedAt: session.lastActivityAt,
              now,
            }),
          );
        }
      }
    }

    if (!pr) continue;
    // Another checkout on the same branch already produced this PR's items.
    if (coveredPrs.has(pr.number)) continue;
    coveredPrs.add(pr.number);

    // --- PR state -------------------------------------------------------
    const owedThreads = pr.unresolvedThreads.filter((t) => t.owed === "me");
    if (owedThreads.length > 0) {
      const first = owedThreads[0]!;
      const paths = [...new Set(owedThreads.map((t) => t.path).filter(Boolean))];
      items.push(
        make({
          verb: "WRITE_CODE",
          urgency: "now",
          // Fixed wording on purpose, and the narrator may not rewrite it: what
          // the change is about is the PR title on the line below, and what the
          // specific comment says is in the steps.
          headline: `Resolve comments on #${pr.number}`,
          detail:
            `${first.lastCommentBy ?? "A reviewer"} commented last on ` +
            `${paths.length === 1 ? paths[0] : `${paths.length} files`} and is waiting.` +
            (checkout.dirtyCount > 0
              ? ` ${where} already has uncommitted work on this branch, so continue there.`
              : ""),
          suggestedSteps: [
            ...paths.slice(0, 2).map((p) => `Address the comment in ${p}`),
            checkout.dirtyCount > 0
              ? `Continue in ${where} — it is already on this branch`
              : `Check out ${pr.branch} in ${where}`,
            "Reply in the thread and resolve it",
          ].slice(0, 3),
          artifact: { kind: "thread", ref: pr.graphiteUrl, label: `Open #${pr.number}` },
          checkoutPath: checkout.path,
          ticket: ticket ?? undefined,
          issue,
          ticketUrl: ticketUrl(ticket, issue, workspace),
          pr: pr.number,
          branch: pr.branch,
          jump: `cd ${checkout.path}`,
          facts: {
            pr: pr.number,
            branch: pr.branch,
            threads: owedThreads,
            dirtyFiles: checkout.dirtyFiles,
          },
          weights,
          movedAt: Date.parse(first.lastCommentAt ?? pr.updatedAt),
          now,
        }),
      );
    }

    // DIRTY is GitHub's merge-state word for the same thing, and the two do not
    // always arrive together.
    if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") {
      items.push(
        make({
          verb: "RESOLVE_CONFLICT",
          urgency: "now",
          headline: `Resolve conflicts on #${pr.number}`,
          detail: `#${pr.number} conflicts with ${pr.base} and cannot merge until that is resolved.`,
          suggestedSteps: [
            `In ${where}, run gt sync then gt restack`,
            "Resolve the conflicts and resubmit",
          ],
          artifact: { kind: "pr", ref: pr.graphiteUrl, label: `Open #${pr.number}` },
          checkoutPath: checkout.path,
          ticket: ticket ?? undefined,
          issue,
          ticketUrl: ticketUrl(ticket, issue, workspace),
          pr: pr.number,
          branch: pr.branch,
          jump: `cd ${checkout.path}`,
          facts: {
            pr: pr.number,
            branch: pr.branch,
            mergeable: pr.mergeable,
            mergeStateStatus: pr.mergeStateStatus,
            githubUrl: pr.url,
          },
          weights,
          movedAt: Date.parse(pr.updatedAt),
          now,
        }),
      );
    }

    // Only a REQUIRED check failing blocks a merge. GitHub literally labels the
    // rest "Check not required to succeed to merge into main", and this repo's
    // rulesets require review, not checks — so a red advisory check is not a
    // task. If a ruleset later gates on checks, this starts firing again on its
    // own.
    if (pr.requiredFailures.length > 0) {
      items.push(
        make({
          verb: "FIX_CI",
          urgency: "soon",
          headline: `Required check failing on #${pr.number}`,
          detail:
            `${pr.requiredFailures.join(", ")} ${pr.requiredFailures.length > 1 ? "are" : "is"} ` +
            `required to merge #${pr.number} and currently failing.`,
          suggestedSteps: [
            `Open ${pr.requiredFailures[0]} on #${pr.number}`,
            `Reproduce in ${where}`,
          ],
          // Graphite, like every other PR link — it surfaces check status on the
          // PR page. The raw GitHub checks URL stays in facts for `why`.
          artifact: { kind: "pr", ref: pr.graphiteUrl, label: `Open #${pr.number}` },
          checkoutPath: checkout.path,
          ticket: ticket ?? undefined,
          issue,
          ticketUrl: ticketUrl(ticket, issue, workspace),
          pr: pr.number,
          branch: pr.branch,
          jump: `cd ${checkout.path}`,
          facts: {
            pr: pr.number,
            branch: pr.branch,
            ci: pr.ci,
            requiredFailures: pr.requiredFailures,
            checksUrl: `${pr.url}/checks`,
          },
          weights,
          movedAt: Date.parse(pr.updatedAt),
          now,
        }),
      );
    }

    // NOTE: there is deliberately no "restack" or "behind main" item.
    //
    // Being behind main is not a blocker here: this repo has no branch
    // protection requiring an up-to-date branch and no merge queue, and every
    // BEHIND PR still reports mergeable: MERGEABLE. The goal is a mergeable PR,
    // so only things that actually block a merge earn a row — failing CI,
    // conflicts, and review threads owed a reply.


    // A draft PR of your own: in flight, nobody blocked on it, and it used to
    // fall through every list — Blocked skips drafts because no one else is
    // waiting, and none of the other verbs apply until it is published. Low
    // rank, but it should never be invisible.
    if (pr.isDraft && !pr.inMergeQueue) {
      items.push(
        make({
          verb: "FINISH_DRAFT",
          urgency: "later",
          headline: `Finish draft #${pr.number}`,
          detail: `${pr.title} is still a draft, so no one is reviewing it yet.`,
          suggestedSteps: [`Mark #${pr.number} ready for review when it is done`],
          artifact: { kind: "pr", ref: pr.graphiteUrl, label: `Open #${pr.number}` },
          checkoutPath: checkout.path,
          jump: `cd ${checkout.path}`,
          ticket: ticket ?? undefined,
          issue,
          ticketUrl: ticketUrl(ticket, issue, workspace),
          pr: pr.number,
          branch: pr.branch,
          facts: { pr: pr.number, isDraft: true, ci: pr.ci },
          weights,
          movedAt: Date.parse(pr.updatedAt),
          now,
        }),
      );
    }

    // Ready to merge. Deliberately does NOT require mergeStateStatus === CLEAN:
    // BEHIND is the normal state here and merges fine, so requiring CLEAN meant
    // this never fired. What matters is approved, not conflicting, nothing owed.
    //
    // Thread state comes from the GraphQL details call, so without it we cannot
    // honestly say "nothing is outstanding" — stay quiet rather than urge a
    // merge on incomplete information.
    if (
      snapshot.githubHealth === "ok" &&
      // Already in Graphite's merge queue: it lands on its own, so there is
      // nothing to tell anyone to do. It shows in its own panel instead.
      !pr.inMergeQueue &&
      pr.reviewDecision === "APPROVED" &&
      pr.mergeable !== "CONFLICTING" &&
      pr.mergeStateStatus !== "DIRTY" &&
      pr.unresolvedThreads.length === 0 &&
      !pr.isDraft
    ) {
      items.push(
        make({
          verb: "MERGE",
          urgency: "soon",
          headline: `Merge #${pr.number} — it is ready`,
          detail:
            `Approved, no conflicts, and no unresolved threads: ${pr.title}. ` +
            `Merging it also unblocks anything stacked above it.`,
          suggestedSteps: [`Merge #${pr.number} in Graphite`],
          artifact: { kind: "pr", ref: pr.graphiteUrl, label: `Open #${pr.number}` },
          checkoutPath: checkout.path,
          ticket: ticket ?? undefined,
          issue,
          ticketUrl: ticketUrl(ticket, issue, workspace),
          pr: pr.number,
          branch: pr.branch,
          facts: { pr: pr.number, reviewDecision: pr.reviewDecision, githubUrl: pr.url },
          weights,
          movedAt: Date.parse(pr.updatedAt),
          now,
        }),
      );
    }
  }

  // --- My PRs with no local checkout -------------------------------------
  //
  // PR rules used to run only inside the stream loop, so a PR whose branch is
  // not checked out anywhere produced nothing at all — #1001 sat with four
  // unresolved threads from a reviewer and the queue said nothing. A PR does
  // not stop needing attention because there is no working copy of it here.
  //
  // The checkout only ever added context (a jump target, dirty-file hints), so
  // these get the same rules with that context absent.
  for (const pr of snapshot.pullRequests) {
    if (pr.role !== "mine" || coveredPrs.has(pr.number)) continue;

    // Prefer whichever candidate we actually have an issue for. #1001's branch
    // may name one team's key while Linear attaches it to another — the attachment is
    // the one that carries a priority worth ranking on.
    const ticket = resolveTicketForPr(pr, snapshot);
    const issue = ticket ? issuesByKey.get(ticket) : undefined;

    const owed = pr.unresolvedThreads.filter((t) => t.owed === "me");
    if (owed.length > 0) {
      const first = owed[0]!;
      const paths = [...new Set(owed.map((t) => t.path).filter(Boolean))];
      items.push(
        make({
          verb: "WRITE_CODE",
          urgency: "now",
          // Fixed wording on purpose, and the narrator may not rewrite it: what
          // the change is about is the PR title on the line below, and what the
          // specific comment says is in the steps.
          headline: `Resolve comments on #${pr.number}`,
          detail:
            `${first.lastCommentBy ?? "A reviewer"} commented last on ` +
            `${paths.length === 1 ? paths[0] : `${paths.length} files`} and is waiting. ` +
            `No checkout is on ${pr.branch}, so this needs one first.`,
          suggestedSteps: [
            ...paths.slice(0, 2).map((f) => `Address the comment in ${f}`),
            `Check out ${pr.branch} in a free checkout`,
          ].slice(0, 3),
          artifact: { kind: "thread", ref: pr.graphiteUrl, label: `Open #${pr.number}` },
          ticket: ticket ?? undefined,
          issue,
          ticketUrl: ticketUrl(ticket, issue, workspace),
          pr: pr.number,
          branch: pr.branch,
          facts: { pr: pr.number, threads: owed, branch: pr.branch, noCheckout: true },
          weights,
          movedAt: Date.parse(first.lastCommentAt ?? pr.updatedAt),
          now,
        }),
      );
    }

    if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") {
      items.push(
        make({
          verb: "RESOLVE_CONFLICT",
          urgency: "now",
          headline: `Resolve conflicts on #${pr.number}`,
          detail: `#${pr.number} conflicts with ${pr.base} and cannot merge until that is resolved.`,
          suggestedSteps: [`Check out ${pr.branch}`, "Resolve the conflicts and resubmit"],
          artifact: { kind: "pr", ref: pr.graphiteUrl, label: `Open #${pr.number}` },
          ticket: ticket ?? undefined,
          issue,
          ticketUrl: ticketUrl(ticket, issue, workspace),
          pr: pr.number,
          branch: pr.branch,
          facts: { pr: pr.number, mergeable: pr.mergeable, branch: pr.branch, noCheckout: true },
          weights,
          movedAt: Date.parse(pr.updatedAt),
          now,
        }),
      );
    }


    // A draft PR of your own: in flight, nobody blocked on it, and it used to
    // fall through every list — Blocked skips drafts because no one else is
    // waiting, and none of the other verbs apply until it is published. Low
    // rank, but it should never be invisible.
    if (pr.isDraft && !pr.inMergeQueue) {
      items.push(
        make({
          verb: "FINISH_DRAFT",
          urgency: "later",
          headline: `Finish draft #${pr.number}`,
          detail: `${pr.title} is still a draft, so no one is reviewing it yet.`,
          suggestedSteps: [`Mark #${pr.number} ready for review when it is done`],
          artifact: { kind: "pr", ref: pr.graphiteUrl, label: `Open #${pr.number}` },
          ticket: ticket ?? undefined,
          issue,
          ticketUrl: ticketUrl(ticket, issue, workspace),
          pr: pr.number,
          branch: pr.branch,
          facts: { pr: pr.number, isDraft: true, ci: pr.ci },
          weights,
          movedAt: Date.parse(pr.updatedAt),
          now,
        }),
      );
    }

    if (
      snapshot.githubHealth === "ok" &&
      // Already in Graphite's merge queue: it lands on its own, so there is
      // nothing to tell anyone to do. It shows in its own panel instead.
      !pr.inMergeQueue &&
      pr.reviewDecision === "APPROVED" &&
      pr.mergeable !== "CONFLICTING" &&
      pr.mergeStateStatus !== "DIRTY" &&
      pr.unresolvedThreads.length === 0 &&
      !pr.isDraft
    ) {
      items.push(
        make({
          verb: "MERGE",
          urgency: "now",
          headline: `Merge #${pr.number} — it is ready`,
          detail:
            `Approved, no conflicts, and no unresolved threads: ${pr.title}. ` +
            `Merging it also unblocks anything stacked above it.`,
          suggestedSteps: [`Merge #${pr.number} in Graphite`],
          artifact: { kind: "pr", ref: pr.graphiteUrl, label: `Open #${pr.number}` },
          ticket: ticket ?? undefined,
          issue,
          ticketUrl: ticketUrl(ticket, issue, workspace),
          pr: pr.number,
          branch: pr.branch,
          facts: {
            pr: pr.number,
            branch: pr.branch,
            reviewDecision: pr.reviewDecision,
            mergeStateStatus: pr.mergeStateStatus,
            author: pr.author,
          },
          weights,
          movedAt: Date.parse(pr.updatedAt),
          now,
        }),
      );
    }

    if (pr.requiredFailures.length > 0) {
      items.push(
        make({
          verb: "FIX_CI",
          urgency: "soon",
          headline: `Required check failing on #${pr.number}`,
          detail:
            `${pr.requiredFailures.join(", ")} ${pr.requiredFailures.length > 1 ? "are" : "is"} ` +
            `required to merge #${pr.number} and currently failing.`,
          suggestedSteps: [`Open ${pr.requiredFailures[0]} on #${pr.number}`],
          artifact: { kind: "pr", ref: pr.graphiteUrl, label: `Open #${pr.number}` },
          ticket: ticket ?? undefined,
          issue,
          ticketUrl: ticketUrl(ticket, issue, workspace),
          pr: pr.number,
          branch: pr.branch,
          facts: {
            pr: pr.number,
            branch: pr.branch,
            requiredFailures: pr.requiredFailures,
            checksUrl: `${pr.url}/checks`,
            noCheckout: true,
          },
          weights,
          movedAt: Date.parse(pr.updatedAt),
          now,
        }),
      );
    }
  }

  // --- Other people's PRs ------------------------------------------------
  // One item per PR. Stack collapsing below merges the ones that belong to a
  // single stack; PRs that merely share an author stay separate, because
  // reviewing two unrelated changes is two pieces of work.
  //
  // Two kinds are skipped, both because the request outlives the need:
  //
  //  - **Drafts.** GitHub lets a review be requested on one, and requests on
  //    drafts do arrive that way — but a draft is not ready to read, and
  //    reviewing work still being rewritten wastes both people's time. The row
  //    appears when it is marked ready, which is the author's signal.
  //  - **Already approved.** GitHub leaves the request standing after someone
  //    else approves, so a PR kept asking after it was approved. The PR has
  //    what it needs; a second opinion is optional, and optional is not a queue.
  //
  // Both are positive evidence. A PR whose review state we could not read has a
  // null decision and keeps its row, so a degraded fetch never hides a review.
  for (const pr of snapshot.pullRequests.filter(
    (p) => p.role === "toReview" && !p.isDraft && p.reviewDecision !== "APPROVED",
  )) {
    items.push(
      make({
        verb: "REVIEW_PR",
        urgency: "now",
        // The author is appended by `withAuthor` rather than written in, so the
        // templated and the narrated headline end the same way.
        headline: `Review #${pr.number}`,
        detail: `${pr.author} is waiting on your review: ${pr.title}`,
        suggestedSteps: [`Review #${pr.number}`, "Approve or request changes"],
        artifact: { kind: "pr", ref: pr.graphiteUrl, label: `Open #${pr.number}` },
        pr: pr.number,
        branch: pr.branch,
        extraFactors: [
          {
            name: "blocking-others",
            points: 12,
            note: `${pr.author} is waiting on this review`,
          },
        ],
        facts: {
          pr: pr.number,
          branch: pr.branch,
          author: pr.author,
          title: pr.title,
          url: pr.graphiteUrl,
          updatedAt: pr.updatedAt,
        },
        weights,
        movedAt: Date.parse(pr.updatedAt),
        now,
      }),
    );
  }

  // --- Drift -------------------------------------------------------------
  //
  // Drift where the only move is *telling Linear about it* — a ticket in the wrong
  // state, a ticket with nothing to show, a PR or branch carrying no ticket
  // reference — no longer earns a queue row. It is bookkeeping, not a blocker:
  // nothing is waiting on it, and "Post status update on a ticket" or "Link a
  // ticket to #48134" sitting among real work is a chore the board invented.
  // Plenty of branches are deliberately ticketless, so that row was mostly wrong
  // as well as unasked-for.
  //
  // It is not lost. Every drift still shows in the **Drift** panel, which is where
  // a discrepancy between the three systems belongs, so the queue row was pure
  // duplication of something already on screen.
  //
  // `branch-checked-out-twice` is the one that stays: two trees on one branch is a
  // live hazard — the second to commit rebases over its own work — not a record to
  // tidy up.
  const BOOKKEEPING: DriftKind[] = [
    "ticket-stale-vs-pr",
    "ticket-no-branch",
    "branch-no-ticket",
    "pr-no-ticket",
  ];
  for (const d of findDrift(snapshot, streams)) {
    if (BOOKKEEPING.includes(d.kind)) continue;
    const issue = d.ticket ? issuesByKey.get(d.ticket) : undefined;
    items.push(
      make({
        verb: "RECONCILE",
        urgency: "later",
        headline: reconcileHeadline(d),
        detail: d.summary,
        suggestedSteps: driftSteps(d),
        // Point at whatever is most actionable: the ticket, else the PR that
        // needs the reference added, else the checkout as a last resort.
        artifact: issue
          ? { kind: "ticket", ref: issue.url, label: `Open ${issue.identifier}` }
          : d.pr
            ? {
                kind: "pr",
                ref:
                  snapshot.pullRequests.find((p) => p.number === d.pr)?.graphiteUrl ??
                  graphitePrUrl(DEFAULT_REPO, d.pr),
                label: `Open #${d.pr}`,
              }
            : { kind: "ticket", ref: d.ticket ?? d.checkoutPath ?? "", label: "Inspect" },
        checkoutPath: d.checkoutPath,
        ticket: d.ticket,
        pr: d.pr,
        issue,
        ticketUrl: ticketUrl(d.ticket ?? null, issue, workspace),
        facts: { drift: d, issue: issue ?? null },
        weights,
        movedAt: issue ? Date.parse(issue.updatedAt) : now,
        now,
      }),
    );
  }

  // --- Ports: silent corruption, always surfaced -------------------------
  for (const block of snapshot.portBlocks.filter((b) => b.contended)) {
    items.push(
      make({
        verb: "PORT_CONFLICT",
        urgency: "now",
        headline: `Port block ${block.index} is serving two checkouts`,
        detail:
          `Ports in instance block ${block.index} are owned by ${block.owners.length} different ` +
          `checkouts, so the app there may be serving mixed code from two branches with no error shown.`,
        suggestedSteps: [
          "Identify the stray service and stop it",
          "Relaunch the instance on a free block",
        ],
        artifact: { kind: "ports", ref: String(block.index), label: "Show listeners" },
        facts: { block },
        weights,
        movedAt: now,
        now,
      }),
    );
  }

  // --- New work ----------------------------------------------------------
  for (const issue of unstartedIssues(snapshot, streams).slice(0, 5)) {
    const triage = issue.stateType === "triage";
    items.push(
      make({
        verb: "START_TICKET",
        urgency: "later",
        headline: triage ? `Triage ${issue.identifier}` : `Start ${issue.identifier}`,
        detail: triage
          ? `${issue.title} — ${issue.priorityName}, still in Triage and assigned to you.`
          : `${issue.title} — ${issue.priorityName}${issue.project ? `, ${issue.project}` : ""}`,
        suggestedSteps: triage
          ? [
              `Decide whether ${issue.identifier} is real and yours`,
              `Move it out of Triage into Todo or reject it`,
            ]
          : [
              issue.branchName
                ? `Create branch ${issue.branchName} in a free checkout`
                : `Pick a free checkout and branch for ${issue.identifier}`,
              `Move ${issue.identifier} to In Progress`,
            ],
        artifact: { kind: "ticket", ref: issue.url, label: `Open ${issue.identifier}` },
        ticket: issue.identifier,
        issue,
        ticketUrl: issue.url,
        facts: { issue },
        weights,
        movedAt: Date.parse(issue.updatedAt),
        now,
      }),
    );
  }

  // Every row that names a PR gets that PR's own title as its subtitle, and
  // declares which blocker it is. Done once here rather than at each of the
  // eleven places a PR item is built, so a new PR rule cannot forget either.
  const titles = new Map(snapshot.pullRequests.map((p) => [p.number, p.title]));
  // Authors only for PRs that are not your: on his own rows the name would
  // be noise, and on a review row it is the person waiting.
  const authors = new Map(
    snapshot.pullRequests.filter((p) => p.role === "toReview").map((p) => [p.number, p.author]),
  );
  const titled = items.map((item) => {
    if (!item.pr) return item;
    return {
      ...item,
      subtitle: item.subtitle ?? titles.get(item.pr),
      author: item.author ?? authors.get(item.pr),
      blockers: item.blockers ?? (BLOCKER_NOUN.has(item.verb) ? [item.verb] : undefined),
    };
  });

  // Rank first, then score. The deadline floor can lift an item's rank above
  // what its score alone would give, and a 9 sitting below a 7 makes the number
  // look arbitrary — the displayed rank has to be the thing that orders the list.
  //
  // The three collapses run narrowest first: blockers on one PR become one row,
  // then that row absorbs the session in its checkout, then whole stacks group.
  // Each pass skips what an earlier one merged, so nothing is folded twice and no
  // context is thrown away.
  const collapsed = collapseRepeats(
    dropUnfoldedRecaps(collapseStreamWork(collapsePrWork(titled), streams)),
    snapshot.pullRequests,
  );

  // Last, after every collapse, so a merged row cannot lose the name: a review
  // row is a person waiting, and the headline says who.
  const named = collapsed.map((item) =>
    item.author ? { ...item, headline: withAuthor(item.headline, item.author) } : item,
  );
  return markWorking(named, streams).sort((a, b) => b.rank - a.rank || b.score - a.score);
}

/**
 * A recap is context, not an errand.
 *
 * `Pick up where ask-rogo-orca left off` and `Resume ENT-608: watch CI, then PR 3`
 * were two of four rows on the board, and neither was a move: the first was a
 * terminal left open on a finished conversation, the second was the session's own
 * account of work whose next step — CI finishing — nothing here can do. An
 * `away_summary` says what happened, not what is owed, so a row built from one
 * reads as a task while asking for nothing.
 *
 * `workIsDone()` used to silence the worst of these on positive evidence that the
 * ticket was closed and the branch pushed. It was not enough: an *open* ticket
 * with a recap is the common case, and it was noise too.
 *
 * So the card is now only ever a passenger. `collapseStreamWork` folds it into a
 * PR row on the same branch — where it earns its keep, saying "the session in
 * -blue is already on this" under an imperative that is really owed — and
 * anything that did not fold is dropped here. Nothing is hidden by it: the
 * session, its status and its checkout's dirty count are all in Streams, which
 * is where a thing that is not a task belongs.
 *
 * Only the idle-recap verb. A session that is `waiting` is asking a question
 * right now, and a plan awaiting approval is blocked on you — those are moves,
 * and they still get their own rows.
 */
const dropUnfoldedRecaps = (items: Attention[]): Attention[] =>
  items.filter((item) => item.verb !== "RESUME_CLAUDE");

/**
 * Flag the rows something is moving on right now.
 *
 * A hand-off, or you himself, leaves a session mid-turn on a branch. Until it
 * finishes, the row still says "resolve comments on #1001" and reads as
 * untouched — so the board shows that it is being worked on rather than making him
 * remember which ones he already handed off.
 *
 * Matched on branch first: the work is the branch, wherever it is checked out.
 *
 * What counts as working is narrow, and `midTurn` alone is not it. A pending
 * permission prompt is mid-turn *by construction* — the transcript's last row is a
 * tool_use with no result — so `busy || midTurn` put a spinner on the very row
 * that means "this is blocked on you", which is the opposite of the truth. A
 * `waiting` session is never progress. Nor is `shell`, or `unknown`: neither is
 * evidence of anything moving, and unknown must never read as a claim.
 */
function markWorking(items: Attention[], streams: Stream[]): Attention[] {
  const busy = streams.filter((s) => sessionIsWorking(s.session));
  if (busy.length === 0) return items;

  return items.map((item) => {
    const stream = busy.find(
      (s) =>
        (item.branch && s.checkout.branch === item.branch) ||
        (item.checkoutPath && s.checkout.path === item.checkoutPath),
    );
    if (!stream) return item;
    return {
      ...item,
      working: {
        checkout: checkoutLabel(stream.checkout),
        lastActivityAt: stream.session!.lastActivityAt,
      },
    };
  });
}

/**
 * A review headline names the person waiting on it.
 *
 * Appended rather than written into the template, because the narrator rewrites
 * headlines and kept dropping it — "Review #1001 provider cost metering" told
 * you nothing about whose afternoon was blocked. Idempotent by inspection, so
 * prose that already names them (a grouped "Review <author>'s stack") is
 * left alone instead of saying it twice.
 */
export function withAuthor(headline: string, author: string): string {
  return headline.includes(author) ? headline : `${headline} (${author})`;
}

/**
 * Every PR the queue offers an action on, including members of grouped cards.
 *
 * Used to keep Next and Blocked disjoint: if there is something to do about a
 * PR, it belongs in Next, not in the list of things being waited on.
 */
export function actionablePrNumbers(items: Attention[]): Set<number> {
  const out = new Set<number>();
  for (const item of items) {
    if (item.pr) out.add(item.pr);
    for (const link of item.links ?? []) {
      const n = Number(link.label.replace(/^#/, ""));
      if (Number.isInteger(n)) out.add(n);
    }
  }
  return out;
}

/**
 * Verbs where several PRs in ONE STACK are genuinely a single piece of work.
 *
 * Grouping is per stack and never across stacks. Restacking a five-PR stack is
 * one bottom-up pass; two unrelated PRs failing CI are two separate
 * investigations and deserve their own rows. Items with no PR never group —
 * there is no stack for them to belong to.
 */
const STACK_COLLAPSIBLE: Partial<Record<CtaVerb, { noun: string; verb: string }>> = {
  MERGE: { noun: "PRs", verb: "Merge" },
  FIX_CI: { noun: "PRs", verb: "Fix CI on" },
  REVIEW_PR: { noun: "PRs", verb: "Review" },
  // Comments across one stack are one pass too: check out each branch in turn,
  // fix, and submit the stack once. Three rows for #1001 → #1001 → #1001 read
  // as three errands when it is a single sitting.
  WRITE_CODE: { noun: "PRs", verb: "Resolve comments on" },
  // A stack is drafted as a unit and published as one — six rows saying "finish
  // draft #4572x" was the single worst offender on the board.
  FINISH_DRAFT: { noun: "drafts", verb: "Finish" },
};

export function collapseRepeats(items: Attention[], prs: PullRequest[] = []): Attention[] {
  const out: Attention[] = [];
  // Key on (verb, stack root): same chore, same stack.
  const groups = new Map<string, Attention[]>();

  for (const item of items) {
    // A row that merged two *blockers* keeps its own row: a stack summary can only
    // name one kind of work, and folding "conflicts, comments" into "resolve
    // comments on the stack" would hide the conflict.
    //
    // A row that absorbed a *session* may still join — a session is context, not a
    // blocker, and it is carried onto the group below.
    if (!STACK_COLLAPSIBLE[item.verb] || !item.pr || item.facts.mergedPr) {
      out.push(item);
      continue;
    }
    const key = `${item.verb}:${stackRoot(item.pr, prs)}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }

  for (const [key, group] of groups) {
    if (group.length === 1) {
      out.push(group[0]!);
      continue;
    }
    const [verbKey, rootKey] = key.split(":") as [CtaVerb, string];
    const label = STACK_COLLAPSIBLE[verbKey]!;
    const best = group.reduce((a, b) => (b.score > a.score ? b : a));
    // Bottom-up: the order a stack actually has to be dealt with in.
    const ordered = [...group].sort((a, b) => (a.pr ?? 0) - (b.pr ?? 0));
    const ticket = ordered.find((g) => g.ticket)?.ticket;
    const authors = [...new Set(ordered.map((g) => g.author).filter(Boolean))] as string[];
    const scope = ticket ? `${ticket} ` : "";
    // A member that absorbed a session brings that context with it.
    const inFlight = ordered
      .find((g) => g.facts.mergedStream)
      ?.checkoutPath?.split("/")
      .pop();

    out.push({
      ...best,
      // The stack root identifies the group, so the id is stable across refreshes.
      id: `${verbKey.toLowerCase().replace(/_/g, "-")}-stack-${rootKey}`,
      // A review stack belongs to a person, so say whose rather than appending
      // their name to a "(3 PRs)" count and ending up with two parentheticals.
      headline:
        authors.length === 1
          ? `${label.verb} ${authors[0]}'s ${scope}stack (${group.length} ${label.noun})`
          : `${label.verb} the ${scope}stack (${group.length} ${label.noun})`,
      author: authors.length ? authors.join(", ") : undefined,
      // One PR's title would misdescribe a row that covers several; the chips
      // name every member instead.
      subtitle: undefined,
      detail:
        `${ordered.map((g) => `#${g.pr}`).join(" → ")} are one stack, so this is a single pass bottom-up.` +
        (inFlight ? ` A session in ${inFlight} is already working in it.` : ""),
      suggestedSteps: ordered.slice(0, 3).map((g) => g.headline),
      // Prefer a member that is actually checked out somewhere, so cmux lands
      // where the work is rather than wherever the top-scoring row happened to be.
      checkoutPath: ordered.find((g) => g.checkoutPath)?.checkoutPath ?? best.checkoutPath,
      jump: ordered.find((g) => g.jump)?.jump ?? best.jump,
      pr: undefined,
      // A stack's branches differ; the group speaks for all of them, so it claims
      // none. The hand-off resolves branches from the chips instead.
      branch: undefined,
      ticket,
      rank: best.rank,
      score: best.score,
      // Whatever any member was blocked on, and whatever any of them has moving,
      // belongs to the row that now stands for all of them — or the buttons and
      // the wip chip vanish on collapse.
      blockers: [...new Set(ordered.flatMap((g) => g.blockers ?? []))] as CtaVerb[],
      working: ordered.find((g) => g.working)?.working,
      factors: [
        ...best.factors,
        { name: "stack", points: 0, note: `${group.length} PRs in one stack` },
      ],
      links: ordered.map((g) => ({ label: `#${g.pr}`, url: g.artifact.ref })),
      facts: { groupedStack: key, members: ordered.map((g) => g.facts) },
    });
  }

  return out;
}

/**
 * The things that can block one PR, each with the noun it gets on a merged row,
 * in the order they have to be dealt with.
 *
 * Conflicts first: a rebase rewrites the commits everything else lands on, so
 * fixing comments before resolving them means fixing them twice. The draft flag
 * is last because it is the one thing nobody else is waiting on.
 */
const PR_BLOCKERS: [CtaVerb, string][] = [
  ["RESOLVE_CONFLICT", "conflicts"],
  ["WRITE_CODE", "comments"],
  ["FIX_CI", "CI"],
  ["FINISH_DRAFT", "draft"],
];
const BLOCKER_NOUN = new Map<CtaVerb, string>(PR_BLOCKERS);

/**
 * One PR is one row, however many things are wrong with it.
 *
 * #1001 was two rows — "Resolve comments on #1001" and "Resolve conflicts on
 * #1001" — for one visit to one branch. Two rows read as two jobs to schedule
 * separately, and the second one was easy to leave behind after clearing the
 * first.
 *
 * The merged headline names every blocker, in working order, because a row that
 * said only the highest-scoring one would hide the rest: the whole point of the
 * queue is that nothing gated on you are invisible.
 */
export function collapsePrWork(items: Attention[]): Attention[] {
  const groups = new Map<number, Attention[]>();
  for (const item of items) {
    if (!item.pr || !BLOCKER_NOUN.has(item.verb)) continue;
    groups.set(item.pr, [...(groups.get(item.pr) ?? []), item]);
  }

  /** Base id -> the merged row that replaces it. */
  const replaced = new Map<string, Attention>();
  const folded = new Set<string>();

  for (const [number, group] of groups) {
    if (group.length < 2) continue;

    // Two orders, both needed: work order drives the prose, score drives which
    // row's verb, rank and artifact the merged one inherits.
    const ordered = PR_BLOCKERS.flatMap(([verb]) => group.filter((g) => g.verb === verb));
    const base = group.reduce((a, b) => (b.score > a.score ? b : a));
    const nouns = ordered.map((g) => BLOCKER_NOUN.get(g.verb)!);

    replaced.set(base.id, {
      ...base,
      id: `pr-${number}-${hash([...group.map((g) => g.id)].sort().join("|"))}`,
      headline: `Get #${number} mergeable: ${nouns.join(", ")}`,
      urgency: mostUrgent(ordered),
      detail:
        `#${number} has ${group.length} things blocking it, and they are one visit: ` +
        ordered.map((g) => truncate(g.detail, 140)).join(" "),
      suggestedSteps: mergeSteps(
        ordered.map((g) => g.suggestedSteps[0] ?? ""),
        ordered.flatMap((g) => g.suggestedSteps.slice(1)),
      ),
      blockers: ordered.map((g) => g.verb),
      factors: [
        ...base.factors,
        { name: "pr-blockers", points: 0, note: `${nouns.join(" + ")} on #${number}` },
      ],
      facts: {
        mergedPr: number,
        mergedBecause: "one PR, one branch, one visit — however many things are wrong with it",
        members: ordered.map((g) => ({ verb: g.verb, ...g.facts })),
      },
      narrated: false,
    });
    for (const g of group) if (g.id !== base.id) folded.add(g.id);
  }

  return items.flatMap((item) =>
    folded.has(item.id) ? [] : [replaced.get(item.id) ?? item],
  );
}

/** The most urgent of a set — a row is as urgent as its worst part. */
function mostUrgent(items: Attention[]): Urgency {
  return items.reduce<Urgency>(
    (worst, i) =>
      URGENCY_ORDER.indexOf(i.urgency) < URGENCY_ORDER.indexOf(worst) ? i.urgency : worst,
    "later",
  );
}

/**
 * Verbs whose subject is the session sitting in a checkout rather than a PR.
 *
 * A checkout has at most one of these: the session rules are an if/else chain
 * over one session.
 */
const SESSION_VERBS = new Set<CtaVerb>(["REVIEW_PLAN", "UNBLOCK_CLAUDE", "RESUME_CLAUDE"]);

/**
 * PR verbs a session in the same checkout can be folded into. Each is "a PR of
 * yours needs something", and the session in that checkout is *how* you would do
 * it — not a second errand.
 */
const STREAM_MERGEABLE = new Set<CtaVerb>([
  "WRITE_CODE",
  "FIX_CI",
  "RESOLVE_CONFLICT",
  "MERGE",
  "FINISH_DRAFT",
]);

const URGENCY_ORDER: Urgency[] = ["now", "soon", "later"];

/**
 * One checkout, one branch: the session card and the PR card are one row.
 *
 * The queue was emitting both halves of the same job. "Address Bugbot finding on
 * a PR's comments" and "Resume the session in <repo>-blue" were the same PR, the
 * same branch and the same checkout — and the session's own recap said it was
 * mid-way through that exact review. Two rows implied two moves; there was one.
 * Three of eleven rows were duplicated this way on the day it was found.
 *
 * Deliberately narrow:
 *
 * - **Same checkout only.** No cross-checkout guessing.
 * - **The session must be on the PR's branch.** `gitBranch` comes from the
 *   transcript, so a session that ran before someone switched branches still
 *   reports the old one — and its recap is then about other work entirely.
 * - **One PR card.** Only cards on the checkout's current branch qualify, and
 *   `collapsePrWork` has already merged that PR's blockers into one row, so the
 *   session joins work that is genuinely the same. The best-scoring card wins if
 *   that ever stops holding.
 *
 * The higher-scoring card is the base, so the surviving imperative is the more
 * important move: a session blocked on a permission prompt (UNBLOCK_CLAUDE, 95)
 * outranks the thread owed a reply (WRITE_CODE, 85) and the row says so, while
 * the reverse case says "address the comments" and carries the session as
 * context. Both halves' facts ride along for `why` and the narrator.
 */
export function collapseStreamWork(items: Attention[], streams: Stream[]): Attention[] {
  const eligible = new Map<string, string>();
  for (const stream of streams) {
    if (!stream.session || !stream.pr || !stream.checkout.branch) continue;
    if (stream.session.gitBranch !== stream.checkout.branch) continue;
    eligible.set(stream.checkout.path, stream.checkout.branch);
  }
  if (eligible.size === 0) return items;

  /** Base id -> the merged row that replaces it. */
  const replaced = new Map<string, Attention>();
  /** Ids folded into another row, and so no longer their own. */
  const folded = new Set<string>();

  for (const [path, branch] of eligible) {
    const here = items.filter((i) => i.checkoutPath === path);
    // The verb is what identifies the session half. It used to also require no
    // PR, which broke the moment session rows started naming the PR their
    // checkout is on — and the two sets never overlap anyway.
    const session = best(here.filter((i) => SESSION_VERBS.has(i.verb)));
    const pr = best(
      here.filter((i) => STREAM_MERGEABLE.has(i.verb) && i.pr && i.branch === branch),
    );
    if (!session || !pr) continue;
    // Two different tickets in one checkout means the join is confused about
    // something. Two rows is the honest answer to that, not a merged guess.
    if (session.ticket && pr.ticket && session.ticket !== pr.ticket) continue;

    // A recap never leads, whatever it scores: it is a passenger by
    // construction (`dropUnfoldedRecaps`), so a merged row led by one would
    // headline "pick up where -blue left off" over a PR that is actually
    // broken. RESUME_CLAUDE (72) outscores FIX_CI (65) and RESOLVE_CONFLICT
    // (70), so this is reachable, and it was the ENT-608 row.
    const base = session.verb === "RESUME_CLAUDE" || pr.score >= session.score ? pr : session;
    const other = base === pr ? session : pr;
    replaced.set(base.id, mergeStreamWork(base, other, path.split("/").pop() ?? path));
    folded.add(other.id);
  }

  return items.flatMap((item) =>
    folded.has(item.id) ? [] : [replaced.get(item.id) ?? item],
  );
}

/** Highest score wins; first in emission order breaks a tie, so this is stable. */
function best(items: Attention[]): Attention | undefined {
  return items.reduce<Attention | undefined>(
    (a, b) => (a && a.score >= b.score ? a : b),
    undefined,
  );
}

function mergeStreamWork(base: Attention, other: Attention, where: string): Attention {
  const session = SESSION_VERBS.has(base.verb) ? base : other;
  const pr = base === session ? other : base;

  // The base's own detail already says what the move is; this adds the half the
  // reader would otherwise have gone looking for on the row that no longer exists.
  const bridge =
    base === session
      ? `#${pr.pr} is the same work: ${truncate(pr.detail, 200)}`
      : `The session in ${where} is on this branch already: ${truncate(session.detail, 200)}`;

  // When the button already opens the PR there is nothing to add. When the base
  // is the session — a plan file to read, a prompt to answer — the PR would
  // otherwise be unreachable from the row, so it earns a chip.
  const links =
    base === pr
      ? base.links
      : [
          ...(base.links ?? []),
          ...(pr.artifact.ref.startsWith("http")
            ? [{ label: `#${pr.pr}`, url: pr.artifact.ref }]
            : []),
        ];

  return {
    ...base,
    // Both halves' fact-hashes, order-independent. The row therefore changes
    // identity when either side changes, so a narration cached for the older
    // situation is never applied to it.
    id: `${base.verb.toLowerCase().replace(/_/g, "-")}-stream-${hash([base.id, other.id].sort().join("|"))}`,
    urgency: mostUrgent([base, other]),
    detail: `${base.detail} ${bridge}`,
    // Whatever the PR half was blocked on, the merged row is still the place the
    // UI offers a fix for it.
    blockers: base.blockers ?? pr.blockers,
    // A session card has no PR title of its own, so when it leads the row the
    // PR's title still belongs underneath it.
    subtitle: base.subtitle ?? pr.subtitle,
    suggestedSteps: mergeSteps(base.suggestedSteps, other.suggestedSteps),
    // Keep the PR reachable and, more importantly, still counted as actionable:
    // `actionablePrNumbers` reads this to keep Next and Blocked disjoint.
    pr: base.pr ?? pr.pr,
    branch: base.branch ?? pr.branch,
    ticket: base.ticket ?? other.ticket,
    ticketUrl: base.ticketUrl ?? other.ticketUrl,
    links: links?.length ? links : undefined,
    factors: [
      ...base.factors,
      { name: "same-stream", points: 0, note: `${where}: session and #${pr.pr} are one job` },
    ],
    facts: {
      mergedStream: base.checkoutPath,
      mergedBecause: "one checkout on one branch — the session and the PR are the same work",
      members: [
        { verb: base.verb, ...base.facts },
        { verb: other.verb, ...other.facts },
      ],
    },
    // A new row, so the narrator has not seen it; narration is applied by id later.
    narrated: false,
  };
}

/**
 * The base's instruction first, then the folded card's, then the rest.
 *
 * Reserving the second slot for the folded card is what keeps its next move
 * ("2 todos left, next: …") from being crowded out by the base's three steps.
 * Near-duplicates collapse on their first four words, because a WRITE_CODE card
 * already says "Continue in <repo>-blue" and so does the session card.
 */
function mergeSteps(base: string[], extra: string[]): string[] {
  const kept: string[] = [];
  const seen = new Set<string>();

  for (const step of [...base.slice(0, 2), ...extra, ...base.slice(2)]) {
    if (!step) continue;
    const key = step
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .split(" ")
      .slice(0, 4)
      .join(" ");
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(step);
    if (kept.length === 3) break;
  }
  return kept;
}

interface MakeArgs {
  verb: CtaVerb;
  urgency: Urgency;
  headline: string;
  detail: string;
  suggestedSteps: string[];
  artifact: Attention["artifact"];
  links?: Attention["links"];
  /** The Linear issue behind this item, when one is known — supplies priority. */
  issue?: LinearIssue;
  /** Resolved Linear URL for the ticket, if any. */
  ticketUrl?: string;
  branch?: string;
  /** Situational contributions beyond verb/priority/staleness. */
  extraFactors?: ScoreFactor[];
  facts: Record<string, unknown>;
  weights: Weights;
  /** When the underlying thing last moved, for staleness scoring. */
  movedAt: number | null;
  now: number;
  checkoutPath?: string;
  ticket?: string;
  pr?: number;
  jump?: string;
}

function make(args: MakeArgs): Attention {
  const { verb, weights, movedAt, now } = args;
  const factors: ScoreFactor[] = [];

  // 1. What kind of move it is. The largest single term, because "someone else
  //    is blocked" outranks "this ticket is marked Urgent" in practice.
  factors.push({
    name: "verb",
    points: weights.verb[verb] ?? 0,
    note: verb.toLowerCase().replace(/_/g, " "),
  });

  // 2. Linear's own priority on the ticket behind this item.
  if (args.issue) {
    const points = weights.priority[args.issue.priority] ?? 0;
    if (points !== 0 || args.issue.priority !== 0) {
      factors.push({
        name: "priority",
        points,
        note: `${args.issue.identifier} is ${args.issue.priorityName}`,
      });
    }
  }

  // 3. A hard deadline — a dueDate or a running SLA, whichever is sooner.
  //    This is the heaviest single factor and can also floor the rank, because
  //    a date does not care how routine the verb is.
  let floor = 0;
  if (args.issue?.deadline) {
    const hours = (Date.parse(args.issue.deadline) - now) / 3_600_000;
    const kind = args.issue.deadlineKind === "sla" ? "SLA" : "due";
    const w = weights.deadline;
    const f = weights.deadlineRankFloor;

    if (hours < 0) {
      factors.push({ name: "deadline", points: w.overdue, note: `${kind} ${describeAge(-hours)} ago` });
      floor = f.overdue;
    } else if (hours <= 24) {
      factors.push({ name: "deadline", points: w.within24h, note: `${kind} in ${describeAge(hours)}` });
      floor = f.within24h;
    } else if (hours <= 72) {
      factors.push({ name: "deadline", points: w.within72h, note: `${kind} in ${describeAge(hours)}` });
      floor = f.within72h;
    } else if (hours <= 24 * 7) {
      factors.push({ name: "deadline", points: w.within7d, note: `${kind} in ${describeAge(hours)}` });
    } else {
      factors.push({ name: "deadline", points: w.later, note: `${kind} in ${describeAge(hours)}` });
    }
  }

  // 4. How long it has sat. Capped, so an ancient item nudges rather than
  //    dominates.
  const ageDays = movedAt && Number.isFinite(movedAt) ? (now - movedAt) / 86_400_000 : 0;
  const wholeDays = Math.max(0, Math.floor(ageDays));
  if (wholeDays > 0) {
    factors.push({
      name: "staleness",
      points: Math.min(weights.stalenessMax, wholeDays * weights.stalenessPerDay),
      note: `${wholeDays} day${wholeDays > 1 ? "s" : ""} without movement`,
    });
  }

  factors.push(...(args.extraFactors ?? []));

  const score = factors.reduce((sum, f) => sum + f.points, 0);
  const rank = Math.max(toRank(score, weights.rankScale), floor);
  if (floor > 0 && rank === floor) {
    factors.push({
      name: "deadline-floor",
      points: 0,
      note: `deadline holds this at rank ${floor} regardless of score`,
    });
  }

  return {
    id: stableId(verb, args.artifact.ref, args.pr, args.ticket, args.checkoutPath),
    verb,
    urgency: args.urgency,
    headline: args.headline,
    detail: args.detail,
    suggestedSteps: args.suggestedSteps.filter(Boolean),
    artifact: args.artifact,
    links: args.links,
    rank,
    score,
    factors,
    checkoutPath: args.checkoutPath,
    ticket: args.ticket,
    ticketUrl: args.ticketUrl,
    pr: args.pr,
    branch: args.branch,
    deadline: args.issue?.deadline ?? undefined,
    deadlineKind: args.issue?.deadlineKind ?? undefined,
    jump: args.jump,
    facts: args.facts,
    narrated: false,
  };
}

/**
 * Raw score -> 1–10.
 *
 * Deliberately an absolute mapping against `rankScale`, not a ranking of
 * today's queue: if the only thing outstanding is a Low-priority restack, it
 * should read as a 3, not as "the most important thing you have".
 */
export function toRank(score: number, rankScale: number): number {
  if (rankScale <= 0) return 1;
  return Math.max(1, Math.min(10, Math.ceil((score / rankScale) * 10)));
}

/**
 * Identity is (verb, what it points at). Stable across refreshes so the
 * narrator cache hits and a snooze sticks, but changes when the target does.
 */
function stableId(
  verb: CtaVerb,
  ref: string,
  pr?: number,
  ticket?: string,
  checkoutPath?: string,
): string {
  const key = [verb, ref, pr ?? "", ticket ?? "", checkoutPath ?? ""].join("|");
  return `${verb.toLowerCase().replace(/_/g, "-")}-${hash(key)}`;
}

function hash(s: string): string {
  // FNV-1a: short, deterministic, no dependency. Not cryptographic — it only
  // needs to be stable and collision-free across a few dozen items.
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/**
 * The Linear workspace slug, learned from any issue URL we already have.
 *
 * Never hardcoded: it is read from real data, and if no issue came back we
 * simply do not link rather than guessing at a URL.
 */
function linearWorkspace(snapshot: Snapshot): string | null {
  for (const issue of snapshot.issues) {
    const match = issue.url?.match(/^https:\/\/linear\.app\/([^/]+)\//);
    if (match) return match[1]!;
  }
  return null;
}

/**
 * A link for a ticket.
 *
 * Prefers the URL Linear gave us. Falls back to `/issue/<KEY>` for tickets that
 * are not in the assigned-open set — a parent umbrella, or someone else's
 * issue referenced by a branch. Linear resolves the slug-less form itself.
 */
function ticketUrl(
  ticket: string | null | undefined,
  issue: LinearIssue | undefined,
  workspace: string | null,
): string | undefined {
  if (issue?.url) return issue.url;
  if (!ticket || !workspace) return undefined;
  return `https://linear.app/${workspace}/issue/${ticket}`;
}

/** A headline that names the thing, rather than restating the whole sentence. */
function reconcileHeadline(d: Drift): string {
  switch (d.kind) {
    case "branch-no-ticket":
      return d.pr
        ? `Link a ticket to #${d.pr}`
        : "Link a ticket to this branch";
    case "pr-no-ticket":
      return `Link a ticket to #${d.pr}`;
    case "branch-checked-out-twice":
      return "Two checkouts share one branch";
    default:
      return `Reconcile ${d.ticket ?? "drift"}`;
  }
}

/** "3 hours", "2 days" — enough to judge urgency, no more. */
function describeAge(hours: number): string {
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} min`;
  if (hours < 48) return `${Math.round(hours)} hour${Math.round(hours) === 1 ? "" : "s"}`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}

function truncate(s: string, n: number): string {
  const clean = s.replace(/\s+/g, " ").trim();
  return clean.length <= n ? clean : `${clean.slice(0, n - 1)}…`;
}

export type { LinearIssue, PullRequest };
