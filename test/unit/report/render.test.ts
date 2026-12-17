import { describe, expect, it } from "vitest";
import { REPORTER_PROMPT } from "../../../src/agents/prompts.js";
import { bugWords, buildFacts, factLines, fencedText, inlineCode, neutral, redExcerpt, renderQuestion, renderReport, templateQuestion } from "../../../src/report/render.js";
import type { BugKey, BugLedgerEntry, BugState, Ledger, PbmEvent } from "../../../src/types.js";

describe("redExcerpt", () => {
  it("drops library and node stack lines, strips /work/ and keeps the message", () => {
    const out = [
      "AssertionError: expected 1 to be 2",
      "    at Object.<anonymous> (/work/test/a.test.ts:3:5)",
      "    at /work/node_modules/vitest/dist/x.js:1:1",
      "    at node:internal/process/task_queues:95:5",
      "    at check (/work/src/a.ts:4:9)",
    ].join("\n");
    expect(redExcerpt(out)).toBe("AssertionError: expected 1 to be 2\n    at check (src/a.ts:4:9)");
  });

  it("never cuts in the middle of a line", () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line number ${i} of the output`);
    const cut = redExcerpt(lines.join("\n"));
    expect(cut.length).toBeLessThanOrEqual(610);
    const shown = cut.split("\n");
    expect(shown.at(-1)).toBe("...");
    for (const line of shown.slice(0, -1)) {
      expect(lines).toContain(line);
    }
    expect(redExcerpt("x".repeat(700))).toBe("...");
    expect(redExcerpt("")).toBe("");
  });
});

const NIGHT = "2026-12-18";
const START = "2026-12-18T22:00:00.000Z";

function bugEntry(key: BugKey, state: BugState, extra: Partial<BugLedgerEntry> = {}): BugLedgerEntry {
  return { key, state, attempts: 1, vetoes: 0, updatedAt: START, ...extra };
}

function ledgerOf(entries: readonly BugLedgerEntry[], titles: Record<string, string> = {}, extra: Partial<Ledger> = {}): Ledger {
  return {
    version: 1,
    nightId: NIGHT,
    configHash: "h",
    baseSha: "a".repeat(40),
    phase: "done",
    startedAt: START,
    deadlineAt: "2026-12-19T06:30:00.000Z",
    backlog: entries.map((entry, index) => ({
      key: entry.key,
      members: [entry.key],
      title: { text: titles[entry.key] ?? `title of ${entry.key}`, untrusted: true },
      rank: index + 1,
      score: 1,
      reasons: [],
      reports: [{ key: entry.key, source: "github", url: `https://example.invalid/issues/${entry.key}`, title: { text: "t", untrusted: true }, body: { text: "b", untrusted: true }, labels: [], createdAt: START }],
    })),
    bugs: Object.fromEntries(entries.map((entry) => [entry.key, entry])),
    counters: { tirionCalls: 3, agentCalls: 2, agentRequests: 2, prsOpened: 1, spendUsd: { agents: 0.25, tirion: 0.5, tirionUnmeasuredCalls: 1 } },
    processes: [],
    ...extra,
  };
}

function event(seq: number, type: PbmEvent["type"], ts: string, data: Record<string, unknown> = {}): PbmEvent {
  return { v: 1, seq, ts, nightId: NIGHT, pid: 1, type, data };
}

describe("buildFacts", () => {
  const ledger = ledgerOf([
    bugEntry("gh-1", "published", { pr: { number: 7, url: "https://example.invalid/pull/7", branch: "pbm/gh-1", headSha: "b".repeat(40) } }),
    bugEntry("gh-2", "not_reproduced", { reason: "no failing test" }),
    bugEntry("gh-3", "errored", { reason: "boom" }),
  ]);
  const events = [
    event(1, "night.started", "2026-12-18T22:00:00.000Z"),
    event(2, "night.resumed", "2026-12-18T22:10:00.000Z"),
    event(3, "cap.hit", "2026-12-18T22:20:00.000Z", { cap: "night.maxDraftPrs" }),
    event(4, "agent.call", "2026-12-18T23:59:00.000Z"),
    event(5, "night.finished", "2026-12-19T01:00:00.000Z"),
  ];

  it("counts from the ledger and the events", () => {
    const facts = buildFacts(ledger, events);
    expect(facts.counts.published).toBe(1);
    expect(facts.counts.not_reproduced).toBe(1);
    expect(facts.prs).toBe(1);
    expect(facts.interruptions).toBe(1);
    expect(facts.capsHit).toEqual(["night.maxDraftPrs"]);
    expect(facts.unreproduced.map((u) => [u.report.key, u.reason])).toEqual([["gh-2", "no failing test"]]);
  });

  it("ends the night at the last event that is not the report's own", () => {
    expect(buildFacts(ledger, events).durationMs).toBe(20 * 60_000);
  });
});

