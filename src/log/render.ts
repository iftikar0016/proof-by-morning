// The human log (SPEC 10.1): one line per event, for a person reading `run.log` at 7 in the morning. Pure; never throws.

/**
 * "2 bug(s) left out: a draft pull request from an earlier night is still open". It lives here, not in roles/, because this file is
 * also served to the city page, which can load only itself, city/state.js and types.js: this file must import nothing at run time.
 */
export function leftOutText(count: number): string {
  return `${count} bug(s) left out: a draft pull request from an earlier night is still open`;
}

export interface RenderOptions {
  /** IANA time zone of the time column; the machine's own when absent (tests give one). */
  readonly timeZone?: string;
}

const BUG_WIDTH = 8;
const ROLE_WIDTH = 14;
const MAX_TEXT = 300;

type Data = Readonly<Record<string, unknown>>;

const formatters = new Map<string, Intl.DateTimeFormat>();

function two(n: number): string {
  return String(n).padStart(2, "0");
}

function clockOf(ts: unknown, timeZone: string | undefined): string {
  const date = new Date(typeof ts === "string" || typeof ts === "number" ? ts : Number.NaN);
  if (Number.isNaN(date.getTime())) {
    return "--:--:--";
  }
  if (timeZone === undefined) {
    return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
  }
  try {
    let formatter = formatters.get(timeZone);
    if (formatter === undefined) {
      formatter = new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" });
      formatters.set(timeZone, formatter);
    }
    return formatter.format(date);
  } catch {
    return date.toISOString().slice(11, 19);
  }
}

/** "On watch. Next look for new bugs at 03:40": the line of the city and of `pbm status` for a night that waits for new bugs. */
export function watchLine(nextCheckAt: unknown, timeZone?: string): string {
  return `On watch. Next look for new bugs at ${clockOf(nextCheckAt, timeZone).slice(0, 5)}`;
}

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

const ISO_SHAPE = "dddd-dd-ddTdd:dd:dd";

/** How many characters of an ISO time stamp start at `at` (0 when none does); one linear look, no backtracking. */
function isoLength(text: string, at: number): number {
  if (!isDigit(text[at])) {
    return 0;
  }
  for (let k = 0; k < ISO_SHAPE.length; k += 1) {
    const want = ISO_SHAPE.charAt(k);
    const have = text[at + k];
    if (want === "d" ? !isDigit(have) : have !== want) {
      return 0;
    }
  }
  let end = at + ISO_SHAPE.length;
  if (text[end] === ".") {
    let j = end + 1;
    while (isDigit(text[j])) {
      j += 1;
    }
    end = j > end + 1 ? j : end;
  }
  const sign = text[end];
  if (sign === "Z") {
    end += 1;
  } else if ((sign === "+" || sign === "-") && isDigit(text[end + 1]) && isDigit(text[end + 2]) && text[end + 3] === ":" && isDigit(text[end + 4]) && isDigit(text[end + 5])) {
    end += 6;
  }
  return end - at;
}

/** An ISO time inside a text becomes the time of day, HH:MM:SS. */
function isoToClock(text: string, timeZone: string | undefined): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const length = isoLength(text, i);
    const ms = length === 0 ? Number.NaN : Date.parse(text.slice(i, i + length));
    if (Number.isNaN(ms)) {
      out += text.charAt(i);
      i += 1;
    } else {
      out += clockOf(ms, timeZone);
      i += length;
    }
  }
  return out;
}

/** "03:40" of a time stamp ("--:--" when it is none). */
export function clockHm(ts: unknown, timeZone?: string): string {
  return clockOf(ts, timeZone).slice(0, 5);
}

/** The words of one event without the time, bug and role columns. Never throws. */
export function eventText(event: unknown, options: RenderOptions = {}): string {
  try {
    const e = dataOf(event);
    const d = dataOf(e.data);
    const type = oneLine(typeof e.type === "string" ? e.type : "unknown event");
    const recovered = d.recovered === true && type !== "tirion.finished" ? " (recovered from the ledger)" : "";
    return cut(oneLine(isoToClock(textOf(type, d, options.timeZone) + recovered, options.timeZone)), MAX_TEXT);
  } catch {
    return "an event that could not be shown";
  }
}

