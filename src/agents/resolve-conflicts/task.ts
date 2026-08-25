/**
 * What this agent says to the model, and what it is allowed to do while it says it.
 *
 * Pure text and a frozen list, no side effects — which is the point. The allowlist is
 * the enforcement (see `runAgentAction`), so it is worth being able to read the whole
 * of an agent's authority in one screen, next to the prose that assumes it.
 */

/**
 * The tools a conflict resolver may use, at subcommand granularity.
 *
 * Deliberately not `Bash(gt:*)` / `Bash(git:*)`, which is what the original sketch
 * for this said. Those admit `gt sync -f` (which deletes branches), `gt submit
 * --no-verify` (which skips the repo's own pre-push checks), and `git push` /
 * `git rebase` / `git reset` — every one of which this repo's git rules forbid. The
 * rules are encoded here rather than only stated in the prompt, because a prompt is
 * a request and an allowlist is not. Anything unlisted prompts, and a prompt under
 * `-p` is a refusal, which is the direction to fail in.
 *
 * This is least privilege, NOT a sandbox: an allowlisted command still takes
 * arbitrary arguments. The narrowing is what matters, far more than the mode.
 */
export const CONFLICT_TOOLS = [
  "Bash(gt sync --no-interactive)",
  "Bash(gt restack:*)",
  "Bash(gt continue:*)",
  "Bash(gt status:*)",
  "Bash(gt ls:*)",
  "Bash(gt log:*)",
  "Bash(gt modify:*)",
  "Bash(gt submit --stack)",
  "Bash(git add:*)",
  "Bash(git status:*)",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git checkout --theirs bun.lock)",
  "Bash(bun install)",
  "Bash(bun run type-check:*)",
  "Bash(bun run verify:affected:*)",
  "Read",
  "Edit",
  "Glob",
  "Grep",
];

/**
 * The task text for a resolution nobody is watching.
 *
 * Separate from `conflictTask()` rather than a flag on it, for two reasons. That one
 * offers `git push --force-with-lease` on the non-stacked path, which this repo bans
 * outright, and a test pins that wording on purpose. And this one needs clauses a
 * supervised hand-off does not: what to do about the lockfile, what to verify, and —
 * most importantly — that stopping is a success.
 *
 * Pure and exported so the wording is testable.
 */
export function autoConflictTask(facts: {
  pr?: number;
  branch: string;
  base: string;
  paths: string[];
  /**
   * The tree was made for this run and has never been installed into.
   *
   * Worth a sentence of its own because the failure it prevents is the confusing
   * kind: without `node_modules` the type check and the tests below fail instantly,
   * for a reason that has nothing to do with the conflict, and the agent is told
   * that a failing test it did not cause means stop.
   */
  fresh?: boolean;
}): string {
  const target = facts.pr ? `PR #${facts.pr}` : `branch ${facts.branch}`;
  const stacked = facts.base !== "main";

  return [
    `Resolve the merge conflicts blocking ${target} (branch ${facts.branch}, base ${facts.base}).`,
    facts.paths.length
      ? `A dry-run merge says these conflict: ${facts.paths.join(", ")}. Expect more to appear as the stack replays.`
      : "",
    stacked
      ? `This branch is STACKED on ${facts.base}, not on main — use \`gt sync\` then \`gt restack\` so the rest of the stack stays attached. Do not rebase it directly onto main.`
      : "Its base is main — `gt sync` then `gt restack`.",
    "Never use `git push`, `git pull`, or `git rebase`. This repo is Graphite-native and those corrupt the stack.",
    "Resolve every conflict on the merits, keeping both sides' intent rather than taking one side wholesale.",
    facts.fresh
      ? "This worktree was created for this run and has no `node_modules` — run `bun install` first, before anything else."
      : "",
    "`bun.lock` is the exception: always resolve it with `git checkout --theirs bun.lock && bun install`, never by hand.",
    "Before pushing, run `bun run type-check` and then `bun run verify:affected`. Never pass `--no-verify`.",
    stacked
      ? "Then push with `gt submit --stack`, so every PR above this one is updated too."
      : "Then push with `gt submit`.",
    "IF ANYTHING IS UNEXPECTED — a conflict you cannot resolve on the merits, a failing test you did not cause, " +
      "a command that errors — STOP. Leave the tree exactly as it is so `gt continue` still works. Do not run " +
      "`git reset`, do not run `gt undo`, do not delete a branch, do not force anything through. " +
      "Stopping is the successful outcome here, not a failure.",
    "Nobody is watching this run and there is no one to ask, so a question means stop.",
    "Finish by saying what you changed and anything you were unsure about. Do not merge the PR.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
