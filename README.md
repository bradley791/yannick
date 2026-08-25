# yannick

One answer to "what do I work on next", joined from the three places that state
actually lives: Claude Code sessions, Linear, and Graphite/GitHub.

It is an **imperative queue**, not a status board. Every row says what to do and
points at the specific artifact — a plan file, a review thread, a ticket, a
failing check. "3 items need attention" would be a failure.

## Run it

```bash
bun install
mkdir -p ~/.yannick && cat >> ~/.yannick/env <<'ENV'
LINEAR_API_KEY=lin_api_...            # required for ticket data
YANNICK_REPO=owner/repo               # the outbound scrubber needs the bare name
YANNICK_AGENT_LOGINS=my-agent-bot     # so a thread it spoke on last reads as owed
YANNICK_PORT_BASES=3000,4004          # empty switches the port-conflict rule off
ENV

bun link                               # puts `yannick` on PATH (or use ./bin/yannick)

yannick start                          # dashboard at http://127.0.0.1:7777
yannick                                # same queue, in the terminal
yannick restart                        # after any server-side change
```

Those three settings are deliberately absent from the source: a repo slug, a bot
login and a port layout are an organisation's own detail, and hardcoding them is how
one ends up in a public commit. Everything else has a working default —
`YANNICK_SOURCE_ROOT` (`~/source`), `YANNICK_CHECKOUT_SUFFIXES`, `YANNICK_TERMINAL`,
`YANNICK_HOME`, `YANNICK_PORT`.

The dashboard is designed to fit one screen with no page scrolling. Panels scroll
internally; **All my tickets** is collapsed by default because it mostly repeats
what **Next** already tells you.

It refreshes every 60 seconds, with the countdown on the button top-right. Click
it (or press `r`) to refresh now. The tick always requests fresh data rather than
accepting the server's cached copy, so the countdown never claims a refresh that
did not happen. It pauses while the tab is hidden — a collect costs ~4s of real
work — and refreshes immediately when you come back.

## CLI

```
yannick                 the imperative queue (default)
yannick start|stop|restart|status|logs|open
yannick --all           the whole queue, not just the top 7
yannick --narrate       have Claude rewrite the prose (~30s cold, cached after)
yannick streams         checkout · branch · ticket · session · PR
yannick blocked         work waiting on someone else
yannick tickets         every Linear ticket assigned to me
yannick prs             my PRs, and the ones awaiting my review
yannick ports           which checkout owns each dev-instance's ports
yannick watch           the background conflict watcher: state and history
yannick why <id>        the full facts behind one queue item
yannick --json          the raw snapshot
```

`why` is the escape hatch from the one-screen dashboard, where detail lines are
clamped to keep every item visible.

## How it decides

`cta/rules.ts` turns facts into a **verb**, deterministically. No model runs
there, so the queue is testable and works with no LLM in the loop.

| Verb | Fires when |
|---|---|
| `REVIEW_PLAN` | a session is `waiting` in plan mode → names the plan file |
| `UNBLOCK_CLAUDE` | a session is `waiting` — a permission prompt or a question |
| `RESUME_CLAUDE` | a session finished its turn and left a recap — **context only**, never a row of its own |
| `WRITE_CODE` | an unresolved review thread whose last commenter is a human |
| `REVIEW_PR` | `review-requested:@me`, not a draft, not already approved |
| `FIX_CI` | rolled-up check state is `FAILURE`/`ERROR` |
| `RESOLVE_CONFLICT` | GitHub reports the PR `CONFLICTING`/`DIRTY` |
| `MERGE` | approved, clean, no unresolved threads |
| `COMMENT_LINEAR` | nothing emits it — drift that only wants a Linear comment stays in the Drift panel |
| `RECONCILE` | two checkouts on one branch — the only drift left that blocks anything; a missing ticket link stays in the Drift panel |
| `PORT_CONFLICT` | one dev-instance's ports span two checkouts |
| `START_TICKET` | an unstarted ticket with no local branch |

### A session row names its PR

`Confirm the feature media type on PR 45696` had no way to open 45696, and 45696 was
*also* sitting in **Blocked** as "awaiting review". Both because a session row
carried no PR: `RESUME_CLAUDE` and friends described the session and stopped there.

They now take the PR their checkout is on. The row links to it, the PR's title
becomes the row's subtitle, and `actionablePrNumbers` counts it — so it leaves
Blocked. That is the disjointness rule doing what it says: something to decide beats
something to wait for, and a question about a PR is not the same as waiting on a
reviewer for it.

This holds for the session verbs that are *moves* — `UNBLOCK_CLAUDE`,
`REVIEW_PLAN`. `RESUME_CLAUDE` names its PR too, but it no longer stands as a row,
so it no longer pulls that PR out of Blocked either — see below.

One consequence to know about: `collapseStreamWork` used to identify the session
half of a merge by it *having no PR*. It keys on the verb now.

### A recap is context, not an errand

Four rows on the board, two of them built from an `away_summary`:

- `Pick up where ask-rogo-orca left off` — a terminal left open on a finished
  conversation, its detail the tail of an answer about a dropdown label.
- `Resume ENT-608: watch CI, then PR 3` — the session's own account of work whose
  next step was *CI finishing*, which nothing here can do.

Neither asked for anything. A recap says what happened, not what is owed, so a row
built from one reads as a task and is not one — and it is a task-shaped thing that
survives as long as the session does.

The first attempt at this was `workIsDone()`: silence the row on positive evidence
that the work had finished — Linear says `completed`/`canceled`/`duplicate`, the
checkout is clean and fully pushed, and no PR is open on the branch (that last
clause only when `githubHealth` is `ok`, because absence is not evidence). It fixed
the `Resume ABC-1125: chase 44777/44778 review` row, which outlived the ticket being
marked **Done** and both PRs merging. It could not fix the two above: an *open*
ticket with a recap is the ordinary case, and it is noise too.

So the card is a passenger now, and only a passenger:

- `collapseStreamWork` still folds it into a PR row on the same branch, where it
  earns its keep — "the session in `-blue` is already on this branch" under an
  imperative that is genuinely owed.
- **It never leads that row**, whatever it scores. `RESUME_CLAUDE` (72) outranks
  `FIX_CI` (65) and `RESOLVE_CONFLICT` (70), so a merged row *would* have
  headlined "pick up where the checkout left off" over a red required check. That
  was the ENT-608 shape exactly.
- `dropUnfoldedRecaps()` deletes any that did not fold, right after that pass and
  before stacks group.

`workIsDone()` is gone with it: it only ever fired when no PR was open on the
branch, which is precisely when there is nothing to fold into and the row is
dropped anyway.

