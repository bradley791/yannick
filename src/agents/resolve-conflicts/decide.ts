import type { Worktree } from "../../collect/gtmeta.ts";
import type { WatchConfig } from "../../config.ts";
import type { OwnedStack } from "../../own.ts";
import type { PullRequest, Snapshot } from "../../types.ts";
import type { ProbeResult } from "./probe.ts";
import { MAX_ATTEMPTS, MIN_SIGHTINGS, type WatchFile } from "./state.ts";
import { isResolverWorktree, resolverPath } from "./worktree.ts";

/**
 * The ladder of refusals, as a pure function.
 *
 * Nothing here touches a disk, a network or a process, which is exactly why every
 * rung can be tested without spawning anything. `tick` gathers the facts; this
 * decides; `act` is the small amount of doing at the bottom.
 */
export interface Candidate {
  stack: OwnedStack;
  /** The branch whose probe came back conflicted. */
  branch: string;
  conflict: Extract<ProbeResult, { kind: "conflict" }>;
  /**
   * Identity of *this* conflict: branch, its head, and what it would land on.
   *
   * If trunk moves it is a new conflict and earns a fresh attempt; if the agent
   * pushed, this key can never recur.
   */
  key: string;
  headSha: string;
  baseSha: string;
}

export type Decision =
  | { act: false; why: string }
  | {
      act: true;
      candidate: Candidate;
      checkout: string;
      /** The checkout does not exist yet and must be made before the agent runs. */
      create: boolean;
    };

export interface DecideInput {
  now: number;
  capability: boolean;
  killSwitch: boolean;
  snapshotAge: number;
  maxSnapshotAgeMs: number;
  health: Snapshot["githubHealth"];
  sessionsWorking: boolean;
  /**
   * Milliseconds since the watcher started, or `Infinity` when it was never started
   * as a loop — a one-shot `yannick watch --once` is a decision you just made by
   * hand, so it has nothing to settle from.
   */
  sinceStart: number;
  worktrees: Worktree[];
  candidates: Candidate[];
  state: WatchFile;
  config: WatchConfig;
}

/**
 * Which worktree, if any, may be rewritten for this stack.
 *
 * Stricter than `requireClean()` elsewhere, and deliberately: that guards borrowing
 * a checkout, where an untracked file survives a branch switch. Here the operation
 * is `gt sync`/`gt restack`, which rewrites history and can delete branches, and
 * every worktree of the repo shares one object store — so a dirty tree *somewhere
 * else* is still work this can destroy.
 *
 * It never borrows an unrelated checkout. That means abandoning whatever branch that
 * tree was on, and a member branch checked out in a second worktree is something git
 * will refuse anyway. When nothing holds the stack it asks for a **new** tree instead
 * of refusing: the old refusal was correct about not borrowing and wrong about the
 * conclusion, and it is why this watcher sat at thirteen sightings and zero attempts.
 */
export type Pick =
  | { checkout: string }
  | { create: { branch: string; path: string } }
  | { why: string };

export function pickCheckout(
  members: PullRequest[],
  worktrees: Worktree[],
  branch: string,
): Pick {
  const branches = new Set(members.map((m) => m.branch));
  const holding = worktrees.filter((w) => w.branch && branches.has(w.branch));

  if (holding.length > 1) {
    return { why: `stack is spread across ${holding.length} worktrees` };
  }

  // Checked before the no-holder case as well as after it. A restack in a tree we are
  // about to *make* reaches every other tree exactly as far, because the object store
  // is shared — creating the tree changes nothing about that hazard.
  const dirtyElsewhere = worktrees.filter(
    (w) => w.path !== holding[0]?.path && w.dirtyTracked > 0,
  );
  if (dirtyElsewhere.length) {
    // A retained resolver tree would otherwise read as an unrelated dirty checkout and
    // block every future run with a reason that names nothing you recognise. It is
    // ours, it is the residue of a failed run, and saying so is the difference between
    // a stuck watcher and a one-line fix.
    const leftover = dirtyElsewhere.find((w) => isResolverWorktree(w.path));
    return {
      why: leftover
        ? `a previous resolution left ${leftover.path} — inspect it and remove it`
        : `${dirtyElsewhere.length} other worktree(s) have uncommitted work — a restack here can reach them`,
    };
  }

  if (!holding.length) return { create: { branch, path: resolverPath(branch) } };

  const target = holding[0] as Worktree;
  if (target.dirtyTracked || target.untracked) {
    // The likeliest leftover is on this very branch, which makes it the *holder*
    // rather than a bystander — so the same naming has to happen on both paths, or
    // the common case reports "b1 has uncommitted work" about a directory you have
    // never opened and did not know existed.
    return {
      why: isResolverWorktree(target.path)
        ? `a previous resolution left ${target.path} — inspect it and remove it`
        : `${target.branch} has uncommitted work`,
    };
  }

  return { checkout: target.path };
}

/**
 * The whole gate ladder, as a value.
 *
 * Order matters only for which reason you are shown; every rung is a hard refusal.
 */
export function decide(input: DecideInput): Decision {
  const { now, state, config } = input;

  if (!input.capability) return { act: false, why: "resolveConflicts capability not granted" };
  if (input.killSwitch) return { act: false, why: "paused (watch.off)" };
  if (state.breaker) return { act: false, why: `breaker open: ${state.breaker.reason}` };
  // Probing has already happened by the time this runs; only acting waits. Restarting
  // the server mid-task should not dispatch an agent into the tree you are sitting in.
  if (input.sinceStart < config.settleMs) {
    const left = Math.ceil((config.settleMs - input.sinceStart) / 1000);
    return { act: false, why: `settling after restart — ${left}s before it may act` };
  }
  if (input.snapshotAge > input.maxSnapshotAgeMs) return { act: false, why: "snapshot is stale" };
  if (input.health !== "ok") return { act: false, why: `GitHub data is ${input.health}` };
  if (input.sessionsWorking) return { act: false, why: "a session is mid-turn" };

  const recentActions = state.actions.filter((t) => now - t < 60 * 60_000);
  if (recentActions.length >= config.maxActionsPerHour) {
    return { act: false, why: `already acted ${recentActions.length} times this hour` };
  }

  if (!input.candidates.length) return { act: false, why: "nothing conflicting" };

  const reasons: string[] = [];
  for (const candidate of input.candidates) {
    const record = state.records[candidate.key];

    // Two sightings before acting. One sighting can be a conflict you are already
    // mid-way through fixing yourself.
    if (!record || record.sightings < MIN_SIGHTINGS) {
      reasons.push(`${candidate.branch}: seen once, waiting for confirmation`);
      continue;
    }
    if (record.attempts >= MAX_ATTEMPTS) {
      reasons.push(`${candidate.branch}: gave up after ${record.attempts} attempts`);
      continue;
    }
    if (record.nextEligibleAt > now) {
      reasons.push(`${candidate.branch}: backing off`);
      continue;
    }

    const picked = pickCheckout(candidate.stack.members, input.worktrees, candidate.branch);
    if ("why" in picked) {
      reasons.push(`${candidate.branch}: ${picked.why}`);
      continue;
    }
    if ("create" in picked) {
      return { act: true, candidate, checkout: picked.create.path, create: true };
    }

    return { act: true, candidate, checkout: picked.checkout, create: false };
  }

  return { act: false, why: reasons.join("; ") || "nothing actionable" };
}
