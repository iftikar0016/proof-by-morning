import { describe, expect, it } from "vitest";
import { mergeP1, newTests, p0, p1, p1Control, p2, p3, p4, P5_DISABLED_DETAIL, ruleLabel, verdict } from "../../../src/proof/rules.js";
import type { RuleResult } from "../../../src/proof/rules.js";
import type { Violation } from "../../../src/proof/tamper.js";
import { run } from "../../helpers/runs.js";
import type { Row } from "../../helpers/runs.js";

const A = "test/a.test.ts";
const NEW = "test/new.test.ts";
const BASE: readonly Row[] = [
  [A, "one", "passed"],
  [A, "two", "passed"],
  [A, "three", "passed"],
];
const baseline = run(BASE);

describe("P5 when SonarQube is disabled", () => {
  const pass = (id: RuleResult["id"]): RuleResult => ({ id, pass: true, detail: "ok" });
  const notChecked: RuleResult = { id: "P5", pass: true, notChecked: true, detail: P5_DISABLED_DETAIL };

  it("says not checked, never pass", () => {
    expect(P5_DISABLED_DETAIL).toBe("not checked: SonarQube is disabled in the config");
    expect(ruleLabel(notChecked)).toBe("not checked");
    expect(ruleLabel(pass("P1"))).toBe("pass");
    expect(ruleLabel({ id: "P1", pass: false, detail: "x" })).toBe("FAIL");
  });

  it("does not block a proof, which is accepted with the rule kept as not checked", () => {
    const proof = verdict(1, [pass("P0"), pass("P1"), pass("P2"), pass("P3"), pass("P4"), notChecked]);
    expect(proof.accepted).toBe(true);
    expect(proof.rules.find((r) => r.id === "P5")).toEqual(notChecked);
  });

  it("is allowed for P5 only: any other rule that claims it was not checked rejects the proof", () => {
    const proof = verdict(1, [pass("P0"), { ...pass("P1"), notChecked: true }, pass("P2"), pass("P3"), pass("P4"), pass("P5")]);
    expect(proof.accepted).toBe(false);
    expect(proof.reason).toMatch(/^P1:/);
  });
});

describe("P0: the baseline is green", () => {
  it("passes a green suite and says how many tests pass", () => {
    const result = p0(baseline);
    expect(result).toMatchObject({ id: "P0", pass: true });
    expect(result.detail).toContain("3 test(s) pass");
  });

  it("passes skipped and todo tests as long as something passed", () => {
    expect(p0(run([...BASE, [A, "later", "skipped"], [A, "idea", "todo"]])).pass).toBe(true);
  });

  const BAD: readonly [string, ReturnType<typeof run>, RegExp][] = [
    ["a failed test", run([...BASE, [A, "four", "failed"]]), /baseline red: 1 test\(s\) fail/],
    ["a load error", run(BASE, { ok: false, files: [{ file: A, loadError: "Cannot find module" }] }), /failed to load/],
    ["a timeout", run(BASE, { ok: false, timedOut: true }), /timed out/],
    ["an unreadable report", { ok: false, timedOut: false, files: [], tests: [], problem: "report is not valid JSON" }, /not usable: report is not valid JSON/],
    ["a process that did not exit 0 although nothing failed", run(BASE, { ok: false }), /did not exit 0/],
    ["no test at all", run([]), /no test passed/],
    ["only skipped tests", run([[A, "one", "skipped"], [A, "two", "todo"]]), /no test passed/],
  ];
  it.each(BAD)("fails closed on %s", (_label, input, detail) => {
    const result = p0(input);
    expect(result.pass).toBe(false);
    expect(result.detail).toMatch(detail);
  });
});

