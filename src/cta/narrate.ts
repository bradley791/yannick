import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_DIR } from "../config.ts";
import { run } from "../sh.ts";
import { scrubOutbound } from "../scrub.ts";
import { withAuthor } from "./rules.ts";
import type { Attention, CtaVerb } from "./types.ts";

const CACHE_PATH = join(CONFIG_DIR, "narrate-cache.json");

/**
 * Turn facts into an imperative that names the next move.
 *
 * The rules layer already decided WHAT each item is; this only rewrites the
 * prose. It can never add, drop, reorder, or reclassify an item — an unknown id
 * in the response is discarded, and anything that fails is left as the template.
 * That keeps the queue trustworthy whether or not a model ran.
 */
const SYSTEM = `You turn developer-workflow facts into a terse imperative to-do card.

For each item you receive, return:
  headline        - SHORT imperative, <= 45 characters, at most 7 words. Start with a
                    verb and name the target by its identifier (a PR number, a ticket key).
                    Never put a file path, a symbol name, or an explanation in the
                    headline — that belongs in suggestedSteps. Never mention timing
                    ("before the SLA", "due tomorrow", "urgent"): the board shows a
                    countdown next to the row already. Prefer the existing headline
                    if you cannot beat it at that length.
                    For WRITE_CODE the headline is FIXED and yours is discarded —
                    return currentHeadline verbatim and put the specifics in
                    suggestedSteps.
                    For REVIEW_PR do NOT name the author: it is appended for you,
                    so spend the words on what the PR changes.
  detail          - 1-2 sentences of context. Not displayed on the board; it is kept
                    for the "why" command, so be factual rather than persuasive.
  suggestedSteps  - 1-3 concrete actions. Be specific: name the file, function, ticket, or
                    command. "Add a null check in useSanitizedAgentModel" beats "fix the bug".
  outboundDraft   - OPTIONAL. Only for verbs COMMENT_LINEAR or WRITE_CODE, and only when a
                    message to a teammate is genuinely the next step. This text goes to
                    Linear or GitHub.

HARD RULE for outboundDraft: never mention a local checkout. The strings
"repo-blue", "repo-red", "repo-orange", "repo-purple",
"repo-green", any bare colour used as a place ("in blue", "the purple
checkout"), and any /Users/... path are forbidden. Refer to work by ticket
identifier, branch name, PR number, and file path only. Omit outboundDraft if you
cannot write it under that rule.

headline, detail and suggestedSteps are shown only to the developer on his own
machine, so those MAY name a checkout - it is useful context for him.

REPO FACTS you must not contradict:
- Being behind main does NOT block merging here. There is no merge queue and no
  branch-protection rule requiring an up-to-date branch, and GitHub reports these
  PRs as mergeable. Never tell the user to update, rebase, restack or sync a
  branch just because it is behind — for a MERGE item the only step is to merge.
- Only a REQUIRED status check blocks a merge, and this repo requires none, so a
  red check is advisory. Do not describe one as blocking.

Do not invent facts. If the facts are thin, stay general rather than guessing.
Return ONLY a JSON array of {id, headline, detail, suggestedSteps, outboundDraft?}.`;

interface NarrationOut {
  id?: string;
  headline?: string;
  detail?: string;
  suggestedSteps?: string[];
  outboundDraft?: string;
}

/**
 * Narrate a queue, using a cache keyed on each item's id.
 *
 * Ids are a hash of the underlying facts, so an item that hasn't changed is free
 * on every subsequent refresh and only genuinely new work costs a model call.
 */
export async function narrate(
  items: Attention[],
  opts: { limit?: number; timeoutMs?: number } = {},
): Promise<Attention[]> {
  const limit = opts.limit ?? 7;
  if (items.length === 0) return items;

  const cache = await readCache();
  const targets = items.slice(0, limit);
  const missing = targets.filter((i) => !cache[i.id]);

  if (missing.length > 0) {
    const fresh = await callClaude(missing, opts.timeoutMs ?? 120_000);
    for (const [id, narration] of Object.entries(fresh)) cache[id] = narration;
    await writeCache(cache).catch(() => {});
  }

  return items.map((item) => {
    const n = cache[item.id];
    if (!n) return item;
    return applyNarration(item, n);
  });
}

/**
 * Apply only what's already cached — never calls a model, so it is safe on the
 * request path. The dashboard renders templated prose the first time an item
 * appears and picks up the narrated version on a later poll.
 */
export async function applyCachedNarration(items: Attention[]): Promise<Attention[]> {
  if (items.length === 0) return items;
  const cache = await readCache();
  return items.map((item) => {
    const n = cache[item.id];
    return n ? applyNarration(item, n) : item;
  });
}

/** In-flight ids, so a slow narration isn't started twice by successive polls. */
const warming = new Set<string>();

/**
 * Narrate in the background and leave the results in the cache.
 *
 * Fire-and-forget on purpose: a cold narration takes ~30s, and blocking the
 * first dashboard load on it would trade the whole point of the page for nicer
 * wording. Errors are swallowed — the templated queue is always a valid answer.
 */