This hides nothing, which is the rule it has to answer to. The session, its status,
its last activity and its checkout's dirty count are all in **Streams** — the
honest home for a thing that is not a task. And it is limited to the idle-recap
verb: a `waiting` session is asking a question right now and a plan awaiting
approval is blocked on you, so both keep their rows.

### A review request outlives the need for it

GitHub leaves a review request standing long after it stops meaning anything, so
two kinds are skipped:

- **Drafts.** A review can be requested on one — reviewer-a's #1001 and #1002
  arrived that way — but a draft is not ready to read, and commenting on work still
  being rewritten wastes both people's time. The row appears when the author marks
  it ready, which is their signal rather than GitHub's.
- **Already approved.** #1003 kept asking after reviewer-c approved it. The PR has
  what it needs; a second opinion is optional, and optional is not a queue.

`CHANGES_REQUESTED` still earns a row: a second reviewer's verdict may genuinely
still be owed. And an *unknown* decision keeps its row too — absence is not
approval, so a degraded fetch can never hide a review.

That last one only became possible once the data existed. `fetchReviewStates` ran
over your own PRs only, so **every** review request came back with
`reviewDecision: null` and the queue could not tell an untouched PR from an approved
one. It now covers other people's PRs as well; the review-requested list is short by
nature, so it costs a handful of REST calls per refresh.

### A PR Graphite is already merging

`Merge #48133 — it is ready` and `Merge the ENT-1396 stack (2 PRs)` were the top
two rows on the board while Graphite was mid-way through merging both — the second
attempt, after the first failed CI. There is nothing to do to a queued PR, which
the `MERGE` rule has always said (`!pr.inMergeQueue`); the flag was simply wrong.

Graphite keeps one running **Merge activity** comment and appends a bullet per
event, so `readMergeQueue()` read the last bullet as the current state. But the
bullet after entry is not a state:

```
* Aug 24, 5:47 PM UTC: `bradley791` added this pull request to the Graphite merge queue.
* Aug 24, 5:48 PM UTC: CI is running for this pull request on a draft pull request
  (#48298) due to your merge queue CI optimization settings.
```

Graphite tests the merge on a throwaway draft PR and says so on the way in, every
time — 42 of 122 bullets sampled across 60 PRs, the most common line there is. So
the flag was false on essentially every PR that had ever been queued.

It now walks backwards to the last bullet that *changes membership*, skipping that
one line by name. Three bullets take a PR out — a user or Graphite removing it,
requirements not met (`Failed CI (…)`), and `Merged by the Graphite merge queue via
draft PR` — and an unrecognised bullet counts as out too. That direction is
deliberate: guessing "not queued" costs a visible, wrong `Merge #X` row, while
guessing "queued" costs a mergeable PR that appears nowhere at all.

The same flag feeds the **Merge queue** panel, which was empty for the same reason.
Fixing the read filled it, so the two PRs that left Next are now visible as what
they are, with the time they were queued.

### Only blockers earn a row

The goal is a mergeable PR, so a PR only appears when something actually stops it
merging: failing CI, a conflict, or a review thread owed a reply.

Being **behind main is not a blocker** and gets no row and no badge. This repo has
no branch protection requiring an up-to-date branch and no merge queue, and every
`BEHIND` PR still reports `mergeable: MERGEABLE` — GitHub will merge it as-is.
A "restack this" item was pure noise, firing on most PRs most of the time.

Grouping follows the same logic: rows collapse per Graphite **stack**, derived by
walking PR base refs until they reach `main` or a synthetic `graphite-base/<n>`.
Two PRs failing CI in different stacks are two investigations; five PRs in one
stack are one bottom-up pass. Review comments group the same way — `Resolve
comments on #1004`, `#1005` and `#1006` were three rows for one sitting, since
clearing them means checking out each branch in turn and submitting the stack once.

A group speaks for all of its members, so it carries the union of their `blockers`
and anything one of them has `working` — otherwise the hand-off buttons and the wip
chip would disappear the moment rows collapsed. It claims no single `branch`,
because its members each have their own; the hand-off resolves them from the chips.
(That is not hypothetical: setting `branch: undefined` on groups is exactly what
made **resolve comments** vanish from the stack row, since the button's condition
asked for a branch.)

A grouped row can also be **opened up**: `3 PRs ▸` expands to one line per PR —
number, title, and a **resolve comments** button for that PR alone — while the row
itself keeps `resolve all comments` for the whole stack in one pass. Collapsing was
the point, so it is closed by default. The lines are not a second source of truth:
the numbers and links are the group's own chips, the titles come from the snapshot,
and the per-PR button posts the same endpoint with `pr` named. The server checks
that `pr` is one the row actually covers, so a request cannot name an arbitrary PR.

### One job is one row

Three passes, narrowest first, each skipping what an earlier one merged:
`collapsePrWork` (blockers on one PR) → `collapseStreamWork` (the session in that
checkout) → `collapseRepeats` (whole stacks).

**One PR is one row, however many things are wrong with it.** #1007 was two rows
— "Resolve comments on #1007" and "Resolve conflicts on #1007" — for one visit
to one branch, and the second was easy to leave behind after clearing the first.
The merged headline names every blocker in working order:

```
Get #1007 mergeable: conflicts, comments
feat(app): the change this PR makes
```

Conflicts come first because a rebase rewrites the commits everything else lands
on; the draft flag comes last because nobody is waiting on it. The headline is
fixed against the narrator for the same reason it enumerates them: a reworded
version would drop one, and hiding a blocker is the one thing this queue must
never do. Rank, verb and artifact come from the highest-scoring half — a row is
ranked by its most important blocker and as urgent as its worst one.

**The session in that checkout folds in next.**
A session card and a PR card in the same checkout were two rows for one job.
"Address Bugbot finding on #1007" and "Resume ABC-572 session in repo-blue"
were the same PR, the same branch, the same checkout — and the session's own
recap said it was already mid-way through that review. Three of eleven rows were
duplicated this way the day it was found. `collapseStreamWork()` folds them.

The higher-scoring card is the base, so the surviving imperative is the more
important move: a session blocked on a permission prompt (95) leads the row and
carries the owed thread as context, while an owed thread (85) leads it and
carries the session's recap. One exception, above: a recap never leads. Both halves' facts stay in `facts.members`, so
`yannick why <id>` still shows everything either row knew.

It only merges what it can prove, because a wrong merge hides work:

- **Same checkout.** No cross-checkout guessing.
- **The session must be on the PR's branch.** `gitBranch` comes from the
  transcript, so a session that ran before someone switched branches still names
  the old one — and its recap is then about different work entirely.
