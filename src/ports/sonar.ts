// The SonarQube port, as in docs/SPEC.md section 4.2.
import type { BugReport, SonarSeverity } from "../types.js";

export interface SonarCheck {
  readonly clean: boolean;
  readonly newIssues: readonly string[];
  /** Where the answer came from, for example `fake` or `scratch-project`. */
  readonly source: string;
  /**
   * Set when nothing was asked because SonarQube is switched off in the config. Then `clean` says nothing: P5 is shown as
   * "not checked", never as a pass.
   */
  readonly notChecked?: string;
}

/**
 * SonarQube could not be asked or did not answer (HTTP 5xx, no network, a scanner that could not run). Not an answer: it is
 * never a failed P5 and never a passed one, and it ends the step (SPEC 7.3, 9.3).
 */
export class SonarUnavailableError extends Error {
  constructor(detail: string, options?: ErrorOptions) {
    super(`SonarQube could not be checked: ${detail}`, options);
    this.name = "SonarUnavailableError";
  }
}

/**
 * The token was refused or the scratch project does not exist. The message says which project and how to make it. Stops the
 * night (SPEC 9.3): a wrong setup will not fix itself.
 */
export class SonarSetupError extends Error {
  constructor(detail: string, options?: ErrorOptions) {
    super(detail, options);
    this.name = "SonarSetupError";
  }
}

export interface SonarPort {
  /**
   * Once per night, with a clean worktree at the base commit: the issues SonarQube already has there, kept for `checkChange`.
   * Throws like `checkChange`. A port without this has nothing to prepare.
   */
  prepare?(worktree: string, baseSha: string): Promise<{ readonly issues: number }>;
  listOpenIssues(q: {
    readonly types: readonly string[];
    readonly severities: readonly SonarSeverity[];
    readonly max: number;
  }): Promise<readonly BugReport[]>;
  /**
   * P5 of the proof (SPEC 7.1): no new issue on the files the fix changed. A result that says issues were found is a
   * failed P5. When SonarQube cannot be asked, this throws; `runSkeptic` turns any throw into `SonarUnavailableError`.
   */
  checkChange(worktree: string, changedFiles: readonly string[]): Promise<SonarCheck>;
}
