import { run } from "./sh.ts";
import type { OrcaWorktree } from "./types.ts";

/**
 * Talking to the `orca` CLI. No terminal semantics live here — that is `orca.ts`,
 * the driver. This is the plumbing both the driver and the collectors share, kept
 * separate so the rule holds that nothing outside `terminal.ts` imports a *driver*.
 */

/**
 * Orca answers every command with the same envelope, on **stdout**, whether it
 * worked or not:
 *
 *   { "ok": true,  "result": { … } }
 *   { "ok": false, "error": { "code": "selector_not_found", … } }
 *
 * Two things make this worth a wrapper. The envelope is on stdout while stderr is
 * empty, and **the exit code does not track `ok`** — `worktree list --repo name:nope`
 * exits 0 with `ok:false`, while `worktree show path:…` exits 1 for the same shape.
 * So `runOut()` is unusable here: it returns null on any non-zero exit and throws
 * away the error code, which is the one thing worth reporting.
 *
 * The same trap is already written down for Graphite in `collect/graphite.ts` — `gt`
 * reports failures on stdout with a zero exit. Check the envelope, never the exit.
 */
export type Envelope<T> = { ok: true; result: T } | { ok: false; error: string };

/**
 * The envelope, parsed from stdout alone. Pure, so the trap above is testable
 * without a subprocess — which is the only reason it is a separate function.
 *
 * `null` for `error` is never returned: a refusal always carries *something* to
 * show, because "orca failed" in a toast is indistinguishable from a bug here.
 */
export function parseEnvelope<T>(stdout: string): Envelope<T> | null {
  let parsed: { ok?: boolean; result?: T; error?: { code?: string; message?: string } };
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  if (parsed.ok === true && parsed.result !== undefined) {
    return { ok: true, result: parsed.result };
  }
  if (parsed.ok === false) {
    return { ok: false, error: parsed.error?.code ?? parsed.error?.message ?? "orca refused" };
  }
  // `ok: true` with no result, or no `ok` at all — not an envelope we understand.
  return null;
}

export async function orcaJson<T>(args: string[], timeoutMs = 5_000): Promise<Envelope<T>> {
  const r = await run(["orca", ...args, "--json"], { timeoutMs });
  const envelope = parseEnvelope<T>(r.stdout);
  if (envelope) return envelope;
  // No envelope at all: binary missing, runtime down, or we timed out.
  return {
    ok: false,
    error: r.stderr.trim().slice(0, 200) || `orca ${args.join(" ")} is not answering`,
  };
}

/** Is Orca installed and its runtime reachable? */
export async function orcaAvailable(): Promise<boolean> {
  const r = await orcaJson<Record<string, unknown>>(["status"]);
  return r.ok;
}

export interface OrcaRepo {
  id: string;
  path: string;
  displayName: string;
  /** `github.com/Owner/name`, Orca's spelling. Case differs from git's remote URL. */
  canonicalKey: string | null;
}

/**
 * The repos Orca has been told about.
 *
 * This is the list checkout discovery walks: one `git worktree list` per entry. A
 * repo missing from here is invisible to the queue, which is why registering one is
 * a setup step rather than something the code can infer.
 */
export async function listRepos(): Promise<OrcaRepo[] | null> {
  const r = await orcaJson<{ repos?: RawRepo[] }>(["repo", "list"]);
  if (!r.ok) return null;
  return (r.result.repos ?? [])
    .filter((repo): repo is RawRepo & { id: string; path: string } =>
      Boolean(repo.id && repo.path),
    )
    .map((repo) => ({
      id: repo.id,
      path: repo.path,
      displayName: repo.displayName ?? repo.path.split("/").pop() ?? repo.path,
      canonicalKey: repo.gitRemoteIdentity?.canonicalKey ?? null,
    }));
}

/**
 * Orca's record for every worktree it knows, keyed by absolute path.
 *
 * **Not the set of worktrees that exist.** Orca lists only the ones it created:
 * a repo carries `externalWorktreeVisibility: "hide"`, and a worktree you made with
 * `git worktree add` has no `projectId`/`creatorProvenance` and is filtered out —
 * though `orca worktree show --worktree path:…` still resolves it. Discovery
 * therefore takes *existence* from git and only *metadata* from here, which is why
 * `Checkout.orca` is nullable.
 *
 * `null` (rather than an empty map) means Orca did not answer at all.
 */
export async function worktreeMetadata(): Promise<Map<string, OrcaWorktree> | null> {
  const r = await orcaJson<{ worktrees?: RawWorktree[] }>(["worktree", "list"], 10_000);
  if (!r.ok) return null;

  const out = new Map<string, OrcaWorktree>();
  for (const w of r.result.worktrees ?? []) {
    // Archived is positive evidence of retirement — the one filter worth honouring.
    if (!w.path || !w.id || w.isArchived === true) continue;
    out.set(w.path, {
      id: w.id,
      displayName: w.displayName || (w.path.split("/").pop() ?? w.path),
      isMain: w.isMainWorktree === true,
      workspaceStatus: w.workspaceStatus ?? null,
      linearIssue: linearIssueOf(w.linkedLinearIssue),
      linkedPr: typeof w.linkedPR === "number" ? w.linkedPR : null,
    });
  }
  return out;
}

/**
 * `refs/heads/x` -> `x`.
 *
 * Load-bearing, not cosmetic: `Checkout.branch` is joined against a PR's
 * `headRefName` and a session's `gitBranch`, both of which are short names. A full
 * ref here would silently match nothing.
 */
export function shortBranch(ref: string | null | undefined): string | null {
  if (!ref) return null;
  return ref.replace(/^refs\/heads\//, "") || null;
}

/**
 * Orca reports a linked Linear issue as a bare identifier (`"ENT-1309"`), verified
 * against a live worktree. Accepts the object form too, because a field that is
 * `null` on every row today is a field whose shape has not really been pinned down.
 */
function linearIssueOf(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (value && typeof value === "object") {
    const id = (value as { identifier?: unknown }).identifier;
    if (typeof id === "string") return id.trim() || null;
  }
  return null;
}

interface RawRepo {
  id?: string;
  path?: string;
  displayName?: string;
  gitRemoteIdentity?: { canonicalKey?: string } | null;
}

interface RawWorktree {
  id?: string;
  path?: string;
  displayName?: string;
  isMainWorktree?: boolean;
  isArchived?: boolean;
  workspaceStatus?: string | null;
  linkedLinearIssue?: unknown;
  linkedPR?: unknown;
}
