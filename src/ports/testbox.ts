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
  /**
   * The end of what the test command printed (at most 600 characters, control characters removed, not redacted), only when it
   * ended with a code that the report does not explain. For the stop line of a red baseline; no other use may keep it.
   */
  readonly output?: string;
}

/**
 * The test box itself is broken: its folders cannot be made or are not private, the program cannot be started, the container
 * engine is not reachable (the Docker box of task 15 throws this for "Cannot connect to the Docker daemon", an image that
 * cannot be pulled, a container that cannot be created). It is about the machine, never about the code under test, so it
 * is thrown and ends the step; it is never a run with `ok: false`, which every proof rule would count against the attempt.
 *
 * The line between this and an ordinary run is: could the code under test have brought it about? If it could, or if in
 * doubt, it is an ordinary run with a `problem`, so that a bad fix is rejected and does not make the bug start again for
 * ever. A time-out, a crash, a process killed by a signal, a missing, damaged, oversized or disagreeing report, a worktree
 * that already has a `node_modules` are on that side.
 */
export class TestBoxError extends Error {
  constructor(detail: string, options?: ErrorOptions) {
    super(`test box failed: ${detail}`, options);
    this.name = "TestBoxError";
  }
}

export interface TestBoxPort {
  /**
   * Runs the configured test command in `worktree` with the JSON reporter, inside the sandbox (SPEC 12.4).
   * `only` lists test files (relative paths) to run instead of the whole suite. Never throws for what the
   * code under test does: a crash, a timeout or a bad report comes back as a run with `ok: false`. Throws
   * `TestBoxError` when the box itself is broken (see there).
   */
  run(worktree: string, opts: { readonly only?: readonly string[]; readonly timeoutMs: number }): Promise<TestRun>;
  /**
   * Once per night, before the first run: gets the dependencies of the target ready (SPEC 12.4). `worktree` is a clean checkout of
   * `baseSha`. Boxes that need nothing leave it out. Throws `TestBoxError` when it cannot be done.
   */
  prepare?(baseSha: string, worktree: string): Promise<void>;
}
