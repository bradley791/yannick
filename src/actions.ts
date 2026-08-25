import { existsSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, CONFIG_PATH, loadConfig, type Capabilities } from "./config.ts";
import { run, shellQuote } from "./sh.ts";
import { orcaJson, shortBranch } from "./orcacli.ts";
import { assertClean, type Scrubbed } from "./scrub.ts";
import { checkoutLabel, type Stream } from "./join.ts";
import type { ClaudeSession, LinearIssue } from "./types.ts";

/**
 * Every mutation in the system goes through this file.
 *
 * Three properties hold by construction:
 *  1. Nothing runs unless its capability is explicitly true in
 *     the config file (see CONFIG_PATH). All capabilities default false.
 *  2. Every outbound body is typed `Scrubbed`, so a caller cannot pass a raw
 *     string — the compiler stops a leak before it can happen.
 *  3. One lock per checkout, so two actions never fight over a working tree.
 */

export class NotPermitted extends Error {
  constructor(readonly capability: keyof Capabilities) {
    super(
      `"${capability}" is not enabled. Set capabilities.${capability} = true in ` +
        `${CONFIG_PATH} to allow it.`,
    );
    this.name = "NotPermitted";
  }
}

export interface ActionResult {
  ok: boolean;
  detail: string;
}

async function requireCapability(cap: keyof Capabilities): Promise<void> {
  const config = await loadConfig();
  if (!config.capabilities[cap]) throw new NotPermitted(cap);
}

/**
 * Serialize work per checkout.
 *
 * Two `gt restack` runs in one working tree corrupt it, and a restack while a
 * Claude session is mid-edit is worse. In-process locking is enough because the
 * server is the only writer.
 */
const locks = new Map<string, Promise<unknown>>();

async function withCheckoutLock<T>(checkoutPath: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(checkoutPath) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  locks.set(
    checkoutPath,
    next.catch(() => {}),
  );
  try {
    return await next;
  } finally {
    if (locks.get(checkoutPath) === next) locks.delete(checkoutPath);
  }
}

/** Refuse to touch a checkout that has uncommitted work. */
async function requireClean(checkoutPath: string): Promise<void> {
  const r = await run(["git", "-C", checkoutPath, "status", "--porcelain"]);
  if (!r.ok) throw new Error(`could not read git status: ${r.stderr.trim()}`);
  if (r.stdout.trim()) {
    throw new Error("checkout has uncommitted changes — refusing to rewrite history under them");
  }
}

// --- Tier 2: deterministic, gated ----------------------------------------

export async function gtSync(checkoutPath: string): Promise<ActionResult> {
  await requireCapability("sync");
  return withCheckoutLock(checkoutPath, async () => {
    await requireClean(checkoutPath);
    // --no-interactive so it can never block waiting on a prompt.
    const r = await run(["gt", "sync", "--no-interactive"], {
      cwd: checkoutPath,
      timeoutMs: 180_000,
    });
    return { ok: r.ok, detail: (r.ok ? r.stdout : r.stderr).trim().slice(0, 2000) };
  });
}

export async function gtRestack(checkoutPath: string): Promise<ActionResult> {
  await requireCapability("restack");
  return withCheckoutLock(checkoutPath, async () => {
    await requireClean(checkoutPath);
    const r = await run(["gt", "restack", "--no-interactive"], {
      cwd: checkoutPath,
      timeoutMs: 180_000,
    });
    return { ok: r.ok, detail: (r.ok ? r.stdout : r.stderr).trim().slice(0, 2000) };
  });
}

/**
 * The `orca worktree create` line for a piece of work, as it would be typed.
 *
 * Built separately from running it so the refusal can *be* the command: with
 * `capabilities.createWorktree` off, yannick hands you this to paste, which is the
 * same bargain the manual terminal driver makes.
 *
 * Two things about the name that are not obvious, both measured:
 *
 *  - `--name` is **not** the branch name. Orca prefixes your git user and flattens
 *    slashes, so `--name bradley/ent-1303-x` yields branch
 *    `bradley791/bradley-ent-1303-x`. Passing Linear's `gitBranchName` therefore
 *    does not reproduce Linear's branch, and its branch-name autolinking will not
 *    fire — which is why `--linear-issue` is always passed. That link is what
 *    yannick reads back, and the only ticket join that survives the mangling.
 *  - `--base-branch` picks the *starting commit*, not an existing branch to check
 *    out. `orca worktree create` always makes a new branch; there is no flag that
 *    checks out an existing one.
 */
