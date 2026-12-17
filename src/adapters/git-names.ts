// Checks for everything that can reach git from outside our code: bug keys, branch names, refs,
// shas, remote names and paths. Bug keys and file paths can come from issue text (SPEC 12.3), so
// each value is checked against a short allow-list before it is put in an argument or a path.
// The git adapter also passes arguments as an array (never a shell string) and ends option
// parsing with `--` where git allows it; this is the first of those layers, not the only one.

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { BugKey } from "../types.js";

export class UnsafeGitInputError extends Error {
  readonly what: string;

  constructor(what: string, reason: string) {
    super(`unsafe ${what}: ${reason}`);
    this.name = "UnsafeGitInputError";
    this.what = what;
  }
}

const GH_KEY = /^gh-[1-9][0-9]{0,14}$/;
const SQ_KEY = /^sq-[A-Za-z0-9_-]{1,100}$/;
// Each segment starts with a letter or digit, so no segment is "." or ".." or starts with "-".
const REF_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REMOTE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_REF_LENGTH = 200;

/** Throws unless `key` is `gh-<number>` or `sq-<[A-Za-z0-9_-]+>` (SPEC 4.1). */
export function assertBugKey(key: string): asserts key is BugKey {
  if (!GH_KEY.test(key) && !SQ_KEY.test(key)) {
    throw new UnsafeGitInputError("bug key", JSON.stringify(key.slice(0, 80)));
  }
}

/** A ref or branch name: slash-separated segments of `[A-Za-z0-9._-]`, none empty, none starting with `-` or `.`. */
function assertRefLike(what: string, value: string): void {
  const bad = (reason: string): never => {
    throw new UnsafeGitInputError(what, `${reason}: ${JSON.stringify(value.slice(0, 80))}`);
  };
  if (value.length === 0 || value.length > MAX_REF_LENGTH) {
    bad("empty or too long");
  }
  if (value.includes("..")) {
    bad("contains ..");
  }
  if (value.endsWith(".")) {
    bad("ends with a dot");
  }
  for (const segment of value.split("/")) {
    if (!REF_SEGMENT.test(segment)) {
      bad("bad character or segment");
    }
    if (segment.endsWith(".lock")) {
      bad("segment ends with .lock");
    }
  }
}

/** Branch names pushed to the remote, such as `pbm/gh-12`. */
export function assertBranchName(name: string): void {
  assertRefLike("branch name", name);
}

/** Refs given to `resolve`: a branch, tag, remote branch or sha. No `~`, `^`, `@{`, `:` or `-` forms. */
export function assertRefName(ref: string): void {
  assertRefLike("ref", ref);
}

export function assertSha(sha: string): void {
  if (!SHA.test(sha)) {
    throw new UnsafeGitInputError("sha", JSON.stringify(sha.slice(0, 80)));
  }
}

export function assertRemoteName(name: string): void {
  if (!REMOTE.test(name)) {
    throw new UnsafeGitInputError("remote name", JSON.stringify(name.slice(0, 80)));
  }
}

/** The branch the publish step pushes for a bug (SPEC 6.4). */
export function branchForBug(key: string): string {
  assertBugKey(key);
  return `pbm/${key}`;
}

/** `<root>/<key>/<name>`, for a worktree of a bug (SPEC 6.1: `repro`, `a1`, `a2`, `proof`). */
export function worktreePathFor(root: string, key: string, name: string): string {
  assertBugKey(key);
  if (!/^(?:repro|proof|a[1-9][0-9]{0,2})$/.test(name)) {
    throw new UnsafeGitInputError("worktree name", JSON.stringify(name.slice(0, 80)));
  }
  return resolve(root, key, name);
}

/** The path as git will see it: absolute and without NUL. Relative paths are refused, so a path never starts with `-`. */
export function assertAbsolutePath(what: string, path: string): string {
  if (typeof path !== "string" || path.includes("\0") || !isAbsolute(path)) {
    throw new UnsafeGitInputError(what, `must be an absolute path: ${JSON.stringify(String(path).slice(0, 80))}`);
  }
  return resolve(path);
}

function realpathOfDeepestExisting(path: string): string {
  let current = path;
  for (;;) {
    try {
      return realpathSync(current);
    } catch (error) {
      const parent = dirname(current);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === current) {
        throw error;
      }
      current = parent;
    }
  }
}

function isStrictlyInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Resolve `path` and check it is strictly below `root`, both by its text (`..` is resolved first)
 * and by its real location, so a symlink inside `root` cannot lead out of it. `root` must exist.
 * Returns the resolved path.
 */
export function resolveInside(what: string, root: string, path: string): string {
  const resolved = assertAbsolutePath(what, path);
  if (!isStrictlyInside(root, resolved)) {
    throw new UnsafeGitInputError(what, `${JSON.stringify(resolved)} is not inside ${JSON.stringify(root)}`);
  }
  // The path itself may be a symlink (removing it only removes the link), so check where its parent lives.
  const realTarget = join(realpathOfDeepestExisting(dirname(resolved)), basename(resolved));
  if (!isStrictlyInside(realpathSync(root), realTarget)) {
    throw new UnsafeGitInputError(what, `${JSON.stringify(resolved)} leads outside ${JSON.stringify(root)} through a symlink`);
  }
  return resolved;
}
