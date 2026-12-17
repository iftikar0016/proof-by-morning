import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_TRANSITIONS,
  InvalidTransitionError,
  isAllowedTransition,
  isTerminal,
  LedgerStore,
  setBugState,
  TERMINAL_STATES,
} from "../../../src/state/ledger.js";
import type { BugState, Ledger } from "../../../src/types.js";
import { useTempDirs } from "../../helpers/tmp.js";

const tempDir = useTempDirs();

const ALL_STATES: readonly BugState[] = [
  "queued", "reproducing", "reproduced", "not_reproduced", "fixing", "checking", "rejected",
  "accepted", "published", "publish_skipped_cap", "disputed", "unreviewed", "gave_up",
  "skipped_cap", "errored",
];

// Written out edge by edge from the diagram in SPEC 5.1 (plus the cap edges of SPEC 9.1),
// independently of the table in the code.
const ALLOWED: readonly (readonly [BugState, BugState])[] = [
  ["queued", "reproducing"],
  ["queued", "skipped_cap"],
  ["reproducing", "reproduced"],
  ["reproducing", "not_reproduced"],
  ["reproduced", "fixing"],
  ["fixing", "checking"],
  ["checking", "accepted"],
  ["checking", "rejected"], // rules failed, or the reviewer vetoed, attempt < max
  ["checking", "disputed"], // rules passed, reviewer vetoed maxVetoes times
  ["checking", "unreviewed"],
  ["checking", "gave_up"],
  ["rejected", "fixing"],
  ["accepted", "published"],
  ["accepted", "publish_skipped_cap"],
  // a cap hit while a bug is running (SPEC 9.1)
  ["reproducing", "gave_up"],
  ["reproduced", "gave_up"],
  ["fixing", "gave_up"],
  ["rejected", "gave_up"],
  // any non-terminal -> errored
  ["queued", "errored"],
  ["reproducing", "errored"],
  ["reproduced", "errored"],
  ["fixing", "errored"],
  ["checking", "errored"],
  ["rejected", "errored"],
  ["accepted", "errored"],
];

function makeLedger(state: BugState = "queued"): Ledger {
  return {
    version: 1,
    nightId: "2026-12-18",
    configHash: "h",
    baseSha: "abc",
    phase: "bugs",
    startedAt: "2026-12-18T22:00:00.000Z",
    deadlineAt: "2026-12-19T06:30:00.000Z",
    backlog: [],
    bugs: {
      "gh-1": { key: "gh-1", state, attempts: 0, vetoes: 0, reason: "old", updatedAt: "t0" },
    },
    counters: {
      tirionCalls: 0,
      agentCalls: 0,
      agentRequests: 0,
      prsOpened: 0,
      spendUsd: { agents: 0, tirion: 0, tirionUnmeasuredCalls: 0 },
    },
    processes: [],
  };
}

describe("state machine", () => {
  const pairs = ALL_STATES.flatMap((from) => ALL_STATES.map((to) => [from, to] as const));

  it.each(pairs)("%s -> %s", (from, to) => {
    const allowed = ALLOWED.some(([f, t]) => f === from && t === to);
    expect(isAllowedTransition(from, to)).toBe(allowed);
    if (allowed) {
      const next = setBugState(makeLedger(from), "gh-1", to, "why", "t1");
      expect(next.bugs["gh-1"]).toMatchObject({ state: to, reason: "why", updatedAt: "t1" });
    } else {
      expect(() => setBugState(makeLedger(from), "gh-1", to)).toThrow(InvalidTransitionError);
    }
  });

  it("covers every state in the table and agrees with TERMINAL_STATES", () => {
    expect(Object.keys(ALLOWED_TRANSITIONS).sort()).toEqual([...ALL_STATES].sort());
    for (const state of ALL_STATES) {
      const terminal = TERMINAL_STATES.includes(state);
      expect(isTerminal(state)).toBe(terminal);
      expect(ALLOWED_TRANSITIONS[state].length === 0).toBe(terminal);
      if (!terminal) {
        expect(ALLOWED_TRANSITIONS[state]).toContain("errored");
      }
    }
    expect(TERMINAL_STATES).toHaveLength(8);
  });

  it("allows the veto paths: checking -> disputed and checking -> rejected", () => {
    expect(isAllowedTransition("checking", "disputed")).toBe(true);
    expect(isAllowedTransition("checking", "rejected")).toBe(true);
  });

  it("the error names the bug and both states", () => {
    expect(() => setBugState(makeLedger("published"), "gh-1", "fixing")).toThrow(
      "bug gh-1: transition published -> fixing is not allowed",
    );
  });

  it("does not change the input ledger, and clears the old reason when none is given", () => {
    const before = makeLedger("queued");
    const next = setBugState(before, "gh-1", "reproducing", undefined, "t1");
    expect(before.bugs["gh-1"]?.state).toBe("queued");
    expect(before.bugs["gh-1"]?.reason).toBe("old");
    expect(next.bugs["gh-1"]).not.toHaveProperty("reason");
    expect(next.bugs["gh-1"]?.attempts).toBe(0);
  });

  it("rejects a bug that is not in the ledger", () => {
    expect(() => setBugState(makeLedger(), "gh-99", "reproducing")).toThrow("gh-99 is not in the ledger");
  });
});

