import { describe, expect, test } from "bun:test";
import { CONFLICT_TOOLS, NotPermitted, autoConflictTask, borrowBlockers, whyNoneFree, commentsTask, conflictTask, gtRestack, gtSync, implementTask, localWorkBlocks, planTask, reviewTask, postLinearComment, replyGithub, runAgentAction } from "./actions.ts";
import { scrubOutbound, isClean } from "./scrub.ts";
import { shellQuote } from "./sh.ts";
import { loadConfig, DEFAULT_CAPABILITIES } from "./config.ts";
import type { Stream } from "./join.ts";
import type { Checkout, ClaudeSession, LinearIssue } from "./types.ts";

describe("everything is off by default", () => {
  test("no capability is enabled without explicit config", () => {
    for (const [name, value] of Object.entries(DEFAULT_CAPABILITIES)) {
      expect(value, `${name} must default to false`).toBe(false);
    }
  });

  test("loadConfig yields report-only when no config file exists", async () => {
    const config = await loadConfig();
    // If you have enabled something deliberately this will differ, so assert
    // the shape rather than the values, and assert the defaults separately above.
    for (const key of Object.keys(DEFAULT_CAPABILITIES)) {
      expect(typeof config.capabilities[key as keyof typeof DEFAULT_CAPABILITIES]).toBe("boolean");
    }
  });
});

describe("gated actions refuse until enabled", () => {
  // These run against real config. They must refuse before doing any work, so a
  // bogus path is safe: the capability check comes first.
  const nowhere = "/nonexistent/checkout";

  test("gtSync refuses", async () => {
    const config = await loadConfig();
    if (config.capabilities.sync) return; // enabled deliberately; nothing to assert
    await expect(gtSync(nowhere)).rejects.toThrow(NotPermitted);
  });

  test("gtRestack refuses", async () => {
    const config = await loadConfig();
    if (config.capabilities.restack) return;
    await expect(gtRestack(nowhere)).rejects.toThrow(NotPermitted);
  });

  test("agent delegation refuses", async () => {
    const config = await loadConfig();
    if (config.capabilities.resolveConflicts) return;
    await expect(runAgentAction(nowhere, "do a thing")).rejects.toThrow(NotPermitted);
  });

  test("the error names the config key to flip", async () => {
    const config = await loadConfig();
    if (config.capabilities.sync) return;
    try {
      await gtSync(nowhere);
      throw new Error("should have refused");
    } catch (err) {
      expect(err).toBeInstanceOf(NotPermitted);
      expect((err as Error).message).toContain("capabilities.sync");
    }
  });
});

describe("the conflict task tells the truth about the stack", () => {
  const stacked = {
    pr: 1007,
    branch: "dev/abc-572-enforce-org-model-blocks",
    base: "dev/abc-570-parent-work",
    dirtyCount: 0,
  };

  test("a branch based on main is rebased onto main", () => {
    const task = conflictTask({ ...stacked, base: "main" });
    expect(task).toContain("#1007");
    expect(task).toContain("origin/main");
    expect(task).not.toContain("STACKED");
  });

  test("a stacked branch is restacked, never rebased onto main", () => {
    // The real hazard: most PRs here are stacked, and rebasing one straight onto
    // main detaches it from the stack.
    const task = conflictTask(stacked);
    expect(task).toContain("gt sync");
    expect(task).toContain("gt restack");
    expect(task).toContain("Do not rebase it directly onto main");
  });

  test("uncommitted work is named, not silently rebased over", () => {
    expect(conflictTask({ ...stacked, dirtyCount: 10 })).toContain("10 uncommitted file(s)");
    expect(conflictTask(stacked)).not.toContain("uncommitted");
  });

  test("it tells Claude to push, and names a push that works", () => {
    // A resolved conflict is a rewritten history: a plain `git push` is rejected,
    // so "push it" on its own would invite the unsafe form.
    expect(conflictTask(stacked)).toContain("gt submit --stack");

    const onMain = conflictTask({ ...stacked, base: "main" });
    expect(onMain).toContain("Commit the resolution and push it");
    expect(onMain).toContain("--force-with-lease");
  });

  test("pushing is as far as it goes — merging is not its call", () => {
    expect(conflictTask(stacked)).toContain("Do not merge the PR");
  });

  test("it survives being typed into a real shell, backticks and all", async () => {
    // The task is prose containing `gt sync`, an apostrophe and slashes, and it
    // reaches the terminal as a shell string. Ask a shell what it makes of it.
    const task = conflictTask(stacked);
    const proc = Bun.spawn(["/bin/sh", "-c", `printf %s ${shellQuote(task)}`], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);

    expect(code).toBe(0);
    expect(out).toBe(task);
  });

  test("shellQuote neutralises an injected command", () => {
    expect(shellQuote("a'; rm -rf /; echo 'b")).toBe(`'a'\\''; rm -rf /; echo '\\''b'`);
  });
});

