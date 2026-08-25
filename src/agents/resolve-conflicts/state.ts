import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_DIR } from "../../config.ts";
import type { Candidate } from "./decide.ts";

/**
 * What this agent remembers between ticks, and how it writes it down.
 *
 * Split from the decision it feeds so the ladder stays a pure function of values —
 * every rung testable without a disk, which is the property the whole design leans on.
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
  /**
   * When a scan last completed, persisted rather than kept in memory.
   *
   * The in-process value dies with the process, so a fresh `yannick` in a terminal
   * would report "never scanned" about a watcher that is ticking away inside the
   * server — two surfaces disagreeing about the same fact, which is the failure this
   * whole board exists to prevent. The file is the only thing both can see.
   */
  lastTickAt: number | null;
}

const EMPTY: WatchFile = {
  version: 1,
  records: {},
  actions: [],
  breaker: null,
  lastTickAt: null,
};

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
      lastTickAt: typeof parsed.lastTickAt === "number" ? parsed.lastTickAt : null,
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
