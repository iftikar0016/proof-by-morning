// What the local box and the Docker box have in common (SPEC 12.4): which `only` paths are allowed, the private folders, and how a
// report written by the code under test is read and judged.
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { TestBoxError } from "../ports/testbox.js";
import type { TestRun } from "../ports/testbox.js";
import { cleanText, parseVitestJson } from "../proof/vitest-json.js";
import { matchesAnyGlob } from "../util/glob.js";

export const MAX_REPORT_BYTES = 64 * 1024 * 1024;

export function failed(problem: string, extra: Partial<TestRun> = {}): TestRun {
  return { ok: false, timedOut: false, files: [], tests: [], problem, ...extra };
}

export function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function checkOnly(only: readonly string[]): string | undefined {
  for (const path of only) {
    const bad =
      path === "" ||
      path.length > 500 ||
      path.startsWith("-") ||
      isAbsolute(path) ||
      path.includes("\0") ||
      path.includes("\n") ||
      path.split(/[\\/]/).includes("..");
    if (bad) {
      return `not a relative test file path: ${JSON.stringify(path.slice(0, 80))}`;
    }
  }
  return undefined;
}

export function privateDir(path: string): string {
  if (!isAbsolute(path)) {
    throw new RangeError(`not an absolute path: ${path}`);
  }
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new RangeError(`${path} is not a real folder`);
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new RangeError(`${path} belongs to another user`);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new RangeError(`${path} is open to other users (mode ${(stat.mode & 0o777).toString(8)})`);
  }
  return realpathSync(path);
}

/** Runs a piece of the box's own set-up; whatever it throws is a `TestBoxError` that names the part. */
export function setup<T>(what: string, action: () => T): T {
  try {
    return action();
  } catch (error) {
    throw new TestBoxError(`${what}: ${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}`, { cause: error });
  }
}

export function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

export interface ReadReportInput {
  readonly reportFile: string;
  /** The folder the file names in the report are relative to, as the test process saw it. */
  readonly root: string;
  readonly code: number | null;
  /** "exited 1", "was killed by SIGKILL"; goes into the problem text. */
  readonly how: string;
  readonly exit: Partial<TestRun>;
  readonly testGlobs: readonly string[] | undefined;
  /** What the test command printed, if the box kept it; the end of it goes with a run whose exit code the report does not explain. */
  readonly output?: string;
}

const MAX_OUTPUT_CHARS = 600;

/** The last 600 characters of `text` without control characters (newlines stay), trimmed. */
export function lastOutput(text: string): string {
  return cleanText(text.slice(-4 * MAX_OUTPUT_CHARS))
    .trim()
    .slice(-MAX_OUTPUT_CHARS)
    .trim();
}

/** Reads the report file and judges it; it counts only if it agrees with the exit code, with itself and with the tests it lists. */
export function readReport(input: ReadReportInput): TestRun {
  const { reportFile, root, code, how, exit, testGlobs: globs } = input;
  let stat;
  try {
    stat = lstatSync(reportFile);
  } catch {
    return failed(`no report was written (the test command ${how})`, exit);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return failed("the report is not a regular file", exit);
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    return failed("the report belongs to another user", exit);
  }
  if (stat.size > MAX_REPORT_BYTES) {
    return failed("the report is too big", exit);
  }
  let text: string;
  try {
    text = readFileSync(reportFile, "utf8");
  } catch {
    // The file was there a moment ago and is not readable now: whoever ran as this user changed it. The code's side.
    return failed("the report could not be read", exit);
  }
  const parsed = parseVitestJson(text, {
    root,
    ...(globs === undefined ? {} : { isTestFile: (rel: string): boolean => matchesAnyGlob(globs, rel) }),
  });
  if (parsed.problem !== undefined) {
    return { ...parsed, ...exit };
  }
  // The exit code and the report must say the same: exit 0 with a failure in the report, or a failing
  // exit with an all-green report, means something other than Vitest wrote one of them.
  if ((code === 0) !== parsed.ok) {
    const printed = input.output === undefined ? "" : lastOutput(input.output);
    return {
      ...parsed,
      ...exit,
      ok: false,
      problem: `the test command ${how} but the report says it ${parsed.ok ? "passed" : "failed"}`,
      ...(parsed.ok && printed !== "" ? { output: printed } : {}),
    };
  }
  return { ...parsed, ...exit };
}
