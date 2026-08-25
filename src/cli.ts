#!/usr/bin/env bun
import { buildStreams, collectSnapshot, orphanSessions } from "./join.ts";
import {
  dim,
  renderPortBlocks,
  renderBlocked,
  renderPullRequests,
  renderQueue,
  renderStreams,
  renderTickets,
} from "./render.ts";
import { actionablePrNumbers, deriveAttention } from "./cta/rules.ts";
import { findBlocked } from "./blocked.ts";
import { narrate } from "./cta/narrate.ts";
import { loadConfig } from "./config.ts";
import { unlink } from "node:fs/promises";
import {
  KILL_SWITCH_PATH,
  loadState,
  readLog,
  saveState,
  tick,
} from "./agents/resolve-conflicts/index.ts";
import {
  clearDismissed,
  dismiss,
  loadDismissed,
  partition,
  undismiss,
} from "./dismiss.ts";

const HELP = `Yannick — what to work on next

Usage
  yannick                  the imperative queue (default)
  yannick streams          checkout · branch · ticket · session · PR
  yannick blocked          work waiting on someone else
  yannick tickets          every Linear ticket assigned to me
  yannick prs              my PRs, and the ones awaiting my review
  yannick ports            dev-instance port-block ownership
  yannick why <id>         the full facts behind one queue item
  yannick dismiss <id>     hide an item from the queue for good
  yannick undismiss <id>   bring it back
  yannick dismissed        list what is hidden (--clear to unhide all)
  yannick watch            the background conflict watcher: state and history
  yannick watch on|off     pause or resume it (a file, so a wedged server obeys)
  yannick watch --once     run one pass now (--dry-run to look without acting)
  yannick watch --resume   clear the circuit breaker after a failure

Flags
  --all                      show the whole queue, not just the top 7
  --narrate                  have Claude rewrite the queue's prose (slower)
  --json                     machine-readable snapshot
  -h, --help                 this text

Notes
  Needs LINEAR_API_KEY in the environment for ticket data. Without it
  everything else still works and tickets are reported as unavailable.
`;

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    process.stdout.write(HELP);
    return 0;
  }

  const positional = args.filter((a) => !a.startsWith("-"));
  const cmd = positional[0] ?? "next";
  const config = await loadConfig();
  const snapshot = await collectSnapshot();

  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
    return 0;
  }

  // Checkouts come from Orca, so without it the queue is UNKNOWN rather than
  // empty — and every rule below reasons over checkouts. Printing an empty queue
  // would read as "nothing to do"; worse, `unstartedIssues` would offer every
  // in-flight ticket as unstarted work. Stop before any of them run.
  //
  // `--json` above is deliberately still served: the raw snapshot is for
  // debugging exactly this, and it carries `orcaReachable` to explain itself.
  if (!snapshot.orcaReachable) {
    process.stderr.write(
      "Orca is not answering, so the checkout list is unknown.\n" +
        "Nothing is shown rather than shown as empty — start Orca with `orca open`.\n",
    );
    return 1;
  }

  const streams = buildStreams(snapshot);

  switch (cmd) {
    case "next": {
      let items = deriveAttention(snapshot, streams, config.weights);
      if (args.includes("--narrate")) items = await narrate(items);
      const { visible, hidden } = partition(items, await loadDismissed());
      process.stdout.write(
        `${renderQueue(visible, args.includes("--all") ? visible.length : 7)}\n`,
      );
      if (hidden.length) {
        process.stdout.write(
          dim(`\n  ${hidden.length} dismissed — yannick dismissed\n`),
        );
      }
      break;
    }
    case "dismiss": {
      const id = positional[1];
      if (!id) {
        process.stderr.write("usage: yannick dismiss <id>\n");
        return 2;
      }
      const items = deriveAttention(snapshot, streams, config.weights);
      const item = items.find((i) => i.id === id || i.id.startsWith(id));
      if (!item) {
        process.stderr.write(`no queue item matching "${id}"\n`);
        return 1;
      }
      await dismiss(item);
      process.stdout.write(`dismissed ${item.id}: ${item.headline}\n`);
      process.stdout.write(dim(`undo with: yannick undismiss ${item.id}\n`));
      break;
    }
    case "undismiss": {
      const id = positional[1];
      if (!id) {
        process.stderr.write("usage: yannick undismiss <id>\n");
        return 2;
      }
      const { removed } = await undismiss(id);
      if (removed.length === 0) {
        process.stderr.write(`nothing dismissed matching "${id}"\n`);
        return 1;
      }
      process.stdout.write(`restored ${removed.join(", ")}\n`);
      break;
    }
    case "dismissed": {
      if (args.includes("--clear")) {
        const n = await clearDismissed();
        process.stdout.write(`restored ${n} item(s)\n`);
        break;
      }
      const map = await loadDismissed();
      const entries = Object.entries(map);
      if (entries.length === 0) {
        process.stdout.write(`${dim("nothing dismissed")}\n`);
        break;
      }
      for (const [id, e] of entries.sort((a, b) => b[1].at - a[1].at)) {
        process.stdout.write(
          `  ${id}  ${dim(new Date(e.at).toISOString().slice(0, 16).replace("T", " "))}  ${e.headline}\n`,
        );
      }
      process.stdout.write(dim(`\n  yannick undismiss <id>   or   yannick dismissed --clear\n`));
      break;
    }
    case "why": {
      const id = positional[1];
      if (!id) {
        process.stderr.write("usage: yannick why <id>\n");
        return 2;
      }
      const items = deriveAttention(snapshot, streams, config.weights);
      const item = items.find((i) => i.id === id || i.id.startsWith(id));
      if (!item) {
        process.stderr.write(`no queue item matching "${id}"\n`);
        return 1;
      }
      // The full facts, uncollapsed — this is the escape hatch from the
      // one-screen dashboard, where detail lines are clamped.
      process.stdout.write(
        `${JSON.stringify(
          {
            id: item.id,
            verb: item.verb,
            urgency: item.urgency,
            rank: item.rank,
            score: item.score,
            factors: item.factors,
            headline: item.headline,
            subtitle: item.subtitle,
            detail: item.detail,
            suggestedSteps: item.suggestedSteps,
            artifact: item.artifact,
            ticket: item.ticket,
            pr: item.pr,
            checkout: item.checkoutPath,
            facts: item.facts,
          },
          null,
          2,
        )}\n`,
      );
      break;
    }
    case "streams": {
      process.stdout.write(`${renderStreams(streams, orphanSessions(snapshot))}\n`);
      break;
    }
    case "blocked": {
      const queued = deriveAttention(snapshot, streams, config.weights);
      process.stdout.write(
        `${renderBlocked(findBlocked(snapshot, streams, actionablePrNumbers(queued)))}\n`,
      );
      break;
    }
    case "tickets": {
      process.stdout.write(`${renderTickets(snapshot.issues, streams)}\n`);
      break;
    }
    case "prs": {
      process.stdout.write(`${renderPullRequests(snapshot.pullRequests)}\n`);
      break;
    }
    case "ports": {
      process.stdout.write(`${renderPortBlocks(snapshot.portBlocks)}\n`);
      break;
    }
    case "watch": {
      return await watchCommand(positional[1], args, snapshot);
    }
    default: {
      process.stderr.write(`unknown command: ${cmd}\n\n${HELP}`);
      return 2;
    }
  }

  if (snapshot.errors.length) {
    process.stdout.write(`\n${dim(`${snapshot.errors.length} collector warning(s):`)}\n`);
    for (const e of snapshot.errors.slice(0, 8)) {
      process.stdout.write(dim(`  ${e.source}: ${e.message}\n`));
    }
  }
  return 0;
}

