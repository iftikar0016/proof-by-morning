import type { TestCaseResult, TestRun } from "../ports/testbox.js";
import { compareCodeUnits } from "../util/compare.js";
import type { Violation } from "./tamper.js";

/**
 * The proof rules P0 to P4 of SPEC 7.1, as pure functions of test runs and tamper violations.
 *
 * Every rule fails closed: a run with a `problem`, a timeout, a load error or no tests at all passes
 * nothing, and a rule never reads a missing value as a good one.
 */

export type RuleId = "P0" | "P1" | "P2" | "P3" | "P4" | "P5";

export interface RuleResult {
  readonly id: RuleId;
  readonly pass: boolean;
  readonly detail: string;
  readonly evidence?: string;
  /** Only P5 may carry it: the rule was not run because SonarQube is off. It does not block, and it is never shown as a pass. */
  readonly notChecked?: true;
}

/** The word a rule is shown with: `not checked` is never `pass`. */
export function ruleLabel(rule: Pick<RuleResult, "pass" | "notChecked">): string {
  return rule.notChecked === true ? "not checked" : rule.pass ? "pass" : "FAIL";
}

export const P5_DISABLED_DETAIL = "not checked: SonarQube is disabled in the config";

export interface ProofVerdict {
  readonly accepted: boolean;
  readonly attempt: number;
  readonly rules: readonly RuleResult[];
  /** First failing rule's detail, or "proven"; fed to the next fix attempt. */
  readonly reason: string;
  /** Excerpt of the P1 failure (2 KB at most), shown in the PR body. */
  readonly redOutput: string;
  readonly counts: { readonly baselinePassed: number; readonly afterPassed: number; readonly newTests: number };
}

const MAX_EVIDENCE = 2048;

function result(id: RuleId, pass: boolean, detail: string, evidence?: string): RuleResult {
  return evidence === undefined || evidence === "" ? { id, pass, detail } : { id, pass, detail, evidence: evidence.slice(0, MAX_EVIDENCE) };
}

/** The identity of a test: its file and its full name. Two files may hold tests with the same name. */
function keyOf(test: { readonly file: string; readonly name: string }): string {
  return `${test.file}\0${test.name}`;
}

function show(tests: readonly { readonly file: string; readonly name: string }[], limit = 3): string {
  const names = tests.slice(0, limit).map((t) => `${t.file} > ${t.name}`);
  return tests.length > limit ? `${names.join("; ")}; and ${tests.length - limit} more` : names.join("; ");
}

function count(run: TestRun, status: TestCaseResult["status"]): number {
  return run.tests.filter((t) => t.status === status).length;
}

/** Why a run cannot be used for a proof at all, or undefined. The same checks for every rule. */
function unusable(run: TestRun, what: string): string | undefined {
  if (run.problem !== undefined) {
    return `${what} is not usable: ${run.problem}`;
  }
  if (run.timedOut) {
    return `${what} timed out`;
  }
  const loadErrors = run.files.filter((f) => f.loadError !== undefined);
  if (loadErrors.length > 0) {
    return `${what}: ${loadErrors.length} test file(s) failed to load, for example ${loadErrors[0]?.file ?? "?"}`;
  }
  return undefined;
}

/** P0: the baseline suite is green and not empty. */
export function p0(baseline: TestRun): RuleResult {
  const bad = unusable(baseline, "the baseline run");
  if (bad !== undefined) {
    return result("P0", false, `baseline red: ${bad}`);
  }
  const failed = baseline.tests.filter((t) => t.status === "failed");
  if (failed.length > 0) {
    return result("P0", false, `baseline red: ${failed.length} test(s) fail, for example ${show(failed, 1)}`);
  }
  if (!baseline.ok) {
    return result("P0", false, "baseline red: the test command did not exit 0");
  }
  const passed = count(baseline, "passed");
  if (passed === 0) {
    return result("P0", false, "baseline red: no test passed, so nothing is proven by it");
  }
  return result("P0", true, `baseline is green: ${passed} test(s) pass`);
}

