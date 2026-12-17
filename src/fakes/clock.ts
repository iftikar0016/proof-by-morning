import type { Clock } from "../agents/provider.js";

/**
 * The clock of a `--fake` run: real time plus everything that was slept. Sleeping returns at once, so an outage that the
 * code waits out (agent retries, Tirion exit 75, the pause between health checks) takes no real time, while the deadline
 * and the caps still see that time has passed.
 */
export class VirtualClock implements Clock {
  #offsetMs = 0;

  now(): number {
    return Date.now() + this.#offsetMs;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    }
    this.#offsetMs += Math.max(0, ms);
    return Promise.resolve();
  }

  /** Virtual time slept so far. */
  get slept(): number {
    return this.#offsetMs;
  }
}
