import { replyToThread, resolveThread, runAgentAction } from "../../actions.ts";
import { loadConfig } from "../../config.ts";
import { sessionIsWorking } from "../../join.ts";
import { notify } from "../../notify.ts";
import { MAX_SNAPSHOT_AGE_MS } from "../../own.ts";
import { scrubOutbound } from "../../scrub.ts";
import type { Snapshot } from "../../types.ts";
import { type Decision, decide } from "./decide.ts";
import { sendEscalation } from "./escalate.ts";
import { type CommentCandidate, findOwedThreads, type Skipped } from "./probe.ts";
import {
  appendLog,
  type CommentsFile,
  killSwitchOn,
  loadState,
  MIN_SIGHTINGS,
  noteAttempt,
  noteOutcome,
  type Outcome,
  recordSightings,
  saveState,
} from "./state.ts";
import { COMMENT_SCHEMA, COMMENT_TOOLS, commentThreadTask, type CommentVerdict } from "./task.ts";

/**
 * The comment agent: reads review threads owed by you, answers the ones it can, and
 * hands the rest to a person.
 *
 * It is the second thing here that acts unattended, and the first that **speaks in
 * public under your name**. The conflict watcher's worst day is a bad force-push,
 * which the reflog undoes. This one's worst day is a confidently wrong answer to a
 * colleague, which nothing undoes. Everything below is shaped by that difference:
 * read-only tools, the orchestrator does the posting, resolve is a separate grant,
 * and every rung of the ladder prefers handing the thread back over answering it.
 */
export interface CommentsStatus {
  working: { pr: number; prUrl: string; path: string | null; since: number } | null;
  lastTickAt: number | null;
  nextTickAt: number | null;
  enabled: boolean;
  dryRun: boolean;
  paused: boolean;
  escalateTo: string | null;
  breaker: CommentsFile["breaker"];
  detail: string;
  candidates: {
    pr: number;
    prUrl: string;
    path: string | null;
    reviewer: string | null;
    sightings: number;
    threshold: number;
    attempts: number;
    lastOutcome: Outcome | null;
  }[];
  /** Threads it can see and will not touch. The half that would otherwise be invisible. */
  skipped: Skipped[];
}

let status: CommentsStatus = {
  working: null,
  lastTickAt: null,
  nextTickAt: null,
  enabled: false,
  dryRun: true,
  paused: false,
  escalateTo: null,
  breaker: null,
  detail: "not started",
  candidates: [],
  skipped: [],
};

export function commentsStatus(): CommentsStatus {
  return status;
}

export async function currentCommentsStatus(): Promise<CommentsStatus> {
  const [config, saved] = await Promise.all([loadConfig(), loadState()]);
  return {
    ...status,
    enabled: config.capabilities.replyComments,
    dryRun: config.comments.dryRun,
    paused: killSwitchOn(),
    escalateTo: config.comments.escalateTo,
    lastTickAt: status.lastTickAt ?? saved.lastTickAt,
    detail:
      startedAt === null && saved.lastTickAt !== null
        ? "the loop is running elsewhere"
        : status.detail,
  };
}

let running = false;
let startedAt: number | null = null;

export interface TickDeps {
  getSnapshot: (maxAgeMs: number) => Promise<Snapshot>;
  now?: () => number;
}

/**
 * One pass: find owed threads, then answer at most one.
 *
 * At most one, for the same reason the conflict watcher acts on one stack: three
 * replies posted from one snapshot is three chances to be wrong before anybody has
 * seen the first.
 */
