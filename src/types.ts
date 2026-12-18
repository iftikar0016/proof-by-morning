// Core types shared across modules. Mirrors docs/SPEC.md sections 4.1 and 10.2.

// ---- identity ----
/** `sq-` keys use the SonarQube issue key, [A-Za-z0-9_-] only. */
export type BugKey = `gh-${number}` | `sq-${string}`;
/** "2026-12-18" (local date the night started), plus "-2", "-3" if repeated. */
export type NightId = string;

// ---- triage ----
/** Never interpolated into a prompt without framing (SPEC 12.3). */
export interface Untrusted {
  readonly text: string;
  readonly untrusted: true;
}

export type SonarSeverity = "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR" | "INFO";

export interface BugReport {
  readonly key: BugKey;
  readonly source: "github" | "sonar";
  readonly url: string;
  readonly title: Untrusted;
  /** GitHub issue body, or the Sonar rule message. */
  readonly body: Untrusted;
  readonly labels: readonly string[];
  /** ISO timestamp. */
  readonly createdAt: string;
  readonly sonar?: {
    readonly rule: string;
    readonly severity: SonarSeverity;
    readonly file: string;
    readonly line?: number;
  };
}

export interface TriagedBug {
  /** Canonical key: the smallest member key in sort order. */
  readonly key: BugKey;
  /** All merged reports, canonical first. */
  readonly members: readonly BugKey[];
  readonly title: Untrusted;
  /** 1 = first. */
  readonly rank: number;
  readonly score: number;
  /** Why it ranks where it does, written by our code, not copied from issues. */
  readonly reasons: readonly string[];
  readonly reports: readonly BugReport[];
}

// ---- per-bug outcome ----
export type BugState =
  | "queued"
  | "reproducing"
  | "reproduced"
  | "not_reproduced"
  | "fixing"
  | "checking"
  | "rejected"
  | "accepted"
  | "published"
  | "publish_skipped_cap"
  | "disputed"
  | "unreviewed"
  | "gave_up"
  | "skipped_cap"
  | "errored";

const STATE_NAMES: Record<BugState, true> = {
  queued: true,
  reproducing: true,
  reproduced: true,
  not_reproduced: true,
  fixing: true,
  checking: true,
  rejected: true,
  accepted: true,
  published: true,
  publish_skipped_cap: true,
  disputed: true,
  unreviewed: true,
  gave_up: true,
  skipped_cap: true,
  errored: true,
};

/** Every state a bug can be in. */
export const BUG_STATES: readonly BugState[] = Object.keys(STATE_NAMES) as BugState[];

export const TERMINAL_STATES: readonly BugState[] = [
  "not_reproduced",
  "published",
  "publish_skipped_cap",
  "disputed",
  "unreviewed",
  "gave_up",
  "skipped_cap",
  "errored",
];

export interface BugLedgerEntry {
  readonly key: BugKey;
  readonly state: BugState;
  /** Fix attempts started. */
  readonly attempts: number;
  /** Skeptic reviewer vetoes on attempts whose rules passed. */
  readonly vetoes: number;
  /** Last rejection, give-up or error reason, written by our code. */
  readonly reason?: string;
  /** Last veto reason from the reviewer agent (derived from issue text). */
  readonly reviewerNote?: Untrusted;
  readonly pr?: {
    readonly number: number;
    readonly url: string;
    readonly branch: string;
    readonly headSha: string;
  };
  /** runs/<night>/questions/<key>.md */
  readonly questionPath?: string;
  /** Tirion calls made for this bug (reproduce and fixes; exit-75 tries are not counted), for `tirion.maxCallsPerBug`. */
  readonly tirionCalls?: number;
  /** When the first Tirion call for this bug was started, for `night.maxMinutesPerBug`. */
  readonly startedAt?: string;
  /**
   * The driver's count of failed runs of this bug's workflow at one step, with no step finishing in between (SPEC 9.3).
   * `progress` is the number of steps that had finished when it failed. Kept in the ledger so a restart does not reset it.
   */
  readonly failures?: { readonly step: string; readonly count: number; readonly progress: number };
  /** The bug's second pass (SPEC 5.1): written in the one ledger write that begins it, `endedAt` in the one that ends it. */
  readonly secondPass?: {
    /** What the first pass ended as. */
    readonly wasState: BugState;
    readonly wasReason?: string;
    /** `reproduce`: no failing test, the reproduce step is done again. `fix`: the test is kept, one more fix attempt. */
    readonly kind: "reproduce" | "fix";
    readonly beganAt: string;
    /** `tirionCalls` when it began: the extra allowance counts from here (caps.ts). */
    readonly callsAtStart: number;
    /** The reproducer's final answer of the first pass, redacted and cut to 2000 characters, when the night kept it. */
    readonly earlierAnswer?: string;
    readonly endedAt?: string;
  };
  readonly updatedAt: string;
}

