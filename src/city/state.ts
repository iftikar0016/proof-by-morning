// The city screen's rules (SPEC 10.3), pure: a reducer over the events and a view at a given moment. The browser loads this same file
// from the build, so nothing here may touch node. Titles and reasons come from outside: they stay plain strings and are never markup.
import { clockHm, eventText, stateWords, watchLine } from "../log/render.js";
import type { PbmEvent } from "../types.js";
import { EVENT_TYPES, TERMINAL_STATES } from "../types.js";

/** Two heartbeats (15 s each) without any event, SPEC 10.3. */
export const BLACKOUT_AFTER_MS = 30_000;
export const LOG_LINES = 5;

export type Colour = "dark" | "red" | "green" | "amber" | "grey";
export type Ended = "finished" | "stopped" | "interrupted";

export interface CityBug {
  readonly key: string;
  readonly rank: number;
  readonly title: string;
}

export interface CityPr {
  readonly bugKey: string | undefined;
  readonly number: string;
  /** Only an http(s) address; anything else is empty. */
  readonly url: string;
}

export interface CityState {
  readonly nightId: string | undefined;
  readonly fake: boolean;
  /** In rank order. */
  readonly bugs: readonly CityBug[];
  /** Latest `bug.state.to` per bug. */
  readonly states: Readonly<Record<string, string>>;
  /** Steps and Tirion calls started and not finished, per bug. */
  readonly busy: Readonly<Record<string, number>>;
  readonly currentBug: string | undefined;
  readonly step: string | undefined;
  readonly worker: string | undefined;
  /** What happens now in plain words, for the strip at the foot of the screen. */
  readonly doing: string | undefined;
  readonly startedMs: number | undefined;
  readonly deadlineMs: number | undefined;
  readonly lastEventMs: number | undefined;
  readonly lastPid: number | undefined;
  readonly ended: Ended | undefined;
  readonly paused: { readonly reason: string; readonly sinceMs: number } | undefined;
  readonly waiting: { readonly who: string; readonly sinceMs: number } | undefined;
  readonly prs: readonly CityPr[];
  readonly tirionCalls: number;
  readonly spendUsd: number;
  readonly killsSurvived: number;
  readonly resumed: { readonly gapMs: number; readonly bugsDone: number; readonly memoSteps: number } | undefined;
  readonly log: readonly string[];
}

export const initialCityState: CityState = {
  nightId: undefined,
  fake: false,
  bugs: [],
  states: {},
  busy: {},
  currentBug: undefined,
  step: undefined,
  worker: undefined,
  doing: undefined,
  startedMs: undefined,
  deadlineMs: undefined,
  lastEventMs: undefined,
  lastPid: undefined,
  ended: undefined,
  paused: undefined,
  waiting: undefined,
  prs: [],
  tirionCalls: 0,
  spendUsd: 0,
  killsSurvived: 0,
  resumed: undefined,
  log: [],
};

type Data = Readonly<Record<string, unknown>>;

const KNOWN = new Set<string>(EVENT_TYPES);

const TERMINAL = new Set<string>(TERMINAL_STATES);

const LOOKS: Readonly<Record<string, { readonly colour: Colour; readonly marker: string }>> = {
  queued: { colour: "dark", marker: "" },
  reproducing: { colour: "dark", marker: "" },
  skipped_cap: { colour: "dark", marker: "zz" },
  reproduced: { colour: "red", marker: "" },
  fixing: { colour: "red", marker: "" },
  checking: { colour: "red", marker: "" },
  rejected: { colour: "red", marker: "x" },
  accepted: { colour: "green", marker: "✓" },
  published: { colour: "green", marker: "PR" },
  publish_skipped_cap: { colour: "green", marker: "✓" },
  disputed: { colour: "amber", marker: "!" },
  unreviewed: { colour: "amber", marker: "?" },
  not_reproduced: { colour: "grey", marker: "–" },
  gave_up: { colour: "grey", marker: "–" },
  errored: { colour: "grey", marker: "–" },
};

/** Events that tell a person something; the rest (heartbeats, steps, state changes) are only in run.log. */
const TELLING = new Set<string>([
  "night.started", "night.resumed", "night.interrupted", "night.finished", "night.stopped", "night.paused", "night.unpaused",
  "proof.result", "review.result", "review.unusable", "pr.opened", "pr.label_failed", "question.drafted", "cap.hit", "watch.waiting",
  "triage.finished", "triage.added", "bug.restarted", "sonar.disagreed",
]);

