import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { GitPort, PatchRef } from "../ports/git.js";
import { atomicWriteFile } from "../state/atomic.js";
import {
  assertAbsolutePath,
  assertBranchName,
  assertRefName,
  assertRemoteName,
  assertSha,
  resolveInside,
  UnsafeGitInputError,
} from "./git-names.js";

export const PBM_AUTHOR_NAME = "Proof by Morning";
export const PBM_AUTHOR_EMAIL = "pbm@users.noreply.github.com";

const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

// Settings given to every call, so the repo's own config, hooks and the machine's cannot change results.
const FIXED_CONFIG = [
  "core.hooksPath=/dev/null",
  "core.autocrlf=false",
  "core.safecrlf=false",
  "core.fsmonitor=false",
  "commit.gpgsign=false",
  "gc.auto=0",
  "protocol.ext.allow=never",
];

export interface GitCliOptions {
  /** The target clone that worktrees are made from. */
  readonly repoPath: string;
  /** Every worktree path must be strictly inside this folder (as written here); it must not contain `repoPath`. */
  readonly worktreeRoot: string;
  /** Name of the remote for `pushBranch` and `remoteBranchSha`. Default `origin`. */
  readonly remote?: string;
}

/** A git command that exited non-zero or could not start. */
export class GitError extends Error {
  readonly args: readonly string[];
  readonly exitCode: number | undefined;
  readonly stderr: string;

  constructor(args: readonly string[], exitCode: number | undefined, stderr: string) {
    super(`git ${args.slice(0, 3).join(" ")} failed (${exitCode === undefined ? "did not start" : `exit ${exitCode}`}): ${stderr.trim().slice(-500)}`);
    this.name = "GitError";
    this.args = args;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

interface RunOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string;
  /** Do not throw on a non-zero exit. */
  readonly allowFailure?: boolean;
}

interface RunResult {
  readonly code: number;
  readonly stdout: Buffer;
}

/** The environment git sees: nothing inherited except PATH and TMPDIR, no user or system config, no prompts. */
function gitEnv(cwd: string, extra: Readonly<Record<string, string>>): Record<string, string> {
  let ceiling: string;
  try {
    // Git must not climb out of `cwd`'s parent looking for a repository: a folder that is not a
    // worktree would otherwise act on whatever repository encloses it.
    ceiling = dirname(realpathSync(cwd));
  } catch {
    ceiling = dirname(cwd);
  }
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
    HOME: tmpdir(),
    LC_ALL: "C",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CEILING_DIRECTORIES: ceiling,
    ...extra,
  };
}

function run(cwd: string, args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  const fullArgs = [...FIXED_CONFIG.flatMap((setting) => ["-c", setting]), ...args];
  return new Promise<RunResult>((resolvePromise, reject) => {
    // execFile semantics: an argument array and no shell.
    const child = spawn("git", fullArgs, {
      cwd,
      env: gitEnv(cwd, options.env ?? {}),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    let outBytes = 0;
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > MAX_OUTPUT_BYTES) {
        child.kill("SIGKILL");
        return;
      }
      out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-8192);
    });
    child.stdin.on("error", () => {
      // git may exit before reading all input; the exit code reports the failure.
    });
    child.once("error", (error) => reject(new GitError(args, undefined, error.message)));
    child.once("close", (code) => {
      if (outBytes > MAX_OUTPUT_BYTES) {
        reject(new GitError(args, code ?? undefined, "output too large"));
      } else if (code !== 0 && options.allowFailure !== true) {
        reject(new GitError(args, code ?? undefined, stderr));
      } else {
        resolvePromise({ code: code ?? -1, stdout: Buffer.concat(out) });
      }
    });
    child.stdin.end(options.input);
  });
}

function toGitDate(at: string): string {
  const ms = ISO_INSTANT.test(at) ? Date.parse(at) : Number.NaN;
  if (Number.isNaN(ms)) {
    throw new UnsafeGitInputError("commit date", `not an ISO 8601 instant with a zone: ${JSON.stringify(at.slice(0, 80))}`);
  }
  return `${Math.floor(ms / 1000)} +0000`;
}

/** `GitPort` on the `git` command line (SPEC 4.2, 6.3, 6.4). Arguments always go as an array. */
export class GitCli implements GitPort {
  readonly #repoPath: string;
  readonly #worktreeRoot: string;
  readonly #remote: string;

  constructor(options: GitCliOptions) {
    const repoPath = assertAbsolutePath("repo path", options.repoPath);
    const root = assertAbsolutePath("worktree root", options.worktreeRoot);
    mkdirSync(root, { recursive: true });
    const realRoot = realpathSync(root);
    const realRepo = realpathSync(repoPath);
    if (realRepo === realRoot || realRepo.startsWith(`${realRoot}/`)) {
      throw new UnsafeGitInputError("worktree root", "it contains the repository");
    }
    const remote = options.remote ?? "origin";
    assertRemoteName(remote);
    this.#repoPath = repoPath;
    this.#worktreeRoot = root;
    this.#remote = remote;
  }

