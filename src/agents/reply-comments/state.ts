import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_DIR } from "../../config.ts";
import type { CommentCandidate } from "./probe.ts";

/**
 * What the comment agent remembers between ticks.
 *
 * Its own files, not the watcher's. Two agents sharing one state file means one
 * agent's corrupt write is both agents' amnesia, and a `watch.off` that pauses
 * something you did not mean to pause.
 */
export const STATE_PATH = join(CONFIG_DIR, "comments.json");
export const LOG_PATH = join(CONFIG_DIR, "comments.log");
export const KILL_SWITCH_PATH = join(CONFIG_DIR, "comments.off");

export type Outcome =
  | "would-act"
  | "replied"
  | "replied-and-resolved"
  | "escalated"
  | "failed"
  | "skipped";

export interface CommentRecord {
  key: string;
  pr: number;
  path: string | null;
  /**
   * Consecutive ticks that have seen this exact thread state.
   *
   * Same reason the conflict watcher waits: you may be about to answer this yourself.
   * A reviewer's comment is not urgent enough to be worth racing you to your own reply.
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

export interface CommentsFile {
  version: 1;
  records: Record<string, CommentRecord>;
  actions: number[];
  breaker: { openedAt: number; reason: string } | null;
  lastTickAt: number | null;
}

const EMPTY: CommentsFile = {
  version: 1,
  records: {},
  actions: [],
  breaker: null,
  lastTickAt: null,
};

/**
 * One retry, then stop.
 *
 * Shorter than the conflict watcher's three. A restack that fails can succeed later
 * because trunk moved; a thread the agent could not answer will not become answerable
 * by asking the same question again, and every attempt spends a public reply.
 */
const BACKOFF_MS = [0, 45 * 60_000];
export const MAX_ATTEMPTS = BACKOFF_MS.length;
export const MIN_SIGHTINGS = 2;
const RECORD_TTL_MS = 30 * 24 * 60 * 60_000;

export async function loadState(): Promise<CommentsFile> {
  try {
    const parsed = JSON.parse(await readFile(STATE_PATH, "utf8")) as Partial<CommentsFile>;
    if (!parsed || typeof parsed !== "object" || !parsed.records) return { ...EMPTY };
    return {
      version: 1,
      records: parsed.records,
      actions: Array.isArray(parsed.actions) ? parsed.actions : [],
      breaker: parsed.breaker ?? null,
      lastTickAt: typeof parsed.lastTickAt === "number" ? parsed.lastTickAt : null,
    };
  } catch {
    return { ...EMPTY };
  }
}

export async function saveState(state: CommentsFile): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
}

export interface LogLine {
  at: number;
  key: string;
  pr: number;
  path: string | null;
  outcome: Outcome;
  detail: string;
  /** What was posted, verbatim. The only copy that survives if the thread is edited. */
  posted?: string;
  durationMs?: number;
}

/**
 * Append-only, and written whatever else happens.
 *
 * Load-bearing in a way the watcher's log is not: this agent speaks in your name,
 * where colleagues read it. If you ever have to answer "why did I say that", this
 * file is the answer, so it records the posted text and not merely the outcome.
 */
export async function appendLog(line: LogLine): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
  await appendFile(LOG_PATH, `${JSON.stringify(line)}\n`);
}

export async function readLog(limit = 20): Promise<LogLine[]> {
  try {
    const raw = await readFile(LOG_PATH, "utf8");
    return raw
      .split("\n")
      .filter(Boolean)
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

export function killSwitchOn(): boolean {
  return existsSync(KILL_SWITCH_PATH);
}

export function recordSightings(
  state: CommentsFile,
  candidates: CommentCandidate[],
  now: number,
): CommentsFile {
  const records = { ...state.records };
  const live = new Set(candidates.map((c) => c.key));

  for (const c of candidates) {
    const existing = records[c.key];
    records[c.key] = existing
      ? { ...existing, sightings: existing.sightings + 1, lastSeenAt: now }
      : {
          key: c.key,
          pr: c.pr,
          path: c.path,
          sightings: 1,
          firstSeenAt: now,
          lastSeenAt: now,
          attempts: 0,
          lastAttemptAt: null,
          lastOutcome: null,
          nextEligibleAt: 0,
        };
  }

  // A thread that stopped being owed keeps its record and loses its streak — you
  // answered it yourself, which is exactly the race the streak exists to lose.
  for (const [key, record] of Object.entries(records)) {
    if (!live.has(key) && record.sightings > 0 && record.lastSeenAt !== now) {
      records[key] = { ...record, sightings: 0 };
    }
    if (now - record.lastSeenAt > RECORD_TTL_MS) delete records[key];
  }

  return { ...state, records };
}

/** Written before the work runs, so a crash reads as an attempt rather than as nothing. */
export function noteAttempt(state: CommentsFile, key: string, now: number): CommentsFile {
  const record = state.records[key];
  if (!record) return state;
  const attempts = record.attempts + 1;
  return {
    ...state,
    records: {
      ...state.records,
      [key]: { ...record, attempts, lastAttemptAt: now, nextEligibleAt: now + (BACKOFF_MS[attempts] ?? 0) },
    },
    actions: [...state.actions.filter((t) => now - t < 60 * 60_000), now],
  };
}

export function noteOutcome(
  state: CommentsFile,
  key: string,
  outcome: Outcome,
  now: number,
  detail?: { error?: string; sessionId?: string },
): CommentsFile {
  const record = state.records[key];
  if (!record) return state;

  // Two failures across different threads means the model of the world is wrong, and
  // the next thing this agent does is speak in public. Same reasoning as the watcher's
  // breaker, with a lower tolerance because the damage is social rather than a reflog
  // entry away from being undone.
  const otherRecentFailure = Object.values(state.records).some(
    (r) => r.key !== key && r.lastOutcome === "failed",
  );
  const breaker =
    state.breaker ??
    (outcome === "failed" && otherRecentFailure
      ? { openedAt: now, reason: `#${record.pr} failed after another thread already had` }
      : null);

  return {
    ...state,
    breaker,
    records: {
      ...state.records,
      [key]: { ...record, lastOutcome: outcome, lastError: detail?.error, sessionId: detail?.sessionId },
    },
  };
}
