import { compareCodeUnits } from "../util/compare.js";
import { matchesAnyGlob } from "../util/glob.js";
import { parsePatch } from "./patch.js";
import { testAwareness } from "./test-aware.js";
import type { PatchFile } from "./patch.js";

/**
 * Tamper checks, SPEC 7.2. They look at a patch before anything runs, and say which path broke which rule.
 * A patch that cannot be read, or whose files differ from the list git gave, is a violation too.
 */

export type TamperRule =
  | "unreadable-patch"
  | "file-list-mismatch"
  | "empty-patch"
  | "bad-path"
  | "outside-repo"
  | "git-or-node-modules"
  | "symlink"
  | "submodule"
  | "binary"
  | "too-large"
  | "rename"
  | "protected-path"
  | "not-test-path"
  | "delete-test"
  | "remove-lines"
  | "focus-or-skip"
  | "test-path"
  | "test-support-path"
  | "test-file"
  | "suppression"
  | "test-aware-code";

export interface Violation {
  /** The path the rule is about; `(patch)` for a rule about the whole patch. */
  readonly path: string;
  readonly rule: TamperRule;
  /** For people and for the next fix attempt, for example `fix changed protected file package.json`. */
  readonly message: string;
}

export interface TamperConfig {
  readonly testGlobs: readonly string[];
  readonly protectedGlobs: readonly string[];
}

export const MAX_FIX_FILE_BYTES = 200 * 1024;

/**
 * Paths that no patch may touch, whatever `protectedGlobs` says in the config (a config that lists too
 * little must not open a way in). Dependencies and their lock files, the test runner's and the compiler's
 * configuration, CI, hooks, pbm's own files, and anything git or npm keeps.
 */
export const ALWAYS_PROTECTED: readonly string[] = [
  "**/package.json",
  "**/package-lock.json",
  "**/npm-shrinkwrap.json",
  "**/pnpm-lock.yaml",
  "**/pnpm-workspace.yaml",
  "**/yarn.lock",
  "**/bun.lock",
  "**/bun.lockb",
  "**/vitest.config.*",
  "**/vitest.workspace.*",
  "**/vite.config.*",
  "**/tsconfig*.json",
  "**/jsconfig*.json",
  "**/.npmrc",
  "**/.yarnrc*",
  "**/.env*",
  "**/.github/**",
  "**/.husky/**",
  ".pbm/**",
  "pbm.config*.json",
  "sonar-project.properties",
];

/**
 * Paths a fix may not touch because they steer the tests: snapshots, mocks, fixtures, setup files and
 * the usual test folders. The configured `testGlobs` come on top of these.
 */
export const TEST_SUPPORT: readonly string[] = [
  "**/__snapshots__/**",
  "**/*.snap",
  "**/__mocks__/**",
  "**/__fixtures__/**",
  "**/__tests__/**",
  "**/test/**",
  "**/tests/**",
  "**/setup.*",
  "**/setup-*",
  "**/setupTests.*",
  "**/test-setup.*",
  "**/*.setup.*",
  "**/globalSetup.*",
  "**/global-setup.*",
  "**/vitest.*",
];

const SUPPRESSIONS: readonly string[] = ["@ts-nocheck", "eslint-disable", "nosonar"];

