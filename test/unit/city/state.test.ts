import { describe, expect, it } from "vitest";
import { BLACKOUT_AFTER_MS, cityLine, countsLine, initialCityState, looksOf, modeLabel, plain, reduce, replayNow, timeOfDay, view } from "../../../src/city/state.js";
import type { CityState } from "../../../src/city/state.js";
import type { BugKey, EventType, PbmEvent } from "../../../src/types.js";

const T0 = Date.parse("2026-01-01T02:00:00.000Z");
let seq = 0;

function ev(type: EventType | "mystery.event", atSec: number, data: Record<string, unknown> = {}, extra: { bugKey?: BugKey; attempt?: number; pid?: number } = {}): PbmEvent {
  seq += 1;
  return { v: 1, seq, ts: new Date(T0 + atSec * 1000).toISOString(), nightId: "n1", pid: extra.pid ?? 100, type: type as EventType, data, ...(extra.bugKey === undefined ? {} : { bugKey: extra.bugKey }) };
}

function run(events: readonly PbmEvent[], from: CityState = initialCityState): CityState {
  return events.reduce(reduce, from);
}

const at = (sec: number): number => T0 + sec * 1000;

const triage = ev("triage.finished", 1, {
  bugs: [
    { key: "gh-2", rank: 2, title: "second <b>bug</b>" },
    { key: "gh-1", rank: 1, title: "first" },
    { key: "gh-3", rank: 3, title: "third" },
  ],
});
const start = ev("night.started", 0, { fake: true });

function colours(state: CityState, sec: number, alive: boolean | undefined = true): string[] {
  return view(state, at(sec), alive).windows.map((w) => w.colour);
}

