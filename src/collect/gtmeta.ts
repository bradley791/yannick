import { Database } from "bun:sqlite";
import { join } from "node:path";
import { run, runOut } from "../sh.ts";

/**
 * Graphite's own stack metadata, read directly.
 *
 * `gt state` (see graphite.ts) is the supported way to ask, and it is what the
 * snapshot uses. This reads the SQLite file underneath it instead, for two things
 * `gt state` cannot give:
 *
 *  - **`parent_branch_revision`** — the sha a branch was last restacked onto, which
 *    is exactly the three-way base a `gt restack` will use. `git merge-base` is not
 *    a substitute: for a stacked branch it sits far below the real base, and a
 *    probe against the wrong base reports conflicts that a restack would never hit.
 *  - **branches with no local checkout**, since the file is shared by every
 *    worktree of the repo. A stack nobody currently has checked out is still a
 *    stack that can conflict.
 *
 * Opened read-only and never written. Any failure means "no metadata", which every
 * caller must treat as a reason to skip — never as a reason to proceed.
 */
export interface GtBranch {
  branch: string;
  parent: string | null;
  /** Sha of the parent at the last restack — the base a new restack replays onto. */
  parentRevision: string | null;
  /** Graphite's record of the branch head. Lags reality; prefer `git rev-parse`. */
  revision: string | null;
}

/** The shared `.git` directory, which for a worktree is not `<cwd>/.git`. */
export async function gitCommonDir(cwd: string): Promise<string | null> {
  return runOut(["git", "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
}

export async function readGtBranches(cwd: string): Promise<GtBranch[]> {
  const common = await gitCommonDir(cwd);
  if (!common) return [];

  let db: Database | null = null;
  try {
    db = new Database(join(common, ".graphite_metadata.db"), { readonly: true });
    const rows = db
      .query(
        "select branch_name, parent_branch_name, parent_branch_revision, branch_revision from branch_metadata",
      )
      .all() as {
      branch_name: string;
      parent_branch_name: string | null;
      parent_branch_revision: string | null;
      branch_revision: string | null;
    }[];
    return rows.map((r) => ({
      branch: r.branch_name,
      parent: r.parent_branch_name || null,
      parentRevision: r.parent_branch_revision || null,
      revision: r.branch_revision || null,
    }));
  } catch {
    // A missing file, a schema Graphite changed under us, a lock — all the same
    // answer. The caller skips rather than guessing at topology.
    return [];
  } finally {
    db?.close();
  }
}

/** branch → parent, for the topology cross-check in `own.ts`. */
export function parentMap(branches: GtBranch[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const b of branches) if (b.parent) map.set(b.branch, b.parent);
  return map;
}

export interface Worktree {
  path: string;
  /** null when detached. */
  branch: string | null;
  /** Tracked modifications only. */
  dirtyTracked: number;
  /** Untracked files. Still a hazard for `gt sync`, so counted separately. */
  untracked: number;
}

/**
 * Every worktree of this repo, straight from git.
 *
 * Deliberately not `collectCheckouts()`: that answers "what is the user working
 * in", which is a display question, and it can legitimately miss a tree. This
 * answers "what could a rebase in here damage", where a miss is a data-loss bug —
 * so it asks git, which cannot omit a worktree it owns.
 *
 * The distinction between tracked and untracked matters: `requireClean()` elsewhere
 * only refuses tracked changes, which is right for borrowing a checkout. It is not
 * enough here, because `gt sync -f` deletes branches and a stray untracked file in
 * the tree being rewritten is work that nothing will bring back.
 */
export async function listWorktrees(cwd: string): Promise<Worktree[]> {
  const porcelain = await runOut(["git", "-C", cwd, "worktree", "list", "--porcelain"]);
  if (porcelain === null) return [];

  const worktrees: Worktree[] = [];
  let path: string | null = null;
  let branch: string | null = null;

  const flush = () => {
    if (path) worktrees.push({ path, branch, dirtyTracked: 0, untracked: 0 });
    path = null;
    branch = null;
  };

  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush();
      path = line.slice("worktree ".length);
    } else if (line.startsWith("branch ")) {
      branch = line.slice("branch refs/heads/".length);
    }
  }
  flush();

  return Promise.all(
    worktrees.map(async (w) => {
      const status = await run(["git", "-C", w.path, "status", "--porcelain"]);
      if (!status.ok) {
        // Unreadable status is not a clean status. Report it as dirty so every
        // gate that asks "is anything at risk here" errs toward not touching it.
        return { ...w, dirtyTracked: 1, untracked: 1 };
      }
      const lines = status.stdout.split("\n").filter(Boolean);
      return {
        ...w,
        dirtyTracked: lines.filter((l) => !l.startsWith("??")).length,
        untracked: lines.filter((l) => l.startsWith("??")).length,
      };
    }),
  );
}