/** Control characters (line breaks and escape codes included) become spaces, so one event is one line. */
function oneLine(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    out += code < 32 || (code >= 127 && code < 160) || code === 0x2028 || code === 0x2029 ? " " : text[i];
  }
  return out;
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function str(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function dataOf(value: unknown): Data {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Data) : {};
}

function duration(ms: number): string {
  const total = Math.max(0, ms);
  if (total < 1000) {
    return `${Math.round(total)} ms`;
  }
  const seconds = Math.round(total / 1000);
  if (seconds < 60) {
    return `${seconds} s`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m${two(seconds % 60)}s`;
  }
  return `${Math.floor(minutes / 60)}h${two(minutes % 60)}m`;
}

function dur(value: unknown): string | undefined {
  const ms = num(value);
  return ms === undefined ? undefined : duration(ms);
}

function cost(value: unknown): string | undefined {
  const usd = num(value);
  return usd === undefined ? undefined : `$${usd.toFixed(4)}`;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

const NUMBER_WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

function who(name: string | undefined): string {
  if (name === undefined) {
    return "a service";
  }
  if (name.startsWith("agent:") || name === "agents") {
    return "the model API";
  }
  const known: Record<string, string> = { tirion: "Tirion's model API", github: "GitHub", sonar: "SonarQube", docker: "Docker" };
  return known[name] ?? name;
}

const STATE_TEXT: Readonly<Record<string, string>> = {
  queued: "waiting its turn",
  reproducing: "looking for the bug",
  reproduced: "bug shown by a test",
  fixing: "being fixed",
  checking: "fix being checked",
  rejected: "fix rejected",
  accepted: "proven",
  published: "proven and published",
  publish_skipped_cap: "proven, not published",
  disputed: "fix disputed",
  unreviewed: "fixed, not reviewed",
  not_reproduced: "could not reproduce",
  gave_up: "given up",
  skipped_cap: "skipped, a cap was reached",
  errored: "stopped by an error",
};

/** A bug state in words a person reads; a state this module does not know is shown as it is. */
export function stateWords(state: string | undefined): string {
  return state === undefined ? "?" : (STATE_TEXT[state] ?? state);
}

function join(parts: readonly (string | undefined)[], separator: string): string {
  return parts.filter((part): part is string => part !== undefined && part !== "").join(separator);
}

function paren(text: string): string {
  return text === "" ? "" : ` (${text})`;
}

/** key=value of the plain fields: what is said about an event this module has no words for. */
function generic(data: Data): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    const text = str(value);
    if (text !== undefined) {
      parts.push(`${key}=${text}`);
    }
  }
  return cut(parts.join(" "), 200);
}

function stepText(d: Data): string {
  const step = str(d.step) ?? "step";
  if (d.failed === true) {
    return `${step} FAILED${paren(join([str(d.kind)], ""))}: ${str(d.error) ?? "no reason given"}`;
  }
  if (d.capped === true) {
    return `${step} skipped: a cap was reached`;
  }
  if (d.memo === true) {
    return `${step} already done before (memo)`;
  }
  if (step === "reproduce" && d.reproduced === true) {
    return "tests fail as the report says: bug reproduced";
  }
  if (step === "reproduce" && d.reproduced === false) {
    return "could not reproduce the bug";
  }
  const files = num(d.files);
  if (step === "fix" && files !== undefined) {
    return `fix ready: ${plural(files, "file", "files")} changed`;
  }
  if (step === "skeptic" && num(d.rulesPassed) !== undefined) {
    return `skeptic finished: ${plural(num(d.rulesPassed) ?? 0, "check", "checks")} passed`;
  }
  if (step === "verdict" && typeof d.accepted === "boolean") {
    return `verdict: ${d.accepted ? "accepted" : "not accepted"}`;
  }
  const state = str(d.state);
  return state === undefined ? `${step} finished` : `${step} finished: ${stateWords(state)}`;
}

function proofText(d: Data): string {
  const rules = Array.isArray(d.rules) ? d.rules.map(dataOf) : [];
  if (d.accepted === true) {
    const n = rules.length;
    return n === 0 ? "PROVEN" : `PROVEN: all ${n < NUMBER_WORDS.length ? (NUMBER_WORDS[n] ?? String(n)) : String(n)} checks passed`;
  }
  const failed = rules.find((rule) => rule.pass !== true);
  const at = failed === undefined ? undefined : str(failed.id);
  return `REJECTED${at === undefined ? "" : ` at ${at}`}: ${str(d.reason) ?? (failed === undefined ? "no reason given" : (str(failed.detail) ?? "a check failed"))}`;
}

function tirionFinished(d: Data): string {
  const status = str(d.status);
  const spent = cost(d.costUsd);
  const took = dur(d.durationMs);
  const exit = num(d.exitCode);
  if (status === undefined || status === "ok") {
    const detail = join([spent, took === undefined && exit !== undefined ? `exit ${exit}` : undefined], ", ");
    return `Tirion finished${took === undefined ? "" : ` in ${took}`}${paren(detail)}`;
  }
  return `Tirion ended: ${status}${paren(join([exit === undefined ? undefined : `exit ${exit}`, spent], ", "))}${str(d.reason) === undefined ? "" : `: ${str(d.reason)}`}`;
}

/** ", N put last (2 feature, 1 spam)" for the reports the triage agent called something other than a bug. */
function putLastText(value: unknown): string {
  const data = dataOf(value);
  const reports = num(data.reports);
  if (reports === undefined || reports <= 0) {
    return "";
  }
  const kinds = dataOf(data.kinds);
  const parts = Object.keys(kinds)
    .sort((a, b) => a.localeCompare(b, "en"))
    .map((kind) => `${num(kinds[kind]) ?? 0} ${kind}`);
  return `, ${plural(reports, "report", "reports")} put last${parts.length === 0 ? "" : ` (${parts.join(", ")})`}`;
}

function textOf(type: string, d: Data, timeZone?: string): string {
  switch (type) {
    case "night.started": {
      const caps = dataOf(d.caps);
      const warnings = Array.isArray(d.warnings) ? d.warnings.length : 0;
      return `night started${d.fake === true ? " (FAKE RUN: stand-ins, not the real services)" : ` (${str(d.mode) ?? "real"} run)`}, deadline ${str(d.deadlineAt) ?? "unknown"}, at most ${str(caps.maxBugs) ?? "?"} bugs${warnings > 0 ? `, ${plural(warnings, "warning", "warnings")}` : ""}`;
    }
    case "night.resumed": {
      const done = num(d.bugsDone) ?? 0;
      return `night resumed after ${dur(d.gapMs) ?? "an unknown time"} in the dark; ${plural(done, "bug", "bugs")} already finished${str(d.currentBug) === undefined ? "" : `, ${str(d.currentBug)} was in progress`}`;
    }
    case "night.interrupted":
      return `night interrupted by ${str(d.signal) ?? "a signal"}${str(d.phase) === undefined ? "" : ` during ${str(d.phase)}`}; run pbm again to finish it`;
    case "night.finished": {
      const counts = Object.entries(dataOf(d.counts)).filter(([, n]) => typeof n === "number" && n > 0).map(([state, n]) => `${String(n)} ${stateWords(state)}`);
      return `night finished${d.durationMs === undefined ? "" : ` after ${dur(d.durationMs) ?? "?"}`}: ${plural(num(d.prs) ?? 0, "PR", "PRs")}, ${plural(num(d.tirionCalls) ?? 0, "Tirion call", "Tirion calls")}${counts.length === 0 ? "" : `; ${counts.join(", ")}`}`;
    }
    case "heartbeat": {
      const waiting = dataOf(d.waiting);
      const waits = str(waiting.reason);
      return join(["still running", str(d.currentBug) === undefined ? undefined : `on ${str(d.currentBug)}`, str(d.step) === undefined ? undefined : `at ${str(d.step)}`, waits === undefined ? undefined : `waiting: ${waits}${str(waiting.since) === undefined ? "" : ` since ${str(waiting.since)}`}`], ", ");
    }
    case "orphan.killed":
      return `stopped a leftover process ${str(d.pid) ?? "?"} of an earlier run (${str(d.signal) ?? "signal"})`;
    case "orphan.unchecked":
      return `could not check for leftover processes, nothing was stopped: ${str(d.reason) ?? "no reason given"}`;
    case "orphan.containers": {
      const removed = Array.isArray(d.removed) ? d.removed.length : (num(d.removed) ?? 0);
      return `removed ${plural(removed, "leftover container", "leftover containers")}${str(d.note) === undefined ? "" : `: ${str(d.note)}`}`;
    }
    case "config.changed":
      return `config changed${generic(d) === "" ? "" : `: ${generic(d)}`}`;
    case "cap.hit":
      return `cap reached: ${str(d.cap) ?? "?"}${str(d.detail ?? d.reason) === undefined ? "" : `: ${str(d.detail ?? d.reason)}`}`;
    case "triage.finished":
      return `triage ranked ${plural(Array.isArray(d.bugs) ? d.bugs.length : 0, "bug", "bugs")}${putLastText(d.putLast)}${Array.isArray(d.leftOut) && d.leftOut.length > 0 ? `; ${leftOutText(d.leftOut.length)}` : ""}`;
    case "triage.added":
      return `triage added ${plural(Array.isArray(d.bugs) ? d.bugs.length : 0, "new bug", "new bugs")} while on watch`;
    case "watch.waiting":
      return `${watchLine(d.nextCheckAt, timeZone)} (look ${str(d.round) ?? "?"})`;
    case "secondpass.started":
      return `second pass: ${plural(Array.isArray(d.keys) ? d.keys.length : 0, "bug", "bugs")}`;
    case "secondpass.bug":
      return `second pass started (was: ${stateWords(str(d.was))})`;
    case "secondpass.finished": {
      const counts = Object.entries(dataOf(d.counts)).filter(([, n]) => typeof n === "number" && n > 0).map(([state, n]) => `${String(n)} ${stateWords(state)}`);
      return `second pass finished${counts.length === 0 ? "" : `: ${counts.join(", ")}`}`;
    }
    case "triage.fallback":
      return `triage used the plain ranking: ${str(d.reason) ?? "no reason given"}`;
    case "bug.state":
      return `${stateWords(str(d.from))} -> ${stateWords(str(d.to))}${str(d.reason) === undefined ? "" : `: ${str(d.reason)}`}`;
    case "bug.restarted":
      return `started over from the beginning: ${str(d.reason) ?? "no reason given"}`;
    case "step.started":
      return `${str(d.step) ?? "step"} started`;
    case "step.finished":
      return stepText(d);
    case "tirion.started":
      return "Tirion started";
    case "tirion.finished":
      return tirionFinished(d) + (d.recovered === true ? " (found after a restart)" : "");
    case "agent.call": {
      const agent = str(d.agent) ?? "model agent";
      if (d.memo === true) {
        return `${agent} answered from its memo`;
      }
      const detail = join([plural(num(d.requests) ?? 0, "request", "requests"), num(d.waitedMs) ? `waited ${dur(d.waitedMs) ?? ""}` : undefined, cost(d.costUsd), d.usable === false ? "no usable answer" : undefined, str(d.endedBy) === undefined ? undefined : `ended by ${str(d.endedBy)}`], ", ");
      return `${agent} answered${paren(detail)}`;
    }
    case "agent.unusable":
      return `${str(d.agent) ?? "model agent"} gave no usable answer: ${str(d.reason) ?? "?"}${num(d.tries) === undefined ? "" : ` after ${plural(num(d.tries) ?? 0, "try", "tries")}`}`;
    case "provider.waiting": {
      const status = str(d.status);
      return `waiting for ${who(str(d.who))}${status === undefined ? "" : ` (${status})`}${dur(d.waitedMs) === undefined ? "" : `, ${dur(d.waitedMs)} so far`}${dur(d.delayMs) === undefined ? "" : `, next try in ${dur(d.delayMs)}`}`;
    }
    case "night.paused":
      return `night paused, waiting for the services to come back: ${str(d.reason) ?? "no reason given"}`;
    case "night.unpaused":
      return `night goes on after a pause of ${dur(d.pausedMs) ?? "?"}${num(d.checks) ? `, ${plural(num(d.checks) ?? 0, "check", "checks")}` : ""}`;
    case "night.stopped":
      return `night STOPPED: ${str(d.reason) ?? "no reason given"}`;
    case "sonar.baseline":
      return `SonarQube baseline taken: ${plural(num(d.issues) ?? 0, "issue", "issues")} at the base commit${d.seconds === undefined ? "" : `, ${str(d.seconds) ?? "?"} s`}`;
    case "sonar.disagreed":
      return `SonarQube disagrees about PR #${str(d.pr) ?? "?"}: ${str(d.detail) ?? "no detail"}`;
    case "review.result":
      return d.vetoed === true ? "reviewer VETOED the fix: it is disputed" : "reviewer found nothing against the fix";
    case "review.unusable":
      return `no usable review: ${str(d.reason) ?? "?"}`;
    case "proof.result":
      return proofText(d);
    case "pr.opened":
      return `draft PR #${str(d.number) ?? "?"} opened${str(d.url) === undefined ? "" : `: ${str(d.url)}`}${d.existed === true ? " (it was there already)" : ""}`;
    case "pr.label_failed":
      return `could not label PR #${str(d.number) ?? "?"}: ${str(d.reason) ?? "no reason given"}`;
    case "question.drafted":
      return `question for the maintainer drafted: ${str(d.path) ?? "?"}`;
    default:
      return `${type}${generic(d) === "" ? "" : ` ${generic(d)}`}`;
  }
}

