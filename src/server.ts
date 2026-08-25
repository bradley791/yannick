import { join } from "node:path";
import { buildStreams, checkoutLabel, collectSnapshot, orphanSessions } from "./join.ts";
import { actionablePrNumbers, deriveAttention } from "./cta/rules.ts";
import { applyCachedNarration, warmNarration } from "./cta/narrate.ts";
import { findDrift } from "./reconcile.ts";
import { findBlocked } from "./blocked.ts";
import { findMergeQueue } from "./mergequeue.ts";
// Only the terminal seam is imported here; nothing above it knows what a cmux is.
import { claudeIsWaiting, fitsInCommand, permissionModeOf, terminal } from "./terminal.ts";
import {
  commentsTask,
  conflictTask,
  describeSession,
  implementTask,
  borrowBlockers,
  localWorkBlocks,
  planTask,
  RESUMED_PREFIX,
  reviewTask,
  sessionIsActive,
  whyNoneFree,
} from "./actions.ts";
import {
  handOffCommand,
  LAND_ON_MAIN,
  stashCommand,
  markDelegated,
  newTaskCommand,
  recentlyHandedOut,
  recordHandOff,
  writeHandOffFile,
} from "./handoffs.ts";
import { shellQuote } from "./sh.ts";
import { CONFIG_PATH, DEFAULT_REPO, loadConfig } from "./config.ts";
import { unlink } from "node:fs/promises";
import { dismiss, loadDismissed, partition, undismiss } from "./dismiss.ts";
import {
  KILL_SWITCH_PATH,
  type LogLine,
  type WatchStatus,
  readLog,
  startWatcher,
  tick,
  currentWatchStatus,
} from "./agents/resolve-conflicts/index.ts";
import {
  KILL_SWITCH_PATH as COMMENTS_KILL_SWITCH,
  type CommentsStatus,
  type LogLine as CommentsLogLine,
  currentCommentsStatus,
  readLog as readCommentsLog,
  startCommentAgent,
  tick as commentsTick,
} from "./agents/reply-comments/index.ts";
import type { Attention } from "./cta/types.ts";
import type { PullRequest, Snapshot } from "./types.ts";
import type { Stream } from "./join.ts";

const PORT = Number(process.env.YANNICK_PORT ?? 7777);
const DASHBOARD = join(import.meta.dir, "dashboard.html");
const ICON = join(import.meta.dir, "..", "public", "icon.png");

export interface Payload {
  snapshot: Snapshot;
  streams: Stream[];
  queue: Attention[];
  /** Explicitly hidden items, so the count is always visible and reversible. */
  hidden: Attention[];
  drift: ReturnType<typeof findDrift>;
  blocked: ReturnType<typeof findBlocked>;
  mergeQueue: ReturnType<typeof findMergeQueue>;
  orphans: ReturnType<typeof orphanSessions>;
  /** checkout path -> terminal ref, for the jump button. */
  workspaces: Record<string, string>;
  /**
   * Which driver answered. The UI used to say "cmux" in five places; with a second
   * real driver those labels were simply wrong half the time, and the honest fix is
   * to name whichever one is actually running.
   */
  terminal: string;
  capabilities: Record<string, boolean>;
  /** The background watcher: what it is doing, and what it has done. */
  watch: { status: WatchStatus; log: LogLine[] };
  /** The comment agent, same shape. A third agent is a third key, not a new panel. */
  comments: { status: CommentsStatus; log: CommentsLogLine[] };
}

/**
 * Collected state, cached briefly.
 *
 * The dashboard polls, and a poll must not mean a fresh `gh` + Linear round trip
 * every time. Local reads (sessions, git, ports) are cheap but are collected in
 * the same pass, so the whole payload shares one TTL.
 */
let cache: { at: number; payload: Payload; items: Attention[] } | null = null;
let inFlight: Promise<Payload> | null = null;

