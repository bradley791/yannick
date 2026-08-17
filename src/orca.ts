import { orcaAvailable, orcaJson, shortBranch } from "./orcacli.ts";
import { activateApp, runOut, shellQuote } from "./sh.ts";
import { permissionModeOf } from "./screen.ts";

/**
 * Orca as a terminal. The second real driver, and the one that proved the seam.
 *
 * Only `terminal.ts` imports this. Everything Orca-but-not-terminal — repos,
 * worktrees, the JSON envelope — lives in `orcacli.ts`, which the collectors also
 * use.
 */

/**
 * How much of `--command` Orca delivers whole: 16 KiB.
 *
 * **Measured, not assumed**, the same way cmux's 1024 was: a 16377-byte command
 * arrives and runs; a 20037-byte one does not, leaving the fragment on the shell's
 * input line with no Enter — cmux's failure mode exactly, 16× further out. The
 * boundary sits on 16384, so that is the number. Deliberately not ARG_MAX, which
 * argv shares with the environment and would be a guess.
 */
export const COMMAND_LIMIT = 16384;

/**
 * Anything reaching `orca` has to look like a handle before it is a handle.
 *
 * Defence in depth, **not** a security gate, and the difference is worth stating so
 * nobody later mistakes it for one: no HTTP route accepts a terminal ref from the
 * browser. Every ref that reaches `focus()` or `send()` was produced by this
 * driver's own `windows()`. This exists so a bug upstream cannot turn into an argv
 * injection, not because untrusted input arrives here.
 */
const TERMINAL_HANDLE = /^term_[0-9A-Fa-f-]{36}$/;

export interface OrcaTerminal {
  ref: string;
  title: string;
  directory: string;
  branch: string | null;
}

interface RawTerminal {
  handle?: string;
  worktreePath?: string;
  branch?: string | null;
  title?: string;
  connected?: boolean;
  writable?: boolean;
  orphaned?: boolean;
  lastOutputAt?: number | null;
}

/**
 * Live terminals, **most recently active first**.
 *
 * The order is part of the contract rather than a nicety. Orca puts several
 * terminals in one worktree — at least a shell tab and an agent tab, and a freshly
 * created worktree also gets one running the repo's setup script — while
 * `windowFor` takes the first match on directory. Sorting connected-and-recent to
 * the front is what makes that the tab with Claude in it rather than a shell nobody
 * has typed in since Tuesday, or a `bun install` still running.
 */
export async function listTerminals(): Promise<OrcaTerminal[]> {
  const r = await orcaJson<{ terminals?: RawTerminal[] }>(["terminal", "list"]);
  if (!r.ok) return [];

  return (r.result.terminals ?? [])
    .filter((t): t is RawTerminal & { handle: string; worktreePath: string } =>
      Boolean(t.handle && t.worktreePath && t.orphaned !== true),
    )
    .sort(
      (a, b) =>
        Number(b.connected !== false && b.writable !== false) -
          Number(a.connected !== false && a.writable !== false) ||
        (b.lastOutputAt ?? 0) - (a.lastOutputAt ?? 0),
    )
    .map((t) => ({
      ref: t.handle,
      title: t.title ?? "",
      directory: t.worktreePath,
      branch: shortBranch(t.branch),
    }));
}

/** Would this command survive the trip to Orca whole? */
export function fitsInCommand(command: string): boolean {
  return new TextEncoder().encode(command).length <= COMMAND_LIMIT;
}

/**
 * Open a terminal on `cwd` and run `command` in it.
 *
 * Orca addresses a **worktree**, not a directory: `--worktree path:<dir>` resolves
 * only the exact worktree root, and a subdirectory returns `selector_not_found`
 * (verified). So the cwd is resolved to its worktree first and anything deeper
 * survives as a visible `cd` in front of the command, rather than being silently
 * dropped — a session that starts one directory up would look right and be wrong.
 *
 * A directory Orca does not manage is refused with the command handed back, which
 * is the manual driver's bargain and the honest answer: Orca cannot open a terminal
 * somewhere it has no worktree.
 */
export async function openTerminal(opts: {
  cwd: string;
  command?: string;
  name?: string;
}): Promise<{ ok: boolean; error?: string }> {
  if (opts.command && !fitsInCommand(opts.command)) {
    const size = new TextEncoder().encode(opts.command).length;
    return { ok: false, error: `command is ${size} bytes; orca delivers only ${COMMAND_LIMIT}` };
  }

  const root = await worktreeRootFor(opts.cwd);
  if (!root) {
    return {
      ok: false,
      error: `${opts.cwd} is not inside an Orca worktree — create one with \`orca worktree create\``,
    };
  }

  const command =
    opts.cwd === root
      ? opts.command
      : [`cd ${shellQuote(opts.cwd)}`, opts.command].filter(Boolean).join(" && ");

  const args = ["terminal", "create", "--worktree", `path:${root}`, "--focus"];
  if (opts.name) args.push("--title", opts.name);
  if (command) args.push("--command", command);

  const r = await orcaJson<Record<string, unknown>>(args, 20_000);
  if (!r.ok) return { ok: false, error: r.error };

  const activated = await activateApp("Orca");
  return activated.ok ? { ok: true } : { ok: true, error: activated.error };
}