describe("LedgerStore", () => {
  it("creates, loads and updates a ledger on disk", async () => {
    const dir = tempDir();
    const store = new LedgerStore(dir);
    expect(await store.load("2026-12-18")).toBeUndefined();
    await store.create(makeLedger());
    const next = await store.update((l) => setBugState(l, "gh-1", "reproducing", undefined, "t1"));
    expect(next.bugs["gh-1"]?.state).toBe("reproducing");

    const other = new LedgerStore(dir); // a restarted process
    const loaded = await other.load("2026-12-18");
    expect(loaded).toEqual(next);
    expect(other.pathFor("2026-12-18")).toBe(join(dir, "nights", "2026-12-18", "ledger.json"));
  });

  it("refuses to create over an existing ledger", async () => {
    const store = new LedgerStore(tempDir());
    await store.create(makeLedger());
    await expect(store.create(makeLedger())).rejects.toThrow("already exists");
  });

  it("serialises overlapping updates so none is lost", async () => {
    const store = new LedgerStore(tempDir());
    await store.create(makeLedger());
    await Promise.all(
      Array.from({ length: 30 }, () =>
        store.update((l) => ({ ...l, counters: { ...l.counters, tirionCalls: l.counters.tirionCalls + 1 } })),
      ),
    );
    const loaded = await new LedgerStore(store.pathFor("x").replace(/nights.*$/, "")).load("2026-12-18");
    expect(loaded?.counters.tirionCalls).toBe(30);
  });

  it("writes nothing when the function throws, and later updates still work", async () => {
    const store = new LedgerStore(tempDir());
    await store.create(makeLedger());
    await expect(
      store.update((l) => setBugState(l, "gh-1", "published")),
    ).rejects.toBeInstanceOf(InvalidTransitionError);
    const ok = await store.update((l) => setBugState(l, "gh-1", "reproducing"));
    expect(ok.bugs["gh-1"]?.state).toBe("reproducing");
  });

  it("rejects update before load, a changed nightId, and a vanished ledger", async () => {
    const dir = tempDir();
    const store = new LedgerStore(dir);
    await expect(store.update((l) => l)).rejects.toThrow("no ledger loaded");
    await store.create(makeLedger());
    await expect(store.update((l) => ({ ...l, nightId: "other" }))).rejects.toThrow("nightId");
    const { rmSync } = await import("node:fs");
    rmSync(store.pathFor("2026-12-18"));
    await expect(store.update((l) => l)).rejects.toThrow("disappeared");
  });

  it("refuses a file that is not a version 1 ledger", async () => {
    const dir = tempDir();
    const store = new LedgerStore(dir);
    await store.create(makeLedger());
    writeFileSync(store.pathFor("2026-12-18"), JSON.stringify({ version: 2, nightId: "2026-12-18" }));
    await expect(new LedgerStore(dir).load("2026-12-18")).rejects.toThrow("version 1 ledger");
    writeFileSync(store.pathFor("2026-12-18"), "null");
    await expect(new LedgerStore(dir).load("2026-12-18")).rejects.toThrow("version 1 ledger");
  });
});