export function warmNarration(items: Attention[], limit = 7): void {
  void (async () => {
    try {
      const cache = await readCache();
      const missing = items
        .slice(0, limit)
        .filter((i) => !cache[i.id] && !warming.has(i.id));
      if (missing.length === 0) return;

      for (const i of missing) warming.add(i.id);
      try {
        const fresh = await callClaude(missing, 180_000);
        if (Object.keys(fresh).length === 0) return;
        // Re-read before writing: another warm may have finished meanwhile.
        const latest = await readCache();
        await writeCache({ ...latest, ...fresh });
      } finally {
        for (const i of missing) warming.delete(i.id);
      }
    } catch {
      // Narration is a nicety; the queue stands on its own.
    }
  })();
}

/**
 * Verbs whose headline the rules layer owns outright.
 *
 * "Resolve comments on #1001" is the instruction, and it should read the same
 * on every row of that kind — which PR it is comes from the title underneath.
 * The narrator was replacing it with a gloss of one comment ("Fix Bugbot 409
 * finding on #1001"), so ten instances of the same chore read as ten unrelated
 * ones. Its specifics still land, in the steps, where they earn the space.
 */
const FIXED_HEADLINE = new Set<CtaVerb>(["WRITE_CODE"]);

/** Apply a narration, keeping the deterministic parts of the item intact. */
export function applyNarration(item: Attention, n: NarrationOut): Attention {
  const rewritten = n.headline?.trim();
  const out: Attention = {
    ...item,
    // A multi-blocker row's headline enumerates what is wrong with the PR
    // ("Get #1001 mergeable: conflicts, comments"). A reworded version would
    // drop one of them, which is the one thing the queue must never do.
    // A rewritten headline still has to name the person waiting — the narrator
    // reliably spent the space on what the PR changes and dropped the who.
    headline:
      FIXED_HEADLINE.has(item.verb) || item.facts?.mergedPr
        ? item.headline
        : rewritten
          ? item.author
            ? withAuthor(rewritten, item.author)
            : rewritten
          : item.headline,
    detail: n.detail?.trim() || item.detail,
    suggestedSteps:
      Array.isArray(n.suggestedSteps) && n.suggestedSteps.length
        ? n.suggestedSteps.map((s) => String(s).trim()).filter(Boolean).slice(0, 3)
        : item.suggestedSteps,
    narrated: true,
  };

  // A draft only survives if it is allowed for this verb AND passes the egress
  // boundary. A model that ignores the rule loses its draft, not the item.
  const draftAllowed = item.verb === "COMMENT_LINEAR" || item.verb === "WRITE_CODE";
  if (n.outboundDraft && draftAllowed) {
    const raw = n.outboundDraft.trim();
    try {
      out.outboundDraft = scrubOutbound(raw);
    } catch {
      // Deliberately dropped: better no draft than a leaked checkout name.
      out.outboundDraft = undefined;
    }
  }
  return out;
}

async function callClaude(
  items: Attention[],
  timeoutMs: number,
): Promise<Record<string, NarrationOut>> {
  const payload = items.map((i) => ({
    id: i.id,
    verb: i.verb,
    urgency: i.urgency,
    currentHeadline: i.headline,
    checkout: i.checkoutPath?.split("/").pop() ?? null,
    ticket: i.ticket ?? null,
    pr: i.pr ?? null,
    facts: i.facts,
  }));

  const r = await run(
    [
      "claude",
      "-p",
      "--output-format",
      "json",
      // Named so these headless runs are identifiable if they ever surface.
      "-n",
      "orch-narrate",
      // Narration is pure text generation over facts we already gathered: it
      // needs no tools, and denying them keeps it fast and side-effect free.
      "--disallowed-tools",
      "Bash,Edit,Write,Read,WebFetch,WebSearch",
      "--append-system-prompt",
      SYSTEM,
      JSON.stringify(payload),
    ],
    { timeoutMs },
  );

  if (!r.ok) return {};

  // `--output-format json` wraps the reply; the text we want is in `result`.
  let text: string;
  try {
    const envelope = JSON.parse(r.stdout) as { result?: string };
    text = envelope.result ?? r.stdout;
  } catch {
    text = r.stdout;
  }

  const parsed = extractJsonArray(text);
  const out: Record<string, NarrationOut> = {};
  const known = new Set(items.map((i) => i.id));
  for (const entry of parsed) {
    // Ignore ids we didn't ask about: the narrator may not invent items.
    if (entry.id && known.has(entry.id)) out[entry.id] = entry;
  }
  return out;
}

/** Pull the first JSON array out of a reply that may be fenced or prefaced. */
function extractJsonArray(text: string): NarrationOut[] {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [fenced?.[1], text].filter((c): c is string => Boolean(c));

  for (const candidate of candidates) {
    const start = candidate.indexOf("[");
    const end = candidate.lastIndexOf("]");
    if (start === -1 || end <= start) continue;
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1));
      if (Array.isArray(parsed)) return parsed as NarrationOut[];
    } catch {
      continue;
    }
  }
  return [];
}

async function readCache(): Promise<Record<string, NarrationOut>> {
  try {
    return JSON.parse(await readFile(CACHE_PATH, "utf8")) as Record<string, NarrationOut>;
  } catch {
    return {};
  }
}

async function writeCache(cache: Record<string, NarrationOut>): Promise<void> {
  // Keep the file from growing forever; ids churn as work moves.
  const entries = Object.entries(cache).slice(-400);
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(CACHE_PATH, JSON.stringify(Object.fromEntries(entries), null, 2));
}

