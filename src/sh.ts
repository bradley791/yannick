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
  opts: { cwd?: string; timeoutMs?: number; env?: Record<string, string | undefined> } = {},
): Promise<RunResult> {
  const { cwd, timeoutMs = 15_000, env } = opts;
  try {
    const proc = Bun.spawn(cmd, {
      cwd,
      // Inherits this process's environment unless a caller replaces it. A caller
      // that hands work to an agent should: there is no reason for a subprocess
      // resolving merge conflicts to be holding the Linear API key.
      ...(env ? { env } : {}),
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

/**
 * Bring a macOS app to the front.
 *
 * Every terminal driver needs this, and for the same measured reason: a
 * multiplexer's own "select this tab" call changes what is showing *inside* the
 * app but leaves OS focus where it was, so clicking Jump from Chrome appears to do
 * nothing. `open -a` is the OS's own activation path and lands in ~100ms, where the
 * in-app focus call measured ~1300ms and read as broken.
 *
 * `open -a <name>` depends on Launch Services knowing the app, so it falls back to
 * the bundle that owns the binary actually on PATH — which resolves both
 * `/Applications/cmux.app` and `/Applications/Orca.app`.
 */
export async function activateApp(
  name: string,
  binary = name.toLowerCase(),
): Promise<{ ok: boolean; error?: string }> {
  const byName = await run(["open", "-a", name], { timeoutMs: 5_000 });
  if (byName.ok) return { ok: true };

  const which = await runOut(["/usr/bin/which", binary]);
  const bundle = which?.match(/^(.*\.app)\//)?.[1];
  if (bundle) {
    const byPath = await run(["open", "-a", bundle], { timeoutMs: 5_000 });
    if (byPath.ok) return { ok: true };
    return { ok: false, error: byPath.stderr.trim().slice(0, 150) };
  }

  return { ok: false, error: byName.stderr.trim().slice(0, 150) || `${name} app not found` };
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
