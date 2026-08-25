import { describe, expect, test } from "bun:test";
import { shellQuote } from "../../sh.ts";
import { CONFLICT_TOOLS, autoConflictTask } from "./task.ts";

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
