import { beforeEach, describe, expect, test } from "bun:test";
import {
  forgetHandOffs,
  handOffCommand,
  HAND_OFF_GRACE_MS,
  HAND_OFF_TTL_MS,
  markDelegated,
  recentlyHandedOut,
  recordHandOff,
  writeHandOffFile,
} from "./handoffs.ts";
import { LAND_ON_MAIN, newTaskCommand, stashCommand } from "./handoffs.ts";
import { cmuxDriver, fitsInCommand, orcaDriver, type TerminalWindow } from "./terminal.ts";
import { commentsTask } from "./actions.ts";

import type { Attention } from "./cta/types.ts";
import type { OrcaWorktree, Checkout, ClaudeSession, Snapshot } from "./types.ts";
import type { Stream } from "./join.ts";

/**
 * The reported gap: "plan work" on ABC-1197 borrowed repo-orange and planned
 * there for six minutes, while the row — which has no branch and no checkout,
 * because that is what unstarted means — showed nothing.
 */
const ORANGE = "~/source/repo-orange";
const NOW = Date.parse("2026-08-11T12:00:00Z");

const checkout = (over: Partial<Checkout> = {}): Checkout => ({
  path: ORANGE,
  name: "repo-orange",
  orca: null,
  gitKnown: true,
  branch: "main",
  dirtyCount: 0,
  untrackedCount: 0,
  dirtyFiles: [],
  unpushed: 0,
  repo: "owner/<repo>",
  headSha: "abc",
  ...over,
});

const session = (over: Partial<ClaudeSession> = {}): ClaudeSession => ({
  pid: 1,
  alive: true,
  sessionId: "s",
  cwd: ORANGE,
  status: "busy",
  name: null,
  statusUpdatedAt: null,
  lastActivityAt: NOW - 30_000,
  title: null,
  awaySummary: null,
  permissionMode: "plan",
  planFile: null,
  gitBranch: "main",
  prNumbers: [],
  lastAssistantText: null,
  midTurn: true,
  todos: [],
  ...over,
});

const stream = (over: Partial<Stream> = {}): Stream => ({
  checkout: checkout(),
  session: session(),
  otherSessions: [],
  ticket: null,
  pr: null,
  stack: null,
  ...over,
});

const snapshot = (streams: Stream[]): Snapshot =>
  ({ checkouts: streams.map((s) => s.checkout) }) as Snapshot;

const row = (over: Partial<Attention> = {}): Attention => ({
  id: "start-ticket-2thb66",
  verb: "START_TICKET",
  urgency: "later",
  headline: "Start ABC-1197",
  detail: "d",
  suggestedSteps: [],
  artifact: { kind: "ticket", ref: "https://linear.app/example/issue/ABC-1197" },
  rank: 3,
  score: 55,
  factors: [],
  ticket: "ABC-1197",
  facts: {},
  narrated: false,
  ...over,
});

const workspace = (over: Partial<TerminalWindow> = {}): TerminalWindow => ({
  ref: "workspace:12",
  title: "ABC-1197",
  directory: ORANGE,
  ...over,
});

const ctx = (over: { streams?: Stream[]; workspaces?: TerminalWindow[]; now?: number } = {}) => {
  const streams = over.streams ?? [stream()];
  return {
    streams,
    workspaces: over.workspaces ?? [],
    snapshot: snapshot(streams),
    now: over.now ?? NOW,
  };
};

beforeEach(forgetHandOffs);

/**
 * The #1021 bug: the whole prompt was typed as the terminal's command, cmux
 * delivered only the first 1024 bytes *and dropped the Enter*, so the fragment sat
 * on the shell's input line with an unterminated quote and nothing ran.
 */
