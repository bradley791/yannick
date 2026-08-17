import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { EXTRA_CHECKOUTS, LOCAL_SUFFIXES, SOURCE_ROOT } from "../config.ts";
import { listRepos, worktreeMetadata } from "../orcacli.ts";
import { run, runOut } from "../sh.ts";
import type {
  Checkout,
  OrcaWorktree,
  PortBlock,
  PortListener,
  SourceError,
} from "../types.ts";

/**
 * Both of these now live in `config.ts`, re-exported here so existing callers keep
 * working.
 *
 * They moved because the *scrubber* needs them, and a scrubber importing from a
 * collector was backwards: the egress rule has nothing to do with discovery, and
 * `scrub.ts` reaching in here coupled them for no reason.
 */
export { SOURCE_ROOT };
export const CHECKOUT_COLORS = LOCAL_SUFFIXES;

/**
 * One dev instance's ports are these plus index*100. A block whose ports resolve
 * to different checkouts is the silent mixed-code trap.
 *
 * Entirely a local convention — and a port layout describes someone's private
 * infrastructure — so there is no default: `YANNICK_PORT_BASES=3000,4004,…` turns
 * the rule on, and without it there is nothing to report.
 */
const PORT_BASES = (process.env.YANNICK_PORT_BASES ?? "")
  .split(",")
  .map((p) => Number(p.trim()))
  .filter((p) => Number.isInteger(p) && p > 0);
const MAX_INSTANCE_INDEX = Number(process.env.YANNICK_INSTANCES ?? 19);

/**
 * Directories that can *own a port* without being in the queue.
 *
 * Retiring the parallel clones from discovery had a consequence that is easy to
 * miss: a dev server still running in `~/source/<repo>-blue` stops resolving to any
 * checkout, and `resolvePortOwnership` reads an unattributable listener as "not
 * evidence of contention". So a block spanning one live worktree and one leftover
 * clone collapses to a single owner and the PORT_CONFLICT row **disappears** —
 * during exactly the window when a leftover instance is most likely.
 *
 * A shallow readdir, no git calls, no `Checkout` objects: these are paths for
 * attribution only. They are deliberately *not* queue members.
 */
export async function attributionRoots(root = SOURCE_ROOT): Promise<string[]> {
  try {
    return (await readdir(root)).filter((e) => !e.startsWith(".")).map((e) => join(root, e));
  } catch {
    // No source root is normal on a machine that only ever used worktrees.
    return [];
  }
}

/**
 * Every worktree of every repo Orca has been told about.
 *
 * Two sources, deliberately split by what each is actually authoritative for:
 *
 *  - **git decides what exists.** `git worktree list` cannot hide one. Orca's own
 *    `worktree list` can and does: it returns only the worktrees *it* created, so a
 *    `git worktree add` you typed yourself is filtered out — silently, which would
 *    have meant uncommitted work in it never reaching the queue. Rule 4 says nothing
 *    hides work, so existence comes from git.
 *  - **Orca decides what it means.** displayName, the linked Linear issue, board
 *    status. `Checkout.orca` is null when git found a tree Orca has no record of.
 *
 * `orcaReachable: false` means the *repo list itself* is unknown — not that there
 * are no checkouts. Callers must not read an empty list as "nothing is checked out".
 */
export async function collectCheckouts(): Promise<{
  checkouts: Checkout[];
  orcaReachable: boolean;
  errors: SourceError[];
}> {
  const errors: SourceError[] = [];

  const repos = await listRepos();
  if (repos === null) {
    return {
      checkouts: [],
      orcaReachable: false,
      errors: [
        {
          source: "orca",
          message: "could not list repos — is Orca running? (`orca status`)",
        },
      ],
    };
  }

  // Metadata is best-effort: a checkout with no Orca record is a supported state,
  // so this failing degrades labels rather than hiding a tree.
  const metadata = (await worktreeMetadata()) ?? new Map();

  const paths = new Set<string>();
  for (const repo of repos) {
    for (const path of await worktreePaths(repo.path, errors)) paths.add(path);
  }
  for (const extra of EXTRA_CHECKOUTS) paths.add(extra);

  const checkouts = await Promise.all(
    [...paths].map((path) => inspectCheckout(path, errors, metadata.get(path) ?? null)),
  );

  return {
    checkouts: checkouts
      .filter((c): c is Checkout => c !== null)
      // Path, not name: worktree basenames collide across repos.
      .sort((a, b) => a.path.localeCompare(b.path)),
    orcaReachable: true,
    errors,
  };
}

/**
 * The worktree paths of one repo, from git's own porcelain.
 *
 * Records are blank-line separated and start with `worktree <abs path>`; that first
 * line is all this needs, because `inspectCheckout` re-reads branch and HEAD from
 * the tree itself. Orca's copies of those are a cache, and the user switches
 * branches inside a worktree by hand.
 */
async function worktreePaths(repoPath: string, errors: SourceError[]): Promise<string[]> {
  const r = await run(["git", "-C", repoPath, "worktree", "list", "--porcelain"]);
  if (!r.ok) {
    errors.push({
      source: `git worktree list ${basename(repoPath)}`,
      message: r.stderr.trim().slice(0, 200) || "failed",
    });
    return [];
  }
  return r.stdout
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length).trim())
    .filter(Boolean);
}

