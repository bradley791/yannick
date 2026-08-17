import type {
  ClaudeSession,
  LinearIssue,
  PortBlock,
  PullRequest,
  SessionStatus,
} from "./types.ts";
import { checkoutLabel, type Stream } from "./join.ts";
import { blockedLabel, type BlockedItem } from "./blocked.ts";
import type { Attention, CtaVerb, Urgency } from "./cta/types.ts";

const C = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
};

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string, s: string) => (useColor ? `${code}${s}${C.reset}` : s);

export const dim = (s: string) => paint(C.dim, s);
export const bold = (s: string) => paint(C.bold, s);

/** Status is the single most load-bearing signal, so it gets a distinct color
 *  each — `waiting` in particular means you are the blocker. */
export function statusChip(status: SessionStatus): string {
  switch (status) {
    case "waiting":
      return paint(C.magenta + C.bold, "WAITING");
    case "idle":
      return paint(C.yellow, "idle");
    case "busy":
      return paint(C.green, "busy");
    case "shell":
      return paint(C.cyan, "shell");
    default:
      return dim("unknown");
  }
}

export function relTime(ms: number | null): string {
  if (!ms) return "—";
  const secs = Math.round((Date.now() - ms) / 1000);
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/** Visible width, ignoring ANSI escapes, so padding survives coloring. */
function width(s: string): number {
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

function pad(s: string, n: number): string {
  const w = width(s);
  return w >= n ? s : s + " ".repeat(n - w);
}

export function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return `${s.slice(0, Math.max(0, n - 1))}…`;
}

/** Compact PR state: number, CI, review, mergeability, unresolved threads. */
export function prChip(pr: PullRequest | null): string {
  if (!pr) return dim("—");

  const parts: string[] = [`#${pr.number}`];

  switch (pr.ci) {
    case "FAILURE":
    case "ERROR":
      parts.push(paint(C.red, "ci✗"));
      break;
    case "PENDING":
      parts.push(paint(C.yellow, "ci…"));
      break;
    case "SUCCESS":
      parts.push(paint(C.green, "ci✓"));
      break;
    default:
      break;
  }

  if (pr.reviewDecision === "APPROVED") parts.push(paint(C.green, "approved"));
  else if (pr.reviewDecision === "CHANGES_REQUESTED") parts.push(paint(C.red, "changes"));

  // "behind" is deliberately not shown: it never blocks a merge here, so it is
  // noise on every row.
  if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") {
    parts.push(paint(C.red + C.bold, "CONFLICT"));
  }

  const owedToMe = pr.unresolvedThreads.filter((t) => t.owed === "me").length;
  if (owedToMe > 0) parts.push(paint(C.magenta + C.bold, `${owedToMe}◀`));
  else if (pr.unresolvedThreads.length > 0) {
    parts.push(dim(`${pr.unresolvedThreads.length} open`));
  }

  if (pr.isDraft) parts.push(dim("draft"));
  return parts.join(" ");
}

export function renderStreams(streams: Stream[], orphans: ClaudeSession[]): string {
  const out: string[] = [];
  out.push(bold("STREAMS"));

  const rows = streams.map((s) => {
    const { checkout, session, ticket, pr, stack } = s;
    const flags: string[] = [];

    return {
      // Orca's label, not the directory: a worktree basename is the branch slug,
      // and a 66-character one would set this column's width for every row.
      name: truncate(checkoutLabel(checkout), 24),
      ticket: ticket ?? dim("—"),
      branch: truncate(checkout.branch ?? "detached", 40),
      status: session ? statusChip(session.status) : dim("no session"),
      activity: session ? relTime(session.lastActivityAt) : dim("—"),
      dirty:
        checkout.dirtyCount > 0
          ? paint(C.yellow, `${checkout.dirtyCount} dirty`)
          : dim("clean"),
      pr: [prChip(pr), ...flags].join(" "),
      title: session?.title ? dim(truncate(session.title, 40)) : "",
    };
  });

  const w = {
    name: Math.max(4, ...rows.map((r) => width(r.name))),
    ticket: Math.max(6, ...rows.map((r) => width(r.ticket))),
    branch: Math.max(6, ...rows.map((r) => width(r.branch))),
    status: Math.max(6, ...rows.map((r) => width(r.status))),
    activity: Math.max(8, ...rows.map((r) => width(r.activity))),
    dirty: Math.max(5, ...rows.map((r) => width(r.dirty))),
    pr: Math.max(2, ...rows.map((r) => width(r.pr))),
  };

  for (const r of rows) {
    out.push(
      "  " +
        [
          pad(bold(r.name), w.name),
          pad(r.ticket, w.ticket),
          pad(r.branch, w.branch),
          pad(r.status, w.status),
          pad(r.activity, w.activity),
          pad(r.dirty, w.dirty),
          pad(r.pr, w.pr),
          r.title,
        ].join("  "),
    );
  }

  if (orphans.length) {
    out.push("");
    out.push(bold("SESSIONS OUTSIDE A CHECKOUT"));
    for (const s of orphans) {
      out.push(
        `  ${pad(statusChip(s.status), 18)} ${pad(relTime(s.lastActivityAt), 10)} ${dim(s.cwd)}  ${s.title ? truncate(s.title, 50) : ""}`,
      );
    }
  }

  return out.join("\n");
}

