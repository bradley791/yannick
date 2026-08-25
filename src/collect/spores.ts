import { existsSync } from "node:fs";
import { join } from "node:path";
import { run } from "../sh.ts";

/**
 * Spores: isolated local stacks, one per slot, from the product repo's own tool.
 *
 * Reads `spore ls --json` and nothing else. The human listing is deliberately not
 * parsed as a fallback: its format is free to change, and a parser that matches
 * nothing reports "no spores" — which is the one answer that must never be invented.
 * A CLI too old to know the flag prints prose instead, and that is reported as
 * `failed`, because "could not ask" is not "none running".
 *
 * That is also why `status` exists rather than an empty array standing in for
 * everything. "No spores" and "could not ask" are different facts, and rule 1 says
 * the second must never be rendered as the first.
 */
export interface Spore {
  slot: number;
  slug: string;
  branch: string;
  worktree: string;
  /** The listing's own ✗ note — a dead spore still holding its slot. */
  problem: string | null;
  /** The command `spore ls` printed to free that slot. Carried, never invented. */
  fix: string | null;
  appUrl: string | null;
  ports: {
    backend?: number;
    gap?: number;
    postgres?: number;
    redis?: number;
    temporal?: number;
  };
  compose: string | null;
}

export interface SporesResult {
  spores: Spore[];
  /** Slugs whose manifest the tool could not read. Its own warning, passed through. */
  unreadable: string[];
  /**
   * `ok` — the tool ran and this is what it said.
   * `unavailable` — no checkout here has the tool; there is nothing to say.
   * `failed` — the tool exists and did not answer. Never render this as "none".
   */
  status: "ok" | "unavailable" | "failed";
  errors: string[];
}

const EMPTY = { spores: [], unreadable: [] };

/**
 * The listing, as data.
 *
 * Returns null for anything that is not the shape we expect — including the human
 * listing a CLI without `--json` prints — so the caller reports a failure rather than
 * an empty list. `bun run` echoes the command ahead of the program's own output, so
 * this finds the JSON rather than assuming stdout begins with it.
 */
export function parseSporeJson(stdout: string): { spores: Spore[]; unreadable: string[] } | null {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start === -1 || end <= start) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(stdout.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const list = (raw as { spores?: unknown }).spores;
  if (!Array.isArray(list)) return null;

  const spores: Spore[] = [];
  for (const entry of list) {
    const m = entry as Record<string, unknown>;
    const ports = (m.ports ?? {}) as Record<string, unknown>;
    const port = (k: string): number | undefined =>
      typeof ports[k] === "number" ? (ports[k] as number) : undefined;
    if (typeof m.slot !== "number" || typeof m.slug !== "string") return null;
    spores.push({
      slot: m.slot,
      slug: m.slug,
      branch: typeof m.branch === "string" ? m.branch : "",
      worktree: typeof m.worktreePath === "string" ? m.worktreePath : "",
      problem: typeof m.worktreeProblem === "string" ? m.worktreeProblem : null,
      // The human listing prints the destroy command; JSON callers can build it, but
      // this collector never invents one it was not given.
      fix: typeof m.destroyCommand === "string" ? m.destroyCommand : null,
      appUrl: port("frontend") ? `http://localhost:${port("frontend")}` : null,
      ports: {
        backend: port("backendHttp"),
        gap: port("gap"),
        postgres: port("postgres"),
        redis: port("redis"),
        temporal: port("temporal"),
      },
      compose: typeof m.composeProject === "string" ? m.composeProject : null,
    });
  }

  const broken = (raw as { unreadable?: unknown }).unreadable;
  const unreadable = Array.isArray(broken)
    ? broken
        .map((b) => (b as { slug?: unknown }).slug)
        .filter((x): x is string => typeof x === "string")
    : [];

  return { spores, unreadable };
}

/**
 * Which checkout to ask.
 *
 * Not simply the first one that has the script, which is what this did at first and
 * is a real bug rather than a tidiness point: every worktree carries its own copy of
 * the CLI at whatever revision its branch sits on. The first match is therefore
 * whichever worktree sorted earliest, and a worktree parked on a three-week-old
 * branch answers with a three-week-old CLI. That is exactly how this panel reported
 * "could not read spores" while `spore ls --json` worked perfectly in the checkout
 * the user was standing in.
 *
 * The canonical checkout is the one that tracks trunk, so it is the one asked. The
 * spore registry is machine-wide and every copy reports the same spores, so this is
 * only ever about which *code* answers — never about which answer is right.
 *
 * `hasTool` is injected so the choice is testable without a filesystem.
 */
export function pickSporeHome<T extends { path: string; orca: { isMain: boolean } | null }>(
  checkouts: readonly T[],
  hasTool: (path: string) => boolean = (p) => existsSync(join(p, "scripts/spore/cli.ts")),
): T | undefined {
  const able = checkouts.filter((c) => hasTool(c.path));
  return able.find((c) => c.orca?.isMain === true) ?? able[0];
}

/**
 * Requires `spore ls --json`. An older CLI ignores the flag and prints its listing,
 * which parses as nothing and is reported as `failed` — visibly broken beats quietly
 * empty. The message names the checkout it asked, because "the CLI predates the flag"
 * is unactionable when you have nine copies of the CLI and it will not say which one.
 */
export async function collectSpores(
  checkouts: readonly { path: string; orca: { isMain: boolean } | null }[],
): Promise<SporesResult> {
  const home = pickSporeHome(checkouts);
  if (!home) return { ...EMPTY, status: "unavailable", errors: [] };

  const r = await run(["bun", "run", "spore", "ls", "--json"], {
    cwd: home.path,
    timeoutMs: 30_000,
  });
  if (!r.ok) {
    return {
      ...EMPTY,
      status: "failed",
      errors: [
        `spore ls --json failed in ${home.path}: ${r.stderr.trim().slice(0, 160) || `exit ${r.code}`}`,
      ],
    };
  }

  const parsed = parseSporeJson(r.stdout);
  if (!parsed) {
    return {
      ...EMPTY,
      status: "failed",
      errors: [`spore ls --json returned no JSON in ${home.path} — that CLI predates the flag`],
    };
  }
  return { ...parsed, status: "ok", errors: [] };
}
