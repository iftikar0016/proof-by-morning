import type { TestCaseResult, TestRun, TestStatus } from "../../src/ports/testbox.js";

/** `[file, name, status]`, or `[file, name, "failed", "assertion" | "error"]`. */
export type Row = readonly [file: string, name: string, status: TestStatus, kind?: "assertion" | "error"];

export function test(row: Row): TestCaseResult {
  const [file, name, status, kind] = row;
  return status === "failed" ? { file, name, status, failure: { kind: kind ?? "assertion", message: `${kind === "error" ? "TypeError: x" : "AssertionError: expected 1 to be 2"} in ${name}` } } : { file, name, status };
}

/**
 * A finished run built from rows. `ok` is true when nothing failed unless given; files are the files of the
 * rows unless given (a name, or an object with a `loadError`).
 */
export function run(rows: readonly Row[], extra: Partial<Omit<TestRun, "files">> & { files?: readonly (string | { file: string; loadError?: string })[] } = {}): TestRun {
  const tests = rows.map(test);
  const { files, ...rest } = extra;
  const names = files ?? [...new Set(rows.map((r) => r[0]))];
  return {
    ok: tests.every((t) => t.status !== "failed"),
    timedOut: false,
    files: names.map((entry) => (typeof entry === "string" ? { file: entry } : entry)),
    tests,
    ...rest,
  };
}
