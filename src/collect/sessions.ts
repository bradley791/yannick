import { readdir, stat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pidAlive } from "../sh.ts";
import type {
  ClaudeSession,
  PermissionMode,
  SessionStatus,
  SessionTodo,
  SourceError,
} from "../types.ts";

const HOME = homedir();
const CLAUDE_DIR = join(HOME, ".claude");
const SESSIONS_DIR = join(CLAUDE_DIR, "sessions");
const PROJECTS_DIR = join(CLAUDE_DIR, "projects");
const TASKS_DIR = join(CLAUDE_DIR, "tasks");

/** Matches an absolute path to a plan file, so a session in plan mode can name
 *  the exact artifact to review rather than just "a plan". */
const PLAN_PATH_RE = new RegExp(
  `${escapeRe(join(CLAUDE_DIR, "plans"))}/[A-Za-z0-9._-]+\\.md`,
  "g",
);

const KNOWN_STATUSES = new Set<SessionStatus>([
  "busy",
  "idle",
  "waiting",
  "shell",
]);
const KNOWN_MODES = new Set<PermissionMode>([
  "auto",
  "plan",
  "default",
  "acceptEdits",
  "bypassPermissions",
]);

interface IndexEntry {
  pid: number;
  sessionId: string;
  cwd: string;
  status: string;
  /** "cli" for a real session, "sdk-cli" for a headless `claude -p` run. */
  entrypoint?: string | null;
  /** Reports "interactive" even for headless runs — do not filter on this. */
  kind?: string | null;
  name?: string | null;
  statusUpdatedAt?: number | null;
}

/**
 * Entrypoints that mean "no human is here".
 *
 * A headless `claude -p` DOES register in ~/.claude/sessions (with no `status`
 * and, misleadingly, `kind: "interactive"`), so it would otherwise show up as a
 * session in whatever checkout the caller happened to be in — including this
 * tool's own narrator, running in the orchestrator's directory.
 *
 * Deliberately a denylist: an unrecognised entrypoint is kept, because hiding a
 * real session is worse than showing a spurious one.
 */
const HEADLESS_ENTRYPOINTS = new Set(["sdk-cli", "sdk"]);

/**
 * Collect Claude Code sessions.
 *
 * Two sources, deliberately: the `sessions/` index is authoritative for *live*
 * state (it is the only place a pending permission prompt shows up, as
 * `status: "waiting"`), while transcripts carry the detail and are the only way
 * to see a session whose process has since exited.
 */
export async function collectSessions(
  opts: { staleAfterMs?: number } = {},
): Promise<{ sessions: ClaudeSession[]; errors: SourceError[] }> {
  const errors: SourceError[] = [];
  const staleAfterMs = opts.staleAfterMs ?? 24 * 60 * 60 * 1000;

  const index = await readSessionIndex(errors);
  const transcripts = await indexTranscripts(errors);

  const bySessionId = new Map<string, ClaudeSession>();

  // 1. Live sessions from the index.
  for (const entry of index) {
    const alive = pidAlive(entry.pid);
    const transcript = transcripts.get(entry.sessionId);
    const {
      cwd: transcriptCwd,
      hasHumanPrompt: _typed,
      headless,
      ...detail
    } = transcript ? await parseTranscript(transcript.path, errors) : emptyDetail();
    // Backstop for a headless run whose index entry lacked an entrypoint.
    if (headless) continue;

    bySessionId.set(entry.sessionId, {
      pid: entry.pid,
      alive,
      sessionId: entry.sessionId,
      // The index is authoritative for a live session; the transcript's cwd is
      // only a fallback, since `/clear` and relocation can leave it behind.
      cwd: entry.cwd || transcriptCwd || "",
      status: normalizeStatus(entry.status),
      name: entry.name ?? null,
      statusUpdatedAt: entry.statusUpdatedAt ?? null,
      lastActivityAt: transcript?.mtimeMs ?? null,
      ...detail,
      todos: await readTodos(entry.sessionId, errors),
    });
  }

  // 2. Recent transcripts with no live index entry — sessions whose process
  //    exited. Their status is unknowable from the index, so derive it.
  const cutoff = Date.now() - staleAfterMs;
  for (const [sessionId, t] of transcripts) {
    if (bySessionId.has(sessionId)) continue;
    if (t.mtimeMs < cutoff) continue;

    const { cwd: transcriptCwd, hasHumanPrompt, headless, ...detail } =
      await parseTranscript(t.path, errors);
    if (headless) continue;
    // With no index entry there is no other source for cwd, so a transcript
    // that never recorded one cannot be placed in a stream.
    if (!transcriptCwd) continue;
    // A dead session nobody ever typed into was a headless run (this tool's own
    // narrator, a hook, a script). Surfacing it as "waiting on you" is wrong,
    // and its last assistant message is machine output, not a question.
    if (!hasHumanPrompt) continue;

    bySessionId.set(sessionId, {
      pid: -1,
      alive: false,
      sessionId,
      cwd: transcriptCwd,
      // No process, so no authoritative status. A finished turn means it was
      // left waiting on a human; mid-turn means it died partway.
      status: detail.midTurn ? "unknown" : "idle",
      name: null,
      statusUpdatedAt: null,
      lastActivityAt: t.mtimeMs,
      ...detail,
      todos: await readTodos(sessionId, errors),
    });
  }

  const sessions = [...bySessionId.values()].sort(
    (a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0),
  );
  return { sessions, errors };
}

