import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_DIR } from "./config.ts";
import { shellQuote } from "./sh.ts";
import {
  checkoutLabel,
  sessionIsWorking,
  ticketFromBranch,
  ticketFromText,
  type Stream,
} from "./join.ts";
import type { TerminalWindow } from "./terminal.ts";
import type { Attention } from "./cta/types.ts";
import type { Snapshot } from "./types.ts";

/**
 * Which rows an agent is working on, when the snapshot alone cannot tell.
 *
 * `markWorking()` in the rules layer joins a mid-turn session to a row by branch or
 * checkout, which covers everything that already exists in git. It cannot cover a
 * row for work that has *just* been started: a `START_TICKET` row has no branch and
 * no checkout — that is what makes it unstarted — so "plan work" borrowed a clone,
 * started planning in it, and the row sat there reading as untouched while an agent
 * was six minutes into it.
 *
 * Two signals fill that gap, both about the present rather than about intent:
 *
 *  1. **What this process did.** It handed the row off, so it knows the checkout.
 *     Precise and immediate, but in memory only — a restart forgets it.
 *  2. **What cmux shows.** Every hand-off names its workspace after the ticket, so
 *     a workspace named after a ticket, over a checkout with a mid-turn session,
 *     is evidence that ticket is being worked on. Survives a restart, and works for
 *     a terminal you opened himself the same way.
 *
 * Neither invents a spinner that outlives the work: except during a short starting
 * window, both require a session that is actually mid-turn, so when the agent stops
 * the row stops claiming to be in progress.
 */
const handOffs = new Map<string, { checkoutPath: string; at: number }>();

/** How long a hand-off is believed before a live session has to corroborate it. */
export const HAND_OFF_GRACE_MS = 90_000;
/** Backstop for records whose row has gone away entirely. */
export const HAND_OFF_TTL_MS = 6 * 60 * 60 * 1000;

export function recordHandOff(itemId: string, checkoutPath: string, now = Date.now()): void {
  handOffs.set(itemId, { checkoutPath, at: now });
}

/**
 * Was this clone handed to Claude a moment ago?
 *
 * Borrowing reads a snapshot, and a session that has only just started still looks
 * idle — so two hand-offs seconds apart both picked `repo-orange` and put two
 * agents in one working tree, which is the exact thing every other guard here
 * exists to prevent. Found by clicking **new task** twice.
 *
 * The same window as the starting grace: after that, a real session either shows up
 * in the snapshot or there was never anything to protect.
 */
export function recentlyHandedOut(checkoutPath: string, now = Date.now()): boolean {
  for (const record of handOffs.values()) {
    if (record.checkoutPath === checkoutPath && now - record.at < HAND_OFF_GRACE_MS) return true;
  }
  return false;
}

/** Test seam. Nothing in the app needs to forget every hand-off at once. */
export function forgetHandOffs(): void {
  handOffs.clear();
}

const TASK_DIR = join(CONFIG_DIR, "tasks");
/** Task files outlive nothing; a day is generous for reading one back. */
const TASK_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Park a task on disk and return its path.
 *
 * Because cmux truncates `--command` at 1024 bytes, the prompt cannot travel in
 * the command itself — see `COMMAND_LIMIT`. The command keeps the part worth
 * seeing (the git that touches the repo) and reads the prose from here.
 */
export async function writeHandOffFile(
  itemId: string,
  kind: string,
  contents: string,
): Promise<string> {
  await mkdir(TASK_DIR, { recursive: true });
  const path = join(TASK_DIR, `${itemId.replace(/[^A-Za-z0-9._-]/g, "-")}.${kind}`);
  await writeFile(path, contents);
  void pruneTaskFiles();
  return path;
}

/** Best-effort tidying, so the directory does not grow forever. */
async function pruneTaskFiles(): Promise<void> {
  try {
    const now = Date.now();
    for (const name of await readdir(TASK_DIR)) {
      const path = join(TASK_DIR, name);
      const info = await stat(path);
      if (now - info.mtimeMs > TASK_TTL_MS) await unlink(path);
    }
  } catch {
    // A failed tidy is not a failed hand-off.
  }
}

/**
 * Land on an up-to-date main.
 *
 * `--ff-only` on purpose: a borrowed checkout is clean and fully pushed by
 * construction (`borrowBlockers`), so a fast-forward is the whole job, and if it
 * somehow cannot fast-forward the right answer is to stop rather than to merge.
 */
