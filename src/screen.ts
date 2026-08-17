/**
 * Reading a Claude session off a terminal screen.
 *
 * These two functions parse **Claude's own output**, not a multiplexer's, so they
 * are the same wherever the text came from — `cmux read-screen`, `orca terminal
 * read`, or a file. That is why they live here rather than in a driver: every
 * driver's `screen()` returns the same rendered TUI, and `terminal.ts` re-exports
 * both so nothing has to reach past the seam to get them.
 *
 * Both err toward "do not type here". A false negative opens a new terminal, which
 * costs a window. A false positive types a task into a working agent, or into a
 * shell.
 */

/**
 * Claude is mid-turn.
 *
 * Two shapes, because the footer changed under us:
 *
 *  - **`esc to interrupt`** — where older builds put it, on the footer line.
 *  - **a spinner line with an elapsed timer** — `✽ Quantumizing… (1m 43s · ↓ 5.1k
 *    tokens)`. As of Claude v2.1.224 this is the *only* on-screen sign of a turn in
 *    flight: the interrupt hint is gone from the footer entirely.
 *
 * The second arm is not a nicety. Without it `claudeIsWaiting` returned **true**
 * for a session observably three minutes into a turn — the input box is drawn while
 * a turn runs, because you can type ahead, so the interrupt hint was the only thing
 * separating "waiting for you" from "busy". Losing it meant the one failure this
 * whole function exists to prevent.
 *
 * Matched on the timer rather than the verb because the verb is decorative and
 * changes ("Quantumizing", "Pondering", …); `… (12s` is the durable shape.
 */
function isBusy(screen: string): boolean {
  return /esc to interrupt/i.test(screen) || /…\s*\(\d+\s*[hms]/.test(screen);
}

/**
 * Is a Claude session on this screen sitting at its prompt, ready for input?
 *
 * Read off real screens rather than guessed. Two things have to be true:
 *
 *  - the **input box** is drawn (`❯`, or `│ >` on older builds) under a footer
 *    hint — "auto mode on (shift+tab to cycle)", "? for shortcuts", and so on.
 *    Without the footer, a bare `❯` could be any shell's prompt character;
 *  - **it is not mid-turn** — see `isBusy`.
 */
export function claudeIsWaiting(screen: string | null): boolean {
  if (!screen) return false;
  const prompt = /^\s*(❯|│\s*>)/m.test(screen);
  const footer =
    /shift\+tab to cycle|for shortcuts|auto mode|manual mode|bypass permissions|plan mode/i.test(
      screen,
    );
  return prompt && footer && !isBusy(screen);
}

/**
 * Which permission mode a Claude session is in, read off its own footer.
 *
 * The footer is where Claude states this ("⏵⏵ auto mode on (shift+tab to cycle)"),
 * and it is the only place the current mode is observable from outside the process
 * — `~/.claude/sessions` carries the mode the transcript last recorded, which is
 * not necessarily the mode it is in now.
 *
 * `null` means no Claude footer was found at all, not "default".
 *
 * **`manual` is the mode Claude used to draw as the bare ask-me-first default.** It
 * gets its own name because its footer says neither "shift+tab to cycle" nor "? for
 * shortcuts" — `⏸ manual mode on · ← 2 agents` and nothing else — so before it was
 * listed here it read as *no Claude on screen at all*, and `ensureAutoMode` gave up
 * on a null mode without pressing anything.
 */
export function permissionModeOf(screen: string | null): string | null {
  if (!screen) return null;
  if (/auto mode on/i.test(screen)) return "auto";
  if (/plan mode on/i.test(screen)) return "plan";
  if (/accept edits on/i.test(screen)) return "acceptEdits";
  if (/bypass(ing)? permissions on/i.test(screen)) return "bypassPermissions";
  if (/manual mode on/i.test(screen)) return "manual";
  // No "<x> mode on" banner and a prompt is Claude's normal, ask-me-first state.
  return claudeIsWaiting(screen) ? "default" : null;
}

/**
 * The order `shift+tab` cycles through, as of Claude v2.1.224.
 *
 * Not used to *count* presses — `ensureAutoMode` verifies after every press rather
 * than trusting an order, because the order has changed before. It is here so the
 * bound on the loop has a reason: four states means auto is at most three presses
 * away from any of them.
 */
export const MODE_CYCLE = ["manual", "acceptEdits", "plan", "auto"] as const;
