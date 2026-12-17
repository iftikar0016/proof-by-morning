// The health check of SPEC 9.3: a cheap question, with no model tokens spent, that tells an outage (wait) from a broken
// step (count it against the bug). A real implementation must cover EVERY service the night uses, not a subset: the model API,
// Tirion's provider, Docker, SonarQube and GitHub, at every check (also when no publish is next). It fails if any of them fails
// and its `detail` says which. A service left out makes its outage look like a bug of the step that needed it. What it asks in
// real mode is task 12's; `--fake` uses `FakeHealth`.

export interface HealthResult {
  readonly ok: boolean;
  /** A short sentence for the run log; never a secret. */
  readonly detail: string;
}

export interface HealthPort {
  check(): Promise<HealthResult>;
}
