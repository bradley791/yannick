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
