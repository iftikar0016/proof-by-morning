// The health check of SPEC 9.3: a cheap question, with no model tokens spent, that tells an outage (wait) from a broken
// step (count it against the bug). What it asks in real mode is task 12's; `--fake` uses `FakeHealth`.

export interface HealthResult {
  readonly ok: boolean;
  /** A short sentence for the run log; never a secret. */
  readonly detail: string;
}

export interface HealthPort {
  check(): Promise<HealthResult>;
}
