import { run, runOut } from "../../sh.ts";
import type { GtBranch } from "../../collect/gtmeta.ts";

/**
 * Will restacking this branch conflict?
 *
 * Answered with `git merge-tree --write-tree`, which performs the same three-way
 * merge a rebase would and **touches no index and no working tree**. That last part
 * is what makes it usable here: it can run while every worktree is dirty and while
 * an agent is mid-turn, costs no network, and finishes in milliseconds.
 *
 * Why not the two things already in the snapshot:
 *
 *  - **GitHub's `mergeable`** is computed asynchronously and is frequently `UNKNOWN`;
 *    for a stacked PR it also answers "against the sibling branch as the remote last
 *    saw it", which is a different question from "will the restack conflict".
 *  - **`needs_restack`** means the parent moved, which is not the same as conflicting.
 *    Most restacks are clean and need no agent at all.
 *
 * Honest limit: the probe is exact for the bottom branch of a stack and an
 * approximation above it, because a real restack replays each branch onto its
 * already-restacked parent, which does not exist yet. That is fine for deciding
 * *whether a stack needs attention* — the agent re-runs `gt restack` and meets the
 * truth — and it must never be used to conclude a stack is clean in a way that
 * hides work.
 */
export type ProbeResult =
  | { kind: "clean" }
  | { kind: "conflict"; paths: string[]; messages: string[] }
  /** Could not tell. Always a reason to skip, never a reason to proceed. */
  | { kind: "unknown"; why: string };

/**
 * Pure half of the probe, so the parsing is testable without a repository.
 *
 * `--write-tree` output is: the merged tree's oid, then one `<mode> <oid> <stage>\t<path>`
 * line per conflicted path, then a blank line, then human-readable messages. Exit 0
 * means clean, 1 means conflicts, anything else means git could not do the merge.
 */
export function parseMergeTree(stdout: string, code: number): ProbeResult {
  if (code === 0) return { kind: "clean" };
  if (code !== 1) return { kind: "unknown", why: `git merge-tree exited ${code}` };

  const lines = stdout.split("\n");
  const blank = lines.indexOf("");
  // Exit 1 with nothing to say is not a conflict we can describe, and a conflict we
  // cannot describe is one we should not act on.
  if (blank <= 0) return { kind: "unknown", why: "git merge-tree reported no detail" };

  const paths = [
    ...new Set(
      lines
        .slice(1, blank)
        .map((l) => l.split("\t")[1])
        .filter((p): p is string => Boolean(p)),
    ),
  ];
  const messages = lines.slice(blank + 1).filter((l) => l.startsWith("CONFLICT"));

  if (!paths.length && !messages.length) {
    return { kind: "unknown", why: "git merge-tree reported no conflicted paths" };
  }
  return { kind: "conflict", paths, messages };
}

export interface ProbeTarget {
  branch: string;
  /** What it will be restacked onto — a parent branch, or `origin/main` at a root. */
  onto: string;
  /** Graphite's recorded base. Falls back to `git merge-base` when absent. */
  base: string | null;
}

export async function probe(cwd: string, target: ProbeTarget): Promise<ProbeResult> {
  const base =
    target.base ?? (await runOut(["git", "-C", cwd, "merge-base", target.onto, target.branch]));
  if (!base) return { kind: "unknown", why: `no merge base for ${target.branch}` };

  const r = await run([
    "git",
    "-C",
    cwd,
    "merge-tree",
    "--write-tree",
    `--merge-base=${base}`,
    target.onto,
    target.branch,
  ]);
  // A spawn failure surfaces as code -1 and must not read as a conflict.
  if (r.code < 0) return { kind: "unknown", why: r.stderr.trim().slice(0, 150) };
  return parseMergeTree(r.stdout, r.code);
}

/**
 * Fetch trunk before probing. Without this nothing is ever detected, because
 * conflicts arrive when trunk moves.
 *
 * Writes only the remote-tracking ref: no working tree, no local branch, no index.
 * It is the one place this process touches the network for git.
 */
export async function fetchTrunk(cwd: string, trunk = "main"): Promise<boolean> {
  const r = await run(
    ["git", "-C", cwd, "fetch", "--quiet", "origin", `+refs/heads/${trunk}:refs/remotes/origin/${trunk}`],
    { timeoutMs: 60_000 },
  );
  return r.ok;
}

/**
 * Probe every branch of a stack against its own parent.
 *
 * `needs_restack` is not consulted as a filter here on purpose: it is collected per
 * checkout and a stack with no checkout has none, so using it to skip would make
 * exactly the un-checked-out stacks invisible.
 */
export async function scanStack(
  cwd: string,
  branches: string[],
  meta: Map<string, GtBranch>,
  trunk = "main",
): Promise<Map<string, ProbeResult>> {
  const results = new Map<string, ProbeResult>();

  for (const branch of branches) {
    const entry = meta.get(branch);
    if (!entry) {
      results.set(branch, { kind: "unknown", why: "not tracked by Graphite" });
      continue;
    }
    // A root is compared against trunk as it now stands; every other branch against
    // its own parent, which is where its conflicts would actually appear.
    const parent = entry.parent;
    const onto = !parent || parent === trunk ? `origin/${trunk}` : parent;
    results.set(branch, await probe(cwd, { branch, onto, base: entry.parentRevision }));
  }

  return results;
}