- **One PR card.** Only cards on the checkout's current branch are eligible, and
  `collapsePrWork` has already made those one row, so the session joins a row that
  is genuinely the same work. The best-scoring one wins if that ever stops holding.
- **Agreeing tickets.** Two ticket identifiers in one checkout means the join is
  confused; two rows is the honest answer to that.

The stack pass skips a row that merged two **blockers**, because a stack summary can
only name one kind of work and "Resolve comments on the stack" would hide a
conflict. A row that absorbed a **session** may still join: a session is context,
not a blocker, and the group says so — *"A session in repo-orange is already
working in it"* — and points its cmux button at that checkout.

Note a merged row is one dismissal: hiding it hides every half.

### Next vs Blocked

Two lists, deliberately disjoint. **Next** is what you can act on; **Blocked** is
what you are waiting on someone or something else for — review, re-review, CI, or
a downstack PR that has not landed. A PR that is both behind main *and* awaiting
review is actionable (restack it), so it appears only in Next;
`actionablePrNumbers()` enforces that. Blocked is sorted oldest-first, because the
thing that has been stuck longest is the one worth chasing.

Together the two lists should account for everything in flight. If something is
in neither, it has gone quiet and that is itself a bug.

Blocked is **one row per ticket**: five of ABC-649's PRs waiting for the same
review is one thing to chase, and it filled five of sixteen rows saying the same
sentence. The row takes its **oldest** member's age and reason, because the sort and
the whole point of the panel are "what has been stuck longest", and it names every
distinct party so it stays chaseable. `5 PRs ▸` opens the members, oldest first.
A row with no ticket is left alone — there is nothing to group it by.

Blocked names the party in every row — `reviewer-b`, `a reviewer`, `#1008`,
`ABC-1190` — because each of those was *observed*: GitHub says who is requested,
Graphite says which PR is downstack, Linear says which ticket blocks. A Linear
**state** records no such thing, so `Needs Input` and `Paused` no longer appear.
ABC-1195 sat in Blocked "waiting on: input", which names nobody and cannot be
chased — a self-declared status, not an external wait. Every ticket's state is
already visible in **All my tickets**.

`cta/narrate.ts` then rewrites `headline`, `detail`, and `suggestedSteps` via
`claude -p`, cached on a hash of each item's facts so unchanged work is free. It
can never add, drop, reorder, or reclassify an item — only reword it. If it fails
or is disabled, the templated prose stands.

### Instruction, then identity

A row is a fixed instruction with the thing it concerns underneath it:

```
Resolve comments on #1009
fix(app): honor the attribute on write and read
```

`headline` is the move and reads the same on every row of a kind. `subtitle` is
which change it is — the PR's own title, never a summary of it. Every row that
names a PR gets one, assigned in one place in `deriveAttention` so a new PR rule
cannot forget it. A stacked group gets none: one title would misdescribe the
several PRs it covers, and the chips name them all anyway.

A review row also names **who** is waiting, appended by `withAuthor()` after every
collapse and again after narration:

```
Review #1010 provider cost metering (author-a)
feat(app): stamp provider_cost_usd and tier-price computeCost
```

The narrator reliably spent the whole headline on what the PR changes and dropped
the person, which is the half that decides whether it jumps the queue. Appending
is idempotent, so prose that already names them — a grouped `Review
author-a's stack (2 PRs)` — is left alone rather than saying it twice. Only
other people's PRs carry an author; on your own rows the name would be noise.

`WRITE_CODE` headlines are therefore **fixed** — `FIXED_HEADLINE` in `narrate.ts`
discards the narrator's version. It had been writing "Fix Bugbot 409 finding on
#1009", a gloss of one comment in the one place that has to stay uniform, which
made ten instances of the same chore read as ten unrelated ones. The specifics
still land, in `suggestedSteps`, where they earn the space.

Ranking is weighted, in `~/.yannick/config.json`. Defaults favour unblocking
other people over your own in-flight work.

## Links go to Graphite

Every PR is part of a stack, so review happens in Graphite, not GitHub —
Graphite shows the stack around a PR rather than the PR alone. All PR links use
`https://app.graphite.com/github/pr/<owner>/<repo>/<n>` (format verified against
`.git/.graphite_pr_info`, which caches the URLs Graphite generates itself). Every PR link
goes there, with no exceptions — the raw GitHub checks URL is still kept in
`FIX_CI`'s facts, visible via `yannick why <id>`. Grouped cards render one chip
per PR instead of a single button that could only open one of them.

The identifiers **inside** a headline are links too, so "Resolve comments on
#1007" gets you to the PR without crossing the row to find a button — `#1007`
to Graphite, `ABC-572` to Linear. Only the row's own `pr` and `ticket` match, and
only where a URL was actually resolved: an identifier we cannot link stays plain
text rather than becoming a link to a guess.

## Ranking

Each row carries a **1–10 importance** alongside its CTA. The score is a sum of
named factors, not a formula, so `yannick why <id>` (and hovering the number in
the dashboard) shows exactly why something ranked where it did — which is the
only honest way to tune the weights:

```
 rank: 8   score: 113
   +95  verb        answer claude
   +18  priority    ABC-1123 is High
```

Factors today: **verb** (what kind of move it is), **priority** (Linear's, with
Urgent 30 / High 18 / Medium 8 / Low 2 / unset 0), **staleness** (per idle day,
capped), and situational ones such as **blocking-others**. All live in
`~/.yannick/config.json`.

The mapping to 1–10 is absolute against `rankScale`, not relative to today's
queue: if the only thing outstanding is a Low-priority restack it reads as a 3,
not as "the most important thing you have". Note priority deliberately cannot
outweigh the verb on its own — someone being blocked on you beats a ticket merely
marked Urgent — and there is a test asserting that.

## Absence is not evidence

The hardest class of bug here is concluding something from missing data. Two real
instances, both now guarded by tests in `degraded.test.ts`:

- GitHub's **search index is eventually consistent** and intermittently omits
  open PRs. A rule inferred "the PR is no longer open" from a PR's absence and
  told you to update ABC-1167 in Linear while its PR sat open awaiting
  review. PRs are now enumerated from `repos/{owner}/{repo}/pulls` over REST,
  which is immediately consistent; anything concluding a PR shipped verifies that
  PR directly.
- A **rate-limited** fetch returned an empty PR list, which every downstream rule
  read as "no PRs". `githubHealth` is now `ok` / `no-details` / `failed`, and
  rules that reason about what is missing go silent rather than guess. The
  dashboard says so instead of quietly showing a wrong-looking board.

Related: `gh pr list` and `gh search` both go through GraphQL, whose 5000
point/hour budget a 60-second refresh will exhaust if the query is broad. The
listing is REST; GraphQL is used only for review threads and rolled-up CI on
your own PRs, aliased by number to keep the node count small.