/** "03:40  gh-12  PROVEN: all six checks passed", or nothing when the event tells a person nothing. */
export function cityLine(event: PbmEvent): string | undefined {
  const d = dataOf(event.data);
  const told = TELLING.has(event.type) || (event.type === "step.finished" && (d.failed === true || (d.step === "reproduce" && typeof d.reproduced === "boolean")));
  if (!told) {
    return undefined;
  }
  const bug = event.bugKey === undefined ? "" : plain(event.bugKey, 40);
  return `${clockHm(event.ts)}  ${bug === "" ? "" : `${bug}  `}${eventText(event)}`;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** The mark on the page for a night: stand-ins and replays are said for as long as they are shown ("" for a real night, live). */
export function modeLabel(fake: boolean, startedMs: number | undefined, replaySpeed: number | null): string {
  if (replaySpeed === null) {
    return fake ? "Stand-ins, not the real services" : "";
  }
  if (fake) {
    return "REPLAY of a made-up night";
  }
  const speed = replaySpeed === 1 ? "at the speed it happened" : `${String(replaySpeed)} times as fast`;
  if (startedMs === undefined) {
    return `REPLAY of a recorded night, ${speed}`;
  }
  const day = new Date(startedMs);
  return `REPLAY of the night of ${day.getDate()} ${MONTHS[day.getMonth()] ?? ""} ${day.getFullYear()}, ${speed}`;
}

/** "03:40": the local time of day. */
export function timeOfDay(ms: number): string {
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** "3 proven · 1 in doubt · 2 open": zero counts are left out, except proven. */
export function countsLine(counts: { readonly proven: number; readonly inDoubt: number; readonly open: number; readonly notFixed: number; readonly notReached?: number }): string {
  const parts = [`${counts.proven} proven`];
  for (const [n, words] of [[counts.inDoubt, "in doubt"], [counts.open, "open"], [counts.notReached ?? 0, "not reached"], [counts.notFixed, "not fixed"]] as const) {
    if (n > 0) {
      parts.push(`${n} ${words}`);
    }
  }
  return parts.join(" · ");
}

const STEP_WORDS: Readonly<Record<string, string>> = {
  reproduce: "writing a test that shows the bug",
  fix: "fixing the bug",
  skeptic: "checking the fix against the rules",
  verdict: "deciding whether the fix is proven",
  publish: "opening a draft PR",
  question: "drafting a question for the maintainer",
  dispute: "recording a dispute",
  unreviewed: "recording a fix with no review",
  giveup: "giving up on the bug",
};

export function looksOf(state: string | undefined): { readonly colour: Colour; readonly marker: string } {
  return (state === undefined ? undefined : LOOKS[state]) ?? { colour: "dark", marker: state === undefined ? "" : "?" };
}

function dataOf(value: unknown): Data {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Data) : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Plain one-line text: control characters become spaces, then cut. */
export function plain(value: unknown, max: number): string {
  const source = text(value) ?? "";
  let out = "";
  for (let i = 0; i < source.length && out.length < max; i += 1) {
    const code = source.charCodeAt(i);
    out += code < 32 || (code >= 127 && code < 160) || code === 0x2028 || code === 0x2029 ? " " : source.charAt(i);
  }
  return out.trim();
}

function safeUrl(value: unknown): string {
  const url = plain(value, 300);
  return url.startsWith("https://") || url.startsWith("http://") ? url : "";
}

function timeOf(value: unknown): number | undefined {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? undefined : ms;
}

const ROLE_DOING: Readonly<Record<string, string>> = {
  reproducer: "writing a test that shows the bug in",
  fixer: "writing a fix for",
  reviewer: "reviewing the fix for",
};

function tirionDoing(role: string, bug: string | undefined): string {
  return `Tirion is ${ROLE_DOING[role] ?? "working on"} ${bug ?? "the bug"}`;
}

function stepDoing(step: string, bug: string | undefined): string {
  const words = STEP_WORDS[step];
  return words === undefined ? `Working on ${bug ?? "the night"}` : `Working on ${bug ?? "the night"}: ${words}`;
}

export function whoWords(name: string): string {
  if (name.startsWith("agent:")) {
    return "the model API";
  }
  const known: Readonly<Record<string, string>> = { tirion: "Tirion's model API", github: "GitHub", sonar: "SonarQube", docker: "Docker" };
  return known[name] ?? name;
}

function bump(busy: Readonly<Record<string, number>>, key: string | undefined, by: number): Readonly<Record<string, number>> {
  if (key === undefined) {
    return busy;
  }
  return { ...busy, [key]: Math.max(0, (busy[key] ?? 0) + by) };
}

function withBugs(state: CityState, listed: unknown): CityState {
  const bugs: CityBug[] = [];
  if (Array.isArray(listed)) {
    for (const item of listed) {
      const bug = dataOf(item);
      const key = plain(bug.key, 40);
      if (key !== "" && !bugs.some((known) => known.key === key)) {
        bugs.push({ key, rank: num(bug.rank) ?? bugs.length + 1, title: plain(bug.title, 120) });
      }
    }
  }
  bugs.sort((a, b) => a.rank - b.rank);
  return { ...state, bugs };
}

/** The bugs a check on watch added: they join the buildings already there, at their ranks. */
function addBugs(state: CityState, listed: unknown): CityState {
  const merged = withBugs({ ...state, bugs: [] }, listed).bugs;
  const fresh = merged.filter((bug) => !state.bugs.some((known) => known.key === bug.key));
  return { ...state, bugs: [...state.bugs, ...fresh].sort((a, b) => a.rank - b.rank) };
}

function withKnownBug(state: CityState, key: string): CityState {
  if (state.bugs.some((bug) => bug.key === key)) {
    return state;
  }
  return { ...state, bugs: [...state.bugs, { key, rank: (state.bugs.at(-1)?.rank ?? 0) + 1, title: "" }] };
}

function apply(state: CityState, event: PbmEvent, eventMs: number | undefined): CityState {
  const d = dataOf(event.data);
  const key = event.bugKey === undefined ? undefined : plain(event.bugKey, 40);
  let next = state;
  switch (event.type) {
    case "night.started":
      next = { ...initialCityState, nightId: plain(event.nightId, 40), fake: d.fake === true || d.mode === "fake", startedMs: eventMs, deadlineMs: timeOf(d.deadlineAt), log: state.log };
      break;
    case "night.resumed": {
      const current = text(d.currentBug);
      next = {
        ...state,
        killsSurvived: state.killsSurvived + (state.ended === undefined ? 1 : 0),
        ended: undefined,
        busy: {},
        paused: undefined,
        waiting: undefined,
        step: undefined,
        worker: undefined,
        doing: undefined,
        currentBug: current === undefined ? undefined : plain(current, 40),
        resumed: { gapMs: num(d.gapMs) ?? 0, bugsDone: num(d.bugsDone) ?? 0, memoSteps: 0 },
      };
      break;
    }
    case "night.finished":
      next = { ...state, ended: "finished", busy: {}, paused: undefined, waiting: undefined, currentBug: undefined, step: undefined, worker: undefined, doing: undefined };
      break;
    case "night.stopped":
      next = { ...state, ended: "stopped", busy: {}, paused: undefined, waiting: undefined, worker: undefined, doing: undefined };
      break;
    case "night.interrupted":
      next = { ...state, ended: "interrupted", busy: {}, paused: undefined, waiting: undefined, worker: undefined, doing: undefined };
      break;
    case "night.paused":
      next = { ...state, paused: { reason: plain(d.reason, 120) || "the services", sinceMs: timeOf(d.since) ?? eventMs ?? 0 } };
      break;
    case "night.unpaused":
      next = { ...state, paused: undefined, waiting: undefined };
      break;
    case "heartbeat": {
      const waiting = dataOf(d.waiting);
      const reason = text(waiting.reason);
      const bug = text(d.currentBug);
      next = {
        ...state,
        currentBug: bug === undefined ? state.currentBug : plain(bug, 40),
        step: text(d.step) === undefined ? state.step : plain(d.step, 40),
        waiting: reason === undefined ? undefined : { who: plain(reason, 120), sinceMs: timeOf(waiting.since) ?? eventMs ?? 0 },
      };
      break;
    }
    case "provider.waiting": {
      const waited = num(d.waitedMs) ?? 0;
      next = { ...state, waiting: { who: whoWords(plain(d.who, 60)), sinceMs: (eventMs ?? 0) - waited } };
      break;
    }
    case "triage.finished":
      next = withBugs(state, d.bugs);
      break;
    case "triage.added":
      next = addBugs(state, d.bugs);
      break;
    case "watch.waiting": {
      const at = timeOf(d.nextCheckAt);
      next = at === undefined ? state : { ...state, currentBug: undefined, step: undefined, worker: undefined, doing: watchLine(d.nextCheckAt) };
      break;
    }
    case "bug.state": {
      if (key === undefined) {
        break;
      }
      const to = plain(d.to, 40);
      const done = TERMINAL.has(to);
      next = withKnownBug({ ...state, states: { ...state.states, [key]: to } }, key);
      if (done) {
        next = { ...next, busy: { ...next.busy, [key]: 0 }, ...(state.currentBug === key ? { currentBug: undefined, step: undefined, worker: undefined, doing: undefined } : {}) };
      } else {
        next = { ...next, currentBug: key };
      }
      break;
    }
    case "step.started":
      next = { ...state, busy: bump(state.busy, key, 1), currentBug: key ?? state.currentBug, step: plain(d.step, 40), worker: STEP_WORDS[plain(d.step, 40)] ?? plain(d.step, 40), doing: stepDoing(plain(d.step, 40), key ?? state.currentBug) };
      break;
    case "tirion.started":
      next = { ...state, busy: bump(state.busy, key, 1), currentBug: key ?? state.currentBug, worker: `Tirion, the coding agent (${plain(d.role, 40) || "working"})`, doing: tirionDoing(plain(d.role, 40), key ?? state.currentBug) };
      break;
    case "step.finished":
      next = {
        ...state,
        busy: bump(state.busy, key, -1),
        worker: undefined,
        doing: undefined,
        resumed: state.resumed !== undefined && d.memo === true ? { ...state.resumed, memoSteps: state.resumed.memoSteps + 1 } : state.resumed,
      };
      break;
    case "tirion.finished":
      next = { ...state, busy: bump(state.busy, key, -1), worker: undefined, doing: undefined, tirionCalls: state.tirionCalls + 1, spendUsd: state.spendUsd + (num(d.costUsd) ?? 0) };
      break;
    case "agent.call":
      next = { ...state, spendUsd: state.spendUsd + (num(d.costUsd) ?? 0) };
      break;
    case "pr.opened": {
      const number = plain(d.number, 12);
      if (state.prs.some((pr) => pr.number === number)) {
        break;
      }
      next = { ...state, prs: [...state.prs, { bugKey: key, number, url: safeUrl(d.url) }] };
      break;
    }
    default:
      break;
  }
  // Waiting lasts until an event that is not about waiting (a heartbeat says for itself).
  if (event.type !== "heartbeat" && event.type !== "provider.waiting" && event.type !== "night.paused" && next.waiting !== undefined) {
    next = { ...next, waiting: undefined };
  }
  return next;
}

/** An event of a type it knows changes the state; anything else changes nothing (the same object comes back). */
export function reduce(state: CityState, event: PbmEvent): CityState {
  if (typeof event !== "object" || event === null || typeof event.type !== "string" || !KNOWN.has(event.type)) {
    return state;
  }
  const eventMs = timeOf(event.ts);
  const next = apply(state, event, eventMs);
  const line = cityLine(event);
  return {
    ...next,
    lastEventMs: eventMs ?? state.lastEventMs,
    lastPid: num(event.pid) ?? state.lastPid,
    log: line === undefined ? state.log : [...state.log, line].slice(-LOG_LINES),
  };
}

export type Status = "idle" | "live" | "waiting" | "blackout" | "over";

export interface WindowView {
  readonly key: string;
  readonly rank: number;
  readonly title: string;
  readonly state: string;
  /** The state in words a person reads. */
  readonly stateText: string;
  /** "black" in a blackout. */
  readonly colour: Colour | "black";
  readonly marker: string;
  /** Work goes on in this window now. */
  readonly working: boolean;
}

export interface CityView {
  readonly status: Status;
  readonly over: Ended | undefined;
  readonly dim: boolean;
  readonly headline: string;
  readonly nightId: string | undefined;
  readonly fake: boolean;
  readonly windows: readonly WindowView[];
  readonly currentBug: string | undefined;
  readonly step: string | undefined;
  readonly worker: string | undefined;
  readonly waiting: { readonly who: string; readonly waitedMs: number } | undefined;
  readonly prs: readonly CityPr[];
  readonly totals: { readonly bugs: number } & Readonly<Record<Colour, number>>;
  readonly spendUsd: number;
  readonly tirionCalls: number;
  readonly killsSurvived: number;
  readonly resumed: CityState["resumed"];
  readonly log: readonly string[];
  /** The time of the night's clock: now, or the last event once the night is over. */
  readonly clockMs: number;
  readonly startedMs: number | undefined;
  readonly deadlineMs: number | undefined;
  /** How long nothing was heard (0 when not in a blackout). */
  readonly blackoutMs: number;
  readonly doing: string;
  readonly waitingText: string | undefined;
  /** The calm line of a finished night; empty while it runs. */
  readonly resultLine: string;
  readonly counts: { readonly proven: number; readonly inDoubt: number; readonly open: number; readonly notFixed: number; readonly notReached: number };
  readonly countsText: string;
}

export function durationWords(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) {
    return `${seconds} s`;
  }
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min ${seconds % 60} s` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** The replayed clock: the time of the last event plus the real time since it arrived, times the speed. */
export function replayNow(lastEventMs: number, arrivedAtMs: number, realNowMs: number, speed: number): number {
  return lastEventMs + Math.max(0, realNowMs - arrivedAtMs) * speed;
}

/** What the city shows at `nowMs`. `pidAlive` is whether the process of the latest event lives (undefined: not known). */
export function view(state: CityState, nowMs: number, pidAlive: boolean | undefined): CityView {
  let status: Status = "live";
  let silence = 0;
  if (state.lastEventMs === undefined) {
    status = "idle";
  } else {
    silence = Math.max(0, nowMs - state.lastEventMs);
    if (state.ended !== undefined) {
      status = "over";
    } else if (pidAlive === false || silence >= BLACKOUT_AFTER_MS) {
      status = "blackout";
    } else if (state.paused !== undefined || state.waiting !== undefined) {
      status = "waiting";
    }
  }
  const pause = state.paused ?? state.waiting;
  const waiting = status === "waiting" && pause !== undefined ? { who: "reason" in pause ? pause.reason : pause.who, waitedMs: Math.max(0, nowMs - pause.sinceMs) } : undefined;
  const totals = { bugs: state.bugs.length, dark: 0, red: 0, green: 0, amber: 0, grey: 0 };
  const windows = state.bugs.map((bug): WindowView => {
    const current = state.states[bug.key] ?? "queued";
    const look = looksOf(current);
    totals[look.colour] += 1;
    return {
      key: bug.key,
      rank: bug.rank,
      title: bug.title,
      state: current,
      stateText: status === "over" && !TERMINAL.has(current) ? "not reached" : stateWords(current),
      colour: status === "blackout" ? "black" : look.colour,
      marker: look.marker,
      working: (status === "live" || status === "waiting") && (state.busy[bug.key] ?? 0) > 0,
    };
  });
  let headline: string;
  if (status === "idle") {
    headline = "waiting for the night to start";
  } else if (status === "over") {
    headline = `night over (${state.ended ?? "finished"})`;
  } else if (status === "blackout") {
    headline = pidAlive === false ? "blackout: the process that ran the night is gone" : `blackout: no sign of the night for ${durationWords(silence)}`;
  } else if (waiting !== undefined) {
    headline = `waiting for ${state.paused === undefined ? whoWords(waiting.who) : waiting.who}, ${durationWords(waiting.waitedMs)} so far`;
  } else {
    headline = state.currentBug === undefined ? "the night is running" : `working on ${state.currentBug}${state.worker === undefined ? "" : `: ${state.worker}`}`;
  }
  const proven = totals.green;
  const unfinished = totals.dark + totals.red;
  const counts = { proven, inDoubt: totals.amber, open: status === "over" ? 0 : unfinished, notFixed: totals.grey, notReached: status === "over" ? unfinished : 0 };
  let resultLine = "";
  if (status === "over") {
    const of = `${proven} of ${totals.bugs} ${totals.bugs === 1 ? "bug" : "bugs"} proven`;
    resultLine = state.ended === "finished" ? `${of} by morning` : state.ended === "stopped" ? `The night was stopped: ${of}` : `The night was interrupted: ${of} so far`;
  }
  let doing = state.doing ?? (state.currentBug === undefined ? "The night is running" : `Working on ${state.currentBug}`);
  if (status === "idle") {
    doing = "Waiting for the night to start";
  } else if (status === "over") {
    doing = "The night is over";
  } else if (status === "blackout") {
    doing = "The power is out";
  }
  return {
    status,
    over: status === "over" ? state.ended : undefined,
    dim: status === "waiting",
    headline,
    nightId: state.nightId,
    fake: state.fake,
    windows,
    currentBug: state.currentBug,
    step: state.step,
    worker: state.worker,
    waiting,
    prs: state.prs,
    totals,
    spendUsd: state.spendUsd,
    tirionCalls: state.tirionCalls,
    killsSurvived: state.killsSurvived,
    resumed: state.resumed,
    log: state.log,
    clockMs: status === "over" && state.lastEventMs !== undefined ? state.lastEventMs : nowMs,
    startedMs: state.startedMs,
    deadlineMs: state.deadlineMs,
    blackoutMs: status === "blackout" ? silence : 0,
    doing,
    waitingText: waiting === undefined ? undefined : `Waiting for ${state.paused === undefined ? whoWords(waiting.who) : waiting.who}, ${durationWords(waiting.waitedMs)}`,
    resultLine,
    counts,
    countsText: countsLine(counts),
  };
}