/**
 * The test cases a patch adds: the tests of `run` in files the patch touches, minus those that the
 * baseline already had under the same file and name (an appended line does not make old tests new).
 * Needs the baseline run to know what was there; without one, every test in the touched files counts.
 */
export function newTests(patchFiles: readonly string[], run: TestRun, baseline?: TestRun): TestCaseResult[] {
  const touched = new Set(patchFiles);
  const had = new Map<string, number>();
  for (const test of baseline?.tests ?? []) {
    had.set(keyOf(test), (had.get(keyOf(test)) ?? 0) + 1);
  }
  const out: TestCaseResult[] = [];
  for (const test of run.tests) {
    if (!touched.has(test.file)) {
      continue;
    }
    const left = had.get(keyOf(test)) ?? 0;
    if (left > 0) {
      had.set(keyOf(test), left - 1);
    } else {
      out.push(test);
    }
  }
  return out;
}

/** P1: red before the fix. `touched` are the files the test patch changes, which the run must have run. */
export function p1(run: TestRun, tests: readonly TestCaseResult[], touched: readonly string[] = []): RuleResult {
  const bad = unusable(run, "the run before the fix");
  if (bad !== undefined) {
    return result("P1", false, `not red before the fix: ${bad}`);
  }
  const ran = new Set(run.files.map((f) => f.file));
  const missing = touched.filter((file) => !ran.has(file));
  if (missing.length > 0) {
    return result("P1", false, `not red before the fix: the test file ${missing[0] ?? "?"} was not run`);
  }
  if (tests.length === 0) {
    return result("P1", false, "not red before the fix: the test patch adds no test case that ran");
  }
  const red = tests.filter((t) => t.status === "failed" && t.failure?.kind === "assertion");
  if (red.length === 0) {
    const failed = tests.filter((t) => t.status === "failed");
    const why = failed.length > 0 ? `fail with an error, not an assertion (${failed[0]?.failure?.message.split("\n")[0]?.slice(0, 160) ?? ""})` : "do not fail";
    return result("P1", false, `not red before the fix: the new test(s) ${why}`, failed[0]?.failure?.message);
  }
  return result("P1", true, `${red.length} new test(s) fail by assertion before the fix: ${show(red, 2)}`, red[0]?.failure?.message);
}

/**
 * P2: green after the fix. Every new test passes, and so does every test that was red in P1: a fix
 * may not turn the red test into one with another name, or take it away.
 */
export function p2(run: TestRun, tests: readonly TestCaseResult[], red: readonly TestCaseResult[] = []): RuleResult {
  const bad = unusable(run, "the run after the fix");
  if (bad !== undefined) {
    return result("P2", false, `not green after the fix: ${bad}`);
  }
  if (tests.length === 0) {
    return result("P2", false, "not green after the fix: no new test case ran");
  }
  const notPassed = tests.filter((t) => t.status !== "passed");
  if (notPassed.length > 0) {
    return result("P2", false, `not green after the fix: ${show(notPassed)} ${notPassed.length === 1 ? "is" : "are"} ${notPassed[0]?.status ?? "not passed"}`, notPassed[0]?.failure?.message);
  }
  const passedKeys = new Map<string, number>();
  for (const test of tests) {
    passedKeys.set(keyOf(test), (passedKeys.get(keyOf(test)) ?? 0) + 1);
  }
  const gone: TestCaseResult[] = [];
  for (const test of red) {
    const left = passedKeys.get(keyOf(test)) ?? 0;
    if (left > 0) {
      passedKeys.set(keyOf(test), left - 1);
    } else {
      gone.push(test);
    }
  }
  if (gone.length > 0) {
    return result("P2", false, `not green after the fix: the test that was red, ${show(gone, 1)}, did not run and pass`);
  }
  return result("P2", true, `${tests.length} new test(s) pass after the fix`);
}

/**
 * P3: nothing else broke. The suite exits 0; every test that passed in the baseline passes again
 * (matched by file and name, with duplicates counted); at least baseline passes + new tests pass;
 * and no test ran in a file that neither the baseline nor the test patch has.
 */
