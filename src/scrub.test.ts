import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { EgressViolation, assertClean, isClean, scrubOutbound } from "./scrub.ts";

/** The scrubber keys off the runner's own home, so fixtures must too. */
const HOME = homedir();

describe("scrubOutbound rewrites what it safely can", () => {
  test("collapses a colored repo name to the neutral one", () => {
    expect(String(scrubOutbound("Fixed in repo-blue at HEAD"))).toBe(
      "Fixed in repo at HEAD",
    );
  });

  test("strips absolute source paths, leaving the repo-relative remainder", () => {
    const out = String(
      scrubOutbound(`See ${HOME}/source/repo-blue/apps/frontend/src/thing.tsx`),
    );
    expect(out).toBe("See apps/frontend/src/thing.tsx");
    expect(out).not.toContain("you");
  });

  test("passes through text that was already clean", () => {
    const text = "ABC-1107: the date picker drops the second click on PR #1001.";
    expect(String(scrubOutbound(text))).toBe(text);
  });

  test("tidies whitespace left by a removed path", () => {
    expect(String(scrubOutbound(`edit  ${HOME}/source/repo/  now`))).toBe("edit now");
  });
});

describe("scrubOutbound refuses what it cannot rewrite", () => {
  test.each([
    ["continue in blue"],
    ["Continue the work in blue."],
    ["the purple checkout is mid-rebase"],
    ["pick this up from red"],
    ["look at checkout orange"],
    ["the green clone has the fix"],
    ["work continues over in purple"],
  ])("rejects %j", (text) => {
    expect(() => scrubOutbound(text)).toThrow(EgressViolation);
  });

  test("every color is covered", () => {
    for (const color of ["blue", "red", "orange", "purple", "green"]) {
      expect(() => scrubOutbound(`continue in ${color}`)).toThrow(EgressViolation);
      expect(() => assertClean(`repo-${color}`)).toThrow(EgressViolation);
    }
  });

  test("`-orca` is a local suffix like any other", () => {
    // The canonical checkout is `<repo>-orca`, which is structurally `<repo>-blue`.
    // Missing it would have meant the worktree migration introduced the very leak
    // this module exists to stop.
    expect(String(scrubOutbound("Fixed in repo-orca at HEAD"))).toBe("Fixed in repo at HEAD");
    expect(() => assertClean("repo-orca")).toThrow(EgressViolation);
  });

  test("but bare `orca` is the tool's name, not a place", () => {
    // Unlike a colour, "orca" appears in ordinary prose. Refusing it would reject
    // drafts that leak nothing — so it is deliberately absent from PLACE_SUFFIXES.
    expect(String(scrubOutbound("I reran the checks in Orca."))).toBe(
      "I reran the checks in Orca.",
    );
    expect(isClean("the orca worktree finished setup")).toBe(true);
  });
});

describe("worktree paths are stripped, not half-stripped", () => {
  test("an absolute worktree path leaves only the repo-relative remainder", () => {
    // The bug: this used to fall through every rewrite except HOME_PATH, which
    // strips `/Users/<name>/` only — so assertClean saw no `/Users/` and PASSED a
    // string still reading `orca/workspaces/<project>/<worktree>/apps/a.tsx`.
    const out = String(
      scrubOutbound(`See ${HOME}/orca/workspaces/repo-orca/bradley-ent-1303-x/apps/a.tsx`),
    );
    expect(out).toBe("See apps/a.tsx");
    expect(out).not.toContain("workspaces");
    expect(out).not.toContain("bradley-ent-1303-x");
  });

  test("the half-stripped relative form is refused outright", () => {
    expect(() => assertClean("orca/workspaces/repo-orca/bradley-ent-1303-x/apps/a.tsx")).toThrow(
      EgressViolation,
    );
    expect(isClean("orca/workspaces/repo-orca")).toBe(false);
  });

  test("rejects any home-directory path, not just your", () => {
    expect(() => assertClean("/Users/someoneelse/source/x")).toThrow(EgressViolation);
  });

  test("the error explains what to do instead", () => {
    try {
      scrubOutbound("continue in blue");
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EgressViolation);
      expect((err as Error).message).toContain("ticket and branch");
    }
  });
});

describe("false positives", () => {
  // This is a frontend codebase; real tickets talk about colors constantly.
  // Color-as-a-color must survive, or the boundary becomes unusable.
  test("colors describing real UI are not checkout references", () => {
    expect(isClean("Change the button to blue when disabled")).toBe(true);
    expect(isClean("The red badge should read 'over limit'")).toBe(true);
    expect(isClean("Set the border to green on success")).toBe(true);
    expect(isClean("render the total in red text")).toBe(true);
    expect(isClean("the chart goes from red to green as usage drops")).toBe(true);
    expect(isClean("swap the orange warning icon for the design-system one")).toBe(true);
  });

  test("the neutral repo name and a real branch are fine", () => {
    expect(isClean("<repo> on branch dev/abc-572-enforce-org-model-blocks")).toBe(true);
  });

  test("a realistic outbound draft passes untouched", () => {
    const draft =
      "Addressed the review on PR #1001: PeriodDatePicker.tsx now keeps the " +
      "second click inside the same period. Branch dev/abc-1107-credit-center-ds-date-picker.";
    expect(String(scrubOutbound(draft))).toBe(draft);
  });
});

describe("isClean", () => {
  test("reports rather than throws", () => {
    expect(isClean("repo-red")).toBe(false);
    expect(isClean("ABC-572")).toBe(true);
  });
});