describe("newTests", () => {
  it("lists the tests in the files the patch touches", () => {
    const after = run([...BASE, [NEW, "fresh", "failed"]]);
    expect(newTests([NEW], after).map((t) => t.name)).toEqual(["fresh"]);
  });

  it("with a baseline, tests the file already had are not new, but a new test appended to it is", () => {
    const after = run([...BASE, [A, "four", "failed"]]);
    expect(newTests([A], after, baseline).map((t) => t.name)).toEqual(["four"]);
    expect(newTests([A], after).map((t) => t.name)).toEqual(["one", "two", "three", "four"]);
  });

  it("matches by file and name together: the same name in another file is a new test", () => {
    const after = run([...BASE, [NEW, "one", "passed"]]);
    expect(newTests([NEW], after, baseline).map((t) => [t.file, t.name])).toEqual([[NEW, "one"]]);
  });

  it("counts duplicates: a second test with an old name in the same file is new", () => {
    const after = run([...BASE, [A, "one", "failed"]]);
    expect(newTests([A], after, baseline).map((t) => [t.name, t.status])).toEqual([["one", "failed"]]);
  });

  it("is empty when the patch touches no file that ran", () => {
    expect(newTests(["test/other.test.ts"], baseline, baseline)).toEqual([]);
    expect(newTests([], baseline)).toEqual([]);
  });
});

describe("P1: red before the fix", () => {
  const touched = [NEW];
  const red = run([[NEW, "fresh", "failed", "assertion"]]);

  it("passes when a new test fails by assertion", () => {
    const result = p1(red, newTests([NEW], red), touched);
    expect(result.pass).toBe(true);
    expect(result.evidence).toContain("AssertionError");
  });

  it("passes when one of several new tests fails by assertion", () => {
    const mixed = run([[NEW, "a", "passed"], [NEW, "b", "failed", "error"], [NEW, "c", "failed", "assertion"]]);
    expect(p1(mixed, newTests([NEW], mixed), touched).pass).toBe(true);
  });

  const BAD: readonly [string, ReturnType<typeof run>, RegExp][] = [
    ["a new test that passes already", run([[NEW, "fresh", "passed"]]), /do not fail/],
    ["a new test that fails with an error, not an assertion", run([[NEW, "fresh", "failed", "error"]]), /fail with an error, not an assertion/],
    ["a skipped new test", run([[NEW, "fresh", "skipped"]]), /do not fail/],
    ["a todo new test", run([[NEW, "fresh", "todo"]]), /do not fail/],
    ["a file that did not load", run([], { ok: false, files: [{ file: NEW, loadError: "SyntaxError" }] }), /failed to load/],
    ["a load error in a file that is not new", run([[NEW, "fresh", "failed", "assertion"]], { ok: false, files: [{ file: NEW }, { file: A, loadError: "boom" }] }), /failed to load/],
    ["a timeout", run([[NEW, "fresh", "failed", "assertion"]], { ok: false, timedOut: true }), /timed out/],
    ["an unreadable report", { ok: false, timedOut: false, files: [], tests: [], problem: "no report was written" }, /not usable/],
    ["a run with no tests", run([], { files: [NEW] }), /adds no test case that ran/],
  ];
  it.each(BAD)("fails closed on %s", (_label, input, detail) => {
    const result = p1(input, newTests([NEW], input), touched);
    expect(result.pass).toBe(false);
    expect(result.detail).toMatch(detail);
  });

  it("fails when a file of the test patch did not run, even if another new test is red", () => {
    const input = run([[NEW, "fresh", "failed", "assertion"]]);
    const result = p1(input, newTests([NEW], input), [NEW, "test/second.test.ts"]);
    expect(result.pass).toBe(false);
    expect(result.detail).toMatch(/test\/second\.test\.ts was not run/);
  });
});

