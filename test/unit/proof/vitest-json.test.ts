import { describe, expect, it } from "vitest";
import { classifyFailure, cleanText, looksLikeTestPath, parseVitestJson } from "../../../src/proof/vitest-json.js";
import { RECORDED_ROOT, recordedReport } from "../../helpers/vitest-reports.js";

const parse = (name: string) => parseVitestJson(recordedReport(name), { root: RECORDED_ROOT });

interface Row {
  readonly name: string;
  readonly ok: boolean;
  readonly files: readonly { file: string; loadError?: string }[];
  readonly tests: readonly [file: string, name: string, status: string, kind?: string][];
}

// Each row is checked against a report recorded from a real run of the Vitest in this repository.
const ROWS: readonly Row[] = [
  {
    name: "passing-suite",
    ok: true,
    files: [{ file: "test/math.test.ts" }, { file: "test/other.test.ts" }],
    tests: [
      ["test/math.test.ts", "add adds", "passed"],
      ["test/math.test.ts", "add adds negatives", "passed"],
      ["test/other.test.ts", "is true", "passed"],
    ],
  },
  {
    name: "assertion-failure",
    ok: false,
    files: [{ file: "test/math.test.ts" }],
    tests: [
      ["test/math.test.ts", "add adds", "failed", "assertion"],
      ["test/math.test.ts", "add returns a number", "passed"],
    ],
  },
  {
    name: "thrown-from-source",
    ok: false,
    files: [{ file: "test/parse.test.ts" }],
    tests: [["test/parse.test.ts", "parses an empty string as zero", "failed", "assertion"]],
  },
  {
    name: "thrown-from-test-file",
    ok: false,
    files: [{ file: "test/math.test.ts" }],
    tests: [["test/math.test.ts", "calls something that is not a function", "failed", "error"]],
  },
  {
    name: "timeout",
    ok: false,
    files: [{ file: "test/slow.test.ts" }],
    tests: [["test/slow.test.ts", "waits too long", "failed", "error"]],
  },
  {
    name: "spec-layout",
    ok: false,
    files: [{ file: "src/slug.spec.ts" }],
    tests: [
      ["src/slug.spec.ts", "slug spaces uses dashes", "failed", "assertion"],
      ["src/slug.spec.ts", "slug lower-cases", "passed"],
      ["src/slug.spec.ts", "slug is skipped", "skipped"],
      ["src/slug.spec.ts", "slug handles unicode", "todo"],
    ],
  },
  {
    name: "same-name-in-two-files",
    ok: false,
    files: [{ file: "src/a.spec.ts" }, { file: "src/b.spec.ts" }],
    tests: [
      ["src/a.spec.ts", "works", "passed"],
      ["src/b.spec.ts", "works", "failed", "assertion"],
    ],
  },
];

describe("parseVitestJson on recorded Vitest output", () => {
  it.each(ROWS)("$name", (row) => {
    const run = parse(row.name);
    expect(run.problem).toBeUndefined();
    expect(run.ok).toBe(row.ok);
    expect(run.timedOut).toBe(false);
    expect(run.files).toEqual(row.files);
    expect(run.tests.map((t) => [t.file, t.name, t.status, ...(t.failure === undefined ? [] : [t.failure.kind])])).toEqual(row.tests);
  });

  it("load-error: the file that cannot be imported has a loadError and no tests, the other file is fine", () => {
    const run = parse("load-error");
    expect(run.ok).toBe(false);
    expect(run.problem).toBeUndefined();
    expect(run.files).toEqual([
      { file: "test/broken.test.ts", loadError: "Cannot find module './missing.js' imported from /work/test/broken.test.ts" },
      { file: "test/fine.test.ts" },
    ]);
    expect(run.tests.map((t) => [t.file, t.status])).toEqual([["test/fine.test.ts", "passed"]]);
  });

  it("the failure message is the first line of Vitest's own message, cleaned", () => {
    const run = parse("assertion-failure");
    expect(run.tests[0]?.failure?.message.split("\n")[0]).toBe("AssertionError: expected 4 to be 3 // Object.is equality");
  });

  it("the timeout is an error, not an assertion, although Vitest's own frames are in node_modules", () => {
    const failure = parse("timeout").tests[0]?.failure;
    expect(failure?.kind).toBe("error");
    expect(failure?.message).toContain("Test timed out in 100ms");
  });
});