export async function getPayload(maxAgeMs: number): Promise<Payload> {
  if (cache && Date.now() - cache.at < maxAgeMs) return cache.payload;
  // Collapse concurrent requests onto one collection pass.
  if (inFlight) return inFlight;

  inFlight = build()
    .then(({ payload, items }) => {
      cache = { at: Date.now(), payload, items };
      return payload;
    })
    .finally(() => {
      inFlight = null;
    });

  return inFlight;
}

/**
 * Re-split the cached queue against the dismissed set.
 *
 * Dismissing is a filter change, not a data change — rebuilding the whole
 * snapshot for it meant a ~4s round trip to remove one card. This touches only
 * the partition, so the follow-up fetch is instant.
 */
async function repartitionCache(): Promise<void> {
  if (!cache) return;
  const { visible, hidden } = partition(cache.items, await loadDismissed());
  cache.payload = { ...cache.payload, queue: visible, hidden };
}

/**
 * Nothing at all, because the checkout list is unknown.
 *
 * A hard stop rather than a degraded render, and the reason is specific: with no
 * checkouts, `unstartedIssues` cannot see what is already started and offers every
 * in-flight ticket as fresh work. Rendering "0 rows" would be a confident lie about
 * an empty queue; rendering half a queue would be worse, because the half that is
 * missing is the half that says you are already busy.
 */
async function unavailable(
  snapshot: Snapshot,
  config: Awaited<ReturnType<typeof loadConfig>>,
): Promise<Payload> {
  return {
    snapshot,
    streams: [],
    queue: [],
    hidden: [],
    drift: [],
    blocked: [],
    mergeQueue: [],
    orphans: [],
    workspaces: {},
    // Nothing was asked of a terminal, so nothing can be claimed about one.
    terminal: "unknown",
    capabilities: config.capabilities as unknown as Record<string, boolean>,
    watch: { status: await currentWatchStatus(), log: await readLog() },
    comments: { status: await currentCommentsStatus(), log: await readCommentsLog() },
  };
}

async function build(): Promise<{ payload: Payload; items: Attention[] }> {
  const config = await loadConfig();
  const snapshot = await collectSnapshot();
  // Before any rule runs: every one of them reasons over checkouts, and a rule that
  // has to remember to check a health flag is a rule that will one day forget.
  if (!snapshot.orcaReachable) return { payload: await unavailable(snapshot, config), items: [] };

  const streams = buildStreams(snapshot);
  // Read before deriving: cmux's workspace titles are one of the two ways a row
  // for brand-new work can be tied to the agent doing it.
  const term = await terminal();
  const windows = await term.windows();

  // A row handed to Claude keeps its wip chip even when the snapshot has no way to
  // see the connection — a started ticket has no branch or checkout to match on.
  const derived = markDelegated(deriveAttention(snapshot, streams, config.weights), {
    streams,
    workspaces: windows,
    snapshot,
  });

  // Apply narration that is already cached, and warm the rest in the background.
  // A cold narration takes ~30s; blocking the page on it would defeat the point.
  // New items show templated prose now and the sharper version on a later poll.
  const withNarration = await applyCachedNarration(derived);
  const { visible: queue, hidden } = partition(withNarration, await loadDismissed());
  // Only warm what is actually shown — no point narrating hidden cards.
  warmNarration(queue);

  const workspaces: Record<string, string> = {};
  for (const stream of streams) {
    const window = term.windowFor(stream.checkout.path, windows);
    if (window) workspaces[stream.checkout.path] = window.ref;
  }

  return {
    payload: {
      snapshot,
      streams,
      queue,
      hidden,
      drift: findDrift(snapshot, streams),
      blocked: findBlocked(snapshot, streams, actionablePrNumbers(derived)),
      mergeQueue: findMergeQueue(snapshot),
      orphans: orphanSessions(snapshot),
      workspaces,
      terminal: term.name,
      capabilities: config.capabilities as unknown as Record<string, boolean>,
    watch: { status: await currentWatchStatus(), log: await readLog() },
    comments: { status: await currentCommentsStatus(), log: await readCommentsLog() },
    },
    items: withNarration,
  };
}