describe("city reducer: windows", () => {
  it("makes one window per bug, in rank order, with titles as plain text", () => {
    const v = view(run([start, triage]), at(2), true);
    expect(v.windows.map((w) => w.key)).toEqual(["gh-1", "gh-2", "gh-3"]);
    expect(v.windows[1]?.title).toBe("second <b>bug</b>");
    expect(v.fake).toBe(true);
    expect(v.totals).toMatchObject({ bugs: 3, dark: 3 });
  });

  it("gives every state its colour and marker", () => {
    const expected: Record<string, string> = {
      queued: "dark", reproducing: "dark", skipped_cap: "dark",
      reproduced: "red", fixing: "red", checking: "red", rejected: "red",
      accepted: "green", published: "green", publish_skipped_cap: "green",
      disputed: "amber", unreviewed: "amber",
      not_reproduced: "grey", gave_up: "grey", errored: "grey",
    };
    for (const [state, colour] of Object.entries(expected)) {
      expect(looksOf(state).colour, state).toBe(colour);
    }
    expect(looksOf("disputed").marker).not.toBe(looksOf("unreviewed").marker);
    expect(looksOf("nonsense").colour).toBe("dark");
    const state = run([start, triage, ev("bug.state", 2, { from: "queued", to: "fixing" }, { bugKey: "gh-1" }), ev("bug.state", 3, { from: "queued", to: "disputed" }, { bugKey: "gh-2" }), ev("bug.state", 4, { from: "queued", to: "errored" }, { bugKey: "gh-3" })]);
    expect(colours(state, 5)).toEqual(["red", "amber", "grey"]);
  });

  it("adds a window for a bug triage did not list", () => {
    const state = run([start, ev("bug.state", 1, { from: "queued", to: "accepted" }, { bugKey: "gh-9" })]);
    expect(view(state, at(2), true).windows.map((w) => [w.key, w.colour])).toEqual([["gh-9", "green"]]);
  });

  it("flickers the window of the bug in work and says who works", () => {
    let state = run([start, triage, ev("bug.state", 2, { from: "queued", to: "reproducing" }, { bugKey: "gh-1" }), ev("step.started", 3, { step: "reproduce" }, { bugKey: "gh-1" })]);
    let v = view(state, at(4), true);
    expect(v.windows.map((w) => w.working)).toEqual([true, false, false]);
    expect(v.currentBug).toBe("gh-1");
    expect(v.headline).toContain("gh-1");
    state = run([ev("tirion.started", 4, { role: "fixer" }, { bugKey: "gh-1" })], state);
    expect(view(state, at(5), true).worker).toContain("Tirion");
    state = run([ev("tirion.finished", 5, { costUsd: 0.25 }, { bugKey: "gh-1" }), ev("step.finished", 6, { step: "reproduce" }, { bugKey: "gh-1" })], state);
    v = view(state, at(7), true);
    expect(v.windows.some((w) => w.working)).toBe(false);
    expect(v.tirionCalls).toBe(1);
    expect(v.spendUsd).toBeCloseTo(0.25);
  });

  it("counts PRs with links (http(s) only), spend and the last 5 log lines", () => {
    const events = [
      start,
      triage,
      ev("pr.opened", 2, { number: 7, url: "https://github.com/o/r/pull/7" }, { bugKey: "gh-1" }),
      ev("pr.opened", 3, { number: 8, url: "javascript:alert(1)" }, { bugKey: "gh-2" }),
      ev("agent.call", 4, { agent: "triage-agent", costUsd: 0.5 }),
      ...Array.from({ length: 12 }, (_, i) => ev("heartbeat", 5 + i, {})),
      ...Array.from({ length: 7 }, (_, i) => ev("cap.hit", 20 + i, { cap: `c${i}` })),
    ];
    const v = view(run(events), at(20), true);
    expect(v.prs).toEqual([
      { bugKey: "gh-1", number: "7", url: "https://github.com/o/r/pull/7" },
      { bugKey: "gh-2", number: "8", url: "" },
    ]);
    expect(v.spendUsd).toBeCloseTo(0.5);
    expect(v.log).toHaveLength(5);
    expect(v.log.at(-1)).toContain("cap reached: c6");
  });

  it("puts only events that tell a person something in the log, as time, bug and words", () => {
    const proof = ev("proof.result", 5, { accepted: true, rules: Array.from({ length: 6 }, (_, i) => ({ id: `P${i}`, pass: true })) }, { bugKey: "gh-12" });
    const line = cityLine(proof);
    expect(line).toMatch(/^\d\d:\d\d {2}gh-12 {2}PROVEN: all six checks passed$/);
    expect(line).not.toMatch(/\d\d:\d\d:\d\d|T\d\d:/);
    for (const quiet of [ev("heartbeat", 1), ev("bug.state", 2, { from: "queued", to: "fixing" }, { bugKey: "gh-1" }), ev("step.started", 3, { step: "fix" }), ev("tirion.finished", 4, {}), ev("agent.call", 4, {})]) {
      expect(cityLine(quiet), quiet.type).toBeUndefined();
    }
    expect(cityLine(ev("step.finished", 6, { step: "fix", failed: true, error: "boom" }, { bugKey: "gh-1" }))).toContain("FAILED");
    const state = run([start, triage, ev("heartbeat", 3), ev("bug.state", 4, { from: "queued", to: "fixing" }, { bugKey: "gh-1" }), proof]);
    expect(state.log).toHaveLength(3);
  });

  it("marks a fake night by `fake: true` or `mode: fake`, and says so in a live page and a replay", () => {
    expect(view(run([ev("night.started", 0, { mode: "fake" })]), at(1), true).fake).toBe(true);
    expect(view(run([ev("night.started", 0, { mode: "real" })]), at(1), true).fake).toBe(false);
    expect(modeLabel(true, T0, null)).toBe("Stand-ins, not the real services");
    expect(modeLabel(true, T0, 10)).toBe("REPLAY of a made-up night");
    expect(modeLabel(false, T0, null)).toBe("");
    const real = modeLabel(false, Date.parse("2026-12-18T12:00:00"), 10);
    expect(real).toBe("REPLAY of the night of 18 December 2026, 10 times as fast");
  });

  it("shows the time of day and counts in words, leaving out zero counts except proven", () => {
    expect(timeOfDay(Date.parse("2026-12-18T03:40:30"))).toBe("03:40");
    expect(countsLine({ proven: 0, inDoubt: 0, open: 0, notFixed: 0 })).toBe("0 proven");
    expect(countsLine({ proven: 2, inDoubt: 1, open: 3, notFixed: 4 })).toBe("2 proven · 1 in doubt · 3 open · 4 not fixed");
    const state = run([start, triage, ev("bug.state", 2, { from: "queued", to: "disputed" }, { bugKey: "gh-1" }), ev("bug.state", 3, { from: "queued", to: "accepted" }, { bugKey: "gh-2" })]);
    const v = view(state, at(4), true);
    expect(v.counts).toEqual({ proven: 1, inDoubt: 1, open: 1, notFixed: 0, notReached: 0 });
    expect(v.countsText).toBe("1 proven · 1 in doubt · 1 open");
  });

  it("uses words a stranger understands for the markers", () => {
    const markers = Object.fromEntries(["accepted", "published", "publish_skipped_cap", "disputed", "unreviewed", "not_reproduced", "gave_up", "skipped_cap"].map((s) => [s, looksOf(s).marker]));
    expect(markers).toEqual({ accepted: "✓", published: "PR", publish_skipped_cap: "✓", disputed: "!", unreviewed: "?", not_reproduced: "–", gave_up: "–", skipped_cap: "zz" });
  });

  it("keeps the result of a finished night however late it is looked at", () => {
    const state = run([start, triage, ev("bug.state", 2, { from: "queued", to: "published" }, { bugKey: "gh-1" }), ev("night.finished", 9, {})]);
    for (const later of [10, 3600, 86_400 * 3]) {
      const v = view(state, at(later), undefined);
      expect(v.status).toBe("over");
      expect(v.resultLine).toBe("1 of 3 bugs proven by morning");
      expect(v.clockMs).toBe(at(9));
    }
  });

  it("calls bugs without an end \"not reached\" once the night is over", () => {
    const state = run([start, triage, ev("bug.state", 2, { from: "queued", to: "published" }, { bugKey: "gh-1" }), ev("night.finished", 9, {})]);
    const v = view(state, at(10), undefined);
    expect(v.windows.map((w) => w.stateText)).toEqual(["proven and published", "not reached", "not reached"]);
    expect(v.counts).toMatchObject({ open: 0, notReached: 2 });
    expect(v.countsText).toBe("1 proven · 2 not reached");
    expect(countsLine({ proven: 0, inDoubt: 0, open: 0, notFixed: 0, notReached: 1 })).toBe("0 proven · 1 not reached");
  });

  it("changes nothing for an event it does not know, and survives broken input", () => {
    const state = run([start, triage]);
    expect(reduce(state, ev("mystery.event", 5))).toBe(state);
    expect(reduce(state, null as unknown as PbmEvent)).toBe(state);
    expect(reduce(state, { ...ev("heartbeat", 5), data: null } as unknown as PbmEvent).bugs).toEqual(state.bugs);
  });

  it("cuts control characters out of outside text", () => {
    expect(plain("a\nb\u001b[31mc", 50)).toBe("a b [31mc");
    expect(plain("x".repeat(500), 10)).toHaveLength(10);
  });
});

