import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { initialCityState, reduce, view } from "../../../src/city/state.js";
import { renderEvent, stateWords } from "../../../src/log/render.js";
import type { PbmEvent } from "../../../src/types.js";

const demo = readFileSync(join(import.meta.dirname, "..", "..", "fixtures", "events", "city-demo.jsonl"), "utf8")
  .split("\n")
  .filter((line) => line !== "")
  .map((line) => JSON.parse(line) as PbmEvent);

function at(count: number) {
  return demo.slice(0, count).reduce(reduce, initialCityState);
}

describe("words instead of state names", () => {
  it("says proven, not published for publish_skipped_cap, and never shows a raw name", () => {
    expect(stateWords("publish_skipped_cap")).toBe("proven, not published");
    expect(stateWords(undefined)).toBe("?");
    const line = renderEvent({ v: 1, seq: 1, ts: "2026-01-01T00:00:00Z", nightId: "n", pid: 1, type: "bug.state", bugKey: "gh-2", data: { from: "accepted", to: "publish_skipped_cap" } });
    expect(line).toContain("proven, not published");
    expect(line).not.toContain("publish_skipped_cap");
  });

  it("leaves out a0 but keeps a later attempt", () => {
    const base = { v: 1, seq: 1, ts: "2026-01-01T00:00:00Z", nightId: "n", pid: 1, type: "tirion.started", bugKey: "gh-1", data: { role: "fixer" } };
    expect(renderEvent({ ...base, attempt: 0 })).not.toMatch(/\ba0\b/);
    expect(renderEvent({ ...base, attempt: 2 })).toMatch(/\ba2\b/);
  });

  it("gives every window a plain state text", () => {
    const v = view(demo.reduce(reduce, initialCityState), Date.parse("2026-12-18T23:13:10Z"), undefined);
    for (const w of v.windows) {
      expect(w.stateText).not.toContain("_");
    }
    expect(v.windows.find((w) => w.key === "gh-2")?.stateText).toBe("proven, not published");
  });
});

describe("the recorded demo night", () => {
  it("has 12 bugs, every colour, a pause, a kill and a resume, a PR and an end", () => {
    const final = demo.reduce(reduce, initialCityState);
    const v = view(final, Date.parse("2026-12-18T23:13:10Z"), undefined);
    expect(v.windows).toHaveLength(12);
    expect(new Set(v.windows.map((w) => w.colour))).toEqual(new Set(["dark", "red", "green", "amber", "grey"]));
    expect(demo.some((e) => e.type === "night.paused")).toBe(true);
    expect(final.killsSurvived).toBe(1);
    expect(final.prs).toHaveLength(3);
    expect(v.status).toBe("over");
    expect(v.resultLine).toBe("4 of 12 bugs proven by morning");
    expect(v.counts).toEqual({ proven: 4, inDoubt: 2, open: 0, notFixed: 3, notReached: 3 });
  });

  it("goes dark only in the kill gap, and tells how long", () => {
    let sawBlackout = false;
    for (let i = 1; i < demo.length; i += 1) {
      const state = at(i);
      const next = Date.parse(demo[i]?.ts ?? "");
      const last = Date.parse(demo[i - 1]?.ts ?? "");
      const v = view(state, next - 1, undefined);
      if (v.status === "blackout") {
        sawBlackout = true;
        expect(next - last).toBeGreaterThan(100_000);
        expect(v.blackoutMs).toBeGreaterThanOrEqual(30_000);
      }
    }
    expect(sawBlackout).toBe(true);
  });
});

describe("the city's view for the screen", () => {
  it("says what happens now in plain words", () => {
    const working = at(8);
    const v = view(working, Date.parse("2026-12-18T23:00:30Z"), undefined);
    expect(v.doing).toBe("Tirion is writing a fix for gh-1");
    expect(v.windows[0]?.working).toBe(true);
    const idle = view(initialCityState, 0, undefined);
    expect(idle.doing).toBe("Waiting for the night to start");
  });

  it("counts the clock from the start and knows the deadline", () => {
    const v = view(at(2), Date.parse("2026-12-18T23:00:10Z"), undefined);
    expect(v.startedMs).toBe(Date.parse("2026-12-18T23:00:00Z"));
    expect(v.deadlineMs).toBe(Date.parse("2026-12-18T23:13:30Z"));
    expect(v.clockMs).toBe(Date.parse("2026-12-18T23:00:10Z"));
  });

  it("words the wait and the result of a stopped night", () => {
    const waiting = view(at(58), Date.parse("2026-12-18T23:07:26Z"), undefined);
    expect(waiting.waitingText).toBe("Waiting for the model API, 1 s");
    const stopped = reduce(at(8), { v: 1, seq: 99, ts: "2026-12-18T23:01:00.000Z", nightId: "demo", pid: 1, type: "night.stopped", data: {} });
    const v = view(stopped, Date.parse("2026-12-18T23:02:00Z"), undefined);
    expect(v.resultLine).toBe("The night was stopped: 0 of 12 bugs proven");
    expect(v.doing).toBe("The night is over");
  });

  it("says one bug in the singular", () => {
    const one = [
      { v: 1, seq: 1, ts: "2026-12-18T23:00:00.000Z", nightId: "d", pid: 1, type: "night.started", data: {} },
      { v: 1, seq: 2, ts: "2026-12-18T23:00:01.000Z", nightId: "d", pid: 1, type: "triage.finished", data: { bugs: [{ key: "a", rank: 1, title: "t" }] } },
      { v: 1, seq: 3, ts: "2026-12-18T23:00:02.000Z", nightId: "d", pid: 1, type: "bug.state", bugKey: "a", data: { from: "queued", to: "published" } },
      { v: 1, seq: 4, ts: "2026-12-18T23:00:03.000Z", nightId: "d", pid: 1, type: "night.finished", data: {} },
    ] as PbmEvent[];
    expect(view(one.reduce(reduce, initialCityState), Date.parse("2026-12-18T23:00:04Z"), undefined).resultLine).toBe("1 of 1 bug proven by morning");
  });
});
