import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { run, runOut } from "../sh.ts";
import type { Checkout, PortBlock, PortListener, SourceError } from "../types.ts";

/**
 * Where the clones live. `~/source` by default, `YANNICK_SOURCE_ROOT` to move it.
 *
 * An absolute path with a username in it was the one thing here that could not
 * possibly work on someone else's machine.
 */
export const SOURCE_ROOT = process.env.YANNICK_SOURCE_ROOT ?? join(homedir(), "source");

/**
 * Suffixes that mark parallel clones of one repo — `<repo>-blue`, `-red`, …
 *
 * A local convention, so it is configurable: `YANNICK_CHECKOUT_SUFFIXES=a,b,c`.
 * LOCAL DISPLAY ONLY — see `scrubOutbound()`; these must never reach Graphite,
 * GitHub, or Linear.
 */
export const CHECKOUT_COLORS = (
  process.env.YANNICK_CHECKOUT_SUFFIXES ?? "blue,red,orange,purple,green"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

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
 * Discover every git checkout under the source root. Deliberately not a fixed
 * list — a new `<repo>-<colour>` clone should appear without a code change.
 */
export async function collectCheckouts(
  root = SOURCE_ROOT,
): Promise<{ checkouts: Checkout[]; errors: SourceError[] }> {
  const errors: SourceError[] = [];
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch (err) {
    return {
      checkouts: [],
      errors: [{ source: "source root", message: msg(err) }],
    };
  }

  const candidates = entries.filter((e) => !e.startsWith("."));
  const checkouts = await Promise.all(
    candidates.map((name) => inspectCheckout(join(root, name), errors)),
  );

  return {
    checkouts: checkouts
      .filter((c): c is Checkout => c !== null)
      .sort((a, b) => a.name.localeCompare(b.name)),
    errors,
  };
}

async function inspectCheckout(
  path: string,
  errors: SourceError[],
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

  const name = basename(path);
  return {
    path,
    name,
    color: CHECKOUT_COLORS.find((c) => name.endsWith(`-${c}`)) ?? null,
    // A detached HEAD yields an empty string here; report it as null.
    branch: branch || null,
    dirtyCount: entries.length,
    untrackedCount: entries.filter((e) => e.code === "??").length,
    dirtyFiles: entries.map((e) => e.file),
    unpushed: ahead === null ? -1 : (Number(ahead) ?? -1),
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