function roleOf(type: string, d: Data): string {
  if (type.startsWith("step.")) {
    return str(d.step) ?? "step";
  }
  if (type.startsWith("tirion.")) {
    return str(d.role) ?? "tirion";
  }
  if (type === "agent.call" || type === "agent.unusable") {
    return str(d.agent) ?? "agent";
  }
  if (type === "proof.result") {
    return "skeptic";
  }
  if (type.startsWith("review.")) {
    return "reviewer";
  }
  if (type === "pr.opened" || type === "pr.label_failed") {
    return "publish";
  }
  if (type.startsWith("bug.")) {
    return "bug";
  }
  if (type.startsWith("triage.")) {
    return "triage";
  }
  if (type.startsWith("secondpass.")) {
    return "second pass";
  }
  if (type === "watch.waiting") {
    return "watch";
  }
  return "night";
}

/** One line, no line break in it, for any value: an event nobody understands is still shown. */
export function renderEvent(event: unknown, options: RenderOptions = {}): string {
  try {
    const e = dataOf(event);
    const type = typeof e.type === "string" ? e.type : "unknown event";
    const d = dataOf(e.data);
    const attempt = num(e.attempt);
    const bug = oneLine(str(e.bugKey) ?? "-");
    const role = oneLine(`${roleOf(type, d)}${attempt === undefined || attempt === 0 ? "" : ` a${attempt}`}`);
    const text = eventText(event, options);
    return `${clockOf(e.ts, options.timeZone)}  ${bug.padEnd(BUG_WIDTH)}  ${role.padEnd(ROLE_WIDTH)}  ${text}`.trimEnd();
  } catch {
    return "--:--:--  -         night         an event that could not be shown";
  }
}
