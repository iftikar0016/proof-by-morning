import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { configSchema } from "../../../src/config/schema.js";
import { BugLayout, stepContext } from "../../../src/roles/context.js";
import type { BugDeps, StepContext } from "../../../src/roles/context.js";
import { patchSha, readRecord, writeRecord } from "../../../src/roles/records.js";
import { tirionCapReason } from "../../../src/roles/tirion-call.js";
import type { Ledger } from "../../../src/types.js";
import { useTempDirs } from "../../helpers/tmp.js";

const tempDir = useTempDirs();
const schema = z.strictObject({ n: z.number() });
const config = configSchema.parse({ target: { repoPath: "x", github: { owner: "o", repo: "r" } } });

function ctxIn(dir: string, nightId = "2026-12-18", key = "gh-1"): StepContext {
  const deps = { nightId, config, stateDir: dir } as unknown as BugDeps;
  return stepContext(deps, { nightId, bugKey: key });
}

describe("step context and layout", () => {
  it("refuses another night, a bug key of another shape and names that leave the folder", () => {
    const deps = { nightId: "2026-12-18", config, stateDir: "/tmp/x" } as unknown as BugDeps;
    expect(() => stepContext(deps, { nightId: "2026-12-17", bugKey: "gh-1" })).toThrow(/another|night/);
    for (const bad of ["../gh-1", "gh-1/../../x", "gh-x", "", 5, undefined]) {
      expect(() => stepContext(deps, { nightId: "2026-12-18", bugKey: bad })).toThrow(/bug key/);
    }
    expect(() => new BugLayout("/tmp/x", "../night", "gh-1")).toThrow(/plain name/);
    expect(new BugLayout("/tmp/x", "2026-12-18", "sq-AX_9-b").fixPatch(2)).toBe("/tmp/x/nights/2026-12-18/bugs/sq-AX_9-b/fix-a2.patch");
  });
});

describe("a memo is a claim", () => {
  const id = { step: "fix", attempt: 1 };

  it("is read only for the same night, bug, step, attempt and inputs, and only with the hash it was written with", async () => {
    const dir = tempDir();
    const ctx = ctxIn(dir);
    const file = join(dir, "m.json");
    await writeRecord(ctx, file, id, "h1", { n: 1 });
    expect(readRecord(ctx, file, id, "h1", schema)).toEqual({ n: 1 });
    expect(readRecord(ctx, file, id, "h2", schema)).toBeUndefined();
    expect(readRecord(ctx, file, { step: "fix", attempt: 2 }, "h1", schema)).toBeUndefined();
    expect(readRecord(ctx, file, { step: "check", attempt: 1 }, "h1", schema)).toBeUndefined();
    expect(readRecord(ctxIn(dir, "2026-12-19"), file, id, "h1", schema)).toBeUndefined();
    expect(readRecord(ctxIn(dir, "2026-12-18", "gh-2"), file, id, "h1", schema)).toBeUndefined();
    expect(readRecord(ctx, file, id, "h1", z.strictObject({ n: z.string() }))).toBeUndefined();
    const text = readFileSync(file, "utf8");
    writeFileSync(file, text.replace('"n": 1', '"n": 2'));
    expect(readRecord(ctx, file, id, "h1", schema)).toBeUndefined();
    for (const damaged of ["", "{", "null", "[]", text.slice(0, 20), '{"version":1}']) {
      writeFileSync(file, damaged);
      expect(readRecord(ctx, file, id, "h1", schema)).toBeUndefined();
    }
    expect(readRecord(ctx, join(dir, "missing.json"), id, "h1", schema)).toBeUndefined();
  });

  it("hashes a patch only if it is a regular file", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "p"), "x");
    expect(patchSha(join(dir, "p"))).toMatch(/^[0-9a-f]{64}$/);
    expect(patchSha(join(dir, "d"))).toBeUndefined();
    expect(patchSha(join(dir, "nope"))).toBeUndefined();
  });
});

describe("tirionCapReason", () => {
  const base: Ledger = {
    version: 1,
    nightId: "n",
    configHash: "h",
    baseSha: "a",
    phase: "bugs",
    startedAt: "2026-12-18T22:00:00.000Z",
    deadlineAt: "2026-12-19T06:30:00.000Z",
    backlog: [],
    bugs: {},
    counters: { tirionCalls: 0, agentCalls: 0, agentRequests: 0, prsOpened: 0, spendUsd: { agents: 0, tirion: 0, tirionUnmeasuredCalls: 0 } },
    processes: [],
  };
  const entry = { key: "gh-1" as const, state: "reproducing" as const, attempts: 0, vetoes: 0, updatedAt: "t" };
  const at = (iso: string): number => Date.parse(iso);

  it.each([
    ["nothing is hit", base, entry, "2026-12-18T23:00:00.000Z", undefined],
    ["the deadline has passed", base, entry, "2026-12-19T06:30:00.000Z", /deadline/],
    ["a time that cannot be read", { ...base, deadlineAt: "soon" }, entry, "2026-12-18T23:00:00.000Z", /deadline/],
    ["the night ran for maxHours", base, entry, "2026-12-19T06:00:00.000Z", /maxHours/],
    ["the night's calls are used", { ...base, counters: { ...base.counters, tirionCalls: 60 } }, entry, "2026-12-18T23:00:00.000Z", /for the night/],
    ["the bug's calls are used", base, { ...entry, tirionCalls: 6 }, "2026-12-18T23:00:00.000Z", /for this bug/],
    ["the bug's time is used", base, { ...entry, startedAt: "2026-12-18T22:00:00.000Z" }, "2026-12-18T23:00:00.000Z", /bug time/],
    ["the money is spent", { ...base, counters: { ...base.counters, spendUsd: { agents: 10, tirion: 5, tirionUnmeasuredCalls: 0 } } }, entry, "2026-12-18T23:00:00.000Z", /spend cap/],
  ])("%s", (_name, ledger, e, now, expected) => {
    const reason = tirionCapReason(ledger, e, config, at(now));
    if (expected === undefined) {
      expect(reason).toBeUndefined();
    } else {
      expect(reason).toMatch(expected);
    }
  });
});