describe("the comments task can be handed to an agent safely", () => {
  const facts = {
    prs: [{ number: 1009, branch: "dev/config-snapshots", base: "main" }],
    alreadyOnBranch: false,
  };

  test("it covers every step: read, fix, ask, reply, resolve, push", () => {
    const task = commentsTask(facts);
    expect(task).toContain("#1009");
    expect(task).toContain("Read every unresolved thread");
    expect(task).toContain("ask me rather than guessing");
    expect(task).toContain("reply in it saying why and resolve it");
    expect(task).toContain("commit and push");
    expect(task).toContain("Do not merge the PR");
  });

  test("a stacked branch pushes the whole stack", () => {
    expect(
      commentsTask({
        ...facts,
        prs: [{ number: 1009, branch: "dev/config-snapshots", base: "dev/config-base" }],
      }),
    ).toContain("gt submit --stack");
  });

  test("it says which checkout it woke up in", () => {
    expect(commentsTask(facts)).toContain("just been switched to that branch");
    expect(commentsTask({ ...facts, alreadyOnBranch: true })).toContain(
      "already on that branch",
    );
  });

  test("it forbids leaking a checkout name onto the PR — the one hard rule", () => {
    // This task posts to GitHub through an agent, where no Scrubbed type can
    // stop it, so the instruction has to be in the prose.
    expect(commentsTask(facts)).toContain("Never name a local checkout");
  });

  test("the task text would itself pass the outbound scrubber", () => {
    // It names a branch, a PR and file paths, and nothing local.
    expect(isClean(commentsTask(facts))).toBe(true);
  });

  test("a whole stack is one pass, branch by branch, submitted once", () => {
    const stack = commentsTask({
      prs: [
        { number: 1017, branch: "08-11-resolve_a_temporary_boost", base: "08-11-add_the_table" },
        { number: 1018, branch: "08-11-grant_and_cancel", base: "08-11-resolve_a_temporary_boost" },
        { number: 1019, branch: "08-11-let_admins_boost", base: "08-11-grant_and_cancel" },
      ],
      alreadyOnBranch: true,
    });

    expect(stack).toContain("bottom-up: #1017");
    expect(stack).toContain("#1019");
    // Each branch carries its own fixes — this is the mistake worth preventing.
    expect(stack).toContain("a comment on the bottom PR is fixed on its own branch");
    expect(stack).toContain("`gt submit --stack`, once");
    expect(stack).toContain("Do not merge anything");
    expect(isClean(stack)).toBe(true);
  });
});

describe("reviewing someone else's PR", () => {
  const one = [{ number: 1014, title: "stamp provider_cost_usd", base: "main" }];
  const stack = [
    { number: 1014, title: "stamp provider_cost_usd", base: "main" },
    { number: 1015, title: "tier-price computeCost", base: "dev/cost-1" },
  ];

  test("it names the author and the PR it is reading", () => {
    const task = reviewTask(one, "author-a");
    expect(task).toContain("author-a's PR #1014");
    expect(task).toContain("stamp provider_cost_usd");
  });

  test("it says where the diff is, because there is no working diff", () => {
    // A freshly checked-out PR branch has nothing staged or unstaged, so "review
    // the changes" on its own gets you "there are no changes".
    const task = reviewTask(one, "author-a");
    expect(task).toContain("there is no working diff");
    expect(task).toContain("gh pr diff 1014");
    expect(task).toContain("against main");
  });

  test("a stack is reviewed bottom-up, each PR against its own base", () => {
    const task = reviewTask(stack, "author-a");
    expect(task).toContain("bottom-up: #1014 → #1015");
    expect(task).toContain("#1014 vs main");
    expect(task).toContain("#1015 vs dev/cost-1");
    expect(task).toContain("gh pr checkout <n>");
  });

  test("large changes are called out first", () => {
    expect(reviewTask(one, "a")).toContain("Call out any large changes specifically");
  });

  test("it reads but never posts — that is your call", () => {
    const task = reviewTask(one, "a");
    expect(task).toContain("Do not post anything to GitHub, request changes, or approve");
  });

  test("nothing in it can be garbled by cmux send", () => {
    expect(reviewTask(stack, "a")).not.toContain("\\");
  });
});

