import { resolveTicketForPr } from "./join.ts";
import type { Snapshot } from "./types.ts";

/**
 * PRs sitting in Graphite's merge queue.
 *
 * Deliberately its own list rather than a row in Blocked: Blocked means someone
 * else has to act, and these need nobody. They are in flight and will land on
 * their own — worth seeing, worth nothing else.
 */
export interface QueuedPr {
  number: number;
  title: string;
  url: string;
  ticket: string | null;
  since: string | null;
}

export function findMergeQueue(snapshot: Snapshot): QueuedPr[] {
  return snapshot.pullRequests
    .filter((p) => p.role === "mine" && p.inMergeQueue)
    .map((p) => ({
      number: p.number,
      title: p.title,
      url: p.graphiteUrl,
      ticket: resolveTicketForPr(p, snapshot),
      since: p.mergeQueuedAt,
    }))
    .sort((a, b) => a.number - b.number);
}