describe("P2: green after the fix", () => {
  const redBefore = [{ file: NEW, name: "fresh", status: "failed" as const, failure: { kind: "assertion" as const, message: "x" } }];
  const green = run([...BASE, [NEW, "fresh", "passed"]]);

  it("passes when every new test passes", () => {
    expect(p2(green, newTests([NEW], green), redBefore).pass).toBe(true);
  });

  const BAD: readonly [string, ReturnType<typeof run>, RegExp][] = [
    ["a new test that still fails", run([...BASE, [NEW, "fresh", "failed"]]), /fresh is failed/],
    ["a new test that is skipped now", run([...BASE, [NEW, "fresh", "skipped"]]), /is skipped/],
    ["one new test of two failing", run([...BASE, [NEW, "fresh", "passed"], [NEW, "other", "failed"]]), /other is failed/],
    ["a timeout", run([...BASE, [NEW, "fresh", "passed"]], { ok: false, timedOut: true }), /timed out/],
    ["a problem with the report", { ok: false, timedOut: false, files: [], tests: [], problem: "report is not valid JSON" }, /not usable/],
    ["a load error", run([...BASE, [NEW, "fresh", "passed"]], { ok: false, files: [{ file: NEW, loadError: "x" }] }), /failed to load/],
    ["no new test at all", run(BASE), /no new test case ran/],
  ];
  it.each(BAD)("fails closed on %s", (_label, input, detail) => {
    const result = p2(input, newTests([NEW], input), redBefore);
    expect(result.pass).toBe(false);
    expect(result.detail).toMatch(detail);
  });

  it("fails when the test that was red is gone and another passes under a new name", () => {
    const renamed = run([...BASE, [NEW, "fresh (1)", "passed"]]);
    const result = p2(renamed, newTests([NEW], renamed), redBefore);
    expect(result.pass).toBe(false);
    expect(result.detail).toMatch(/was red/);
  });
});

describe("P3: nothing else broke", () => {
  const added: readonly Row[] = [[NEW, "fresh", "passed"]];
  const after = run([...BASE, ...added]);
  const fresh = newTests([NEW], after);

  it("passes when everything from the baseline passes and the new test too", () => {
    expect(p3(baseline, after, fresh)).toMatchObject({ pass: true });
  });

  it("passes when the fix makes more tests pass than the baseline had, in any file", () => {
    const more = run([...BASE, [A, "bonus", "passed"], ...added]);
    expect(p3(baseline, more, newTests([NEW], more)).pass).toBe(true);
  });

  const BAD: readonly [string, ReturnType<typeof run>, RegExp][] = [
    ["a test that passed before and went missing", run([[A, "one", "passed"], [A, "two", "passed"], ...added]), /missing now.*three/],
    ["a whole file that went missing", run(added, { files: [NEW] }), /missing now/],
    ["a test that became skipped", run([[A, "one", "passed"], [A, "two", "passed"], [A, "three", "skipped"], ...added]), /no longer pass \(skipped\).*three/],
    ["a test that became todo", run([[A, "one", "passed"], [A, "two", "passed"], [A, "three", "todo"], ...added]), /no longer pass \(todo\)/],
    ["a test that fails now", run([...BASE.slice(0, 2), [A, "three", "failed"], ...added]), /1 test\(s\) fail after the fix/],
    ["a load error", run([...BASE, ...added], { ok: false, files: [{ file: A, loadError: "x" }] }), /failed to load/],
    ["a timeout", run([...BASE, ...added], { ok: false, timedOut: true }), /timed out/],
    ["an exit code that is not 0", run([...BASE, ...added], { ok: false }), /did not exit 0/],
    ["a problem with the report", { ok: false, timedOut: false, files: [], tests: [], problem: "no report was written" }, /not usable/],
    ["tests in a file that nobody added", run([...BASE, ...added, ["src/sneaky.spec.ts", "free pass", "passed"]]), /neither the baseline nor the test patch has: src\/sneaky\.spec\.ts/],
  ];
  it.each(BAD)("fails closed on %s", (_label, input, detail) => {
    const result = p3(baseline, input, newTests([NEW], input));
    expect(result.pass).toBe(false);
    expect(result.detail).toMatch(detail);
  });

  it("catches a lower pass count: a new file that shows the old test names under another file name", () => {
    // The old file lost "three"; a new file has a test with the same name. Matching by name alone would pass this.
    const tricked = run([[A, "one", "passed"], [A, "two", "passed"], [NEW, "three", "passed"], [NEW, "fresh", "passed"]]);
    const result = p3(baseline, tricked, newTests([NEW], tricked));
    expect(result.pass).toBe(false);
    expect(result.detail).toMatch(/missing now.*test\/a\.test\.ts > three/);
  });

  it("catches duplicates: two tests of one name in the baseline need two passes after the fix", () => {
    const twin = run([[A, "dup", "passed"], [A, "dup", "passed"]]);
    const dropped = run([[A, "dup", "passed"], [NEW, "fresh", "passed"]]);
    expect(p3(twin, dropped, newTests([NEW], dropped)).pass).toBe(false);
    const kept = run([[A, "dup", "passed"], [A, "dup", "passed"], [NEW, "fresh", "passed"]]);
    expect(p3(twin, kept, newTests([NEW], kept)).pass).toBe(true);
  });

  it("catches a pass count below baseline plus new tests", () => {
    // Same names pass, but the new test is one the file already had under that name: it is not a new pass.
    const sameNames = run([...BASE]);
    const result = p3(baseline, sameNames, [{ file: NEW, name: "fresh", status: "passed" }]);
    expect(result.pass).toBe(false);
    expect(result.detail).toMatch(/fewer than the 3 of the baseline plus 1 new/);
  });

  it("does not use a baseline that is itself unusable", () => {
    expect(p3(run([...BASE, [A, "four", "failed"]]), after, fresh).pass).toBe(false);
    expect(p3({ ok: false, timedOut: false, files: [], tests: [], problem: "bad" }, after, fresh).pass).toBe(false);
  });
});

