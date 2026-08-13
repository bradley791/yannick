/**
 * Every collector shells out, and no collector may take the whole snapshot down.
 * These helpers always resolve; failure is a value, never an exception.
 */

export interface RunResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

export async function run(
  cmd: string[],
  opts: { cwd?: string; timeoutMs?: number } = {},
): Promise<RunResult> {
  const { cwd, timeoutMs = 15_000 } = opts;
  try {
    const proc = Bun.spawn(cmd, {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      // Never inherit stdin — a subprocess that prompts would hang the collector.
      stdin: "ignore",
    });

    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);

    return { ok: code === 0, code, stdout, stderr };
  } catch (err) {
    return {
      ok: false,
      code: -1,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}

/** stdout trimmed, or null when the command failed. */
export async function runOut(
  cmd: string[],
  opts: { cwd?: string; timeoutMs?: number } = {},
): Promise<string | null> {
  const r = await run(cmd, opts);
  return r.ok ? r.stdout.trim() : null;
}

/**
 * One shell word, safely.
 *
 * `run()` takes argv and never needs this, but a command *typed into a terminal*
 * (cmux `--command`) is a shell string, and a prompt full of prose is exactly the
 * kind of argument that breaks — or worse, runs — when it is pasted raw. Single
 * quotes suspend every shell metacharacter; the only thing needing an escape is a
 * single quote itself.
 */
export function shellQuote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/** Is this pid alive? `kill -0` semantics without spawning anything. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means it exists but isn't ours; that still counts as alive.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
