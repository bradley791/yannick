import { existsSync } from "node:fs";
import { join } from "node:path";
import { runAgentAction } from "../../actions.ts";
import { listWorktrees, parentMap, readGtBranches } from "../../collect/gtmeta.ts";
import { loadConfig } from "../../config.ts";
import { sessionIsWorking } from "../../join.ts";
import { notify } from "../../notify.ts";
import { MAX_SNAPSHOT_AGE_MS, ownedStacks } from "../../own.ts";
import { runOut } from "../../sh.ts";
import type { Snapshot } from "../../types.ts";
import { type Candidate, type Decision, decide } from "./decide.ts";
import { fetchTrunk, scanStack } from "./probe.ts";
import {
  MIN_SIGHTINGS,
  type Outcome,
  type WatchFile,
  appendLog,
  killSwitchOn,
  loadState,
  noteAttempt,
  noteOutcome,
  recordSightings,
  saveState,
} from "./state.ts";
import { CONFLICT_TOOLS, autoConflictTask } from "./task.ts";
import { addResolverWorktree, removeResolverWorktree } from "./worktree.ts";

/**
 * The conflict watcher: the one thing here that acts with nobody watching.
 *
 * Everything else yannick does happens in a terminal, in front of you, and can be
 * interrupted by pressing a key. This cannot. So the shape of this agent is a long
 * ladder of refusals (`decide.ts`) with a very small amount of action at the bottom.
 *
 * The rule to keep: **probing always runs, only acting is gated.** A watcher that
 * stopped looking when it was not allowed to act would have nothing to show you,
 * and "I can see this and I am not touching it" is the state you most want visible.
 */
// --- the tick ------------------------------------------------------------


/** What the panel and the CLI render. Also what a tick returns, for tests. */
export interface WatchStatus {
  /** Non-null while an agent is actually running. */
  working: { branch: string; rootPr: number; rootUrl: string | null; since: number } | null;
  lastTickAt: number | null;
  nextTickAt: number | null;
  enabled: boolean;
  dryRun: boolean;
  paused: boolean;
  breaker: WatchFile["breaker"];
  /** One line saying why nothing is happening, when nothing is. */
  detail: string;
  candidates: {
    branch: string;
    rootPr: number;
    /**
     * Where to read the stack this conflict is in.
     *
     * Carried through rather than rebuilt in the UI: the number alone made the
     * one panel that reports work you cannot see the one panel you could not
     * click through from. Graphite, like every other PR link here, because that is
     * where a stack is legible.
     */
    rootUrl: string | null;
    paths: string[];
    sightings: number;
    /** What `sightings` has to reach. Sent so the UI never has to hardcode it. */
    threshold: number;
    /**
     * How many previous identities this same conflict has had.
     *
     * The record key is `branch@head+base`, so a moving trunk mints a new key and
     * restarts the count. On a busy repo that can happen faster than the scan
     * interval, and the effect is a counter that looks like it is progressing while
     * never reaching the threshold. Without this the UI could only show the current
     * count, which is the one number that does not explain the behaviour.
     */
    resets: number;
    attempts: number;
    lastOutcome: Outcome | null;
  }[];
}

let status: WatchStatus = {
  working: null,
  lastTickAt: null,
  nextTickAt: null,
  enabled: false,
  dryRun: true,
  paused: false,
  breaker: null,
  detail: "not started",
  candidates: [],
};

export function watchStatus(): WatchStatus {
  return status;
}

/**
 * The status as the *world* is, not merely as the last tick left it.
 *
 * Before the first tick there is nothing to report, and the initial value carries the
 * safe defaults — `enabled: false, dryRun: true`. Rendered raw, that is the panel
 * saying "off · capability not granted" for the two minutes after every restart, of a
 * watcher that is granted and live. Rule 4 cuts both ways: an off watcher must look
 * off, and a live one must not look off.
 *
 * The CLI always overlaid these three from config and the server never did, which is
 * the kind of divergence that makes two surfaces disagree about the same fact. One
 * function now, used by both.
 */