// Set exitCode rather than calling process.exit(): a large `--json` payload is
// written asynchronously, and exiting outright truncates it mid-write.
process.exitCode = await main();

/**
 * The watcher, from a terminal.
 *
 * Deliberately answers without the server: the state and the log are files, and the
 * one time you most want to know what an unattended agent has been doing is when
 * something is wrong with the process that was running it.
 */
async function watchCommand(
  sub: string | undefined,
  args: string[],
  snapshot: Awaited<ReturnType<typeof collectSnapshot>>,
): Promise<number> {
  if (sub === "off" || sub === "on") {
    const paused = sub === "off";
    if (paused) await Bun.write(KILL_SWITCH_PATH, "paused from the CLI\n");
    else await unlink(KILL_SWITCH_PATH).catch(() => {});
    process.stdout.write(`watcher ${paused ? "paused" : "resumed"}\n`);
    return 0;
  }

  if (args.includes("--resume")) {
    const state = await loadState();
    if (!state.breaker) {
      process.stdout.write("breaker is not open\n");
      return 0;
    }
    await saveState({ ...state, breaker: null });
    process.stdout.write(`breaker cleared (was: ${state.breaker.reason})\n`);
    return 0;
  }

  const config = await loadConfig();
  if (args.includes("--once")) {
    // Forcing dry-run is allowed here; going live from a flag is not. Turning this
    // loose stays a decision made in a config file.
    if (args.includes("--dry-run")) process.env.YANNICK_WATCH_DRY_RUN = "1";
    const status = await tick({ getSnapshot: async () => snapshot });
    process.stdout.write(`${renderWatch(status, await readLog())}\n`);
    return 0;
  }

  const { currentWatchStatus } = await import("./agents/resolve-conflicts/index.ts");
  process.stdout.write(`${renderWatch(await currentWatchStatus(), await readLog())}\n`);
  return 0;
}

