// The morning report (docs/SPEC.md 5.5, 10.5), parts 1 and 2. Everything here is a pure function of the ledger and the events:
// every number, state, key and link is made by this code, never read out of an agent's text. What an agent or a bug report
// wrote is shown only in two ways: inside a code span or fence (nothing in it is rendered as markup, a link, a heading or a
// mention), or not at all.
import { cleanText } from "../proof/vitest-json.js";
import type { BugKey, BugReport, BugState, Ledger, PbmEvent } from "../types.js";
import { TERMINAL_STATES } from "../types.js";

export interface BugFact {
  readonly rank: number;
  readonly key: BugKey;
  readonly title: string;
  readonly url: string;
  readonly state: BugState;
  readonly attempts: number;
  readonly reason?: string;
  readonly prUrl?: string;
  readonly prNumber?: number;
  /** Where the proven patches are, for a bug that is proven and was not published. */
  readonly patchDir?: string;
}

export interface ReportFacts {
  readonly nightId: string;
  readonly fake: boolean;
  readonly phase: Ledger["phase"];
  readonly stopped?: string;
  readonly durationMs: number;
  readonly counts: Readonly<Record<BugState, number>>;
  readonly bugs: readonly BugFact[];
  readonly interruptions: number;
  readonly prs: number;
  readonly tirionCalls: number;
  readonly agentCalls: number;
  readonly spendUsd: { readonly agents: number; readonly tirion: number; readonly unmeasuredTirionCalls: number };
  readonly capsHit: readonly string[];
  /** The bugs that were not reproduced, with their reports and the reproducer's reason. */
  readonly unreproduced: readonly { readonly report: BugReport; readonly reason: string }[];
}

const STATES: readonly BugState[] = [
  "queued",
  "reproducing",
  "reproduced",
  "not_reproduced",
  "fixing",
  "checking",
  "rejected",
  "accepted",
  "published",
  "publish_skipped_cap",
  "disputed",
  "unreviewed",
  "gave_up",
  "skipped_cap",
  "errored",
];

/** Events that the report's own work adds; they do not move the end of the night. */
const REPORT_EVENTS = new Set(["agent.call", "agent.unusable", "question.drafted", "night.finished", "night.stopped", "heartbeat"]);

/** The facts of a night, recomputed from the ledger and the event log (SPEC 5.5 `facts`). */
export function buildFacts(ledger: Ledger, events: readonly PbmEvent[], stateDir?: string): ReportFacts {
  const counts = Object.fromEntries(STATES.map((state) => [state, 0])) as Record<BugState, number>;
  const bugs: BugFact[] = [];
  const unreproduced: { report: BugReport; reason: string }[] = [];
  for (const bug of ledger.backlog) {
    const entry = ledger.bugs[bug.key];
    if (entry === undefined) {
      continue;
    }
    counts[entry.state] += 1;
    const report = bug.reports.find((r) => r.key === bug.key) ?? bug.reports[0];
    bugs.push({
      rank: bug.rank,
      key: bug.key,
      title: bug.title.text,
      url: report?.url ?? "",
      state: entry.state,
      attempts: entry.attempts,
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
      ...(entry.pr === undefined ? {} : { prUrl: entry.pr.url, prNumber: entry.pr.number }),
      ...(stateDir !== undefined && entry.state === "publish_skipped_cap" ? { patchDir: `${stateDir}/nights/${ledger.nightId}/bugs/${bug.key}` } : {}),
    });
    if (entry.state === "not_reproduced" && report !== undefined) {
      unreproduced.push({ report, reason: entry.reason ?? "no reason was recorded" });
    }
  }
  const own = events.filter((event) => !REPORT_EVENTS.has(event.type));
  const last = own[own.length - 1];
  const endedAt = last === undefined ? Date.parse(ledger.startedAt) : Date.parse(last.ts);
  return {
    nightId: ledger.nightId,
    fake: ledger.mode === "fake",
    phase: ledger.phase,
    ...(ledger.stop === undefined ? {} : { stopped: ledger.stop.reason }),
    durationMs: Math.max(0, endedAt - Date.parse(ledger.startedAt)),
    counts,
    bugs,
    interruptions: events.filter((event) => event.type === "night.resumed").length,
    prs: bugs.filter((bug) => bug.prUrl !== undefined).length,
    tirionCalls: ledger.counters.tirionCalls,
    agentCalls: ledger.counters.agentCalls,
    spendUsd: { agents: ledger.counters.spendUsd.agents, tirion: ledger.counters.spendUsd.tirion, unmeasuredTirionCalls: ledger.counters.spendUsd.tirionUnmeasuredCalls },
    capsHit: events.filter((event) => event.type === "cap.hit").map((event) => (typeof event.data["cap"] === "string" ? event.data["cap"] : "unknown")),
    unreproduced,
  };
}