export const LAND_ON_MAIN =
  "git fetch origin main && git switch main && git merge --ff-only origin/main";

/**
 * Park whatever is lying around in a borrowed checkout.
 *
 * `--include-untracked` is the point: a plain `git stash` leaves untracked files
 * exactly where they were, which is the case that prompted this — a borrow left a
 * stray experiment script sitting in repo-green while an agent worked there.
 *
 * Typed into the terminal like every other git command, so it happens in front of
 * you and `git stash pop` is right there in the scrollback. Exits 0 with
 * "No local changes to save" when there is nothing, so chaining it with `&&` is
 * safe even if the tree cleaned itself between deciding and running.
 */
export function stashCommand(label: string): string {
  return `git stash push --include-untracked -m ${shellQuote(`yannick: parked before ${label}`)}`;
}

/**
 * A fresh session on current main, with no task: the blank slate.
 *
 * Short by construction, so it never meets `COMMAND_LIMIT`.
 */
export function newTaskCommand(permissionMode: string): string {
  return `${LAND_ON_MAIN} && claude --permission-mode ${permissionMode}`;
}

/**
 * The line typed into the terminal: land on the branch, then start Claude on the
 * task parked in `taskPath`.
 *
 * `"$(cat …)"` rather than the prompt inline, and the difference is not only
 * length: the output of a command substitution is **not** re-parsed, so the
 * backticks in the prose (`gh pr view 46056 --comments`) stay text instead of
 * being run by the shell.
 */
export function handOffCommand(opts: {
  switchTo: string | null;
  permissionMode: string;
  taskPath: string;
}): string {
  const invoke = `claude --permission-mode ${opts.permissionMode} "$(cat ${shellQuote(opts.taskPath)})"`;
  return [opts.switchTo, invoke].filter(Boolean).join(" && ");
}

export interface DelegationContext {
  streams: Stream[];
  workspaces: TerminalWindow[];
  snapshot: Snapshot;
  now?: number;
}

export function markDelegated(items: Attention[], ctx: DelegationContext): Attention[] {
  const now = ctx.now ?? Date.now();
  const byPath = new Map(ctx.streams.map((s) => [s.checkout.path, s]));

  for (const [id, record] of handOffs) {
    if (now - record.at > HAND_OFF_TTL_MS) handOffs.delete(id);
  }

  // Ticket -> where it is being worked, from what the WORKTREE records.
  //
  // This used to read the terminal's title, which worked because *we* named every
  // cmux workspace after the ticket. Under Orca the titles are written by the agent
  // ("✳ Investigate failing checks on branch"), so `ticketFromText` over them is no
  // longer a record of intent — it is a regex over prose, and a title that happens
  // to quote a ticket id would pin a wip chip on the wrong row.
  //
  // Three sources instead, all properties of the checkout rather than of a window:
  //  1. Orca's own Linear link — recorded deliberately, survives a restart;
  //  2. the branch name, for work started outside yannick;
  //  3. the worktree's display name, for a worktree you named yourself.
  const byTicket = new Map<string, { checkout: string; lastActivityAt: number | null }>();
  for (const stream of ctx.streams) {
    if (!sessionIsWorking(stream.session)) continue;
    const { orca, branch } = stream.checkout;
    const ticket =
      orca?.linearIssue ?? ticketFromBranch(branch) ?? ticketFromText(orca?.displayName ?? null);
    if (!ticket) continue;
    byTicket.set(ticket, {
      checkout: checkoutLabel(stream.checkout),
      lastActivityAt: stream.session!.lastActivityAt,
    });
  }

  return items.map((item) => {
    // A branch- or checkout-matched signal already won; do not second-guess it.
    if (item.working) return item;

    const record = handOffs.get(item.id);
    if (record) {
      const stream = byPath.get(record.checkoutPath);
      const live = sessionIsWorking(stream?.session);
      const starting = now - record.at < HAND_OFF_GRACE_MS;
      if (live || starting) {
        return {
          ...item,
          working: {
            checkout:
              stream ? checkoutLabel(stream.checkout) : (record.checkoutPath.split("/").pop() ?? "a checkout"),
            lastActivityAt: stream?.session?.lastActivityAt ?? record.at,
          },
        };
      }
      // It finished, or never started. Either way the row is no longer in flight.
      handOffs.delete(item.id);
    }

    const named = item.ticket ? byTicket.get(item.ticket) : undefined;
    return named ? { ...item, working: named } : item;
  });
}
