// The morning report (docs/SPEC.md 5.5, 10.5), parts 1 and 2. Everything here is a pure function of the ledger and the events:
// every number, state, key and link is made by this code, never read out of an agent's text. What an agent or a bug report
// wrote is shown only in two ways: inside a code span or fence (nothing in it is rendered as markup, a link, a heading or a
// mention), or not at all.
import { reservedAgentUsd, reservedTirionUsd } from "../agents/provider.js";
import { leftOutText } from "../roles/drafts.js";
import type { LeftOut } from "../roles/drafts.js";
import { P5_DISABLED_DETAIL } from "../proof/rules.js";
import { cleanText } from "../proof/vitest-json.js";
import type { BugKey, BugReport, BugState, Ledger, PbmEvent } from "../types.js";
import { TERMINAL_STATES } from "../types.js";

/** States in which a bug counts as proven fixed (by the rules). */
const PROVEN_STATES: readonly BugState[] = ["published", "publish_skipped_cap", "disputed", "unreviewed", "accepted"];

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
  /** Where the proven patches are, relative to the state folder, for a bug that is proven and was not published. */
  readonly patchDir?: string;
  /** The last proof that passed the rules (SPEC 10.5 item 3). */
  readonly proof?: ProofFacts;
  /** Every attempt the proof rules rejected, with its first failing rule (SPEC 10.5 item 4). */
  readonly failedAttempts: readonly AttemptFailure[];
  /** Set when the bug's result came in the second pass (SPEC 5.1); `was` is what the first pass ended as. */
  readonly secondPass?: { readonly was: BugState };
}

export interface ProofFacts {
  /** The new test as the P1 rule named it: `<file> > <name>`, as written by the rule, not by an agent. */
  readonly test?: string;
  readonly testFile?: string;
  readonly redOutput: string;
  readonly baselinePassed: number;
  readonly afterPassed: number;
  readonly newTests: number;
  readonly p5: string;
}

export interface AttemptFailure {
  readonly attempt: number;
  readonly rule: string;
  readonly detail: string;
}

export interface CapFact {
  readonly cap: string;
  readonly detail?: string;
}

export interface PauseFact {
  readonly reason: string;
  readonly ms: number;
}