const server = Bun.serve({
  // Loopback only. This process can read every repo and talk to GitHub and
  // Linear, so it must not be reachable from the network.
  hostname: "127.0.0.1",
  port: PORT,
  // Bun.serve defaults to a 10s idle timeout and aborts the request, which the
  // browser reports as an opaque "Failed to fetch". A cold collect can exceed
  // that when an upstream is slow, so allow real headroom.
  idleTimeout: 120,

  async fetch(req) {
    const url = new URL(req.url);

    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(Bun.file(DASHBOARD), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    // The tab icon. Cached, unlike everything else here — it never changes and
    // a favicon refetch on every poll is pure noise.
    if (url.pathname === "/icon.png") {
      return new Response(Bun.file(ICON), {
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=86400",
        },
      });
    }

    if (url.pathname === "/api/snapshot") {
      const maxAge = url.searchParams.has("fresh") ? 0 : 60_000;
      const payload = await getPayload(maxAge);
      return json(payload);
    }

    // Focus the cmux workspace for a checkout. UI-only; changes nothing in a
    // repo and sends nothing outbound.
    if (url.pathname === "/api/jump" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { checkout?: string };
      if (!body.checkout) return json({ ok: false, error: "checkout required" }, 400);

      const payload = await getPayload(60_000);
      const ref = payload.workspaces[body.checkout];
      if (!ref) {
        return json({
          ok: false,
          error: `no ${(await terminal()).name} window for that checkout`,
          fallback: `cd ${body.checkout}`,
        });
      }
      const result = await (await terminal()).focus(ref);
      return json({ ...result, fallback: `cd ${body.checkout}` });
    }

    // Hiding an item is local UI state — it touches no repo and sends nothing
    // outbound — so it is not behind the capability gate, which exists for
    // actions with external effects.
    // The watcher's own controls. Pausing is a file, not a flag in memory, so it
    // survives a restart and can equally be tripped from a shell — the thing you
    // want when something is force-pushing and the dashboard is not in front of you.
    if (url.pathname === "/api/watch/pause" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { paused?: boolean };
      const paused = body.paused !== false;
      if (paused) await Bun.write(KILL_SWITCH_PATH, "paused by the dashboard\n");
      else await unlink(KILL_SWITCH_PATH).catch(() => {});
      return json({ ok: true, paused });
    }

    if (url.pathname === "/api/comments/pause" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { paused?: boolean };
      const paused = body.paused !== false;
      if (paused) await Bun.write(COMMENTS_KILL_SWITCH, "paused by the dashboard\n");
      else await unlink(COMMENTS_KILL_SWITCH).catch(() => {});
      return json({ ok: true, paused });
    }

    if (url.pathname === "/api/comments/run-now" && req.method === "POST") {
      const status = await commentsTick({
        getSnapshot: async (age) => (await getPayload(age)).snapshot,
      });
      return json({ ok: true, status });
    }

    if (url.pathname === "/api/watch/run-now" && req.method === "POST") {
      const status = await tick({ getSnapshot: async (age) => (await getPayload(age)).snapshot });
      return json({ ok: true, status });
    }

    if (url.pathname === "/api/dismiss" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { id?: string };
      if (!body.id) return json({ ok: false, error: "id required" }, 400);

      const payload = await getPayload(60_000);
      const item = [...payload.queue, ...payload.hidden].find((i) => i.id === body.id);
      if (!item) return json({ ok: false, error: "unknown id" }, 404);

      await dismiss(item);
      await repartitionCache();
      return json({ ok: true, id: item.id });
    }

    if (url.pathname === "/api/undismiss" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { id?: string };
      if (!body.id) return json({ ok: false, error: "id required" }, 400);
      const { removed } = await undismiss(body.id);
      await repartitionCache();
      return json({ ok: removed.length > 0, removed });
    }

    /**
     * Hand the conflict to Claude, out loud, in a terminal.
     *
     * The orchestrator still runs no git: it opens a cmux workspace on the branch
     * and TYPES one command, so the rebase happens in a session you are
     * looking at and can interrupt — the same rule as `/api/terminal`, and why
     * this is not behind the capability gate. What is gated is the *headless*
     * version of this, `runAgentAction`, where nobody is watching.
     */
    if (url.pathname === "/api/fix-conflicts" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { id?: string; stash?: boolean };
      const payload = await getPayload(60_000);
      const item = [...payload.queue, ...payload.hidden].find((i) => i.id === body.id);
      if (!item) return json({ ok: false, error: "unknown id" }, 404);

      // Only offer this where a conflict is actually one of the row's blockers,
      // so the button can never start a rebase over a row that never claimed one.
      if (!(item.blockers ?? []).includes("RESOLVE_CONFLICT")) {
        return json({ ok: false, error: "this item is not blocked on a conflict" }, 400);
      }
      const branch = item.branch;
      if (!branch) return json({ ok: false, error: "no branch on this item" }, 400);

      const pr = payload.snapshot.pullRequests.find((p) => p.number === item.pr);
      const repo = pr?.repo ?? DEFAULT_REPO;
      // The branch is nearly always already checked out — that is where the
      // conflict was found. Borrowing is the fallback, on the same terms as
      // `/api/terminal`: never a checkout with something to lose.
      const onBranch = payload.streams.find((s) => s.checkout.branch === branch);
      const target = onBranch ?? freeCheckout(payload, repo);

      if (!target) {
        return json({
          ok: false,
          error:
            "no checkout is on that branch and none is free to borrow — " +
            whyNoneFree(payload.streams, repo, justHandedOut),
        });
      }

      const task = conflictTask({
        pr: item.pr,
        branch,
        base: pr?.base ?? "main",
        dirtyCount: target.checkout.dirtyCount,
      });
      return json(
        await handOffToClaude({
          itemId: item.id,
          target,
          workspaceRef: payload.workspaces[target.checkout.path],
          switchTo: onBranch ? null : `git fetch origin ${branch} && git switch ${branch}`,
          task: (resumed) => (resumed ? `${RESUMED_PREFIX} ${task}` : task),
          name: item.ticket ?? branch,
          stash: body.stash === true,
        }),
      );
    }

    /**
     * Hand a PR's review comments to Claude, in a borrowed checkout.
     *
     * Like `/api/fix-conflicts`, it prefers the checkout already on the branch —
     * but only when nothing is in flight there. An agent that edits, commits and
     * pushes must not share a tree with uncommitted work, unpushed commits, or a
     * session mid-move; `localWorkBlocks` is that test, and its reason is handed
     * back so the UI can say why rather than going quiet.
     */
    if (url.pathname === "/api/resolve-comments" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { id?: string; pr?: number; stash?: boolean };
      const payload = await getPayload(60_000);
      const item = [...payload.queue, ...payload.hidden].find((i) => i.id === body.id);
      if (!item) return json({ ok: false, error: "unknown id" }, 404);

      if (!(item.blockers ?? []).includes("WRITE_CODE")) {
        return json({ ok: false, error: "this item has no review comments owed" }, 400);
      }
      // One row can stand for a whole stack, in which case the numbers are on the
      // chips and each PR has its own branch. `pr` narrows it to one of them —
      // the per-PR line under a grouped row — and must be one the row covers, so
      // a request cannot name an arbitrary PR.
      const all = prsOf(item, payload);
      const prs = body.pr ? all.filter((p) => p.number === body.pr) : all;
      if (prs.length === 0) {
        return json({
          ok: false,
          error: body.pr
            ? `#${body.pr} is not one of this row's PRs`
            : "no PR data on this item",
        }, 400);
      }

      // Any branch in the stack being worked on is a reason to stay out of all of
      // it: the pass moves between them.
      for (const pr of prs) {
        const blocked = localWorkBlocks(payload.streams, pr.branch);
        if (blocked) return json({ ok: false, error: blocked, inFlight: true });
      }

      const repo = prs[0]!.repo;
      // Already on the bottom branch and idle: work there, no switch.
      // `localWorkBlocks` has established there is nothing to trample.
      const branch = prs[0]!.branch;
      const onBranch = payload.streams.find((s) => s.checkout.branch === branch);
      const target = onBranch ?? freeCheckout(payload, repo);
      if (!target) {
        return json({
          ok: false,
          error: `no checkout is free to borrow — ${whyNoneFree(payload.streams, repo, justHandedOut)}`,
        });
      }

      const task = commentsTask({
        prs: prs.map((p) => ({ number: p.number, branch: p.branch, base: p.base })),
        alreadyOnBranch: Boolean(onBranch),
      });
      return json(
        await handOffToClaude({
          itemId: item.id,
          target,
          workspaceRef: payload.workspaces[target.checkout.path],
          switchTo: onBranch ? null : `git fetch origin ${branch} && git switch ${branch}`,
          task: (resumed) => (resumed ? `${RESUMED_PREFIX} ${task}` : task),
          name: item.ticket ?? branch,
          stash: body.stash === true,
        }),
      );
    }

    /**
     * Start an unstarted ticket: plan it, or just do it.
     *
     * Neither has a branch or a checkout yet, so this always borrows a clean one
     * and moves it to an up-to-date main first. `plan` stops there — a plan needs
     * the code, not a branch. `auto` creates the branch Linear named, so the work
     * begins where the PR will come from.
     */
    if (url.pathname === "/api/start-ticket" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { id?: string; mode?: string; stash?: boolean };
      const mode = body.mode === "plan" ? "plan" : body.mode === "auto" ? "auto" : null;
      if (!mode) return json({ ok: false, error: "mode must be plan or auto" }, 400);

      const payload = await getPayload(60_000);
      const item = [...payload.queue, ...payload.hidden].find((i) => i.id === body.id);
      if (!item) return json({ ok: false, error: "unknown id" }, 404);
      if (item.verb !== "START_TICKET" || !item.ticket) {
        return json({ ok: false, error: "this item is not a ticket to start" }, 400);
      }

      const issue = [...payload.snapshot.issues, ...payload.snapshot.referencedIssues].find(
        (i) => i.identifier === item.ticket,
      );
      if (!issue) return json({ ok: false, error: `no Linear data for ${item.ticket}` }, 400);

      // A ticket does not name a repo, so the best available answer is the one
      // most of the clones are of. Taking the *first* clone with a repo made this
      // depend on directory order, and one `rogo-ops` clone sorting first meant
      // every <repo> checkout was "not free to borrow".
      const repo = commonestRepo(payload);
      const target = freeCheckout(payload, repo);
      if (!target) {
        return json({
          ok: false,
          error: `no checkout is free to borrow — ${whyNoneFree(payload.streams, repo, justHandedOut)}`,
        });
      }

      // Land on a current main either way; only `auto` branches off it. Safe
      // because `borrowBlockers` has already established the tree is clean and
      // fully pushed, so neither the switch nor the fast-forward can lose work.
      const branch = mode === "auto" ? issue.branchName : null;
      const task = mode === "plan" ? planTask(issue) : implementTask(issue, branch);

      return json(
        await handOffToClaude({
          itemId: item.id,
          target,
          switchTo: branch
            ? `git fetch origin main && git switch -c ${branch} origin/main`
            : LAND_ON_MAIN,
          task: () => task,
          name: issue.identifier,
          permissionMode: mode,
          stash: body.stash === true,
        }),
      );
    }

    /**
     * Review someone else's PR — or their whole stack — in a borrowed checkout.
     *
     * Their branch is never checked out here, so this always borrows and always
     * uses `gh pr checkout`, which handles forks and tracking that a bare fetch
     * would not. A grouped row covers several PRs; every one of them goes into the
     * task, in the order they have to be read.
     */
    if (url.pathname === "/api/review-pr" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { id?: string; stash?: boolean };
      const payload = await getPayload(60_000);
      const item = [...payload.queue, ...payload.hidden].find((i) => i.id === body.id);
      if (!item) return json({ ok: false, error: "unknown id" }, 404);
      if (item.verb !== "REVIEW_PR") {
        return json({ ok: false, error: "this item is not a review request" }, 400);
      }

      // One row can cover a stack, where the numbers live on the chips.
      const prs = prsOf(item, payload);
      if (prs.length === 0) {
        return json({ ok: false, error: "no PR data for this row" }, 400);
      }

      const repo = prs[0]!.repo;
      const target = freeCheckout(payload, repo);
      if (!target) {
        return json({
          ok: false,
          error: `no checkout is free to borrow — ${whyNoneFree(payload.streams, repo, justHandedOut)}`,
        });
      }

      const task = reviewTask(prs, item.author ?? prs[0]!.author);
      return json(
        await handOffToClaude({
          itemId: item.id,
          target,
          switchTo: `gh pr checkout ${prs[0]!.number}`,
          task: () => task,
          name: `review #${prs[0]!.number}`,
          stash: body.stash === true,
        }),
      );
    }

    /**
     * A blank slate: a fresh Claude on current main, in a clone with nothing to
     * lose.
     *
     * No row, no task, no prompt — the point is to start something the queue does
     * not know about yet. It still borrows on the same terms as everything else,
     * so it can never land in a tree with uncommitted work or a session mid-move.
     */
    if (url.pathname === "/api/new-task" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { stash?: boolean };
      const payload = await getPayload(60_000);
      const repo = commonestRepo(payload);
      const target = freeCheckout(payload, repo);
      if (!target) {
        return json({
          ok: false,
          error: `no checkout is free to borrow — ${whyNoneFree(payload.streams, repo, justHandedOut)}`,
        });
      }

      const gate = stashGate(target, body.stash === true, "a new task");
      if ("ask" in gate) return json(gate.ask);

      const command = [gate.prefix, newTaskCommand("auto")].filter(Boolean).join(" && ");
      const opened = await (await terminal()).open({
        cwd: target.checkout.path,
        command,
        name: "new task",
      });
      // No row to key it to, so the clone itself is the key: enough to stop a
      // second click landing a second agent in the same tree.
      if (opened.ok) recordHandOff(`new-task:${target.checkout.path}`, target.checkout.path);
      return json({ ...opened, checkout: checkoutLabel(target.checkout), command });
    }

    // Every mutation lands here, and every one is refused until explicitly
    // enabled in the config file. Report-only is the default state.
    if (url.pathname.startsWith("/api/act/")) {
      const action = url.pathname.slice("/api/act/".length);
      return json(
        {
          ok: false,
          error: `action "${action}" is not enabled`,
          hint: `set capabilities in ${CONFIG_PATH} to allow it`,
        },
        403,
      );
    }

    return new Response("not found", { status: 404 });
  },
});