describe("starting a ticket: plan it, or just do it", () => {
  const issue = (over: Partial<LinearIssue> = {}): LinearIssue => ({
    identifier: "ABC-1197",
    title: "temp credit limit boost",
    url: "https://linear.app/example/issue/ABC-1197",
    state: "Todo",
    stateType: "unstarted",
    priority: 2,
    priorityName: "High",
    project: "Credit Center",
    cycle: null,
    team: "ENT",
    branchName: "dev/abc-1197-temp-credit-limit-boost",
    parent: null,
    labels: [],
    updatedAt: "2026-08-11T08:00:00Z",
    deadline: null,
    deadlineKind: null,
    prNumbers: [],
    blockedBy: [],
    ...over,
  });

  test("both tasks send it to the ticket, not to the title", () => {
    for (const task of [planTask(issue()), implementTask(issue(), "b")]) {
      expect(task).toContain("ABC-1197");
      expect(task).toContain("https://linear.app/example/issue/ABC-1197");
      expect(task).toContain("rather than from its title");
      // Priority and project are the cheap context we already have.
      expect(task).toContain("High, Credit Center, team ENT");
    }
  });

  test("planning builds nothing", () => {
    const task = planTask(issue());
    expect(task).toContain("Do not write code, create a branch, or change anything yet");
    expect(task).toContain("present the plan for approval");
    expect(task).not.toContain("gt submit");
  });

  test("auto work is told where it is, or to make a branch itself", () => {
    expect(implementTask(issue(), "dev/abc-1197-temp-credit-limit-boost")).toContain(
      "You are on branch dev/abc-1197-temp-credit-limit-boost, created from origin/main",
    );
    expect(implementTask(issue(), null)).toContain("Create a branch off origin/main");
  });

  test("auto work has an exit: stopping on something big is success", () => {
    // Without this it grinds through a redesign unattended.
    const task = implementTask(issue(), "b");
    expect(task).toContain("bigger than a small ticket");
    expect(task).toContain("that is a good outcome, not a failure");
  });

  test("auto work ships a PR but never merges it", () => {
    const task = implementTask(issue(), "b");
    expect(task).toContain("gt submit");
    expect(task).toContain("Do not merge it");
  });

  test("auto work posts outbound, so it inherits the hard rule", () => {
    expect(implementTask(issue(), "b")).toContain("Never name a local checkout");
    expect(isClean(implementTask(issue(), "b"))).toBe(true);
    expect(isClean(planTask(issue()))).toBe(true);
  });

  test("neither can be garbled by cmux send", () => {
    expect(planTask(issue())).not.toContain("\\");
    expect(implementTask(issue(), "b")).not.toContain("\\");
  });

  test("a ticket with no project or priority still reads properly", () => {
    const bare = issue({ project: null, priorityName: "No priority", team: null });
    expect(planTask(bare)).toContain('ABC-1197 — "temp credit limit boost" (No priority)');
  });
});

