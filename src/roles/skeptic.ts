import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readUnusableMarker } from "../agents/marker.js";
import type { UnusableReason } from "../agents/marker.js";
import { parseStrictAgentJson, reviewerOutputSchema } from "../agents/schemas.js";
import type { PbmConfig } from "../config/schema.js";
import { PatchDoesNotApplyError } from "../ports/git.js";
import type { GitPort } from "../ports/git.js";
import { SonarUnavailableError } from "../ports/sonar.js";
import type { SonarPort } from "../ports/sonar.js";
import type { TestBoxPort, TestCaseResult, TestRun } from "../ports/testbox.js";
import { mergeP1, newTests, p0, p1, p1Control, p2, p3, p4, P5_DISABLED_DETAIL, REQUIRED, verdict } from "../proof/rules.js";
import type { ProofVerdict, RuleResult } from "../proof/rules.js";
import { checkFixPatch, checkTestPatch, patchPaths } from "../proof/tamper.js";
import type { TamperConfig, Violation } from "../proof/tamper.js";
import { cleanText } from "../proof/vitest-json.js";
import type { BugLedgerEntry, BugReport, Untrusted } from "../types.js";
import { compareCodeUnits } from "../util/compare.js";

/**
 * The Skeptic's deterministic part (SPEC 7.1): rules P0 to P5 for one fix attempt. Everything fails
 * closed. Nothing here is told by the fixer or the reproducer: it reads their two patches and runs the
 * tests itself, in fresh worktrees, so a stale memo or a claim in agent text proves nothing.
 */

export interface SkepticPaths {
  /** The `proof` worktree. It is made fresh (twice) from `baseSha`; whatever is there is deleted. */
  readonly worktree: string;
  /** `test.patch`, `T`: the reproducer's change. */
  readonly testPatch: string;
  /** `fix-a<n>.patch`, `F`: the fixer's change on top of `T`. */
  readonly fixPatch: string;
  /** An existing folder for the throw-away patches this role writes to compare with what git sees. */
  readonly scratch: string;
}

export interface SkepticInput {
  readonly git: GitPort;
  readonly testbox: TestBoxPort;
  readonly sonar: SonarPort;
  readonly paths: SkepticPaths;
  readonly baseSha: string;
  /** The run of the full suite at `baseSha` (P0, cached by the driver); checked again here. */
  readonly baseline: TestRun;
  readonly attempt: number;
  /** `config.target.testGlobs` and `protectedGlobs`. */
  readonly tamper: TamperConfig;
  readonly testTimeoutMs: number;
  /** The bug report, for the reviewer. */
  readonly report: BugReport;
}

/** What the reviewer agent is given (SPEC 5.2, 11). Every text in it is untrusted and framed by the prompt builder. */
export interface ReviewInput {
  readonly attempt: number;
  readonly report: BugReport;
  readonly testFiles: readonly { readonly path: string; readonly content: Untrusted }[];
  readonly fixDiff: Untrusted;
  readonly redOutput: Untrusted;
  readonly rules: readonly RuleResult[];
}

export interface SkepticResult {
  readonly verdict: ProofVerdict;
  /** True only when P0 to P5 all passed on this attempt (accepted, before the reviewer). */
  readonly rulesPassed: boolean;
  /** Present only when the rules passed. */
  readonly reviewInput?: ReviewInput;
}

const MAX_PATCH_BYTES = 8 * 1024 * 1024;
const MAX_REVIEW_FILE_BYTES = 64 * 1024;
const MAX_REVIEW_DIFF_CHARS = 32 * 1024;
const MAX_REVIEW_FILES = 8;

class Unreadable extends Error {}

function readPatch(path: string): string {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Unreadable(`${path} is not a regular file`);
  }
  if (stat.size > MAX_PATCH_BYTES) {
    throw new Unreadable(`${path} is bigger than ${MAX_PATCH_BYTES / 1024 / 1024} MB`);
  }
  return readFileSync(path, "utf8");
}

