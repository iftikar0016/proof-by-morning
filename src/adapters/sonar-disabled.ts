import { P5_DISABLED_DETAIL } from "../proof/rules.js";
import type { SonarCheck, SonarPort } from "../ports/sonar.js";
import type { BugReport } from "../types.js";

/** The SonarPort of a real run with `sources.sonar.enabled: false`: it asks nothing and says so. */
export class SonarDisabled implements SonarPort {
  listOpenIssues(): Promise<readonly BugReport[]> {
    return Promise.resolve([]);
  }

  /** Never a pass: `clean` is false and `notChecked` makes P5 read "not checked" in the proof, the PR body and the report. */
  checkChange(): Promise<SonarCheck> {
    return Promise.resolve({ clean: false, newIssues: [], source: "disabled", notChecked: P5_DISABLED_DETAIL });
  }
}