async function inspectCheckout(
  path: string,
  errors: SourceError[],
  orca: OrcaWorktree | null,
): Promise<Checkout | null> {
  // Cheapest possible "is this a git repo" probe; also rules out plain dirs
  // like a bare worktree directory without a stat dance.
  const inside = await runOut(["git", "-C", path, "rev-parse", "--is-inside-work-tree"]);
  if (inside !== "true") return null;

  const [branch, porcelain, remote, headSha, ahead] = await Promise.all([
    runOut(["git", "-C", path, "branch", "--show-current"]),
    run(["git", "-C", path, "status", "--porcelain"]),
    runOut(["git", "-C", path, "remote", "get-url", "origin"]),
    runOut(["git", "-C", path, "rev-parse", "HEAD"]),
    // Fails when there is no upstream, which is itself "not safely pushed".
    runOut(["git", "-C", path, "rev-list", "--count", "@{upstream}..HEAD"]),
  ]);

  if (!porcelain.ok && porcelain.stderr) {
    errors.push({ source: `git status ${basename(path)}`, message: porcelain.stderr.trim() });
  }

  // The two-character status code matters, not just the path: `??` is untracked,
  // and untracked is a different kind of dirty. Nothing in any branch refers to it,
  // `git switch` carries it along untouched, and no branch can lose it — so it must
  // not read as "work in flight" the way a modified tracked file does.
  const entries = porcelain.stdout
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => ({ code: l.slice(0, 2), file: l.slice(3).trim() }));

  return {
    path,
    name: basename(path),
    orca,
    // A detached HEAD yields an empty string here; report it as null.
    branch: branch || null,
    dirtyCount: entries.length,
    untrackedCount: entries.filter((e) => e.code === "??").length,
    dirtyFiles: entries.map((e) => e.file),
    unpushed: ahead === null ? -1 : (Number(ahead) ?? -1),
    // `status` failing means the counts above are made up, not measured. `ahead`
    // being null is different — no upstream is a real answer, already encoded as -1.
    gitKnown: porcelain.ok,
    repo: remote ? normalizeRemote(remote) : null,
    headSha,
  };
}

function normalizeRemote(url: string): string {
  return url
    .replace(/^git@github\.com:/, "")
    .replace(/^https:\/\/github\.com\//, "")
    .replace(/\.git$/, "")
    .trim();
}

/**
 * Which checkout owns each dev-instance port block?
 *
 * A leftover service from checkout A holding one offset-0 port while the rest of
 * the stack binds from checkout B produces an app that looks healthy but serves
 * two branches' code at once, with no error anywhere. Reporting ownership is the
 * only way to see it.
 *
 * Ownership and contention are resolved later, in `resolvePortOwnership` — this
 * collector only reports raw listeners, because it has no view of which
 * checkouts exist.
 */
export async function collectPortBlocks(): Promise<{
  portBlocks: PortBlock[];
  errors: SourceError[];
}> {
  const errors: SourceError[] = [];

  // Two lsof calls total, not one per port. Probing 20 blocks × 6 ports
  // individually meant 120+ process spawns and dominated collection time —
  // which matters now that the dashboard refreshes on a timer.
  const listening = await allListeners(errors);
  if (listening.size === 0) return { portBlocks: [], errors };

  const cwds = await cwdsForPids([...new Set(listening.values())], errors);

  const blocks: PortBlock[] = [];
  for (let index = 0; index <= MAX_INSTANCE_INDEX; index++) {
    const listeners: PortListener[] = [];
    for (const base of PORT_BASES) {
      const port = base + index * 100;
      const pid = listening.get(port);
      if (pid === undefined) continue;
      listeners.push({ port, pid, cwd: cwds.get(pid) ?? null, checkout: null });
    }
    if (listeners.length > 0) {
      blocks.push({ index, listeners, owners: [], contended: false });
    }
  }

  return { portBlocks: blocks, errors };
}

/** Every listening TCP port on the machine, mapped to its pid. */
async function allListeners(errors: SourceError[]): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  // -F emits a machine-readable record stream: `p<pid>`, then `f<fd>` and
  // `n<addr>` per file. Note `f` records appear even when unrequested, so pid
  // lines must be matched as `p` followed by digits.
  const r = await run(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pn"]);
  // Exit 1 just means nothing matched.
  if (!r.ok && r.code !== 1) {
    if (r.stderr.trim()) errors.push({ source: "lsof", message: r.stderr.trim().slice(0, 200) });
    return out;
  }

  let pid: number | null = null;
  for (const line of r.stdout.split("\n")) {
    if (/^p\d+$/.test(line)) {
      pid = Number(line.slice(1));
    } else if (line.startsWith("n") && pid !== null) {
      const port = portFromAddr(line.slice(1));
      // First writer wins, matching the old `head -1` behaviour.
      if (port !== null && !out.has(port)) out.set(port, pid);
    }
  }
  return out;
}

/** `*:3000`, `127.0.0.1:3000`, `[::1]:3000` -> 3000 */
function portFromAddr(addr: string): number | null {
  const match = addr.trim().match(/:(\d+)$/);
  if (!match) return null;
  const port = Number(match[1]);
  return Number.isInteger(port) ? port : null;
}

/** Resolve each pid's working directory in one call — how a port gets a checkout. */
async function cwdsForPids(
  pids: number[],
  errors: SourceError[],
): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (pids.length === 0) return out;

  const r = await run(["lsof", "-a", "-p", pids.join(","), "-d", "cwd", "-Fpn"]);
  if (!r.ok && r.code !== 1) {
    if (r.stderr.trim()) {
      errors.push({ source: "lsof cwd", message: r.stderr.trim().slice(0, 200) });
    }
    return out;
  }

  let pid: number | null = null;
  for (const line of r.stdout.split("\n")) {
    if (/^p\d+$/.test(line)) {
      pid = Number(line.slice(1));
    } else if (line.startsWith("n") && pid !== null) {
      const cwd = line.slice(1).trim();
      if (cwd) out.set(pid, cwd);
    }
  }
  return out;
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
