# yannick

An **imperative queue** for one developer's in-flight work, joined from Claude Code
sessions, Linear, and Graphite/GitHub. Every row says what to do next and points at
the artifact. "3 items need attention" would be a failure.

`README.md` is the design record — every non-obvious rule is written down there with
the bug that motivated it. Read it before changing a rule.

## Run it

```bash
bun install
mkdir -p ~/.yannick && echo 'LINEAR_API_KEY=lin_api_...' >> ~/.yannick/env

yannick start          # dashboard on http://127.0.0.1:7777  (bun run start also works)
yannick restart        # after ANY server-side change; the page is served from disk
yannick                # the same queue in the terminal (one command for everything)
yannick why <id>       # every fact behind one row

bun test && bun run typecheck   # both must pass; no lint step
```

The dashboard polls every 60s and is served from disk, so a reloaded page can be
**newer than the running server** — an action that 404s says exactly that. Restart
after touching anything under `src/` except `dashboard.html`.

## Integrations

| What | How | If it is missing |
|---|---|---|
| **Claude Code sessions** | reads `~/.claude/sessions/<pid>.json` + transcripts | the premise; no session rows without it |
| **GitHub** | `gh` CLI — REST for listing (immediately consistent), GraphQL only for threads/CI | `githubHealth` degrades; rules that reason about absence go silent |
| **Linear** | GraphQL, `LINEAR_API_KEY` | no tickets, no priority ranking |
| **Graphite** | `gt state` for stack topology, `.graphite_pr_info` for URLs | stacks still group — `stackRoot()` walks PR base refs from GitHub |
| **Terminal** | `TerminalDriver` in `terminal.ts`, cmux implementation in `cmux.ts` | falls back to `manual`: hand-offs hand you the command to paste |
| **Ports** | `lsof`, to catch one dev instance serving two checkouts' code | set `YANNICK_PORT_BASES=` empty to switch the rule off |

**The terminal is the only seam expected to vary.** Nothing outside `terminal.ts`
imports `cmux.ts`. To support tmux, implement seven methods; the routes, rules and
dashboard do not change. `terminal.test.ts` shows a stub driver standing in.

Three settings are **required for full behaviour** and deliberately absent from the
source, because a login, a repo slug and a port layout are an organisation's own
detail: `YANNICK_REPO` (the outbound scrubber needs the bare repo name to recognise
`<repo>-blue` as a local clone), `YANNICK_AGENT_LOGINS` (your automation's GitHub
login, so a thread it spoke on last reads as owed by the reviewer), and
`YANNICK_PORT_BASES` (empty switches the port-conflict rule off). Put them in
`$STATE/env` beside the Linear key.

Local conventions, all env-overridable: `YANNICK_SOURCE_ROOT` (default `~/source`),
`YANNICK_CHECKOUT_SUFFIXES` (parallel clones — `-blue`, `-red`, …),
`YANNICK_REPO`, `YANNICK_PORT_BASES`, `YANNICK_TERMINAL`, `YANNICK_PORT`,
`YANNICK_HOME` (state dir, default `~/.yannick`; an existing `~/.rogo-orch` wins).

## Shape

```
collect/*  →  join.ts  →  cta/rules.ts  →  cta/narrate.ts  →  server.ts / cli.ts
 one source    streams     facts→verbs      prose only         dashboard, CLI
```

- **`cta/rules.ts`** is the product: deterministic facts→verb, no model, fully
  testable. Rows collapse three times — per PR's blockers, then the session in that
  checkout, then whole Graphite stacks.
- **`cta/narrate.ts`** may only reword `headline`/`detail`/`suggestedSteps`. It can
  never add, drop, reorder or reclassify a row, and some headlines are pinned
  against it outright.
- **`actions.ts`** holds every mutation and every agent task text. Capabilities
  default false; outbound bodies are a branded `Scrubbed` type.
- **`handoffs.ts` + `terminal.ts`** are the delegation path: write the task to a
  file, type a short command into a terminal, remember what was handed where.

## What must not be committed

`hygiene.test.ts` runs with `bun test` and fails on three things, so none of it
depends on remembering:

1. **Credentials** — matched by shape, never by value. The Linear key lives in
   `$STATE/env` at 0600 and is only ever read from the environment.
2. **State files** — `narrate-cache.json` (≈145 KB of prose about real tickets),
   `dismissed.json`, parked `*.task` prompts, the pidfile and log. All belong in
   `~/.yannick`; a copy pulled into the repo for debugging is how they would get
   committed, so the names are gitignored *and* asserted absent.
3. **Names from a local denylist** — `~/.yannick/denylist.txt`, one term per line.
   Deliberately not in the repo: writing "no Acme Corp" in a committed test names
   Acme Corp. The mechanism is public, the list is yours.

The repo currently holds no customer names, but it does cite ~100 ticket ids, ~100
PR numbers and 8 colleague logins — in comments, tests and README prose, which is
what makes them useful. Fine to share inside the company; scrub before publishing.

## Five rules that are load-bearing

1. **Absence is not evidence.** A missing PR is not a merged PR. Anything concluding
   from what is *not* there checks `githubHealth` first.
2. **Never leak a checkout name.** `-blue`/`-red` suffixes are local. Outbound
   bodies take `Scrubbed`, so a raw string will not compile; `scrubOutbound()`
   throws on what it cannot rewrite. Agent tasks that post are told the same rule in
   prose, since no type can reach them.
3. **The orchestrator runs no git.** It opens a terminal and *types*, so everything
   happens in front of the user and can be interrupted. Headless mutation is gated,
   and exactly one grant permits it unattended: `resolveConflicts`, used only by the
   conflict watcher. Everything that grant may do is written down in README
   **§ The watcher**. The watcher's own `git fetch` of the trunk is the one read-path
   exception — it writes a remote-tracking ref and nothing else.
4. **Nothing hides work.** Silencing a row needs positive evidence it is done, and a
   merged row lists every blocker it stands for. This binds the watcher to itself: a
   watcher that is off must *look* off on the board rather than be absent, and every
   attempt is appended to `watch.log` whether or not a notification survived.

5. **An agent only ever touches branches you authored.** Ownership is the PR's author
   login from GitHub — never the branch-name prefix, and never `role: "mine"`, which
   also covers PRs merely attached to your Linear tickets. It is checked for *every*
   branch in the stack, in both directions, because `gt submit --stack` force-pushes
   the ones above too. Every unknown — no login, degraded GitHub, a member with no
   open PR, a fork head — is a refusal.