/**
 * Nothing is borrowed out from under loose files without being asked.
 *
 * A clone with untracked files is *eligible* to borrow — nothing can be lost by
 * switching branches — but eligible is not the same as tidy: the first borrow left
 * a stray experiment script sitting in repo-green while an agent worked there.
 *
 * So the answer is neither "refuse" nor "ignore it" but "ask": the route replies
 * `needsStash` with the files, and does nothing at all until the caller comes back
 * with `stash: true`. Saying no means no session — never a session over the files.
 *
 * `null` when there is nothing to ask about; the caller can proceed.
 */
function stashGate(
  target: Stream,
  wantsStash: boolean,
  label: string,
): { ask: Record<string, unknown> } | { prefix: string | null } {
  const { checkout } = target;
  if (checkout.dirtyCount === 0) return { prefix: null };
  if (wantsStash) return { prefix: stashCommand(label) };

  return {
    ask: {
      ok: false,
      needsStash: {
        checkout: checkoutLabel(checkout),
        count: checkout.dirtyCount,
        untracked: checkout.untrackedCount,
        files: checkout.dirtyFiles.slice(0, 8),
        command: stashCommand(label),
      },
    },
  };
}

interface HandOff {
  ok: boolean;
  error?: string;
  checkout: string;
  /** `resumed` typed into the session already open there; `terminal` started one. */
  mode: "resumed" | "terminal";
  switched: boolean;
  /** The shell command, so a refusal can hand it back to run by hand. */
  command?: string;
}