export interface WaitFact {
  readonly who: string;
  readonly status: string;
  readonly times: number;
  readonly ms: number;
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
  /** The same caps with what stopped the work, once each. */
  readonly capDetails: readonly CapFact[];
  readonly pauses: readonly PauseFact[];
  readonly waits: readonly WaitFact[];
  /** What calls that were started and not settled could still cost (USD); Infinity when a saved entry is damaged. */
  readonly reservedUsd: number;
  /** The command that runs the tests; a test file is added to it for the footer. */
  readonly testCommand: readonly string[];
  /** The bugs that were not reproduced, with their reports and the reproducer's reason. */
  readonly unreproduced: readonly { readonly report: BugReport; readonly reason: string }[];
  /** Warnings the night started with (`night.started`): for instance tests written by an agent run unsandboxed. */
  readonly warnings: readonly string[];
  /** SonarQube is off in the config: rule P5 was not checked for any fix. */
  readonly sonarDisabled: boolean;
  /** A fork night (`publish.github`): where the pull requests were opened, and the project nothing was sent to. */
  readonly fork?: { readonly publish: string; readonly target: string };
  /** A night that kept watch (`night.watch`): for how long, how many times it looked, and the bugs that came in. */
  /** Bugs left out of the night because a draft pull request from an earlier night is still open. */
  readonly leftOut?: readonly LeftOut[];
  /** Only a night that made a second pass over some bugs: how many, and how many of them ended proven. */
  readonly secondPass?: { readonly bugs: number; readonly proven: number };
  readonly watch?: { readonly ms: number; readonly checks: number; readonly added: readonly { readonly key: BugKey; readonly title: string }[] };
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
function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

interface ProofEvent {
  readonly attempt: number;
  readonly accepted: boolean;
  readonly rules: readonly { readonly id: string; readonly pass: boolean; readonly detail: string; readonly notChecked: boolean }[];
  readonly redOutput: string;
  readonly counts: { readonly baselinePassed: number; readonly afterPassed: number; readonly newTests: number };
}

function proofEventOf(event: PbmEvent): ProofEvent {
  const data = event.data as Record<string, unknown>;
  const rules = Array.isArray(data["rules"]) ? (data["rules"] as Record<string, unknown>[]) : [];
  const counts = (typeof data["counts"] === "object" && data["counts"] !== null ? data["counts"] : {}) as Record<string, unknown>;
  return {
    attempt: event.attempt ?? 0,
    accepted: data["accepted"] === true,
    rules: rules.map((rule) => ({ id: asString(rule["id"]), pass: rule["pass"] === true, detail: asString(rule["detail"]), notChecked: rule["notChecked"] === true })),
    redOutput: asString(data["redOutput"]),
    counts: { baselinePassed: asNumber(counts["baselinePassed"]), afterPassed: asNumber(counts["afterPassed"]), newTests: asNumber(counts["newTests"]) },
  };
}

const P1_LISTING = "before the fix: ";

/** The test the P1 rule named (`<file> > <name>; ...`), from its own detail line. */
function testOfP1(detail: string): { test: string; file?: string } | undefined {
  const from = detail.indexOf(P1_LISTING);
  if (from === -1) {
    return undefined;
  }
  let test = detail.slice(from + P1_LISTING.length);
  const control = test.indexOf("; red again");
  if (control !== -1) {
    test = test.slice(0, control);
  }
  const split = test.indexOf(" > ");
  return split === -1 ? { test } : { test, file: test.slice(0, split) };
}

function firstFailing(rules: ProofEvent["rules"]): ProofEvent["rules"][number] | undefined {
  return rules.find((rule) => !rule.pass) ?? rules.find((rule) => rule.notChecked && rule.id !== "P5");
}

function proofFactsOf(proof: ProofEvent): ProofFacts {
  const p1 = proof.rules.find((rule) => rule.id === "P1");
  const named = p1 === undefined ? undefined : testOfP1(p1.detail);
  const p5 = proof.rules.find((rule) => rule.id === "P5");
  return {
    ...(named === undefined ? {} : { test: named.test }),
    ...(named?.file === undefined ? {} : { testFile: named.file }),
    redOutput: proof.redOutput,
    ...proof.counts,
    p5: p5 === undefined ? "no result" : p5.notChecked ? "not checked (SonarQube is disabled)" : p5.pass ? `pass: ${p5.detail}` : `FAIL: ${p5.detail}`,
  };
}

function leftOutOf(value: unknown): LeftOut[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return (value as unknown[]).flatMap((item) => {
    const row = item as { key?: unknown; url?: unknown };
    return typeof row.key === "string" && typeof row.url === "string" ? [{ key: row.key, url: row.url }] : [];
  });
}

export function buildFacts(ledger: Ledger, events: readonly PbmEvent[], stateDir?: string, options: { readonly sonarDisabled?: boolean; readonly testCommand?: readonly string[]; readonly fork?: { readonly publish: string; readonly target: string } } = {}): ReportFacts {
  const proofs = new Map<string, ProofEvent[]>();
  const capDetails: CapFact[] = [];
  const pauses: PauseFact[] = [];
  const waitMap = new Map<string, { who: string; status: string; times: number; ms: number }>();
  let pausedFor = "";
  for (const event of events) {
    const data = event.data as Record<string, unknown>;
    if (event.type === "proof.result" && event.bugKey !== undefined) {
      proofs.set(event.bugKey, [...(proofs.get(event.bugKey) ?? []), proofEventOf(event)]);
    } else if (event.type === "cap.hit") {
      const cap = asString(data["cap"]) || "unknown";
      if (!capDetails.some((item) => item.cap === cap)) {
        const detail = asString(data["detail"]) || asString(data["reason"]);
        capDetails.push(detail === "" ? { cap } : { cap, detail });
      }
    } else if (event.type === "night.paused") {
      pausedFor = asString(data["reason"]);
    } else if (event.type === "night.unpaused") {
      pauses.push({ reason: pausedFor === "" ? "no reason was recorded" : pausedFor, ms: asNumber(data["pausedMs"]) });
      pausedFor = "";
    } else if (event.type === "provider.waiting") {
      const who = asString(data["who"]) || "unknown";
      const status = typeof data["status"] === "number" || typeof data["status"] === "string" ? String(data["status"]) : "unknown";
      const slot = waitMap.get(`${who}\0${status}`) ?? { who, status, times: 0, ms: 0 };
      waitMap.set(`${who}\0${status}`, { ...slot, times: slot.times + 1, ms: slot.ms + asNumber(data["delayMs"]) });
    }
  }
  const leftOut = events.flatMap((event) => (event.type === "triage.finished" ? leftOutOf(event.data["leftOut"]) : []));
  const reservedUsd = reservedAgentUsd(ledger) + reservedTirionUsd(ledger);
  const warnings: string[] = [];
  for (const event of events) {
    const found: unknown = event.type === "night.started" ? event.data["warnings"] : undefined;
    if (Array.isArray(found)) {
      for (const item of found as unknown[]) {
        if (typeof item === "string" && !warnings.includes(item)) {
          warnings.push(item);
        }
      }
    }
  }
  const counts = Object.fromEntries(STATES.map((state) => [state, 0])) as Record<BugState, number>;
  const bugs: BugFact[] = [];
  const unreproduced: { report: BugReport; reason: string }[] = [];
  for (const bug of ledger.backlog) {
    const entry = ledger.bugs[bug.key];
    if (entry === undefined) {
      continue;
    }
    counts[entry.state] += 1;
    const proofList = proofs.get(bug.key) ?? [];
    const accepted = [...proofList].reverse().find((proof) => proof.accepted);
    const failedAttempts = proofList.flatMap((proof) => {
      const rule = proof.accepted ? undefined : firstFailing(proof.rules);
      return rule === undefined ? [] : [{ attempt: proof.attempt, rule: rule.id, detail: rule.detail }];
    });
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
      // Relative to the state folder: no path of this machine is in the report.
      ...(stateDir !== undefined && (entry.state === "publish_skipped_cap" || entry.state === "disputed" || entry.state === "unreviewed") ? { patchDir: `nights/${ledger.nightId}/bugs/${bug.key}` } : {}),
      ...(accepted === undefined ? {} : { proof: proofFactsOf(accepted) }),
      failedAttempts,
      ...(entry.secondPass === undefined ? {} : { secondPass: { was: entry.secondPass.wasState } }),
    });
    if (entry.state === "not_reproduced" && report !== undefined) {
      unreproduced.push({ report, reason: entry.reason ?? "no reason was recorded" });
    }
  }
  const own = events.filter((event) => !REPORT_EVENTS.has(event.type));
  const last = own[own.length - 1];
  const watched = ledger.watch;
  const watchEnd = watched?.endedAt === undefined ? Number.NaN : Date.parse(watched.endedAt);
  const lastEvent = last === undefined ? Date.parse(ledger.startedAt) : Date.parse(last.ts);
  const endedAt = Number.isNaN(watchEnd) ? lastEvent : Math.max(lastEvent, watchEnd);
  const secondBugs = bugs.filter((bug) => bug.secondPass !== undefined);
  const addedKeys = new Set((watched?.added ?? []).flatMap((batch) => batch.keys));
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
    capDetails,
    pauses,
    waits: [...waitMap.values()],
    reservedUsd,
    testCommand: options.testCommand ?? ["npx", "vitest", "run"],
    unreproduced,
    warnings,
    sonarDisabled: options.sonarDisabled === true,
    ...(options.fork === undefined ? {} : { fork: options.fork }),
    ...(leftOut.length === 0 ? {} : { leftOut }),
    ...(secondBugs.length === 0 ? {} : { secondPass: { bugs: secondBugs.length, proven: secondBugs.filter((bug) => PROVEN_STATES.includes(bug.state)).length } }),
    ...(watched === undefined
      ? {}
      : {
          watch: {
            ms: Math.max(0, (Number.isNaN(watchEnd) ? endedAt : watchEnd) - Date.parse(watched.since)),
            checks: watched.checks,
            added: ledger.backlog.filter((bug) => addedKeys.has(bug.key)).map((bug) => ({ key: bug.key, title: bug.title.text })),
          },
        }),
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
  disputed: "proven, disputed by the reviewer",
  unreviewed: "proven, not reviewed",
  not_reproduced: "not reproduced",
  gave_up: "given up",
  skipped_cap: "skipped (a night cap)",
  errored: "errored",
};

