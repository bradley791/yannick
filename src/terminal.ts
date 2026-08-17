import { claudeIsWaiting, permissionModeOf } from "./screen.ts";
import {
  available as orcaAvailable,
  ensureAutoMode as orcaEnsureAutoMode,
  focusTerminal,
  listTerminals,
  openTerminal as orcaOpenTerminal,
  readScreen as orcaReadScreen,
  sendToTerminal,
  COMMAND_LIMIT as ORCA_COMMAND_LIMIT,
} from "./orca.ts";
import {
  ensureAutoMode as cmuxEnsureAutoMode,
  findWorkspaceFor,
  listWorkspaces,
  openTerminal,
  readScreen,
  selectWorkspace,
  sendToWorkspace,
  COMMAND_LIMIT as CMUX_COMMAND_LIMIT,
  type CmuxWorkspace,
} from "./cmux.ts";
import { runOut } from "./sh.ts";

/**
 * The one integration that is not the same for everyone.
 *
 * Graphite, GitHub, Linear and Claude Code's session files are fixed points: they
 * are what this tool is *about*. The terminal is not — cmux is one multiplexer
 * among several, and someone running tmux, iTerm or Ghostty on its own needs a
 * different implementation of exactly these six operations.
 *
 * So everything above this line talks to a `TerminalDriver` and nothing else
 * imports `cmux.ts`. To add tmux, write one of these; nothing in the routes, the
 * rules or the dashboard changes.
 *
 * Every method degrades rather than throws, because a missing multiplexer must
 * leave the queue itself working — the board is worth reading with no terminal
 * integration at all.
 */
export interface TerminalDriver {
  /** Shown in the UI and in errors, so a reader knows which driver answered. */
  readonly name: string;

  /** Is the tool actually installed and reachable? */
  available(): Promise<boolean>;

  /** Open windows, so a checkout can be matched to one. Empty when unsupported. */
  windows(): Promise<TerminalWindow[]>;

  /** The window whose directory is, or is inside, this checkout. */
  windowFor(checkoutPath: string, windows: TerminalWindow[]): TerminalWindow | null;

  /** Bring a window to the front. */
  focus(ref: string): Promise<Result>;

  /**
   * Open a new window on `cwd` and run `command` in it.
   *
   * `command` must be short enough for the driver to deliver whole; a driver that
   * truncates has to say so rather than run a fragment — see `COMMAND_LIMIT`.
   */
  open(opts: { cwd: string; command?: string; name?: string }): Promise<Result>;

  /** Type text into a window and submit it, for continuing a live session. */
  send(ref: string, text: string): Promise<Result>;

  /** What a window currently shows, for deciding whether it is safe to type into. */
  screen(ref: string, lines?: number): Promise<string | null>;

  /**
   * How many bytes of `open()`'s `command` this driver delivers whole.
   *
   * A driver property, not a constant, because the two real ones differ by 16×.
   * cmux's 1024 and Orca's 16384 were both *measured* the same way, after the same
   * symptom: over the limit the command arrives truncated **with its Enter
   * dropped**, so the fragment sits on the shell's input line — looking like it
   * ran, inside an unterminated quote.
   */
  readonly commandLimit: number;

  /**
   * Put an already-running session into auto mode, or say it cannot.
   *
   * Driver-specific because it needs a key press, and not every terminal has one:
   * there is no CLI for the permission mode of a *running* Claude
   * (`--permission-mode` only applies at startup), so the only route is pressing
   * what the footer says to press. A driver with no way to send shift+tab refuses,
   * and the caller starts a fresh session with `--permission-mode auto`, which
   * cannot miss.
   */
  ensureAutoMode(ref: string): Promise<{ ok: boolean; mode: string | null }>;
}

/**
 * Will this command survive the trip to *this* terminal whole?
 *
 * Takes the driver because the limit is the driver's. It used to be a bare
 * `fitsInCommand(command)` bound to cmux's 1024, which a second driver made simply
 * wrong — and which `handoffs.test.ts` was asserting by importing `cmux.ts`
 * directly, past the seam it is supposed to go through.
 */
export function fitsInCommand(
  command: string,
  driver: Pick<TerminalDriver, "commandLimit">,
): boolean {
  return commandBytes(command) <= driver.commandLimit;
}

export function commandBytes(command: string): number {
  return new TextEncoder().encode(command).length;
}

export interface TerminalWindow {
  ref: string;
  title: string;
  directory: string;
}

export interface Result {
  ok: boolean;
  error?: string;
}