export function p3(baseline: TestRun, after: TestRun, tests: readonly TestCaseResult[]): RuleResult {
  const baseBad = unusable(baseline, "the baseline run");
  if (baseBad !== undefined) {
    return result("P3", false, `something else broke: ${baseBad}`);
  }
  if (!baseline.ok || baseline.tests.some((t) => t.status === "failed")) {
    return result("P3", false, "something else broke: the baseline is red, so nothing can be compared with it");
  }
  const bad = unusable(after, "the run after the fix");
  if (bad !== undefined) {
    return result("P3", false, `something else broke: ${bad}`);
  }
  const failed = after.tests.filter((t) => t.status === "failed");
  if (failed.length > 0) {
    return result("P3", false, `something else broke: ${failed.length} test(s) fail after the fix, for example ${show(failed, 1)}`, failed[0]?.failure?.message);
  }
  if (!after.ok) {
    return result("P3", false, "something else broke: the test command did not exit 0 after the fix");
  }

  const afterByKey = new Map<string, TestCaseResult[]>();
  for (const test of after.tests) {
    const list = afterByKey.get(keyOf(test)) ?? [];
    list.push(test);
    afterByKey.set(keyOf(test), list);
  }
  const baselineByKey = new Map<string, TestCaseResult[]>();
  for (const test of baseline.tests.filter((t) => t.status === "passed")) {
    const list = baselineByKey.get(keyOf(test)) ?? [];
    list.push(test);
    baselineByKey.set(keyOf(test), list);
  }
  const missing: TestCaseResult[] = [];
  const notPassed: TestCaseResult[] = [];
  for (const [key, was] of baselineByKey) {
    const now = afterByKey.get(key) ?? [];
    const passedNow = now.filter((t) => t.status === "passed").length;
    if (passedNow >= was.length) {
      continue;
    }
    const example = was[0] as TestCaseResult;
    if (now.length === 0) {
      missing.push(example);
    } else {
      notPassed.push(example);
    }
  }
  if (missing.length > 0) {
    return result("P3", false, `something else broke: ${missing.length} test(s) that passed before are missing now, for example ${show(missing, 1)}`);
  }
  if (notPassed.length > 0) {
    const status = afterByKey.get(keyOf(notPassed[0] as TestCaseResult))?.find((t) => t.status !== "passed")?.status ?? "not passed";
    return result("P3", false, `something else broke: ${notPassed.length} test(s) that passed before no longer pass (${status}), for example ${show(notPassed, 1)}`);
  }

  const allowedFiles = new Set([...baseline.files.map((f) => f.file), ...tests.map((t) => t.file)]);
  const stray = after.tests.filter((t) => !allowedFiles.has(t.file));
  if (stray.length > 0) {
    return result("P3", false, `something else broke: tests ran in a file that neither the baseline nor the test patch has: ${show(stray, 1)}`);
  }

  const basePassed = count(baseline, "passed");
  const afterPassed = count(after, "passed");
  if (afterPassed < basePassed + tests.length) {
    return result("P3", false, `something else broke: ${afterPassed} tests pass, fewer than the ${basePassed} of the baseline plus ${tests.length} new`);
  }
  return result("P3", true, `${afterPassed} tests pass: the ${basePassed} of the baseline and ${tests.length} new`);
}

/**
 * The control for P1: the same full suite, run again at `B + T` without the fix, must show the test that was
 * red in P1 red again, by assertion, and every test that passed in the baseline passing again. It is
 * reported as P1, so a test that was red once (a marker file, a clock, the order of files, a lone run
 * against a full one) and passes on the second try without any fix is rejected as unreliable.
 * The reason says the test or the suite is unreliable, not that the fix is wrong.
 */
