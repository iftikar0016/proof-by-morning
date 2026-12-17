import type { SonarCheck, SonarPort } from "../ports/sonar.js";
import type { BugReport } from "../types.js";

/**
 * SonarPort for `--fake` mode and tests: reports no new issue unless told otherwise, and records what it
 * was asked. Never used in real mode (SPEC 7.1: P5 is not implemented there until task 12).
 */
export class FakeSonar implements SonarPort {
  readonly checks: { readonly worktree: string; readonly changedFiles: readonly string[] }[] = [];
  readonly #issues: readonly BugReport[] | (() => readonly BugReport[]);
  readonly #answer: SonarCheck;

  constructor(options: { readonly issues?: readonly BugReport[] | (() => readonly BugReport[]); readonly newIssues?: readonly string[] } = {}) {
    this.#issues = options.issues ?? [];
    const newIssues = options.newIssues ?? [];
    this.#answer = { clean: newIssues.length === 0, newIssues, source: "fake" };
  }

  listOpenIssues(q: { readonly max: number }): Promise<readonly BugReport[]> {
    const issues = typeof this.#issues === "function" ? this.#issues() : this.#issues;
    return Promise.resolve(issues.slice(0, q.max));
  }

  checkChange(worktree: string, changedFiles: readonly string[]): Promise<SonarCheck> {
    this.checks.push({ worktree, changedFiles: [...changedFiles] });
    return Promise.resolve(this.#answer);
  }
}
