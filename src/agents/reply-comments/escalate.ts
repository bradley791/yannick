import type { ActionResult } from "../../actions.ts";
import { run } from "../../sh.ts";

/**
 * Handing a thread back to a person.
 *
 * The mail goes out through the Gmail MCP connector, which a headless `claude -p`
 * can reach (verified: `claude.ai Gmail -> connected` in a `-p` run). That avoids an
 * SMTP credential in `$STATE/env` entirely.
 *
 * Two things about the shape, both deliberate:
 *
 *  - **The reviewing agent never gets this tool.** MCP tools cannot be narrowed by
 *    argument the way `Bash(git diff *)` can, so `send_message` in a reviewing agent's
 *    allowlist is "may email anyone, anything". Here the recipient and the text are
 *    fixed before the process starts and the model is a transport adapter with one
 *    tool and nothing else — no Bash, no Read, no network of its own.
 *  - **The orchestrator sends it, not the agent.** Escalation is what happens when the
 *    agent was unsure or failed, which is exactly when its own follow-through is least
 *    worth relying on. Same reason `watch.log` is written by the caller.
 */
export interface Escalation {
  pr: number;
  prTitle: string;
  prUrl: string;
  path: string | null;
  line: number | null;
  reviewer: string | null;
  comment: string;
  /** The agent's own words on why it would not answer. */
  reason: string;
}

/** Pure, so the wording is testable and the send is the only thing that needs a process. */
export function escalationEmail(e: Escalation): { subject: string; body: string } {
  const where = e.path ? `${e.path}${e.line === null ? "" : `:${e.line}`}` : "the PR";
  return {
    subject: `[yannick] #${e.pr} needs your eyes — ${where}`,
    body: [
      `A review thread on #${e.pr} was left for you rather than answered.`,
      "",
      `PR:       ${e.prTitle}`,
      `          ${e.prUrl}`,
      `Thread:   ${where}`,
      `Reviewer: ${e.reviewer ?? "unknown"}`,
      "",
      "They said:",
      e.comment
        .split("\n")
        .map((l) => `  ${l}`)
        .join("\n"),
      "",
      "Why it was not answered:",
      `  ${e.reason}`,
      "",
      "Nothing has been posted to this thread. It is still owed by you.",
    ].join("\n"),
  };
}

/**
 * Send it.
 *
 * Not `--bare`: that flag skips MCP server discovery, which is the one thing this
 * process exists to use. `--max-turns` is low because the whole job is one tool call,
 * and a run that needs more than that has misunderstood something.
 */
export async function sendEscalation(to: string, e: Escalation): Promise<ActionResult> {
  const { subject, body } = escalationEmail(e);

  const prompt = [
    "Send exactly one email using the Gmail tool, then stop.",
    `to: ${to}`,
    `subject: ${subject}`,
    "body (send this verbatim, do not reword, summarise or add to it):",
    "---",
    body,
    "---",
    "Do not do anything else. Do not reply to the sender. Do not send a second message.",
  ].join("\n");

  const r = await run(
    [
      "claude",
      "-p",
      "--output-format",
      "json",
      "--allowedTools",
      "mcp__claude_ai_Gmail__send_message",
      "--disallowedTools",
      "Bash",
      "Edit",
      "Write",
      "WebFetch",
      "WebSearch",
      "--max-turns",
      "5",
      "--max-budget-usd",
      "0.50",
      prompt,
    ],
    { timeoutMs: 3 * 60_000, env: mailEnv() },
  );

  if (!r.ok) return { ok: false, detail: `escalation mail failed: ${r.stderr.trim().slice(0, 200)}` };

  try {
    const parsed = JSON.parse(r.stdout) as { is_error?: boolean; result?: string };
    if (parsed.is_error) {
      return { ok: false, detail: `escalation mail failed: ${(parsed.result ?? "").slice(0, 200)}` };
    }
  } catch {
    // Non-JSON stdout means it died before reporting; the exit code already said ok.
  }
  return { ok: true, detail: `escalated to ${to}` };
}

/** No repo secrets in a process whose only job is to send one email. */
function mailEnv(): Record<string, string | undefined> {
  const env = { ...process.env };
  delete env.LINEAR_API_KEY;
  delete env.PKG_EXECPATH;
  return env;
}