/** The state column of the table: the same words as the facts the Reporter agent gets, never a raw state. */
function tableState(bug: BugFact): string {
  const words = bug.state === "publish_skipped_cap" ? `fixed and proven; no PR ${noPrBecause(bug.reason)}` : (LABELS[bug.state] ?? STATE_WORDS[bug.state]);
  return bug.secondPass === undefined ? words : `${words} (result of the second pass; the first pass ended as: ${LABELS[bug.secondPass.was] ?? STATE_WORDS[bug.secondPass.was]})`;
}

/** Plain words for a state in a count: no raw state name ever goes to the Reporter agent or into the table. */
const STATE_WORDS: Readonly<Record<BugState, string>> = {
  queued: "waiting, not started",
  reproducing: "being reproduced when the night ended",
  reproduced: "reproduced, no fix yet",
  not_reproduced: "not reproduced",
  fixing: "being fixed when the night ended",
  checking: "fix being checked when the night ended",
  rejected: "fix rejected by the proof rules",
  accepted: "fixed and proven, not yet published",
  published: "fixed and proven, draft pull request opened",
  publish_skipped_cap: "fixed and proven, no pull request",
  disputed: "fixed and proven by the rules, but the reviewer disputed it",
  unreviewed: "fixed and proven by the rules, but no usable review",
  gave_up: "given up",
  skipped_cap: "skipped because of a limit of the night",
  errored: "errored (a fault of the machine or the tools, not a verdict on the bug)",
};

