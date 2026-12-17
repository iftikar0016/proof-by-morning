import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EventLog, readEvents } from "../../../src/log/events.js";
import { renderEvent } from "../../../src/log/render.js";
import { useTempDirs } from "../../helpers/tmp.js";

const tempDir = useTempDirs();
const fixtures = join(import.meta.dirname, "..", "..", "fixtures", "events");
const UTC = { timeZone: "UTC" };

const ALL_TYPES = [
  "night.started", "night.resumed", "night.interrupted", "night.finished", "heartbeat", "orphan.killed", "orphan.unchecked",
  "orphan.containers", "config.changed", "cap.hit", "triage.finished", "bug.state", "bug.restarted", "step.started",
  "step.finished", "tirion.started", "tirion.finished", "agent.call", "agent.unusable", "provider.waiting", "night.paused",
  "sonar.baseline", "night.unpaused", "night.stopped", "triage.fallback", "review.result", "review.unusable", "proof.result",
  "pr.opened", "pr.label_failed", "question.drafted", "sonar.disagreed", "triage.added", "watch.waiting",
];

const event = (type: string, data: unknown, extra: Record<string, unknown> = {}): unknown => ({ v: 1, seq: 1, ts: "2026-12-18T02:14:07.000Z", nightId: "n", pid: 1, type, data, ...extra });

describe("renderEvent: times inside the text", () => {
  it("turns an ISO time into HH:MM:SS and leaves other text alone", () => {
    const line = renderEvent(event("heartbeat", { currentBug: "gh-1", waiting: { reason: "the model API is down", since: "2026-12-18T03:37:25.123Z" } }), UTC);
    expect(line).toContain("waiting: the model API is down since 03:37:25");
    expect(line).not.toContain("2026-12-18T");
    const odd = renderEvent(event("cap.hit", { cap: "2026-13-45T99:99:99Z and 2026-12-18T03:37 and 12345" }), UTC);
    expect(odd).toContain("2026-12-18T03:37 and 12345");
    expect(renderEvent(event("cap.hit", { cap: "x 2026-12-18T05:00:00+02:00 y" }), UTC)).toContain("x 03:00:00 y");
  });
});

describe("renderEvent: triage", () => {
  it("says how many reports were put last and why", () => {
    const bugs = [{ key: "gh-1" }, { key: "gh-2" }];
    expect(renderEvent(event("triage.finished", { bugs }), UTC)).toContain("triage ranked 2 bugs");
    const line = renderEvent(event("triage.finished", { bugs, putLast: { reports: 3, kinds: { spam: 1, feature: 2 } } }), UTC);
    expect(line).toContain("triage ranked 2 bugs, 3 reports put last (2 feature, 1 spam)");
  });
});

describe("renderEvent: state names", () => {
  it("says the end of a night in the words of stateWords", () => {
    const line = renderEvent(event("night.finished", { prs: 0, tirionCalls: 1, counts: { publish_skipped_cap: 2, gave_up: 1, queued: 0 } }), UTC);
    expect(line).toContain("2 proven, not published, 1 given up");
    expect(line).not.toContain("publish_skipped_cap");
    expect(renderEvent(event("step.finished", { step: "x", state: "publish_skipped_cap" }), UTC)).toContain("x finished: proven, not published");
  });
});

describe("renderEvent", () => {
  const events = readEvents(join(fixtures, "night.jsonl"));

  it("renders the golden night: one line per event, every type of event once at least", async () => {
    expect(new Set(events.map((e) => e.type))).toEqual(new Set(ALL_TYPES));
    const lines = events.map((e) => renderEvent(e, UTC));
    await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot(join(fixtures, "night.run.log"));
  });

  it("puts time, bug, role with attempt and plain words in columns", () => {
    expect(renderEvent(event("tirion.finished", { role: "fixer", status: "ok", exitCode: 0, durationMs: 13000, costUsd: 0.0023 }, { bugKey: "gh-12", attempt: 2 }), UTC)).toBe(
      "02:14:07  gh-12     fixer a2        Tirion finished in 13 s ($0.0023)",
    );
    expect(renderEvent(event("proof.result", { accepted: false, reason: "2 existing tests failed", rules: [{ id: "P3", pass: false }] }, { bugKey: "gh-12", attempt: 2 }), UTC)).toBe(
      "02:14:07  gh-12     skeptic a2      REJECTED at P3: 2 existing tests failed",
    );
    expect(renderEvent(event("provider.waiting", { who: "agent:x", status: 529, attempt: 1, delayMs: 1000, waitedMs: 40000 }), UTC)).toContain("waiting for the model API (529), 40 s so far");
    expect(renderEvent(event("night.resumed", { lastSeq: 3, gapMs: 12000, previousPid: 1, bugsDone: 1 }), UTC)).toContain("night resumed after 12 s in the dark; 1 bug already finished");
  });

  it("uses the time zone it is given, and the machine's own without one", () => {
    expect(renderEvent(event("heartbeat", {}), { timeZone: "Asia/Kolkata" }).slice(0, 8)).toBe("07:44:07");
    const local = new Date("2026-12-18T02:14:07.000Z");
    const two = (n: number): string => String(n).padStart(2, "0");
    expect(renderEvent(event("heartbeat", {})).slice(0, 8)).toBe(`${two(local.getHours())}:${two(local.getMinutes())}:${two(local.getSeconds())}`);
  });

  it("keeps a hostile title with line breaks and escape codes on one line", () => {
    const hostile = "fix\nthe\r\ncart\u001b[2J\u001b]0;pwned\u0007 total\u2028now\u0085";
    for (const type of ALL_TYPES) {
      const line = renderEvent(
        event(type, { reason: hostile, step: hostile, role: hostile, agent: hostile, detail: hostile, error: hostile, path: hostile, url: hostile, signal: hostile, who: hostile, cap: hostile, from: hostile, to: hostile, key: hostile }, { bugKey: hostile, attempt: 1 }),
        UTC,
      );
      for (const char of line) {
        const code = char.charCodeAt(0);
        expect(code >= 32 && !(code >= 127 && code < 160) && code !== 0x2028 && code !== 0x2029, `${type}: ${JSON.stringify(line)}`).toBe(true);
      }
    }
  });

  it("never throws, and gives a plain line for an unknown type or an odd payload", () => {
    expect(renderEvent(event("something.new", { a: 1, b: "x" }), UTC)).toContain("something.new a=1 b=x");
    const odd: unknown[] = [null, undefined, 42, "text", [], {}, event("bug.state", null), event("proof.result", { rules: "no" }), event("night.finished", { counts: 5 }), event("agent.call", { requests: "many" }), event(7 as unknown as string, {}), { ...(event("heartbeat", {}) as object), ts: "not a time" }];
    for (const value of odd) {
      const line = renderEvent(value, UTC);
      expect(typeof line).toBe("string");
      expect(line).not.toMatch(/[\r\n]/);
    }
    expect(renderEvent({ ...(event("heartbeat", {}) as object), ts: "not a time" }, UTC).startsWith("--:--:--")).toBe(true);
    expect(renderEvent(event("heartbeat", {}), { timeZone: "Not/AZone" })).toContain("still running");
  });
});

