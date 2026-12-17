import { existsSync, readFileSync } from "node:fs";
import type { PbmConfig } from "../config/schema.js";
import type { BugState, Ledger } from "../types.js";

export const WATCH_INTERVAL_MS = 10_000;
export const WATCH_LOG_LINES = 5;
const TITLE_LENGTH = 50;
const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const MS_PER_HOUR = 3_600_000;

/** Each state of a bug in plain words (SPEC 5.1). */
export const STATE_WORDS: Readonly<Record<BugState, string>> = {
  queued: "waiting for its turn",
  reproducing: "a test that shows the bug is being written",
  reproduced: "the bug is shown by a failing test; the fix comes next",
  not_reproduced: "could not be reproduced; a question for the reporter is in the report",
  fixing: "a fix is being written",
  checking: "the fix is being checked",
  rejected: "a fix was rejected; another try is coming",
  accepted: "the fix is proven; the draft PR is not opened yet",
  published: "the fix is proven and a draft PR is open",
  publish_skipped_cap: "the fix is proven but no draft PR was opened",
  disputed: "the checks and the reviewer disagree; no PR",
  unreviewed: "no usable review could be had; not published",
  gave_up: "gave up: no proven fix",
  skipped_cap: "not started: a limit of the night was reached",
  errored: "stopped by an error",
};

const PHASE_WORDS: Readonly<Record<Ledger["phase"], string>> = {
  triage: "reading and ranking the bug reports",
  bugs: "working through the bugs",
  report: "writing the morning report",
  done: "the night is over",
};

/** The last `count` lines of a text file, or none if it is not there. */
export function lastLines(file: string, count: number): string[] {
  if (!existsSync(file)) {
    return [];
  }
  const lines = readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
  return lines.slice(-count);
}

function duration(ms: number): string {
  const minutes = Math.floor(ms / MS_PER_MINUTE);
  return `${Math.floor(minutes / MINUTES_PER_HOUR)} h ${minutes % MINUTES_PER_HOUR} min`;
}

/** Time until the night stops starting bugs: the sooner of its deadline and `night.maxHours` from its start. */
function timeLeft(ledger: Ledger, config: Pick<PbmConfig, "night">, nowMs: number): string {
  if (ledger.phase === "done" || ledger.stop !== undefined) {
    return "none: the night is over";
  }
  const limit = Math.min(Date.parse(ledger.deadlineAt), Date.parse(ledger.startedAt) + config.night.maxHours * MS_PER_HOUR);
  if (!Number.isFinite(limit)) {
    return "unknown";
  }
  return limit > nowMs ? duration(limit - nowMs) : "none: no new bug starts any more";
}

/** Nights that were killed and went on: each process that has no recorded end, which a resume closes with that reason. */
export function killsSurvived(ledger: Ledger): number {
  return ledger.processes.filter((process) => process.endReason?.startsWith("no end was recorded") === true).length;
}

/** One screen of the night (`pbm status --watch`): everything comes from the ledger and the last lines of run.log. */
export function screenLines(ledger: Ledger, config: Pick<PbmConfig, "night" | "spend">, nowMs: number, log: readonly string[]): string[] {
  const spent = ledger.counters.spendUsd.agents + ledger.counters.spendUsd.tirion;
  const lines = [
    `night ${ledger.nightId}${ledger.mode === "fake" ? " (FAKE RUN: Tirion, the model, GitHub and SonarQube are stand-ins)" : ""}`,
    `phase: ${PHASE_WORDS[ledger.phase]}`,
    ...(ledger.stop === undefined ? [] : [`stopped: ${ledger.stop.reason}`]),
    `time left: ${timeLeft(ledger, config, nowMs)}`,
    `spend: $${spent.toFixed(2)} of $${config.spend.maxUsdPerNight} (${ledger.counters.tirionCalls} Tirion call(s), ${ledger.counters.agentCalls} model call(s))`,
    `kills survived: ${killsSurvived(ledger)}`,
    "",
    ledger.backlog.length === 0 ? "bugs: none yet" : "bugs:",
  ];
  for (const bug of ledger.backlog) {
    const entry = ledger.bugs[bug.key];
    const state = entry === undefined ? "waiting for its turn" : STATE_WORDS[entry.state];
    const pr = entry?.pr === undefined ? "" : `, PR #${entry.pr.number} ${entry.pr.url}`;
    const reason = entry?.reason === undefined ? "" : ` (${entry.reason})`;
    lines.push(`  ${bug.key}  ${bug.title.text.slice(0, TITLE_LENGTH)}: ${state}${pr}${reason}`);
  }
  lines.push("", `last ${WATCH_LOG_LINES} log lines:`);
  if (log.length === 0) {
    lines.push("  (nothing yet)");
  }
  for (const line of log) {
    lines.push(`  ${line}`);
  }
  return lines;
}
