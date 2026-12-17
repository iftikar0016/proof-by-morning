// The git port, as in docs/SPEC.md section 4.2.

export interface PatchRef {
  /** Where the patch was written. */
  readonly path: string;
  /** sha256 (hex) of the patch file's bytes. */
  readonly sha256: string;
  /** Changed paths relative to the worktree, sorted, untracked files included. */
  readonly files: readonly string[];
}

export interface GitPort {
  /** The commit sha a ref points to. */
  resolve(ref: string): Promise<string>;
  /** Removes any existing worktree at `path` first, then adds a clean detached one at `baseSha`. */
  freshWorktree(path: string, baseSha: string): Promise<void>;
  applyPatch(worktree: string, patchFile: string): Promise<void>;
  /** All changes against HEAD, untracked files included, as `git diff --binary` output. */
  diffToPatch(worktree: string, patchFile: string): Promise<PatchRef>;
  /** Commits everything in the worktree. Fixed author and committer date: the same tree gives the same sha. */
  commit(worktree: string, msg: string, at: string): Promise<string>;
  pushBranch(worktree: string, branch: string, sha: string): Promise<"pushed" | "already">;
  remoteBranchSha(branch: string): Promise<string | undefined>;
}