## Report-only

Every mutation goes through `actions.ts` and every capability defaults to
**false** in `~/.yannick/config.json`:

```json
{
  "capabilities": {
    "sync": false,
    "restack": false,
    "resolveConflicts": false,
    "commentLinear": false,
    "replyGithub": false
  }
}
```

Tier 1 (queries) is always on and needs no gate. Tier 2 (`gt sync`, `gt restack`)
is plain subprocess work behind the gate, holding a per-checkout lock and refusing
to touch a dirty tree. Tier 3 — delegating conflict resolution to a headless agent —
is implemented now, in `runAgentAction`, and is the only thing here that acts with
nobody watching. **§ The watcher** below is the whole of what it may do and why.

### wip: something is moving on this row

A row whose branch has a session **mid-turn** shows a spinning `wip` chip where its
countdown would go — one status chip per row, and "being worked on now" beats a
date. The tooltip names the checkout and how long since it last moved. It is in the
CLI too, as `◌ wip`.

Without it, a hand-off leaves the board saying "Resolve comments on #1009" for the
next few minutes exactly as if nothing had happened, and the only way to know it was
already handed off is to remember doing it.

`markWorking()` sets it, matching on **branch** first — the work is the branch,
wherever it happens to be checked out — and falling back to the checkout for rows
that are about a checkout rather than a PR.

What counts as working is `busy`, or mid-turn with an idle index (the collector
lagging a finished tool call). `midTurn` on its own is **not** it, and getting that
wrong is easy: a pending permission prompt is mid-turn *by construction*, since the
transcript's last row is a `tool_use` with no result. The first version of this used
`busy || midTurn` and put a spinner on the one row that means "this is stopped,
waiting for you" — caught on the live board within a minute. A `waiting` session is
never progress; nor is `shell` or `unknown`, neither being evidence that anything is
moving.

So this is a narrower question than `sessionIsActive`, which asks whether a tree is
safe to write in and counts `waiting` and `shell` too. Two questions, two
predicates, and the tests pin the difference.

`markWorking()` only joins a session to a row it can *see* the connection to — a
branch or a checkout. A row for work that has just been started has neither: a
`START_TICKET` row has no branch and no checkout, which is what unstarted means. So
"plan work" borrowed a clone, planned in it for six minutes, and the row read as
untouched the whole time. `handoffs.ts` closes that with two signals, neither of
which is a timer:

1. **What this process did.** It handed the row off, so it knows the checkout.
   Precise and immediate, but in memory only — a restart should forget a claim
   about right now rather than resurrect a stale spinner.
2. **What cmux shows.** Every hand-off names its workspace after the ticket, so a
   workspace called `ABC-1197` over a checkout with a mid-turn session *is* evidence
   that ABC-1197 is being worked on. It survives a restart, and it picks up a
   terminal you opened yourself the same way.

Both require a session that is genuinely mid-turn, except during a 90-second
starting window while Claude boots. So when the agent stops — or finishes and puts
its plan up for approval — the row stops claiming to be in progress, and the
approval gets its own `REVIEW_PLAN` row instead. A record whose work has ended is
deleted rather than re-checked forever.

**The chip appears on the click, not on the next poll.** A hand-off takes a second
or two — read the screen, focus cmux, type — and a collect is ~4s more, so waiting
for the board to admit anything had happened made the button feel ignored. Same
bargain as dismissing a card: paint from local state immediately, let the server
call follow, and use it only to correct or roll back. Three details that matter:

- the guess comes from what the row already knows (its checkout, else its branch)
  and is replaced by the checkout the server actually used;
- a rollback restores the *previous* value rather than clearing. A refusal because
  a session is busy lands on a row that was already showing wip, and blanking it
  would be a lie in the other direction;
- `handedOff` keeps the chip for two minutes. A fresh collect can land before
  `~/.claude/sessions` reports the new turn, and a chip that blinks off and back
  on is the same complaint as one that never appears. After the window the board
  goes back to reporting only what it can actually see.

Re-entry is blocked by id, not by disabling the button: the repaint replaces the
element, so a `disabled` flag would be thrown away and the row could be handed off
twice.

### cmux delivers 1024 bytes of `--command`

Measured, after a hand-off silently did nothing. The prompt used to be typed inline,
and for #1011 the command came to 1049 bytes — cmux delivered the first **1024 and
dropped the Enter with the overflow**, so the fragment sat on the shell's input
line, unrun, ending mid-word inside an unterminated quote.

`cmux send` has no such limit: 6000 bytes arrive intact, so continuing an open
session was never affected. Only opening a terminal *with* a command is.

So the prompt travels in a file under `~/.yannick/tasks/`, and the typed command
keeps the part worth watching:

```sh
git fetch origin 08-12-fix_settings_… && git switch 08-12-fix_settings_… \
  && claude --permission-mode auto "$(cat '~/.yannick/tasks/write-code-1w93wua.task')"
```

325 bytes instead of 1049. `"$(cat …)"` is not only shorter — the output of a
command substitution is **not re-parsed**, so the backticks in the prose
(`` `gh pr view 46056 --comments` ``) stay text instead of being executed by the
shell. A test spawns a real `/bin/sh` and asserts the prompt comes back byte for
byte, backticks and quotes included.

`openTerminal` now refuses a command over the limit outright rather than typing a
fragment, and an absurd branch name (long enough that even the short form would
overflow) puts the whole line in a script and runs that. Task files are pruned
after a day.

### Continue the session that is already there

Both hand-off buttons go through one function, `handOffToClaude()`, which decides
between two ways of asking:

- **Resume.** The checkout is already on the branch and its session is idle at its
  prompt, so the task is *typed into that session* (`cmux send`, then `send-key
  enter`). It keeps the context it already has — often it just did the work the row
  is about — and there is only ever one writer in the tree.
- **Terminal.** Anything else opens a cmux workspace and runs `claude '<task>'`.

Starting a second Claude beside a first one in the same working tree is the thing
being avoided: two agents editing and committing the same files. So a checkout
whose session is mid-move is **refused** rather than given a second worker —
"repo-blue has a busy session — a second Claude in the same working tree would
fight it. Continue in that session instead".

Resuming needs two independent signals to agree, this process's own session data
(`sessionIsActive`, from `~/.claude/sessions`) and what is actually on screen
(`claudeIsWaiting`, from `cmux read-screen`). The screen test was written against
real captures, because the obvious version of it is wrong: **Claude draws its input
box while a turn is running too**, since you can type ahead. A bare `❯` therefore
proves nothing; what separates waiting from working is the absence of "esc to
interrupt". It also insists on a footer hint ("auto mode on (shift+tab to cycle)",
"? for shortcuts") so that somebody's zsh prompt cannot pass. A false negative just
opens a terminal; a false positive would type a paragraph of prose into a shell, so
the test errs toward no.