export function renderPortBlocks(blocks: PortBlock[]): string {
  if (blocks.length === 0) return `${bold("PORTS")}\n  ${dim("nothing listening")}`;

  const out: string[] = [bold("PORTS")];
  for (const b of blocks) {
    const owners = b.owners.length ? b.owners.map(shortPath) : [dim("unattributed")];
    const label = b.contended
      ? paint(C.red + C.bold, `block ${b.index} CONTENDED`)
      : `block ${b.index}`;
    out.push(
      `  ${pad(label, 26)} ${b.listeners.length} listener(s)  ${owners.join(", ")}`,
    );
    if (b.contended) {
      out.push(
        `    ${paint(C.red, "→ one instance's ports span two checkouts; the app may be serving mixed code")}`,
      );
      for (const l of b.listeners) {
        out.push(
          `      ${pad(String(l.port), 6)} pid ${pad(String(l.pid), 7)} ${dim(shortPath(l.checkout ?? l.cwd ?? "?"))}`,
        );
      }
    }
  }
  return out.join("\n");
}

function shortPath(p: string): string {
  return p.replace(/^\/Users\/[^/]+\/source\//, "");
}

export function renderPullRequests(prs: PullRequest[]): string {
  const mine = prs.filter((p) => p.role === "mine");
  const toReview = prs.filter((p) => p.role === "toReview");
  const out: string[] = [];

  out.push(bold(`MY PRS (${mine.length})`));
  if (mine.length === 0) out.push(`  ${dim("none open")}`);
  for (const pr of sortPrs(mine)) {
    out.push(`  ${pad(prChip(pr), 42)} ${truncate(pr.title, 62)}`);
    out.push(`      ${dim(pr.graphiteUrl)}`);
    for (const t of pr.unresolvedThreads.filter((x) => x.owed === "me")) {
      const who = t.lastCommentBy ?? "someone";
      out.push(
        `      ${paint(C.magenta, "◀")} ${who} on ${dim(t.path ?? "the PR")}${t.isOutdated ? dim(" (outdated)") : ""}`,
      );
    }
  }

  out.push("");
  out.push(bold(`AWAITING MY REVIEW (${toReview.length})`));
  if (toReview.length === 0) out.push(`  ${dim("none")}`);
  for (const pr of sortPrs(toReview)) {
    out.push(
      `  ${pad(`#${pr.number}`, 8)} ${pad(dim(pr.author), 20)} ${truncate(pr.title, 58)}`,
    );
    out.push(`      ${dim(pr.graphiteUrl)}`);
  }

  return out.join("\n");
}

/** Broken first, then blocked-on-me, then the rest by recency. */
function sortPrs(prs: PullRequest[]): PullRequest[] {
  const score = (p: PullRequest) => {
    let s = 0;
    if (p.ci === "FAILURE" || p.ci === "ERROR") s += 4;
    if (p.mergeable === "CONFLICTING") s += 4;
    if (p.unresolvedThreads.some((t) => t.owed === "me")) s += 2;
    if (p.reviewDecision === "CHANGES_REQUESTED") s += 2;
    return s;
  };
  return [...prs].sort(
    (a, b) => score(b) - score(a) || b.updatedAt.localeCompare(a.updatedAt),
  );
}

const URGENCY_COLOR: Record<Urgency, string> = {
  now: C.red + C.bold,
  soon: C.yellow,
  later: C.dim,
};

const VERB_LABEL: Record<CtaVerb, string> = {
  REVIEW_PLAN: "REVIEW PLAN",
  UNBLOCK_CLAUDE: "UNBLOCK",
  RESUME_CLAUDE: "RESUME",
  WRITE_CODE: "WRITE CODE",
  COMMENT_LINEAR: "LINEAR",
  REVIEW_PR: "REVIEW PR",
  FIX_CI: "FIX CI",
  RESOLVE_CONFLICT: "CONFLICT",
  MERGE: "MERGE",
  FINISH_DRAFT: "DRAFT",
  START_TICKET: "START",
  RECONCILE: "RECONCILE",
  PORT_CONFLICT: "PORTS",
};

/**
 * The imperative queue. This is the product: every line says what to do, and
 * names the artifact to open.
 */
/** 1–10 importance. Colour tracks the number so the eye sorts before reading. */
export function rankBadge(rank: number): string {
  const label = String(rank).padStart(2, " ");
  if (rank >= 8) return paint(C.red + C.bold, label);
  if (rank >= 6) return paint(C.yellow + C.bold, label);
  if (rank >= 4) return paint(C.blue, label);
  return dim(label);
}

export function renderQueue(items: Attention[], limit = 7): string {
  if (items.length === 0) {
    return `${bold("NEXT")}\n  ${paint(C.green, "Nothing is waiting on you.")}`;
  }

  const out: string[] = [bold(`NEXT (${items.length})`)];
  const shown = items.slice(0, limit);

  for (const [i, item] of shown.entries()) {
    const chip = paint(URGENCY_COLOR[item.urgency], `[${VERB_LABEL[item.verb]}]`);
    out.push("");
    // A session mid-turn on this branch: say so before the instruction, or the
    // line reads as work nobody has touched.
    const wip = item.working ? `${paint(C.cyan, "◌ wip")} ` : "";
    out.push(`  ${rankBadge(item.rank)} ${chip} ${wip}${bold(item.headline)}`);
    // Which change this is about: the PR's own title, under the instruction.
    if (item.subtitle) out.push(`     ${dim(item.subtitle)}`);
    out.push(`     ${dim(item.detail)}`);
    for (const step of item.suggestedSteps) {
      out.push(`     ${paint(C.cyan, "→")} ${step}`);
    }
    const refs = [
      item.ticket,
      item.pr ? `#${item.pr}` : null,
      // Grouped cards list each member's link instead of one artifact URL.
      ...(item.links?.length
        ? item.links.map((l) => l.url)
        : [item.artifact.ref.startsWith("http") ? item.artifact.ref : null]),
    ].filter(Boolean);
    if (refs.length) out.push(`     ${dim(refs.join("  "))}`);
    if (item.jump) out.push(`     ${dim(item.jump)}`);
    out.push(`     ${dim(`id ${item.id}  ·  ${item.factors.map((f) => `${f.name} ${f.points >= 0 ? "+" : ""}${f.points}`).join(" ")}`)}`);
  }

  if (items.length > limit) {
    out.push("");
    out.push(dim(`  … ${items.length - limit} more (yannick next --all)`));
  }
  return out.join("\n");
}

/**
 * Every ticket assigned to you, with whether it has a local checkout.
 * The "status of every ticket" view.
 */
export function renderTickets(issues: LinearIssue[], streams: Stream[]): string {
  if (issues.length === 0) {
    return `${bold("TICKETS")}\n  ${dim("no ticket data — is LINEAR_API_KEY set?")}`;
  }

  const active = new Set(streams.map((s) => s.ticket).filter(Boolean));
  // In Progress first, then the other started states, then Todo — the four
  // `started` states are distinct and must not collapse into one bucket.
  const order: Record<string, number> = {
    "In Progress": 0, "In Review": 1, "Needs Input": 2, Paused: 3, Todo: 4,
  };
  const sorted = [...issues].sort(
    (a, b) =>
      (order[a.state] ?? 9) - (order[b.state] ?? 9) ||
      (a.priority || 9) - (b.priority || 9),
  );

  const out: string[] = [bold(`TICKETS (${issues.length})`)];
  for (const i of sorted) {
    const local = active.has(i.identifier)
      ? paint(C.green, "●")
      : dim("○");
    out.push(
      `  ${local} ${pad(bold(i.identifier), 11)} ${pad(stateChip(i.state), 22)} ` +
        `${pad(dim(i.priorityName.replace("No priority", "—")), 18)} ${truncate(i.title, 58)}`,
    );
  }
  out.push(`  ${dim("● has a local checkout   ○ no checkout")}`);
  return out.join("\n");
}

function stateChip(state: string): string {
  switch (state) {
    case "In Progress": return paint(C.green, state);
    case "In Review": return paint(C.blue, state);
    case "Needs Input": return paint(C.magenta + C.bold, state);
    case "Paused": return dim(state);
    default: return paint(C.yellow, state);
  }
}

/** Work that is out of your hands — the complement to the Next queue. */
export function renderBlocked(blocked: BlockedItem[]): string {
  if (blocked.length === 0) {
    return `${bold("BLOCKED")}\n  ${dim("nothing is waiting on anyone else")}`;
  }
  const out: string[] = [bold(`BLOCKED (${blocked.length})`)];
  for (const b of blocked) {
    // A grouped row says how many PRs it stands for, then lists them beneath.
    const prCell = b.parts?.length ? `${b.parts.length} PRs` : b.pr ? `#${b.pr}` : dim("—");
    out.push(
      `  ${pad(b.ticket ?? dim("—"), 11)} ${pad(prCell, 8)} ` +
        `${pad(paint(C.yellow, blockedLabel(b.reason)), 32)} ${pad(dim(b.waitingOn), 18)} ` +
        `${pad(dim(relTime(Date.parse(b.since))), 10)} ${truncate(b.title, 46)}`,
    );
    for (const p of b.parts ?? []) {
      out.push(
        `  ${pad("", 11)} ${pad(dim(`#${p.pr}`), 8)} ` +
          `${pad(dim(blockedLabel(p.reason)), 32)} ${pad(dim(p.waitingOn), 18)} ` +
          `${pad("", 10)} ${dim(truncate(p.title, 46))}`,
      );
    }
  }
  out.push(`  ${dim("oldest first — the longest-stuck item is the one to chase")}`);
  return out.join("\n");
}