async function readSessionIndex(errors: SourceError[]): Promise<IndexEntry[]> {
  let names: string[];
  try {
    names = await readdir(SESSIONS_DIR);
  } catch (err) {
    errors.push({ source: "sessions/index", message: msg(err) });
    return [];
  }

  const entries: IndexEntry[] = [];
  for (const name of names) {
    // The CLI reaps dead entries itself, but only `<pid>.json` is meaningful.
    if (!/^\d+\.json$/.test(name)) continue;
    try {
      const raw = await readFile(join(SESSIONS_DIR, name), "utf8");
      const parsed = JSON.parse(raw) as IndexEntry;
      if (!parsed.sessionId || !parsed.cwd) continue;
      if (parsed.entrypoint && HEADLESS_ENTRYPOINTS.has(parsed.entrypoint)) continue;
      entries.push(parsed);
    } catch (err) {
      errors.push({ source: `sessions/${name}`, message: msg(err) });
    }
  }
  return entries;
}

interface TranscriptRef {
  path: string;
  mtimeMs: number;
}

/**
 * Map sessionId -> newest transcript. Keyed by the filename rather than by
 * un-slugifying the project directory, which is lossy (both `/` and `-` in a
 * path become `-`). The authoritative cwd comes from inside the file.
 */
async function indexTranscripts(
  errors: SourceError[],
): Promise<Map<string, TranscriptRef>> {
  const out = new Map<string, TranscriptRef>();
  let projectDirs: string[];
  try {
    projectDirs = await readdir(PROJECTS_DIR);
  } catch (err) {
    errors.push({ source: "projects", message: msg(err) });
    return out;
  }

  for (const dir of projectDirs) {
    const dirPath = join(PROJECTS_DIR, dir);
    let files: string[];
    try {
      files = await readdir(dirPath);
    } catch {
      continue; // not a directory, or unreadable — skip quietly
    }
    for (const file of files) {
      if (!file.endsWith(".jsonl")) continue;
      const sessionId = file.slice(0, -".jsonl".length);
      const path = join(dirPath, file);
      try {
        const s = await stat(path);
        const prev = out.get(sessionId);
        if (!prev || s.mtimeMs > prev.mtimeMs) {
          out.set(sessionId, { path, mtimeMs: s.mtimeMs });
        }
      } catch {
        continue;
      }
    }
  }
  return out;
}

type TranscriptDetail = Pick<
  ClaudeSession,
  | "title"
  | "awaySummary"
  | "permissionMode"
  | "planFile"
  | "gitBranch"
  | "prNumbers"
  | "lastAssistantText"
  | "midTurn"
> & {
  cwd: string | null;
  /**
   * Did a human ever type into this session?
   *
   * Headless `claude -p` runs — including this tool's own narrator — leave
   * transcripts that look exactly like an idle session that finished its turn.
   * A session nobody typed into is not a session waiting on anybody.
   */
  hasHumanPrompt: boolean;
  /** Written by a headless `claude -p` run rather than a person. */
  headless: boolean;
};

function emptyDetail(): TranscriptDetail {
  return {
    title: null,
    awaySummary: null,
    permissionMode: "unknown",
    planFile: null,
    gitBranch: null,
    prNumbers: [],
    lastAssistantText: null,
    midTurn: false,
    cwd: null,
    hasHumanPrompt: false,
    headless: false,
  };
}

/**
 * Single pass over a transcript, taking the LAST occurrence of each sidecar row
 * (they are rewritten as state changes, so earlier ones are stale).
 *
 * Transcripts reach ~8 MB, so lines are substring-prefiltered before any
 * JSON.parse — the large `assistant`/`user` rows are only parsed when they are
 * genuinely needed.
 */