export async function tick(deps: TickDeps): Promise<CommentsStatus> {
  const now = deps.now ?? Date.now;
  if (running) return status;
  running = true;

  try {
    const config = await loadConfig();
    const paused = killSwitchOn();
    let state = await loadState();
    const snapshot = await deps.getSnapshot(60_000);
    const at = now();

    const base: CommentsStatus = {
      working: null,
      lastTickAt: at,
      nextTickAt: at + config.comments.intervalMs,
      enabled: config.capabilities.replyComments,
      dryRun: config.comments.dryRun,
      paused,
      escalateTo: config.comments.escalateTo,
      breaker: state.breaker,
      detail: "",
      candidates: [],
      skipped: [],
    };

    const { candidates, skipped } = findOwedThreads(snapshot, config.comments.audience);
    state = { ...recordSightings(state, candidates, at), lastTickAt: at };
    await saveState(state);

    const decision = decide({
      now: at,
      capability: config.capabilities.replyComments,
      killSwitch: paused,
      snapshotAge: at - snapshot.collectedAt,
      maxSnapshotAgeMs: MAX_SNAPSHOT_AGE_MS,
      health: snapshot.githubHealth,
      sessionsWorking: snapshot.sessions.some((s) => sessionIsWorking(s)),
      sinceStart: startedAt === null ? Number.POSITIVE_INFINITY : at - startedAt,
      candidates,
      state,
      config: config.comments,
    });

    status = {
      ...base,
      breaker: state.breaker,
      detail: decision.act ? "answering" : decision.why,
      skipped,
      candidates: candidates.map((c) => ({
        pr: c.pr,
        prUrl: c.prUrl,
        path: c.path,
        reviewer: c.lastCommentBy,
        sightings: state.records[c.key]?.sightings ?? 0,
        threshold: MIN_SIGHTINGS,
        attempts: state.records[c.key]?.attempts ?? 0,
        lastOutcome: state.records[c.key]?.lastOutcome ?? null,
      })),
    };

    if (!decision.act) return status;

    if (config.comments.dryRun) {
      // Once per thread state, not once per tick — the log is the history, and a
      // thread nobody answers for a week would otherwise bury it.
      const already = state.records[decision.candidate.key]?.lastOutcome === "would-act";
      if (!already) {
        await appendLog({
          at,
          key: decision.candidate.key,
          pr: decision.candidate.pr,
          path: decision.candidate.path,
          outcome: "would-act",
          detail: `would read and answer or escalate this thread`,
        });
        await saveState(noteOutcome(state, decision.candidate.key, "would-act", at));
      }
      status = { ...status, detail: `dry run — would answer #${decision.candidate.pr}` };
      return status;
    }

    return await act(decision, state, at, snapshot, config.comments.escalateTo);
  } finally {
    running = false;
  }
}

async function act(
  decision: Extract<Decision, { act: true }>,
  state: CommentsFile,
  at: number,
  snapshot: Snapshot,
  escalateTo: string | null,
): Promise<CommentsStatus> {
  const c = decision.candidate;

  // Read-only work needs a tree to read, but not *this* PR's tree: the diff comes from
  // `gh pr diff`, so any current checkout of the repo will do. The canonical one is
  // preferred because it tracks trunk — the same lesson the spore collector learned
  // when it asked a worktree parked on a three-week-old branch.
  const inRepo = snapshot.checkouts.filter((k) => k.repo && k.branch);
  const cwd = (inRepo.find((k) => k.orca?.isMain) ?? inRepo[0])?.path;
  if (!cwd) {
    status = { ...status, detail: "no checkout to read the code in" };
    return status;
  }

  let next = noteAttempt(state, c.key, at);
  await saveState(next);
  status = {
    ...status,
    working: { pr: c.pr, prUrl: c.prUrl, path: c.path, since: at },
    detail: `reading #${c.pr}`,
  };

  const started = Date.now();
  let outcome: Outcome = "failed";
  let detail = "";
  let posted: string | undefined;

  try {
    const result = await runAgentAction(
      cwd,
      commentThreadTask({
        pr: c.pr,
        prTitle: c.prTitle,
        path: c.path,
        line: c.line,
        comments: c.comments,
        escalateTo,
        fromReviewBot: c.commenter === "review-bot",
      }),
      {
        capability: "replyComments",
        allowedTools: COMMENT_TOOLS,
        jsonSchema: COMMENT_SCHEMA,
        name: `orch:comment/${c.pr}`,
        timeoutMs: 15 * 60_000,
        maxBudgetUsd: 3,
        maxTurns: 40,
      },
    );

    const verdict = readVerdict(result.structured);
    if (!verdict) {
      // No usable verdict is not "no answer needed". Hand it back.
      ({ outcome, detail } = await escalateThread(c, escalateTo, "the agent returned no usable verdict"));
    } else if (verdict.verdict === "escalate" || !verdict.reply?.trim()) {
      ({ outcome, detail } = await escalateThread(c, escalateTo, verdict.reason));
    } else {
      ({ outcome, detail, posted } = await postAnswer(c, verdict));
    }

    next = noteOutcome(next, c.key, outcome, Date.now(), {
      error: outcome === "failed" ? detail : undefined,
      sessionId: result.sessionId,
    });
  } catch (err) {
    detail = err instanceof Error ? err.message : String(err);
    outcome = "failed";
    next = noteOutcome(next, c.key, outcome, Date.now(), { error: detail });
  }

  await saveState(next);
  await appendLog({
    at,
    key: c.key,
    pr: c.pr,
    path: c.path,
    outcome,
    detail,
    posted,
    durationMs: Date.now() - started,
  });
  await notify({
    title: outcome === "escalated" ? "Review thread needs you" : `Review thread ${outcome}`,
    body: `#${c.pr} ${c.path ?? ""}: ${detail.slice(0, 120)}`,
    url: c.prUrl,
  });

  status = { ...status, working: null, breaker: next.breaker, detail: `${outcome} #${c.pr}` };
  return status;
}