describe("city reducer: waiting, blackout, relight", () => {
  const beat = (sec: number, extra: Record<string, unknown> = {}): PbmEvent => ev("heartbeat", sec, { intervalMs: 15000, ...extra });

  it("a pause is waiting, never a blackout, while heartbeats keep coming", () => {
    const events = [start, triage, ev("night.paused", 10, { reason: "GitHub is down", since: new Date(at(10)).toISOString() }), beat(15, { waiting: { reason: "GitHub is down", since: new Date(at(10)).toISOString() } })];
    for (let s = 30; s <= 300; s += 15) {
      events.push(beat(s, { waiting: { reason: "GitHub is down", since: new Date(at(10)).toISOString() } }));
    }
    const state = run(events);
    for (let s = 11; s <= 310; s += 7) {
      const probe = run(events.filter((e) => Date.parse(e.ts) <= at(s)));
      const v = view(probe, at(s), true);
      expect(v.status, `at ${s}`).toBe("waiting");
      expect(v.dim).toBe(true);
      expect(v.windows.every((w) => w.colour !== "black")).toBe(true);
    }
    const v = view(state, at(305), true);
    expect(v.headline).toContain("waiting for GitHub is down");
    expect(v.waiting?.waitedMs).toBe(295_000);
    const after = run([ev("night.unpaused", 310, { pausedMs: 300000, checks: 3 })], state);
    expect(view(after, at(311), true).status).toBe("live");
  });

  it("provider.waiting shows who is waited for with the time, until the next other event", () => {
    let state = run([start, triage, ev("provider.waiting", 20, { who: "github", waitedMs: 5000 })]);
    const v = view(state, at(25), true);
    expect(v.status).toBe("waiting");
    expect(v.headline).toContain("waiting for GitHub, 10 s");
    state = run([ev("step.started", 26, { step: "fix" }, { bugKey: "gh-1" })], state);
    expect(view(state, at(27), true).status).toBe("live");
    state = run([ev("provider.waiting", 28, { who: "agent:triage-agent", waitedMs: 0 }), beat(30)], state);
    expect(view(state, at(31), true).status).toBe("live");
  });

  it("goes black after 30 s without an event, and not before (injected clock)", () => {
    const state = run([start, triage, ev("bug.state", 2, { from: "queued", to: "fixing" }, { bugKey: "gh-1" }), beat(10)]);
    const last = at(10);
    expect(view(state, last + BLACKOUT_AFTER_MS - 1, true).status).toBe("live");
    const dark = view(state, last + BLACKOUT_AFTER_MS, undefined);
    expect(dark.status).toBe("blackout");
    expect(dark.windows.map((w) => w.colour)).toEqual(["black", "black", "black"]);
    expect(dark.headline).toContain("blackout");
    expect(dark.windows.some((w) => w.working)).toBe(false);
  });

  it("goes black at once when the pid is dead", () => {
    const state = run([start, triage, beat(10)]);
    expect(view(state, at(11), false).status).toBe("blackout");
    expect(view(state, at(11), undefined).status).toBe("live");
  });

  it("never goes dark after the night finished, stopped or was interrupted cleanly", () => {
    for (const [type, over] of [["night.finished", "finished"], ["night.stopped", "stopped"], ["night.interrupted", "interrupted"]] as const) {
      const state = run([start, triage, ev("bug.state", 2, { from: "queued", to: "published" }, { bugKey: "gh-1" }), ev(type, 20, {})]);
      for (const alive of [true, false, undefined]) {
        const v = view(state, at(20 + 3600), alive);
        expect(v.status, type).toBe("over");
        expect(v.over).toBe(over);
        expect(v.headline).toContain("night over");
        expect(v.windows[0]?.colour).toBe("green");
      }
    }
  });

  it("kills and resume: colours after each event, blackout, relight with the gap and finished bugs", () => {
    let state = run([start, triage]);
    const steps: [PbmEvent, string[]][] = [
      [ev("bug.state", 2, { from: "queued", to: "reproducing" }, { bugKey: "gh-1" }), ["dark", "dark", "dark"]],
      [ev("bug.state", 3, { from: "reproducing", to: "reproduced" }, { bugKey: "gh-1" }), ["red", "dark", "dark"]],
      [ev("bug.state", 4, { from: "reproduced", to: "accepted" }, { bugKey: "gh-1" }), ["green", "dark", "dark"]],
      [ev("bug.state", 5, { from: "queued", to: "fixing" }, { bugKey: "gh-2" }), ["green", "red", "dark"]],
    ];
    for (const [event, expected] of steps) {
      state = reduce(state, event);
      expect(colours(state, Math.floor((Date.parse(event.ts) - T0) / 1000))).toEqual(expected);
    }
    // killed: the log stops
    expect(view(state, at(5 + 31), undefined).windows.every((w) => w.colour === "black")).toBe(true);
    expect(view(state, at(5 + 3), false).status).toBe("blackout");
    state = reduce(state, ev("night.resumed", 100, { lastSeq: 9, gapMs: 95000, previousPid: 100, bugsDone: 1, currentBug: "gh-2" }, { pid: 200 }));
    let v = view(state, at(101), true);
    expect(v.status).toBe("live");
    expect(v.windows.map((w) => w.colour)).toEqual(["green", "red", "dark"]);
    expect(v.resumed).toEqual({ gapMs: 95000, bugsDone: 1, memoSteps: 0 });
    expect(v.killsSurvived).toBe(1);
    expect(state.lastPid).toBe(200);
    state = reduce(state, ev("step.finished", 102, { step: "reproduce", memo: true }, { bugKey: "gh-1" }));
    v = view(state, at(103), true);
    expect(v.resumed?.memoSteps).toBe(1);
  });

  it("a clean interruption followed by a resume is not a kill survived", () => {
    const state = run([start, triage, ev("night.interrupted", 5, { signal: "SIGINT" }), ev("night.resumed", 50, { gapMs: 45000, bugsDone: 0 })]);
    expect(view(state, at(51), true).killsSurvived).toBe(0);
    expect(view(state, at(51), true).status).toBe("live");
  });

  it("says that it waits for the night before any event", () => {
    const v = view(initialCityState, at(0), false);
    expect(v.status).toBe("idle");
    expect(v.windows).toEqual([]);
  });

  it("replay time runs from the last event at the speed", () => {
    expect(replayNow(T0, 1000, 3000, 10)).toBe(T0 + 20_000);
    expect(replayNow(T0, 5000, 3000, 10)).toBe(T0);
  });
});

