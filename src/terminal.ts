import {
  claudeIsWaiting,
  ensureAutoMode,
  findWorkspaceFor,
  listWorkspaces,
  openTerminal,
  readScreen,
  selectWorkspace,
  sendToWorkspace,
  fitsInCommand,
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
};

const DRIVERS: Record<string, TerminalDriver> = {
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
  resolved = (await cmuxDriver.available()) ? cmuxDriver : manualDriver;
  return resolved;
}

/** Test seam: forget the probe so a driver can be swapped in. */
export function useTerminal(driver: TerminalDriver | null): void {
  resolved = driver;
}

/**
 * Is a Claude session sitting at its prompt in this window, and in which mode?
 *
 * Screen-reading, unlike the six operations above, is the same wherever the text
 * comes from: it is Claude's own output being parsed, so it lives here rather than
 * in a driver.
 */
export { claudeIsWaiting, ensureAutoMode };

/**
 * Will a command survive the trip to the terminal whole?
 *
 * cmux delivers 1024 bytes of `--command` and silently drops the rest along with
 * the Enter, so a long prompt has to travel in a file. Re-exported through the seam
 * because it is a property of the *driver*, and another one will have its own.
 */
export { fitsInCommand };

function toWindow(w: CmuxWorkspace): TerminalWindow {
  return { ref: w.ref, title: w.title, directory: w.directory };
}

function toWorkspace(w: TerminalWindow): CmuxWorkspace {
  return { ...w, selected: false };
}
