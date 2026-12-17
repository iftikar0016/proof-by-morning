import { setTimeout as sleepFor } from "node:timers/promises";
import type { Clock } from "../agents/provider.js";

/**
 * The clock of a `--fake` run: real time plus everything that was slept. Sleeping returns at once, so an outage that the
 * code waits out (agent retries, Tirion exit 75, the pause between health checks) takes no real time, while the deadline
 * and the caps still see that time has passed.
 *
 * With `real` (`FAKE_REAL_CLOCK=1`) a sleep is a real one, ended early by the signal, so that a signal in the middle of a wait
 * can be tried on the built program.
 */
export class VirtualClock implements Clock {
  #offsetMs = 0;
  readonly #real: boolean;

  constructor(real = false) {
    this.#real = real;
  }

  now(): number {
    return Date.now() + this.#offsetMs;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    }
    if (this.#real) {
      return sleepFor(Math.max(0, ms), undefined, signal === undefined ? {} : { signal });
    }
    this.#offsetMs += Math.max(0, ms);
    return Promise.resolve();
  }

  /** Virtual time slept so far. */
  get slept(): number {
    return this.#offsetMs;
  }
}