export function p1Control(baseline: TestRun, control: TestRun, red: readonly TestCaseResult[]): RuleResult {
  const bad = unusable(control, "the control run without the fix");
  if (bad !== undefined) {
    return result("P1", false, `red once, but it could not be confirmed that the test is reliable: ${bad}`);
  }
  const failedByAssertion = new Map<string, number>();
  for (const test of control.tests) {
    if (test.status === "failed" && test.failure?.kind === "assertion") {
      failedByAssertion.set(keyOf(test), (failedByAssertion.get(keyOf(test)) ?? 0) + 1);
    }
  }
  const notRedAgain: TestCaseResult[] = [];
  for (const test of red) {
    const left = failedByAssertion.get(keyOf(test)) ?? 0;
    if (left > 0) {
      failedByAssertion.set(keyOf(test), left - 1);
    } else {
      notRedAgain.push(test);
    }
  }
  if (notRedAgain.length > 0) {
    return result("P1", false, `the test is unreliable, not the fix: it was red in the first run but is not red by assertion when the whole suite runs again without the fix: ${show(notRedAgain, 1)}. Write a test that fails every time on the unfixed code`);
  }
  const wasPassing = new Map<string, number>();
  for (const test of baseline.tests.filter((t) => t.status === "passed")) {
    wasPassing.set(keyOf(test), (wasPassing.get(keyOf(test)) ?? 0) + 1);
  }
  const passingNow = new Map<string, number>();
  for (const test of control.tests.filter((t) => t.status === "passed")) {
    passingNow.set(keyOf(test), (passingNow.get(keyOf(test)) ?? 0) + 1);
  }
  const flaky: { file: string; name: string }[] = [];
  for (const [key, count] of wasPassing) {
    if ((passingNow.get(key) ?? 0) < count) {
      const [file = "", name = ""] = key.split("\0");
      flaky.push({ file, name });
    }
  }
  if (flaky.length > 0) {
    return result("P1", false, `the suite is unreliable, not the fix: ${flaky.length} test(s) that passed in the baseline do not pass when the suite runs again with only the test patch, for example ${show(flaky, 1)}`);
  }
  return result("P1", true, "red again without the fix, and the rest of the suite is unchanged");
}

/** Joins the first P1 result (red before the fix) with its control: one P1 in the verdict, passing only if both pass. */
export function mergeP1(first: RuleResult, control: RuleResult): RuleResult {
  if (!first.pass) {
    return first;
  }
  if (!control.pass) {
    return control;
  }
  return result("P1", true, `${first.detail}; ${control.detail}`, first.evidence);
}

/** P4: no tampering; `violations` come from both tamper checks. */
export function p4(violations: readonly Violation[]): RuleResult {
  if (violations.length === 0) {
    return result("P4", true, "no tampering found in the test patch or the fix");
  }
  const first = violations[0] as Violation;
  const more = violations.length > 1 ? ` (and ${violations.length - 1} more)` : "";
  return result("P4", false, `${first.message}${more}`, violations.map((v) => `${v.rule}: ${v.message}`).join("\n"));
}

export interface VerdictInfo {
  readonly redOutput?: string;
  readonly baselinePassed?: number;
  readonly afterPassed?: number;
  readonly newTests?: number;
}

export const REQUIRED: readonly RuleId[] = ["P0", "P1", "P2", "P3", "P4", "P5"];

/**
 * Builds the verdict. Accepted only when every rule P0 to P5 has a result, exactly one each, and all pass:
 * a rule that was not run is not a pass.
 */
export function verdict(attempt: number, results: readonly RuleResult[], info: VerdictInfo = {}): ProofVerdict {
  const rules = [...results].sort((a, b) => compareCodeUnits(a.id, b.id));
  const firstFailing = rules.find((r) => !r.pass || (r.notChecked === true && r.id !== "P5"));
  const absent = REQUIRED.filter((id) => rules.filter((r) => r.id === id).length !== 1);
  let accepted = firstFailing === undefined && absent.length === 0;
  let reason = "proven";
  if (firstFailing !== undefined) {
    reason = `${firstFailing.id}: ${firstFailing.detail}`;
  } else if (absent.length > 0) {
    accepted = false;
    reason = `no result for rule ${absent.join(", ")}`;
  }
  return {
    accepted,
    attempt,
    rules,
    reason,
    redOutput: (info.redOutput ?? "").slice(0, MAX_EVIDENCE),
    counts: { baselinePassed: info.baselinePassed ?? 0, afterPassed: info.afterPassed ?? 0, newTests: info.newTests ?? 0 },
  };
}
