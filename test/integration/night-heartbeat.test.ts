import { describe, expect, it } from "vitest";
import { ProviderAuthError } from "../../src/agents/provider.js";
import type { HeartbeatTimer } from "../../src/night/heartbeat.js";
import type { NightPorts } from "../../src/night/ports.js";
import { TirionFailedError } from "../../src/roles/tirion-call.js";
import { nightIn } from "../helpers/pbm-inprocess.js";
import { agentFixture, createPbmWorld } from "../helpers/pbm-world.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";
import { useTempDirs } from "../helpers/tmp.js";

// The heartbeat of a night (SPEC 10.2), with a timer the test drives by hand: nothing here waits 15 real seconds.
useRealProcessTimeout();
const tempDir = useTempDirs();
const NIGHT_TIMEOUT_MS = 120_000;

function manualTimer(): { readonly timer: HeartbeatTimer; fire: () => void; readonly intervals: number[]; cancelled: () => boolean } {
  let tick: (() => void) | undefined;
  let cancelled = false;
  const intervals: number[] = [];
  return {
    timer: (fn, ms) => {
      tick = fn;
      intervals.push(ms);
      return () => {
        cancelled = true;
      };
    },
    fire: () => tick?.(),
    intervals,
    cancelled: () => cancelled,
  };
}

/** Fires the timer whenever the night's clock is asked to wait, i.e. in the middle of a provider wait or a pause. */
function tickOnSleep(fire: () => void): (ports: NightPorts) => NightPorts {
  return (ports) => ({
    ...ports,
    clock: {
      now: () => ports.clock.now(),
      sleep: (ms, signal) => {
        fire();
        return ports.clock.sleep(ms, signal);
      },
    },
  });
}

