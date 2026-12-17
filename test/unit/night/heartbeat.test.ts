import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventLog, readEvents } from "../../../src/log/events.js";
import { Heartbeat, realHeartbeatTimer } from "../../../src/night/heartbeat.js";
import { useTempDirs } from "../../helpers/tmp.js";

const tempDir = useTempDirs();

afterEach(() => {
  vi.useRealTimers();
});

describe("realHeartbeatTimer", () => {
  it("ticks at the interval it is given until it is cancelled", () => {
    vi.useFakeTimers();
    const tick = vi.fn();
    const cancel = realHeartbeatTimer(tick, 15_000);
    vi.advanceTimersByTime(14_999);
    expect(tick).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(tick).toHaveBeenCalledTimes(1);
    cancel();
    vi.advanceTimersByTime(60_000);
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it("does not keep the process alive", () => {
    const unref = vi.spyOn(globalThis, "setInterval");
    const cancel = realHeartbeatTimer(() => undefined, 15_000);
    const handle = unref.mock.results[0]?.value as { hasRef: () => boolean };
    expect(handle.hasRef()).toBe(false);
    cancel();
    unref.mockRestore();
  });
});

describe("Heartbeat", () => {
  function rig(): { log: EventLog; beat: Heartbeat; fire: () => void; file: string } {
    const file = join(tempDir(), "events.jsonl");
    const log = EventLog.open(file, { nightId: "n", pid: 1 });
    let tick: () => void = () => undefined;
    const beat = new Heartbeat(log, (fn) => {
      tick = fn;
      return () => undefined;
    });
    beat.start();
    return { log, beat, fire: () => tick(), file };
  }
  const beats = (file: string): Record<string, unknown>[] => readEvents(file).filter((e) => e.type === "heartbeat").map((e) => e.data);

  it("follows the current bug and step, and forgets them when the bug ends", () => {
    const { log, fire, file } = rig();
    fire();
    log.append("step.started", { step: "fix" }, { bugKey: "gh-1" });
    fire();
    log.append("step.finished", { step: "fix" }, { bugKey: "gh-1" });
    fire();
    log.append("bug.state", { from: "checking", to: "published" }, { bugKey: "gh-1" });
    fire();
    expect(beats(file)).toEqual([
      { intervalMs: 15000 },
      { intervalMs: 15000, currentBug: "gh-1", step: "fix" },
      { intervalMs: 15000, currentBug: "gh-1" },
      { intervalMs: 15000 },
    ]);
  });

  it("shows a pause and a provider wait as waiting, and clears each when it is over", () => {
    const { log, fire, file } = rig();
    log.append("night.paused", { reason: "down", since: "2026-12-18T02:00:00.000Z" });
    fire();
    log.append("provider.waiting", { who: "github" }); // a wait inside a pause changes nothing
    fire();
    log.append("night.unpaused", { pausedMs: 1, checks: 1 });
    fire();
    log.append("provider.waiting", { who: "github", waitedMs: 0 });
    fire();
    log.append("provider.waiting", { who: "github", waitedMs: 5 });
    fire();
    log.append("agent.call", {});
    fire();
    const all = beats(file);
    expect(all[0]).toMatchObject({ waiting: { reason: "down", since: "2026-12-18T02:00:00.000Z" } });
    expect(all[1]).toMatchObject({ waiting: { reason: "down" } });
    expect(all[2]).toEqual({ intervalMs: 15000 });
    const first = all[3] as { waiting: { reason: string; since: string } };
    expect(first.waiting.reason).toBe("waiting for github");
    expect((all[4] as { waiting: { since: string } }).waiting.since).toBe(first.waiting.since);
    expect(all[5]).toEqual({ intervalMs: 15000 });
  });

  it.each(["night.finished", "night.stopped", "night.interrupted"])("is stopped by %s before anything else can be written", (type) => {
    const { log, fire, file } = rig();
    log.append(type as "night.finished", {});
    fire();
    log.append("bug.state", {});
    fire();
    expect(readEvents(file).map((e) => e.type)).toEqual([type, "bug.state"]);
  });

  it("stop() ends it for good, also when called twice, and a start after the stop does nothing", () => {
    const { beat, fire, file } = rig();
    beat.stop();
    beat.stop();
    fire();
    beat.start();
    fire();
    expect(readEvents(file)).toEqual([]);
  });

  it("does not throw out of its timer when the log cannot be written", () => {
    const { fire, log } = rig();
    vi.spyOn(log, "append").mockImplementation(() => {
      throw new Error("disk full");
    });
    expect(() => {
      fire();
    }).not.toThrow();
  });
});
