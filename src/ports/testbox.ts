// The test box port, as in docs/SPEC.md section 4.2.

export type TestStatus = "passed" | "failed" | "skipped" | "todo";

export interface TestCaseResult {
  /** Path of the test file relative to the worktree, `/`-separated. */
  readonly file: string;
  /** Full name: the describe titles and the test title, joined by a space. Not unique: see the proof rules. */
  readonly name: string;
  readonly status: TestStatus;
  readonly failure?: { readonly kind: "assertion" | "error"; readonly message: string };
}

export interface TestRun {
  /** True only when the process exited 0, did not time out, and the report is complete and agrees with it. */
  readonly ok: boolean;
  readonly timedOut: boolean;
  readonly files: readonly { readonly file: string; readonly loadError?: string }[];
  readonly tests: readonly TestCaseResult[];
  /**
   * Set when the run cannot prove anything: the report is missing, unreadable, malformed, too big, has a
   * status we do not know, or disagrees with itself or with the exit code. Always goes with `ok: false`.
   * Every proof rule fails a run that has a problem.
   */
  readonly problem?: string;
  /** Exit code of the test process; undefined if it was killed by a signal or never started. */
  readonly exitCode?: number;
}

export interface TestBoxPort {
  /**
   * Runs the configured test command in `worktree` with the JSON reporter, inside the sandbox (SPEC 12.4).
   * `only` lists test files (relative paths) to run instead of the whole suite. Never throws for what the
   * code under test does: a crash, a timeout or a bad report comes back as a run with `ok: false`.
   */
  run(worktree: string, opts: { readonly only?: readonly string[]; readonly timeoutMs: number }): Promise<TestRun>;
}
