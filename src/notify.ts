import { run, runOut } from "./sh.ts";

/**
 * Tell the user something happened while they were not looking.
 *
 * Best-effort by construction, and treated that way everywhere: `watch.log` and the
 * dashboard panel are the record, this is only the tap on the shoulder. Nothing
 * decides anything based on whether it worked.
 *
 * Local display only, so it may name a checkout or a branch freely — unlike
 * anything outbound, which takes a `Scrubbed` string.
 */
export interface Notification {
  title: string;
  body: string;
  /** Opened when the notification is clicked, where the channel supports it. */
  url?: string;
}

let cachedNotifier: string | null | undefined;

async function terminalNotifier(): Promise<string | null> {
  if (cachedNotifier === undefined) {
    cachedNotifier = await runOut(["/usr/bin/which", "terminal-notifier"]);
  }
  return cachedNotifier;
}

export async function notify(n: Notification): Promise<{ via: string }> {
  const notifier = await terminalNotifier();
  if (notifier) {
    const args = [notifier, "-title", n.title, "-message", n.body];
    if (n.url) args.push("-open", n.url);
    const r = await run(args, { timeoutMs: 5_000 });
    if (r.ok) return { via: "terminal-notifier" };
  }

  // Posts as "Script Editor" and is dropped silently if that app has no Notification
  // permission — which is exactly why this is a fallback and not the contract.
  const script = `display notification ${osaString(n.body)} with title ${osaString(n.title)}`;
  const r = await run(["osascript", "-e", script], { timeoutMs: 5_000 });
  if (r.ok) return { via: "osascript" };

  return { via: "none" };
}

/** AppleScript string literal: only backslash and double quote need escaping. */
function osaString(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