export async function currentWatchStatus(): Promise<WatchStatus> {
  const [config, saved] = await Promise.all([loadConfig(), loadState()]);
  return {
    ...status,
    enabled: config.capabilities.resolveConflicts,
    dryRun: config.watch.dryRun,
    paused: killSwitchOn(),
    // This process may not be the one that ticked — a CLI invocation never is, and
    // the server has not yet during its settle window. The file outlives both.
    lastTickAt: status.lastTickAt ?? saved.lastTickAt,
    // `detail` and `candidates` are only ever this process's. Rendering "not started"
    // beside a real scan time reads as a watcher that is not running, which is the
    // one thing this panel must never say about a watcher that is. Say whose view
    // this is instead, and how to get a live one.
    // `startedAt` is the test, not `lastTickAt`: the server owns the loop from the
    // moment `startWatcher` runs, and during its first five seconds it has a null
    // tick too. Keyed on the tick alone, the server spent that window telling you the
    // loop was somewhere else — about itself.
    detail:
      startedAt === null && saved.lastTickAt !== null
        ? "the loop is running elsewhere — `yannick watch --once` to scan from here"
        : status.detail,
  };
}

/** Guards against a second tick starting while one is still going. Global by design. */
let running = false;

/** When `startWatcher` ran. Null for a one-shot tick, which has nothing to settle from. */
let startedAt: number | null = null;

export interface TickDeps {
  /** Injected rather than imported, so this file never depends on the server. */
  getSnapshot: (maxAgeMs: number) => Promise<Snapshot>;
  now?: () => number;
}

/**
 * One pass: probe everything, then act on at most one stack.
 *
 * At most one, deliberately. Three conflicting stacks is three separate rewrites of
 * history, and doing them in one pass means the third starts from a world the first
 * two changed. Fixing one and picking the rest up next tick costs ten minutes and
 * keeps the blast radius to a single stack.
 */