/**
 * Post the answer, and only then consider resolving.
 *
 * Order matters: a resolve that lands without its reply is a thread silently closed
 * with nothing said, which is the single worst thing this agent could do. Resolving
 * is also allowed to fail without failing the reply — the answer is out, the reviewer
 * can see it, and an unresolved thread is merely untidy.
 */
async function postAnswer(
  c: CommentCandidate,
  verdict: CommentVerdict,
): Promise<{ outcome: Outcome; detail: string; posted?: string }> {
  const body = scrubOutbound(verdict.reply as string);
  const sent = await replyToThread(c.threadId, body);
  if (!sent.ok) return { outcome: "failed", detail: `reply failed: ${sent.detail}` };

  if (!verdict.resolve) {
    return { outcome: "replied", detail: verdict.reason, posted: String(body) };
  }

  const closed = await resolveThread(c.threadId);
  return closed.ok
    ? { outcome: "replied-and-resolved", detail: verdict.reason, posted: String(body) }
    : { outcome: "replied", detail: `${verdict.reason} — resolve failed: ${closed.detail}`, posted: String(body) };
}

async function escalateThread(
  c: CommentCandidate,
  to: string | null,
  reason: string,
): Promise<{ outcome: Outcome; detail: string }> {
  const last = c.comments[c.comments.length - 1];
  if (!to) {
    // Not a failure. The thread is untouched and still owed, which is the honest
    // state, and the board says so — it just did not reach an inbox.
    return { outcome: "escalated", detail: `${reason} (no escalateTo configured — board only)` };
  }

  const mailed = await sendEscalation(to, {
    pr: c.pr,
    prTitle: c.prTitle,
    prUrl: c.prUrl,
    path: c.path,
    line: c.line,
    reviewer: c.lastCommentBy,
    comment: last?.body ?? "",
    reason,
  });
  return mailed.ok
    ? { outcome: "escalated", detail: `${reason} — emailed ${to}` }
    : { outcome: "escalated", detail: `${reason} — MAIL FAILED: ${mailed.detail}` };
}

/** The CLI validated it against the schema; this only proves it is the shape we asked for. */
export function readVerdict(raw: unknown): CommentVerdict | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  if (v.verdict !== "answer" && v.verdict !== "escalate") return null;
  if (typeof v.reason !== "string") return null;
  return {
    verdict: v.verdict,
    reason: v.reason,
    reply: typeof v.reply === "string" ? v.reply : undefined,
    resolve: v.resolve === true,
  };
}

export function startCommentAgent(deps: TickDeps): void {
  startedAt = Date.now();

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

  const first = setTimeout(() => void safeTick(), 5_000);
  first.unref?.();

  void loadConfig().then((config) => {
    const timer = setInterval(() => void safeTick(), config.comments.intervalMs);
    timer.unref?.();
  });
}