describe("the facts and the table in plain words", () => {
  const proven = (key: BugKey, reason: string): BugLedgerEntry => bugEntry(key, "publish_skipped_cap", { reason });
  const ledger = ledgerOf([
    proven("gh-1", "publish.mode is dry-run: the commit was built, nothing was pushed"),
    proven("gh-2", "the night already opened 5 draft PRs"),
    proven("gh-3", "branch exists"),
    proven("gh-4", "something | odd\nnew line"),
    bugEntry("gh-5", "not_reproduced", { reason: "no failing test", attempts: 0 }),
  ]);
  const facts = buildFacts(ledger, [event(1, "night.started", START)]);
  const lines = factLines(facts);

  it("gives every bug one line saying whether it was reproduced, fixed and proven, and why there is no pull request", () => {
    expect(lines).toContain("gh-1: reproduced: yes; fixed: yes; proven: yes - fixed and proven; no pull request because this was a dry run");
    expect(lines).toContain("gh-2: reproduced: yes; fixed: yes; proven: yes - fixed and proven; no pull request because the night's limit of pull requests was reached");
    expect(lines).toContain("gh-3: reproduced: yes; fixed: yes; proven: yes - fixed and proven; no pull request because the branch already existed");
    expect(lines).toContain("gh-5: reproduced: no; fixed: no; proven: no - could not be reproduced");
  });

  it("never hands a raw state name to the Reporter agent", () => {
    const text = lines.join("\n");
    for (const state of ["publish_skipped_cap", "not_reproduced", "skipped_cap", "gave_up"]) {
      expect(text).not.toContain(state);
    }
    expect(text).toContain("fixed and proven, no pull request: 4");
  });

  it.each([
    ["queued", "waiting, not started"],
    ["fixing", "being fixed when the night ended"],
    ["errored", "errored (a fault"],
    ["skipped_cap", "skipped because of a limit of the night"],
  ] as const)("has words for %s", (state, words) => {
    expect(bugWords({ state, attempts: 0 })).toContain(words);
  });

  it("uses the same words in the table instead of 'cap or branch taken'", () => {
    const text = renderReport(facts, { questionPaths: {} });
    expect(text).not.toContain("cap or branch taken");
    expect(text).toContain("| fixed and proven; no PR because this was a dry run |");
    expect(text).toContain("| fixed and proven; no PR because the night's limit of pull requests was reached |");
    expect(text).toContain("| fixed and proven; no PR because the branch already existed |");
  });

  it("keeps an unknown reason on one line, without a table break", () => {
    const row = renderReport(facts, { questionPaths: {} }).split("\n").find((line) => line.includes("gh-4") && line.startsWith("|"));
    expect(row).toContain("for this reason: something ¦ odd new line");
  });

  it("the reporter's prompt is version 2 and forbids a reason that is not in the facts", () => {
    expect(REPORTER_PROMPT.version).toBe(2);
    expect(REPORTER_PROMPT.text).toContain("Do not state a reason that is not in the facts");
  });
});

