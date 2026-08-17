import { describe, expect, test } from "bun:test";
import { claudeIsWaiting, permissionModeOf } from "./terminal.ts";
import {
  commentsTask,
  conflictTask,
  describeSession,
  RESUMED_PREFIX,
  sessionIsActive,
} from "./actions.ts";
import type { ClaudeSession } from "./types.ts";

const RULE = "─".repeat(120);

/**
 * Captured from `cmux read-screen` against real workspaces, because this is a
 * screen-shape test and invented fixtures would prove nothing.
 */
const IDLE = `
※ recap: Goal was unblocking PR #1007: I rebased it onto current main, resolved the one conflict,
  verified it, and pushed, so it's now mergeable. (disable recaps in /config)

${RULE}
❯
${RULE}
  ⏵⏵ auto mode on (shift+tab to cycle) · PR #1007 · ← 2 agents
`;

/** The same session with a turn in flight. The input box is still drawn. */
const BUSY = `
${RULE}
❯
${RULE}
  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← 2 agents
`;

const SHELL = `
dev@laptop repo-blue % git status
On branch dev/abc-572-enforce-org-model-blocks
nothing to commit, working tree clean
dev@laptop repo-blue %
`;

/**
 * The same busy session on Claude v2.1.224, captured from `orca terminal read`.
 *
 * Note what is NOT here: "esc to interrupt". The interrupt hint left the footer,
 * and the only remaining sign of a turn in flight is the spinner's elapsed timer.
 * Before `isBusy` learned that shape, this screen read as **ready** — the exact
 * false positive `claudeIsWaiting` exists to prevent.
 */
const BUSY_CURRENT = `
⏺ Searching for 2 patterns, reading 5 files, running 7 shell commands · 2s…
  ⎿  src/handoffs.ts
✽ Quantumizing… (1m 43s · ↓ 5.1k tokens)
${RULE}
❯
${RULE}
  ⏵⏵ auto mode on (shift+tab to cycle) · ← 2 agents
`;

/**
 * Manual mode, captured from `orca terminal read` after a shift+tab cycle.
 *
 * Its footer carries neither "shift+tab to cycle" nor "? for shortcuts" — just the
 * bare banner — so before it was recognised this read as no Claude on screen at
 * all, and a session sitting in it could never be resumed in place.
 */
const MANUAL = `
${RULE}
❯
${RULE}
  ⏸ manual mode on · ← 2 agents
`;

/** An idle Orca-hosted session, to show the parsers do not care whose screen it is. */
const IDLE_ORCA = `
 ▐▛███▜▌   Claude Code v2.1.224
▝▜█████▛▘  Opus 5 (1M context) · Claude Enterprise
  ▘▘ ▝▝    ~/orca/workspaces/repo/dev-work
${RULE}
❯
${RULE}
  ⏵⏵ auto mode on (shift+tab to cycle) · ← 2 agents
`;

describe("only a Claude session at its prompt is handed a task", () => {
  test("an idle session is ready", () => {
    expect(claudeIsWaiting(IDLE)).toBe(true);
  });

  test("a session mid-turn is not — the input box is drawn either way", () => {
    // The whole hazard: `❯` alone would have read as ready here.
    expect(claudeIsWaiting(BUSY)).toBe(false);
  });

  test("a shell is not, however much it looks like a prompt", () => {
    expect(claudeIsWaiting(SHELL)).toBe(false);
    // A bare prompt character with no Claude footer is somebody's zsh.
    expect(claudeIsWaiting(`${RULE}\n❯\n${RULE}`)).toBe(false);
  });

  test("no screen at all means no", () => {
    expect(claudeIsWaiting(null)).toBe(false);
    expect(claudeIsWaiting("")).toBe(false);
  });

  test("other permission modes still count as Claude", () => {
    for (const footer of [
      "  ? for shortcuts",
      "  ⏸ plan mode on (shift+tab to cycle)",
      "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
    ]) {
      expect(claudeIsWaiting(`${RULE}\n❯\n${RULE}\n${footer}`)).toBe(true);
    }
  });
});