// ---- making outside text harmless ----

// Characters that change how text reads or is laid out without being seen: zero-width and bidirectional controls.
const INVISIBLE = /[\u00ad\u061c\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\ufeff]/g;

/** No control characters, no invisible or direction-changing ones, and no way to start a mention (`@` becomes a full-width one). */
export function neutral(text: string): string {
  return cleanText(text).replace(INVISIBLE, "").replaceAll("@", "＠");
}

/** `text` on one line inside a code span: nothing in it is markup, a link, HTML or a mention. Cut to `max` characters. */
export function inlineCode(text: string, max = 80): string {
  const flat = neutral(text).replace(/\s+/g, " ").trim().replaceAll("`", "'").replaceAll("\\", "⧵").replaceAll("|", "¦");
  const cut = flat.length > max ? `${flat.slice(0, max)}…` : flat;
  return `\`${cut === "" ? " " : cut}\``;
}

/** `text` in a code fence that is longer than any run of backticks inside it, so the text cannot end the fence. */
export function fencedText(text: string): string {
  const body = neutral(text).trim();
  const longest = Math.max(0, ...[...body.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}text\n${body}\n${fence}`;
}

const SAFE_URL = /^https?:\/\/[A-Za-z0-9._~:/?#=&%+-]+$/;

/** A link, only to an address of a plain, known shape; anything else is shown as the key alone. */
function link(label: string, url: string): string {
  return SAFE_URL.test(url) ? `[${label}](${url})` : label;
}

function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  return minutes > 0 ? `${minutes} min ${seconds} s` : `${seconds} s`;
}

const LABELS: Readonly<Partial<Record<BugState, string>>> = {
  published: "published (draft PR opened)",
  publish_skipped_cap: "proven, no PR (cap or branch taken)",
  disputed: "proven, disputed by the reviewer",
  unreviewed: "proven, not reviewed",
  not_reproduced: "not reproduced",
  gave_up: "given up",
  skipped_cap: "skipped (a night cap)",
  errored: "errored",
};

/** The lines the Reporter agent is given: facts written by this code. */
export function factLines(facts: ReportFacts): string[] {
  return [
    `night: ${facts.nightId}${facts.fake ? " (a fake run)" : ""}`,
    `bugs looked at: ${facts.bugs.length}`,
    ...STATES.filter((state) => facts.counts[state] > 0).map((state) => `${state}: ${facts.counts[state]}`),
    ...facts.bugs.map((bug) => `${bug.key}: ${bug.state}`),
  ];
}

export interface ReportOptions {
  /** The summary paragraph the Reporter agent wrote, or undefined for the template. */
  readonly summary?: string;
  /** The questions drafted, by key, relative to the report: `questions/<key>.md`. */
  readonly questionPaths: Readonly<Record<string, string>>;
}

/** The report (parts 1 and 2 of SPEC 10.5). */
export function renderReport(facts: ReportFacts, options: ReportOptions): string {
  const lines: string[] = [];
  lines.push(`# Morning report: night ${facts.nightId}${facts.fake ? " (FAKE RUN)" : ""}`, "");
  if (facts.fake) {
    lines.push("> **This was a fake run.** Tirion, the model, GitHub and SonarQube were stand-ins from this repository; no real code was changed and no real pull request exists.", "");
  }
  if (facts.stopped !== undefined) {
    lines.push(`> **The night was stopped:** ${inlineCode(facts.stopped, 300)}`, "");
  }
  lines.push("## Summary", "");
  const counts = facts.counts;
  lines.push(
    `Bugs looked at: ${facts.bugs.length}. Draft PRs opened: ${facts.prs}. Proven but not published: ${counts.publish_skipped_cap}. ` +
      `Proven, disputed: ${counts.disputed}. Proven, not reviewed: ${counts.unreviewed}. Not reproduced (questions drafted): ${counts.not_reproduced}. ` +
      `Given up: ${counts.gave_up}. Errored: ${counts.errored}. Skipped: ${counts.skipped_cap}. Still open: ${facts.bugs.length - facts.bugs.filter((bug) => TERMINAL_STATES.includes(bug.state)).length}.`,
    "",
  );
  lines.push(
    `Night duration: ${duration(facts.durationMs)}. Interruptions survived: ${facts.interruptions}. Tirion calls: ${facts.tirionCalls}. Model calls: ${facts.agentCalls}. ` +
      `Measured spend: $${(facts.spendUsd.agents + facts.spendUsd.tirion).toFixed(4)}${facts.spendUsd.unmeasuredTirionCalls > 0 ? ` (${facts.spendUsd.unmeasuredTirionCalls} Tirion call(s) not measured)` : ""}. ` +
      `Caps hit: ${facts.capsHit.length}.`,
    "",
  );
  lines.push("The Reporter agent's note (written by a model from the facts above, shown as plain text and not checked):", "");
  lines.push(
    options.summary === undefined ? fencedText("No note from the Reporter agent was available; the numbers above are the whole summary.") : fencedText(options.summary),
    "",
  );
  lines.push("## Bugs", "");
  lines.push("| Rank | Bug | Title | State | Attempts | PR or reason |", "| --- | --- | --- | --- | --- | --- |");
  for (const bug of facts.bugs) {
    const outcome =
      bug.prUrl !== undefined && bug.prNumber !== undefined
        ? link(`PR #${bug.prNumber}`, bug.prUrl)
        : bug.reason !== undefined
          ? inlineCode(bug.reason, 120)
          : "";
    const draft = options.questionPaths[bug.key];
    lines.push(
      `| ${bug.rank} | ${link(bug.key, bug.url)} | ${inlineCode(bug.title)} | ${LABELS[bug.state] ?? bug.state} | ${bug.attempts} | ${outcome}${draft === undefined ? "" : ` (draft question: ${inlineCode(draft, 120)})`} |`,
    );
  }
  lines.push("");
  const kept = facts.bugs.filter((bug) => bug.state === "publish_skipped_cap");
  if (kept.length > 0) {
    lines.push("## Proven fixes that were not published", "", "The proof passed for these; no pull request was opened. The patches are kept.", "");
    for (const bug of kept) {
      lines.push(`- ${link(bug.key, bug.url)}: ${inlineCode(bug.reason ?? "no reason was recorded", 400)}${bug.patchDir === undefined ? "" : ` Patches: ${inlineCode(bug.patchDir, 300)}`}`);
    }
    lines.push("");
  }
  return `${lines.join("\n")}`;
}

/** The text of a question draft: written here, the agent's words only inside the fence. */
export function renderQuestion(key: BugKey, body: string, agentWrote: boolean): string {
  return [
    `# Draft question for ${key}`,
    "",
    agentWrote
      ? "Written by the Reporter agent (a model) from the bug report. It is not posted anywhere: read it, change it, and post it yourself if it helps."
      : "A fixed template, because the Reporter agent's answer was not available or not usable. It is not posted anywhere.",
    "",
    fencedText(body),
    "",
  ].join("\n");
}

/** The template question for a bug that was not reproduced. */
export function templateQuestion(reason: string): string {
  return `Thank you for the report. We tried to reproduce it with an automated test and could not: ${reason}\nCould you tell us which version you use, the exact input, and what you expected to happen?`;
}
