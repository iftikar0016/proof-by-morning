import { describe, expect, it } from "vitest";
import { configSchema } from "../../../src/config/schema.js";
import { nextLocalTime, nightCapReason, remainingUsd } from "../../../src/night/caps.js";
import type { Ledger } from "../../../src/types.js";

const config = configSchema.parse({ target: { repoPath: "r", github: { owner: "o", repo: "r" } } });
const START = Date.parse("2026-12-18T22:00:00.000Z");

function ledger(extra: Partial<Ledger["counters"]> = {}, more: Partial<Ledger> = {}): Ledger {
  return {
    version: 1,
    nightId: "n",
    configHash: "h",
    baseSha: "a".repeat(40),
    phase: "bugs",
    startedAt: new Date(START).toISOString(),
    deadlineAt: new Date(START + 8 * 3_600_000).toISOString(),
    backlog: [],
    bugs: {},
    counters: { tirionCalls: 0, agentCalls: 0, agentRequests: 0, prsOpened: 0, spendUsd: { agents: 0, tirion: 0, tirionUnmeasuredCalls: 0 }, ...extra },
    processes: [],
    ...more,
  };
}

describe("nightCapReason", () => {
  it("is undefined while every cap has room", () => {
    expect(nightCapReason(ledger(), config, START + 1000)).toBeUndefined();
  });

  it("names the deadline, the hours, the calls and the money", () => {
    expect(nightCapReason(ledger(), config, START + 8 * 3_600_000)).toBe("the night deadline has passed");
    expect(nightCapReason(ledger({}, { deadlineAt: new Date(START + 99 * 3_600_000).toISOString() }), config, START + 8 * 3_600_000)).toBe("the night has run for night.maxHours");
    expect(nightCapReason(ledger({ tirionCalls: 60 }), config, START)).toMatch(/60 of 60 Tirion calls/);
    expect(nightCapReason(ledger({ spendUsd: { agents: 10, tirion: 5, tirionUnmeasuredCalls: 0 } }), config, START)).toMatch(/spend cap: \$15\.00 of \$15/);
    expect(nightCapReason(ledger({ agentReserved: { "call-1": 1 }, spendUsd: { agents: 7, tirion: 7.5, tirionUnmeasuredCalls: 0 } }), config, START)).toMatch(/spend cap/);
  });

  it("counts a time that cannot be read as over", () => {
    expect(nightCapReason(ledger({}, { deadlineAt: "nonsense" }), config, START)).toMatch(/deadline/);
  });
});

describe("remainingUsd", () => {
  it("is the cap before there is a ledger, what is left, and never zero", () => {
    expect(remainingUsd(undefined, config)).toBe(15);
    expect(remainingUsd(ledger({ spendUsd: { agents: 4, tirion: 1, tirionUnmeasuredCalls: 0 } }), config)).toBe(10);
    expect(remainingUsd(ledger({ spendUsd: { agents: 40, tirion: 1, tirionUnmeasuredCalls: 0 } }), config)).toBe(0.0001);
  });
});

describe("Tirion reservations", () => {
  it("are counted by the night cap and by what is left, and a ledger without the field still counts", () => {
    const held = ledger({ tirionReserved: { "101": 2, "201": 3 }, spendUsd: { agents: 5, tirion: 5, tirionUnmeasuredCalls: 0 } });
    expect(nightCapReason(held, config, START)).toMatch(/spend cap: \$15\.00/);
    expect(remainingUsd(held, config)).toBe(0.0001);
    expect(remainingUsd(held, config, "201")).toBe(3);
    expect(remainingUsd(ledger({ spendUsd: { agents: 5, tirion: 5, tirionUnmeasuredCalls: 0 } }), config)).toBe(5);
    expect(nightCapReason(ledger({ tirionReserved: { "101": Number.NaN } }), config, START)).toMatch(/spend cap/);
  });
});

describe("nextLocalTime", () => {
  it("is the next time the local clock reads that time, today or tomorrow", () => {
    const from = new Date(2026, 11, 18, 22, 0, 0);
    const next = nextLocalTime(from, "06:30");
    expect([next.getDate(), next.getHours(), next.getMinutes()]).toEqual([19, 6, 30]);
    const later = nextLocalTime(new Date(2026, 11, 18, 1, 0, 0), "06:30");
    expect([later.getDate(), later.getHours()]).toEqual([18, 6]);
    expect(nextLocalTime(new Date(2026, 11, 18, 6, 30, 0), "06:30").getDate()).toBe(19);
  });
});
