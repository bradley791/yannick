import { existsSync } from "node:fs";
import { join } from "node:path";
import { type ActionResult, addWorktree, removeWorktree } from "../../actions.ts";
import { CONFIG_DIR } from "../../config.ts";

/**
 * This agent's disposable working tree: where it goes, and what it is called.
 *
 * The git itself lives in `actions.ts` with every other mutation. What is here is the
 * part that is only true of *this* agent — the location, the naming, and the policy
 * that a leftover is never reused.
 */

/**
 * Where a disposable resolver worktree lives.
 *
 * Under `$STATE` deliberately, and never under `YANNICK_SOURCE_ROOT`: a directory in
 * `~/source` is discovered by `collectCheckouts()` and would appear on the board as
 * one of your checkouts, which is the wrong story entirely for a tree that exists
 * for the length of one resolution. `git worktree list` still sees it, which is what
 * the safety rules actually need.
 */
export const RESOLVER_DIR = join(CONFIG_DIR, "resolver");

/** A filesystem-safe directory for a branch. Graphite names are long and full of slashes. */
export function resolverPath(branch: string): string {
  return join(RESOLVER_DIR, branch.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 80));
}

/** True for a path of ours, so a refusal can name it as ours rather than as a mystery. */
export function isResolverWorktree(path: string): boolean {
  return path === RESOLVER_DIR || path.startsWith(`${RESOLVER_DIR}/`);
}

/**
 * Check an **existing** branch out into a throwaway worktree.
 *
 * Not `orca worktree create`, which always mints a *new* branch — there is no flag
 * that checks out one that already exists (see `createWorktreeCommand`). So this is
 * the orchestrator running git, which rule 3 otherwise forbids, and it earns the
 * exception the same way `createWorktree` does: it is purely **additive**. It makes
 * one directory, touches no tree that already exists, runs no setup script, creates
 * no branch, and `git worktree remove` undoes it completely.
 *
 * Gated on `resolveConflicts`, not `createWorktree`. It only ever happens inside a
 * watcher run that grant has already authorised, and a third opt-in would mean the
 * fix silently does not apply to anyone who had granted the first two.
 */
export async function addResolverWorktree(
  repoPath: string,
  branch: string,
): Promise<{ ok: boolean; path?: string; detail: string }> {
  const path = resolverPath(branch);

  // A leftover from a failed run is never reused. Its tree is whatever the last
  // agent left behind, which is the one starting state nothing here can reason about.
  // Checked here rather than in `addWorktree`, because "never reuse" is this agent's
  // policy and the message that explains it only makes sense in this agent's terms.
  if (existsSync(path)) {
    return {
      ok: false,
      detail: `${path} already exists — a previous run left it; inspect it and remove it`,
    };
  }

  return addWorktree({ capability: "resolveConflicts", repoPath, path, branch });
}

/**
 * Remove one, and prune the administrative entry with it.
 *
 * Only ever called after a *verified* success. A failed run keeps its tree: the
 * states `verify()` refuses on — a rebase still in progress, a tree still dirty —
 * are exactly the ones you need to look at, and `--force` would delete the evidence.
 * Deliberately not `--force` for that reason: if git thinks the tree is dirty, the
 * removal should fail loudly rather than quietly succeed.
 */
export async function removeResolverWorktree(
  repoPath: string,
  path: string,
): Promise<ActionResult> {
  return removeWorktree({
    capability: "resolveConflicts",
    repoPath,
    path,
    within: RESOLVER_DIR,
  });
}