interface RawReport {
  numTotalTests: number;
  numPassedTests: number;
  numFailedTests: number;
  numPendingTests: number;
  success: boolean;
  testResults: { name: string; status: string; message: string; assertionResults: { status: string }[] }[];
}

const at = <T>(list: readonly T[], index: number): T => list[index] as T;

/** A recorded report with `change` applied to its parsed JSON, as text. */
function mutated(name: string, change: (report: RawReport) => void): string {
  const report = JSON.parse(recordedReport(name)) as RawReport;
  change(report);
  return JSON.stringify(report);
}

describe("parseVitestJson fails closed", () => {
  const BAD_TEXT: readonly [string, string][] = [
    ["an empty file", ""],
    ["text that is not JSON", "this is not json"],
    ["a JSON array", "[]"],
    ["null", "null"],
    ["an empty object", "{}"],
    ["a report cut short", recordedReport("passing-suite").slice(0, 200)],
  ];
  it.each(BAD_TEXT)("%s gives a problem and ok false, and never throws", (_label, text) => {
    const run = parseVitestJson(text, { root: RECORDED_ROOT });
    expect(run.ok).toBe(false);
    expect(run.problem).toBeTypeOf("string");
    expect(run.tests).toEqual([]);
  });

  const CASES: readonly [string, string, (report: RawReport) => void, RegExp][] = [
    ["an unknown test status", "passing-suite", (r) => (at(at(r.testResults, 0).assertionResults, 0).status = "mostly-passed"), /unknown status "mostly-passed"/],
    ["an unknown file status", "passing-suite", (r) => (at(r.testResults, 0).status = "great"), /unknown status "great"/],
    ["totals that do not match the tests listed", "passing-suite", (r) => (r.numPassedTests = 30), /totals do not match/],
    ["a total that hides a test", "passing-suite", (r) => (r.numTotalTests = 2), /totals do not match/],
    ["success true although a test failed", "assertion-failure", (r) => (r.success = true), /success flag disagrees/],
    ["success false although everything passed", "passing-suite", (r) => (r.success = false), /success flag disagrees/],
    ["a file outside the worktree", "passing-suite", (r) => (at(r.testResults, 0).name = "/etc/passwd"), /outside the worktree/],
    ["a file reached through ..", "passing-suite", (r) => (at(r.testResults, 0).name = "/work/../elsewhere/a.test.ts"), /outside the worktree/],
    ["a missing field", "passing-suite", (r) => delete (r as Partial<RawReport>).numTotalTests, /shape/],
    ["a text where a number belongs", "passing-suite", (r) => ((r as unknown as Record<string, unknown>).numFailedTests = "0"), /shape/],
  ];
  it.each(CASES)("%s", (_label, name, change, problem) => {
    const run = parseVitestJson(mutated(name, change), { root: RECORDED_ROOT });
    expect(run.ok).toBe(false);
    expect(run.problem).toMatch(problem);
  });

  it("a report that is too big for what it claims is refused", () => {
    const run = parseVitestJson(mutated("passing-suite", (r) => (r.numTotalTests = 10_000_000)), { root: RECORDED_ROOT });
    expect(run.problem).toMatch(/too big/);
  });

  it("a pending or disabled test counts as skipped, never as passed", () => {
    for (const status of ["pending", "disabled"]) {
      const text = mutated("passing-suite", (r) => {
        at(at(r.testResults, 0).assertionResults, 0).status = status;
        r.numPassedTests -= 1;
        r.numPendingTests += 1;
      });
      const run = parseVitestJson(text, { root: RECORDED_ROOT });
      expect(run.problem).toBeUndefined();
      expect(run.tests[0]?.status).toBe("skipped");
    }
  });

  it("a file that failed without a message and without a failed test still has a load error", () => {
    const text = mutated("passing-suite", (r) => (at(r.testResults, 1).status = "failed"));
    const run = parseVitestJson(text, { root: RECORDED_ROOT });
    // success is true but a file failed: that is a disagreement too, so the run is refused outright.
    expect(run.ok).toBe(false);
    expect(run.problem ?? run.files.find((f) => f.loadError !== undefined)?.loadError).toBeTypeOf("string");
  });

  it("a message on a file that passed is a load error (a hook or suite failed)", () => {
    const text = mutated("passing-suite", (r) => (at(r.testResults, 1).message = "afterAll hook failed"));
    const run = parseVitestJson(text, { root: RECORDED_ROOT });
    expect(run.ok).toBe(false);
  });

  it("works for a root with a trailing slash and ignores nothing about files in other folders of the worktree", () => {
    expect(parseVitestJson(recordedReport("passing-suite"), { root: "/work/" }).ok).toBe(true);
  });
});