A resumed task is prefixed with `RESUMED_PREFIX`: *re-read the current state of the
branch and the PR rather than trusting what you remember*. The context is the
reason to resume, and stale context is the risk of it.

**Either way it runs in auto mode.** A delegated task that stops on the first
permission prompt has not been delegated. A new session gets
`--permission-mode auto`. An open one has no CLI for it — `--permission-mode` only
applies at startup — so `ensureAutoMode()` presses what the footer itself says to
press (shift+tab) and **re-reads the screen after every press** rather than
counting on a cycle order, stopping the moment the footer says auto. If it cannot
get there it presses no further and the caller starts a fresh session instead: a
guaranteed auto-mode session beats a resumed one sitting on an approval dialog.

`permissionModeOf()` reads the mode off Claude's own footer, which is the only
place a *running* session's current mode is observable — `~/.claude/sessions`
carries what the transcript last recorded, not what it is in now. `null` there
means "no Claude on this screen", which is deliberately not the same as "default".

One sharp edge: `cmux send` reads `\n`, `\r` and `\t` as key presses, so a
backslash in a task could submit it halfway through. The task builders never emit
one, and a test holds that.

### Ask before parking loose files

A clone with untracked files is *eligible* to borrow — a branch switch cannot lose
them — but eligible is not tidy. The first borrow of repo-green left a stray
experiment script sitting there while an agent worked in it.

So the answer is neither "refuse" nor "ignore": every borrowing hand-off replies

```json
{ "ok": false, "needsStash": { "checkout": "repo-green", "count": 1,
  "untracked": 1, "files": ["apps/backend/src/auth/experiments/…"],
  "command": "git stash push --include-untracked -m 'yannick: parked before a new task'" } }
```

and **does nothing at all** until the caller comes back with `stash: true`. The
dashboard shows the files and asks. Saying no means no session — never a session
over the files.

`--include-untracked` is the whole point: a plain `git stash` leaves them exactly
where they were, which was the reported case. The stash is *typed into the
terminal* like every other git command here, so it happens in front of you with
`git stash pop` right there in the scrollback, and it is labelled
`yannick: parked before <task>` so the stash list says where it came from. It exits
0 with "No local changes to save" if the tree cleaned itself in between, so chaining
is safe.

Only a **borrow** asks. Working in place on the branch a row is about is the
opposite case — those files are probably the work — so `fix conflicts` on a
checked-out branch never offers to stash them.

### new task

The one action that belongs to the panel rather than a row, so it sits in the
**Next** header. It borrows a clean clone, puts it on an up-to-date main
(`--ff-only`: a borrowed checkout is clean and fully pushed by construction, so a
fast-forward is the whole job, and if it cannot fast-forward the right answer is to
stop), and opens Claude in auto mode with **no task at all** — for work the queue
does not know about yet.

Clicking it twice in a row is what turned up `recentlyHandedOut()`. Borrowing reads
a snapshot, and a session started seconds ago still reads as idle, so both clicks
picked `repo-orange` and put two agents in one working tree — the exact thing
every other guard here exists to prevent. A clone handed out within the starting
window is now off the table, which protects row hand-offs the same way.

### Borrowing a checkout, and saying why not

Three of the four hand-offs need a clone to work in that is not the one the work
lives in. `borrowBlockers()` decides, and it asks only whether switching the branch
would **destroy or strand** something: uncommitted files, commits that exist only
locally, a session mid-move, or unfinished todos.

A finished session's **recap is not a blocker.** It used to be, on the theory that
anything worth resuming was worth protecting — and the result was "no checkout is
free to borrow" while two clones sat clean, pushed and idle. A recap is prose about
work that is already committed and pushed; switching branch strands nothing, and
`git switch -` puts it back. Unfinished todos still block, because those are an
explicit record of work not done.

And the refusal now names every candidate and its reason:

```
no checkout is free to borrow — repo-red: 2 uncommitted file(s);
repo-green: 1 unfinished todo(s); repo-blue: a busy session
```

"No checkout is free to borrow" on its own is unanswerable — the reply is "but red
and green are free", and only the server can say which clause disagreed. Clones of
other repos are left out of the list entirely: they were never candidates.

Which repo? A ticket does not name one, so the answer is the repo most of the local
clones are of. Taking the *first* clone with a repo made it depend on directory
order, where one `rogo-ops` clone sorting first would have made every repo
checkout ineligible.

### The terminal is the one swappable part

Graphite, GitHub, Linear and Claude Code's session files are fixed points — they are
what this tool is *about*. The terminal is not: cmux is one multiplexer among
several. So everything talks to a `TerminalDriver` in `terminal.ts` (seven methods:
`available`, `windows`, `windowFor`, `focus`, `open`, `send`, `screen`) and nothing
else imports `cmux.ts`. To add tmux, write one of those; no route, rule or view
changes. `terminal.test.ts` shows a stub driver standing in for the real one.

With no supported multiplexer the `manual` driver takes over: it hands the command
back instead of running it, the dashboard copies it to the clipboard, and every
hand-off still works with one paste. The queue, the grouping and the ranking are
untouched — the board is worth reading with no terminal integration at all.

### What must not be committed

`hygiene.test.ts` runs on `bun test` and fails on three things, so none of it depends
on remembering: **credentials** (matched by shape, never by value), **state files**
(the narration cache is prose about real tickets; parked `*.task` prompts name
branches and review threads — all of it belongs in `~/.yannick`), and **names from a
local denylist** at `~/.yannick/denylist.txt`. That list is deliberately not in the
repo: writing "no Acme Corp" in a committed test names Acme Corp. The mechanism is
public, the list is yours.

### Typing into a terminal is not a mutation

A conflicted row gets a **fix conflicts** button. It opens a cmux workspace on the
branch and *types* `claude '<task>'`, so the rebase runs in a session you are
looking at and can interrupt. The orchestrator itself still runs no git, which is
why this needs no capability — the gate exists for effects nobody is watching, and
the headless version of exactly this work (`runAgentAction`) is still gated.

The task text is `conflictTask()` in `actions.ts`, next to that seam because it is
the same text either way. Three things it has to get right, all learned here:

- most PRs are **stacked**, so a branch whose base is another PR gets `gt sync` +
  `gt restack` and is never rebased straight onto main;
- these checkouts hold work in progress, so an uncommitted count is **stated**
  rather than rebased over;
