import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { configSchema } from "../../../src/config/schema.js";
import { buildFacts, renderReport } from "../../../src/report/render.js";
import type { BugKey, BugLedgerEntry, BugState, Ledger, PbmEvent } from "../../../src/types.js";
import { withoutLocalPaths } from "../../../src/workflows/report.js";

const NIGHT = "2026-12-18";
const START = "2026-12-18T22:00:00.000Z";

function entry(key: BugKey, state: BugState, extra: Partial<BugLedgerEntry> = {}): BugLedgerEntry {
  return { key, state, attempts: 1, vetoes: 0, updatedAt: START, ...extra };
}

const entries: BugLedgerEntry[] = [
  entry("gh-1", "published", { pr: { number: 7, url: "https://example.invalid/pull/7", branch: "pbm/gh-1", headSha: "b".repeat(40) } }),
  entry("gh-2", "publish_skipped_cap", { reason: "the night already opened 1 draft PRs" }),
  entry("gh-3", "disputed", { reason: "the reviewer found a case the fix breaks" }),
  entry("gh-4", "unreviewed", { reason: "the review was not usable" }),
  entry("gh-5", "not_reproduced", { reason: "no failing test" }),
  entry("gh-6", "gave_up", { attempts: 2, reason: "P3: something else broke" }),
  entry("gh-7", "skipped_cap", { attempts: 0, reason: "spend cap: $15.00 of $15" }),
  entry("gh-8", "errored", { attempts: 0, reason: "the test box failed" }),
];

const ledger: Ledger = {
  version: 1,
  nightId: NIGHT,
  configHash: "h",
  baseSha: "a".repeat(40),
  phase: "done",
  mode: "real",
  startedAt: START,
  deadlineAt: "2026-12-19T06:30:00.000Z",
  backlog: entries.map((item, index) => ({
    key: item.key,
    members: [item.key],
    title: { text: `title of ${item.key}`, untrusted: true },
    rank: index + 1,
    score: 1,
    reasons: [],
    reports: [{ key: item.key, source: "github", url: `https://example.invalid/issues/${item.key}`, title: { text: "t", untrusted: true }, body: { text: "b", untrusted: true }, labels: [], createdAt: START }],
  })),
  bugs: Object.fromEntries(entries.map((item) => [item.key, item])),
  counters: { tirionCalls: 9, agentCalls: 4, agentRequests: 4, prsOpened: 1, tirionReserved: { "901": 2 }, spendUsd: { agents: 0.25, tirion: 1.5, tirionUnmeasuredCalls: 1 } },
  processes: [],
};

let seq = 0;
function event(type: PbmEvent["type"], ts: string, data: Record<string, unknown> = {}, extra: { bugKey?: BugKey; attempt?: number } = {}): PbmEvent {
  seq += 1;
  return { v: 1, seq, ts, nightId: NIGHT, pid: 1, type, data, ...extra };
}

function rules(failing?: { id: string; detail: string }): unknown[] {
  return ["P0", "P1", "P2", "P3", "P4", "P5"].map((id) => {
    const bad = failing?.id === id;
    return { id, pass: !bad, detail: bad ? failing.detail : id === "P1" ? "1 new test(s) fail by assertion before the fix: test/a.test.ts > adds up; red again without the fix, and the rest of the suite is unchanged" : `${id} ok`, ...(id === "P5" ? { notChecked: true } : {}) };
  });
}