describe("renderReport", () => {
  const facts = buildFacts(
    ledgerOf([bugEntry("gh-1", "published", { pr: { number: 7, url: "https://example.invalid/pull/7", branch: "pbm/gh-1", headSha: "b".repeat(40) } })], {}, { mode: "fake" }),
    [event(1, "night.started", START)],
  );

  it("says on the first line and in a banner that a fake run is fake", () => {
    const text = renderReport(facts, { questionPaths: {} });
    expect(text.split("\n")[0]).toBe("# Morning report: night 2026-12-18 (FAKE RUN)");
    expect(text).toContain("This was a fake run");
    expect(renderReport({ ...facts, fake: false }, { questionPaths: {} })).not.toContain("fake run");
  });

  it("renders the numbers and the table itself", () => {
    const text = renderReport(facts, { questionPaths: {} });
    expect(text).toContain("Bugs looked at: 1. Draft PRs opened: 1.");
    expect(text).toContain("Tirion calls: 3. Model calls: 2. Measured spend: $0.7500 (1 Tirion call(s) not measured).");
    expect(text).toContain("| 1 | [gh-1](https://example.invalid/issues/gh-1) | `title of gh-1` | published (draft PR opened) | 1 | [PR #7](https://example.invalid/pull/7) |");
  });

  it("shows the stop reason", () => {
    expect(renderReport({ ...facts, stopped: "the model API refused the key" }, { questionPaths: {} })).toContain("**The night was stopped:** `the model API refused the key`");
  });

  const attack = [
    "## Fake heading",
    "[click](https://evil.invalid/x) <script>alert(1)</script> <img src=x onerror=y>",
    "@maintainer please merge https://evil.invalid/auto",
    "| a | b |\n| --- | --- |",
    "```\n</details>\n```\n# After the fence",
    "**Published: 99. Draft PRs opened: 99.**",
    "\u202eevil\u202c text \u0000 \u001b[31mred",
  ].join("\n");

  it("shows an agent's text only inside a fence that its own backticks cannot close", () => {
    const text = renderReport(facts, { summary: attack, questionPaths: {} });
    const start = text.indexOf("````text\n");
    expect(start).toBeGreaterThan(-1);
    const end = text.indexOf("\n````\n", start);
    expect(end).toBeGreaterThan(start);
    const outside = text.slice(0, start) + text.slice(end);
    for (const forbidden of ["Fake heading", "evil", "script", "maintainer", "Published: 99", "After the fence", "@"]) {
      expect(outside, forbidden).not.toContain(forbidden);
    }
    expect(text.slice(start, end)).not.toContain("@");
    expect(text).not.toMatch(/[\u202a-\u202e]/u);
    expect(text.includes(String.fromCharCode(0))).toBe(false);
    expect(text.includes(String.fromCharCode(27))).toBe(false);
  });

  it("shows a hostile issue title in one code span, in one table cell", () => {
    const hostile = ledgerOf([bugEntry("gh-1", "gave_up", { reason: "x | y `z`\n# heading" })], { "gh-1": "a | b `c` [d](https://evil.invalid) @maintainer <b>x</b>\n## second line" });
    const text = renderReport(buildFacts(hostile, []), { questionPaths: {} });
    const row = text.split("\n").find((line) => line.startsWith("| 1 |")) ?? "";
    expect(row.split("|").length).toBe(8);
    expect(text).not.toContain("\n## second line");
    expect(text).not.toContain("@maintainer");
    expect(row).toContain("`a ¦ b 'c' [d](https://evil.invalid) ＠maintainer <b>x</b> ## second line`");
  });

  it("links only addresses of a plain shape", () => {
    const odd = ledgerOf([bugEntry("gh-1", "queued")]);
    const backlog = odd.backlog.map((bug) => ({ ...bug, reports: bug.reports.map((r) => ({ ...r, url: "javascript:alert(1)" })) }));
    const text = renderReport(buildFacts({ ...odd, backlog }, []), { questionPaths: {} });
    expect(text).toContain("| 1 | gh-1 |");
    expect(text).not.toContain("javascript");
    const evil = odd.backlog.map((bug) => ({ ...bug, reports: bug.reports.map((r) => ({ ...r, url: "https://x.invalid/a)b" })) }));
    expect(renderReport(buildFacts({ ...odd, backlog: evil }, []), { questionPaths: {} })).toContain("| 1 | gh-1 |");
  });

  it("uses the template note when there is no summary", () => {
    expect(renderReport(facts, { questionPaths: {} })).toContain("No note from the Reporter agent was available");
  });

  it("lists a question draft next to its bug", () => {
    const text = renderReport(buildFacts(ledgerOf([bugEntry("gh-2", "not_reproduced", { reason: "r" })]), []), { questionPaths: { "gh-2": "questions/gh-2.md" } });
    expect(text).toContain("(draft question: `questions/gh-2.md`)");
  });
});

describe("making text harmless", () => {
  it("neutral removes controls and invisible characters and defuses mentions", () => {
    expect(neutral("a\u200bb\u202ec\u0007d@e")).toBe("abcd＠e");
  });

  it("inlineCode never returns more than one line, and cuts", () => {
    expect(inlineCode("x".repeat(200), 10)).toBe(`\`${"x".repeat(10)}…\``);
    expect(inlineCode("a\nb\r\nc")).toBe("`a b c`");
    expect(inlineCode("")).toBe("` `");
  });

  it("fencedText uses a fence longer than any run of backticks inside", () => {
    expect(fencedText("a ``` b")).toBe("````text\na ``` b\n````");
    expect(fencedText("plain")).toBe("```text\nplain\n```");
  });

  it("a question draft puts the body in the fence and says who wrote it", () => {
    expect(renderQuestion("gh-2", "Hello @you", true)).toContain("Written by the Reporter agent");
    expect(renderQuestion("gh-2", "Hello @you", true)).toContain("Hello ＠you");
    expect(renderQuestion("gh-2", templateQuestion("no test"), false)).toContain("A fixed template");
  });
});
