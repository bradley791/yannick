import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WEIGHTS, type Weights } from "./cta/types.ts";

/**
 * Where state that is not code lives: the Linear key, dismissals, the narration
 * cache, the pidfile and log, and parked hand-off prompts.
 *
 * A directory outside the repo is not optional — none of that belongs in git, and
 * the key least of all. The *name* was the problem: `.rogo-orch` names one company
 * and one of this tool's three names.
 *
 * `~/.yannick` now, `YANNICK_HOME` to move it, and an existing `~/.rogo-orch` still
 * wins so nobody's API key and dismissals vanish on upgrade. `mv ~/.yannick
 * ~/.yannick` retires the old name whenever you like.
 */
export const CONFIG_DIR =
  process.env.YANNICK_HOME ??
  (existsSync(join(homedir(), ".rogo-orch"))
    ? join(homedir(), ".rogo-orch")
    : join(homedir(), ".yannick"));

/**
 * The repo to assume when nothing else says.
 *
 * Only a fallback — the repo is normally read from the clones' own `origin` — and a
 * placeholder on purpose: naming a real repo in the source is how a private slug
 * ends up in a public commit. Set `YANNICK_REPO=owner/name`.
 *
 * `REPO_NAME` is the bare name, which the outbound scrubber needs to recognise
 * `<repo>-blue` as a local clone rather than something safe to send.
 */
export const DEFAULT_REPO = process.env.YANNICK_REPO ?? "owner/repo";
export const REPO_NAME = DEFAULT_REPO.split("/")[1] ?? DEFAULT_REPO;

/**
 * Where plain clones live. `~/source` by default, `YANNICK_SOURCE_ROOT` to move it.
 *
 * No longer the discovery root — checkouts are git worktrees now, enumerated per
 * registered repo. This is what remains true of it: the outbound scrubber has to
 * recognise these paths, and port attribution has to keep resolving services that
 * are still running in a retired clone.
 *
 * It lives here rather than in the collector because the scrubber needs it, and a
 * scrubber importing from a *collector* was backwards.
 */
export const SOURCE_ROOT = process.env.YANNICK_SOURCE_ROOT ?? join(homedir(), "source");

/**
 * Where the worktrees live: `~/orca/workspaces/<project>/<name>`.
 *
 * Only the scrubber needs it. Discovery uses the absolute paths git reports, so
 * nothing depends on this being right — but a leak does depend on it being present.
 */
export const WORKTREE_ROOT =
  process.env.YANNICK_WORKTREE_ROOT ?? join(homedir(), "orca", "workspaces");

/**
 * Suffixes that mark a directory as a local-only copy of the repo — `<repo>-blue`,
 * `<repo>-orca`, …
 *
 * Purely an **egress denylist** now. It used to be a discovery input too, back when
 * parallel clones were the model; retiring them left only this job.
 *
 * `orca` is on the list and is not a colour: the canonical checkout really is called
 * `<repo>-orca`, which is structurally a local-only name like any other. Leaving it
 * off would have meant this migration introduced the leak the scrubber exists to
 * stop.
 *
 * `YANNICK_LOCAL_SUFFIXES` sets it; `YANNICK_CHECKOUT_SUFFIXES` is honoured as the
 * old name, the same way `~/.rogo-orch` still wins above.
 */