describe("what makes a checkout free to borrow", () => {
  const REPO = "owner/<repo>";
  const clone = (over: Partial<Checkout> = {}): Checkout => ({
    path: "~/source/repo-green",
    name: "repo-green",
    orca: null,
    gitKnown: true,
    branch: "main",
    dirtyCount: 0,
    untrackedCount: 0,
    dirtyFiles: [],
    unpushed: 0,
    repo: REPO,
    headSha: "abc",
    ...over,
  });
  const idle = (over: Partial<ClaudeSession> = {}): ClaudeSession => ({
    pid: 1, alive: true, sessionId: "s", cwd: "~/source/repo-green",
    status: "idle", name: null, statusUpdatedAt: null, lastActivityAt: 1, title: null,
    awaySummary: null, permissionMode: "default", planFile: null, gitBranch: "main",
    prNumbers: [], lastAssistantText: null, midTurn: false, todos: [], ...over,
  });
  const clean = (over: Partial<Stream> = {}): Stream => ({
    checkout: clone(), session: idle(), otherSessions: [], ticket: null, pr: null,
    stack: null, ...over,
  });

  test("clean, pushed and idle is free", () => {
    expect(borrowBlockers(clean(), REPO)).toBeNull();
    expect(borrowBlockers(clean({ session: null }), REPO)).toBeNull();
  });

  test("a git state that could not be read is not a clean one", () => {
    // The trap this closes: a failed `git status` produces zero dirty files, and
    // zero dirty files is exactly what a pristine tree produces. Defaulting to
    // "clean" would switch a branch out from under uncommitted work.
    const unreadable = clean({ checkout: clone({ gitKnown: false }) });
    expect(borrowBlockers(unreadable, REPO)).toContain("unreadable git state");
  });

  test("the canonical checkout is never borrowed", () => {
    // Two worktrees cannot hold one branch, so switching the main worktree onto
    // someone's branch breaks `git worktree add` for that branch everywhere else.
    const main = clean({
      checkout: clone({
        orca: {
          id: "r::/p",
          displayName: "main",
          isMain: true,
          workspaceStatus: null,
          linearIssue: null,
          linkedPr: null,
        },
      }),
    });
    expect(borrowBlockers(main, REPO)).toContain("canonical checkout");
  });

  test("a finished session's recap does NOT block it — the reported bug", () => {
    // "no checkout is free to borrow" while two clones sat clean, pushed and idle.
    // A recap is prose about work already committed and pushed.
    const withRecap = clean({
      session: idle({
        awaySummary: "Resolved all three review comments; both PRs pushed.",
        lastAssistantText: "Anything else?",
      }),
    });
    expect(borrowBlockers(withRecap, REPO)).toBeNull();
  });

  test("but an unfinished todo does — that is a record of work not done", () => {
    const todo = clean({
      session: idle({ todos: [{ id: "1", subject: "wire up the modal", status: "in_progress" }] }),
    });
    expect(borrowBlockers(todo, REPO)).toBe("1 unfinished todo(s)");
  });

  test("uncommitted files, unpushed commits and a live session all block it", () => {
    expect(borrowBlockers(clean({ checkout: clone({ dirtyCount: 2 }) }), REPO)).toBe(
      "2 uncommitted file(s)",
    );
    expect(borrowBlockers(clean({ checkout: clone({ unpushed: 3 }) }), REPO)).toBe(
      "3 unpushed commit(s)",
    );
    expect(borrowBlockers(clean({ checkout: clone({ unpushed: -1 }) }), REPO)).toBe(
      "no upstream branch",
    );
    expect(borrowBlockers(clean({ session: idle({ status: "busy" }) }), REPO)).toBe(
      "a busy session",
    );
    // A session sitting on a permission prompt is mid-move too.
    expect(borrowBlockers(clean({ session: idle({ status: "waiting" }) }), REPO)).toBe(
      "a waiting session",
    );
  });

  test("a clone of another repo is never a candidate", () => {
    const ops = clean({ checkout: clone({ repo: "owner/rogo-ops", name: "rogo-ops" }) });
    expect(borrowBlockers(ops, REPO)).toBe("a clone of owner/rogo-ops");
  });

  test("every reason at once, so one fix is not a guess", () => {
    const messy = clean({
      checkout: clone({ dirtyCount: 2, unpushed: 1 }),
      session: idle({ status: "busy" }),
    });
    expect(borrowBlockers(messy, REPO)).toBe(
      "2 uncommitted file(s), 1 unpushed commit(s), a busy session",
    );
  });

  test("the refusal names every clone and its reason", () => {
    // "No checkout is free to borrow" alone is unanswerable.
    const why = whyNoneFree(
      [
        clean({ checkout: clone({ name: "repo-red", dirtyCount: 2 }) }),
        clean({ checkout: clone({ name: "repo-green" }) }),
        clean({ checkout: clone({ name: "rogo-ops", repo: "owner/rogo-ops" }) }),
      ],
      REPO,
    );
    expect(why).toContain("repo-red: 2 uncommitted file(s)");
    expect(why).toContain("repo-green: free");
    // Clones of other repos are not listed at all; they were never candidates.
    expect(why).not.toContain("rogo-ops");
  });

  test("and says so plainly when there is no clone of the repo at all", () => {
    expect(whyNoneFree([], REPO)).toBe(`no clone of ${REPO} is checked out here`);
  });
});

