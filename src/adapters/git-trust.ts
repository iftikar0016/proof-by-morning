// What the git adapter will and will not trust (SPEC 12.6).
//
// A worktree is written by Tirion, which reads text from strangers, so its contents are untrusted:
// git runs commands named in repository config (filters, fsmonitor, ssh, credential helpers, ...),
// and it takes that config from whatever `.git` it finds. These checks keep the adapter from ever
// reading config, a git directory or a nested repository that the worktree could have planted.

import { readdirSync } from "node:fs";
import { join } from "node:path";

/** The worktree is not the plain linked worktree git created, or holds something git must not meet. */
export class UntrustedWorktreeError extends Error {
  readonly reason: string;

  constructor(worktree: string, reason: string) {
    super(`refusing to run git in ${JSON.stringify(worktree)}: ${reason}`);
    this.name = "UntrustedWorktreeError";
    this.reason = reason;
  }
}

/** The clone's own config holds a key outside the allow-list. The error names the key, never its value. */
export class UntrustedCloneConfigError extends Error {
  readonly key: string;

  constructor(key: string) {
    super(`refusing to run git: the clone's config has a key that is not on the allow-list: ${JSON.stringify(key)}`);
    this.name = "UntrustedCloneConfigError";
    this.key = key;
  }
}

export interface ConfigEntry {
  readonly key: string;
  /** `undefined` for a key written without a value. */
  readonly value: string | undefined;
}

/** Parse the output of `git config --list -z`: `key\nvalue` entries separated by NUL. */
export function parseConfigList(raw: string): ConfigEntry[] {
  return raw
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => {
      const newline = entry.indexOf("\n");
      return newline < 0 ? { key: entry, value: undefined } : { key: entry.slice(0, newline), value: entry.slice(newline + 1) };
    });
}

// What git writes itself into a fresh clone, and what a remote needs. Section and variable names come
// from git in lower case; a subsection (remote or branch name) keeps its case.
const CORE_KEYS = new Set([
  "core.repositoryformatversion",
  "core.filemode",
  "core.bare",
  "core.logallrefupdates",
  "core.ignorecase",
  "core.precomposeunicode",
  "core.symlinks",
]);
const REMOTE_KEY = /^remote\.(.+)\.(url|fetch)$/;
const BRANCH_KEY = /^branch\.(.+)\.(remote|merge)$/;

function isAllowed(entry: ConfigEntry): boolean {
  if (CORE_KEYS.has(entry.key)) {
    return true;
  }
  if (REMOTE_KEY.test(entry.key)) {
    // A remote helper (`ext::...`, `foo::...`) or an option-like value would run a program.
    return entry.value !== undefined && entry.value !== "" && !entry.value.includes("::") && !entry.value.startsWith("-");
  }
  return BRANCH_KEY.test(entry.key);
}

/** The first key that is not on the allow-list, or undefined if every key is harmless. */
export function firstDisallowedConfigKey(entries: readonly ConfigEntry[]): string | undefined {
  return entries.find((entry) => !isAllowed(entry))?.key;
}

// Characters that git's HFS+ protection ignores inside names.
const IGNORABLE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

/** Drops trailing spaces and dots in one pass; a regex like `/[ .]+$/` backtracks badly on long runs of them. */
function trimTrailingSpacesAndDots(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === " " || text[end - 1] === ".")) {
    end -= 1;
  }
  return text.slice(0, end);
}

/** True for `.git` and the spellings a case-insensitive or HFS/NTFS file system treats as `.git`. */
export function isGitLikeName(name: string): boolean {
  const plain = trimTrailingSpacesAndDots(name.replace(IGNORABLE, "")).toLowerCase();
  return plain === ".git" || plain === "git~1";
}

const ATTRIBUTE_FILES = new Set([".gitattributes", ".gitignore", ".gitmodules"]);

/**
 * Look through a worktree (not following symlinks, skipping `node_modules`) for what must not be
 * there: any `.git` entry except the root `.git` file (a nested repository), and a symlink standing in
 * for `.gitattributes`, `.gitignore` or `.gitmodules`. Returns a description of the first one found.
 */
export function findUntrustedEntry(root: string): string | undefined {
  const pending: { readonly dir: string; readonly rel: string }[] = [{ dir: root, rel: "" }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const entry of readdirSync(next.dir, { withFileTypes: true })) {
      const rel = next.rel === "" ? entry.name : `${next.rel}/${entry.name}`;
      if (rel === ".git") {
        continue;
      }
      if (isGitLikeName(entry.name)) {
        return `${rel} looks like a git directory or file (a nested repository)`;
      }
      if (entry.isSymbolicLink() && ATTRIBUTE_FILES.has(entry.name.toLowerCase())) {
        return `${rel} is a symlink`;
      }
      if (entry.isDirectory() && entry.name !== "node_modules") {
        pending.push({ dir: join(next.dir, entry.name), rel });
      }
    }
  }
  return undefined;
}