describe("city reducer: a night on watch", () => {
  it("adds the new bugs as buildings next to the old ones, and says when the next look is", () => {
    const next = new Date(T0 + 40 * 60_000).toISOString();
    const done = [start, triage, ev("bug.state", 2, { from: "queued", to: "published" }, { bugKey: "gh-1" })];
    const waiting = run([...done, ev("watch.waiting", 3, { nextCheckAt: next, round: 1 })]);
    const v = view(waiting, at(4), true);
    expect(v.doing).toMatch(/^On watch\. Next look for new bugs at \d\d:\d\d$/);
    expect(v.status).toBe("live");
    const added = run([ev("triage.added", 5, { bugs: [{ key: "gh-4", rank: 4, title: "late" }, { key: "gh-1", rank: 9, title: "again" }] })], waiting);
    expect(view(added, at(6), true).windows.map((w) => `${w.key}:${w.rank}`)).toEqual(["gh-1:1", "gh-2:2", "gh-3:3", "gh-4:4"]);
    expect(view(run([ev("night.finished", 7, {})], added), at(8), true).doing).toBe("The night is over");
  });

  it("ignores a wait without a usable time", () => {
    expect(view(run([start, ev("watch.waiting", 1, { nextCheckAt: "never", round: 1 })]), at(2), true).doing).not.toMatch(/On watch/);
  });
});