describe("the heartbeat of a night", () => {
  it("goes on during a Tirion call that does not return, with the bug and the step, and ends with the night", async () => {
    const world = createPbmWorld(tempDir());
    const t = manualTimer();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let first = true;
    const night = nightIn(
      world,
      (ports) => ({
        ...ports,
        tirion: {
          run: async (req, signal) => {
            if (first) {
              first = false;
              entered();
              await gate;
            }
            return ports.tirion.run(req, signal);
          },
        },
      }),
      { heartbeatTimer: t.timer },
    );
    await inside;
    t.fire();
    t.fire();
    const during = world.events().filter((event) => event.type === "heartbeat");
    expect(during).toHaveLength(2);
    expect(during[0]?.data).toEqual({ intervalMs: 15000, currentBug: "gh-1", step: "reproduce" });
    expect(world.types().slice(-3)).toEqual(["tirion.started", "heartbeat", "heartbeat"]);
    release();
    expect((await night).exitCode).toBe(0);

    expect(t.intervals).toEqual([15000]);
    expect(t.cancelled()).toBe(true);
    const types = world.types();
    expect(types.at(-1)).toBe("night.finished");
    const before = types.length;
    t.fire(); // a tick that was already on its way when the night ended
    expect(world.types()).toHaveLength(before);
  }, NIGHT_TIMEOUT_MS);

  it("says it is waiting during a provider wait, and no longer once the wait is over", async () => {
    const triage = agentFixture("default.json")["triage-agent"] ?? [];
    const world = createPbmWorld(tempDir(), { agents: { ...agentFixture("default.json"), "triage-agent": [{ status: 529 }, ...triage] } });
    const t = manualTimer();
    const result = await nightIn(
      world,
      (ports) => {
        const slept = tickOnSleep(t.fire)(ports);
        return { ...slept, tirion: { run: (req, signal) => (t.fire(), ports.tirion.run(req, signal)) } };
      },
      { heartbeatTimer: t.timer },
    );
    expect(result.exitCode).toBe(0);
    const events = world.events();
    const beats = events.filter((event) => event.type === "heartbeat");
    const waiting = beats.find((event) => (event.data as { waiting?: unknown }).waiting !== undefined);
    expect(waiting).toBeDefined();
    expect((waiting?.data as { waiting: { reason: string; since: string } }).waiting.reason).toContain("agent:triage-agent");
    expect(events.findIndex((event) => event.type === "provider.waiting")).toBeLessThan(events.indexOf(waiting ?? events[0]!));
    const after = beats.find((event) => event.seq > (waiting?.seq ?? 0));
    expect(after).toBeDefined();
    expect((after?.data as { waiting?: unknown }).waiting).toBeUndefined();
  }, NIGHT_TIMEOUT_MS);

  it("goes on during a pause, with waiting set, and the pause's end clears it", async () => {
    const world = createPbmWorld(tempDir());
    const t = manualTimer();
    let failed = false;
    const result = await nightIn(
      world,
      (ports) => {
        const slept = tickOnSleep(t.fire)(ports);
        return {
          ...slept,
          tirion: {
            run: (req, signal) => {
              if (!failed) {
                failed = true;
                return Promise.reject(new TirionFailedError("reproducer", "exit 1"));
              }
              t.fire();
              return ports.tirion.run(req, signal);
            },
          },
        };
      },
      { heartbeatTimer: t.timer },
    );
    expect(result.exitCode).toBe(0);
    const events = world.events();
    const paused = events.findIndex((event) => event.type === "night.paused");
    const unpaused = events.findIndex((event) => event.type === "night.unpaused");
    expect(paused).toBeGreaterThanOrEqual(0);
    const during = events.slice(paused, unpaused).filter((event) => event.type === "heartbeat");
    expect(during).toHaveLength(1);
    expect((during[0]?.data as { waiting: { reason: string } }).waiting.reason).toContain("reproduce");
    const later = events.slice(unpaused).find((event) => event.type === "heartbeat");
    expect((later?.data as { waiting?: unknown }).waiting).toBeUndefined();
  }, NIGHT_TIMEOUT_MS);

  it("stops with a night that is stopped, and night.resumed keeps its lastSeq with heartbeats in the log", async () => {
    const world = createPbmWorld(tempDir());
    const t = manualTimer();
    const first = await nightIn(
      world,
      (ports) => ({ ...ports, tirion: { run: () => (t.fire(), Promise.reject(new ProviderAuthError(401))) } }),
      { heartbeatTimer: t.timer },
    );
    expect(first.exitCode).toBe(5);
    const events = world.events();
    expect(events.at(-1)?.type).toBe("night.stopped");
    expect(events.filter((event) => event.type === "heartbeat")).toHaveLength(1);
    expect(t.cancelled()).toBe(true);
    t.fire();
    expect(world.events()).toHaveLength(events.length);

    const t2 = manualTimer();
    const second = await nightIn(world, (ports) => ports, { heartbeatTimer: t2.timer });
    expect(second.exitCode).toBe(0);
    const resumed = world.events().find((event) => event.type === "night.resumed");
    expect(resumed?.data).toMatchObject({ lastSeq: events.at(-1)?.seq });
    expect(typeof (resumed?.data as { gapMs: unknown }).gapMs).toBe("number");
    expect(world.types().at(-1)).toBe("night.finished");
  }, NIGHT_TIMEOUT_MS);

  it("is not started for a night that a signal ended before it began, and a night interrupted ends with night.interrupted", async () => {
    const world = createPbmWorld(tempDir());
    const t = manualTimer();
    const controller = new AbortController();
    const result = await nightIn(
      world,
      (ports) => ({
        ...ports,
        tirion: {
          run: (req, signal) => {
            t.fire();
            controller.abort();
            return ports.tirion.run(req, signal);
          },
        },
      }),
      { heartbeatTimer: t.timer, signal: controller.signal },
    );
    expect(result.exitCode).toBe(130);
    expect(world.types().at(-1)).toBe("night.interrupted");
    expect(t.cancelled()).toBe(true);
    const length = world.events().length;
    t.fire();
    expect(world.events()).toHaveLength(length);
  }, NIGHT_TIMEOUT_MS);
});
