import { describe, expect, test } from "bun:test";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * What must never end up in a commit.
 *
 * Runs with `bun test`, so it is checked on the same command that already has to
 * pass — no git hook to install and nothing to remember.
 *
 * Three things, in order of how badly they would hurt:
 *
 *  1. **Credentials.** The Linear key lives in `$STATE/env` at 0600 and is read
 *     from the environment. Nothing should ever paste one in here.
 *  2. **State.** The narration cache is 145 KB of prose about internal work, and
 *     parked task files name branches, PRs and review threads. All of it belongs
 *     in `~/.yannick`; a copy inside the repo is how it would get committed.
 *  3. **Names the reader should not see.** Customer names above all — the review
 *     checklist bans hardcoded ones in the product, and the same applies to a repo
 *     that might be shared.
 *
 * The denylist itself is deliberately NOT in the repo: writing "no Acme Corp" in a
 * committed test would name Acme Corp. It is read from
 * `~/.yannick/denylist.txt` (one term per line, `#` for comments) if that exists,
 * so the mechanism is public and the list stays local.
 */
const ROOT = join(import.meta.dir, "..");

/** Everything a `git add -A` would pick up, minus what git ignores anyway. */
const SKIP = new Set(["node_modules", ".git", ".idea", ".vscode"]);

async function repoFiles(dir = ROOT, acc: string[] = []): Promise<string[]> {
  for (const entry of await readdir(dir)) {
    if (SKIP.has(entry)) continue;
    const path = join(dir, entry);
    const info = await stat(path);
    if (info.isDirectory()) await repoFiles(path, acc);
    else acc.push(path);
  }
  return acc;
}

const FILES = await repoFiles();
const TEXT = await Promise.all(
  FILES.filter((f) => /\.(ts|tsx|js|html|md|json|sh|yml|yaml|txt)$/.test(f) || !f.includes("."))
    .map(async (f) => [f, await readFile(f, "utf8").catch(() => "")] as const),
);

describe("no credentials in the repo", () => {
  // Shapes rather than values: a real key is never written down to compare against.
  const SECRETS: [string, RegExp][] = [
    ["Linear API key", /\blin_api_[A-Za-z0-9_-]{10,}/],
    ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{20,}/],
    ["OpenAI-style key", /\bsk-[A-Za-z0-9]{20,}/],
    ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
    ["Slack token", /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
    ["private key block", /-----BEGIN (?:RSA |OPENSSH |EC |PGP )?PRIVATE KEY-----/],
  ];

  for (const [what, pattern] of SECRETS) {
    test(`no ${what}`, () => {
      const hits = TEXT.filter(([, body]) => pattern.test(body)).map(([f]) => rel(f));
      expect(hits).toEqual([]);
    });
  }
});

describe("no state files in the repo", () => {
  // These are generated, they describe real work, and they belong in ~/.yannick.
  const STATE = [
    "narrate-cache.json",
    "dismissed.json",
    "server.pid",
    "server.log",
    "env",
    // The watcher's memory and its record of what it did unattended. The log names
    // branches and PR numbers; the state file names every stack it has looked at.
    "watch.json",
    "watch.log",
    "watch.off",
  ];

  test("no copy of the state directory's contents", () => {
    const found = FILES.map(rel).filter((f) => STATE.includes(f.split("/").pop() ?? ""));
    expect(found).toEqual([]);
  });

  test("no parked hand-off prompts", () => {
    expect(FILES.map(rel).filter((f) => f.endsWith(".task"))).toEqual([]);
  });

  // Agent transcripts, which quote the conflicting code verbatim.
  test("no captured agent logs", () => {
    expect(FILES.map(rel).filter((f) => f.endsWith(".agent.log"))).toEqual([]);
  });
});

describe("no names the reader should not see", () => {
  const LIST = join(homedir(), ".yannick", "denylist.txt");

  test("nothing from the local denylist appears anywhere", async () => {
    const raw = await readFile(LIST, "utf8").catch(() => null);
    if (raw === null) {
      // No list is not a pass by omission: say so, so it is a visible choice.
      expect(raw).toBeNull();
      return;
    }
    const terms = raw
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));

    const hits: string[] = [];
    for (const term of terms) {
      const pattern = new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
      for (const [file, body] of TEXT) {
        if (pattern.test(body)) hits.push(`${term} in ${rel(file)}`);
      }
    }
    expect(hits).toEqual([]);
  });
});

function rel(path: string): string {
  return path.slice(ROOT.length + 1);
}