export async function tick(deps: TickDeps): Promise<WatchStatus> {
  const now = deps.now ?? Date.now;
  if (running) return status;
  running = true;

  try {
    const config = await loadConfig();
    const paused = killSwitchOn();
    let state = await loadState();

    const snapshot = await deps.getSnapshot(60_000);
    const at = now();

    const base: WatchStatus = {
      working: null,
      lastTickAt: at,
      nextTickAt: at + config.watch.intervalMs,
      enabled: config.capabilities.resolveConflicts,
      dryRun: config.watch.dryRun,
      paused,
      breaker: state.breaker,
      detail: "",
      candidates: [],
    };

    // One repo, one checkout. Every owned stack is probed inside this single tree,
    // so a branch from any other repo cannot resolve here and is silently skipped —
    // which is why the scope is stated rather than inferred. Without
    // `watch.repo` this is whichever checkout sorts first, and registering a repo
    // whose directory sorts earlier would move the watcher onto it without a word.
    const scoped = config.watch.repo
      ? snapshot.checkouts.filter((c) => c.repo === config.watch.repo && c.branch)
      : snapshot.checkouts.filter((c) => c.repo && c.branch);
    const cwd = scoped[0]?.path;
    if (!cwd) {
      await saveState({ ...state, lastTickAt: at });
      status = {
        ...base,
        detail: config.watch.repo
          ? `no checkout of ${config.watch.repo} to inspect`
          : "no checkout to inspect",
      };
      return status;
    }

    const gtBranches = await readGtBranches(cwd);
    const meta = new Map(gtBranches.map((b) => [b.branch, b]));
    const { owned: allOwned } = ownedStacks(snapshot, at, parentMap(gtBranches));
    // Belt and braces alongside the cwd scope above. A stack from another repo would
    // mostly fail to resolve in this tree and be skipped, but "mostly" turns on
    // branch names being unique across repos, and `main` is not. Drop them by repo
    // instead of relying on a name collision never happening.
    const owned = config.watch.repo
      ? allOwned.filter((s) => s.root.repo === config.watch.repo)
      : allOwned;

    await fetchTrunk(cwd);

    const candidates: Candidate[] = [];
    for (const stack of owned) {
      const branches = stack.members.map((m) => m.branch);
      const probes = await scanStack(cwd, branches, meta);
      for (const [branch, result] of probes) {
        if (result.kind !== "conflict") continue;
        const headSha = await runOut(["git", "-C", cwd, "rev-parse", branch]);
        const parent = meta.get(branch)?.parent;
        const baseSha = await runOut([
          "git",
          "-C",
          cwd,
          "rev-parse",
          !parent || parent === "main" ? "origin/main" : parent,
        ]);
        if (!headSha || !baseSha) continue;
        candidates.push({
          stack,
          branch,
          conflict: result,
          key: `${branch}@${headSha}+${baseSha}`,
          headSha,
          baseSha,
        });
      }
    }

    state = { ...recordSightings(state, candidates, at), lastTickAt: at };
    await saveState(state);

    const decision = decide({
      now: at,
      capability: config.capabilities.resolveConflicts,
      killSwitch: paused,
      snapshotAge: at - snapshot.collectedAt,
      maxSnapshotAgeMs: MAX_SNAPSHOT_AGE_MS,
      health: snapshot.githubHealth,
      sessionsWorking: snapshot.sessions.some((s) => sessionIsWorking(s)),
      sinceStart: startedAt === null ? Number.POSITIVE_INFINITY : at - startedAt,
      worktrees: await listWorktrees(cwd),
      candidates,
      state,
      config: config.watch,
    });

    status = {
      ...base,
      breaker: state.breaker,
      detail: decision.act ? "acting" : decision.why,
      candidates: candidates.map((c) => ({
        branch: c.branch,
        rootPr: c.stack.root.number,
        rootUrl: c.stack.root.graphiteUrl || c.stack.root.url || null,
        paths: c.conflict.paths,
        sightings: state.records[c.key]?.sightings ?? 0,
        threshold: MIN_SIGHTINGS,
        // Other keys for this same branch: every one is a restart of the count.
        resets: Object.values(state.records).filter(
          (r) => r.branch === c.branch && r.key !== c.key,
        ).length,
        attempts: state.records[c.key]?.attempts ?? 0,
        lastOutcome: state.records[c.key]?.lastOutcome ?? null,
      })),
    };

    if (!decision.act) return status;

    // Dry run stops exactly here: everything above has happened for real, so the
    // log line is evidence about the decision, not about a hypothetical one.
    if (config.watch.dryRun) {
      // Once per conflict, not once per tick. A conflict that sits there for a week
      // would otherwise write a thousand identical lines and bury the handful that
      // say something — and the history panel is the reason this log exists.
      const already = state.records[decision.candidate.key]?.lastOutcome === "would-act";
      if (!already) {
        await appendLog({
          at,
          key: decision.candidate.key,
          branch: decision.candidate.branch,
          rootPr: decision.candidate.stack.root.number,
          outcome: "would-act",
          detail:
            `would resolve in ${decision.checkout}` +
            `${decision.create ? " (a worktree it would create)" : ""}` +
            `: ${decision.candidate.conflict.paths.join(", ")}`,
        });
        await saveState(noteOutcome(state, decision.candidate.key, "would-act", at));
      }
      status = { ...status, detail: `dry run — would resolve ${decision.candidate.branch}` };
      return status;
    }

    return await act(decision, state, at, cwd);
  } finally {
    running = false;
  }
}