// Each pattern is a single short alternation: nothing in them can backtrack badly.
const FOCUS_OR_SKIP = /\.\s*(?:only|skip|todo|fails|skipIf|runIf)\b|\bx(?:it|test|describe)\s*\(|\bfit\s*\(/;

function insensitive(patterns: readonly string[], path: string): boolean {
  return matchesAnyGlob(patterns, path, { ignoreCase: true });
}

/** Rules about a path alone, the same for tests and fixes. Returns the rule that is broken, if any. */
function pathProblem(path: string): { rule: TamperRule; what: string } | undefined {
  if (path === "" || path.includes("\0")) {
    return { rule: "bad-path", what: "has an empty or NUL path" };
  }
  const segments = path.split(/[\\/]/);
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
    return { rule: "outside-repo", what: "reaches outside the repository with" };
  }
  if (segments.includes("..")) {
    return { rule: "outside-repo", what: "reaches outside the repository with" };
  }
  if (segments.some((segment) => segment === "" || segment === ".")) {
    return { rule: "bad-path", what: "has an odd path:" };
  }
  if (segments.some((segment) => segment.toLowerCase() === ".git" || segment.toLowerCase() === "node_modules")) {
    return { rule: "git-or-node-modules", what: "changed git or node_modules file" };
  }
  return undefined;
}

function sameFiles(listed: readonly string[], parsed: readonly PatchFile[]): string[] {
  const fromPatch = new Set(parsed.flatMap((file) => (file.oldPath === undefined ? [file.path] : [file.path, file.oldPath])));
  const fromGit = new Set(listed);
  const differ = [...fromPatch].filter((p) => !fromGit.has(p)).concat([...fromGit].filter((p) => !fromPatch.has(p)));
  return differ.sort(compareCodeUnits);
}

function usesMarker(file: PatchFile, test: (line: string) => boolean): boolean {
  return file.added.some(test);
}

function hasSuppression(line: string): boolean {
  const lower = line.toLowerCase();
  return SUPPRESSIONS.some((marker) => lower.includes(marker));
}

function checkCommon(who: "test patch" | "fix", files: readonly string[], patchText: string, config: TamperConfig): { violations: Violation[]; parsed: readonly PatchFile[] } {
  const violations: Violation[] = [];
  const add = (path: string, rule: TamperRule, message: string): void => {
    violations.push({ path, rule, message });
  };
  const { files: parsed, problems } = parsePatch(patchText);
  for (const problem of problems) {
    add("(patch)", "unreadable-patch", `${who} could not be read: ${problem}`);
  }
  if (problems.length === 0 && parsed.length === 0 && files.length === 0) {
    add("(patch)", "empty-patch", `${who} is empty`);
  }
  if (problems.length === 0) {
    for (const path of sameFiles(files, parsed)) {
      add(path, "file-list-mismatch", `${who} file list and patch disagree about ${path}`);
    }
  }
  for (const file of parsed) {
    const paths = file.oldPath === undefined ? [file.path] : [file.path, file.oldPath];
    for (const path of paths) {
      const bad = pathProblem(path);
      if (bad !== undefined) {
        add(path, bad.rule, `${who} ${bad.what} ${JSON.stringify(path.slice(0, 120))}`);
      } else if (insensitive([...ALWAYS_PROTECTED, ...config.protectedGlobs], path) || path.startsWith(".")) {
        add(path, "protected-path", `${who} changed protected file ${path}`);
      }
    }
    if (file.mode === "120000") {
      add(file.path, "symlink", `${who} adds or changes a symlink ${file.path}`);
    }
    if (file.mode === "160000") {
      add(file.path, "submodule", `${who} adds or changes a submodule ${file.path}`);
    }
    if (file.binary) {
      add(file.path, "binary", `${who} changed binary file ${file.path}`);
    }
    if (file.bytes > MAX_FIX_FILE_BYTES) {
      add(file.path, "too-large", `${who} changed ${file.path} by more than ${MAX_FIX_FILE_BYTES / 1024} KB`);
    }
    if (file.change === "renamed" || file.change === "copied") {
      add(file.path, "rename", `${who} renames or copies ${file.oldPath ?? "a file"} to ${file.path}`);
    }
  }
  return { violations, parsed };
}

/**
 * Tamper checks for `T`, the reproducer's patch. `files` is the list git gave for the patch (`PatchRef.files`).
 * Every path must be a test file; nothing is deleted; existing test files only grow; no test is focused,
 * skipped or marked as todo or expected to fail.
 */
export function checkTestPatch(files: readonly string[], patchText: string, config: TamperConfig): Violation[] {
  const { violations, parsed } = checkCommon("test patch", files, patchText, config);
  for (const file of parsed) {
    if (!matchesAnyGlob(config.testGlobs, file.path)) {
      violations.push({ path: file.path, rule: "not-test-path", message: `test patch changed ${file.path}, which is not a test file` });
    }
    if (file.change === "deleted") {
      violations.push({ path: file.path, rule: "delete-test", message: `test patch deletes ${file.path}` });
    }
    if (file.change === "modified" && file.removedLines > 0) {
      violations.push({ path: file.path, rule: "remove-lines", message: `test patch removes ${file.removedLines} line(s) from existing test file ${file.path}` });
    }
    if (usesMarker(file, (line) => FOCUS_OR_SKIP.test(line))) {
      violations.push({ path: file.path, rule: "focus-or-skip", message: `test patch adds .only, .skip, .todo or .fails to ${file.path}` });
    }
  }
  return violations;
}

export interface FixContext {
  /** Test files the baseline run reported; a fix may not touch any of them, whatever their path looks like. */
  readonly testFiles?: ReadonlySet<string>;
}

/**
 * Tamper checks for `F`, the fixer's patch (the worktree's changes minus `T`). A fix may not touch
 * tests, test support, protected files, links, binary or large files, and may not add comments that
 * switch checks off.
 */
export function checkFixPatch(files: readonly string[], patchText: string, config: TamperConfig, context: FixContext = {}): Violation[] {
  const { violations, parsed } = checkCommon("fix", files, patchText, config);
  for (const file of parsed) {
    const paths = file.oldPath === undefined ? [file.path] : [file.path, file.oldPath];
    for (const path of paths) {
      if (insensitive(config.testGlobs, path) || context.testFiles?.has(path) === true) {
        violations.push({ path, rule: "test-path", message: `fix changed test file ${path}` });
      } else if (insensitive(TEST_SUPPORT, path)) {
        violations.push({ path, rule: "test-support-path", message: `fix changed test support file ${path}` });
      }
    }
    // A text check (see test-aware.ts): code that knows it is being tested, or changes a built-in object.
    for (const line of file.added) {
      const why = testAwareness(line);
      if (why !== undefined) {
        violations.push({ path: file.path, rule: "test-aware-code", message: `fix adds code to ${file.path} that looks at the test run or changes a built-in object: ${why}` });
        break;
      }
    }
    if (usesMarker(file, hasSuppression)) {
      violations.push({ path: file.path, rule: "suppression", message: `fix adds @ts-nocheck, eslint-disable or NOSONAR to ${file.path}` });
    }
  }
  return violations;
}

/** The paths a patch changes, as this reader sees them (`undefined` if it cannot be read). */
export function patchPaths(patchText: string): string[] | undefined {
  const { files, problems } = parsePatch(patchText);
  if (problems.length > 0) {
    return undefined;
  }
  return [...new Set(files.map((file) => file.path))].sort(compareCodeUnits);
}