// ---- night ----
export interface Ledger {
  readonly version: 1;
  readonly nightId: NightId;
  /** sha256 of the normalised config; a resume with a different hash refuses (SPEC 9.4). */
  readonly configHash: string;
  /** Target repo commit every worktree starts from. */
  readonly baseSha: string;
  readonly phase: "triage" | "bugs" | "report" | "done";
  /** `fake` when the night was started with `--fake`: nothing in it is real. Absent in a ledger written before the driver existed. */
  readonly mode?: "fake" | "real";
  /** Set when the night was stopped by an unrecoverable failure (SPEC 9.3); cleared when a later run resumes it. */
  readonly stop?: { readonly reason: string; readonly at: string };
  readonly startedAt: string;
  /** Absolute, fixed when the night starts. */
  readonly deadlineAt: string;
  /** Empty until triage finishes. */
  readonly backlog: readonly TriagedBug[];
  readonly bugs: Readonly<Record<BugKey, BugLedgerEntry>>;
  readonly counters: {
    readonly tirionCalls: number;
    readonly agentCalls: number;
    readonly agentRequests: number;
    /**
     * Model calls that were started and not yet settled, by call id: the most each could cost (USD). Written in the
     * same update as `agentCalls`, replaced by the real cost when the answer is recorded. What a crash leaves here
     * is counted at its worst case against the spend cap (SPEC 5.7).
     */
    readonly agentReserved?: Readonly<Record<string, number>>;
    readonly prsOpened: number;
    /**
     * Session ids of Tirion calls whose cost is already in `spendUsd`, so that a call whose cost is added again after a kill
     * (the record of a finished call is written first, then the ledger) is never counted twice (SPEC 6.3).
     */
    readonly tirionPaid?: readonly string[];
    /**
     * Tirion calls that were started and not yet settled, by the first session number of the call (`calls * 100 + 1`): the
     * cost cap each was given (USD). Written in the same update as `tirionCalls`, replaced by the measured cost when the
     * call is settled. What a kill leaves here stays counted at its cap against the spend cap. Absent in older ledgers.
     */
    readonly tirionReserved?: Readonly<Record<string, number>>;
    readonly spendUsd: {
      readonly agents: number;
      readonly tirion: number;
      readonly tirionUnmeasuredCalls: number;
    };
  };
  /** Only a night with `night.watch`: how it kept watch after its list was done (SPEC 5.1). */
  readonly watch?: {
    readonly since: string;
    /** Reads of the sources made while on watch. */
    readonly checks: number;
    /** The wait that is on, written before `watch.waiting`; cleared in the write that ends the check. */
    readonly nextCheckAt?: string;
    readonly endedAt?: string;
    /** The bugs added by each check that found some, in the write that added them. */
    readonly added: readonly { readonly at: string; readonly keys: readonly BugKey[] }[];
  };
  /** Only a night with `night.watch` and `night.secondPass`: the one second pass over the bugs the first pass could not finish. */
  readonly secondPass?: {
    readonly startedAt: string;
    /** Fixed when it starts, in rank order. */
    readonly keys: readonly BugKey[];
    readonly endedAt?: string;
  };
  readonly processes: readonly {
    readonly pid: number;
    readonly startedAt: string;
    readonly endedAt?: string;
    readonly endReason?: string;
  }[];
}

// ---- events (SPEC 10.2) ----
export type EventType =
  | "night.started"
  | "night.resumed"
  | "night.interrupted"
  | "night.finished"
  | "heartbeat"
  | "orphan.killed"
  | "orphan.unchecked"
  | "orphan.containers"
  | "config.changed"
  | "cap.hit"
  | "triage.finished"
  | "triage.added"
  | "watch.waiting"
  | "secondpass.started"
  | "secondpass.bug"
  | "secondpass.finished"
  | "bug.state"
  | "bug.restarted"
  | "step.started"
  | "step.finished"
  | "tirion.started"
  | "tirion.finished"
  | "agent.call"
  | "agent.unusable"
  | "provider.waiting"
  | "night.paused"
  | "sonar.baseline"
  | "night.unpaused"
  | "night.stopped"
  | "triage.fallback"
  | "review.result"
  | "review.unusable"
  | "proof.result"
  | "pr.opened"
  | "pr.label_failed"
  | "question.drafted"
  | "sonar.disagreed";

const EVENT_NAMES: Record<EventType, true> = {
  "night.started": true,
  "night.resumed": true,
  "night.interrupted": true,
  "night.finished": true,
  heartbeat: true,
  "orphan.killed": true,
  "orphan.unchecked": true,
  "orphan.containers": true,
  "config.changed": true,
  "cap.hit": true,
  "triage.finished": true,
  "triage.added": true,
  "watch.waiting": true,
  "secondpass.started": true,
  "secondpass.bug": true,
  "secondpass.finished": true,
  "bug.state": true,
  "bug.restarted": true,
  "step.started": true,
  "step.finished": true,
  "tirion.started": true,
  "tirion.finished": true,
  "agent.call": true,
  "agent.unusable": true,
  "provider.waiting": true,
  "night.paused": true,
  "sonar.baseline": true,
  "night.unpaused": true,
  "night.stopped": true,
  "triage.fallback": true,
  "review.result": true,
  "review.unusable": true,
  "proof.result": true,
  "pr.opened": true,
  "pr.label_failed": true,
  "question.drafted": true,
  "sonar.disagreed": true,
};

/** Every event type. */
export const EVENT_TYPES: readonly EventType[] = Object.keys(EVENT_NAMES) as EventType[];

/** Typed loosely for now; later tasks narrow each entry to the shape in SPEC 10.2. */
export type EventData = { readonly [K in EventType]: Readonly<Record<string, unknown>> };

export interface PbmEvent<T extends EventType = EventType> {
  readonly v: 1;
  /** Strictly increasing across process restarts within a night. */
  readonly seq: number;
  /** ISO with milliseconds. */
  readonly ts: string;
  readonly nightId: NightId;
  /** The orchestrator process that wrote it. */
  readonly pid: number;
  readonly type: T;
  readonly bugKey?: BugKey;
  readonly attempt?: number;
  readonly data: EventData[T];
}