async function act(
  decision: Extract<Decision, { act: true }>,
  state: WatchFile,
  at: number,
  cwd: string,
): Promise<WatchStatus> {
  const { candidate, checkout } = decision;

  // The tree comes first, and a failure to get one must NOT burn one of the three
  // attempts: nothing was attempted, and the cause is a broken resolver directory
  // rather than a conflict that resists resolution. Logged once per conflict for the
  // same reason the dry-run line is — a directory that cannot be made would otherwise
  // write one line a tick and bury the history this log exists for.
  if (decision.create) {
    const made = await addResolverWorktree(cwd, candidate.branch);
    if (!made.ok) {
      if (state.records[candidate.key]?.lastOutcome !== "skipped") {
        await appendLog({
          at,
          key: candidate.key,
          branch: candidate.branch,
          rootPr: candidate.stack.root.number,
          outcome: "skipped",
          detail: made.detail,
        });
        await saveState(noteOutcome(state, candidate.key, "skipped", at, { error: made.detail }));
      }
      status = { ...status, working: null, detail: made.detail };
      return status;
    }
  }

  let next = state;
  try {
    const before: Record<string, string> = {};
    for (const member of candidate.stack.members) {
      const sha = await runOut(["git", "-C", cwd, "rev-parse", member.branch]);
      if (sha) before[member.branch] = sha;
    }

    // Written before the agent starts. A crash must read as an attempt that never
    // reported — which opens the breaker — rather than as nothing having happened.
    next = noteAttempt(state, candidate.key, at);
    await saveState(next);

    status = {
      ...status,
      working: {
        branch: candidate.branch,
        rootPr: candidate.stack.root.number,
        rootUrl: candidate.stack.root.graphiteUrl || candidate.stack.root.url || null,
        since: at,
      },
      detail: `resolving ${candidate.branch}`,
    };

    const task = autoConflictTask({
      pr: candidate.stack.root.number,
      branch: candidate.branch,
      base: candidate.stack.root.base,
      paths: candidate.conflict.paths,
      fresh: decision.create,
    });

    const started = Date.now();
    const result = await runAgentAction(checkout, task, {
      capability: "resolveConflicts",
      allowedTools: CONFLICT_TOOLS,
      name: `orch:conflict/${candidate.branch}`,
    });
    const durationMs = Date.now() - started;

    // Do not take the agent's word for it. This is the cheapest check in the whole
    // design and the one that catches the worst failure short of a bad merge: an
    // agent that reports success over a tree that is still conflicted, still dirty,
    // or still mid-rebase.
    const verdict = result.ok && !result.timedOut ? await verify(cwd, checkout, candidate) : null;

    const outcome: Outcome = result.timedOut
      ? "timeout"
      : result.ok && verdict?.ok
        ? "resolved"
        : "failed";
    let detailText = verdict && !verdict.ok ? `${result.detail} — but ${verdict.why}` : result.detail;

    // Clean up only what we made, and only when the world was verified good. Everything
    // `verify()` refuses on is a state you need to be able to look at, so a failed run
    // keeps its tree and the log says where it is — an unattended agent that tidies away
    // its own wreckage leaves you nothing to debug.
    if (decision.create) {
      if (outcome === "resolved") {
        const gone = await removeResolverWorktree(cwd, checkout);
        if (!gone.ok) detailText = `${detailText} — ${gone.detail}`;
      } else {
        detailText = `${detailText} — left ${checkout} for inspection`;
      }
    }

    next = noteOutcome(next, candidate.key, outcome, Date.now(), {
      error: outcome === "resolved" ? undefined : detailText,
      sessionId: result.sessionId,
    });
    await saveState(next);

    await appendLog({
      at,
      key: candidate.key,
      branch: candidate.branch,
      rootPr: candidate.stack.root.number,
      outcome,
      detail: detailText,
      durationMs,
      before,
    });

    await notify({
      title: outcome === "resolved" ? "Conflict resolved" : "Conflict resolution failed",
      body: `${candidate.branch} (#${candidate.stack.root.number}): ${detailText.slice(0, 120)}`,
      url: candidate.stack.root.graphiteUrl,
    });
    status = {
      ...status,
      working: null,
      breaker: next.breaker,
      detail: `${outcome} ${candidate.branch}`,
    };
    return status;
  } catch (err) {
    // Every refusal `act` knows about returns a status, so an exception here is the
    // unknown kind. `noteAttempt` has already been written, and without a line the
    // only trace next tick is the resolver directory refusing to be recreated — which
    // reports the symptom a tick later and never the cause. The tree is kept for the
    // same reason a verified failure keeps its tree.
    const why = err instanceof Error ? err.message : String(err);
    const detail = decision.create ? `${why} — left ${checkout} for inspection` : why;
    await saveState(noteOutcome(next, candidate.key, "failed", Date.now(), { error: detail }));
    await appendLog({
      at,
      key: candidate.key,
      branch: candidate.branch,
      rootPr: candidate.stack.root.number,
      outcome: "failed",
      detail,
    });
    status = { ...status, working: null, detail: `failed ${candidate.branch}` };
    return status;
  }
}

