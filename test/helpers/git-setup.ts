import { realpathSync } from "node:fs";
import { join } from "node:path";
import { GitCli } from "../../src/adapters/git-cli.js";
import { createTempRepo } from "./temp-repo.js";

export interface Setup {
  readonly parent: string;
  readonly repo: string;
  readonly base: string;
  readonly root: string;
  readonly cli: GitCli;
  readonly wt: (name: string) => string;
}

/** A temp clone of the fixture with one commit, an adapter on it, and a worktree root next to it. */
export function setupGit(tempFolder: string, options: { remote?: string } = {}): Setup {
  const parent = realpathSync(tempFolder);
  const repo = createTempRepo(parent);
  const root = join(parent, "worktrees");
  const cli = new GitCli({ repoPath: repo.path, worktreeRoot: root, ...options });
  return { parent, repo: repo.path, base: repo.sha, root, cli, wt: (name) => join(root, name) };
}

/** A fresh worktree named `name` at the base sha; returns its path. */
export async function worktreeAt(s: Setup, name: string): Promise<string> {
  const path = s.wt(name);
  await s.cli.freshWorktree(path, s.base);
  return path;
}
