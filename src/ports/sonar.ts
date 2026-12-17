// The SonarQube port, as in docs/SPEC.md section 4.2.
import type { BugReport, SonarSeverity } from "../types.js";

export interface SonarCheck {
  readonly clean: boolean;
  readonly newIssues: readonly string[];
  /** Where the answer came from, for example `fake` or `scratch-project`. */
  readonly source: string;
}

export interface SonarPort {
  listOpenIssues(q: {
    readonly types: readonly string[];
    readonly severities: readonly SonarSeverity[];
    readonly max: number;
  }): Promise<readonly BugReport[]>;
  /** P5 of the proof (SPEC 7.1): no new issue on the files the fix changed. */
  checkChange(worktree: string, changedFiles: readonly string[]): Promise<SonarCheck>;
}