/**
 * Start the loop. Called only from the server, never at module scope, so `bun test`
 * can import everything here without a timer starting behind it.
 *
 * The first scan runs almost at once — five seconds, just enough for the HTTP server
 * to finish coming up. It used to wait two minutes, which protected the right thing
 * for the wrong reason: the hazard is *acting* into a tree you are sitting in, not
 * looking at it. Delaying the whole tick meant the panel said "not started" for two
 * minutes after every restart, and a board whose purpose is showing in-flight work
 * showing nothing is a worse failure than the one it was avoiding. The protection now
 * lives in `decide` as `watch.settleMs`, where it gates acting alone and reports
 * itself by name.
 */
export function startWatcher(deps: TickDeps): void {
  startedAt = Date.now();
  // `tick` resolves for every refusal it knows about, so a rejection here is the
  // unknown kind — a collector that threw where it promised not to. Swallowing it
  // would leave the panel reporting "not started", or the last good scan, for as long
  // as the server runs. Rule 4 again: a watcher that is not scanning has to LOOK like
  // it is not scanning. `tick`'s own `finally` has already released `running`.
  const safeTick = async () => {
    try {
      await tick(deps);
    } catch (err) {
      status = {
        ...status,
        working: null,
        detail: `last scan failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  };

  const first = setTimeout(() => {
    void safeTick();
  }, 5_000);
  first.unref?.();

  void loadConfig().then((config) => {
    const timer = setInterval(() => {
      void safeTick();
    }, config.watch.intervalMs);
    timer.unref?.();
  });
}

/**
 * Check the world rather than the report.
 *
 * A run that says "done" can still leave a conflict unresolved, a tree half-staged,
 * or — worst, because it is invisible — a rebase in progress that the next `gt`
 * command will trip over. All three are cheap to detect and expensive to discover
 * later, so they are detected here before anything is recorded as resolved.
 */
async function verify(
  cwd: string,
  checkout: string,
  candidate: Candidate,
): Promise<{ ok: true } | { ok: false; why: string }> {
  const gitDir = await runOut(["git", "-C", checkout, "rev-parse", "--absolute-git-dir"]);
  if (gitDir && (existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "REBASE_HEAD")))) {
    return { ok: false, why: `a rebase is still in progress in ${checkout}` };
  }

  const dirty = await runOut(["git", "-C", checkout, "status", "--porcelain"]);
  if (dirty === null) return { ok: false, why: "could not read the tree afterwards" };
  if (dirty.trim()) return { ok: false, why: "the tree still has uncommitted changes" };

  const gtBranches = await readGtBranches(cwd);
  const meta = new Map(gtBranches.map((b) => [b.branch, b]));
  const probes = await scanStack(
    cwd,
    candidate.stack.members.map((m) => m.branch),
    meta,
  );
  const stillConflicted = [...probes.entries()].filter(([, r]) => r.kind === "conflict");
  if (stillConflicted.length) {
    return { ok: false, why: `${stillConflicted[0]?.[0]} is still conflicted` };
  }

  return { ok: true };
}
