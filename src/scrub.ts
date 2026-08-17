import {
  LOCAL_SUFFIXES,
  PLACE_SUFFIXES,
  REPO_NAME,
  SOURCE_ROOT,
  WORKTREE_ROOT,
} from "./config.ts";

/**
 * A string that has been through `scrubOutbound` and is safe to send to
 * Graphite, GitHub, or Linear.
 *
 * This is a branded type on purpose: the outbound API takes `Scrubbed`, never
 * `string`, so code that forgets to scrub cannot compile.
 */
export type Scrubbed = string & { readonly __scrubbed: unique symbol };

export class EgressViolation extends Error {
  constructor(
    readonly found: string,
    readonly text: string,
  ) {
    super(
      `refusing to send text containing local checkout identity: ${JSON.stringify(found)}. ` +
        `Describe the work by ticket and branch instead.`,
    );
    this.name = "EgressViolation";
  }
}

const SUFFIXES = LOCAL_SUFFIXES.join("|");
const COLORS = PLACE_SUFFIXES.join("|");

/** `<repo>-blue`, `<repo>-orca` → `<repo>`. The suffix means nothing to anyone else. */
const COLORED_REPO = new RegExp(`\\b(${REPO_NAME})-(?:${SUFFIXES})\\b`, "gi");

/** Absolute paths under the source root leak both the checkout and the username. */
const SOURCE_PATH = new RegExp(`${escapeRe(SOURCE_ROOT)}/[A-Za-z0-9._-]+/?`, "g");

/**
 * Absolute paths under the worktree root — `~/orca/workspaces/<project>/<name>/`.
 *
 * This arm was missing, and its absence was a live leak rather than a gap. The path
 * went through `HOME_PATH`, which strips only `/Users/<name>/`, so `assertClean`
 * then found no `/Users/` left and **passed** a string that still read
 * `orca/workspaces/<repo>-orca/bradley-ent-1303-x/apps/a.tsx` — publishing the local
 * worktree layout to a shared ticket. Two path segments are consumed, not one,
 * because the project directory is as local as the worktree directory.
 */
const WORKTREE_PATH = new RegExp(
  `${escapeRe(WORKTREE_ROOT)}/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/?`,
  "g",
);

/** Any absolute home path, whoever's it is. */
const HOME_PATH = /\/Users\/[A-Za-z0-9._-]+\//g;

/**
 * Phrasings that refer to a checkout by bare color — what a narrating model
 * actually produces ("continue in blue", "the purple checkout"). No rewrite can
 * guess the intent, so these are rejected outright.
 *
 * The hard part is that this is a frontend codebase where "blue" and "red" are
 * ordinary words ("change the button to blue when disabled"). So the rules below
 * only fire on the color used as a PLACE, not as a color:
 *   - paired with a checkout noun, in either order; or
 *   - after a locational preposition AND at a clause boundary, where no color
 *     idiom fits ("continue in blue." vs "render the total in red text").
 *
 * The residual false positive is a sentence ending in a locational-sounding
 * color ("render the total in red."). That is deliberate: refusing a draft costs
 * a fallback, while leaking costs an edit on a shared ticket.
 */
const CHECKOUT_NOUNS = "checkout|clone|repo|repository|lane|worktree|tree|copy";

const BARE_COLOR_REFERENCES: RegExp[] = [
  new RegExp(`\\b(?:${COLORS})\\s+(?:${CHECKOUT_NOUNS})\\b`, "i"),
  new RegExp(`\\b(?:${CHECKOUT_NOUNS})\\s+(?:${COLORS})\\b`, "i"),
  new RegExp(`\\b(?:in|into|from|over\\s+in)\\s+(?:the\\s+)?(?:${COLORS})\\s*(?=[.,;!?]|$)`, "i"),
];

/**
 * Make a string safe to send outbound, or refuse.
 *
 * Deterministic rewrites are applied first (colored repo names collapse to
 * the bare repo name, absolute paths become repo-relative). Anything the rewrite cannot
 * handle throws, so a leak is a loud failure in development rather than a quiet
 * edit on someone else's ticket.
 */
export function scrubOutbound(text: string): Scrubbed {
  // Worktree and source paths first, both before HOME_PATH: stripping
  // `/Users/<name>/` would destroy the prefix these two match on, which is exactly
  // how a worktree path used to survive as a half-stripped relative one.
  let out = text
    .replace(COLORED_REPO, "$1")
    .replace(WORKTREE_PATH, "")
    .replace(SOURCE_PATH, "")
    .replace(HOME_PATH, "");

  assertClean(out);
  // Collapse whitespace left behind by removed paths.
  out = out.replace(/[ \t]{2,}/g, " ").replace(/ +([.,;:)])/g, "$1").trim();
  return out as Scrubbed;
}

/** Throw if any local-only identity survives. Exported for tests and for
 *  asserting on the way out as well as the way in. */
export function assertClean(text: string): void {
  const leftoverColored = text.match(new RegExp(`\\b(?:${REPO_NAME})-(?:${SUFFIXES})\\b`, "i"));
  if (leftoverColored) throw new EgressViolation(leftoverColored[0], text);

  const leftoverPath = text.match(/\/Users\/[A-Za-z0-9._-]+/);
  if (leftoverPath) throw new EgressViolation(leftoverPath[0], text);

  const sourceRef = text.match(new RegExp(`source/(?:${REPO_NAME}-(?:${SUFFIXES}))`, "i"));
  if (sourceRef) throw new EgressViolation(sourceRef[0], text);

  // The half-stripped form: no `/Users/` left, so every check above passes, but the
  // local worktree layout is still spelled out. Anchored on the tail of the worktree
  // root so it catches the relative remainder, which is the shape that leaked.
  const worktreeRef = text.match(/\borca\/workspaces\/[A-Za-z0-9._-]+/i);
  if (worktreeRef) throw new EgressViolation(worktreeRef[0], text);

  for (const re of BARE_COLOR_REFERENCES) {
    const hit = text.match(re);
    if (hit) throw new EgressViolation(hit[0], text);
  }
}

/** Non-throwing probe, for deciding whether to offer a draft at all. */
export function isClean(text: string): boolean {
  try {
    assertClean(text);
    return true;
  } catch {
    return false;
  }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
