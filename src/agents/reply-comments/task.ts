/**
 * What this agent may do, and what it is told.
 *
 * The allowlist is **read-only**. It has no `Edit`, no `Write`, and no `gh pr comment`
 * — not because the model is untrusted with them, but because posting is the
 * orchestrator's job. `replyToThread` takes a `Scrubbed` body, so routing the text
 * back through yannick means the compiler is on the outbound path. An agent that
 * posted directly would leave rule 2 as prose in a prompt, which is a request; here
 * it is a type, which is not.
 *
 * It also means a bad run costs nothing. The worst outcome of a confused agent is a
 * verdict the orchestrator declines to act on.
 */
export const COMMENT_TOOLS = [
  "Bash(gh pr view:*)",
  "Bash(gh pr diff:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
  "Bash(git diff:*)",
  "Bash(git blame:*)",
  "Read",
  "Grep",
  "Glob",
];

/**
 * Forced structured output, so the verdict is a value rather than prose to scrape.
 *
 * `reason` is required on both paths, not just escalation. An answer that cannot say
 * why it is safe is the answer you most want to read before it goes out, and it is
 * what lands in the log if you ever have to explain what you said.
 */
export const COMMENT_SCHEMA = {
  type: "object",
  properties: {
    verdict: {
      type: "string",
      enum: ["answer", "escalate"],
      description: "answer only when every condition in the task is met; otherwise escalate",
    },
    reply: {
      type: "string",
      description: "The exact text to post in the thread. Required when verdict is answer.",
    },
    resolve: {
      type: "boolean",
      description:
        "True only when the reply fully settles the thread and no code change is owed.",
    },
    reason: {
      type: "string",
      description: "Why this is safe to answer, or what made it unanswerable.",
    },
  },
  required: ["verdict", "reason"],
} as const;

export interface CommentVerdict {
  verdict: "answer" | "escalate";
  reply?: string;
  resolve?: boolean;
  reason: string;
}

export function commentThreadTask(facts: {
  pr: number;
  prTitle: string;
  path: string | null;
  line: number | null;
  comments: { author: string | null; at: string; body: string }[];
  /** Null when escalation is not configured, which changes what the agent may assume. */
  escalateTo: string | null;
  /**
   * True when the thread was raised by an automated reviewer.
   *
   * A different job, not a softer one. Cursor states findings rather than asking
   * questions, most of the useful work is deciding which are false positives, and
   * nobody is embarrassed by a wrong sentence addressed to a machine — so the bar for
   * answering moves, while the bar for claiming something is FIXED does not.
   */
  fromReviewBot?: boolean;
}): string {
  const where = facts.path
    ? `${facts.path}${facts.line === null ? "" : `:${facts.line}`}`
    : "the pull request as a whole";

  const conversation = facts.comments
    .map((c) => `  ${c.author ?? "unknown"} (${c.at}):\n    ${c.body.replace(/\n/g, "\n    ")}`)
    .join("\n\n");

  return [
    `A reviewer left a comment on PR #${facts.pr} ("${facts.prTitle}"), on ${where}.`,
    `The thread, in order:\n\n${conversation}`,
    "Read the code and the PR diff, then decide ONE of two things.",

    facts.fromReviewBot
      ? "This thread was raised by an **automated reviewer**, not a person. It states a " +
        "finding rather than asking a question, and a good share of such findings are wrong " +
        "about code they only partly understand.\n\n" +
        "**Answer** when you have read the code and the finding does not hold — it misreads " +
        "the control flow, the case it names cannot occur, the value it thinks is nullable " +
        "is not, or the concern is already handled somewhere it did not look. Say which, " +
        "concretely, citing the code. Then set `resolve` true: a false positive that stays " +
        "open is noise on the review for everyone after you.\n\n" +
        "**Escalate** when the finding might be RIGHT. You cannot change code, so a real bug " +
        "is not yours to close — say what you think it found and hand it over. Escalate too " +
        "when settling it needs a judgement call about what the code should do."
      : "**Answer** — only if ALL of these hold. Any doubt about any one of them is an escalation:\n" +
        "  - the comment asks a question that the code itself answers, or raises a concern the code already handles;\n" +
        "  - you can point at the specific code that settles it, having actually read it;\n" +
        "  - answering needs no code change, no product decision, and no context outside this repo;\n" +
        "  - the reviewer is not disagreeing with a design choice, and not asking what someone intended;\n" +
        "  - you are not guessing at why something was written the way it was.",

    facts.fromReviewBot
      ? "Never claim something has been fixed, changed, or will be changed. You have not " +
        "changed anything and cannot. The only honest answers are 'this does not apply, " +
        "because …' and handing it back."
      : "**Escalate** — for everything else. A thread that needs a code change, a judgement call, " +
        "knowledge of a conversation you were not in, or an opinion about what is right. " +
        "Escalating is the SUCCESSFUL outcome for those, not a failure, and there is no cost " +
        "to it: it goes to a human who is expecting to be asked. Answering one of them wrongly " +
        "is a public mistake in someone else's name, and there is no equivalent of undoing it.",

    facts.escalateTo
      ? `An escalation is emailed to ${facts.escalateTo} and shown on the board, so it will be seen.`
      : "Escalation is not configured to reach anyone right now, so it will sit on the board " +
        "until it is read. That is still better than a wrong answer.",

    "If you answer, write the reply as the pull request's author would: plain, short, and " +
      "specific about the code. Cite the file and line you are relying on. No preamble, no " +
      "apology, no restating the question, and never say you are an assistant or an agent.",

    facts.fromReviewBot
      ? ""
      : "Set `resolve` true ONLY when your reply fully settles the thread and nothing is owed. " +
        "If the reviewer might reasonably want to respond, leave it false and let them close it. " +
        "Resolving hides the thread from their view, so a wrong resolve does not look like a " +
        "mistake — it looks like agreement.",

    "Never name a local directory or checkout. Refer to branches and files, never to paths " +
      "on this machine.",

    "You have read-only tools. You cannot post anything and you cannot edit anything — your " +
      "answer is returned as data and posted by the system that called you, so there is no " +
      "way for you to make this worse by getting it wrong. Say what you actually think.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
