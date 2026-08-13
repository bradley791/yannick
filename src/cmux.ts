import { run, runOut } from "./sh.ts";

/**
 * cmux is used for exactly one thing: jumping to the workspace that already has
 * a checkout open. It is never a source of truth — the session files, git,
 * GitHub, and Linear are. If cmux isn't running, everything else still works and
 * the jump degrades to a `cd` command.
 */
export interface CmuxWorkspace {
  ref: string;
  title: string;
  /** The join key. Deliberately NOT the title: cmux's "green" workspace points
   *  at <repo>, so matching on color name would mis-route the jump. */
  directory: string;
  selected: boolean;
}

export async function listWorkspaces(): Promise<CmuxWorkspace[]> {
  const out = await runOut(["cmux", "workspace", "list", "--json"], { timeoutMs: 5_000 });
  if (!out) return [];

  try {
    const parsed = JSON.parse(out) as {
      workspaces?: {
        ref?: string;
        title?: string;
        current_directory?: string;
        selected?: boolean;
      }[];
    };
    return (parsed.workspaces ?? [])
      .filter((w) => w.ref && w.current_directory)
      .map((w) => ({
        ref: w.ref!,
        title: w.title ?? "",
        directory: w.current_directory!,
        selected: w.selected === true,
      }));
  } catch {
    return [];
  }
}

/** Anything reaching cmux over HTTP has to look like a ref before it is a ref. */
const WORKSPACE_REF = /^(workspace:\d+|[0-9A-Fa-f-]{36})$/;

/** The workspace whose directory is, or is inside, this checkout. */
export function findWorkspaceFor(
  checkoutPath: string,
  workspaces: CmuxWorkspace[],
): CmuxWorkspace | null {
  return (
    workspaces.find((w) => w.directory === checkoutPath) ??
    workspaces.find((w) => w.directory.startsWith(`${checkoutPath}/`)) ??
    null
  );
}

/**
 * Focus a workspace and bring cmux to the front.
 *
 * Two steps, because they do different things. `cmux workspace select` changes
 * which workspace is active *inside* cmux but leaves macOS focus wherever it
 * was — click Jump from Chrome and nothing appears to happen.
 *
 * `cmux focus-window` does eventually raise the app, but measured at ~1300ms,
 * which reads as broken. `open -a` is the OS's own activation path and lands in
 * ~100ms, so that is what actually raises the window.
 *
 * This is the only cmux mutation in the system: it changes which window is in
 * front and nothing else — no repo is touched, nothing goes outbound.
 */
export async function selectWorkspace(ref: string): Promise<{ ok: boolean; error?: string }> {
  // Guard the ref shape rather than interpolating whatever arrives over HTTP.
  if (!WORKSPACE_REF.test(ref)) {
    return { ok: false, error: "invalid workspace ref" };
  }

  const selected = await run(["cmux", "workspace", "select", ref], { timeoutMs: 5_000 });
  if (!selected.ok) {
    return { ok: false, error: selected.stderr.trim().slice(0, 200) || "cmux select failed" };
  }

  // Select first, activate second, so the right workspace is already showing
  // when the window comes forward.
  const activated = await activateCmux();
  return activated.ok
    ? { ok: true }
    : { ok: true, error: `workspace selected, but could not raise cmux: ${activated.error}` };
}

/**
 * Open a new cmux workspace in `cwd`, optionally running a command in it.
 *
 * `--command` sends text plus Enter, so whatever is passed executes in a
 * terminal the user is looking at — they can see it and interrupt it. The
 * orchestrator itself never runs git; it opens the terminal and types.
 */
/**
 * How much of `--command` cmux actually delivers: 1024 bytes.
 *
 * Measured, not guessed. A 1400-byte command arrives **cut to 1024 bytes and
 * missing its Enter**, so the fragment sits on the shell's input line, never runs,
 * and — since our commands end in a quoted prompt — is left with an unterminated
 * quote. That is what "I hit resolve comments and nothing happened" was.
 *
 * `cmux send` has no such limit: 6000 bytes arrive intact, so continuing an open
 * session was never affected. This applies only to opening a terminal *with* a
 * command, which is why long prompts go through a file instead.
 */
export const COMMAND_LIMIT = 1024;

/** Would this command survive the trip to cmux whole? */
export function fitsInCommand(command: string): boolean {
  return new TextEncoder().encode(command).length <= COMMAND_LIMIT;
}

export async function openTerminal(opts: {
  cwd: string;
  command?: string;
  name?: string;
}): Promise<{ ok: boolean; error?: string }> {
  // Never type a fragment. A truncated command is worse than none: it looks like
  // it ran, and the shell is left mid-quote.
  if (opts.command && !fitsInCommand(opts.command)) {
    return {
      ok: false,
      error: `command is ${new TextEncoder().encode(opts.command).length} bytes; cmux delivers only ${COMMAND_LIMIT}`,
    };
  }

  const args = ["cmux", "new-workspace", "--cwd", opts.cwd, "--focus", "true"];
  if (opts.name) args.push("--name", opts.name);
  if (opts.command) args.push("--command", opts.command);

  const r = await run(args, { timeoutMs: 10_000 });
  if (!r.ok) {
    return { ok: false, error: r.stderr.trim().slice(0, 200) || "cmux new-workspace failed" };
  }
  const activated = await activateCmux();
  return activated.ok ? { ok: true } : { ok: true, error: activated.error };
}