async function parseTranscript(
  path: string,
  errors: SourceError[],
): Promise<TranscriptDetail> {
  const detail = emptyDetail();
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    errors.push({ source: `transcript ${path}`, message: msg(err) });
    return detail;
  }

  // Plan-file references appear inside tool calls and prose alike, so scan the
  // raw text and take the last hit rather than guessing which row holds it.
  const planMatches = raw.match(PLAN_PATH_RE);
  if (planMatches?.length) detail.planFile = planMatches[planMatches.length - 1]!;

  const lines = raw.split("\n");

  // Forward pass for the small sidecar rows.
  for (const line of lines) {
    if (line.length === 0) continue;

    if (line.includes('"type":"ai-title"')) {
      detail.title = pick<string>(line, "aiTitle") ?? detail.title;
    } else if (line.includes('"type":"permission-mode"')) {
      const mode = pick<string>(line, "permissionMode");
      if (mode) detail.permissionMode = normalizeMode(mode);
    } else if (line.includes('"type":"pr-link"')) {
      const n = pick<number>(line, "prNumber");
      if (typeof n === "number" && !detail.prNumbers.includes(n)) {
        detail.prNumbers.push(n);
      }
    } else if (line.includes('"away_summary"')) {
      const content = pick<string>(line, "content");
      if (content) detail.awaySummary = content;
    } else if (!detail.hasHumanPrompt && line.includes('"promptSource":"typed"')) {
      // Only real human turns carry promptSource "typed"; tool results and
      // headless -p invocations do not.
      detail.hasHumanPrompt = true;
    } else if (!detail.headless && line.includes('"entrypoint":"sdk-cli"')) {
      detail.headless = true;
    }
  }

  // Backward pass for the message rows: cwd, branch, turn state, and the text
  // of the last completed turn. Stop as soon as everything is known.
  let sawTail = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (line.length === 0) continue;

    let row: TranscriptRow;
    try {
      row = JSON.parse(line) as TranscriptRow;
    } catch {
      continue;
    }
    const type = row.type;
    if (type !== "assistant" && type !== "user" && type !== "system") continue;

    if (!detail.cwd && row.cwd) detail.cwd = row.cwd;
    if (!detail.gitBranch && row.gitBranch) detail.gitBranch = row.gitBranch;

    // The first message row from the end tells us whether a turn is in flight.
    if (!sawTail) {
      sawTail = true;
      detail.midTurn = isMidTurn(row);
    }

    if (
      detail.lastAssistantText === null &&
      type === "assistant" &&
      row.message?.stop_reason === "end_turn"
    ) {
      const text = extractText(row);
      if (text) detail.lastAssistantText = text;
    }

    if (detail.cwd && detail.gitBranch && detail.lastAssistantText !== null) break;
  }

  return detail;
}

interface TranscriptRow {
  type?: string;
  cwd?: string;
  gitBranch?: string;
  message?: {
    role?: string;
    stop_reason?: string | null;
    content?: unknown;
  };
}

/** A turn is in flight when the model asked for a tool, or a tool result is the
 *  latest thing on the wire (the model has not yet replied to it). */
function isMidTurn(row: TranscriptRow): boolean {
  if (row.type === "assistant") return row.message?.stop_reason === "tool_use";
  if (row.type === "user") return contentTypes(row).includes("tool_result");
  return false;
}

function contentTypes(row: TranscriptRow): string[] {
  const content = row.message?.content;
  if (!Array.isArray(content)) return [];
  return content
    .map((b) => (typeof b === "object" && b && "type" in b ? String(b.type) : ""))
    .filter(Boolean);
}

function extractText(row: TranscriptRow): string | null {
  const content = row.message?.content;
  if (typeof content === "string") return content.trim() || null;
  if (!Array.isArray(content)) return null;
  const text = content
    .filter(
      (b): b is { type: string; text: string } =>
        typeof b === "object" && b !== null && "type" in b && b.type === "text",
    )
    .map((b) => b.text)
    .join("")
    .trim();
  return text || null;
}

/** Parse a single top-level key out of a small sidecar row. */
function pick<T>(line: string, key: string): T | null {
  try {
    const obj = JSON.parse(line) as Record<string, unknown>;
    const value = obj[key];
    return value === undefined ? null : (value as T);
  } catch {
    return null;
  }
}

async function readTodos(
  sessionId: string,
  errors: SourceError[],
): Promise<SessionTodo[]> {
  const dir = join(TASKS_DIR, sessionId);
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    return []; // no todos for this session is the common case
  }

  const todos: SessionTodo[] = [];
  for (const file of files.filter((f) => /^\d+\.json$/.test(f))) {
    try {
      const raw = await readFile(join(dir, file), "utf8");
      const t = JSON.parse(raw) as SessionTodo;
      if (t?.subject) todos.push({ id: String(t.id), subject: t.subject, status: t.status });
    } catch (err) {
      errors.push({ source: `tasks/${sessionId}/${file}`, message: msg(err) });
    }
  }
  return todos.sort((a, b) => Number(a.id) - Number(b.id));
}

function normalizeStatus(raw: string): SessionStatus {
  return KNOWN_STATUSES.has(raw as SessionStatus)
    ? (raw as SessionStatus)
    : "unknown";
}

function normalizeMode(raw: string): PermissionMode {
  return KNOWN_MODES.has(raw as PermissionMode)
    ? (raw as PermissionMode)
    : "unknown";
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
