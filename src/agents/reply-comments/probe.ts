import { type Commenter, classifyCommenter } from "../../collect/github.ts";
import type { CommentAudience } from "../../config.ts";
import { prIsMine } from "../../own.ts";
import type { PullRequest, ReviewThread, Snapshot } from "../../types.ts";

/**
 * Which review threads are this agent's to answer.
 *
 * Pure, and it reports what it *skipped* alongside what it found. A thread this agent
 * declines to look at is still a thread somebody is waiting on, and a probe that
 * silently drops those turns "nothing to answer" into two different facts wearing one
 * face — the thing rule 4 exists to stop.
 */
export interface CommentCandidate {
  pr: number;
  prTitle: string;
  /** Graphite when there is one, as every other PR link on this board is. */
  prUrl: string;
  branch: string;
  threadId: string;
  path: string | null;
  line: number | null;
  comments: ReviewThread["comments"];
  /** Who spoke last. The agent may only answer a human. */
  lastCommentBy: string | null;
  /** Which kind of commenter, so the task text can say the right thing. */
  commenter: Commenter;
  /**
   * Identity of *this* state of the thread: the thread plus its last comment.
   *
   * So a reviewer replying again is new work with a fresh attempt budget, and an
   * answer already given can never be given twice.
   */
  key: string;
}

export interface Skipped {
  pr: number;
  /** Graphite, like every other PR link here — a number you must look up is half the work. */
  prUrl: string;
  path: string | null;
  why: string;
}

export interface Probe {
  candidates: CommentCandidate[];
  skipped: Skipped[];
}

/**
 * Who this agent may answer, given the configured audience.
 *
 * Not a boolean, and not a guess from the login's shape. The first version of this
 * guessed, let `cursor` through as a human, and would have replied to a review bot in
 * public; the repo already knew the answer in `REVIEW_BOTS`. Now the classification
 * comes from there and the *policy* — which of those classes to answer — is config.
 *
 * `agent` and `infra-bot` are never answerable whatever the setting: one is our own
 * automation, so answering is a loop, and the other is not asking anything.
 */
export function answerable(login: string | null, audience: CommentAudience): boolean {
  const who: Commenter = classifyCommenter(login);
  if (who === "review-bot") return audience !== "humans";
  if (who === "human") return audience !== "review-bots";
  return false;
}

export function findOwedThreads(snapshot: Snapshot, audience: CommentAudience): Probe {
  const candidates: CommentCandidate[] = [];
  const skipped: Skipped[] = [];

  // Every rule below reasons about a PR list and a thread list. On degraded GitHub
  // data both are incomplete, and answering a thread from a stale read is worse than
  // answering nothing. The caller gates on health too; this refuses on its own.
  if (snapshot.githubHealth !== "ok") return { candidates, skipped };

  for (const pr of snapshot.pullRequests) {
    const mine = prIsMine(pr, snapshot.viewer);
    if (!mine.ok) continue; // Not my PR, not my thread to answer. Rule 5.

    for (const thread of pr.unresolvedThreads) {
      const why = declineReason(thread, audience);
      if (why) {
        skipped.push({ pr: pr.number, prUrl: pr.graphiteUrl || pr.url, path: thread.path, why });
        continue;
      }
      candidates.push(candidate(pr, thread));
    }
  }

  return { candidates, skipped };
}

function declineReason(thread: ReviewThread, audience: CommentAudience): string | null {
  if (thread.owed !== "me") return "the reviewer is the one owed a move here";
  // Without a node id there is nothing to address a reply to. Visible, not dropped:
  // a degraded detail fetch produces exactly this, and it should read as "could not",
  // never as "nothing here".
  if (!thread.id) return "no thread id — the detail fetch was degraded";
  // The code under an outdated thread has moved. An answer about the old lines is
  // confidently wrong, which is the worst kind.
  if (thread.isOutdated) return "outdated — the code it points at has changed";
  if (!answerable(thread.lastCommentBy, audience)) {
    const who = classifyCommenter(thread.lastCommentBy);
    return `last comment is from ${thread.lastCommentBy ?? "an unknown author"} (${who}) — audience is ${audience}`;
  }
  // More conversation than was fetched means the agent would answer half a thread.
  if (thread.commentCount > thread.comments.length) {
    return `${thread.commentCount} comments, only ${thread.comments.length} fetched`;
  }
  // A long thread is a disagreement, not a question, and those are settled by the
  // person whose reputation is on the line. It applies to a bot thread too: five
  // rounds with Cursor means the last four answers did not land.
  if (thread.commentCount > 4) return `${thread.commentCount} comments — too long to answer blind`;
  return null;
}

function candidate(pr: PullRequest, thread: ReviewThread): CommentCandidate {
  const last = thread.comments[thread.comments.length - 1];
  return {
    pr: pr.number,
    prTitle: pr.title,
    prUrl: pr.graphiteUrl || pr.url,
    branch: pr.branch,
    threadId: thread.id as string,
    path: thread.path,
    line: thread.line,
    comments: thread.comments,
    lastCommentBy: thread.lastCommentBy,
    commenter: classifyCommenter(thread.lastCommentBy),
    key: `${thread.id}@${last?.at ?? "none"}`,
  };
}