- it ends by **pushing**, and names a push that works: a resolved conflict is a
  rewritten history, so a plain `git push` is rejected — `gt submit --stack` on a
  stack, `--force-with-lease` otherwise. "Push it" alone invites `--force`.
  Merging is still not its call.

The button only appears when `RESOLVE_CONFLICT` is actually among the row's
`blockers`, and the endpoint checks the same thing again — a button cannot start a
rebase on a row that never claimed a conflict.

### review

A review request — one PR or a whole stack — gets a **review** button. Their branch
is never checked out here, so it always borrows a clean clone and uses `gh pr
checkout`, which handles forks and tracking that a bare fetch would not.

`reviewTask()` exists because the obvious prompt does not work. A freshly
checked-out PR branch has **nothing staged or unstaged**, so "review the changes"
gets you "there are no changes" — the diff to review is the PR's own diff against
its base, and the task says so with the command that produces it. A grouped row
covers a stack, and each PR is reviewed **against its own base, bottom-up**;
reviewing the whole range as one diff attributes changes to the wrong PR and makes
the comments unusable. Large changes are called out first, on the theory that the
sweeping and the structural are what a human should look at before the details.

It reads but does not post. This is someone else's PR, and what goes on it under
your name is his call.

### plan work / auto work

An unstarted ticket gets two buttons, because the choice they encode is the real
one: **is this small enough to just do?**

- **plan work** borrows a clean checkout, moves it to an up-to-date main and starts
  Claude in `--permission-mode plan` with `planTask()`: read the ticket, read the
  code it touches, come back with what changes where and which decisions are mine.
  No branch — a plan does not need one — and the task says outright not to write
  code, which is what stops it trying and reporting a wall of refused tool calls as
  its plan.
- **auto work** borrows a clean checkout, creates the branch **Linear** named
  (`issue.branchName`, off `origin/main`) and starts Claude in auto mode with
  `implementTask()`: do it end to end, tests included, then `gt submit` and move the
  ticket to In Progress. Not merge it.

Both are told to read the ticket at its URL rather than work from its title, with
the priority, project and team we already have as context. `auto work` carries the
clause that matters most for unattended work: *if it turns out to be bigger than a
small ticket, or a call is mine, stop and tell me — that is a good outcome, not a
failure.* Without an exit condition it will grind through a redesign alone.

Plan mode is never resumed into an existing session: a plan wants a clean head, not
whatever that session has been thinking about. And `unstartedIssues()` already
excludes anything with an open blocker, so neither button can start work that is
waiting on someone else.

### resolve comments

A row owed review comments gets a **resolve comments** button, on the same
mechanism. The task (`commentsTask()`) reads every unresolved thread, changes what
it can confidently, **asks rather than guesses** where the call is your,
replies and resolves where no code change is needed, then commits and pushes.

It works in the checkout already on the branch when nothing is in flight there, and
borrows a clean one otherwise. `localWorkBlocks()` is the test, and being checked
out is deliberately *not* one of its conditions — nobody is switching that clone
away, so there is nothing to strand, and an idle clean clone already on the branch
is the best place to do the work. What does block it is what an editing, committing,
pushing agent would actually collide with:

1. uncommitted files, which it would rebase over or commit by accident;
2. commits that exist only locally, which it would push or rewrite;
3. a session doing something right now — two writers in one tree. An `unknown`
   status counts as active, because a status this code does not recognise must
   never read as "safe to write under".

It is a different question from `borrowBlockers()`, which asks whether a checkout
may be pointed at *another* branch, and adds unfinished todos to the list.

The button renders on every row that owes comments, including the ones the server
will refuse, and the refusal names the checkout and everything in it at once
("repo-red is on that branch with 2 uncommitted file(s) and a busy session").
A button that silently disappears is a mystery; one that explains itself is an
answer. The rule lives only on the server — the dashboard does not reimplement it.

This task is also the first thing here that **posts outbound through an agent**,
where no `Scrubbed` type can stop a leak. So the hard rule is written into the
prose — "never name a local checkout or an absolute path in anything you post to
GitHub" — and there is a test asserting the task text itself passes `isClean`.

## The watcher

Main lands a commit about once an hour and there are eight live stacks at any time,
so a stack you are not looking at goes conflicted and you find out when you try to
submit it. The watcher probes for that every ten minutes and, when it is allowed to,
hands the resolution to a headless agent.

It lives whole in `src/agents/resolve-conflicts/` — probe, state, the pure decision
ladder, its task text and allowlist, its worktree, and the loop — behind an `index.ts`
that is the only thing `server.ts` and `cli.ts` import. That boundary is the point: a
second agent should be a sibling directory and one more line, not a second set of
edits threaded through the surfaces, and the panel was already built as a list for the
same reason. Two things stay outside it on purpose. `own.ts`, because rule 5 binds
every agent and not just this one. And every mutation, which still goes through
`actions.ts` — an agent names the grant that authorises it and calls the primitive
there, so "what may mutate, and under which capability" remains one file you can read
rather than a habit each new agent has to remember.

This is the only thing in yannick that acts with nobody watching, which is a real
departure from **rule 3** — everything else opens a terminal and types, so you can
see it and interrupt it. The escape hatch is `resolveConflicts`, and what makes it
defensible is not that it is careful but that it is *bounded*: it acts on one stack
per tick, only on branches you authored, only when nothing else in the repo is
moving, and only after it has seen the same conflict twice.

### It only ever touches branches you authored

Ownership is the PR's **author login** from GitHub, and nothing else.

Not the branch-name prefix: a prefix shared with a colleague's work appears on both
their branches and yours, in your own local Graphite metadata, and it proves nothing
about who wrote either. Not `role: "mine"` either, which `collect/github.ts` sets for
a PR authored by you **or** merely attached to one of your Linear tickets — right for
a queue you have to shepherd, catastrophic for something that force-pushes. And not
"it is in my Graphite database", which is how a colleague's stack gets there in the
first place.

It is checked for **every branch in the stack, in both directions**, because
`gt submit --stack` force-pushes the branches above the one being fixed as well as
the ones below it. A colleague's branch stacked on top of yours is exactly the one
that would get rewritten, and `stackRoot()` alone walks only downward — hence
`stackMembers()`.

Every unknown is a refusal. `currentLogin()` returns `null` whenever `gh` fails, and
the ownership answer with the *least* evidence must not be the most permissive one.
Same for a missing author, a fork head, degraded GitHub data, a stack member with no
open PR, and a snapshot older than ten minutes.

### It probes locally rather than asking GitHub

`mergeable` is computed asynchronously and is often `UNKNOWN`; for a stacked PR it
also answers against the sibling branch *as the remote last saw it*, which is a
different question from "will the restack conflict". Measured on the repo this was
built for, it does not flag a stack that genuinely conflicts.