interface Entry {
  name: string;
  status: string;
  message: string;
  assertionResults: { fullName: string; status: string; failureMessages: string[] }[];
}

function joined(entries: Entry[], totals: { total: number; passed: number; failed: number; pending: number; todo: number }, success: boolean): string {
  return JSON.stringify({
    numTotalTests: totals.total,
    numPassedTests: totals.passed,
    numFailedTests: totals.failed,
    numPendingTests: totals.pending,
    numTodoTests: totals.todo,
    success,
    testResults: entries,
  });
}

const test = (fullName: string, status: string): Entry["assertionResults"][number] => ({ fullName, status, failureMessages: status === "failed" ? ["AssertionError: expected 1 to be 2"] : [] });
const entry = (assertionResults: Entry["assertionResults"], message = ""): Entry => ({ name: "/work/src/api/extract.spec.ts", status: "passed", message, assertionResults });

describe("parseVitestJson joins the entries of one file (typecheck on)", () => {
  const opts = { root: "/work" };

  it("keeps the tests of both entries under one file", () => {
    const text = joined([entry([test("a", "passed")]), entry([test("src/api/extract.spec.ts > a", "passed")])], { total: 2, passed: 2, failed: 0, pending: 0, todo: 0 }, true);
    const run = parseVitestJson(text, opts);
    expect(run.problem).toBeUndefined();
    expect(run.ok).toBe(true);
    expect(run.files).toEqual([{ file: "src/api/extract.spec.ts" }]);
    expect(run.tests.map((t) => t.name)).toEqual(["a", "src/api/extract.spec.ts > a"]);
  });

  it("a test that comes twice counts once with the worse status, and the report's own totals decide", () => {
    const text = joined([entry([test("a", "passed"), test("b", "skipped")]), entry([test("a", "failed"), test("b", "passed")])], { total: 4, passed: 2, failed: 1, pending: 1, todo: 0 }, false);
    const run = parseVitestJson(text, opts);
    expect(run.problem).toBeUndefined();
    expect(run.ok).toBe(false);
    expect(run.tests.map((t) => [t.name, t.status])).toEqual([
      ["a", "failed"],
      ["b", "skipped"],
    ]);
    expect(run.tests[0]?.failure?.kind).toBe("assertion");
  });

  it("a failure in the first entry is not hidden by a pass in the second", () => {
    const text = joined([entry([test("a", "failed")]), entry([test("a", "passed")])], { total: 2, passed: 1, failed: 1, pending: 0, todo: 0 }, false);
    const run = parseVitestJson(text, opts);
    expect(run.tests.map((t) => t.status)).toEqual(["failed"]);
    expect(run.ok).toBe(false);
  });

  it("a report whose totals are those of the joined list, not of what it lists, is refused", () => {
    const text = joined([entry([test("a", "passed")]), entry([test("a", "failed")])], { total: 1, passed: 0, failed: 1, pending: 0, todo: 0 }, false);
    expect(parseVitestJson(text, opts).problem).toMatch(/totals do not match/);
  });

  it("a load error in any entry is a load error of the file", () => {
    const text = joined([entry([test("a", "passed")]), entry([], "typecheck crashed")], { total: 1, passed: 1, failed: 0, pending: 0, todo: 0 }, false);
    const run = parseVitestJson(text, opts);
    expect(run.ok).toBe(false);
    expect(run.files).toEqual([{ file: "src/api/extract.spec.ts", loadError: "typecheck crashed" }]);
  });

  it("an unknown status in the second entry is still refused", () => {
    const text = joined([entry([test("a", "passed")]), entry([test("b", "odd")])], { total: 2, passed: 1, failed: 0, pending: 0, todo: 0 }, true);
    expect(parseVitestJson(text, opts).problem).toMatch(/unknown status/);
  });
});

