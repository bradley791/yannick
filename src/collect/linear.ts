import type { LinearIssue, SourceError } from "../types.ts";

const ENDPOINT = "https://api.linear.app/graphql";

/**
 * What counts as live work assigned to you.
 *
 * `triage` is included: a freshly filed bug sitting in Triage is assigned and
 * real — a High-priority ticket was invisible here purely because Triage is
 * its own state type rather than `unstarted`.
 *
 * `backlog` is deliberately excluded — that is work consciously deferred, and
 * pulling it in would bury the queue.
 *
 * `canceled` and `duplicate` are also their own types, so the tempting
 * `type != "completed"` filter silently keeps dead work. And note there are FOUR
 * `started` states here — In Progress, In Review, Needs Input, Paused — so
 * "started" must never be rendered as "In Progress".
 */
const OPEN_STATE_TYPES = ["triage", "unstarted", "started"] as const;

/**
 * The PR links, and only those.
 *
 * Every commit Linear associates with an issue becomes an attachment too, and on
 * a busy ticket there are hundreds of them: one had **100+ `githubCommit`
 * attachments and four PRs**, so `attachments(first: 25)` returned nothing but
 * commits. The PRs were right there in Linear's own Diffs section while the queue
 * insisted a PR had "no ticket in its branch or title" and offered to link one.
 *
 * Excluding commits server-side is pure gain: only `/pull/<n>` URLs are ever read
 * from these, and the response shrinks by two orders of magnitude.
 */
const ATTACHMENTS = `attachments(first: 25, filter: { sourceType: { neq: "githubCommit" } }) {
        nodes { url title }
      }`;

const ISSUE_FIELDS = `
      identifier
      title
      url
      priority
      branchName
      updatedAt
      createdAt
      archivedAt
      dueDate
      # Linear's SLA clock. A ticket reads "due tomorrow" in the UI from this,
      # not from dueDate — a triage SLA sets no dueDate at all.
      slaBreachesAt
      state { name type }
      project { name }
      cycle { name number endsAt }
      team { key name }
      parent { identifier }
      labels(first: 10) { nodes { name } }
      inverseRelations(first: 25) {
        nodes { type issue { identifier title state { name type } } }
      }
      ${ATTACHMENTS}`;

const QUERY = `
query Assigned($types: [String!]!) {
  viewer { id name displayName email }
  issues(
    filter: {
      assignee: { isMe: { eq: true } }
      state: { type: { in: $types } }
    }
    first: 150
    includeArchived: false
    orderBy: updatedAt
  ) {
    nodes {
      identifier
      title
      url
      priority
      branchName
      updatedAt
      createdAt
      archivedAt
      dueDate
      # Linear's SLA clock. A ticket reads "due tomorrow" in the UI from this,
      # not from dueDate — a triage SLA sets no dueDate at all.
      slaBreachesAt
      state { name type }
      project { name }
      cycle { name number endsAt }
      team { key name }
      parent { identifier }
      labels(first: 10) { nodes { name } }
      # Issues that block THIS one. Note the inverse direction: a "blocks"
      # relation is stored on the blocker, so ours arrive as inverseRelations.
      inverseRelations(first: 25) {
        nodes { type issue { identifier title state { name type } } }
      }
      ${ATTACHMENTS}
    }
  }
}`;

interface GqlIssue {
  identifier: string;
  title: string;
  url: string;
  priority: number | null;
  branchName: string | null;
  updatedAt: string;
  createdAt: string;
  archivedAt: string | null;
  dueDate: string | null;
  slaBreachesAt: string | null;
  state: { name: string; type: string } | null;
  project: { name: string } | null;
  cycle: { name: string | null; number: number | null; endsAt: string | null } | null;
  team: { key: string; name: string } | null;
  parent: { identifier: string } | null;
  labels: { nodes: { name: string }[] } | null;
  inverseRelations: {
    nodes: {
      type: string;
      issue: { identifier: string; title: string; state: { name: string; type: string } | null } | null;
    }[];
  } | null;
  attachments: { nodes: { url: string; title: string | null }[] } | null;
}

const PRIORITY_NAMES = ["No priority", "Urgent", "High", "Medium", "Low"] as const;

function earliest(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) <= Date.parse(b) ? a : b;
}

/** Which clock is actually running, for wording the card honestly. */
function pickDeadlineKind(
  dueDate: string | null,
  sla: string | null,
): "due" | "sla" | null {
  if (dueDate && sla) {
    return Date.parse(`${dueDate}T23:59:59Z`) <= Date.parse(sla) ? "due" : "sla";
  }
  if (dueDate) return "due";
  if (sla) return "sla";
  return null;
}

/**
 * Linear is the source of truth for what you are meant to be working on.
 *
 * The MCP tools are only available inside Claude Code, so this talks to the
 * GraphQL API directly with `LINEAR_API_KEY`. Absence of the key is reported as
 * a normal source error — tickets go missing from the dashboard, nothing else
 * breaks.
 */
