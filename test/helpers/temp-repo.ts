import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
export const TARGET_TS = join(FIXTURES, "target-ts");

const SEED_DATE = "2020-01-01T00:00:00Z";

/**
 * Environment for git calls made by tests: no user or system config, no prompts, nothing inherited
 * but PATH. Tests never read or change the machine's git settings or this repository's git state.
 */
export function testGitEnv(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: tmpdir(),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...extra,
  };
}

function assertInTemp(dir: string): void {
  if (!realpathSync(dir).startsWith(realpathSync(tmpdir()))) {
    throw new Error(`refusing to run git outside the temp folder: ${dir}`);
  }
}

/** Run git (argument array, no shell) in a temp folder and return trimmed stdout. */
export function git(cwd: string, args: readonly string[], extraEnv: Readonly<Record<string, string>> = {}): string {
  assertInTemp(cwd);
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: testGitEnv({ GIT_CEILING_DIRECTORIES: join(cwd, ".."), ...extraEnv }),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export interface TempRepo {
  readonly path: string;
  readonly sha: string;
}

/**
 * Copy `fixture` (without node_modules) into `<parent>/<name>` and make it a git repo on `main`
 * with one commit whose author, committer and dates are fixed, so its sha is the same on every run.
 */
export function createTempRepo(parent: string, fixture: string = TARGET_TS, name = "repo"): TempRepo {
  const path = join(parent, name);
  mkdirSync(path, { recursive: true });
  cpSync(fixture, path, { recursive: true, filter: (source) => !source.split("/").includes("node_modules") });
  git(path, ["init", "-q", "-b", "main"]);
  git(path, ["add", "-A"]);
  const who = { GIT_AUTHOR_NAME: "Seed", GIT_AUTHOR_EMAIL: "seed@example.invalid", GIT_COMMITTER_NAME: "Seed", GIT_COMMITTER_EMAIL: "seed@example.invalid" };
  git(path, ["commit", "-q", "-m", "seed"], { ...who, GIT_AUTHOR_DATE: SEED_DATE, GIT_COMMITTER_DATE: SEED_DATE });
  return { path, sha: git(path, ["rev-parse", "HEAD"]) };
}

/** Make a bare repo at `<parent>/<name>` and register it as `origin` of `repo`. */
export function addBareRemote(repo: string, parent: string, name = "remote.git"): string {
  const bare = join(parent, name);
  mkdirSync(bare, { recursive: true });
  git(bare, ["init", "-q", "--bare"]);
  git(repo, ["remote", "add", "origin", bare]);
  return bare;
}

export interface TreeEntry {
  readonly mode: number;
  readonly content: string;
}

/** Every file below `dir` (skipping `.git`) with its executable bit and bytes, for comparing two trees. */
export function snapshotTree(dir: string): Record<string, TreeEntry> {
  const out: Record<string, TreeEntry> = {};
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.name === ".git") {
        continue;
      }
      if (entry.isDirectory()) {
        walk(full);
      } else {
        out[relative(dir, full)] = { mode: statSync(full).mode & 0o111, content: readFileSync(full).toString("hex") };
      }
    }
  };
  walk(dir);
  return out;
}