describe("classifyFailure", () => {
  const ctx = { root: "/repo", isTestFile: (rel: string) => rel === "test/a.test.ts" };
  const at = (path: string): string => `    at fn (${path}:1:2)`;
  const ROWS: readonly [string, string[], "assertion" | "error"][] = [
    ["AssertionError first line", ["AssertionError: expected 1 to be 2\n" + at("/repo/test/a.test.ts")], "assertion"],
    ["node assert module", ["AssertionError [ERR_ASSERTION]: no\n" + at("/repo/test/a.test.ts")], "assertion"],
    ["a message that starts with expected", ["expected 1 to be 2\n" + at("/repo/test/a.test.ts")], "assertion"],
    ["Error: expected ... thrown in the test file", ["Error: expected 1 to be 2\n" + at("/repo/test/a.test.ts")], "error"],
    ["TypeError in the test file", ["TypeError: x is not a function\n" + at("/repo/test/a.test.ts")], "error"],
    ["Error thrown from a source file", ["Error: boom\n" + at("/repo/src/a.ts") + "\n" + at("/repo/test/a.test.ts")], "assertion"],
    ["a source file addressed as a file URL", ["Error: boom\n    at file:///repo/src/a.ts:3:4"], "assertion"],
    ["a path with a space as a file URL", ["Error: boom\n    at file:///repo/src/my%20file.ts:3:4"], "assertion"],
    ["an async frame", ["Error: boom\n    at async /repo/src/a.ts:3:4"], "assertion"],
    ["node_modules frames first, then the test file", ["TypeError: bad\n" + at("/repo/node_modules/lib/x.js") + "\n" + at("/repo/test/a.test.ts")], "error"],
    ["node_modules frames first, then source", ["Error: bad\n" + at("/repo/node_modules/lib/x.js") + "\n" + at("/repo/src/a.ts")], "assertion"],
    ["a helper in a test folder that is not in the report", ["Error: bad\n" + at("/repo/test/helpers/h.ts")], "error"],
    ["a *.spec.ts file that is not in the report", ["Error: bad\n" + at("/repo/src/b.spec.ts")], "error"],
    ["only frames outside the repository", ["Error: bad\n    at node:internal/x:1:1\n    at new Promise (<anonymous>)\n" + at("/other/src/a.ts")], "error"],
    ["no stack at all", ["Error: bad"], "error"],
    ["no message at all", [], "error"],
    ["only the first message counts", ["TypeError: first\n" + at("/repo/test/a.test.ts"), "AssertionError: second"], "error"],
  ];
  it.each(ROWS)("%s", (_label, messages, kind) => {
    expect(classifyFailure(messages, ctx).kind).toBe(kind);
  });

  it("cuts a long message and strips colour codes", () => {
    const long = `AssertionError: \u001b[31m${"x".repeat(10_000)}\u001b[39m`;
    const { message } = classifyFailure([long], ctx);
    expect(message.length).toBeLessThan(4100);
    expect(message).not.toContain("\u001b");
  });
});

describe("small helpers", () => {
  it("cleanText drops colour codes and control characters but keeps newlines and tabs", () => {
    expect(cleanText("a\u001b[1;31mb\u001b[0m\u0000c\u0007d\te\nf\u007f")).toBe("abcd\te\nf");
    expect(cleanText("\u001b[")).toBe("");
  });

  it.each([
    ["src/a.test.ts", true],
    ["src/a.spec.tsx", true],
    ["test/helpers/x.ts", true],
    ["a/__tests__/x.ts", true],
    ["a/__mocks__/x.ts", true],
    ["src/a.ts", false],
    ["src/testing.ts", false],
    ["src/contest/a.ts", false],
  ])("looksLikeTestPath(%s) is %s", (path, expected) => {
    expect(looksLikeTestPath(path)).toBe(expected);
  });
});