describe("a branch with work in flight is never delegated", () => {
  const checkout = (over: Partial<Checkout> = {}): Checkout => ({
    path: "~/source/repo-red",
    name: "repo-red",
    orca: null,
    gitKnown: true,
    branch: "dev/abc-1131-credits",
    dirtyCount: 0,
    untrackedCount: 0,
    dirtyFiles: [],
    unpushed: 0,
    repo: "owner/<repo>",
    headSha: "abc",
    ...over,
  });
  const session = (over: Partial<ClaudeSession> = {}): ClaudeSession => ({
    pid: 1, alive: true, sessionId: "s", cwd: "~/source/repo-red",
    status: "idle", name: null, statusUpdatedAt: null, lastActivityAt: 1, title: null,
    awaySummary: null, permissionMode: "default", planFile: null,
    gitBranch: "dev/abc-1131-credits", prNumbers: [], lastAssistantText: null,
    midTurn: false, todos: [], ...over,
  });
  const stream = (over: Partial<Stream> = {}): Stream => ({
    checkout: checkout(), session: null, otherSessions: [], ticket: "ABC-1131",
    pr: null, stack: null, ...over,
  });

  const BRANCH = "dev/abc-1131-credits";

  test("a branch checked out nowhere is free", () => {
    expect(localWorkBlocks([stream()], "dev/some-other-branch")).toBeNull();
    expect(localWorkBlocks([], BRANCH)).toBeNull();
  });

  test("checked out, clean and idle is free — that is the best place to do it", () => {
    // Merely being checked out is not a hazard: nobody is switching that clone
    // away, so there is nothing to strand.
    expect(localWorkBlocks([stream()], BRANCH)).toBeNull();
    expect(localWorkBlocks([stream({ session: session() })], BRANCH)).toBeNull();
  });

  test("an idle session with unfinished business is still fine", () => {
    // Deliberately unlike borrowable(): a recap matters when you would switch the
    // checkout to another branch, not when the agent works on this same one.
    const recap = session({ awaySummary: "Addressed two of four comments." });
    expect(localWorkBlocks([stream({ session: recap })], BRANCH)).toBeNull();
  });

  test("uncommitted work blocks it, and is named", () => {
    const why = localWorkBlocks([stream({ checkout: checkout({ dirtyCount: 3 }) })], BRANCH);
    expect(why).toContain("repo-red is on that branch with 3 uncommitted file(s)");
    expect(why).toContain("do it there instead");
  });

  test("so do unpushed commits, a missing upstream, and a session mid-move", () => {
    expect(localWorkBlocks([stream({ checkout: checkout({ unpushed: 17 }) })], BRANCH)).toContain(
      "17 unpushed commit(s)",
    );
    expect(localWorkBlocks([stream({ checkout: checkout({ unpushed: -1 }) })], BRANCH)).toContain(
      "no upstream branch",
    );
    expect(localWorkBlocks([stream({ session: session({ status: "busy" }) })], BRANCH)).toContain(
      "a busy session",
    );
    expect(localWorkBlocks([stream({ session: session({ midTurn: true }) })], BRANCH)).toContain(
      "a mid-turn session",
    );
    expect(localWorkBlocks([stream({ session: session({ status: "waiting" }) })], BRANCH)).toContain(
      "a waiting session",
    );
  });

  test("an unrecognised session status counts as active, never as safe", () => {
    expect(localWorkBlocks([stream({ session: session({ status: "unknown" }) })], BRANCH)).toContain(
      "an unknown session",
    );
  });

  test("every reason is reported at once, not one at a time", () => {
    const why = localWorkBlocks(
      [stream({ checkout: checkout({ dirtyCount: 2, unpushed: 5 }), session: session({ status: "busy" }) })],
      BRANCH,
    );
    expect(why).toContain("2 uncommitted file(s)");
    expect(why).toContain("5 unpushed commit(s)");
    expect(why).toContain("a busy session");
  });
});