/** What a workspace's active surface currently shows, or null if cmux won't say. */
export async function readScreen(ref: string, lines = 24): Promise<string | null> {
  if (!WORKSPACE_REF.test(ref)) return null;
  return runOut(["cmux", "read-screen", "--workspace", ref, "--lines", String(lines)], {
    timeoutMs: 5_000,
  });
}

/**
 * Is a Claude session on this screen sitting at its prompt, ready for input?
 *
 * Read off real screens rather than guessed. Two things have to be true:
 *
 *  - the **input box** is drawn (`❯`, or `│ >` on older builds) under a footer
 *    hint — "auto mode on (shift+tab to cycle)", "? for shortcuts", and so on.
 *    Without the footer, a bare `❯` could be any shell's prompt character;
 *  - **no interrupt hint.** This is the part that is easy to get wrong: the input
 *    box is drawn *while a turn is running* too, because you can type ahead. The
 *    only on-screen difference is "esc to interrupt", so that is what separates
 *    "waiting for you" from "busy".
 *
 * A false negative just means a new terminal is opened instead. A false positive
 * would type a task into a shell, so the test errs toward saying no.
 */
export function claudeIsWaiting(screen: string | null): boolean {
  if (!screen) return false;
  const prompt = /^\s*(❯|│\s*>)/m.test(screen);
  const footer = /shift\+tab to cycle|for shortcuts|auto mode|bypass permissions|plan mode/i.test(
    screen,
  );
  const busy = /esc to interrupt/i.test(screen);
  return prompt && footer && !busy;
}

/**
 * Which permission mode a Claude session is in, read off its own footer.
 *
 * The footer is where Claude states this ("⏵⏵ auto mode on (shift+tab to
 * cycle)"), and it is the only place the current mode is observable from outside
 * the process — `~/.claude/sessions` carries the mode the transcript last
 * recorded, which is not necessarily the mode it is in now.
 *
 * `null` means no Claude footer was found at all, not "default".
 */
export function permissionModeOf(screen: string | null): string | null {
  if (!screen) return null;
  if (/auto mode on/i.test(screen)) return "auto";
  if (/plan mode on/i.test(screen)) return "plan";
  if (/accept edits on/i.test(screen)) return "acceptEdits";
  if (/bypass(ing)? permissions on/i.test(screen)) return "bypassPermissions";
  // No "<x> mode on" banner and a prompt is Claude's normal, ask-me-first state.
  return claudeIsWaiting(screen) ? "default" : null;
}

/**
 * Put an open session into auto mode, by pressing what its own footer says to
 * press.
 *
 * There is no CLI for the mode of a *running* session — `--permission-mode` only
 * applies at startup — so this cycles with shift+tab and **verifies after every
 * press** rather than counting on an order. It stops the moment the footer says
 * auto, and gives up rather than pressing forever; the caller then starts a fresh
 * session with `--permission-mode auto`, which cannot miss.
 */
export async function ensureAutoMode(
  ref: string,
  attempts = 4,
): Promise<{ ok: boolean; mode: string | null }> {
  if (!WORKSPACE_REF.test(ref)) return { ok: false, mode: null };

  let mode = permissionModeOf(await readScreen(ref));
  if (mode === null) return { ok: false, mode: null };

  for (let i = 0; i < attempts && mode !== "auto"; i++) {
    const pressed = await run(["cmux", "send-key", "--workspace", ref, "--", "shift+tab"], {
      timeoutMs: 5_000,
    });
    if (!pressed.ok) return { ok: false, mode };
    mode = permissionModeOf(await readScreen(ref));
  }
  return { ok: mode === "auto", mode };
}

/**
 * Type `text` into a workspace's active surface and submit it.
 *
 * Used to continue a Claude session that is already open on the right branch
 * rather than starting a second one beside it. `cmux send` reads `\n`, `\r` and
 * `\t` as key presses, so a task containing a backslash could submit itself
 * halfway through — the task builders never emit one, and a test holds that.
 */
export async function sendToWorkspace(
  ref: string,
  text: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!WORKSPACE_REF.test(ref)) return { ok: false, error: "invalid workspace ref" };

  const typed = await run(["cmux", "send", "--workspace", ref, "--", text], { timeoutMs: 10_000 });
  if (!typed.ok) {
    return { ok: false, error: typed.stderr.trim().slice(0, 200) || "cmux send failed" };
  }

  // Separate call rather than a "\n" in the text: submitting is a key press, not
  // a character, and this way prose can never be read as an escape sequence.
  const submitted = await run(["cmux", "send-key", "--workspace", ref, "--", "enter"], {
    timeoutMs: 5_000,
  });
  if (!submitted.ok) {
    return {
      ok: false,
      error: "the task was typed into the session but Enter did not land — submit it yourself",
    };
  }
  return { ok: true };
}

/** Bring the cmux app to the front via macOS, not via cmux's own focus call. */
async function activateCmux(): Promise<{ ok: boolean; error?: string }> {
  const byName = await run(["open", "-a", "cmux"], { timeoutMs: 5_000 });
  if (byName.ok) return { ok: true };

  // `open -a <name>` depends on Launch Services knowing the app. Fall back to
  // the bundle that owns the cmux binary actually on PATH.
  const which = await runOut(["/usr/bin/which", "cmux"]);
  const bundle = which?.match(/^(.*\.app)\//)?.[1];
  if (bundle) {
    const byPath = await run(["open", "-a", bundle], { timeoutMs: 5_000 });
    if (byPath.ok) return { ok: true };
    return { ok: false, error: byPath.stderr.trim().slice(0, 150) };
  }

  return { ok: false, error: byName.stderr.trim().slice(0, 150) || "cmux app not found" };
}