/** Why a proven fix has no pull request, in words, from the reason the publish step recorded. */
function noPrBecause(reason: string | undefined): string {
  const text = reason ?? "";
  if (text.includes("dry-run")) {
    return "because this was a dry run";
  }
  if (text.includes("draft PRs")) {
    return "because the night's limit of pull requests was reached";
  }
  if (text.includes("branch exists")) {
    return "because the branch already existed";
  }
  if (text.includes("secret")) {
    return "because a patch looked like it held a secret";
  }
  if (reason === undefined) {
    return "for a reason that was not recorded";
  }
  const flat = neutral(reason).replace(/\s+/g, " ").trim().replaceAll("|", "¦").replaceAll("`", "'");
  return `for this reason: ${flat.slice(0, 200)}`;
}

/** One bug in words: whether it was reproduced, fixed and proven, and what became of it. */
export function bugWords(bug: Pick<BugFact, "state" | "reason" | "attempts">): string {
  const flags = (reproduced: boolean, fixed: boolean, proven: boolean): string => `reproduced: ${reproduced ? "yes" : "no"}; fixed: ${fixed ? "yes" : "no"}; proven: ${proven ? "yes" : "no"}`;
  switch (bug.state) {
    case "published":
      return `${flags(true, true, true)} - fixed and proven; a draft pull request was opened`;
    case "publish_skipped_cap":
      return `${flags(true, true, true)} - fixed and proven; no pull request ${noPrBecause(bug.reason)}`;
    case "accepted":
      return `${flags(true, true, true)} - fixed and proven; not published yet`;
    case "disputed":
      return `${flags(true, true, true)} - fixed and passed the proof rules, but the reviewer disputed it; no pull request`;
    case "unreviewed":
      return `${flags(true, true, true)} - fixed and passed the proof rules, but no usable review could be had; no pull request`;
    case "not_reproduced":
      return `${flags(false, false, false)} - could not be reproduced`;
    case "reproduced":
    case "fixing":
    case "checking":
      return `${flags(true, false, false)} - ${STATE_WORDS[bug.state]}`;
    case "rejected":
    case "gave_up":
      return `${flags(bug.attempts > 0, false, false)} - ${STATE_WORDS[bug.state]}`;
    default:
      return `${flags(false, false, false)} - ${STATE_WORDS[bug.state]}`;
  }
}

