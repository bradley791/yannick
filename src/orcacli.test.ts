import { describe, expect, test } from "bun:test";
import { parseEnvelope, shortBranch } from "./orcacli.ts";

/**
 * Envelopes captured verbatim from the real CLI, because the whole point of this
 * module is that `orca`'s failure shape is not the one a caller would assume.
 */
describe("the envelope is the truth, not the exit code", () => {
  test("a success carries its result", () => {
    const e = parseEnvelope<{ worktrees: unknown[] }>(
      '{"id":"x","ok":true,"result":{"worktrees":[]}}',
    );
    expect(e).toEqual({ ok: true, result: { worktrees: [] } });
  });

  test("a refusal is reported by its code, not as a generic failure", () => {
    // This is the case that motivated the module. `orca worktree show
    // --worktree path:<not a worktree>` prints THIS on stdout with stderr empty —
    // and the exit code varies by subcommand, so a `runOut`-style helper (null on
    // non-zero exit) throws away the only useful thing in it.
    const e = parseEnvelope('{"id":"x","ok":false,"error":{"code":"selector_not_found"}}');
    expect(e).toEqual({ ok: false, error: "selector_not_found" });
  });

  test("a refusal with only a message still says something", () => {
    const e = parseEnvelope('{"ok":false,"error":{"message":"Could not refresh base ref"}}');
    expect(e).toEqual({ ok: false, error: "Could not refresh base ref" });
  });

  test("a refusal with no detail at all is still not silent", () => {
    expect(parseEnvelope('{"ok":false}')).toEqual({ ok: false, error: "orca refused" });
  });

  test("anything that is not an envelope is null, so the caller can say why", () => {
    // null, not `{ok:false}`: "orca said no" and "orca said nothing" are different
    // answers, and only one of them means the runtime is down.
    for (const raw of ["", "not json", "[]", "null", '{"ok":true}', '{"result":{}}']) {
      expect(parseEnvelope(raw)).toBeNull();
    }
  });
});

describe("branch refs are shortened, because every join uses the short name", () => {
  test("refs/heads is stripped", () => {
    expect(shortBranch("refs/heads/bradley791/dev-work")).toBe("bradley791/dev-work");
    expect(shortBranch("refs/heads/main")).toBe("main");
  });

  test("an already-short name is left alone", () => {
    expect(shortBranch("main")).toBe("main");
  });

  test("absent stays absent", () => {
    expect(shortBranch(null)).toBeNull();
    expect(shortBranch(undefined)).toBeNull();
    expect(shortBranch("")).toBeNull();
    // A bare `refs/heads/` would otherwise become the empty string, which reads as
    // a branch named "" rather than as no branch.
    expect(shortBranch("refs/heads/")).toBeNull();
  });
});