describe("outbound bodies must be Scrubbed", () => {
  test("a scrubbed body is accepted by the type system", () => {
    // The value of this test is that it compiles: postLinearComment/replyGithub
    // take Scrubbed, so a raw string is a compile error at every call site.
    const body = scrubOutbound("ABC-1134: rebased onto main, checks green.");
    expect(typeof body).toBe("string");
    expect(postLinearComment).toBeInstanceOf(Function);
    expect(replyGithub).toBeInstanceOf(Function);
  });

  test("a body naming a checkout never becomes Scrubbed at all", () => {
    // The leak is stopped before an action is even reachable.
    expect(() => scrubOutbound("rebased in blue")).toThrow();
  });

  test("outbound actions refuse when not enabled", async () => {
    const config = await loadConfig();
    const body = scrubOutbound("ABC-1134: rebased onto main.");
    if (!config.capabilities.commentLinear) {
      await expect(postLinearComment("ABC-1134", body)).rejects.toThrow(NotPermitted);
    }
    if (!config.capabilities.replyGithub) {
      await expect(replyGithub(1005, body)).rejects.toThrow(NotPermitted);
    }
  });
});

describe("autoConflictTask — the unattended wording", () => {
  const task = autoConflictTask({
    pr: 1001,
    branch: "feat/one",
    base: "feat/base",
    paths: ["packages/shared/src/thing.ts"],
  });

  test("keeps the stack attached rather than rebasing onto main", () => {
    expect(task).toContain("gt restack");
    expect(task).toContain("gt submit --stack");
    expect(task).toContain("Do not rebase it directly onto main");
  });

  test("names the lockfile rule, which is the one conflict never resolved by hand", () => {
    expect(task).toContain("bun.lock");
    expect(task).toContain("--theirs");
  });

  test("requires verification and forbids skipping it", () => {
    expect(task).toContain("type-check");
    expect(task).toContain("verify:affected");
    expect(task).toContain("Never pass `--no-verify`");
  });

  // The clause that makes an unattended run safe: bailing is the good outcome.
  test("tells it to stop rather than force a resolution", () => {
    expect(task).toContain("STOP");
    expect(task).toContain("Stopping is the successful outcome");
    expect(task).toContain("Nobody is watching");
  });

  // The banned commands appear, but only inside the clause that bans them — the
  // supervised `conflictTask` genuinely offers `--force-with-lease`, and this one
  // must never grow that.
  test("mentions the banned commands only to forbid them", () => {
    expect(task).not.toContain("force-with-lease");
    const banning = task
      .split("\n\n")
      .filter((para) => para.includes("git push") || para.includes("git rebase"));
    expect(banning).toHaveLength(1);
    expect(banning[0]).toContain("Never use");
  });

  test("passes the probed paths through so it starts informed", () => {
    expect(task).toContain("packages/shared/src/thing.ts");
  });

  test("survives a shell round trip, like every other task text", () => {
    expect(shellQuote(task)).toContain("feat/one");
  });
});

describe("CONFLICT_TOOLS — the allowlist is the enforcement", () => {
  // Prose in a prompt is a request; an allowlist is not. These are the commands the
  // repo's git rules forbid, and none of them may be reachable.
  test("admits no broad gt or git wildcard", () => {
    expect(CONFLICT_TOOLS).not.toContain("Bash(gt:*)");
    expect(CONFLICT_TOOLS).not.toContain("Bash(git:*)");
  });

  test("cannot push, pull, rebase or reset with raw git", () => {
    const forbidden = ["push", "pull", "rebase", "reset", "--no-verify", "sync -f"];
    for (const word of forbidden) {
      const leaks = CONFLICT_TOOLS.filter((t) => t.startsWith("Bash(git") && t.includes(word));
      expect(leaks).toEqual([]);
    }
  });

  test("submits only the stack form, so pre-push checks cannot be skipped", () => {
    const submits = CONFLICT_TOOLS.filter((t) => t.includes("submit"));
    expect(submits).toEqual(["Bash(gt submit --stack)"]);
  });
});
