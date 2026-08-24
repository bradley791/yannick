import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { autoConflictTask, runAgentAction } from "./actions.ts";
import { fetchTrunk, type ProbeResult, scanStack } from "./collect/conflicts.ts";
import { listWorktrees, parentMap, readGtBranches, type Worktree } from "./collect/gtmeta.ts";
import { CONFIG_DIR, loadConfig, type WatchConfig } from "./config.ts";
import { sessionIsWorking } from "./join.ts";
import { notify } from "./notify.ts";
import { MAX_SNAPSHOT_AGE_MS, type OwnedStack, ownedStacks } from "./own.ts";
import { runOut } from "./sh.ts";
import type { PullRequest, Snapshot } from "./types.ts";

/**
 * The conflict watcher: the one thing here that acts with nobody watching.
 *
 * Everything else yannick does happens in a terminal, in front of you, and can be
 * interrupted by pressing a key. This cannot. So the shape of this file is a long
 * ladder of refusals with a very small amount of action at the bottom, and the
 * ladder is a pure function (`decide`) precisely so every rung can be tested
 * without spawning anything.
 *
 * The rule to keep: **probing always runs, only acting is gated.** A watcher that
 * stopped looking when it was not allowed to act would have nothing to show you,
 * and "I can see this and I am not touching it" is the state you most want visible.
 */
export const STATE_PATH = join(CONFIG_DIR, "watch.json");
export const LOG_PATH = join(CONFIG_DIR, "watch.log");
export const KILL_SWITCH_PATH = join(CONFIG_DIR, "watch.off");

export type Outcome = "would-act" | "resolved" | "failed" | "timeout" | "skipped";

export interface WatchRecord {
  key: string;
  branch: string;
  rootPr: number;
  /**
   * How many consecutive ticks have seen this exact conflict.
   *
   * Load-bearing, and learned from real data: a stack can be conflicted on one tick
   * and clean on the next because you restacked it yourself in between. Acting on a
   * single sighting means racing you for the tree. Two sightings costs one interval
   * and removes the race.
   */
  sightings: number;
  firstSeenAt: number;
  lastSeenAt: number;
  attempts: number;
  lastAttemptAt: number | null;
  lastOutcome: Outcome | null;
  lastError?: string;
  sessionId?: string;
  nextEligibleAt: number;
}

export interface WatchFile {
  version: 1;
  records: Record<string, WatchRecord>;
  /** ms timestamps of actions taken, for the rolling-hour ceiling. */
  actions: number[];
  breaker: { openedAt: number; reason: string } | null;
}

const EMPTY: WatchFile = { version: 1, records: {}, actions: [], breaker: null };

/** Attempt schedule: on confirmation, then +30m, then +2h, then stop. */
const BACKOFF_MS = [0, 30 * 60_000, 2 * 60 * 60_000];
export const MAX_ATTEMPTS = BACKOFF_MS.length;

/**
 * Consecutive sightings of one conflict before it may be acted on.
 *
 * Exported because the UI has to be able to say `seen 1×/2`. A bare "seen 1×" reads
 * as progress when it is in fact the counter at the bottom of the ladder.
 */
export const MIN_SIGHTINGS = 2;
const RECORD_TTL_MS = 14 * 24 * 60 * 60_000;

export async function loadState(): Promise<WatchFile> {
  try {
    const parsed = JSON.parse(await readFile(STATE_PATH, "utf8")) as Partial<WatchFile>;
    if (!parsed || typeof parsed !== "object" || !parsed.records) return { ...EMPTY };
    return {
      version: 1,
      records: parsed.records,
      actions: Array.isArray(parsed.actions) ? parsed.actions : [],
      breaker: parsed.breaker ?? null,
    };
  } catch {
    // Missing or malformed both mean "no memory", never "nothing to remember".
    return { ...EMPTY };
  }
}

export async function saveState(state: WatchFile): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
}

export interface LogLine {
  at: number;
  key: string;
  branch: string;
  rootPr: number;
  outcome: Outcome;
  detail: string;
  durationMs?: number;
  /** Head shas before the attempt, so a bad push is findable in the reflog. */
  before?: Record<string, string>;
}

/**
 * Append-only, and written whatever else happens.
 *
 * The notification is best-effort by nature — it can be dropped by macOS without
 * telling anyone — so it cannot be the record. This is.
 */
export async function appendLog(line: LogLine): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
  await appendFile(LOG_PATH, `${JSON.stringify(line)}\n`);
}

export async function readLog(limit = 20): Promise<LogLine[]> {
  try {
    const raw = await readFile(LOG_PATH, "utf8");
    const lines = raw.split("\n").filter(Boolean);
    return lines
      .slice(-limit)
      .map((l) => {
        try {
          return JSON.parse(l) as LogLine;
        } catch {
          return null;
        }
      })
      .filter((l): l is LogLine => l !== null)
      .reverse();
  } catch {
    return [];
  }
}