describe("run.log of an EventLog", () => {
  const options = { nightId: "n", pid: 1, now: () => new Date("2026-12-18T02:14:07.000Z"), timeZone: "UTC" };

  it("gets one line per event, written after the redacted event", () => {
    const dir = tempDir();
    const log = EventLog.open(join(dir, "events.jsonl"), { ...options, redact: (text) => text.replaceAll("SECRET", "***") });
    log.append("cap.hit", { cap: "night", detail: "SECRET spent" });
    log.append("heartbeat", { intervalMs: 15000 });
    const text = readFileSync(join(dir, "run.log"), "utf8");
    expect(text).toBe("02:14:07  -         night           cap reached: night: *** spent\n02:14:07  -         night           still running\n");
  });

  it("is rebuilt on open when a kill left it with another number of lines", () => {
    const dir = tempDir();
    const file = join(dir, "events.jsonl");
    const log = EventLog.open(file, options);
    log.append("heartbeat", {});
    log.append("night.paused", { reason: "down", since: "x" });
    log.append("night.unpaused", { pausedMs: 1000, checks: 1 });
    const whole = readFileSync(join(dir, "run.log"), "utf8");
    // Cut after the second line, in the middle of the third; and missing altogether; and with a line too many.
    writeFileSync(join(dir, "run.log"), `${whole.split("\n").slice(0, 2).join("\n")}\n02:14:07  -  nig`);
    expect(readFileSync(join(dir, "run.log"), "utf8")).not.toBe(whole);
    EventLog.open(file, options);
    expect(readFileSync(join(dir, "run.log"), "utf8")).toBe(whole);
    writeFileSync(join(dir, "run.log"), whole.split("\n").slice(0, 1).join("\n") + "\n");
    EventLog.open(file, options);
    expect(readFileSync(join(dir, "run.log"), "utf8")).toBe(whole);
    writeFileSync(join(dir, "run.log"), `${whole}extra\n`);
    EventLog.open(file, options);
    expect(readFileSync(join(dir, "run.log"), "utf8")).toBe(whole);
    writeFileSync(join(dir, "run.log"), "");
    const again = EventLog.open(file, options);
    expect(readFileSync(join(dir, "run.log"), "utf8")).toBe(whole);
    again.append("heartbeat", {});
    expect(readFileSync(join(dir, "run.log"), "utf8").split("\n").filter(Boolean)).toHaveLength(4);
  });

  it("is rebuilt after the events file lost a partial last line, and not touched when it is right", () => {
    const dir = tempDir();
    const file = join(dir, "events.jsonl");
    const log = EventLog.open(file, options);
    log.append("heartbeat", {});
    appendFileSync(file, '{"v":1,"seq":2,"ty');
    EventLog.open(file, options);
    expect(readFileSync(join(dir, "run.log"), "utf8").split("\n").filter(Boolean)).toHaveLength(1);
  });

  it("never stops the night when run.log cannot be written", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "run.log")); // a directory where the file should be
    const log = EventLog.open(join(dir, "events.jsonl"), options);
    expect(log.append("heartbeat", {}).seq).toBe(1);
    expect(log.append("heartbeat", {}).seq).toBe(2);
    expect(readEvents(join(dir, "events.jsonl"))).toHaveLength(2);
  });

  it("is not written before the event is safely in events.jsonl, and a listener that throws is ignored", () => {
    const dir = tempDir();
    const log = EventLog.open(join(dir, "events.jsonl"), options);
    const seen: number[] = [];
    log.onAppend((e) => {
      seen.push(readEvents(join(dir, "events.jsonl")).length);
      expect(readFileSync(join(dir, "run.log"), "utf8").split("\n").filter(Boolean)).toHaveLength(e.seq);
      throw new Error("a bad listener");
    });
    log.append("heartbeat", {});
    log.append("heartbeat", {});
    expect(seen).toEqual([1, 2]);
  });
});