describe("P1 control: red again without the fix", () => {
  const redTest = { file: NEW, name: "fresh", status: "failed" as const, failure: { kind: "assertion" as const, message: "AssertionError" } };
  const again = (rows: readonly Row[], extra: Parameters<typeof run>[1] = {}) => p1Control(baseline, run([...BASE, ...rows], extra), [redTest]);

  it("passes when the red test is red by assertion again and the baseline tests pass again", () => {
    const result = again([[NEW, "fresh", "failed", "assertion"]]);
    expect(result).toMatchObject({ id: "P1", pass: true });
    expect(result.detail).toContain("red again without the fix");
  });

  const UNRELIABLE: readonly [string, readonly Row[], RegExp][] = [
    ["the test passes this time (a marker file, a clock, a lone run)", [[NEW, "fresh", "passed"]], /the test is unreliable, not the fix: .*fresh/],
    ["the test is missing this time", [], /the test is unreliable, not the fix/],
    ["the test fails with an error this time, not an assertion", [[NEW, "fresh", "failed", "error"]], /the test is unreliable, not the fix/],
    ["the test is skipped this time", [[NEW, "fresh", "skipped"]], /the test is unreliable, not the fix/],
  ];
  it.each(UNRELIABLE)("rejects when %s", (_label, rows, detail) => {
    const result = again(rows);
    expect(result.pass).toBe(false);
    expect(result.id).toBe("P1");
    expect(result.detail).toMatch(detail);
    expect(result.detail).not.toMatch(/the fix is wrong/);
  });

  it("counts duplicates: two red tests of one name need two red tests again", () => {
    const twice = p1Control(baseline, run([...BASE, [NEW, "fresh", "failed", "assertion"]]), [redTest, redTest]);
    expect(twice.pass).toBe(false);
  });

  it("rejects when a test that passed in the baseline does not pass again: the suite is unreliable", () => {
    const flaky = p1Control(baseline, run([[A, "one", "passed"], [A, "two", "passed"], [A, "three", "failed", "error"], [NEW, "fresh", "failed", "assertion"]]), [redTest]);
    expect(flaky.pass).toBe(false);
    expect(flaky.detail).toMatch(/the suite is unreliable, not the fix: 1 test\(s\) that passed in the baseline.*three/);
    const missing = p1Control(baseline, run([[A, "one", "passed"], [NEW, "fresh", "failed", "assertion"]]), [redTest]);
    expect(missing.detail).toMatch(/2 test\(s\) that passed in the baseline/);
  });

  const UNUSABLE: readonly [string, Parameters<typeof run>[1]][] = [
    ["a timeout", { timedOut: true }],
    ["a problem with the report", { problem: "no report was written" }],
    ["a load error", { files: [{ file: NEW, loadError: "x" }] }],
  ];
  it.each(UNUSABLE)("rejects an unusable control run: %s", (_label, extra) => {
    const result = again([[NEW, "fresh", "failed", "assertion"]], extra);
    expect(result.pass).toBe(false);
    expect(result.detail).toMatch(/could not be confirmed that the test is reliable/);
  });

  it("mergeP1 keeps one P1: the first result if it failed, else the control's if it failed, else both joined", () => {
    const first = { id: "P1" as const, pass: true, detail: "red before", evidence: "AssertionError" };
    const control = { id: "P1" as const, pass: true, detail: "red again" };
    expect(mergeP1(first, control)).toEqual({ id: "P1", pass: true, detail: "red before; red again", evidence: "AssertionError" });
    const bad = { id: "P1" as const, pass: false, detail: "unreliable" };
    expect(mergeP1(first, bad)).toBe(bad);
    const failedFirst = { id: "P1" as const, pass: false, detail: "not red" };
    expect(mergeP1(failedFirst, control)).toBe(failedFirst);
  });
});