function fail(id: RuleResult["id"], detail: string): RuleResult {
  return { id, pass: false, detail };
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = [...new Set(a)].sort(compareCodeUnits);
  const right = [...new Set(b)].sort(compareCodeUnits);
  return left.length === right.length && left.every((value, i) => value === right[i]);
}

function untrusted(text: string): Untrusted {
  return { text, untrusted: true };
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n[cut: ${text.length - max} more characters]` : text;
}

/** Reads the test files the reproducer added or changed, as they are right after `T` was applied. */
function readTestFiles(worktree: string, paths: readonly string[]): { path: string; content: Untrusted }[] {
  const out: { path: string; content: Untrusted }[] = [];
  for (const path of paths.slice(0, MAX_REVIEW_FILES)) {
    try {
      const full = join(worktree, path);
      const stat = lstatSync(full);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        continue;
      }
      const text = readFileSync(full, "utf8");
      out.push({ path, content: untrusted(cut(cleanText(text), MAX_REVIEW_FILE_BYTES)) });
    } catch {
      // A file that cannot be read is left out; the rules do not depend on this copy.
    }
  }
  return out;
}

function countPassed(run: TestRun): number {
  return run.tests.filter((t) => t.status === "passed").length;
}

function excerpt(text: string | undefined, worktree: string): string {
  return cleanText(text ?? "").split(worktree).join("<worktree>").slice(0, 2048);
}

/** What the `skeptic` step hands on (SPEC 5.2). */
export interface SkepticStepOutput {
  readonly attempt: number;
  readonly rulesPassed: boolean;
  readonly capped: boolean;
  readonly verdict: ProofVerdict;
}

export interface VerdictDecision {
  readonly attempt: number;
  readonly accepted: boolean;
  readonly disputed: boolean;
  readonly unreviewed: boolean;
  readonly capped: boolean;
  readonly vetoed: boolean;
  /** Written by our code. */
  readonly reason: string;
  /** The bug's veto count after this decision. */
  readonly vetoes: number;
  /** The reviewer's own words, for the next Fixer attempt: untrusted, so it goes inside the frame of the fixer prompt. */
  readonly reviewerNote?: Untrusted;
  /** Why no usable review was had (logged as `review.unusable`), when `unreviewed`. */
  readonly unusableReason?: UnusableReason;
}

const MAX_NOTE_CHARS = 600;

/**
 * The `verdict` of SPEC 5.2, pure. Acceptance needs both: every rule passed on this attempt, and a usable review of this
 * attempt that does not veto. The reviewer can only turn a yes into a no, and its absence is also a no:
 * - rules failed (or the step was capped, or its output contradicts itself): the review is not even read;
 * - rules passed, review missing, damaged, for another attempt or the wrapper's unusable marker: `unreviewed`;
 * - a review that vetoes, or contradicts itself (no veto but the test does not capture the bug, or the fix special-cases
 *   the test): a veto, counted, and `disputed` once the count reaches `agents.reviewer.maxVetoes`.
 */
export function decideVerdict(
  skeptic: SkepticStepOutput,
  reviewText: unknown,
  entry: Pick<BugLedgerEntry, "vetoes">,
  config: Pick<PbmConfig, "agents">,
): VerdictDecision {
  const { attempt } = skeptic;
  const base = { attempt, disputed: false, unreviewed: false, vetoed: false, vetoes: entry.vetoes };
  if (skeptic.capped === true) {
    return { ...base, accepted: false, capped: true, reason: "a cap was hit before the rules could be checked" };
  }
  const rulesOk =
    skeptic.rulesPassed === true &&
    skeptic.verdict.accepted === true &&
    skeptic.verdict.attempt === attempt &&
    // Exactly one result for each rule of `verdict` (P0 to P5), and every one of them a pass: an empty list, a missing
    // P5 or a repeated rule is a damaged or hand-made output, not a proof.
    REQUIRED.every((id) => skeptic.verdict.rules.filter((rule) => rule.id === id).length === 1) &&
    skeptic.verdict.rules.every((rule) => rule.pass && (rule.notChecked !== true || rule.id === "P5"));
  if (!rulesOk) {
    const reason = skeptic.verdict.accepted === true || skeptic.verdict.reason === "proven" ? "the rules and the step output disagree" : skeptic.verdict.reason;
    return { ...base, accepted: false, capped: false, reason };
  }

  const unreviewed = (why: UnusableReason): VerdictDecision => ({
    ...base,
    accepted: false,
    capped: false,
    unreviewed: true,
    reason: `rules passed, but there is no usable review (${why})`,
    unusableReason: why,
  });
  if (typeof reviewText !== "string") {
    return unreviewed("invalid");
  }
  const marker = readUnusableMarker(reviewText);
  if (marker !== undefined) {
    return unreviewed(marker);
  }
  const parsed = parseStrictAgentJson(reviewText, reviewerOutputSchema);
  if (!parsed.ok) {
    return unreviewed("invalid");
  }
  const review = parsed.value;
  if (review.attempt !== attempt) {
    return unreviewed("stale");
  }
  const veto = review.veto || !review.capturesReportedBug || review.specialCasesTest;
  if (!veto) {
    return { ...base, accepted: true, capped: false, reason: skeptic.verdict.reason };
  }
  const vetoes = entry.vetoes + 1;
  return {
    ...base,
    accepted: false,
    capped: false,
    vetoed: true,
    disputed: vetoes >= config.agents.reviewer.maxVetoes,
    vetoes,
    reason: `rules passed, but the reviewer vetoed attempt ${attempt}`,
    reviewerNote: untrusted(cut(cleanText(review.reason), MAX_NOTE_CHARS)),
  };
}

export async function runSkeptic(input: SkepticInput): Promise<SkepticResult> {
  const { git, testbox, sonar, paths, baseline, attempt, tamper } = input;
  const results: RuleResult[] = [];
  const info = { redOutput: "", baselinePassed: countPassed(baseline), afterPassed: 0, newTests: 0 };
  const finish = (): SkepticResult => {
    const v = verdict(attempt, results, info);
    return { verdict: v, rulesPassed: v.accepted };
  };
  const rejectWith = (rule: RuleResult): SkepticResult => {
    results.push(rule);
    return finish();
  };

  // P0, again: the baseline the caller hands over is not taken on trust.
  const zero = p0(baseline);
  results.push(zero);
  if (!zero.pass) {
    return finish();
  }

  // P4, first part: the two patches as text, before anything is applied or run.
  let testText: string;
  let fixText: string;
  try {
    testText = readPatch(paths.testPatch);
    fixText = readPatch(paths.fixPatch);
  } catch (error) {
    return rejectWith(fail("P4", `a patch could not be read: ${error instanceof Error ? error.message.slice(0, 160) : "unknown error"}`));
  }
  const testFiles = patchPaths(testText) ?? [];
  const fixFiles = patchPaths(fixText) ?? [];
  const baselineTestFiles = new Set(baseline.files.map((f) => f.file));
  const early: Violation[] = [
    ...checkTestPatch(testFiles, testText, tamper),
    ...checkFixPatch(fixFiles, fixText, tamper, { testFiles: baselineTestFiles }),
  ];
  if (early.length > 0) {
    return rejectWith(p4(early));
  }

  // P1: at B + T, only T's files.
  await git.freshWorktree(paths.worktree, input.baseSha);
  try {
    await git.applyPatch(paths.worktree, paths.testPatch);
  } catch (error) {
    // Only git's own word that the patch does not fit is a verdict; a full disk or a broken git is thrown (SPEC 9.3).
    if (!(error instanceof PatchDoesNotApplyError)) {
      throw error;
    }
    return rejectWith(fail("P1", `not red before the fix: the test patch does not apply to ${input.baseSha.slice(0, 12)}: ${error.message.slice(0, 160)}`));
  }
  const seenT = await git.diffToPatch(paths.worktree, join(paths.scratch, "seen-test.patch"));
  if (!sameSet(seenT.files, testFiles)) {
    return rejectWith(p4(checkTestPatch(seenT.files, testText, tamper).concat({ path: "(patch)", rule: "file-list-mismatch", message: "the test patch changed other files than it lists" })));
  }
  const reviewFiles = readTestFiles(paths.worktree, testFiles);
  const redRun = await testbox.run(paths.worktree, { only: testFiles, timeoutMs: input.testTimeoutMs });
  const added = newTests(testFiles, redRun, baseline);
  const one = p1(redRun, added, testFiles);
  const p1Index = results.length;
  results.push(one);
  if (!one.pass) {
    info.redOutput = excerpt(one.evidence, paths.worktree);
    return finish();
  }
  const red: TestCaseResult[] = added.filter((t) => t.status === "failed");
  info.redOutput = excerpt(one.evidence, paths.worktree);

  // P2 and P3: at B + T + F, in a fresh worktree, so nothing the first run left behind is in it.
  await git.freshWorktree(paths.worktree, input.baseSha);
  try {
    await git.applyPatch(paths.worktree, paths.testPatch);
    await git.applyPatch(paths.worktree, paths.fixPatch);
  } catch (error) {
    if (!(error instanceof PatchDoesNotApplyError)) {
      throw error;
    }
    return rejectWith(fail("P2", `not green after the fix: the fix does not apply on top of the test patch: ${error.message.slice(0, 160)}`));
  }
  const seenAll = await git.diffToPatch(paths.worktree, join(paths.scratch, "seen-all.patch"));
  if (!sameSet(seenAll.files, [...testFiles, ...fixFiles])) {
    return rejectWith(fail("P4", "the worktree after the two patches differs from the files they list"));
  }

  const afterRun = await testbox.run(paths.worktree, { timeoutMs: input.testTimeoutMs });
  const now = newTests(testFiles, afterRun, baseline);
  info.afterPassed = countPassed(afterRun);
  info.newTests = now.length;
  const two = p2(afterRun, now, red);
  const three = p3(baseline, afterRun, now);
  results.push(two, three, p4([]));
  if (!two.pass || !three.pass) {
    return finish();
  }

  // The control for P1: B + T again, the whole suite, the same command as with the fix, so that the fix is
  // the only difference. A test that was red by chance, or only when run alone, is not red now.
  await git.freshWorktree(paths.worktree, input.baseSha);
  let again: RuleResult;
  try {
    await git.applyPatch(paths.worktree, paths.testPatch);
    const controlRun = await testbox.run(paths.worktree, { timeoutMs: input.testTimeoutMs });
    again = p1Control(baseline, controlRun, red);
  } catch (error) {
    if (!(error instanceof PatchDoesNotApplyError)) {
      throw error;
    }
    again = fail("P1", `red once, but it could not be confirmed that the test is reliable: the control run could not be set up: ${error.message.slice(0, 160)}`);
  }
  results[p1Index] = mergeP1(one, again);
  if (!again.pass) {
    return finish();
  }

  // P5: last, because it is the slow one.
  // A SonarQube that cannot be asked is neither a failed P5 nor a passed one: it is thrown. Only an answer that names issues fails.
  let checked;
  try {
    checked = await sonar.checkChange(paths.worktree, fixFiles);
  } catch (error) {
    throw error instanceof SonarUnavailableError ? error : new SonarUnavailableError(error instanceof Error ? error.message.slice(0, 160) : "unknown error", { cause: error });
  }
  const five: RuleResult =
    checked.notChecked !== undefined
      ? { id: "P5", pass: true, notChecked: true, detail: P5_DISABLED_DETAIL }
      : checked.clean && checked.newIssues.length === 0
      ? { id: "P5", pass: true, detail: `SonarQube is clean on ${fixFiles.length} changed file(s) (${checked.source})` }
      : { id: "P5", pass: false, detail: `SonarQube reports ${checked.newIssues.length} new issue(s) (${checked.source})`, evidence: checked.newIssues.slice(0, 10).join("\n") };
  results.push(five);

  const done = finish();
  if (!done.rulesPassed) {
    return done;
  }
  return {
    ...done,
    reviewInput: {
      attempt,
      report: input.report,
      testFiles: reviewFiles,
      fixDiff: untrusted(cut(cleanText(fixText), MAX_REVIEW_DIFF_CHARS)),
      redOutput: untrusted(info.redOutput),
      rules: done.verdict.rules,
    },
  };
}