So `git merge-tree --write-tree` does the same three-way merge a rebase would,
touching **no index and no working tree** — safe to run while every worktree is dirty
and an agent is mid-turn, no network, and a whole repo's stacks scan in under a
second. The three-way base comes from Graphite's own
`branch_metadata.parent_branch_revision`, which is the sha the branch was last
restacked onto; `git merge-base` is not a substitute, because for a stacked branch it
sits far below the real base.

The probe is exact for the bottom of a stack and an approximation above it, since a
real restack replays each branch onto its already-restacked parent, which does not
exist yet. That is fine for deciding *whether a stack needs attention* — and it is
never used to conclude a stack is clean.

Anything unreadable is `unknown`, which means skip. Reading it as clean would
green-light a restack; reading it as a conflict would dispatch an agent at nothing.

### Twice before acting

`ent-1324` was probed as conflicted on one tick and clean on the next, because the
branch had been restacked by hand in between. Acting on a single sighting is racing
you for your own tree. Two consecutive sightings costs one interval and removes the
race; a conflict that goes away resets the streak but keeps its record, because
nothing hides work.

### One worktree, and only when nothing else is moving

Every worktree of the repo shares one object store, `gt sync` can move refs another
worktree stands on, and a dirty tree *somewhere else entirely* is work a restack here
can destroy. So the census comes straight from `git worktree list` rather than from
`collectCheckouts()` — a display miss is cosmetic, a safety miss is data loss — and
the tree is refused unless it is completely clean, no other worktree has tracked
changes, and no session anywhere in the repo is mid-turn.

If no worktree holds the stack, it **makes one**. It still does not borrow: that
means abandoning whatever branch that tree was on, and a member branch checked out
somewhere else is something git refuses anyway. But refusing outright was the wrong
conclusion from a right premise, and it was not a theoretical cost — measured on this
machine, the watcher sat at **thirteen sightings and zero attempts** against a real
conflict on #45367, because the stack simply was not checked out anywhere. It paid
the entire cost of the worktree model and collected none of the benefit.

### The resolver worktree

A tree made for one resolution, at `$STATE/resolver/<branch>`, removed when the run
verifies clean.

It is **not** `orca worktree create`, and cannot be: that always mints a *new* branch
and has no flag that checks out an existing one (measured — see
`createWorktreeCommand`). So this is the orchestrator running `git worktree add`,
which rule 3 otherwise forbids, and it earns the exception on the same ground
`createWorktree` does — it is purely **additive**. One directory, no existing tree
touched, no setup script, no branch created, and `git worktree remove` undoes it
completely. Note it is strictly *less* invasive than the `createWorktree` capability
already granted, which does run arbitrary project shell and does name a branch.

Gated on `resolveConflicts`, not on a third capability. It only ever happens inside a
run that grant has already authorised, and a separate opt-in would mean the fix
silently does not apply to anyone who had already granted the first two.

Four rules that are not obvious:

- **`$STATE`, never `~/source`.** A directory under `YANNICK_SOURCE_ROOT` is
  discovered by `collectCheckouts()` and would appear on the board as one of your
  checkouts — the wrong story entirely for a tree that lives for one resolution.
  `git worktree list` still sees it, which is what the safety rules actually need.
- **A failed run keeps its tree.** Everything `verify()` refuses on — a rebase still
  in progress, a tree still dirty — is a state you need to be able to look at, and
  `git worktree remove --force` would delete the evidence. The log line says where it
  was left. Removal is deliberately not `--force`, so a tree git still thinks is
  dirty fails loudly instead of vanishing quietly.
- **A leftover is never reused.** Its contents are whatever the last agent left
  behind, which is the one starting state nothing here can reason about. It is also
  named in the refusal, on *both* paths — a stale tree is usually on the branch being
  retried, which makes it the holder rather than a bystander, and without that the
  common case reports "`<branch>` has uncommitted work" about a directory you have
  never opened and did not know existed.
- **Creating does not weaken the dirty-elsewhere rule.** A restack in a tree we are
  about to make reaches every other worktree exactly as far, because the object store
  is shared. That check now runs before the no-holder case as well as after it.

The cost is `node_modules`: a fresh worktree has none, so the task text gains a line
telling the agent to `bun install` first. Without it the type check and tests fail
instantly for a reason that has nothing to do with the conflict — and the agent is
told that a failing test it did not cause means stop.

### The allowlist is the enforcement