export function createWorktreeCommand(opts: {
  repoId: string;
  name: string;
  linearIssue?: string | null;
  baseBranch?: string | null;
}): string {
  const args = ["orca", "worktree", "create", "--repo", `id:${opts.repoId}`, "--name", opts.name];
  if (opts.linearIssue) args.push("--linear-issue", opts.linearIssue);
  if (opts.baseBranch) args.push("--base-branch", opts.baseBranch);
  return args.map((a) => (/^[A-Za-z0-9._:/-]+$/.test(a) ? a : shellQuote(a))).join(" ");
}

/**
 * Make a worktree for a piece of work.
 *
 * The one headless mutation that is not a *change* — it adds a directory and a
 * branch and touches nothing that already exists. Still gated, because it runs the
 * repo's setup script and names a branch (see `Capabilities.createWorktree`).
 *
 * No `--agent`/`--prompt`: verified that Orca's CLI has **no permission-mode flag
 * anywhere**, so an agent started that way would stop at the first permission
 * prompt — and a delegated task that stops on a prompt has not been delegated.
 * The worktree is created bare and the agent is started by the command typed into
 * its terminal, which can say `--permission-mode auto`.
 */
export async function createWorktree(opts: {
  repoId: string;
  name: string;
  linearIssue?: string | null;
  baseBranch?: string | null;
}): Promise<{ ok: boolean; path?: string; branch?: string; detail: string }> {
  await requireCapability("createWorktree");

  const args = ["worktree", "create", "--repo", `id:${opts.repoId}`, "--name", opts.name];
  if (opts.linearIssue) args.push("--linear-issue", opts.linearIssue);
  if (opts.baseBranch) args.push("--base-branch", opts.baseBranch);

  const r = await orcaJson<{ worktree?: { path?: string; branch?: string } }>(args, 180_000);
  if (!r.ok) return { ok: false, detail: r.error };

  const wt = r.result.worktree ?? {};
  return {
    ok: Boolean(wt.path),
    path: wt.path,
    branch: shortBranch(wt.branch ?? null) ?? undefined,
    detail: wt.path ? `created ${wt.branch ?? opts.name}` : "orca reported no worktree",
  };
}

// --- Worktrees: the one git write the orchestrator makes ------------------

/**
 * Check an **existing** branch out into a new worktree.
 *
 * Not `orca worktree create`, which always mints a *new* branch — there is no flag
 * that checks out one that already exists (see `createWorktreeCommand`). So this is
 * the orchestrator running git, which rule 3 otherwise forbids, and it earns the
 * exception the same way `createWorktree` does: it is purely **additive**. One
 * directory, no existing tree touched, no setup script, no branch created, and
 * `removeWorktree` undoes it completely. It is strictly less invasive than the
 * `createWorktree` capability, which runs arbitrary project shell and names a branch.
 *
 * Generic in the capability so a second agent needing an isolated tree does not have
 * to reimplement the git — or, worse, reach for git of its own outside this file.
 */
export async function addWorktree(opts: {
  capability: keyof Capabilities;
  repoPath: string;
  path: string;
  branch: string;
}): Promise<{ ok: boolean; path?: string; detail: string }> {
  await requireCapability(opts.capability);

  const r = await run(["git", "-C", opts.repoPath, "worktree", "add", opts.path, opts.branch], {
    timeoutMs: 120_000,
  });
  if (!r.ok) return { ok: false, detail: `git worktree add failed: ${r.stderr.trim().slice(0, 200)}` };
  return { ok: true, path: opts.path, detail: `created ${opts.path} on ${opts.branch}` };
}

/**
 * Remove one, and prune the administrative entry with it.
 *
 * `within` is the directory the path must sit inside. A caller can only ever remove a
 * tree it owns, which matters because the argument is a path and the operation
 * deletes a directory.
 *
 * Deliberately not `--force`: if git still thinks the tree is dirty, the removal
 * should fail loudly rather than quietly delete whatever was left in it.
 */