describe("P4: no tampering", () => {
  const violation: Violation = { path: "package.json", rule: "protected-path", message: "fix changed protected file package.json" };

  it("passes when there is no violation", () => {
    expect(p4([])).toMatchObject({ id: "P4", pass: true });
  });

  it("fails with the first violation's message, counts the others and lists all of them", () => {
    const result = p4([violation, { path: "test/a.test.ts", rule: "test-path", message: "fix changed test file test/a.test.ts" }]);
    expect(result.pass).toBe(false);
    expect(result.detail).toBe("fix changed protected file package.json (and 1 more)");
    expect(result.evidence).toContain("test-path: fix changed test file test/a.test.ts");
  });
});

describe("verdict", () => {
  const ok = (id: RuleResult["id"]): RuleResult => ({ id, pass: true, detail: `${id} fine` });
  const all = (["P0", "P1", "P2", "P3", "P4", "P5"] as const).map(ok);

  it("accepts only when P0 to P5 each have one passing result", () => {
    const v = verdict(2, all, { redOutput: "AssertionError", baselinePassed: 3, afterPassed: 5, newTests: 2 });
    expect(v).toMatchObject({ accepted: true, attempt: 2, reason: "proven", redOutput: "AssertionError", counts: { baselinePassed: 3, afterPassed: 5, newTests: 2 } });
  });

  it("rejects with the first failing rule's id and detail, in rule order", () => {
    const results = [ok("P0"), ok("P1"), { id: "P3" as const, pass: false, detail: "something else broke" }, { id: "P2" as const, pass: false, detail: "not green" }, ok("P4"), ok("P5")];
    const v = verdict(1, results);
    expect(v.accepted).toBe(false);
    expect(v.reason).toBe("P2: not green");
    expect(v.rules.map((r) => r.id)).toEqual(["P0", "P1", "P2", "P3", "P4", "P5"]);
  });

  it("rejects when a rule has no result: a rule that did not run is not a pass", () => {
    for (const missing of ["P0", "P1", "P2", "P3", "P4", "P5"] as const) {
      const v = verdict(1, all.filter((r) => r.id !== missing));
      expect(v.accepted, missing).toBe(false);
      expect(v.reason).toBe(`no result for rule ${missing}`);
    }
    expect(verdict(1, []).accepted).toBe(false);
  });

  it("rejects when a rule appears twice, even if both pass", () => {
    const v = verdict(1, [...all, ok("P2")]);
    expect(v.accepted).toBe(false);
    expect(v.reason).toBe("no result for rule P2");
  });

  it("cuts the red output to 2 KB and has zero counts by default", () => {
    const v = verdict(1, all, { redOutput: "x".repeat(5000) });
    expect(v.redOutput).toHaveLength(2048);
    expect(verdict(1, all).counts).toEqual({ baselinePassed: 0, afterPassed: 0, newTests: 0 });
  });
});
