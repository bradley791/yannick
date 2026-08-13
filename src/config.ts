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
}

export const DEFAULT_CAPABILITIES: Capabilities = {
  sync: false,
  restack: false,
  resolveConflicts: false,
  commentLinear: false,
  replyGithub: false,
};

export interface Config {
  capabilities: Capabilities;
  weights: Weights;
  /** Attention ids to hide, with an expiry timestamp. */
  snoozed: Record<string, number>;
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
    return { capabilities: { ...DEFAULT_CAPABILITIES }, weights: DEFAULT_WEIGHTS, snoozed: {} };
  }

  let parsed: Partial<Config>;
  try {
    parsed = JSON.parse(raw) as Partial<Config>;
  } catch {
    return { capabilities: { ...DEFAULT_CAPABILITIES }, weights: DEFAULT_WEIGHTS, snoozed: {} };
  }

  return {
    capabilities: mergeCapabilities(parsed.capabilities),
    weights: mergeWeights(parsed.weights),
    snoozed: pruneSnoozed(parsed.snoozed),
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