/**
 * Give Claude a task in `target`, continuing the session already open there when
 * there is one waiting.
 *
 * Starting a second Claude beside a first one, in the same working tree, is the
 * thing to avoid: two agents editing and committing the same files. So when the
 * checkout is already on the branch and its session is idle at its prompt, the
 * task is *typed into that session* — it keeps its context, and there is only
 * ever one writer. Everything else opens a terminal, and a checkout whose session
 * is mid-move is refused outright rather than given a second worker.
 *
 * `task` takes the situation because the prose differs: a resumed session is told
 * to look again rather than trust what it remembers.
 *
 * Either way the work runs in **auto mode**: a delegated task that stops on the
 * first permission prompt has not been delegated. A new session gets
 * `--permission-mode auto`; an open one is cycled into it and verified, and if it
 * cannot be, a fresh session is started instead — a guaranteed auto-mode session
 * beats a resumed one that would sit waiting for approval.
 */
async function handOffToClaude(opts: {
  /** The row being handed off, so the chip survives a poll and a page reload. */
  itemId: string;
  target: Stream;
  workspaceRef?: string;
  /** Git command to run first, or null when the checkout is already on the branch. */
  switchTo: string | null;
  task: (resumed: boolean) => string;
  name?: string;
  /** Startup permission mode. `plan` is the one that must not be resumed into. */
  permissionMode?: "auto" | "plan";
  /** The caller has confirmed parking whatever is loose in the target. */
  stash?: boolean;
}): Promise<HandOff | Record<string, unknown>> {
  const { target, workspaceRef } = opts;
  const term = await terminal();
  let switchTo = opts.switchTo;
  const mode = opts.permissionMode ?? "auto";
  const checkout = checkoutLabel(target.checkout);
  const session = target.session;
  // Only a *borrow* asks about loose files. Working in place on the branch the row
  // is about is the opposite case: those files are probably the work.
  if (switchTo) {
    const gate = stashGate(target, opts.stash === true, opts.name ?? "a hand-off");
    if ("ask" in gate) return gate.ask;
    if (gate.prefix) switchTo = `${gate.prefix} && ${switchTo}`;
  }

  // The prompt travels in a file, not in the command: every driver has a ceiling
  // past which it delivers a truncated line and drops the Enter, leaving the task
  // sitting unrun on the shell's input line, mid-quote. cmux's is 1024 and Orca's
  // is 16384, both measured — so the question is asked of the driver, not assumed.
  const taskPath = await writeHandOffFile(opts.itemId, "task", opts.task(false));
  let command = handOffCommand({ switchTo, permissionMode: mode, taskPath });
  if (!fitsInCommand(command, term)) {
    // Only reachable with an absurdly long branch name, but a fragment must never
    // be typed, so the whole line moves to a script and the terminal runs that.
    const scriptPath = await writeHandOffFile(opts.itemId, "sh", `${command}\n`);
    command = `sh ${shellQuote(scriptPath)}`;
  }

  // Continue in place: same branch, a session sitting at its prompt, and cmux
  // knows which workspace it is. Two independent signals have to agree — this
  // process's own session data, and what is actually on screen.
  //
  // Never for plan mode: a plan wants a clean head, not whatever an existing
  // session has been thinking about.
  if (mode === "auto" && !switchTo && workspaceRef && !sessionIsActive(session)) {
    // One read, two questions. `ensureAutoMode` used to re-read the same screen
    // immediately; asking here also makes "is it already auto" driver-independent
    // code using a driver-independent parser.
    const screen = await term.screen(workspaceRef);
    if (claudeIsWaiting(screen)) {
      // Select first, so the workspace is in front when the text lands in it.
      await term.focus(workspaceRef);
      // Only hand it the task once it will actually run it unattended. If the
      // mode cannot be set, fall through to a session that starts in auto mode.
      const auto =
        permissionModeOf(screen) === "auto" || (await term.ensureAutoMode(workspaceRef)).ok;
      if (auto) {
        const sent = await term.send(workspaceRef, opts.task(true));
        if (sent.ok) {
          recordHandOff(opts.itemId, target.checkout.path);
          return { ok: true, checkout, mode: "resumed", switched: false };
        }
        // Typing failed: fall through and start a session rather than stop here.
      }
    }
  }

  if (sessionIsActive(session)) {
    return {
      ok: false,
      checkout,
      mode: "terminal",
      switched: false,
      error:
        `${checkout} has ${describeSession(session!)} — a second Claude in the same ` +
        `working tree would fight it. Continue in that session instead`,
      command,
    };
  }

  const opened = await term.open({ cwd: target.checkout.path, command, name: opts.name });
  if (opened.ok) {
    recordHandOff(opts.itemId, target.checkout.path);
  }
  return {
    ok: opened.ok,
    error: opened.error,
    checkout,
    mode: "terminal",
    switched: Boolean(switchTo),
    command,
  };
}

