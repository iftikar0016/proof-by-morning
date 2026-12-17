// Events a kill left out of the log (docs/SPEC.md 6.5, 10.2). The ledger is written before the event, so a process killed
// between the two leaves a move that the ledger holds and the log does not. On the next start those moves are appended,
// once, with `recovered: true`.
//
// Times stay honest: the event is written now and its `ts` says so. When the move really happened (the ledger's `updatedAt`)
// is in `data.happenedAt`, never in `ts`, so the log is still in the order it was written and no event claims an earlier time.
import type { BugKey, BugState, Ledger } from "../types.js";
import type { EventLog } from "./events.js";
import { readEvents } from "./events.js";

/** The marks of an event that was written late. */
export function recoveredData(happenedAt: string): { readonly recovered: true; readonly happenedAt: string } {
  return { recovered: true, happenedAt };
}

interface Seen {
  lastTo: BugState | undefined;
  prOpened: boolean;
}

/**
 * Appends what the ledger holds and the log does not: for each bug of the backlog, `pr.opened` if it has a PR that the log
 * never announced, then one `bug.state` from the last state the log knows (`queued` when it knows none) to the ledger's.
 * What the log already holds, a recovered event included, is never written again, so a kill in the middle of this, or three
 * more kills, change nothing about how often an event is there. Returns how many events it wrote.
 */
export function recoverMissingEvents(ledger: Ledger, events: EventLog): number {
  const seen = new Map<BugKey, Seen>();
  for (const event of readEvents(events.file)) {
    if (event.bugKey === undefined) {
      continue;
    }
    const entry = seen.get(event.bugKey) ?? { lastTo: undefined, prOpened: false };
    if (event.type === "bug.state") {
      const to = (event.data as { to?: unknown }).to;
      if (typeof to === "string") {
        entry.lastTo = to as BugState;
      }
    } else if (event.type === "pr.opened") {
      entry.prOpened = true;
    }
    seen.set(event.bugKey, entry);
  }
  let written = 0;
  for (const bug of ledger.backlog) {
    const entry = ledger.bugs[bug.key];
    if (entry === undefined) {
      continue;
    }
    const known = seen.get(bug.key);
    if (entry.pr !== undefined && known?.prOpened !== true) {
      events.append("pr.opened", { number: entry.pr.number, url: entry.pr.url, branch: entry.pr.branch, ...recoveredData(entry.updatedAt) }, { bugKey: bug.key });
      written += 1;
    }
    const from: BugState = known?.lastTo ?? "queued";
    if (from !== entry.state) {
      events.append("bug.state", { from, to: entry.state, ...(entry.reason === undefined ? {} : { reason: entry.reason }), ...recoveredData(entry.updatedAt) }, { bugKey: bug.key });
      written += 1;
    }
  }
  return written;
}