export interface Candidate {
  stack: OwnedStack;
  /** The branch whose probe came back conflicted. */
  branch: string;
  conflict: Extract<ProbeResult, { kind: "conflict" }>;
  /**
   * Identity of *this* conflict: branch, its head, and what it would land on.
   *
   * If trunk moves it is a new conflict and earns a fresh attempt; if the agent
   * pushed, this key can never recur.
   */
  key: string;
  headSha: string;
  baseSha: string;
}

export type Decision =
  | { act: false; why: string }
  | { act: true; candidate: Candidate; checkout: string };

export interface DecideInput {
  now: number;
  capability: boolean;
  killSwitch: boolean;
  snapshotAge: number;
  maxSnapshotAgeMs: number;
  health: Snapshot["githubHealth"];
  sessionsWorking: boolean;
  worktrees: Worktree[];
  candidates: Candidate[];
  state: WatchFile;
  config: WatchConfig;
}

/**
 * Which worktree, if any, may be rewritten for this stack.
 *
 * Stricter than `requireClean()` elsewhere, and deliberately: that guards borrowing
 * a checkout, where an untracked file survives a branch switch. Here the operation
 * is `gt sync`/`gt restack`, which rewrites history and can delete branches, and
 * every worktree of the repo shares one object store — so a dirty tree *somewhere
 * else* is still work this can destroy.
 *
 * Returns null rather than picking a fallback. There is no safe fallback: borrowing
 * an unrelated checkout means abandoning whatever branch it was on, and a member
 * branch checked out in a second worktree is something git will refuse anyway.
 */
export function pickCheckout(
  members: PullRequest[],
  worktrees: Worktree[],
): { checkout: string } | { why: string } {
  const branches = new Set(members.map((m) => m.branch));
  const holding = worktrees.filter((w) => w.branch && branches.has(w.branch));

  if (!holding.length) return { why: "no worktree has this stack checked out" };
  if (holding.length > 1) {
    return { why: `stack is spread across ${holding.length} worktrees` };
  }

  const target = holding[0] as Worktree;
  if (target.dirtyTracked || target.untracked) {
    return { why: `${target.branch} has uncommitted work` };
  }

  const dirtyElsewhere = worktrees.filter((w) => w.path !== target.path && w.dirtyTracked > 0);
  if (dirtyElsewhere.length) {
    return {
      why: `${dirtyElsewhere.length} other worktree(s) have uncommitted work — a restack here can reach them`,
    };
  }

  return { checkout: target.path };
}

/**
 * The whole gate ladder, as a value.
 *
 * Order matters only for which reason you are shown; every rung is a hard refusal.
 */
export function decide(input: DecideInput): Decision {
  const { now, state, config } = input;

  if (!input.capability) return { act: false, why: "resolveConflicts capability not granted" };
  if (input.killSwitch) return { act: false, why: "paused (watch.off)" };
  if (state.breaker) return { act: false, why: `breaker open: ${state.breaker.reason}` };
  if (input.snapshotAge > input.maxSnapshotAgeMs) return { act: false, why: "snapshot is stale" };
  if (input.health !== "ok") return { act: false, why: `GitHub data is ${input.health}` };
  if (input.sessionsWorking) return { act: false, why: "a session is mid-turn" };

  const recentActions = state.actions.filter((t) => now - t < 60 * 60_000);
  if (recentActions.length >= config.maxActionsPerHour) {
    return { act: false, why: `already acted ${recentActions.length} times this hour` };
  }

  if (!input.candidates.length) return { act: false, why: "nothing conflicting" };

  const reasons: string[] = [];
  for (const candidate of input.candidates) {
    const record = state.records[candidate.key];

    // Two sightings before acting. One sighting can be a conflict you are already
    // mid-way through fixing yourself.
    if (!record || record.sightings < MIN_SIGHTINGS) {
      reasons.push(`${candidate.branch}: seen once, waiting for confirmation`);
      continue;
    }
    if (record.attempts >= MAX_ATTEMPTS) {
      reasons.push(`${candidate.branch}: gave up after ${record.attempts} attempts`);
      continue;
    }
    if (record.nextEligibleAt > now) {
      reasons.push(`${candidate.branch}: backing off`);
      continue;
    }

    const picked = pickCheckout(candidate.stack.members, input.worktrees);
    if ("why" in picked) {
      reasons.push(`${candidate.branch}: ${picked.why}`);
      continue;
    }

    return { act: true, candidate, checkout: picked.checkout };
  }

  return { act: false, why: reasons.join("; ") || "nothing actionable" };
}

