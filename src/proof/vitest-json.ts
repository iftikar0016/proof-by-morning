import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { TestCaseResult, TestRun, TestStatus } from "../ports/testbox.js";

/**
 * Turns the text of Vitest's JSON reporter file into a `TestRun` (SPEC 4.2, 7.1).
 *
 * The report comes from a process that runs code we do not trust, so this parser never gives the benefit
 * of the doubt: anything it cannot read, anything that disagrees with itself, a status it does not know,
 * a file outside the worktree: all give a run with `ok: false` and a `problem`, never an exception and
 * never a pass.
 */

const MAX_MESSAGE_CHARS = 4000;
const MAX_FILES = 20_000;
const MAX_TESTS = 200_000;

const assertionResultSchema = z.object({
  fullName: z.string(),
  status: z.string(),
  failureMessages: z.array(z.string()),
});

const fileResultSchema = z.object({
  name: z.string().min(1),
  status: z.string(),
  message: z.string(),
  assertionResults: z.array(assertionResultSchema),
});

const reportSchema = z.object({
  numTotalTests: z.number().int().nonnegative(),
  numPassedTests: z.number().int().nonnegative(),
  numFailedTests: z.number().int().nonnegative(),
  numPendingTests: z.number().int().nonnegative(),
  numTodoTests: z.number().int().nonnegative(),
  success: z.boolean(),
  testResults: z.array(fileResultSchema),
});

export interface ParseOptions {
  /** Real path (symlinks resolved) of the worktree the tests ran in. File names are made relative to it. */
  readonly root: string;
  /** Tells test files from source files by relative path, on top of the files the report lists. */
  readonly isTestFile?: (relativePath: string) => boolean;
}

function failedRun(problem: string): TestRun {
  return { ok: false, timedOut: false, files: [], tests: [], problem };
}