/**
 * The PRs a row is about, bottom of the stack first.
 *
 * A plain row carries one number; a stack-grouped row carries none, because it
 * speaks for several — its members are on the chips, which is also what
 * `actionablePrNumbers` reads. Sorted by number, which is the order a stack was
 * created and therefore the order to work it.
 */
function prsOf(item: Attention, payload: Payload): PullRequest[] {
  const numbers = item.pr
    ? [item.pr]
    : (item.links ?? [])
        .map((l) => Number(l.label.replace(/^#/, "")))
        .filter((n) => Number.isInteger(n));

  return numbers
    .map((n) => payload.snapshot.pullRequests.find((p) => p.number === n))
    .filter((p): p is PullRequest => Boolean(p))
    .sort((a, b) => a.number - b.number);
}

/** The repo most of the local clones are of — the working repo, by weight. */
function commonestRepo(payload: Payload): string {
  const counts = new Map<string, number>();
  for (const stream of payload.streams) {
    const repo = stream.checkout.repo;
    if (repo) counts.set(repo, (counts.get(repo) ?? 0) + 1);
  }
  let best = DEFAULT_REPO;
  let most = 0;
  for (const [repo, n] of counts) {
    if (n > most) {
      best = repo;
      most = n;
    }
  }
  return best;
}

/**
 * A checkout safe to borrow: one with nothing to lose. `borrowBlockers` is the
 * rule; this only picks among the ones that pass it.
 */
/**
 * What the snapshot cannot see: a clone handed to Claude seconds ago, whose session
 * is still too young to look busy.
 *
 * One predicate, given to BOTH the picker and the explanation. When only the picker
 * knew about it, the refusal said "nothing is free to borrow — repo-blue: free",
 * which is the kind of self-contradiction that costs an hour.
 */
const justHandedOut = (checkoutPath: string): string | null =>
  recentlyHandedOut(checkoutPath) ? "just handed to Claude — give it a minute" : null;

function freeCheckout(payload: Payload, repo: string): Stream | undefined {
  const candidates = payload.streams.filter(
    (s) => borrowBlockers(s, repo, justHandedOut) === null,
  );
  const onOpenPr = new Set(
    payload.snapshot.pullRequests.filter((p) => p.role === "mine").map((p) => p.branch),
  );

  // Least disruptive first: parked on main, then a branch with no open PR, then
  // anything else that qualifies.
  return (
    candidates.find((s) => s.checkout.branch === "main") ??
    candidates.find((s) => s.checkout.branch && !onOpenPr.has(s.checkout.branch)) ??
    candidates[0]
  );
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

// Start the background watcher. It is inert until `resolveConflicts` is granted
// AND `watch.dryRun` is explicitly false — two separate opt-ins — so starting it
// here costs a probe every ten minutes and nothing else.
startWatcher({ getSnapshot: async (age) => (await getPayload(age)).snapshot });
// The second agent. Inert on the same two independent opt-ins — `replyComments` and
// `comments.dryRun: false` — and paused by its own file, so stopping one never
// silently stops the other.
startCommentAgent({ getSnapshot: async (age) => (await getPayload(age)).snapshot });

process.stdout.write(`Yannick serving http://127.0.0.1:${server.port}\n`);