/** cmux: the driver this was built against. */
export const cmuxDriver: TerminalDriver = {
  name: "cmux",
  available: async () => (await runOut(["/usr/bin/which", "cmux"])) !== null,
  windows: async () => (await listWorkspaces()).map(toWindow),
  windowFor: (checkoutPath, windows) => {
    const found = findWorkspaceFor(checkoutPath, windows.map(toWorkspace));
    return found ? toWindow(found) : null;
  },
  focus: selectWorkspace,
  open: openTerminal,
  send: sendToWorkspace,
  screen: readScreen,
  commandLimit: CMUX_COMMAND_LIMIT,
  ensureAutoMode: cmuxEnsureAutoMode,
};

/**
 * Orca: worktrees, and the terminals in them.
 *
 * `windowFor` is the same longest-prefix match cmux uses — Orca reports each
 * terminal's `worktreePath`, so the join key is unchanged. What differs is that
 * Orca puts several terminals in one worktree, which is why its `windows()` sorts
 * the live and recently-active ones first.
 */
export const orcaDriver: TerminalDriver = {
  name: "orca",
  available: orcaAvailable,
  windows: async () =>
    (await listTerminals()).map((t) => ({
      ref: t.ref,
      title: t.title,
      directory: t.directory,
    })),
  windowFor: (checkoutPath, windows) =>
    windows.find((w) => w.directory === checkoutPath) ??
    windows.find((w) => w.directory.startsWith(`${checkoutPath}/`)) ??
    null,
  focus: focusTerminal,
  open: orcaOpenTerminal,
  send: sendToTerminal,
  screen: orcaReadScreen,
  commandLimit: ORCA_COMMAND_LIMIT,
  ensureAutoMode: orcaEnsureAutoMode,
};

/**
 * No multiplexer: hand the command back instead of running it.
 *
 * Not a stub — it is the honest answer for anyone without a supported terminal.
 * Every hand-off already copies `command` to the clipboard when it cannot open a
 * window, so the whole feature still works with one paste, and the queue, the
 * grouping and the ranking are untouched.
 */
export const manualDriver: TerminalDriver = {
  name: "manual",
  available: async () => true,
  windows: async () => [],
  windowFor: () => null,
  focus: async () => ({ ok: false, error: "no terminal integration configured" }),
  open: async () => ({ ok: false, error: "no terminal integration — run it yourself" }),
  send: async () => ({ ok: false, error: "no terminal integration configured" }),
  screen: async () => null,
  // It types nothing, so it truncates nothing. A finite limit here would make the
  // hand-back path refuse to show you a long command — the one thing it is for.
  commandLimit: Number.POSITIVE_INFINITY,
  ensureAutoMode: async () => ({ ok: false, mode: null }),
};

const DRIVERS: Record<string, TerminalDriver> = {
  orca: orcaDriver,
  cmux: cmuxDriver,
  manual: manualDriver,
};

let resolved: TerminalDriver | null = null;

/**
 * The driver to use, decided once.
 *
 * `YANNICK_TERMINAL=cmux|manual` forces one; the default probes for cmux and falls
 * back to `manual`, so a fresh clone on someone else's machine starts working
 * rather than erroring.
 */
export async function terminal(): Promise<TerminalDriver> {
  if (resolved) return resolved;

  const wanted = process.env.YANNICK_TERMINAL;
  if (wanted && DRIVERS[wanted]) {
    resolved = DRIVERS[wanted]!;
    return resolved;
  }
  // Orca first: it is the one that also owns the worktrees the queue is built
  // from, so if both are installed it is the one holding the terminals that
  // matter. cmux stays a first-class fallback, and `YANNICK_TERMINAL=cmux` forces
  // it outright.
  //
  // Note this is decided ONCE per process. Starting Orca after yannick means
  // `manual` until `yannick restart` — already the documented workflow, since the
  // server is restarted after any change anyway.
  resolved = (await orcaDriver.available())
    ? orcaDriver
    : (await cmuxDriver.available())
      ? cmuxDriver
      : manualDriver;
  return resolved;
}

/** Test seam: forget the probe so a driver can be swapped in. */
export function useTerminal(driver: TerminalDriver | null): void {
  resolved = driver;
}

/**
 * Is a Claude session sitting at its prompt in this window, and in which mode?
 *
 * Screen-reading, unlike the operations above, is the same wherever the text comes
 * from: it is Claude's own output being parsed, so it lives in `screen.ts` and is
 * re-exported here.
 *
 * **Both** parsers go through the seam. `permissionModeOf` used not to, which is
 * why `handoff.test.ts` reached into `cmux.ts` for it — a test importing a driver
 * to check something no driver owns.
 */
export { claudeIsWaiting, permissionModeOf };

function toWindow(w: CmuxWorkspace): TerminalWindow {
  return { ref: w.ref, title: w.title, directory: w.directory };
}

function toWorkspace(w: TerminalWindow): CmuxWorkspace {
  return { ...w, selected: false };
}