function cap(text: string): string {
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}...` : text;
}

/** Removes terminal colour codes and other control characters (except newline and tab). */
export function cleanText(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x1b && text[i + 1] === "[") {
      // An ANSI sequence: ESC [ parameters letter. The final letter is dropped with it.
      let j = i + 2;
      while (j < text.length && ((text.charCodeAt(j) >= 0x30 && text.charCodeAt(j) <= 0x3f) || text.charCodeAt(j) === 0x20)) {
        j += 1;
      }
      i = j + 1;
    } else {
      if (code === 0x0a || code === 0x09 || (code >= 0x20 && code !== 0x7f)) {
        out += text[i];
      }
      i += 1;
    }
  }
  return out;
}

const KNOWN_TEST_DIRS = new Set(["test", "tests", "__tests__", "__mocks__", "__fixtures__"]);

/** A path that looks like test code whatever the repository's layout: `*.test.*`, `*.spec.*` or in a test folder. */
export function looksLikeTestPath(path: string): boolean {
  const segments = path.split("/");
  const base = segments[segments.length - 1] ?? "";
  if (base.includes(".test.") || base.includes(".spec.")) {
    return true;
  }
  return segments.slice(0, -1).some((segment) => KNOWN_TEST_DIRS.has(segment));
}

/** Drops a trailing `:line:column` from a stack frame location. */
function withoutPosition(location: string): string {
  let end = location.length;
  for (let groups = 0; groups < 2; groups += 1) {
    let i = end;
    while (i > 0 && location.charCodeAt(i - 1) >= 0x30 && location.charCodeAt(i - 1) <= 0x39) {
      i -= 1;
    }
    if (i === end || i === 0 || location[i - 1] !== ":") {
      break;
    }
    end = i - 1;
  }
  return location.slice(0, end);
}

/** The file a stack line points at, as an absolute path, or undefined for lines that are not a file frame. */
function frameFile(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("at ")) {
    return undefined;
  }
  let rest = trimmed.slice(3);
  if (rest.endsWith(")")) {
    const open = rest.lastIndexOf(" (");
    if (open === -1) {
      return undefined;
    }
    rest = rest.slice(open + 2, -1);
  } else if (rest.startsWith("async ")) {
    rest = rest.slice(6);
  }
  let location = withoutPosition(rest);
  if (location.startsWith("file://")) {
    try {
      location = fileURLToPath(location);
    } catch {
      return undefined;
    }
  }
  return isAbsolute(location) ? location : undefined;
}

export interface FailureContext {
  readonly root: string;
  readonly isTestFile: (relativePath: string) => boolean;
}

/**
 * SPEC 7.1: `assertion` when the first line of the failure starts with `AssertionError` or `expected`, or
 * when the first stack frame that is in the repository (not Node's, not in node_modules) is in a source
 * file and not a test file. Everything else is `error`: a `TypeError` in the test file, a missing module,
 * a timeout. Only the first failure message is looked at.
 */
export function classifyFailure(failureMessages: readonly string[], ctx: FailureContext): { kind: "assertion" | "error"; message: string } {
  const first = cleanText(failureMessages[0] ?? "");
  const message = cap(first);
  const lines = first.split("\n");
  const header = lines[0] ?? "";
  if (header.startsWith("AssertionError") || header.startsWith("expected")) {
    return { kind: "assertion", message };
  }
  const rootWithSep = ctx.root.endsWith(sep) ? ctx.root : ctx.root + sep;
  for (const line of lines.slice(1)) {
    const file = frameFile(line);
    if (file === undefined || file.includes(`${sep}node_modules${sep}`) || !file.startsWith(rootWithSep)) {
      continue;
    }
    const rel = relative(ctx.root, file).split(sep).join("/");
    return { kind: ctx.isTestFile(rel) || looksLikeTestPath(rel) ? "error" : "assertion", message };
  }
  return { kind: "error", message };
}

function toStatus(status: string): TestStatus | undefined {
  switch (status) {
    case "passed":
    case "failed":
    case "skipped":
    case "todo":
      return status;
    case "pending":
    case "disabled":
      // Vitest's names for a test that did not run. It is not a pass.
      return "skipped";
    default:
      return undefined;
  }
}

function rank(status: TestStatus): number {
  return status === "failed" ? 2 : status === "passed" ? 0 : 1;
}

/** Is `a` a worse status than `b`: failed, then skipped or todo, then passed. */
function worse(a: TestStatus, b: TestStatus): boolean {
  return rank(a) > rank(b);
}

const FILE_STATUSES = new Set(["passed", "failed", "skipped", "pending"]);

/** Reads one report. `ok` here says only what the report says; the caller also needs exit code 0 and no timeout. */
export function parseVitestJson(text: string, options: ParseOptions): TestRun {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return failedRun("report is not valid JSON");
  }
  const parsed = reportSchema.safeParse(json);
  if (!parsed.success) {
    return failedRun("report does not have the shape of Vitest's JSON reporter");
  }
  const report = parsed.data;
  if (report.testResults.length > MAX_FILES || report.numTotalTests > MAX_TESTS) {
    return failedRun("report is too big");
  }

  const root = resolve(options.root);
  const relativeOf = (name: string): string | undefined => {
    const rel = relative(root, resolve(root, name));
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return undefined;
    }
    return rel.split(sep).join("/");
  };

  // Vitest lists a file once for its runtime tests and once more for its typecheck tests; the entries of one file are joined below.
  const reported = new Map<string, z.infer<typeof fileResultSchema>[]>();
  for (const file of report.testResults) {
    const rel = relativeOf(file.name);
    if (rel === undefined) {
      return failedRun(`report names a test file outside the worktree: ${JSON.stringify(file.name.slice(0, 120))}`);
    }
    if (!FILE_STATUSES.has(file.status)) {
      return failedRun(`report gives ${rel} the unknown status ${JSON.stringify(file.status.slice(0, 40))}`);
    }
    const entries = reported.get(rel);
    if (entries === undefined) {
      reported.set(rel, [file]);
    } else {
      entries.push(file);
    }
  }

  const isTestFile = (rel: string): boolean => reported.has(rel) || (options.isTestFile?.(rel) ?? false);
  const ctx: FailureContext = { root, isTestFile };
  const files: { file: string; loadError?: string }[] = [];
  const tests: TestCaseResult[] = [];
  const counts = { passed: 0, failed: 0, skipped: 0, todo: 0 };

  let listed = 0;
  for (const [rel, entries] of reported) {
    let loadError: string | undefined;
    // Tests of the entries before the current one, by full name: only a test that comes again in a later entry is joined.
    const earlier = new Map<string, number>();
    for (const file of entries) {
      let anyFailed = false;
      const names = new Map<string, number>();
      for (const result of file.assertionResults) {
        const status = toStatus(result.status);
        if (status === undefined) {
          return failedRun(`report gives a test in ${rel} the unknown status ${JSON.stringify(result.status.slice(0, 40))}`);
        }
        counts[status] += 1;
        listed += 1;
        if (status === "failed") {
          anyFailed = true;
        }
        const test: TestCaseResult =
          status === "failed"
            ? { file: rel, name: result.fullName, status, failure: classifyFailure(result.failureMessages, ctx) }
            : { file: rel, name: result.fullName, status };
        const at = earlier.get(result.fullName);
        if (at === undefined) {
          names.set(result.fullName, tests.length);
          tests.push(test);
        } else if (worse(test.status, tests[at]?.status ?? "passed")) {
          tests[at] = test;
        }
      }
      for (const [name, at] of names) {
        earlier.set(name, at);
      }
      const message = cleanText(file.message).trim();
      if (message !== "") {
        loadError ??= cap(message);
      } else if (file.status === "failed" && !anyFailed) {
        loadError ??= "the file failed without a message";
      }
    }
    files.push(loadError === undefined ? { file: rel } : { file: rel, loadError });
  }

  // The totals are checked against everything the report lists, before entries are joined, so a join cannot hide or add a test.
  const agrees =
    report.numTotalTests === listed &&
    report.numPassedTests === counts.passed &&
    report.numFailedTests === counts.failed &&
    report.numPendingTests === counts.skipped &&
    report.numTodoTests === counts.todo;
  if (!agrees) {
    return failedRun("the report's totals do not match the tests it lists");
  }

  const clean = !tests.some((t) => t.status === "failed") && files.every((f) => f.loadError === undefined);
  // `success` must say the same as the lists: a report that says success while listing a failure is forged or broken.
  if (report.success !== clean) {
    return failedRun("the report's success flag disagrees with the tests it lists");
  }
  return { ok: clean, timedOut: false, files, tests };
}