/** The lines the Reporter agent is given: facts written by this code. */
export function factLines(facts: ReportFacts): string[] {
  return [
    `night: ${facts.nightId}${facts.fake ? " (a fake run)" : ""}`,
    `bugs looked at: ${facts.bugs.length}`,
    ...(facts.sonarDisabled ? [`rule P5 (SonarQube): ${P5_DISABLED_DETAIL}`] : []),
    ...STATES.filter((state) => facts.counts[state] > 0).map((state) => `${STATE_WORDS[state]}: ${facts.counts[state]}`),
    ...facts.bugs.map((bug) => `${bug.key}: ${bugWords(bug)}${bug.secondPass === undefined ? "" : `; this result came in the second pass, the first pass ended as: ${STATE_WORDS[bug.secondPass.was]}`}`),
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
  const proven = facts.counts.published + facts.counts.publish_skipped_cap + facts.counts.disputed + facts.counts.unreviewed + facts.counts.accepted;
  lines.push(`**Result: ${proven} of ${facts.bugs.length} bugs proven fixed, ${facts.prs} draft PR(s) opened${facts.stopped === undefined ? "" : "; the night was stopped"}${facts.capDetails.length > 0 ? `; ${facts.capDetails.length} cap(s) hit` : ""}.**`, "");
  if (facts.fake) {
    lines.push("> **This was a fake run.** Tirion, the model, GitHub and SonarQube were stand-ins from this repository; no real code was changed and no real pull request exists.", "");
  }
  if (facts.fork !== undefined) {
    lines.push(`Pull requests were opened in ${neutral(facts.fork.publish)}, a fork; nothing was sent to ${neutral(facts.fork.target)}.`, "");
  }
  for (const warning of facts.warnings) {
    lines.push(`> **Warning:** ${inlineCode(warning, 400)}`, "");
  }
  if (facts.sonarDisabled) {
    lines.push(`> **Rule P5 was ${P5_DISABLED_DETAIL}.** No fix in this report was checked by SonarQube.`, "");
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
  if (facts.secondPass !== undefined) {
    lines.push(`Second pass: ${facts.secondPass.bugs} bugs, ${facts.secondPass.proven} newly proven.`, "");
  }
  if (facts.leftOut !== undefined) {
    lines.push(`${leftOutText(facts.leftOut.length)}: ${facts.leftOut.map((bug) => link(bug.key, bug.url)).join(", ")}.`, "");
  }
  if (facts.watch !== undefined) {
    const came = facts.watch.added.map((bug) => `${bug.key} ${inlineCode(bug.title, 80)}`);
    lines.push(
      `On watch: the night kept watch for ${duration(facts.watch.ms)} and looked for new bugs ${facts.watch.checks} time(s). ` +
        `${came.length === 0 ? "No bug came in during the night." : `Bugs that came in during the night: ${came.join(", ")}.`}`,
      "",
    );
  }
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
      `| ${bug.rank} | ${link(bug.key, bug.url)} | ${inlineCode(bug.title)} | ${tableState(bug)} | ${bug.attempts} | ${outcome}${draft === undefined ? "" : ` (draft question: ${inlineCode(draft, 120)})`} |`,
    );
  }
  lines.push("");
  const kept = facts.bugs.filter((bug) => bug.state === "publish_skipped_cap");
  if (kept.length > 0) {
    lines.push("## Proven fixes that were not published", "", "The proof passed for these; no pull request was opened. The patches are kept.", "");
    for (const bug of kept) {
      lines.push(`- ${link(bug.key, bug.url)}: ${inlineCode(bug.reason ?? "no reason was recorded", 400)}${bug.patchDir === undefined ? "" : ` Patches (in the state folder): ${inlineCode(bug.patchDir, 300)}`}`);
    }
    lines.push("");
  }
  lines.push(...detailSections(facts));
  return `${lines.join("\n")}`;
}

function pad(ms: number): string {
  return duration(ms);
}

/** SPEC 10.5 items 3 to 7: the proof of each proven bug, the failed attempts, the disputed, the waits, the caps and the footer. */
const EXCERPT_MAX = 600;

function isOwnNoise(line: string): boolean {
  return line.trimStart().startsWith("at ") && (line.includes("node_modules") || line.includes("node:") || line.includes("<anonymous>"));
}

/** The red output for the report: no stack lines of libraries or node, no `/work/` in paths, and only whole lines. */
export function redExcerpt(output: string, max = EXCERPT_MAX): string {
  const kept: string[] = [];
  let size = 0;
  let cut = false;
  for (const raw of output.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (isOwnNoise(line)) {
      continue;
    }
    const shown = line.split("/work/").join("");
    if (size + shown.length + 1 > max) {
      cut = true;
      break;
    }
    kept.push(shown);
    size += shown.length + 1;
  }
  while (kept.length > 0 && kept[kept.length - 1] === "") {
    kept.pop();
  }
  if (cut) {
    kept.push("...");
  }
  return kept.join("\n");
}

