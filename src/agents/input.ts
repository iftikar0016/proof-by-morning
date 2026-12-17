import type { RuleResult } from "../proof/rules.js";
import type { ReviewInput } from "../roles/skeptic.js";
import { frameUntrusted, UNTRUSTED_NOTICE } from "../roles/framing.js";
import type { BugReport } from "../types.js";

/**
 * The input of each agent (SPEC 5.7, 11): a few lines written by our code, then the outside text, every piece of it
 * in its own untrusted frame. Nothing from an issue, a test run or a diff is put into a prompt any other way.
 */

/** The trusted line the reviewer's attempt number is read from: first line of the input, a number from our code. */
export const ATTEMPT_HEADER = "PBM-ATTEMPT: ";

const TRIAGE_BODY_CHARS = 2048;
const TITLE_CHARS = 300;
const REPORT_BODY_CHARS = 16 * 1024;
const RULE_TEXT_CHARS = 8 * 1024;
const FILE_CHARS = 64 * 1024;
const DIFF_CHARS = 32 * 1024;
const OUTPUT_CHARS = 4 * 1024;
const FACTS_CHARS = 32 * 1024;

/** The attempt number from the trusted first line of an input, or undefined when the input has none. */
export function attemptOfInput(text: string): number | undefined {
  const match = /^PBM-ATTEMPT: (\d{1,7})\n/.exec(text);
  return match === null ? undefined : Number(match[1]);
}

function reportText(report: BugReport, bodyChars: number): string {
  const title = report.title.text.slice(0, TITLE_CHARS);
  const body = report.body.text;
  const cutBody = body.length > bodyChars ? `${body.slice(0, bodyChars)}\n[cut: ${body.length - bodyChars} more characters]` : body;
  return `key: ${report.key}\ntitle: ${title}\nlabels: ${report.labels.join(", ")}\nbody:\n${cutBody}`;
}

/** Candidate titles, bodies (cut to 2 KB each) and keys. */
export function triageInput(candidates: readonly BugReport[]): string {
  const frames = candidates.map((report) => frameUntrusted("CANDIDATE", reportText(report, TRIAGE_BODY_CHARS)));
  return [`Candidates: ${candidates.length}`, UNTRUSTED_NOTICE, ...frames].join("\n\n");
}

function ruleLines(rules: readonly RuleResult[]): string {
  return rules
    .map((rule) => `${rule.id}: ${rule.pass ? "pass" : "FAIL"}: ${rule.detail}${rule.evidence === undefined ? "" : `\n${rule.evidence}`}`)
    .join("\n");
}

/** What the reviewer is given: the bug report, the new test files, the fix diff, the red test output and the rule results. */
export function reviewerInput(input: ReviewInput): string {
  if (!Number.isSafeInteger(input.attempt) || input.attempt < 0 || input.attempt > 9_999_999) {
    throw new Error("the review attempt must be a small whole number");
  }
  const frames = [
    frameUntrusted("BUG_REPORT", reportText(input.report, REPORT_BODY_CHARS)),
    ...input.testFiles.map((file) => frameUntrusted("TEST_FILE", `path: ${file.path}\n${file.content.text}`, { maxChars: FILE_CHARS })),
    frameUntrusted("FIX_DIFF", input.fixDiff, { maxChars: DIFF_CHARS }),
    frameUntrusted("RED_TEST_OUTPUT", input.redOutput, { maxChars: OUTPUT_CHARS }),
    frameUntrusted("RULE_RESULTS", ruleLines(input.rules), { maxChars: RULE_TEXT_CHARS }),
  ];
  return [`${ATTEMPT_HEADER}${input.attempt}`, "", UNTRUSTED_NOTICE, "", ...frames.flatMap((f) => [f, ""])].join("\n").trimEnd() + "\n";
}

export interface ReporterFacts {
  /** The facts of the night as lines written by our code (counts, per-bug states, caps hit). */
  readonly lines: readonly string[];
  /** Bugs that were not reproduced, with the report text. */
  readonly unreproduced: readonly BugReport[];
}

export function reporterInput(facts: ReporterFacts): string {
  const frames = [
    frameUntrusted("RUN_FACTS", facts.lines.join("\n"), { maxChars: FACTS_CHARS }),
    ...facts.unreproduced.map((report) => frameUntrusted("UNREPRODUCED_REPORT", reportText(report, REPORT_BODY_CHARS))),
  ];
  return [`Bugs not reproduced: ${facts.unreproduced.length}`, UNTRUSTED_NOTICE, ...frames].join("\n\n");
}