const counts = { baselinePassed: 40, afterPassed: 41, newTests: 1 };
const events: PbmEvent[] = [
  event("night.started", START),
  ...(["gh-1", "gh-2", "gh-3", "gh-4"] as const).map((key) => event("proof.result", "2026-12-18T22:30:00.000Z", { accepted: true, reason: "proven", rules: rules(), redOutput: "expected 1 to be 2 (`risky` @user)", counts }, { bugKey: key, attempt: 1 })),
  event("proof.result", "2026-12-18T23:00:00.000Z", { accepted: false, reason: "P3", rules: rules({ id: "P3", detail: "something else broke: 1 test(s) fail" }), redOutput: "", counts }, { bugKey: "gh-6", attempt: 1 }),
  event("proof.result", "2026-12-18T23:10:00.000Z", { accepted: false, reason: "P2", rules: rules({ id: "P2", detail: "not green after the fix" }), redOutput: "", counts }, { bugKey: "gh-6", attempt: 2 }),
  event("night.paused", "2026-12-18T23:20:00.000Z", { reason: "the model API is unreachable" }),
  event("night.unpaused", "2026-12-18T23:35:00.000Z", { pausedMs: 15 * 60_000, checks: 3 }),
  event("provider.waiting", "2026-12-18T23:36:00.000Z", { who: "tirion", status: 529, delayMs: 30_000, waitedMs: 30_000 }),
  event("provider.waiting", "2026-12-18T23:37:00.000Z", { who: "tirion", status: 529, delayMs: 60_000, waitedMs: 90_000 }),
  event("night.resumed", "2026-12-18T23:40:00.000Z", { bugsDone: 4 }),
  event("cap.hit", "2026-12-18T23:50:00.000Z", { cap: "night.maxDraftPrs", detail: "the night already opened 1 draft PRs" }),
  event("cap.hit", "2026-12-18T23:55:00.000Z", { cap: "night", detail: "spend cap: $15.00 of $15" }),
  event("night.finished", "2026-12-19T01:00:00.000Z"),
];

const facts = buildFacts(ledger, events, "/Users/someone/state", { testCommand: ["npx", "vitest", "run"] });
const questionPaths = { "gh-5": "questions/gh-5.md" };

describe("the morning report, golden", () => {
  it("with the Reporter agent's summary", async () => {
    const text = renderReport(facts, { summary: "The night went well.\n```\nnot a fence\n```", questionPaths });
    await expect(text).toMatchFileSnapshot("../../fixtures/report/golden-agent.md");
  });

  it("with the template", async () => {
    await expect(renderReport(facts, { questionPaths })).toMatchFileSnapshot("../../fixtures/report/golden-template.md");
  });

  it("shows the result in the first five lines", () => {
    const first = renderReport(facts, { questionPaths }).split("\n").slice(0, 5).join("\n");
    expect(first).toContain("Result: 4 of 8 bugs proven fixed, 1 draft PR(s) opened; 2 cap(s) hit");
  });

  it("names the proof of a proven bug, each rejected attempt, the waits, the caps, the reservation and the local check", () => {
    const text = renderReport(facts, { questionPaths });
    expect(text).toContain("`test/a.test.ts > adds up`");
    expect(text).toContain("Existing tests still passing: 40 of 40 (new tests: 1)");
    expect(text).toContain("attempt 1: first failing rule P3: `something else broke: 1 test(s) fail`");
    expect(text).toContain("attempt 2: first failing rule P2");
    expect(text).toContain("Paused for 15 min 0 s, waiting for: `the model API is unreachable`");
    expect(text).toContain("Waited 2 time(s), 1 min 30 s in all, for `tirion` (status `529`)");
    expect(text).toContain("Cap hit: `night`: `spend cap: $15.00 of $15`");
    expect(text).toContain("Still reserved for calls that were started and not settled: $2.0000");
    expect(text).toContain("`git fetch origin pbm/gh-1`");
    expect(text).toContain("`npx vitest run test/a.test.ts`");
  });

  it("keeps what an agent wrote inside a span or fence, and has no path of this machine", () => {
    const text = renderReport(facts, { questionPaths });
    expect(text).toContain("```text\nexpected 1 to be 2 (`risky` ＠user)\n```");
    expect(text).not.toContain("@user");
    expect(text).not.toContain("/Users/someone");
    expect(text).toContain("`nights/2026-12-18/bugs/gh-2`");
  });

  it("shows the folders of this machine by name", () => {
    const config = configSchema.parse({ target: { repoPath: join(homedir(), "work", "target"), github: { owner: "o", repo: "r" } }, paths: { state: join(homedir(), "work", "state") } });
    const text = withoutLocalPaths(`see ${join(homedir(), "work", "state")}/nights/x and ${join(homedir(), "work", "target")}/src/a.ts and ${homedir()}/other`, config);
    expect(text).toBe("see <state>/nights/x and <repo>/src/a.ts and ~/other");
  });
});