export async function collectLinear(): Promise<{
  issues: LinearIssue[];
  linearUser: string | null;
  errors: SourceError[];
}> {
  const key = process.env.LINEAR_API_KEY;
  if (!key) {
    return {
      issues: [],
      linearUser: null,
      errors: [
        {
          source: "linear",
          message: "LINEAR_API_KEY is not set — ticket data unavailable",
        },
      ],
    };
  }

  let res: Response;
  try {
    res = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        // Personal API keys go in Authorization with no scheme prefix.
        Authorization: key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query: QUERY, variables: { types: OPEN_STATE_TYPES } }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    return {
      issues: [],
      linearUser: null,
      errors: [{ source: "linear", message: err instanceof Error ? err.message : String(err) }],
    };
  }

  if (!res.ok) {
    // Never echo the body verbatim on 401 — it can contain the key back.
    const detail = res.status === 401 ? "unauthorized (check LINEAR_API_KEY)" : res.statusText;
    return {
      issues: [],
      linearUser: null,
      errors: [{ source: "linear", message: `HTTP ${res.status}: ${detail}` }],
    };
  }

  const payload = (await res.json()) as {
    data?: { viewer?: { displayName?: string; name?: string }; issues?: { nodes?: GqlIssue[] } };
    errors?: { message?: string }[];
  };

  const errors: SourceError[] = [];
  for (const e of payload.errors ?? []) {
    if (e.message) errors.push({ source: "linear/graphql", message: e.message });
  }

  const nodes = payload.data?.issues?.nodes ?? [];
  const issues = nodes
    // Belt and braces: `includeArchived: false` should handle this, but an
    // archived issue in an open state is a real case here, and it
    // must never be presented as live work.
    .filter((n) => !n.archivedAt)
    .map(toIssue);

  return {
    issues,
    linearUser: payload.data?.viewer?.displayName ?? payload.data?.viewer?.name ?? null,
    errors,
  };
}

/**
 * Issues referenced by a branch or PR but not assigned to you.
 *
 * Ranking leans hard on Linear priority, so an item whose ticket happens to be
 * someone else's — a parent umbrella, or another team's ticket —
 * would otherwise score as if it had no priority at all. Fetched by identifier
 * in one aliased call; these never appear in the Tickets panel or as work to
 * start, they only supply priority and a URL.
 */
export async function collectLinearByIdentifiers(
  identifiers: string[],
): Promise<{ issues: LinearIssue[]; errors: SourceError[] }> {
  const key = process.env.LINEAR_API_KEY;
  const ids = [...new Set(identifiers)].filter((i) => /^[A-Z]+-\d+$/.test(i));
  if (!key || ids.length === 0) return { issues: [], errors: [] };

  const fields = ids
    .map((id, i) => `i${i}: issue(id: "${id}") { ${ISSUE_FIELDS} }`)
    .join("\n    ");

  try {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { Authorization: key, "Content-Type": "application/json" },
      body: JSON.stringify({ query: `query {\n    ${fields}\n  }` }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      return { issues: [], errors: [{ source: "linear/refs", message: `HTTP ${res.status}` }] };
    }
    const payload = (await res.json()) as { data?: Record<string, GqlIssue | null> };
    return {
      issues: Object.values(payload.data ?? {})
        .filter((n): n is GqlIssue => Boolean(n?.identifier))
        .map(toIssue),
      errors: [],
    };
  } catch (err) {
    return {
      issues: [],
      errors: [{ source: "linear/refs", message: err instanceof Error ? err.message : String(err) }],
    };
  }
}

function toIssue(n: GqlIssue): LinearIssue {
  const priority = n.priority ?? 0;
  return {
    identifier: n.identifier,
    title: n.title,
    url: n.url,
    state: n.state?.name ?? "unknown",
    stateType: n.state?.type ?? "unknown",
    priority,
    priorityName: PRIORITY_NAMES[priority] ?? "No priority",
    project: n.project?.name ?? null,
    cycle: n.cycle?.name ?? (n.cycle?.number != null ? `Cycle ${n.cycle.number}` : null),
    team: n.team?.key ?? null,
    branchName: n.branchName ?? null,
    parent: n.parent?.identifier ?? null,
    labels: n.labels?.nodes.map((l) => l.name) ?? [],
    updatedAt: n.updatedAt,
    // A date-only dueDate means end of that day; an SLA is an exact instant.
    // Whichever lands first is the deadline that matters.
    deadline: earliest(
      n.dueDate ? `${n.dueDate}T23:59:59Z` : null,
      n.slaBreachesAt,
    ),
    deadlineKind: pickDeadlineKind(n.dueDate, n.slaBreachesAt),
    // Only blockers that are themselves still open actually block anything.
    blockedBy: (n.inverseRelations?.nodes ?? [])
      .filter((r) => r.type === "blocks" && r.issue)
      .map((r) => ({
        identifier: r.issue!.identifier,
        title: r.issue!.title,
        state: r.issue!.state?.name ?? "unknown",
        stateType: r.issue!.state?.type ?? "unknown",
      }))
      .filter((b) => b.stateType !== "completed" && b.stateType !== "canceled"),
    // Attachments carry no PR state and no type discriminator, so a GitHub PR
    // is identified by its URL shape alone.
    prNumbers: (n.attachments?.nodes ?? [])
      .map((a) => a.url.match(/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/)?.[1])
      .filter((v): v is string => Boolean(v))
      .map(Number),
  };
}
