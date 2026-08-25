import { describe, expect, test } from "bun:test";
import { parseSporeJson, pickSporeHome } from "./spores.ts";

// Copied verbatim from a real `bun run spore ls`, including the `$ …` line `bun run`
// prints ahead of the program's own output. A parser of someone else's display format
// is only as good as the sample it is pinned to.
const REAL = `$ bun scripts/spore/cli.ts ls --json
  slot 3  ent-649-request-more-usage-more-credits
         branch    08-14-feat_credits_notify_credit_center_admins_when_a_member_asks_for_more
         worktree  /Users/me/orca/workspaces/ask-rogo-orca/ent-649-request-more-usage-more-credits-button  ✗ worktree is not a checkout (no .git, package.json, compose.yml)
                   ↳ free the slot: bun run spore destroy ent-649-request-more-usage-more-credits
         app       http://localhost:21300   backend :21304   gap :21302
         infra     postgres :22332   redis :22379   temporal :22333
         compose   rogo-spore-3

1 spore(s), slots used: 3
`;

describe("parseSporeJson", () => {
  const payload = JSON.stringify({
    spores: [
      {
        slug: "ent-649",
        slot: 3,
        branch: "08-14-feat",
        worktreePath: "/w/ent-649",
        worktreeProblem: "worktree is not a checkout",
        destroyCommand: "bun run spore destroy ent-649",
        composeProject: "rogo-spore-3",
        ports: { frontend: 21300, backendHttp: 21304, gap: 21302, postgres: 22332, redis: 22379, temporal: 22333 },
      },
    ],
    unreadable: [{ slug: "ent-broken", reason: "bad json" }],
  });

  test("prefers the structured form when the CLI offers one", () => {
    const out = parseSporeJson(`$ bun scripts/spore/cli.ts ls --json\n${payload}\n`);
    expect(out).not.toBeNull();
    const s = out!.spores[0]!;
    expect(s.slot).toBe(3);
    expect(s.appUrl).toBe("http://localhost:21300");
    expect(s.problem).toBe("worktree is not a checkout");
    expect(s.fix).toBe("bun run spore destroy ent-649");
    expect(out!.unreadable).toEqual(["ent-broken"]);
  });

  /**
   * A CLI predating the flag ignores it and prints its listing anyway. That must read
   * as "no answer" — never as zero spores.
   */
  test("returns null for the human listing, so it reports failure not emptiness", () => {
    expect(parseSporeJson(REAL)).toBeNull();
    expect(parseSporeJson("")).toBeNull();
    expect(parseSporeJson("{ not json")).toBeNull();
  });
});

describe("pickSporeHome", () => {
  const wt = (path: string, isMain: boolean | null) => ({
    path,
    orca: isMain === null ? null : { isMain },
  });
  const all = () => true;

  /**
   * The bug this exists for. Every worktree ships its own copy of the CLI at its
   * branch's revision, so "first one with the script" asks whichever worktree sorted
   * earliest — and a branch from three weeks ago answers with a three-week-old CLI.
   * The panel said "could not read spores" while the command worked fine by hand.
   */
  test("asks the canonical checkout, not the first worktree that happens to have the tool", () => {
    const picked = pickSporeHome(
      [wt("/orca/ws/old-branch", false), wt("/orca/ws/other", false), wt("/source/repo", true)],
      all,
    );
    expect(picked?.path).toBe("/source/repo");
  });

  test("ignores checkouts without the tool even when they are canonical", () => {
    const picked = pickSporeHome(
      [wt("/source/other-repo", true), wt("/orca/ws/has-it", false)],
      (p) => p === "/orca/ws/has-it",
    );
    expect(picked?.path).toBe("/orca/ws/has-it");
  });

  test("falls back to the first able checkout when none is canonical", () => {
    const picked = pickSporeHome([wt("/a", false), wt("/b", null)], all);
    expect(picked?.path).toBe("/a");
  });

  test("undefined when nothing has the tool — that is 'unavailable', not a failure", () => {
    expect(pickSporeHome([wt("/a", true)], () => false)).toBeUndefined();
  });
});