The agent gets `Bash(gt restack:*)`, `Bash(gt submit --stack)`,
`Bash(git checkout --theirs bun.lock)` and a handful more — never `Bash(gt:*)` or
`Bash(git:*)`, which would admit `gt sync -f` (deletes branches),
`gt submit --no-verify` (skips the repo's own pre-push checks), `git push`,
`git rebase` and `git reset`. A prompt is a request; an allowlist is not. Anything
unlisted prompts, and a prompt under `-p` is a refusal.

It is least privilege, **not a sandbox** — an allowlisted command still takes
arbitrary arguments. The subcommand narrowing is what matters, far more than
`acceptEdits`.

The task text tells it that **stopping is the successful outcome**: nobody is
watching, there is no one to ask, and a tree left mid-rebase with `gt continue` still
working is recoverable in a way that a forced resolution is not.

### Settling, not sleeping

Restarting the server mid-task must not dispatch an agent into the tree you are
sitting in. That used to be a two-minute delay on the whole first tick — which also
delayed *probing*, so for two minutes after every restart the panel said "not
started" and showed nothing. On a board whose entire purpose is in-flight work, that
is a worse failure than the one it was avoiding, and it is the opposite of the rule
this watcher states everywhere else: probing always runs, only acting is gated.

So the first scan now runs five seconds after start, and the protection moved into
`decide` as `watch.settleMs` (default two minutes, `0` to disable). It gates acting
alone, it reports itself by name with the time remaining, and a one-shot
`yannick watch --once` is exempt — that is a decision you just made by hand.

### Two opt-ins, three kill switches

`resolveConflicts: true` grants the ability to delegate. `watch.dryRun: false` grants
permission to actually do it. One never implies the other, and `dryRun` is the one
setting in `config.json` where only an explicit `false` counts — everywhere else the
dangerous direction is *on*, here it is *off*, so the asymmetry flips.
`YANNICK_WATCH_DRY_RUN=1` can force dry-run on but there is deliberately no way to go
live from the environment.

To stop it: `yannick watch off` (a file, so a wedged server still obeys and a shell
can trip it), the pause button on the **Background agents** panel, or `yannick stop`.
A timeout or two failures across different stacks opens a circuit breaker that only
you clear, with `yannick watch --resume` — repeated failure means the world is not
what the model of it says, and the next force-push is the one that hurts.

### What it cannot catch

A silently wrong resolution. A conflict is loud; a plausible merge that drops half of
someone's change compiles, passes the type check, passes the tests and lands. Nothing
here detects that. **This system's safety rests on the review that comes after it,
not on the tests it runs before pushing.**

## The comment agent

The second thing here that acts unattended, and the first that **speaks in public
under your name**. That difference sets its whole shape. The conflict watcher's worst
day is a bad force-push, and the reflog undoes it. This one's worst day is a
confidently wrong answer to a colleague, and nothing undoes that — a correction is
another comment, not an erasure.

### It cannot post

The agent's allowlist is read-only: `gh pr view`/`diff`, `git log`/`show`/`blame`,
`Read`, `Grep`, `Glob`. No `Edit`, no `gh pr comment`. It returns a **verdict** —
answer or escalate, with the text — and the orchestrator posts it through
`replyToThread`, whose body is `Scrubbed`.

That is the point. Rule 2 notes that an agent which posts can only be *told* not to
leak a checkout name, because no type can reach a prompt. An agent that hands its text
back can be typechecked. The worst a confused run can do is produce a verdict the
orchestrator declines to act on.

### It answers the review bot first

`comments.audience` decides whose comments it may answer, and it defaults to
**`review-bots`** — Cursor, and nobody else. `humans` is the mirror image and `all` is
both, and an unrecognised value falls back to the narrow setting, the same asymmetry
`dryRun` uses.

The reason to start there is that the cost of being wrong is different in kind. A
wrong sentence addressed to a machine is a wrong sentence; the same sentence addressed
to a colleague is your judgement on display in a repo they work in. Triaging Cursor's
false positives is also genuinely useful — one that stays open is noise on the review
for everyone who reads it afterwards.

The task text is a different job in that mode, not a softer one. It is told the
finding may well be wrong and to say concretely why, citing the code, and to resolve
when it is. It is also told, in as many words, **never to claim something has been
fixed** — it cannot change code, and "fixed in the latest commit" is both a lie and
exactly what a human would plausibly write there. A finding that might be right is
handed back, because a real bug is not something a read-only agent gets to close.

Our own agent logins and infra bots are unanswerable under every setting: one is a
loop, the other is not asking anything.

### Answering is the narrow path, not the default

`decide` is the usual ladder. What is different is the probe, which refuses far more
than it accepts, and says so for each one: the reviewer is the one owed; no thread id
(a degraded fetch, so it *cannot* be answered rather than needs no answer); the thread
is outdated, so the code it points at has moved; a bot spoke last; the thread was
truncated; the thread is more than four comments, which is a disagreement rather than
a question. Every refusal is listed on the panel — a thread nobody will look at is
still a thread someone is waiting on.

The task text then requires all of: the code itself answers it, you can point at the
specific lines, no code change is owed, no product decision, no guessing at intent.
Anything else escalates, and escalating is stated as the successful outcome.

### Reply and resolve are two grants

`replyComments` and `resolveThreads`, never one. A wrong reply is recoverable in
public — you post a correction and both are visible. Resolving removes the thread from
the reviewer's default view, so a wrong resolve does not read as a mistake, it reads
as agreement, and the person who pays is the reviewer who never learns their point
went unanswered. The reply is also posted *before* any resolve, and a failed resolve
does not fail the reply: an answered-but-untidy thread beats a thread silently closed
with nothing said.

### One answer per thread state, forever

The record key is the thread id plus its last comment's timestamp. A reviewer replying
again mints a new key and earns a fresh answer; a key already answered can never be
answered twice. Two replies to one question is the most visible failure available to
this agent, so it is made unrepresentable rather than merely unlikely.

Two sightings before acting, as with conflicts, and for the same reason: you may be
typing the answer yourself right now.

### Escalation goes through Gmail, with no credential

An unconfident thread is emailed to `comments.escalateTo`. There is no SMTP secret:
the mail goes out through the Gmail MCP connector, which a headless `claude -p` can
reach — verified, `claude.ai Gmail -> connected` in a `-p` run.

The reviewing agent does **not** get that tool. MCP tools cannot be narrowed by
argument the way `Bash(git diff *)` can, so `send_message` in its allowlist would mean
"may email anyone, anything". Instead the orchestrator spawns a separate process whose
only tool is `send_message`, whose recipient and body are fixed before it starts, and
which has no Bash, no Read and no repo. The model is a transport adapter.

The orchestrator sends it rather than the agent for the same reason it writes the log:
escalation happens when the agent was unsure or failed, which is exactly when its own
follow-through is worth least. With `escalateTo` unset, escalation still happens — it
just reaches the board and not an inbox, and the agent is told so, because one that
believes it can hand a thread to a human when nobody is listening will hand over
threads that then sit unread.

## The one hard rule

The checkout colours (`-blue`, `-red`, `-orange`, `-purple`, `-green`) are local
only. They must never reach Graphite, GitHub, or Linear.

This is enforced by the compiler, not by discipline. Outbound APIs take a branded
`Scrubbed` type, so a raw `string` cannot be passed:

```ts
postLinearComment(issueId, body: Scrubbed)   // won't compile with a plain string
```

`scrubOutbound()` rewrites what it safely can (`repo-blue` → `repo`,
absolute paths → repo-relative) and **throws** on anything it cannot, so a leak is
a loud failure in development rather than a quiet edit on a shared ticket. Local
display fields may name a checkout freely — that's the useful part. Only
`outboundDraft` is constrained.

## Notes from building it

- `~/.claude/sessions/<pid>.json` is the only place a pending permission prompt
  shows up, as `status: "waiting"`. It is not in the transcript.
- `gt state` is the only Graphite command with machine-readable output.
  `.graphite_pr_info` is only as fresh as the last `gt sync`, so live PR state
  comes from GitHub and Graphite is used for stack topology alone.
- `needs_restack` means the parent moved, not that anything conflicts — most
  restacks are clean. The queue's conflict rows come from GitHub's own `mergeable`;
  the watcher probes locally instead, and **§ The watcher** says why.
- On PRs, `agent-bot` is the agent's identity and `cursor` is the review bot, so a
  thread's last commenter tells you who owes the next move. GraphQL strips the
  `[bot]` suffix while REST keeps it — match both.
- Linear has **four** `started` states (In Progress, In Review, Needs Input,
  Paused). Map on state *name*; ids are per-team.
- A session nobody ever typed into (`promptSource: "typed"` absent) is a headless
  run — including this tool's own narrator — and is not waiting on you.
- Port-block contention compares *owning checkouts*, not raw cwds: one healthy
  instance legitimately runs services from four subdirectories.