function detailSections(facts: ReportFacts): string[] {
  const lines: string[] = [];
  const proven = facts.bugs.filter((bug) => bug.proof !== undefined);
  if (proven.length > 0) {
    lines.push("## Proof of each proven bug", "");
    for (const bug of proven) {
      const proof = bug.proof as ProofFacts;
      lines.push(`### ${link(bug.key, bug.url)}`, "");
      lines.push(`- New test: ${proof.test === undefined ? "not named by the proof" : inlineCode(proof.test, 300)}`);
      lines.push(`- Existing tests still passing: ${Math.max(0, proof.afterPassed - proof.newTests)} of ${proof.baselinePassed} (new tests: ${proof.newTests})`);
      lines.push(`- SonarQube (P5): ${inlineCode(proof.p5, 200)}`);
      lines.push(`- Pull request: ${bug.prUrl !== undefined && bug.prNumber !== undefined ? link(`PR #${bug.prNumber}`, bug.prUrl) : "none"}`, "");
      lines.push("Red output before the fix:", "", fencedText(redExcerpt(proof.redOutput) || "(no output was recorded)"), "");
    }
  }
  const rejected = facts.bugs.filter((bug) => bug.failedAttempts.length > 0);
  if (rejected.length > 0) {
    lines.push("## Attempts the proof rules rejected", "");
    for (const bug of rejected) {
      for (const attempt of bug.failedAttempts) {
        lines.push(`- ${link(bug.key, bug.url)}, attempt ${attempt.attempt}: first failing rule ${attempt.rule}: ${inlineCode(attempt.detail, 200)}`);
      }
    }
    lines.push("");
  }
  const open = facts.bugs.filter((bug) => bug.state === "disputed" || bug.state === "unreviewed");
  if (open.length > 0) {
    lines.push("## Disputed and not reviewed", "");
    for (const bug of open) {
      const proof = bug.proof;
      lines.push(
        `- ${link(bug.key, bug.url)}: ${bug.state === "disputed" ? "disputed by the reviewer" : "no usable review"}: ${inlineCode(bug.reason ?? "no reason was recorded", 300)}` +
          `${proof === undefined ? "" : ` Proof: ${proof.newTests} new test(s), ${proof.afterPassed} passing after the fix, P5 ${inlineCode(proof.p5, 120)}.`}` +
          `${bug.patchDir === undefined ? "" : ` Patches (in the state folder): ${inlineCode(bug.patchDir, 300)}`}`,
      );
    }
    lines.push("");
  }
  if (facts.pauses.length > 0 || facts.waits.length > 0) {
    lines.push("## Pauses and waits", "");
    for (const pause of facts.pauses) {
      lines.push(`- Paused for ${pad(pause.ms)}, waiting for: ${inlineCode(pause.reason, 200)}`);
    }
    for (const wait of facts.waits) {
      lines.push(`- Waited ${wait.times} time(s), ${pad(wait.ms)} in all, for ${inlineCode(wait.who, 80)} (status ${inlineCode(wait.status, 40)})`);
    }
    lines.push("");
  }
  lines.push("## Caps and spend", "");
  if (facts.capDetails.length === 0) {
    lines.push("- No cap was hit.");
  }
  for (const cap of facts.capDetails) {
    lines.push(`- Cap hit: ${inlineCode(cap.cap, 80)}${cap.detail === undefined ? "" : `: ${inlineCode(cap.detail, 200)}`}`);
  }
  const measured = facts.spendUsd.agents + facts.spendUsd.tirion;
  lines.push(
    `- Measured spend: $${measured.toFixed(4)} (model $${facts.spendUsd.agents.toFixed(4)}, Tirion $${facts.spendUsd.tirion.toFixed(4)}${facts.spendUsd.unmeasuredTirionCalls > 0 ? `; ${facts.spendUsd.unmeasuredTirionCalls} Tirion call(s) not measured` : ""}).`,
    `- Still reserved for calls that were started and not settled: ${Number.isFinite(facts.reservedUsd) ? `$${facts.reservedUsd.toFixed(4)}` : "unknown (a saved reservation is damaged, so the cap counts it as unbounded)"}.`,
    "",
  );
  const published = facts.bugs.filter((bug) => bug.state === "published");
  lines.push("## Check a pull request locally", "");
  if (published.length === 0) {
    lines.push("No pull request was opened.");
  }
  for (const bug of published) {
    const file = bug.proof?.testFile;
    lines.push(`- ${link(bug.key, bug.url)}: ${inlineCode(`git fetch origin pbm/${bug.key}`, 200)}, then ${inlineCode([...facts.testCommand, ...(file === undefined ? [] : [file])].join(" "), 300)}`);
  }
  lines.push("");
  return lines;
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
