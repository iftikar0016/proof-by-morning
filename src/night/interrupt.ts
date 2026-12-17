// SIGINT and SIGTERM (docs/SPEC.md 6.5). The CLI aborts the run's signal with an `InterruptSignal` as the reason; the driver
// turns what it finds into `NightInterrupted`, which is not a failure of the bug and not an outage: it is logged as
// `night.interrupted`, the lock is released and the exit code is 130.

/** The reason the CLI gives when it aborts the run's signal because the process was told to stop. */
export class InterruptSignal extends Error {
  readonly signalName: string;

  constructor(signalName: string) {
    super(`interrupted by ${signalName}`);
    this.name = "InterruptSignal";
    this.signalName = signalName;
  }
}

/** Thrown inside the driver at the points where it looks at the signal; never reaches the caller of `runNight`. */
export class NightInterrupted extends Error {
  readonly signalName: string;

  constructor(signalName: string) {
    super(`interrupted by ${signalName}`);
    this.name = "NightInterrupted";
    this.signalName = signalName;
  }
}

/** Which signal it was: the CLI's own name for it, else `abort` (a caller that aborts with some other reason). */
export function signalNameOf(signal: AbortSignal | undefined): string {
  return signal?.reason instanceof InterruptSignal ? signal.reason.signalName : "abort";
}