/** Fold this tick's sightings into the record set, so `decide` can require two. */
export function recordSightings(
  state: WatchFile,
  candidates: Candidate[],
  now: number,
): WatchFile {
  const records = { ...state.records };
  const live = new Set(candidates.map((c) => c.key));

  for (const candidate of candidates) {
    const existing = records[candidate.key];
    records[candidate.key] = existing
      ? { ...existing, sightings: existing.sightings + 1, lastSeenAt: now }
      : {
          key: candidate.key,
          branch: candidate.branch,
          rootPr: candidate.stack.root.number,
          sightings: 1,
          firstSeenAt: now,
          lastSeenAt: now,
          attempts: 0,
          lastAttemptAt: null,
          lastOutcome: null,
          nextEligibleAt: 0,
        };
  }

  // A conflict that has gone away resets its streak rather than vanishing: the
  // record is the memory of what happened, and rule 4 says nothing hides work.
  for (const [key, record] of Object.entries(records)) {
    if (!live.has(key) && record.sightings > 0 && record.lastSeenAt !== now) {
      records[key] = { ...record, sightings: 0 };
    }
    if (now - record.lastSeenAt > RECORD_TTL_MS) delete records[key];
  }

  return { ...state, records };
}

/** Record an attempt *before* it runs, so a crash reads as an attempt, not as nothing. */
export function noteAttempt(state: WatchFile, key: string, now: number): WatchFile {
  const record = state.records[key];
  if (!record) return state;
  const attempts = record.attempts + 1;
  return {
    ...state,
    records: {
      ...state.records,
      [key]: {
        ...record,
        attempts,
        lastAttemptAt: now,
        nextEligibleAt: now + (BACKOFF_MS[attempts] ?? 0),
      },
    },
    actions: [...state.actions.filter((t) => now - t < 60 * 60_000), now],
  };
}

export function noteOutcome(
  state: WatchFile,
  key: string,
  outcome: Outcome,
  now: number,
  detail?: { error?: string; sessionId?: string },
): WatchFile {
  const record = state.records[key];
  if (!record) return state;

  // Two consecutive failures across different keys, or any timeout, means the world
  // is not what our model of it says. The next force-push is the one that hurts.
  const failed = outcome === "failed" || outcome === "timeout";
  const otherRecentFailure = Object.values(state.records).some(
    (r) => r.key !== key && (r.lastOutcome === "failed" || r.lastOutcome === "timeout"),
  );
  const breaker =
    state.breaker ??
    (outcome === "timeout"
      ? { openedAt: now, reason: `${record.branch} timed out; a rebase may be in progress` }
      : failed && otherRecentFailure
        ? { openedAt: now, reason: `${record.branch} failed after another stack already had` }
        : null);

  return {
    ...state,
    breaker,
    records: {
      ...state.records,
      [key]: {
        ...record,
        lastOutcome: outcome,
        lastError: detail?.error,
        sessionId: detail?.sessionId,
      },
    },
  };
}

export function killSwitchOn(): boolean {
  return existsSync(KILL_SWITCH_PATH);
}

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

/** Guards against a second tick starting while one is still going. Global by design. */
let running = false;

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

    state = recordSightings(state, candidates, at);
    await saveState(state);

    const decision = decide({
      now: at,
      capability: config.capabilities.resolveConflicts,
      killSwitch: paused,
      snapshotAge: at - snapshot.collectedAt,
      maxSnapshotAgeMs: MAX_SNAPSHOT_AGE_MS,
      health: snapshot.githubHealth,
      sessionsWorking: snapshot.sessions.some((s) => sessionIsWorking(s)),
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
          detail: `would resolve in ${decision.checkout}: ${decision.candidate.conflict.paths.join(", ")}`,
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
  const before: Record<string, string> = {};
  for (const member of candidate.stack.members) {
    const sha = await runOut(["git", "-C", cwd, "rev-parse", member.branch]);
    if (sha) before[member.branch] = sha;
  }

  // Written before the agent starts. A crash must read as an attempt that never
  // reported — which opens the breaker — rather than as nothing having happened.
  let next = noteAttempt(state, candidate.key, at);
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
  });

  const started = Date.now();
  const result = await runAgentAction(checkout, task, { name: `orch:conflict/${candidate.branch}` });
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
  const detailText = verdict && !verdict.ok ? `${result.detail} — but ${verdict.why}` : result.detail;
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

  status = { ...status, working: null, breaker: next.breaker, detail: `${outcome} ${candidate.branch}` };
  return status;
}

/**
 * Start the loop. Called only from the server, never at module scope, so `bun test`
 * can import everything here without a timer starting behind it.
 *
 * The first tick waits two minutes: restarting the server in the middle of your own
 * work should not immediately dispatch an agent into the tree you are sitting in.
 */
export function startWatcher(deps: TickDeps): void {
  const first = setTimeout(() => {
    void tick(deps);
  }, 2 * 60_000);
  first.unref?.();

  void loadConfig().then((config) => {
    const timer = setInterval(() => {
      void tick(deps);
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