function renderWatch(
  status: Awaited<ReturnType<typeof tick>>,
  log: Awaited<ReturnType<typeof readLog>>,
): string {
  const lines: string[] = [];
  const state = !status.enabled
    ? "off — resolveConflicts not granted"
    : status.paused
      ? "paused — watch.off is present"
      : status.breaker
        ? `halted — ${status.breaker.reason}`
        : status.dryRun
          ? "dry run — looking, not acting"
          : status.working
            ? `working on ${status.working.branch}`
            // "idle" read as "nothing to do" about a watcher that will act unattended.
            // The dashboard says so plainly; this had no equivalent.
            : "live — will act";

  // Shown in every state, not only the live one: "dry run" and "paused" look the same
  // whether the last scan was a minute ago or the process wedged an hour back.
  const scanned = status.lastTickAt
    ? `last scan ${new Date(status.lastTickAt).toLocaleTimeString()}`
    : "never scanned";

  lines.push(`  resolve-conflicts   ${state}   ${dim(scanned)}`);
  if (status.detail && !status.working) lines.push(dim(`  ${status.detail}`));

  for (const c of status.candidates) {
    const bits = [
      `${c.paths.length} file(s)`,
      `seen ${c.sightings}x/${c.threshold}`,
      ...(c.resets ? [`reset ${c.resets}x`] : []),
      c.attempts ? `tried ${c.attempts}x${c.lastOutcome ? ` (${c.lastOutcome})` : ""}` : "never tried",
    ];
    lines.push(`    #${c.rootPr} ${c.branch}  ${bits.join(", ")}`);
    // The URL on its own line, the way `yannick prs` prints one: a number you have
    // to go and look up is most of the work of finding it.
    if (c.rootUrl) lines.push(dim(`      ${c.rootUrl}`));
  }

  if (!log.length) {
    // No runs must say "no runs". Printing nothing reads as a section that was
    // omitted, which is a different fact from an agent that has never acted.
    lines.push("", dim("  no runs yet — it has never resolved a conflict"));
  }

  if (log.length) {
    lines.push("", `  last ${log.length} run(s)`);
    for (const line of log) {
      const when = new Date(line.at).toLocaleString();
      const secs = line.durationMs ? `${Math.round(line.durationMs / 1000)}s` : "";
      lines.push(`    ${when}  ${line.outcome.padEnd(10)} #${line.rootPr} ${line.branch} ${secs}`);
    }
  }

  return lines.join("\n");
}