export const LOCAL_SUFFIXES = (
  process.env.YANNICK_LOCAL_SUFFIXES ??
  process.env.YANNICK_CHECKOUT_SUFFIXES ??
  "blue,red,orange,purple,green,orca"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

/**
 * The subset of `LOCAL_SUFFIXES` that also reads as a place in prose — "continue in
 * blue", "the purple checkout".
 *
 * Deliberately **not** the same list. A colour used as a location is never anything
 * but a checkout reference, but `orca` is the name of the tool this runs on, so
 * "I ran this in Orca" is ordinary prose rather than a leaked directory. Rejecting
 * it would refuse drafts that say nothing local at all.
 *
 * `<repo>-orca` is still caught, by the suffix rule above — that form is unambiguous.
 */
export const PLACE_SUFFIXES = LOCAL_SUFFIXES.filter((s) => s !== "orca");

/**
 * Absolute paths to inspect as checkouts even though no registered repo's
 * `git worktree list` reports them.
 *
 * The escape hatch, for a repo that cannot be registered with Orca. Empty by
 * default, because the supported answer is `orca repo add` — a fallback discovery
 * *mode* would resurrect the model this replaced and give two answers to "which
 * checkouts exist". These carry `orca: null`, like any tree Orca has no record of.
 */
export const EXTRA_CHECKOUTS = (process.env.YANNICK_EXTRA_CHECKOUTS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

export const CONFIG_PATH = join(CONFIG_DIR, "config.json");

/**
 * Things the orchestrator is allowed to do.
 *
 * ALL DEFAULT FALSE. Report-only is the resting state; each capability is an
 * explicit, separate grant so "you can resolve conflicts" never implies "you can
 * also comment on my tickets".
 */
export interface Capabilities {
  /** `gt sync` in a clean checkout. */
  sync: boolean;
  /** `gt restack` — rewrites local history, hence gated. */
  restack: boolean;
  /** Tier 3: delegate conflict resolution to a headless agent. Not implemented. */
  resolveConflicts: boolean;
  /** Post a comment to Linear. Everything outbound must be scrubbed first. */
  commentLinear: boolean;
  /** Reply to a GitHub review thread. Also scrubbed. */
  replyGithub: boolean;
  /**
   * Let the comment agent answer review threads unattended.
   *
   * Separate from `replyGithub`, which is the supervised button. This one speaks in
   * your name on a shared repo with nobody watching, which is a different promise.
   */
  replyComments: boolean;
  /**
   * Let it mark a thread resolved.
   *
   * A third grant rather than part of the second, because the two are not the same
   * risk. A wrong reply is recoverable — you post a correction and the reviewer sees
   * both. Resolving hides the thread from the reviewer's default view, so a wrong
   * resolve does not read as a mistake; it reads as agreement, and it is the reviewer
   * who pays for it.
   */
  resolveThreads: boolean;
  /**
   * `orca worktree create` — a new branch and a new directory, made headlessly.
   *
   * The one exception to "the orchestrator opens a terminal and types", and gated
   * because of what it does beyond `git worktree add`: it runs the repo's own
   * setup script (`hookSettings.scripts.setup`, `run-by-default`), which is
   * arbitrary project-defined shell, and it creates a **branch** — shared namespace
   * the moment it is pushed.
   *
   * What makes it defensible at all is that it is *additive*: it touches no
   * existing tree, appears in Orca's UI the moment it lands, and `orca worktree rm`
   * undoes it. Every destructive verb — switch, stash, rebase, push, merge — is
   * still typed where you can see it.
   *
   * False by default, like the rest. With it off, yannick hands you the command.
   */
  createWorktree: boolean;
}

export const DEFAULT_CAPABILITIES: Capabilities = {
  sync: false,
  restack: false,
  resolveConflicts: false,
  commentLinear: false,
  replyGithub: false,
  replyComments: false,
  resolveThreads: false,
  createWorktree: false,
};

/**
 * The conflict watcher's own settings.
 *
 * Separate from `Capabilities` because it is a second, independent opt-in.
 * `resolveConflicts` grants the *ability* to delegate a resolution; `dryRun: false`
 * grants permission to actually do it unattended. One never implies the other, for
 * the same reason no capability implies another.
 */
/**
 * The knobs every unattended loop has.
 *
 * Shared rather than copied, because a second agent that quietly grew its own
 * `dryRun` with the opposite default is exactly the failure this repo keeps writing
 * rules about. One shape, one merge, one asymmetry.
 */
export interface AgentLoopConfig {
  /**
   * Do everything except spawn the agent — probe, ownership, every gate, and the
   * record — then report what it *would* have done.
   *
   * **Defaults true, and only an explicit `false` turns it off.** The rest of this
   * file honours only `=== true`, because there the dangerous direction is on. Here
   * the dangerous direction is off, so the asymmetry flips: a malformed value, a
   * typo, or a missing key all leave it dry.
   */
  dryRun: boolean;
  /** How often to probe. Floor of 60s so a bad value cannot busy-loop the machine. */
  intervalMs: number;
  /** Ceiling on unattended force-pushes in a rolling hour. */
  maxActionsPerHour: number;
  /**
   * How long after the watcher starts before it may *act*.
   *
   * Restarting the server in the middle of your own work should not immediately
   * dispatch an agent into the tree you are sitting in. This used to be a two-minute
   * delay on the whole first tick, which also delayed *probing* — so for two minutes
   * after every restart the panel said "not started" and showed you nothing, which is
   * the opposite of what a board about in-flight work is for. Now the first scan runs
   * at once and only the acting waits, which is the same rule this file already states
   * everywhere else: probing always runs, only acting is gated.
   *
   * `0` acts as soon as everything else allows.
   */
  settleMs: number;
  /**
   * The one repo this watches, as `owner/name`.
   *
   * A single scope, not a list, because the watcher probes every owned stack inside
   * one checkout: branches from another repo simply do not resolve there. That made
   * "which repo" an accident of which checkout sorted first — fine while yannick saw
   * only its own clones, and fragile the moment it saw four repos, since registering
   * one whose directory sorts earlier would silently move the watcher onto it.
   *
   * `null` keeps the old behaviour (first checkout that has a repo and a branch).
   * Setting it means a repo that is not checked out is a stated refusal rather than
   * a quiet substitution.
   */
  repo: string | null;
}

// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface WatchConfig extends AgentLoopConfig {}

/**
 * Whose comments this agent may answer.
 *
 * `review-bots` is the default and the conservative one. Cursor's findings are real
 * review, so triaging its false positives is useful work — and a wrong answer goes to
 * a machine, where it costs an incorrect sentence and nothing else. Answering a
 * colleague is the same machinery pointed somewhere it can embarrass you, so it is a
 * separate decision you make later rather than the one you get by default.
 *
 * Our own agent logins and infra bots are never answerable under any setting: one is
 * a loop, the other is not asking anything.
 */
export type CommentAudience = "review-bots" | "humans" | "all";

/** The comment agent's loop, plus the one thing only it needs. */
export interface CommentsConfig extends AgentLoopConfig {
  audience: CommentAudience;
  /**
   * Where a thread it will not answer is escalated.
   *
   * Null means escalation is off, and the agent is told so — an agent that believes
   * it can hand a thread back when it cannot would answer things it should not.
   */
  escalateTo: string | null;
}

export const DEFAULT_WATCH: WatchConfig = {
  dryRun: true,
  settleMs: 2 * 60_000,
  intervalMs: 10 * 60_000,
  maxActionsPerHour: 2,
  repo: null,
};

export const DEFAULT_COMMENTS: CommentsConfig = {
  dryRun: true,
  settleMs: 2 * 60_000,
  // Slower than the watcher on purpose. A conflict blocks you the moment it exists; a
  // review comment has already waited for a human to write it, and answering four
  // minutes sooner is worth nothing against answering a thread twice.
  intervalMs: 15 * 60_000,
  maxActionsPerHour: 4,
  repo: null,
  escalateTo: null,
  audience: "review-bots",
};

export interface Config {
  capabilities: Capabilities;
  weights: Weights;
  /** Attention ids to hide, with an expiry timestamp. */
  snoozed: Record<string, number>;
  watch: WatchConfig;
  comments: CommentsConfig;
}

/**
 * Read config, falling back to safe defaults.
 *
 * A malformed or missing file must never enable something — it yields the
 * all-false default, and unknown capability keys are dropped rather than trusted.
 */
export async function loadConfig(): Promise<Config> {
  let raw: string;
  try {
    raw = await readFile(CONFIG_PATH, "utf8");
  } catch {
    return {
      capabilities: { ...DEFAULT_CAPABILITIES },
      weights: DEFAULT_WEIGHTS,
      snoozed: {},
      watch: { ...DEFAULT_WATCH },
      comments: { ...DEFAULT_COMMENTS },
    };
  }

  let parsed: Partial<Config>;
  try {
    parsed = JSON.parse(raw) as Partial<Config>;
  } catch {
    return {
      capabilities: { ...DEFAULT_CAPABILITIES },
      weights: DEFAULT_WEIGHTS,
      snoozed: {},
      watch: { ...DEFAULT_WATCH },
      comments: { ...DEFAULT_COMMENTS },
    };
  }

  return {
    capabilities: mergeCapabilities(parsed.capabilities),
    weights: mergeWeights(parsed.weights),
    snoozed: pruneSnoozed(parsed.snoozed),
    watch: mergeWatch(parsed.watch),
    comments: mergeComments(parsed.comments),
  };
}

/** Only known keys, and only real booleans, are honoured. */
function mergeCapabilities(input: unknown): Capabilities {
  const out = { ...DEFAULT_CAPABILITIES };
  if (!input || typeof input !== "object") return out;
  for (const key of Object.keys(DEFAULT_CAPABILITIES) as (keyof Capabilities)[]) {
    const value = (input as Record<string, unknown>)[key];
    if (value === true) out[key] = true;
  }
  return out;
}

/** Only an explicit `false` leaves dry-run; everything else stays dry. */
export /**
 * The shared half of every loop's config.
 *
 * `dryRun` keeps its inverted rule here for both agents: everywhere else in this file
 * only an explicit `true` counts because the dangerous direction is on. Here the
 * dangerous direction is off, so a malformed value, a typo or a missing key all leave
 * it dry — and `YANNICK_WATCH_DRY_RUN=1` can force it on for every agent at once,
 * while nothing in the environment can turn it off.
 */
function mergeAgentLoop<T extends AgentLoopConfig>(input: unknown, defaults: T): T {
  const partial = (input && typeof input === "object" ? input : {}) as Partial<AgentLoopConfig>;
  return {
    ...defaults,
    dryRun: process.env.YANNICK_WATCH_DRY_RUN === "1" ? true : partial.dryRun !== false,
    intervalMs: Math.max(60_000, numberOr(partial.intervalMs, defaults.intervalMs)),
    settleMs: Math.max(0, numberOr(partial.settleMs, defaults.settleMs)),
    maxActionsPerHour: Math.max(0, numberOr(partial.maxActionsPerHour, defaults.maxActionsPerHour)),
    repo: typeof partial.repo === "string" && partial.repo.trim() ? partial.repo.trim() : null,
  };
}

function mergeComments(input: unknown): CommentsConfig {
  const base = mergeAgentLoop(input, DEFAULT_COMMENTS);
  const partial = (input && typeof input === "object" ? input : {}) as Partial<CommentsConfig>;
  const to = typeof partial.escalateTo === "string" ? partial.escalateTo.trim() : "";
  // Shape-checked, not merely non-empty: a typo'd address is an escalation that
  // silently goes nowhere, which is the one failure escalation exists to prevent.
  const audience = partial.audience;
  return {
    ...base,
    escalateTo: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to) ? to : null,
    // An unrecognised value falls back to the narrow setting, never the wide one —
    // the same asymmetry `dryRun` uses, for the same reason.
    audience:
      audience === "humans" || audience === "all" || audience === "review-bots"
        ? audience
        : DEFAULT_COMMENTS.audience,
  };
}

export function mergeWatch(input: unknown): WatchConfig {
  return mergeAgentLoop(input, DEFAULT_WATCH);
}

function mergeWeights(input: unknown): Weights {
  if (!input || typeof input !== "object") return DEFAULT_WEIGHTS;
  const partial = input as Partial<Weights>;
  return {
    verb: { ...DEFAULT_WEIGHTS.verb, ...(partial.verb ?? {}) },
    priority: { ...DEFAULT_WEIGHTS.priority, ...(partial.priority ?? {}) },
    deadline: { ...DEFAULT_WEIGHTS.deadline, ...(partial.deadline ?? {}) },
    deadlineRankFloor: {
      ...DEFAULT_WEIGHTS.deadlineRankFloor,
      ...(partial.deadlineRankFloor ?? {}),
    },
    stalenessPerDay: numberOr(partial.stalenessPerDay, DEFAULT_WEIGHTS.stalenessPerDay),
    stalenessMax: numberOr(partial.stalenessMax, DEFAULT_WEIGHTS.stalenessMax),
    rankScale: numberOr(partial.rankScale, DEFAULT_WEIGHTS.rankScale),
  };
}

function pruneSnoozed(input: unknown): Record<string, number> {
  if (!input || typeof input !== "object") return {};
  const now = Date.now();
  const out: Record<string, number> = {};
  for (const [id, until] of Object.entries(input as Record<string, unknown>)) {
    if (typeof until === "number" && until > now) out[id] = until;
  }
  return out;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