  #worktree(path: string): string {
    return resolveInside("worktree path", this.#worktreeRoot, path);
  }

  async #text(cwd: string, args: readonly string[], options?: RunOptions): Promise<string> {
    return (await run(cwd, args, options)).stdout.toString("utf8").trim();
  }

  async resolve(ref: string): Promise<string> {
    assertRefName(ref);
    const sha = await this.#text(this.#repoPath, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
    assertSha(sha);
    return sha;
  }

  async freshWorktree(path: string, baseSha: string): Promise<void> {
    const dir = this.#worktree(path);
    assertSha(baseSha);
    await this.#text(this.#repoPath, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${baseSha}^{commit}`]);
    // Not a registered worktree is fine here; the directory is deleted either way.
    await run(this.#repoPath, ["worktree", "remove", "--force", "--force", "--", dir], { allowFailure: true });
    rmSync(dir, { recursive: true, force: true });
    await run(this.#repoPath, ["worktree", "prune"]);
    mkdirSync(dirname(dir), { recursive: true });
    await run(this.#repoPath, ["worktree", "add", "--detach", "--", dir, baseSha]);
  }

  async applyPatch(worktree: string, patchFile: string): Promise<void> {
    const dir = this.#worktree(worktree);
    const patch = assertAbsolutePath("patch file", patchFile);
    if (statSync(patch).size === 0) {
      return;
    }
    await run(dir, ["apply", "--whitespace=nowarn", "--", patch]);
  }

  async diffToPatch(worktree: string, patchFile: string): Promise<PatchRef> {
    const dir = this.#worktree(worktree);
    const patch = assertAbsolutePath("patch file", patchFile);
    // A throw-away index: the worktree's own index is not touched, and untracked files show up.
    const scratch = mkdtempSync(join(tmpdir(), "pbm-index-"));
    try {
      const env = { GIT_INDEX_FILE: join(scratch, "index") };
      await run(dir, ["read-tree", "HEAD"], { env });
      await run(dir, ["add", "-A"], { env });
      const common = ["--cached", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];
      const diff = (await run(dir, ["diff", ...common, "--binary", "--full-index", "HEAD"], { env })).stdout;
      const names = (await run(dir, ["diff", ...common, "--name-only", "-z", "HEAD"], { env })).stdout.toString("utf8");
      await atomicWriteFile(patch, diff);
      return {
        path: patch,
        sha256: createHash("sha256").update(diff).digest("hex"),
        files: names.split("\0").filter((name) => name !== "").sort(),
      };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  async commit(worktree: string, msg: string, at: string): Promise<string> {
    const dir = this.#worktree(worktree);
    if (msg.trim() === "" || msg.includes("\0")) {
      throw new UnsafeGitInputError("commit message", "empty or contains NUL");
    }
    const date = toGitDate(at);
    const env = {
      GIT_AUTHOR_NAME: PBM_AUTHOR_NAME,
      GIT_AUTHOR_EMAIL: PBM_AUTHOR_EMAIL,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: PBM_AUTHOR_NAME,
      GIT_COMMITTER_EMAIL: PBM_AUTHOR_EMAIL,
      GIT_COMMITTER_DATE: date,
    };
    await run(dir, ["add", "-A"]);
    // The message goes in on stdin, never in argv.
    await run(dir, ["commit", "--no-verify", "--no-gpg-sign", "--cleanup=verbatim", "-F", "-"], {
      env,
      input: msg.endsWith("\n") ? msg : `${msg}\n`,
    });
    const sha = await this.#text(dir, ["rev-parse", "--verify", "HEAD"]);
    assertSha(sha);
    return sha;
  }

  async pushBranch(worktree: string, branch: string, sha: string): Promise<"pushed" | "already"> {
    const dir = this.#worktree(worktree);
    assertBranchName(branch);
    assertSha(sha);
    if ((await this.remoteBranchSha(branch)) === sha) {
      return "already";
    }
    // A plain push: a branch that moved on the remote is refused, never overwritten here.
    await run(dir, ["push", "--no-verify", "--", this.#remote, `${sha}:refs/heads/${branch}`]);
    return "pushed";
  }

  async remoteBranchSha(branch: string): Promise<string | undefined> {
    assertBranchName(branch);
    const ref = `refs/heads/${branch}`;
    const listing = await this.#text(this.#repoPath, ["ls-remote", "--refs", "--", this.#remote, ref]);
    for (const line of listing.split("\n")) {
      const [sha, name] = line.split("\t");
      if (name === ref && sha !== undefined) {
        assertSha(sha);
        return sha;
      }
    }
    return undefined;
  }
}
