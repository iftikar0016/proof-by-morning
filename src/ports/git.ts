// The git port, as in docs/SPEC.md section 4.2.

export interface PatchRef {
  /** Where the patch was written. */
  readonly path: string;
  /** sha256 (hex) of the patch file's bytes. */
  readonly sha256: string;
  /** Changed paths relative to the worktree, sorted, untracked files included. */
  readonly files: readonly string[];
}

/** A git command that exited non-zero or could not start. Thrown to the caller: it says nothing about the bug. */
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

/**
 * `applyPatch` failed, and git said it for a reason only a wrong patch has: its text does not fit the files, or it is not a
 * well-formed patch. This is the one git failure a proof rule may turn into a rejection (P1, P2); every other `GitError`
 * (no space left, a folder that cannot be written, git missing) is a fault of the machine and is thrown (SPEC 9.3).
 */
export class PatchDoesNotApplyError extends GitError {
  constructor(args: readonly string[], exitCode: number | undefined, stderr: string) {
    super(args, exitCode, stderr);
    this.name = "PatchDoesNotApplyError";
  }
}

export interface GitPort {
  /** The commit sha a ref points to. */
  resolve(ref: string): Promise<string>;
  /** Every file of a commit, as `git ls-tree -r --name-only` names them from the root (SPEC 5.4: the repository files for ranking). */
  listFiles(sha: string): Promise<readonly string[]>;
  /** Removes any existing worktree at `path` first, then adds a clean detached one at `baseSha`. */
  freshWorktree(path: string, baseSha: string): Promise<void>;
  /** Throws `PatchDoesNotApplyError` when the patch is wrong for these files; any other failure is a different error. */
  applyPatch(worktree: string, patchFile: string): Promise<void>;
  /** All changes against HEAD, untracked files included, as `git diff --binary` output. */
  diffToPatch(worktree: string, patchFile: string): Promise<PatchRef>;
  /** Commits everything in the worktree. Fixed author and committer date: the same tree gives the same sha. */
  commit(worktree: string, msg: string, at: string): Promise<string>;
  pushBranch(worktree: string, branch: string, sha: string): Promise<"pushed" | "already">;
  remoteBranchSha(branch: string): Promise<string | undefined>;
}
