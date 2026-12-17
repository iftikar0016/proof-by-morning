// The heartbeat (SPEC 10.2, 10.3): while a night runs, one `heartbeat` event every 15 s from a timer of its own, so that the
// city screen can tell a quiet night from a dead one. It keeps to real time, whatever the night's clock says.
import type { EventLog } from "../log/events.js";
import { isTerminal } from "../state/ledger.js";
import type { BugKey, BugState, PbmEvent } from "../types.js";

export const HEARTBEAT_MS = 15_000;

/** Calls `tick` every `ms` until the returned function is called. Tests give one they drive by hand. */
export type HeartbeatTimer = (tick: () => void, ms: number) => () => void;

export const realHeartbeatTimer: HeartbeatTimer = (tick, ms) => {
  const handle = setInterval(tick, ms);
  handle.unref();
  return () => {
    clearInterval(handle);
  };
};

const ENDS_THE_NIGHT: readonly string[] = ["night.finished", "night.stopped", "night.interrupted"];

interface Waiting {
  readonly reason: string;
  readonly since: string;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export class Heartbeat {
  readonly #events: EventLog;
  readonly #timer: HeartbeatTimer;
  #cancel: (() => void) | undefined;
  #stopped = false;
  #bug: BugKey | undefined;
  #step: string | undefined;
  #waiting: Waiting | undefined;
  #paused = false;
  #providerWait = false;

  constructor(events: EventLog, timer: HeartbeatTimer = realHeartbeatTimer) {
    this.#events = events;
    this.#timer = timer;
  }

  /** From the announcement on. The event that ends the night stops it before anything else can be written. */
  start(): void {
    if (this.#cancel !== undefined || this.#stopped) {
      return;
    }
    this.#events.onAppend((event) => {
      this.#see(event);
    });
    this.#cancel = this.#timer(() => {
      this.#beat();
    }, HEARTBEAT_MS);
  }

  /** Every way out: finish, stop, interrupt, error. No heartbeat follows. */
  stop(): void {
    this.#stopped = true;
    this.#cancel?.();
    this.#cancel = undefined;
  }

  #beat(): void {
    if (this.#stopped) {
      return;
    }
    try {
      this.#events.append("heartbeat", {
        intervalMs: HEARTBEAT_MS,
        ...(this.#bug === undefined ? {} : { currentBug: this.#bug }),
        ...(this.#step === undefined ? {} : { step: this.#step }),
        ...(this.#waiting === undefined ? {} : { waiting: this.#waiting }),
      });
    } catch {
      // A full disk is for the night's own writes to report; the timer must never throw.
    }
  }

  #see(event: PbmEvent): void {
    if (event.type === "heartbeat") {
      return;
    }
    if (ENDS_THE_NIGHT.includes(event.type)) {
      this.stop();
      return;
    }
    const data: Readonly<Record<string, unknown>> = event.data;
    switch (event.type) {
      case "night.paused":
        this.#paused = true;
        this.#waiting = { reason: text(data.reason) ?? "paused", since: text(data.since) ?? event.ts };
        return;
      case "night.unpaused":
        this.#paused = false;
        this.#providerWait = false;
        this.#waiting = undefined;
        return;
      case "provider.waiting":
        if (!this.#paused) {
          if (!this.#providerWait) {
            this.#waiting = { reason: `waiting for ${text(data.who) ?? "a service"}`, since: event.ts };
          }
          this.#providerWait = true;
        }
        return;
      default:
        break;
    }
    if (this.#providerWait && !this.#paused) {
      this.#providerWait = false;
      this.#waiting = undefined;
    }
    if (event.type === "night.resumed") {
      this.#bug = text(data.currentBug) as BugKey | undefined;
      this.#step = undefined;
    } else if (event.type === "step.started") {
      this.#bug = event.bugKey ?? this.#bug;
      this.#step = text(data.step);
    } else if (event.type === "step.finished") {
      this.#step = undefined;
    } else if (event.type === "bug.state") {
      const to = text(data.to);
      if (to !== undefined && isTerminal(to as BugState)) {
        this.#bug = undefined;
        this.#step = undefined;
      } else {
        this.#bug = event.bugKey ?? this.#bug;
      }
    }
  }
}
