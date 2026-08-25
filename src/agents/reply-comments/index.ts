/**
 * The comment agent, entire.
 *
 *   probe.ts     which review threads are mine to answer, and what was skipped
 *   state.ts     what it remembers, and the log of everything it has ever said
 *   decide.ts    the ladder of refusals, pure
 *   task.ts      what it tells the model, its read-only authority, its output shape
 *   escalate.ts  handing a thread to a person, by email, via the Gmail connector
 *   watcher.ts   the loop: probe, decide, read, answer or hand back
 *
 * The same boundary `resolve-conflicts` keeps: the surfaces import this file and
 * nothing deeper, every mutation still goes through `../../actions.ts`, and ownership
 * still comes from `../../own.ts` because rule 5 binds every agent.
 */
export {
  KILL_SWITCH_PATH,
  LOG_PATH,
  STATE_PATH,
  MAX_ATTEMPTS,
  MIN_SIGHTINGS,
  type CommentRecord,
  type CommentsFile,
  type LogLine,
  type Outcome,
  appendLog,
  killSwitchOn,
  loadState,
  readLog,
  saveState,
} from "./state.ts";
export { type CommentCandidate, type Skipped, answerable, findOwedThreads } from "./probe.ts";
export { type DecideInput, type Decision, decide } from "./decide.ts";
export { type CommentVerdict, COMMENT_TOOLS, commentThreadTask } from "./task.ts";
export { type Escalation, escalationEmail } from "./escalate.ts";
export {
  type CommentsStatus,
  type TickDeps,
  commentsStatus,
  currentCommentsStatus,
  readVerdict,
  startCommentAgent,
  tick,
} from "./watcher.ts";
