/**
 * One agent, one directory — this is its whole public surface.
 *
 * `server.ts` and `cli.ts` import from here and nothing deeper, so what a surface is
 * allowed to know about an agent is a list you can read in one screen. A second agent
 * is a sibling directory exporting the same handful of names, not an edit to either
 * surface beyond one more line.
 *
 *   probe.ts     does this stack conflict?   (no index, no worktree, no network)
 *   state.ts     what it remembers between ticks
 *   decide.ts    the ladder of refusals, pure
 *   task.ts      what it tells the model, and its entire authority
 *   worktree.ts  where it works, when nothing holds the stack
 *   watcher.ts   the loop: probe, decide, act, verify, record
 *
 * Two things it depends on are deliberately NOT here, because they are not this
 * agent's: `../../own.ts`, since rule 5 binds every agent and not just this one, and
 * every mutation, which still goes through `../../actions.ts` so the capability gate
 * stays a property of one file rather than a habit spread across many.
 */
export {
  KILL_SWITCH_PATH,
  LOG_PATH,
  STATE_PATH,
  MAX_ATTEMPTS,
  MIN_SIGHTINGS,
  type LogLine,
  type Outcome,
  type WatchFile,
  type WatchRecord,
  appendLog,
  killSwitchOn,
  loadState,
  readLog,
  saveState,
} from "./state.ts";
export {
  type Candidate,
  type DecideInput,
  type Decision,
  type Pick,
  decide,
  pickCheckout,
} from "./decide.ts";
export {
  type TickDeps,
  type WatchStatus,
  currentWatchStatus,
  startWatcher,
  tick,
  watchStatus,
} from "./watcher.ts";