export async function removeWorktree(opts: {
  capability: keyof Capabilities;
  repoPath: string;
  path: string;
  within: string;
}): Promise<ActionResult> {
  await requireCapability(opts.capability);
  if (opts.path !== opts.within && !opts.path.startsWith(`${opts.within}/`)) {
    return { ok: false, detail: `${opts.path} is not inside ${opts.within}` };
  }

  const r = await run(["git", "-C", opts.repoPath, "worktree", "remove", opts.path], {
    timeoutMs: 60_000,
  });
  if (!r.ok) {
    return { ok: false, detail: `git worktree remove failed: ${r.stderr.trim().slice(0, 200)}` };
  }
  await run(["git", "-C", opts.repoPath, "worktree", "prune"], { timeoutMs: 30_000 });
  return { ok: true, detail: `removed ${opts.path}` };
}

// --- Outbound: gated AND type-guarded ------------------------------------

/**
 * Post a comment to a Linear issue.
 *
 * `body` is `Scrubbed`, so it must have been through `scrubOutbound`. It is
 * asserted clean again here: the type proves provenance, the assert proves the
 * content, and the second check costs nothing.
 */
export async function postLinearComment(
  issueId: string,
  body: Scrubbed,
): Promise<ActionResult> {
  await requireCapability("commentLinear");
  assertClean(body);

  const key = process.env.LINEAR_API_KEY;
  if (!key) return { ok: false, detail: "LINEAR_API_KEY is not set" };

  const res = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: { Authorization: key, "Content-Type": "application/json" },
    body: JSON.stringify({
      query: `mutation($id: String!, $body: String!) {
        commentCreate(input: { issueId: $id, body: $body }) { success }
      }`,
      variables: { id: issueId, body: String(body) },
    }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` };
  const payload = (await res.json()) as {
    data?: { commentCreate?: { success?: boolean } };
    errors?: { message?: string }[];
  };
  if (payload.errors?.length) {
    return { ok: false, detail: payload.errors.map((e) => e.message).join("; ") };
  }
  return {
    ok: payload.data?.commentCreate?.success === true,
    detail: `commented on ${issueId}`,
  };
}

/** Reply to a GitHub PR. Same two guarantees as the Linear path. */
export async function replyGithub(pr: number, body: Scrubbed): Promise<ActionResult> {
  await requireCapability("replyGithub");
  assertClean(body);

  const r = await run(["gh", "pr", "comment", String(pr), "--body", String(body)], {
    timeoutMs: 30_000,
  });
  return { ok: r.ok, detail: (r.ok ? r.stdout : r.stderr).trim().slice(0, 500) };
}

// --- Tasks handed to an agent --------------------------------------------

/**
 * What to ask Claude to do about a conflicted PR.
 *
 * Kept here, next to the delegation seam, because it is the same task text
 * whether a human reads it in a terminal or `runAgentAction` runs it headless
 * later. Pure and exported so its wording is testable.
 *
 * Two things it must get right, both learned from this repo:
 *
 *  - **Never rebase a stacked branch straight onto main.** Most PRs here are
 *    stacked, and their base is another PR's branch. Rebasing those onto main
 *    detaches them from the stack; `gt sync` + `gt restack` is the operation that
 *    keeps the stack intact. The base ref is passed in so the judgment is made on
 *    fact rather than assumption.
 *  - **Say what is uncommitted.** These checkouts routinely hold work in
 *    progress, and a rebase over it either fails or strands it.
 *  - **Name the push that actually works.** A conflict resolution is a rewritten
 *    history, so a plain `git push` is rejected; the safe form is
 *    `--force-with-lease`, and on a stack `gt submit --stack` is what carries the
 *    PRs above it along. Telling it only to "push" invites the unsafe version.
 */
export function conflictTask(facts: {
  pr?: number;
  branch: string;
  base: string;
  dirtyCount: number;
}): string {
  const target = facts.pr ? `PR #${facts.pr}` : `branch ${facts.branch}`;
  const stacked = facts.base !== "main";

  return [
    `Resolve the merge conflicts blocking ${target} (branch ${facts.branch}, base ${facts.base}).`,
    stacked
      ? `This branch is STACKED on ${facts.base}, not on main — use \`gt sync\` then \`gt restack\` so the rest of the stack stays attached. Do not rebase it directly onto main.`
      : `Its base is main, so rebase it onto origin/main (\`gt sync\` first if the stack needs it).`,
    facts.dirtyCount > 0
      ? `There are ${facts.dirtyCount} uncommitted file(s) in this checkout: deal with them safely first — commit or stash, never discard.`
      : "",
    "Resolve every conflict on the merits, keeping both sides' intent rather than taking one wholesale.",
    "Then typecheck and lint what you touched.",
    stacked
      ? "Commit the resolution and push it with `gt submit --stack`, so every PR above this one is updated too."
      : "Commit the resolution and push it — `gt submit`, or `git push --force-with-lease` if you push with git, since the rebase rewrote history and a plain push is rejected.",
    "Then tell me what you changed and anything you were unsure about. Do not merge the PR.",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * What to ask Claude to do about a PR's unresolved review comments.
 *
 * Only ever handed to a session in a checkout with nothing in flight — see
 * `localWorkBlocks` — so the branch is genuinely its own to work on. It says which
 * of the two situations it is in, because "you were just switched here" and "this
 * clone was already on the branch" imply different first moves.
 *
 * The one rule this task has that `conflictTask` does not: it posts to GitHub, so
 * it inherits the hard rule. A reply naming `repo-blue` would leak a local
 * checkout onto a shared PR, and no `Scrubbed` type can stop an agent the way it
 * stops this codebase — so the instruction is explicit.
 */
export function commentsTask(facts: {
  prs: { number: number; branch: string; base: string }[];
  alreadyOnBranch: boolean;
}): string {
  const first = facts.prs[0]!;
  const last = facts.prs[facts.prs.length - 1]!;
  const stacked = last.base !== "main";
  const several = facts.prs.length > 1;

  return [
    several
      ? `Address the unresolved review comments across this stack, bottom-up: ${facts.prs
          .map((p) => `#${p.number} (${p.branch})`)
          .join(" → ")}.`
      : `Address the unresolved review comments on PR #${first.number} (branch ${first.branch}, base ${first.base}).`,
    facts.alreadyOnBranch
      ? "This checkout is already on that branch, with a clean tree and nothing unpushed, so it is yours to work in."
      : "You are in a spare checkout that has just been switched to that branch, so it is yours to work in.",
    several
      ? "Take one PR at a time, in that order, switching branch as you go — a comment on the bottom PR is fixed on its own branch, not on the top one."
      : "",
    several
      ? `Read every unresolved thread on all of them first — \`gh pr view <n> --comments\` for each, and the review threads over \`gh api graphql\` if the CLI does not show them.`
      : `Read every unresolved thread first — \`gh pr view ${first.number} --comments\`, and the review threads over \`gh api graphql\` if the CLI does not show them.`,
    "For each thread: if it asks for a change you can make confidently, make it. If it needs a decision that is mine, or the right answer is genuinely ambiguous, ask me rather than guessing.",
    "Where a thread needs no code change, reply in it saying why and resolve it.",
    "Never name a local checkout or an absolute path in anything you post to GitHub — refer to the branch, the PR and file paths only.",
    "When the changes are done, typecheck and lint what you touched, then commit and push: " +
      (stacked || several
        ? "`gt submit --stack`, once, so every PR in the stack is updated together."
        : "`gt submit`, or `git push` with git."),
    several
      ? "Then tell me, PR by PR and thread by thread, what you changed, what you replied to, and anything you left for me. Do not merge anything."
      : "Then tell me, thread by thread, what you changed, what you replied to, and anything you left for me. Do not merge the PR.",
  ]
    .filter(Boolean)
    .join(" ");
}

/** What both ticket tasks say first: the title is not the requirement. */
function readTheTicketFirst(issue: LinearIssue): string {
  const facets = [issue.priorityName, issue.project, issue.team && `team ${issue.team}`]
    .filter(Boolean)
    .join(", ");

  return (
    `${issue.identifier} — "${issue.title}"${facets ? ` (${facets})` : ""}. ` +
    `Read the ticket itself first, at ${issue.url} (use Linear directly if you have it), ` +
    `so you are working from what it actually asks for rather than from its title.`
  );
}

/**
 * "Plan this ticket" — handed to a session started in plan mode.
 *
 * Says explicitly not to build anything. Plan mode already prevents most of it,
 * but the instruction is what stops it *trying* and reporting a wall of refused
 * tool calls as its plan.
 */
export function planTask(issue: LinearIssue): string {
  return [
    `Come up with a plan for ${readTheTicketFirst(issue)}`,
    "Then read the code it touches and write the plan: what changes where, in what order, what you are unsure about, and which decisions are mine.",
    "Do not write code, create a branch, or change anything yet — present the plan for approval first.",
  ].join(" ");
}

/**
 * "Just do this ticket" — handed to a session started in auto mode.
 *
 * For small work, so the exit condition matters more than the instructions: if it
 * turns out not to be small, stopping and saying so is the successful outcome, not
 * a failure. Without that it will grind through a redesign unattended.
 *
 * Posts outbound (a PR, and the ticket's state), so it inherits the hard rule.
 */
export function implementTask(issue: LinearIssue, branch: string | null): string {
  return [
    `Implement ${readTheTicketFirst(issue)}`,
    branch
      ? `You are on branch ${branch}, created from origin/main.`
      : `Create a branch off origin/main named for the ticket before you start.`,
    "Work it end to end: make the change, add or update the tests that cover it, and run the typecheck and lint for what you touched.",
    `If it turns out to be bigger than a small ticket, or a call is mine to make, stop and tell me what you found rather than guessing — that is a good outcome, not a failure.`,
    "Otherwise commit and open a PR with `gt submit`, move the ticket to In Progress if you have Linear access, and tell me what you did. Do not merge it.",
    "Never name a local checkout or an absolute path in anything you post to GitHub or Linear — refer to the branch, the PR and file paths only.",
  ].join(" ");
}

/**
 * "Review this for me" — handed to a session started in auto mode.
 *
 * Two things this has to get right that a naive prompt would not:
 *
 *  - **There is no working diff.** A freshly checked-out PR branch has nothing
 *    staged or unstaged, so "review the changes" on its own gets you "there are no
 *    changes". The diff to review is the PR's own diff against its base, and the
 *    task says so with the command that produces it.
 *  - **A stack is reviewed bottom-up, one PR at a time**, each against its own
 *    base. Reviewing the whole range as one diff attributes changes to the wrong
 *    PR and makes the comments unusable.
 *
 * It reviews but does not post: this is someone else's PR, and what goes on it
 * under your name is his call.
 */
export function reviewTask(
  prs: { number: number; title: string; base: string }[],
  author: string,
): string {
  const first = prs[0]!;
  const stacked = prs.length > 1;

  return [
    stacked
      ? `Review ${author}'s stack, bottom-up: ${prs.map((p) => `#${p.number}`).join(" → ")}.`
      : `Review ${author}'s PR #${first.number} — "${first.title}" (base ${first.base}).`,
    `You are in a spare checkout with #${first.number} checked out via gh, so there is no working diff.`,
    stacked
      ? `Review each PR against its own base, in order — \`gh pr diff <n>\` for the diff and \`gh pr checkout <n>\` to move up the stack: ${prs
          .map((p) => `#${p.number} vs ${p.base}`)
          .join(", ")}.`
      : `The diff to review is the PR's own diff against ${first.base}: \`gh pr diff ${first.number}\`.`,
    "Read enough of the surrounding code to judge each finding, rather than reviewing the diff in isolation.",
    "Call out any large changes specifically — anything sweeping, structural, or touching a data model — so I can look at those first.",
    "Then give me the review: what is wrong, what is debatable, and what you would approve.",
    "Do not post anything to GitHub, request changes, or approve — I decide what gets sent.",
  ].join(" ");
}

/**
 * Why work in flight makes delegating this branch a bad idea, or null if it is
 * free.
 *
 * A branch checked out somewhere is *not* itself a reason to refuse — nobody is
 * switching that checkout away, so there is nothing to strand, and an idle clean
 * clone sitting on the branch is the best place to do the work. This is
 * deliberately NOT `borrowable()`: that test answers a different question ("may I
 * point this checkout at another branch"), where an unfinished session is
 * disqualifying.
 *
 * What actually collides with an agent that edits, commits and pushes:
 *
 *   1. uncommitted files, which it would rebase over or commit by accident;
 *   2. commits that exist only locally, which it would push or rewrite;
 *   3. a session that is doing something right now — two writers in one tree.
 *
 * An `unknown` status counts as active: a status this code does not recognise must
 * never read as "safe to write under".
 *
 * Pure, and separate from the route, because this is the rule worth testing.
 */
export function localWorkBlocks(streams: Stream[], branch: string): string | null {
  const here = streams.find((s) => s.checkout.branch === branch);
  if (!here) return null;

  const { checkout, session } = here;
  // Same distinction as `borrowBlockers`: an untracked scratch file is not work in
  // flight, and one of them should not stop an agent working the branch.
  const tracked = checkout.dirtyCount - checkout.untrackedCount;
  const wip = [
    // Same principle as the `unknown` session status just below: a git state this
    // code could not read must never come out as "safe to write under". Without
    // this, a failed `git status` yields zero dirty files and reads as clean.
    !checkout.gitKnown ? "an unreadable git state" : "",
    tracked > 0 ? `${tracked} uncommitted file(s)` : "",
    checkout.unpushed > 0 ? `${checkout.unpushed} unpushed commit(s)` : "",
    checkout.unpushed < 0 ? "no upstream branch" : "",
    sessionIsActive(session) ? describeSession(session!) : "",
  ].filter(Boolean);

  if (!wip.length) return null;
  return `${checkoutLabel(checkout)} is on that branch with ${wip.join(" and ")} — do it there instead`;
}

/**
 * Why this checkout cannot be borrowed for someone else's branch, or null if it
 * can.
 *
 * The question is not "is a session attached" — every clone here has one — but
 * "would switching this branch destroy or strand anything":
 *
 *   1. uncommitted files, which a switch would drag along or refuse;
 *   2. commits not on the remote, which would be easy to forget on another branch;
 *   3. a session mid-move — switching the tree under it is the collision;
 *   4. unfinished todos, which are an explicit record of work not done.
 *
 * A finished session's **recap is not a blocker**. It used to be, on the theory
 * that anything worth resuming was worth protecting, and the result was
 * "no checkout is free to borrow" while two clones sat clean, pushed and idle. A
 * recap is prose about work that is already committed and pushed; switching branch
 * strands nothing, and `git switch -` puts it back.
 */
export function borrowBlockers(
  stream: Stream,
  repo: string,
  /**
   * Anything the caller knows that the snapshot does not — in practice, a clone
   * handed to Claude seconds ago, whose session is still too young to look busy.
   * Passed in rather than imported so the rule stays pure and testable.
   */
  alsoBusy?: (checkoutPath: string) => string | null,
): string | null {
  const { checkout, session } = stream;
  if (checkout.repo !== repo) {
    return `a clone of ${checkout.repo ?? "no known repo"}`;
  }
  /**
   * The canonical checkout is never borrowable.
   *
   * Under the worktree model this is the one tree that must keep its branch: git
   * refuses to check out a branch that is already live in another worktree, so
   * switching the main worktree onto someone's branch also breaks
   * `git worktree add` for it. Note this reverses an old preference — `freeCheckout`
   * used to *prefer* the checkout sitting on main as the least disruptive, which
   * now picks the worst possible one.
   */
  if (checkout.orca?.isMain) return "the canonical checkout — make a worktree instead";
  const pending = session?.todos.filter((t) => t.status !== "completed") ?? [];
  // Untracked files are not work a branch switch can strand: no branch refers to
  // them, git carries them along, nothing is lost. Counting them made
  // repo-green "1 uncommitted file(s)" over a stray experiment script.
  const tracked = checkout.dirtyCount - checkout.untrackedCount;
  const reasons = [
    // An unread git state is not a clean one — see `localWorkBlocks`.
    !checkout.gitKnown ? "an unreadable git state" : "",
    tracked > 0 ? `${tracked} uncommitted file(s)` : "",
    checkout.unpushed > 0 ? `${checkout.unpushed} unpushed commit(s)` : "",
    checkout.unpushed < 0 ? "no upstream branch" : "",
    sessionIsActive(session) ? describeSession(session!) : "",
    pending.length > 0 ? `${pending.length} unfinished todo(s)` : "",
    alsoBusy?.(checkout.path) ?? "",
  ].filter(Boolean);

  return reasons.length ? reasons.join(", ") : null;
}

/**
 * Why nothing could be borrowed, checkout by checkout.
 *
 * "No checkout is free to borrow" on its own is unanswerable — the reply is "but
 * red and green are free", and only the server can say which clause disagreed.
 *
 * Takes the same `alsoBusy` the picker uses, because the two disagreeing is worse
 * than either being wrong: the refusal read "nothing is free — repo-blue:
 * free" once the picker learned about recent hand-offs and this did not.
 */
export function whyNoneFree(
  streams: Stream[],
  repo: string,
  alsoBusy?: (checkoutPath: string) => string | null,
): string {
  const clones = streams.filter((s) => s.checkout.repo === repo);
  if (clones.length === 0) return `no clone of ${repo} is checked out here`;

  return clones
    .map((s) => `${checkoutLabel(s.checkout)}: ${borrowBlockers(s, repo, alsoBusy) ?? "free"}`)
    .join("; ");
}

/**
 * Is this session doing something right now?
 *
 * One definition, used both to refuse a hand-off and to decide whether a session
 * can be handed a task directly. Only an idle session that is not mid-turn counts
 * as free; an `unknown` status counts as active, because a status this code does
 * not recognise must never read as "safe to write under".
 */
export function sessionIsActive(session: ClaudeSession | null | undefined): boolean {
  if (!session) return false;
  return !(session.status === "idle" && !session.midTurn);
}

/** "a busy session", "an unknown session" — the article has to be earned. */
export function describeSession(session: ClaudeSession): string {
  const state = session.midTurn ? "mid-turn" : session.status;
  return `${/^[aeiou]/.test(state) ? "an" : "a"} ${state} session`;
}

/**
 * Prefix for a task typed into a session that is already open on the branch.
 *
 * It has context — it may have just done the work the row is about — and that
 * context can also be stale, so the one thing worth saying is: look again.
 */
export const RESUMED_PREFIX =
  "Continuing in this same session and checkout: re-read the current state of the branch and the PR " +
  "rather than trusting what you remember, then do the following.";

/**
 * Reply inside a review thread, where the question was asked.
 *
 * Not `replyGithub`, which posts at the PR level. That is right for "here is what I
 * changed in response to your review" and wrong for answering one question: the
 * thread stays unanswered, the reviewer stays owed, and the board goes on saying so.
 * GraphQL is the only way in — REST cannot address a review thread.
 */
export async function replyToThread(threadId: string, body: Scrubbed): Promise<ActionResult> {
  await requireCapability("replyComments");
  assertClean(body);

  const r = await run(
    [
      "gh",
      "api",
      "graphql",
      "-f",
      "query=mutation($t:ID!,$b:String!){addPullRequestReviewThreadReply(" +
        "input:{pullRequestReviewThreadId:$t,body:$b}){comment{url}}}",
      "-f",
      `t=${threadId}`,
      "-f",
      `b=${String(body)}`,
    ],
    { timeoutMs: 30_000 },
  );
  return { ok: r.ok, detail: (r.ok ? r.stdout : r.stderr).trim().slice(0, 300) };
}

/**
 * Mark a thread resolved.
 *
 * Its own capability, and deliberately not folded into the reply. A wrong reply is
 * recoverable in public — you post a correction and both are visible. Resolving
 * removes the thread from the reviewer's default view, so a wrong resolve does not
 * read as a mistake, it reads as agreement, and the person who loses is the reviewer
 * who never learns their point went unanswered.
 */
export async function resolveThread(threadId: string): Promise<ActionResult> {
  await requireCapability("resolveThreads");

  const r = await run(
    [
      "gh",
      "api",
      "graphql",
      "-f",
      "query=mutation($t:ID!){resolveReviewThread(input:{threadId:$t}){thread{isResolved}}}",
      "-f",
      `t=${threadId}`,
    ],
    { timeoutMs: 30_000 },
  );
  return { ok: r.ok, detail: (r.ok ? r.stdout : r.stderr).trim().slice(0, 300) };
}

// --- Tier 3: unattended delegation ---------------------------------------

export interface AgentRun extends ActionResult {
  sessionId?: string;
  /**
   * The `structured_output` field, when a schema was demanded.
   *
   * Validated by the CLI against the schema before it gets here, so a caller that
   * asked for a shape either gets that shape or gets nothing — never prose it has to
   * guess at, which is the failure mode that makes an agent's verdict unusable.
   */
  structured?: unknown;
  /** Raw stdout+stderr, for the log file. Never rendered anywhere. */
  log: string;
  timedOut: boolean;
}

/**
 * Delegate a resolution to a headless agent in the target checkout.
 *
 * Three deliberate departures from how this was originally sketched:
 *
 *  - **Not `--bg`.** A backgrounded run returns immediately with no exit code and
 *    no output, which would leave `withCheckoutLock` released while the agent is
 *    still rewriting the tree. The lock is the safety model; holding it until the
 *    process exits is the whole point. `-p` persists a session too, so the audit
 *    trail is not lost by awaiting it.
 *  - **`--output-format json`**, so the outcome is a value rather than prose to
 *    scrape. `session_id` goes into the watch record: that is the audit trail.
 *  - **`acceptEdits`, never `bypassPermissions`**, which would void the allowlist.
 *
 * The timeout kills `claude`, but NOT a `gt` it has already spawned — so a timed-out
 * run can leave a rebase in progress. That is why the caller opens the breaker on a
 * timeout rather than simply retrying.
 */
export async function runAgentAction(
  checkoutPath: string,
  task: string,
  opts: {
    /** Which grant authorises this run. Named by the agent, checked here. */
    capability: keyof Capabilities;
    /** The agent's entire authority. See its own `task.ts` for what and why. */
    allowedTools: readonly string[];
    name?: string;
    timeoutMs?: number;
    maxBudgetUsd?: number;
    /** JSON Schema. Forces the run to return a value rather than a paragraph. */
    jsonSchema?: unknown;
    /** Extra caps for an agent whose job is bounded. */
    maxTurns?: number;
  },
): Promise<AgentRun> {
  await requireCapability(opts.capability);
  const { name = "orch:agent", timeoutMs = 30 * 60_000, maxBudgetUsd = 10 } = opts;

  return withCheckoutLock(checkoutPath, async () => {
    const argv = [
      "claude",
      "-p",
      "--output-format",
      "json",
      "--permission-mode",
      "acceptEdits",
      "-n",
      name,
      "--max-budget-usd",
      String(maxBudgetUsd),
      "--allowedTools",
      ...opts.allowedTools,
      "--disallowedTools",
      "WebFetch",
      "WebSearch",
      ...(opts.jsonSchema ? ["--json-schema", JSON.stringify(opts.jsonSchema)] : []),
      ...(opts.maxTurns ? ["--max-turns", String(opts.maxTurns)] : []),
      task,
    ];

    const started = Date.now();
    const r = await run(argv, { cwd: checkoutPath, timeoutMs, env: agentEnv() });
    const log = `${r.stdout}\n${r.stderr}`.trim();
    // Bun reports a killed process as a non-zero exit; the elapsed time is what
    // distinguishes "it failed" from "we killed it".
    const timedOut = !r.ok && Date.now() - started >= timeoutMs - 1_000;

    let sessionId: string | undefined;
    let structured: unknown;
    let detail = r.ok ? "resolution agent finished" : `resolution agent exited ${r.code}`;
    try {
      const parsed = JSON.parse(r.stdout) as {
        is_error?: boolean;
        result?: string;
        session_id?: string;
        structured_output?: unknown;
      };
      sessionId = parsed.session_id;
      structured = parsed.structured_output;
      if (typeof parsed.result === "string") detail = parsed.result.slice(0, 400);
      if (parsed.is_error) return { ok: false, detail, sessionId, structured, log, timedOut };
    } catch {
      // Non-JSON stdout means the run died before it could report. The exit code
      // still tells us whether to believe it.
    }

    return { ok: r.ok, detail, sessionId, structured, log, timedOut };
  });
}

/**
 * The environment an agent gets: this process's, minus the things it has no
 * business holding, plus the one thing Graphite needs.
 *
 * `PKG_EXECPATH` is set when this server runs under bun, and a nested Graphite
 * invocation inherits it and re-enters the wrong binary — the repo's own pre-push
 * script strips it for exactly this reason.
 */
function agentEnv(): Record<string, string | undefined> {
  const env = { ...process.env };
  delete env.PKG_EXECPATH;
  delete env.LINEAR_API_KEY;
  return env;
}
