import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EventLog, readEvents } from "../../../src/log/events.js";
import { startChild } from "../../helpers/child.js";
import { useTempDirs } from "../../helpers/tmp.js";

const tempDir = useTempDirs();
const options = { nightId: "2026-12-18", pid: 4242, now: () => new Date("2026-12-18T22:00:00.123Z") };

describe("EventLog", () => {
  it("writes one envelope line per event, starting at seq 1", () => {
    const file = join(tempDir(), "runs", "n", "events.jsonl");
    const log = EventLog.open(file, options);
    log.append("night.started", { baseSha: "abc" });
    log.append("bug.state", { from: "queued", to: "reproducing" }, { bugKey: "gh-7", attempt: 1 });
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] as string)).toEqual({
      v: 1,
      seq: 1,
      ts: "2026-12-18T22:00:00.123Z",
      nightId: "2026-12-18",
      pid: 4242,
      type: "night.started",
      data: { baseSha: "abc" },
    });
    expect(JSON.parse(lines[1] as string)).toMatchObject({ seq: 2, bugKey: "gh-7", attempt: 1 });
    expect(log.lastSequence).toBe(2);
  });

  it("defaults pid and ts to this process and now", () => {
    const log = EventLog.open(join(tempDir(), "e.jsonl"), { nightId: "n" });
    const event = log.append("heartbeat", {});
    expect(event.pid).toBe(process.pid);
    expect(Number.isNaN(Date.parse(event.ts))).toBe(false);
  });

  it("continues seq across two opens", () => {
    const file = join(tempDir(), "events.jsonl");
    const first = EventLog.open(file, options);
    first.append("heartbeat", {});
    first.append("heartbeat", {});
    const second = EventLog.open(file, { ...options, pid: 5555 });
    const event = second.append("night.resumed", {});
    expect(event.seq).toBe(3);
    expect(readEvents(file).map((e) => [e.seq, e.pid])).toEqual([
      [1, 4242],
      [2, 4242],
      [3, 5555],
    ]);
  });

  it("repairs a file whose last line was cut mid-JSON and continues after the last complete line", () => {
    const file = join(tempDir(), "events.jsonl");
    const log = EventLog.open(file, options);
    log.append("heartbeat", {});
    log.append("heartbeat", {});
    const full = JSON.stringify({ v: 1, seq: 3, ts: "t", nightId: "n", pid: 1, type: "heartbeat", data: { note: "é" } });
    appendFileSync(file, full.slice(0, 40)); // a kill -9 in the middle of the third write
    const reopened = EventLog.open(file, options);
    expect(reopened.lastSequence).toBe(2);
    reopened.append("night.resumed", {});
    const text = readFileSync(file, "utf8");
    expect(text.endsWith("\n")).toBe(true);
    expect(text.split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { seq: number }).seq)).toEqual([1, 2, 3]);
  });

  it("repairs a cut inside a multi-byte character", () => {
    const file = join(tempDir(), "events.jsonl");
    const log = EventLog.open(file, options);
    log.append("heartbeat", {});
    const line = Buffer.from(
      JSON.stringify({ v: 1, seq: 2, ts: "t", nightId: "n", pid: 1, type: "heartbeat", data: { s: "日本語" } }),
    );
    appendFileSync(file, line.subarray(0, line.length - 8));
    const reopened = EventLog.open(file, options);
    expect(reopened.lastSequence).toBe(1);
    reopened.append("heartbeat", {});
    expect(readEvents(file).map((e) => e.seq)).toEqual([1, 2]);
  });

  it("keeps a complete last event that only lost its newline", () => {
    const file = join(tempDir(), "events.jsonl");
    writeFileSync(file, JSON.stringify({ v: 1, seq: 7, ts: "t", nightId: "n", pid: 1, type: "heartbeat", data: {} }));
    const log = EventLog.open(file, options);
    expect(log.lastSequence).toBe(7);
    log.append("heartbeat", {});
    expect(readEvents(file).map((e) => e.seq)).toEqual([7, 8]);
  });

  it("opens an empty file and a file with only a partial line", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "empty.jsonl"), "");
    expect(EventLog.open(join(dir, "empty.jsonl"), options).lastSequence).toBe(0);
    writeFileSync(join(dir, "partial.jsonl"), '{"v":1,"seq":1,"ty');
    const log = EventLog.open(join(dir, "partial.jsonl"), options);
    expect(log.lastSequence).toBe(0);
    expect(log.append("heartbeat", {}).seq).toBe(1);
    expect(readEvents(join(dir, "partial.jsonl"))).toHaveLength(1);
  });

  it("recovers after a real writer process is killed with SIGKILL", async () => {
    const file = join(tempDir(), "events.jsonl");
    const child = await startChild("./event-writer.ts", [file]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    await child.kill();
    const before = readEvents(file);
    expect(before.length).toBeGreaterThan(0);
    const log = EventLog.open(file, options);
    expect(log.lastSequence).toBe(before.length);
    log.append("night.resumed", {});
    const seqs = readEvents(file).map((e) => e.seq);
    expect(seqs).toEqual(seqs.map((_, index) => index + 1));
    expect(readFileSync(file, "utf8").endsWith("\n")).toBe(true);
  }, 30_000);
});

describe("readEvents", () => {
  it("skips lines that do not parse or are not events, and returns [] for a missing file", () => {
    const dir = tempDir();
    const file = join(dir, "events.jsonl");
    const good = (seq: number): string =>
      JSON.stringify({ v: 1, seq, ts: "t", nightId: "n", pid: 1, type: "heartbeat", data: {} });
    writeFileSync(file, [good(1), "garbage {", "", "42", "null", '{"seq": "x"}', good(2), '{"v":1,"seq":3,"ty'].join("\n"));
    expect(readEvents(file).map((e) => e.seq)).toEqual([1, 2]);
    expect(readEvents(join(dir, "missing.jsonl"))).toEqual([]);
  });
});