describe("the mode is read off Claude's own footer", () => {
  const withFooter = (footer: string) => `${RULE}\n❯\n${RULE}\n${footer}`;

  test("auto mode, as every live session reported it", () => {
    expect(permissionModeOf(IDLE)).toBe("auto");
    expect(permissionModeOf(withFooter("  ⏵⏵ auto mode on (shift+tab to cycle) · ← 2 agents"))).toBe(
      "auto",
    );
  });

  test("the other modes are told apart, so cycling can stop in the right place", () => {
    expect(permissionModeOf(withFooter("  ⏸ plan mode on (shift+tab to cycle)"))).toBe("plan");
    expect(permissionModeOf(withFooter("  ⏵ accept edits on (shift+tab to cycle)"))).toBe(
      "acceptEdits",
    );
    expect(permissionModeOf(withFooter("  ⏵⏵ bypass permissions on (shift+tab to cycle)"))).toBe(
      "bypassPermissions",
    );
  });

  test("a prompt with no mode banner is Claude's ask-me-first default", () => {
    expect(permissionModeOf(withFooter("  ? for shortcuts"))).toBe("default");
  });

  test("no Claude on screen is null, not a mode", () => {
    // The difference matters: null means "do not type here", not "in default mode".
    expect(permissionModeOf(SHELL)).toBeNull();
    expect(permissionModeOf(null)).toBeNull();
    // Busy is a mode we can still read — it is the sending that has to wait.
    expect(permissionModeOf(BUSY)).toBe("auto");
  });
});

describe("the parsers track Claude's footer, which moves", () => {
  test("a turn in flight is busy even with no interrupt hint on screen", () => {
    // The regression that motivated `isBusy`'s second arm: v2.1.224 dropped
    // "esc to interrupt", and this screen read as ready while an agent worked.
    expect(claudeIsWaiting(BUSY_CURRENT)).toBe(false);
    // Still readable as a mode — it is the sending that has to wait, not the read.
    expect(permissionModeOf(BUSY_CURRENT)).toBe("auto");
  });

  test("manual mode is a mode, not an absent Claude", () => {
    expect(claudeIsWaiting(MANUAL)).toBe(true);
    expect(permissionModeOf(MANUAL)).toBe("manual");
  });

  test("the same parsers read a screen that came from Orca", () => {
    // Whose terminal it was is not a property of Claude's output.
    expect(claudeIsWaiting(IDLE_ORCA)).toBe(true);
    expect(permissionModeOf(IDLE_ORCA)).toBe("auto");
  });

  test("an elapsed timer alone does not make a shell look like Claude", () => {
    // isBusy is only consulted once a Claude footer is present.
    expect(claudeIsWaiting(`${SHELL}\nbuilt… (3s)`)).toBe(false);
  });
});

describe("sessionIsActive is the one definition of busy", () => {
  const session = (over: Partial<ClaudeSession> = {}): ClaudeSession => ({
    pid: 1, alive: true, sessionId: "s", cwd: "/x", status: "idle", name: null,
    statusUpdatedAt: null, lastActivityAt: 1, title: null, awaySummary: null,
    permissionMode: "default", planFile: null, gitBranch: "b", prNumbers: [],
    lastAssistantText: null, midTurn: false, todos: [], ...over,
  });

  test("idle and settled is free", () => {
    expect(sessionIsActive(session())).toBe(false);
    expect(sessionIsActive(null)).toBe(false);
    expect(sessionIsActive(undefined)).toBe(false);
  });

  test("busy, waiting, shell, mid-turn are not", () => {
    expect(sessionIsActive(session({ status: "busy" }))).toBe(true);
    expect(sessionIsActive(session({ status: "waiting" }))).toBe(true);
    expect(sessionIsActive(session({ status: "shell" }))).toBe(true);
    expect(sessionIsActive(session({ midTurn: true }))).toBe(true);
  });

  test("an unrecognised status is active, never safe", () => {
    expect(sessionIsActive(session({ status: "unknown" }))).toBe(true);
    expect(describeSession(session({ status: "unknown" }))).toBe("an unknown session");
    expect(describeSession(session({ status: "busy" }))).toBe("a busy session");
    expect(describeSession(session({ midTurn: true }))).toBe("a mid-turn session");
  });
});

describe("a task typed into a live session", () => {
  const facts = { pr: 1007, branch: "dev/abc-572", base: "main" };

  test("tells it to look again rather than trust its memory", () => {
    // A session that just worked this PR has context, and stale beliefs.
    expect(RESUMED_PREFIX).toContain("re-read the current state");
  });

  test("contains no backslash, which cmux send would read as a key press", () => {
    // `cmux send` turns \n, \r and \t into Enter and Tab, so a backslash in the
    // prose could submit the task halfway through.
    expect(commentsTask({ prs: [{ number: facts.pr, branch: facts.branch, base: facts.base }], alreadyOnBranch: true })).not.toContain("\\");
    expect(conflictTask({ ...facts, dirtyCount: 0 })).not.toContain("\\");
    expect(RESUMED_PREFIX).not.toContain("\\");
  });

  test("reads as one instruction once prefixed", () => {
    const full = `${RESUMED_PREFIX} ${commentsTask({ prs: [{ number: facts.pr, branch: facts.branch, base: facts.base }], alreadyOnBranch: true })}`;
    expect(full).toContain("Continuing in this same session");
    expect(full).toContain("Address the unresolved review comments on PR #1007");
    expect(full).not.toContain("just been switched");
  });
});
