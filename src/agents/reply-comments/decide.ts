import type { CommentsConfig } from "../../config.ts";
import type { Snapshot } from "../../types.ts";
import type { CommentCandidate } from "./probe.ts";
import { MAX_ATTEMPTS, MIN_SIGHTINGS, type CommentsFile } from "./state.ts";

/**
 * The ladder of refusals, as a pure function.
 *
 * Same shape as the conflict watcher's and for the same reason: every rung testable
 * without a network. The rungs differ because the damage differs. This agent cannot
 * corrupt a branch; it can say something wrong to a colleague under your name, which
 * no reflog undoes.
 */
export type Decision =
  | { act: false; why: string }
  | { act: true; candidate: CommentCandidate };

export interface DecideInput {
  now: number;
  capability: boolean;
  killSwitch: boolean;
  snapshotAge: number;
  maxSnapshotAgeMs: number;
  health: Snapshot["githubHealth"];
  /** You may be answering it yourself in a session right now. */
  sessionsWorking: boolean;
  sinceStart: number;
  candidates: CommentCandidate[];
  state: CommentsFile;
  config: CommentsConfig;
}

export function decide(input: DecideInput): Decision {
  const { now, state, config } = input;

  if (!input.capability) return { act: false, why: "replyComments capability not granted" };
  if (input.killSwitch) return { act: false, why: "paused (comments.off)" };
  if (state.breaker) return { act: false, why: `breaker open: ${state.breaker.reason}` };
  if (input.sinceStart < config.settleMs) {
    const left = Math.ceil((config.settleMs - input.sinceStart) / 1000);
    return { act: false, why: `settling after restart — ${left}s before it may act` };
  }
  if (input.snapshotAge > input.maxSnapshotAgeMs) return { act: false, why: "snapshot is stale" };
  // Absence is not evidence: a degraded read can drop a thread, and a thread this
  // agent cannot see is one it might answer twice on the next healthy tick.
  if (input.health !== "ok") return { act: false, why: `GitHub data is ${input.health}` };
  if (input.sessionsWorking) return { act: false, why: "a session is mid-turn" };

  const recent = state.actions.filter((t) => now - t < 60 * 60_000);
  if (recent.length >= config.maxActionsPerHour) {
    return { act: false, why: `already answered ${recent.length} threads this hour` };
  }

  if (!input.candidates.length) return { act: false, why: "no threads owed by you" };

  const reasons: string[] = [];
  for (const candidate of input.candidates) {
    const record = state.records[candidate.key];

    if (!record || record.sightings < MIN_SIGHTINGS) {
      reasons.push(`#${candidate.pr}: seen once, waiting in case you answer it`);
      continue;
    }
    if (record.attempts >= MAX_ATTEMPTS) {
      reasons.push(`#${candidate.pr}: gave up after ${record.attempts} attempts`);
      continue;
    }
    if (record.nextEligibleAt > now) {
      reasons.push(`#${candidate.pr}: backing off`);
      continue;
    }
    // One reply per thread state, forever. The key carries the last comment's
    // timestamp, so a reviewer speaking again mints a new key and earns a new answer,
    // while a key already answered can never be answered twice — the failure that
    // would be most visible and least forgivable.
    if (record.lastOutcome === "replied" || record.lastOutcome === "replied-and-resolved") {
      reasons.push(`#${candidate.pr}: already answered`);
      continue;
    }

    return { act: true, candidate };
  }

  return { act: false, why: reasons.join("; ") || "nothing actionable" };
}
