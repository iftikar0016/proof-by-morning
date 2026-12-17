// The SonarPort of real mode: the backlog from the real project (task 11) and P5 from the scratch project (task 12).
import type { SonarCheck, SonarPort } from "../ports/sonar.js";
import type { BugReport, SonarSeverity } from "../types.js";
import type { SonarRest } from "./sonar-rest.js";
import type { SonarScratch } from "./sonar-scratch.js";

export class SonarCloud implements SonarPort {
  readonly #rest: SonarRest | undefined;
  readonly #scratch: SonarScratch;

  /** Without `rest` (`sources.sonar.readIssues: false`) nothing asks about the real project. */
  constructor(rest: SonarRest | undefined, scratch: SonarScratch) {
    this.#rest = rest;
    this.#scratch = scratch;
  }

  listOpenIssues(q: { readonly types: readonly string[]; readonly severities: readonly SonarSeverity[]; readonly max: number }): Promise<readonly BugReport[]> {
    return this.#rest === undefined ? Promise.resolve([]) : this.#rest.listOpenIssues(q);
  }

  prepare(worktree: string, baseSha: string): Promise<{ readonly issues: number }> {
    return this.#scratch.prepareBaseline(worktree, baseSha);
  }

  checkChange(worktree: string, changedFiles: readonly string[]): Promise<SonarCheck> {
    return this.#scratch.checkChange(worktree, changedFiles);
  }
}
