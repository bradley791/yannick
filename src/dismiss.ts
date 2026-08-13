import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_DIR } from "./config.ts";
import type { Attention } from "./cta/types.ts";

const PATH = join(CONFIG_DIR, "dismissed.json");

export interface DismissedEntry {
  /** ms epoch. */
  at: number;
  verb: string;
  /** Headline as it read when dismissed, so the list is legible later. */
  headline: string;
}

export type DismissedMap = Record<string, DismissedEntry>;

/**
 * Items you have explicitly hidden.
 *
 * Kept in its own file rather than config.json: config is his to edit, this is
 * app state, and mixing them means one clobbering the other.
 *
 * Dismissal is by item id, which is a hash of (verb, artifact, pr, ticket,
 * checkout) — deliberately NOT of the item's content. So dismissing "pick up
 * where <repo> left off" hides that session's card for good, while a genuinely
 * new situation (a different session, a new PR, another ticket) gets a new id
 * and still surfaces. The count is always shown in the UI so a dismissal can
 * never quietly swallow work.
 */
export async function loadDismissed(): Promise<DismissedMap> {
  try {
    const parsed = JSON.parse(await readFile(PATH, "utf8")) as DismissedMap;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function save(map: DismissedMap): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(PATH, `${JSON.stringify(map, null, 2)}\n`);
}

export async function dismiss(item: Attention): Promise<DismissedMap> {
  const map = await loadDismissed();
  map[item.id] = { at: Date.now(), verb: item.verb, headline: item.headline };
  await save(map);
  return map;
}

/** Accepts a full id or an unambiguous prefix, matching `yannick why`. */
export async function undismiss(idOrPrefix: string): Promise<{ removed: string[] }> {
  const map = await loadDismissed();
  const removed = Object.keys(map).filter(
    (id) => id === idOrPrefix || id.startsWith(idOrPrefix),
  );
  for (const id of removed) delete map[id];
  if (removed.length) await save(map);
  return { removed };
}

export async function clearDismissed(): Promise<number> {
  const map = await loadDismissed();
  const count = Object.keys(map).length;
  await save({});
  return count;
}

/** Split a queue into what to show and what has been hidden. */
export function partition(
  items: Attention[],
  dismissed: DismissedMap,
): { visible: Attention[]; hidden: Attention[] } {
  const visible: Attention[] = [];
  const hidden: Attention[] = [];
  for (const item of items) (dismissed[item.id] ? hidden : visible).push(item);
  return { visible, hidden };
}
