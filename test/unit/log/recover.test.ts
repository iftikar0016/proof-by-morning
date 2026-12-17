import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EventLog, readEvents } from "../../../src/log/events.js";
import { recoverMissingEvents } from "../../../src/log/recover.js";
import { TERMINAL_STATES } from "../../../src/types.js";
import type { BugKey, BugLedgerEntry, BugState, Ledger, PbmEvent } from "../../../src/types.js";
import { useTempDirs } from "../../helpers/tmp.js";

const tempDir = useTempDirs();
const HAPPENED = "2026-12-17T23:00:00.000Z";
const WRITTEN = "2026-12-18T05:00:00.000Z";
const PR = { number: 7, url: "https://example.invalid/pull/7", branch: "pbm/gh-1", headSha: "abc" };

function ledgerOf(entries: Record<string, Partial<BugLedgerEntry> & { state: BugState }>): Ledger {
  const bugs: Record<BugKey, BugLedgerEntry> = {};
  for (const [key, entry] of Object.entries(entries) as [BugKey, Partial<BugLedgerEntry> & { state: BugState }][]) {
    bugs[key] = { key, attempts: 1, vetoes: 0, updatedAt: HAPPENED, ...entry };
  }
  return { backlog: Object.keys(entries).map((key) => ({ key })), bugs } as unknown as Ledger;
}

function open(file: string): EventLog {
  return EventLog.open(file, { nightId: "2026-12-18", now: () => new Date(WRITTEN) });
}

/** What an event says, without when and in which order it was written. */
function shape(events: readonly PbmEvent[]): unknown[] {
  return events.map((event) => ({ type: event.type, bugKey: event.bugKey, data: event.data }));
}

function logUntil(file: string, state: BugState, withState = true): EventLog {
  const log = open(file);
  log.append("night.started", {});
  log.append("bug.state", { from: "queued", to: "reproducing" }, { bugKey: "gh-1" });
  if (withState) {
    log.append("bug.state", { from: "reproducing", to: state }, { bugKey: "gh-1" });
  }
  return log;
}

describe("recoverMissingEvents", () => {
  it.each(TERMINAL_STATES.map((state) => [state]))("writes the move to %s that the ledger holds and the log lacks, once, marked recovered", (state) => {
    const file = join(tempDir(), "events.jsonl");
    const log = logUntil(file, "fixing", false);
    log.append("bug.state", { from: "reproducing", to: "fixing" }, { bugKey: "gh-1" });
    const pr = state === "published" ? { pr: PR } : {};
    const ledger = ledgerOf({ "gh-1": { state, reason: "because", ...pr } });

    const written = recoverMissingEvents(ledger, log);
    const events = readEvents(file);
    const last = events.filter((event) => event.type === "bug.state").at(-1);

    expect(written).toBe(state === "published" ? 2 : 1);
    expect(last?.data).toEqual({ from: "fixing", to: state, reason: "because", recovered: true, happenedAt: HAPPENED });
    // A second start finds nothing more to write.
    expect(recoverMissingEvents(ledger, open(file))).toBe(0);
    expect(readEvents(file)).toHaveLength(events.length);
  });

  it("takes `ts` from the time of writing and `happenedAt` from the ledger", () => {
    const file = join(tempDir(), "events.jsonl");
    const log = logUntil(file, "fixing", false);
    recoverMissingEvents(ledgerOf({ "gh-1": { state: "not_reproduced" } }), log);
    const event = readEvents(file).at(-1);
    expect(event?.ts).toBe(WRITTEN);
    expect(event?.data).toMatchObject({ happenedAt: HAPPENED, recovered: true });
    expect(event?.seq).toBe(3);
  });

  it("writes pr.opened and the state event when the log has neither", () => {
    const file = join(tempDir(), "events.jsonl");
    const log = logUntil(file, "fixing", false);
    recoverMissingEvents(ledgerOf({ "gh-1": { state: "published", pr: PR } }), log);
    const events = readEvents(file).slice(2);
    expect(events.map((event) => event.type)).toEqual(["pr.opened", "bug.state"]);
    expect(events[0]?.data).toEqual({ number: 7, url: PR.url, branch: PR.branch, recovered: true, happenedAt: HAPPENED });
    expect(events[0]?.bugKey).toBe("gh-1");
  });

  it("writes only pr.opened when the log already has the state event, and only the state when it has pr.opened", () => {
    const ledger = ledgerOf({ "gh-1": { state: "published", pr: PR } });
    const withState = join(tempDir(), "a.jsonl");
    const a = logUntil(withState, "published");
    expect(recoverMissingEvents(ledger, a)).toBe(1);
    expect(readEvents(withState).at(-1)?.type).toBe("pr.opened");

    const withPr = join(tempDir(), "b.jsonl");
    const b = logUntil(withPr, "published", false);
    b.append("pr.opened", { number: 7 }, { bugKey: "gh-1" });
    expect(recoverMissingEvents(ledger, b)).toBe(1);
    expect(readEvents(withPr).at(-1)?.type).toBe("bug.state");
  });

  it("starts from queued for a bug the log never mentions, and skips one that is up to date", () => {
    const file = join(tempDir(), "events.jsonl");
    const log = open(file);
    log.append("night.started", {});
    recoverMissingEvents(ledgerOf({ "gh-1": { state: "queued" }, "gh-2": { state: "errored", reason: "x" } }), log);
    const events = readEvents(file);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ type: "bug.state", bugKey: "gh-2", data: { from: "queued", to: "errored" } });
  });

  it("repairs a log whose last line was half written", () => {
    const file = join(tempDir(), "events.jsonl");
    logUntil(file, "fixing");
    appendFileSync(file, '{"v":1,"seq":4,"ts":"2026-12-18T0');
    const log = open(file);
    expect(recoverMissingEvents(ledgerOf({ "gh-1": { state: "gave_up", reason: "r" } }), log)).toBe(1);
    const events = readEvents(file);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(events.at(-1)?.data).toMatchObject({ from: "fixing", to: "gave_up", recovered: true });
  });

  it("writes nothing twice when it is killed in the middle of its own writing, three times", () => {
    const ledger = ledgerOf({ "gh-1": { state: "published", pr: PR, reason: "ok" }, "gh-2": { state: "disputed", reason: "d" } });
    const clean = join(tempDir(), "clean.jsonl");
    logUntil(clean, "fixing", false);
    recoverMissingEvents(ledger, open(clean));

    const file = join(tempDir(), "killed.jsonl");
    logUntil(file, "fixing", false);
    // The three events to write are survived by 0, then 1, then 1 of them: each time one more is written, one is lost.
    for (const [kill, survives] of [0, 1, 1].entries()) {
      // A restart opens the log again; the process dies just before its (kill+1)th append is made, or in the middle of the line.
      const log = open(file);
      const real = log.append.bind(log);
      let appends = 0;
      log.append = ((...args: Parameters<EventLog["append"]>) => {
        if (appends === survives) {
          if (kill === 1) {
            appendFileSync(file, '{"v":1,"seq":99,"ty');
          }
          throw new Error("killed");
        }
        appends += 1;
        return real(...args);
      }) as EventLog["append"];
      expect(() => recoverMissingEvents(ledger, log)).toThrow("killed");
    }
    recoverMissingEvents(ledger, open(file));

    const events = readEvents(file);
    expect(shape(events)).toEqual(shape(readEvents(clean)));
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
  });
});
