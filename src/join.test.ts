import { expect, test, describe } from "bun:test";
import {
  buildStreams,
  owningCheckoutPath,
  resolvePortOwnership,
  ticketFromBranch,
} from "./join.ts";
import type { Checkout, ClaudeSession, Snapshot } from "./types.ts";

describe("ticketFromBranch", () => {
  test("reads the key from a Linear-style branch", () => {
    expect(ticketFromBranch("dev/abc-572-enforce-org-model-blocks")).toBe("ABC-572");
    expect(ticketFromBranch("dev/abc-10986-ask-bar-model-default")).toBe("ABC-10986");
    expect(ticketFromBranch("dev/abc-7218-auto-with-max-disabled")).toBe("ABC-7218");
  });

  test("rejects branches with no author namespace", () => {
    // rogo-infra-common is really on this branch; it is not ticket PR-3756.
    expect(ticketFromBranch("pr-3756")).toBeNull();
    expect(ticketFromBranch("main")).toBeNull();
  });

  test("rejects Graphite-generated names, which carry no key", () => {
    expect(ticketFromBranch("08-06-fix_frontend_enforce_the_cost_guard")).toBeNull();
    expect(ticketFromBranch("08-10-feat_credits_add_an_org_setting")).toBeNull();
  });

  test("rejects key-shaped prefixes that are not team keys", () => {
    expect(ticketFromBranch("dev/wip-123-scratch")).toBeNull();
    expect(ticketFromBranch("dev/fix-999-thing")).toBeNull();
  });

  test("requires a boundary after the number", () => {
    expect(ticketFromBranch("dev/abc-572")).toBe("ABC-572");
    expect(ticketFromBranch("dev/abc-572_thing")).toBe("ABC-572");
  });

  test("handles a missing branch", () => {
    expect(ticketFromBranch(null)).toBeNull();
  });
});

function checkout(path: string, branch: string | null = "main"): Checkout {
  return {
    path,
    name: path.split("/").pop()!,
    orca: null,
    gitKnown: true,
    branch,
    dirtyCount: 0,
    untrackedCount: 0,
    dirtyFiles: [],
    unpushed: 0,
    repo: "owner/<repo>",
    headSha: "abc",
  };
}

function session(cwd: string, sessionId = "s1", lastActivityAt = 1): ClaudeSession {
  return {
    pid: 1,
    alive: true,
    sessionId,
    cwd,
    status: "idle",
    name: null,
    statusUpdatedAt: null,
    lastActivityAt,
    title: null,
    awaySummary: null,
    permissionMode: "unknown",
    planFile: null,
    gitBranch: null,
    prNumbers: [],
    lastAssistantText: null,
    midTurn: false,
    todos: [],
  };
}

function snap(
  checkouts: Checkout[],
  sessions: ClaudeSession[],
  extra: Partial<Snapshot> = {},
): Snapshot {
  return {
    collectedAt: 0,
    sessions,
    checkouts,
    portBlocks: [],
    spores: [],
    sporeStatus: "unavailable",
    sporeUnreadable: [],
    pullRequests: [],
    graphite: [],
    issues: [],
    referencedIssues: [],
    linkedPrStates: {},
    requiredChecks: [],
    githubHealth: "ok",
    orcaReachable: true,
    viewer: "me",
    linearUser: "bradley",
    errors: [],
    ...extra,
  };
}

describe("owningCheckoutPath", () => {
  const s = snap(
    [checkout("/src/repo"), checkout("/src/repo-orange")],
    [],
  );

  test("matches an exact cwd", () => {
    expect(owningCheckoutPath("/src/repo", s)).toBe("/src/repo");
  });

  test("attaches a session started in a subdirectory", () => {
    expect(owningCheckoutPath("/src/repo-orange/apps/frontend", s)).toBe(
      "/src/repo-orange",
    );
  });

  test("does not let a prefix-sharing sibling steal the match", () => {
    // "/src/repo" is a string prefix of "/src/repo-orange" but not a
    // path prefix, so the boundary check must reject it.
    expect(owningCheckoutPath("/src/repo-orange", s)).toBe("/src/repo-orange");
  });

  test("returns null for a path outside every checkout", () => {
    expect(owningCheckoutPath("/src", s)).toBeNull();
  });

  test("prefers the longest match for nested checkouts", () => {
    const nested = snap([checkout("/src/a"), checkout("/src/a/b")], []);
    expect(owningCheckoutPath("/src/a/b/c", nested)).toBe("/src/a/b");
  });
});

describe("buildStreams", () => {
  test("picks the newest session per checkout and lists the rest", () => {
    const s = snap(
      [checkout("/src/repo", "dev/abc-572-thing")],
      [
        session("/src/repo", "new", 200),
        session("/src/repo/apps", "old", 100),
      ],
    );
    const [stream] = buildStreams(s);
    expect(stream!.session?.sessionId).toBe("new");
    expect(stream!.otherSessions.map((x) => x.sessionId)).toEqual(["old"]);
    expect(stream!.ticket).toBe("ABC-572");
  });

  test("a checkout with no session is still a stream", () => {
    const [stream] = buildStreams(snap([checkout("/src/rogo-ops")], []));
    expect(stream!.session).toBeNull();
    expect(stream!.ticket).toBeNull();
  });
});

describe("resolvePortOwnership", () => {
  const checkouts = [checkout("/src/repo-red"), checkout("/src/repo-blue")];

  const listener = (port: number, pid: number, cwd: string | null) => ({
    port,
    pid,
    cwd,
    checkout: null,
  });

  test("one instance across its own subdirectories is NOT contended", () => {
    // The real shape of a healthy dev:instance run: four services, four
    // subdirectories, one checkout. Comparing raw cwds would flag this.
    const [block] = resolvePortOwnership(
      [
        {
          index: 1,
          owners: [],
          contended: false,
          listeners: [
            listener(3100, 1, "/src/repo-red/apps/frontend"),
            listener(4104, 2, "/src/repo-red/apps/backend"),
            listener(4101, 3, "/src/repo-red/apps/rogo-agent"),
            listener(3110, 4, "/src/repo-red/apps/gcs-proxy"),
          ],
        },
      ],
      checkouts,
    );
    expect(block!.contended).toBe(false);
    expect(block!.owners).toEqual(["/src/repo-red"]);
  });

  test("a block spanning two checkouts IS contended", () => {
    const [block] = resolvePortOwnership(
      [
        {
          index: 0,
          owners: [],
          contended: false,
          listeners: [
            listener(3000, 1, "/src/repo-red/apps/frontend"),
            listener(4004, 2, "/src/repo-blue/apps/backend"),
          ],
        },
      ],
      checkouts,
    );
    expect(block!.contended).toBe(true);
    expect(block!.owners.sort()).toEqual(["/src/repo-blue", "/src/repo-red"]);
  });

  test("unattributable listeners do not manufacture contention", () => {
    const [block] = resolvePortOwnership(
      [
        {
          index: 2,
          owners: [],
          contended: false,
          listeners: [
            listener(3200, 1, "/src/repo-red/apps/frontend"),
            listener(4204, 2, "/opt/homebrew/var/postgres"),
            listener(4201, 3, null),
          ],
        },
      ],
      checkouts,
    );
    expect(block!.contended).toBe(false);
    expect(block!.owners).toEqual(["/src/repo-red"]);
  });
});