/**
 * The worktree root containing `cwd`, by longest prefix.
 *
 * Asks git rather than Orca, for the same reason discovery does: Orca's
 * `worktree list` omits worktrees it did not create, and refusing to open a
 * terminal in one of those would be the hiding-work bug wearing a different hat.
 * `--show-toplevel` answers from inside any subdirectory of a worktree and names
 * the worktree, not the repo.
 */
async function worktreeRootFor(cwd: string): Promise<string | null> {
  const r = await orcaJson<{ worktree?: { path?: string } }>([
    "worktree",
    "show",
    "--worktree",
    `path:${cwd}`,
  ]);
  if (r.ok && r.result.worktree?.path) return r.result.worktree.path;

  // `worktree show` needs the exact root, so fall back to asking git which root
  // this cwd is in. This is the subdirectory case, and the unregistered one.
  const top = await runOut(["git", "-C", cwd, "rev-parse", "--show-toplevel"]);
  return top || null;
}

/** Bring a terminal's tab to the front, then the app. Same two steps as cmux. */
export async function focusTerminal(ref: string): Promise<{ ok: boolean; error?: string }> {
  if (!TERMINAL_HANDLE.test(ref)) return { ok: false, error: "invalid terminal handle" };

  const r = await orcaJson<Record<string, unknown>>(["terminal", "switch", "--terminal", ref]);
  if (!r.ok) return { ok: false, error: r.error };

  const activated = await activateApp("Orca");
  return activated.ok
    ? { ok: true }
    : { ok: true, error: `tab switched, but could not raise Orca: ${activated.error}` };
}

/**
 * Type text into a terminal and submit it.
 *
 * One call, unlike cmux's two: `--text` and `--enter` land together, so cmux's
 * "the task was typed but Enter did not arrive" half-failure cannot happen here.
 * The text is passed as argv, so nothing in it is re-parsed as a key sequence.
 */
export async function sendToTerminal(
  ref: string,
  text: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!TERMINAL_HANDLE.test(ref)) return { ok: false, error: "invalid terminal handle" };

  const r = await orcaJson<Record<string, unknown>>(
    ["terminal", "send", "--terminal", ref, "--text", text, "--enter"],
    10_000,
  );
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

/**
 * What a terminal currently shows.
 *
 * `tail` is the **rendered TUI**, not a scrollback stream — verified against a live
 * session, box-drawing rules and all — so the parsers in `screen.ts` read it with
 * no Orca-specific handling.
 */
export async function readScreen(ref: string, lines = 24): Promise<string | null> {
  if (!TERMINAL_HANDLE.test(ref)) return null;

  const r = await orcaJson<{ terminal?: { tail?: string[] } }>([
    "terminal",
    "read",
    "--terminal",
    ref,
    "--limit",
    String(lines),
  ]);
  if (!r.ok) return null;
  return (r.result.terminal?.tail ?? []).join("\n");
}

/**
 * Shift+tab, as the escape sequence rather than a key API.
 *
 * Orca's `terminal send` has `--text`, `--enter` and `--interrupt` and no arbitrary
 * key press, so this sends CSI Z — the backtab sequence — as text. Verified: it
 * cycles Claude's footer manual → accept edits → plan → auto.
 *
 * Chosen over `orca computer hotkey`, which would work too but types at whatever
 * has OS focus rather than at a handle. This is scoped to the terminal, so a focus
 * race cannot deliver the keystroke to the wrong window.
 */
const BACKTAB = "\u001b[Z";

/**
 * Put an already-running session into auto mode.
 *
 * Verifies after **every** press rather than counting them, because the cycle order
 * has changed before and a press that lands nowhere must not be mistaken for
 * progress. Four modes means auto is at most three presses away; the bound is four.
 */
export async function ensureAutoMode(
  ref: string,
  attempts = 4,
): Promise<{ ok: boolean; mode: string | null }> {
  if (!TERMINAL_HANDLE.test(ref)) return { ok: false, mode: null };

  let mode = permissionModeOf(await readScreen(ref));
  if (mode === null) return { ok: false, mode: null };

  for (let i = 0; i < attempts && mode !== "auto"; i++) {
    const pressed = await sendKeys(ref, BACKTAB);
    if (!pressed.ok) return { ok: false, mode };
    mode = permissionModeOf(await readScreen(ref));
  }
  return { ok: mode === "auto", mode };
}

/** Raw text with no Enter — a key sequence is not a submitted line. */
async function sendKeys(ref: string, keys: string): Promise<{ ok: boolean; error?: string }> {
  const r = await orcaJson<Record<string, unknown>>(
    ["terminal", "send", "--terminal", ref, "--text", keys],
    5_000,
  );
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

export { orcaAvailable as available };
