import { run } from "../sh.ts";
import type { Checkout, GraphiteBranch, PullRequest, SourceError } from "../types.ts";

/**
 * `gt state` is the only Graphite command with machine-readable output — pure
 * JSON keyed by branch name. There is no `--json` flag anywhere else.
 *
 * Deliberately NOT used for PR state: `.graphite_pr_info` is only as fresh as
 * the last `gt sync`/`gt submit`, and refreshing it mutates the repo. Graphite
 * gives us stack topology; live PR state comes from GitHub.
 */
export async function collectGraphite(
  checkouts: Checkout[],
): Promise<{ graphite: GraphiteBranch[]; errors: SourceError[] }> {
  const errors: SourceError[] = [];

  const perCheckout = await Promise.all(
    checkouts.map((c) => readState(c, errors)),
  );

  return { graphite: perCheckout.flat(), errors };
}

interface StateEntry {
  trunk?: boolean;
  needs_restack?: boolean;
  parents?: { ref?: string; sha?: string }[];
}

/** Messages that mean "Graphite isn't set up here", which is not a failure. */
function isUntracked(text: string): boolean {
  return /no branches found|cannot initialize graphite|not a graphite|gt init|first commit/i.test(
    text,
  );
}

async function readState(
  checkout: Checkout,
  errors: SourceError[],
): Promise<GraphiteBranch[]> {
  const r = await run(["gt", "state", "--cwd", checkout.path], { timeoutMs: 20_000 });

  // `gt` reports "not a Graphite repo" style failures on *stdout* with a zero
  // exit code, so the exit code alone is not enough — anything that doesn't
  // start with `{` is a message, not state. Untracked repos are the normal case
  // (rogo-ops, rogo-infra-common), so this is silent rather than a warning.
  const stdout = r.stdout.trim();
  if (!stdout.startsWith("{")) {
    const stderr = r.stderr.trim();
    if (!r.ok && stderr && !isUntracked(stderr) && !isUntracked(stdout)) {
      errors.push({ source: `gt state ${checkout.name}`, message: stderr.slice(0, 200) });
    }
    return [];
  }

  let parsed: Record<string, StateEntry>;
  try {
    parsed = JSON.parse(stdout) as Record<string, StateEntry>;
  } catch (err) {
    errors.push({
      source: `gt state ${checkout.name}`,
      message: err instanceof Error ? err.message : String(err),
    });
    return [];
  }

  return Object.entries(parsed).map(([branch, entry]) => ({
    checkoutPath: checkout.path,
    branch,
    trunk: entry.trunk === true,
    needsRestack: entry.needs_restack === true,
    parent: entry.parents?.[0]?.ref ?? null,
  }));
}

/**
 * Graphite's URL for a PR.
 *
 * Every PR here is part of a Graphite stack, so Graphite — not GitHub — is where
 * the review actually happens: it shows the stack around the PR rather than the
 * PR alone. Format verified against `.git/.graphite_pr_info`, which caches the
 * URLs Graphite itself generates.
 */
export function graphitePrUrl(repo: string, prNumber: number): string {
  // `repo` is "owner/name"; Graphite's path is /github/pr/<owner>/<name>/<n>.
  return `https://app.graphite.com/github/pr/${repo}/${prNumber}`;
}

/**
 * The PR at the bottom of this PR's Graphite stack.
 *
 * Derived from base refs rather than the local Graphite caches, so it works for
 * every PR — including ones with no checkout here. A stacked PR's base is the
 * branch below it; the chain ends at `main` or at a synthetic `graphite-base/N`
 * branch, either of which means "this is the bottom".
 *
 * Returns the PR's own number when it stands alone, so every PR has a stack key.
 */
export function stackRoot(prNumber: number, prs: PullRequest[]): number {
  const byBranch = new Map(prs.map((p) => [p.branch, p]));
  const byNumber = new Map(prs.map((p) => [p.number, p]));

  let current = byNumber.get(prNumber);
  if (!current) return prNumber;

  const seen = new Set<number>([current.number]);
  for (;;) {
    const parent = byBranch.get(current.base);
    // Base is main, a graphite-base/* placeholder, or a branch with no open PR.
    if (!parent) return current.number;
    // Defensive: a cycle would otherwise spin forever.
    if (seen.has(parent.number)) return current.number;
    seen.add(parent.number);
    current = parent;
  }
}

