import { describe, expect, test } from "bun:test";
import { parseMergeTree } from "./collect/conflicts.ts";

// Shapes copied from real `git merge-tree --write-tree` runs against this repo's
// own stacks, so the parser is pinned to what git actually emits.
const CONFLICTED = [
  "8a1f2c3d4e5f60718293a4b5c6d7e8f901234567",
  "100644 6069e0d9f4924b4d44b70ebcf422f7fe6c9e8119 1\tapps/frontend/src/experiment-profiles.ts",
  "100644 b8fd19b30a039cc4fd7b1475da2e2f01ca2e349a 2\tapps/frontend/src/experiment-profiles.ts",
  "100644 e910fc1e784ed5b2316d4223cba5d653d33704df 3\tapps/frontend/src/experiment-profiles.ts",
  "",
  "Auto-merging apps/frontend/src/experiment-profiles.ts",
  "CONFLICT (content): Merge conflict in apps/frontend/src/experiment-profiles.ts",
  "",
].join("\n");

describe("parseMergeTree", () => {
  test("exit 0 is clean", () => {
    expect(parseMergeTree("abc123\n", 0)).toEqual({ kind: "clean" });
  });

  test("exit 1 names each conflicted path once, not once per stage", () => {
    const result = parseMergeTree(CONFLICTED, 1);
    expect(result.kind).toBe("conflict");
    if (result.kind !== "conflict") throw new Error("expected a conflict");
    expect(result.paths).toEqual(["apps/frontend/src/experiment-profiles.ts"]);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]).toContain("CONFLICT (content)");
  });

  test("an add/add conflict is reported with its kind", () => {
    const addAdd = [
      "deadbeef",
      "100644 aaa 2\tpackages/shared/src/selection-availability.ts",
      "100644 bbb 3\tpackages/shared/src/selection-availability.ts",
      "",
      "CONFLICT (add/add): Merge conflict in packages/shared/src/selection-availability.ts",
    ].join("\n");
    const result = parseMergeTree(addAdd, 1);
    if (result.kind !== "conflict") throw new Error("expected a conflict");
    expect(result.messages[0]).toContain("add/add");
  });

  // The distinction that matters: anything we cannot read is `unknown`, and every
  // caller treats unknown as "skip". Reading it as clean would silently green-light
  // a restack; reading it as a conflict would dispatch an agent at nothing.
  test("a non-1 exit code is unknown, not clean", () => {
    expect(parseMergeTree("", 128).kind).toBe("unknown");
    expect(parseMergeTree("", -1).kind).toBe("unknown");
  });

  test("exit 1 with no detail is unknown, not a conflict", () => {
    expect(parseMergeTree("", 1).kind).toBe("unknown");
    expect(parseMergeTree("justatree\n", 1).kind).toBe("unknown");
  });
});