describe("a long task does not travel in the command", () => {
  const BRANCH =
    "08-12-fix_settings_gate_org_felix_permission_surfaces_on_org_access_not_the_admin_s_own_tier";
  const task = commentsTask({
    prs: [{ number: 1021, branch: BRANCH, base: "main" }],
    alreadyOnBranch: false,
  });

  test("the real task that broke it is well over the limit", () => {
    // Not a hypothetical: this is the prompt from the reported hand-off.
    expect(fitsInCommand(task, cmuxDriver)).toBe(false);
    expect(cmuxDriver.commandLimit).toBe(1024);
    // The same task fits Orca, which is why the limit had to become the driver's.
    expect(fitsInCommand(task, orcaDriver)).toBe(true);
  });

  test("but the command that carries it fits, with a 90-character branch", () => {
    const command = handOffCommand({
      switchTo: `git fetch origin ${BRANCH} && git switch ${BRANCH}`,
      permissionMode: "auto",
      taskPath: "/Users/you/.rogo-orch/tasks/write-code-abc123.task",
    });
    expect(fitsInCommand(command, cmuxDriver)).toBe(true);
    // The git still runs in the open, which is the point of typing it at all.
    expect(command).toContain("git switch");
    expect(command).toContain("claude --permission-mode auto");
  });

  test("the shell reproduces the prompt exactly — backticks included", async () => {
    // The property that makes the file safe: a command substitution's output is
    // not re-parsed, so `gh pr view 1021 --comments` stays text instead of running.
    const path = await writeHandOffFile("test-handoff-command", "task", task);
    const command = handOffCommand({ switchTo: null, permissionMode: "auto", taskPath: path });
    // Swap `claude` for printf so the test observes the argument it would receive.
    const probe = command.replace(/^claude --permission-mode auto /, "printf %s ");

    const proc = Bun.spawn(["/bin/sh", "-c", probe], { stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);

    expect(code).toBe(0);
    expect(out).toBe(task);
    expect(out).toContain("`gh pr view 1021 --comments`");
  });

  test("a task with a quote in it survives the round trip too", async () => {
    const tricky = `Mind the "quotes", the 'apostrophes', $HOME, and \`backticks\`.`;
    const path = await writeHandOffFile("test-handoff-quotes", "task", tricky);
    const command = handOffCommand({ switchTo: null, permissionMode: "auto", taskPath: path });
    const probe = command.replace(/^claude --permission-mode auto /, "printf %s ");

    const proc = Bun.spawn(["/bin/sh", "-c", probe], { stdout: "pipe", stderr: "pipe" });
    const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(out).toBe(tricky);
  });
});

describe("a clone is not handed out twice", () => {
  const OTHER = "~/source/repo-red";

  test("a clone just handed off is off the table", () => {
    // Two `new task` clicks seconds apart both picked repo-orange and put two
    // agents in one working tree: the session was too young to look busy yet.
    recordHandOff("new-task:" + ORANGE, ORANGE, NOW);
    expect(recentlyHandedOut(ORANGE, NOW + 1_000)).toBe(true);
    expect(recentlyHandedOut(OTHER, NOW + 1_000)).toBe(false);
  });

  test("and available again once a real session would be visible", () => {
    recordHandOff("new-task:" + ORANGE, ORANGE, NOW);
    expect(recentlyHandedOut(ORANGE, NOW + HAND_OFF_GRACE_MS + 1)).toBe(false);
  });

  test("a row hand-off protects the clone the same way", () => {
    recordHandOff("write-code-abc", ORANGE, NOW);
    expect(recentlyHandedOut(ORANGE, NOW)).toBe(true);
  });
});

describe("loose files are parked, not stepped over", () => {
  test("the stash includes untracked files — the whole reason for it", () => {
    // A plain `git stash` leaves them exactly where they were, which is what left a
    // stray experiment script in repo-green while an agent worked there.
    expect(stashCommand("a new task")).toContain("--include-untracked");
  });

  test("it is labelled, so the stash list says where it came from", () => {
    expect(stashCommand("ABC-1197")).toContain("yannick: parked before ABC-1197");
  });

  test("the label is quoted, so a task name cannot break the command", () => {
    const command = stashCommand("a review of #1021; rm -rf /");
    expect(command).toContain("'yannick: parked before a review of #1021; rm -rf /'");
  });

  test("it chains ahead of the switch, and is short enough to type", () => {
    const chained = `${stashCommand("ABC-1197")} && ${LAND_ON_MAIN}`;
    expect(chained.indexOf("stash")).toBeLessThan(chained.indexOf("switch"));
    expect(fitsInCommand(chained, cmuxDriver)).toBe(true);
  });
});

describe("new task: a blank slate on current main", () => {
  test("it lands on main before starting anything", () => {
    const command = newTaskCommand("auto");
    expect(command.startsWith(LAND_ON_MAIN)).toBe(true);
    expect(command).toContain("git fetch origin main");
    expect(command).toContain("git switch main");
  });

  test("the sync is a fast-forward, never a merge", () => {
    // A borrowed checkout is clean and fully pushed, so a fast-forward is the
    // whole job — and if it cannot, stopping beats inventing a merge commit.
    expect(LAND_ON_MAIN).toContain("--ff-only");
  });

  test("Claude starts in auto mode with no task at all", () => {
    // The point is to begin something the queue does not know about.
    const command = newTaskCommand("auto");
    expect(command.endsWith("claude --permission-mode auto")).toBe(true);
    expect(command).not.toContain("cat ");
  });

  test("and it is far too short to be truncated", () => {
    expect(fitsInCommand(newTaskCommand("auto"), cmuxDriver)).toBe(true);
  });
});

describe("a row this process handed off keeps its chip", () => {
  test("the reported case: a started ticket with no branch or checkout", () => {
    recordHandOff("start-ticket-2thb66", ORANGE, NOW - 6 * 60_000);
    const [out] = markDelegated([row()], ctx());

    expect(out!.working).toEqual({ checkout: "repo-orange", lastActivityAt: NOW - 30_000 });
  });

  test("it survives the session not having registered a turn yet", () => {
    // Claude takes a moment to start; the grace window covers exactly that.
    recordHandOff("start-ticket-2thb66", ORANGE, NOW - 5_000);
    const idle = [stream({ session: session({ status: "idle", midTurn: false }) })];
    expect(markDelegated([row()], ctx({ streams: idle }))[0]!.working).toBeDefined();
  });

  test("and stops once the agent stops, rather than running on a timer", () => {
    recordHandOff("start-ticket-2thb66", ORANGE, NOW - HAND_OFF_GRACE_MS - 1);
    const idle = [stream({ session: session({ status: "idle", midTurn: false }) })];
    expect(markDelegated([row()], ctx({ streams: idle }))[0]!.working).toBeUndefined();
  });

  test("a finished hand-off is forgotten, not re-checked forever", () => {
    recordHandOff("start-ticket-2thb66", ORANGE, NOW - HAND_OFF_GRACE_MS - 1);
    const idle = [stream({ session: session({ status: "idle", midTurn: false }) })];
    markDelegated([row()], ctx({ streams: idle }));
    // Even with a working session now, the record is gone: this is a new turn,
    // and only a fresh hand-off or cmux's own title should revive the chip.
    expect(markDelegated([row()], ctx())[0]!.working).toBeUndefined();
  });

  test("an ancient record is dropped even if its row never came back", () => {
    recordHandOff("gone", ORANGE, NOW - HAND_OFF_TTL_MS - 1);
    markDelegated([row()], ctx());
    // Nothing to assert on the row; the point is the map does not grow forever.
    expect(markDelegated([row({ id: "gone" })], ctx())[0]!.working).toBeUndefined();
  });

  test("a real branch-matched signal is never second-guessed", () => {
    recordHandOff("start-ticket-2thb66", ORANGE, NOW);
    const already = row({ working: { checkout: "repo-red", lastActivityAt: 1 } });
    expect(markDelegated([already], ctx())[0]!.working!.checkout).toBe("repo-red");
  });
});

describe("the worktree's own record is the durable signal", () => {
  /** A worktree Orca knows about, with whatever it has recorded. */
  const orca = (over: Partial<OrcaWorktree> = {}): OrcaWorktree => ({
    id: "repo::/w",
    displayName: "repo-orange",
    isMain: false,
    workspaceStatus: "in-progress",
    linearIssue: null,
    linkedPr: null,
    ...over,
  });
  const linked = (o: Partial<OrcaWorktree>, s = session()) =>
    ctx({ streams: [stream({ checkout: checkout({ orca: orca(o) }), session: s })] });

  test("a recorded Linear link, over a working session, marks the row", () => {
    // No hand-off record at all — this is what survives a server restart.
    const [out] = markDelegated([row()], linked({ linearIssue: "ABC-1197" }));
    expect(out!.working).toEqual({ checkout: "repo-orange", lastActivityAt: NOW - 30_000 });
  });

  test("the branch name carries it when Orca has no link", () => {
    const s = ctx({
      streams: [stream({ checkout: checkout({ branch: "bradley/abc-1197-thing" }) })],
    });
    expect(markDelegated([row()], s)[0]!.working).toBeDefined();
  });

  test("the worktree's display name is the last resort", () => {
    const [out] = markDelegated([row()], linked({ displayName: "ABC-1197 temp credit boost" }));
    expect(out!.working).toBeDefined();
  });

  test("an idle session means the plan is done, so no chip", () => {
    const idle = session({ status: "idle", midTurn: false });
    const out = markDelegated([row()], linked({ linearIssue: "ABC-1197" }, idle));
    expect(out[0]!.working).toBeUndefined();
  });

  test("it marks the right ticket and nothing else", () => {
    const other = row({ id: "start-ticket-other", ticket: "ABC-1195" });
    const out = markDelegated([row(), other], linked({ linearIssue: "ABC-1197" }));
    expect(out[0]!.working).toBeDefined();
    expect(out[1]!.working).toBeUndefined();
  });

  test("a worktree with nothing identifying is ignored", () => {
    for (const displayName of ["orange", "dev work", "", "pr-3756"]) {
      const out = markDelegated([row()], linked({ displayName }));
      expect(out[0]!.working).toBeUndefined();
    }
  });

  test("an agent-written terminal title never marks a row", () => {
    // The regression this rewrite prevents. Orca titles its terminals from what
    // the agent is doing, so a title quoting a ticket id is prose, not a record —
    // and pinning a wip chip on it would claim work that is not happening there.
    const out = markDelegated(
      [row()],
      ctx({ workspaces: [workspace({ title: "✳ Investigate ABC-1197 failing checks" })] }),
    );
    expect(out[0]!.working).toBeUndefined();
  });
});
