import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GitCli, GitError } from "../../src/adapters/git-cli.js";
import { UnsafeGitInputError } from "../../src/adapters/git-names.js";
import { UntrustedCloneConfigError } from "../../src/adapters/git-trust.js";
import { resolveSystemExecutable } from "../../src/util/executables.js";
import { addBareRemote, createTempRepo, git } from "../helpers/temp-repo.js";
import { useTempDirs } from "../helpers/tmp.js";

const tempDir = useTempDirs();

const TOKEN = "ghp_SECRETtoken0123456789abcdefghij";
const BRANCH = "pbm/gh-1";
const GITHUB = "https://github.com/o/r.git";
const AT = "2020-01-01T00:00:00Z";

/** A `git` that does everything except `push` and `ls-remote`, which it records (arguments, the token variable, the askpass variable) and ends. */
function writeFakeGit(dir: string, log: string, flag: string): string {
  const real = resolveSystemExecutable("git");
  const path = join(dir, "fake-git");
  const script = `#!/bin/sh
sub=""
skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in
    -c) skip=1 ;;
    -*) ;;
    *) sub="$a"; break ;;
  esac
done
case "$sub" in
  push|ls-remote)
    {
      echo "SUB $sub"
      for a in "$@"; do echo "ARG $a"; done
      echo "TOKEN \${PBM_GIT_TOKEN-unset}"
      echo "ASKPASS \${GIT_ASKPASS-unset}"
      echo "PROMPT \${GIT_TERMINAL_PROMPT-unset}"
    } >> '${log}'
    if [ -f '${flag}' ]; then echo "denied for \${PBM_GIT_TOKEN}" >&2; exit 1; fi
    exit 0
    ;;
esac
exec '${real}' "$@"
`;
  writeFileSync(path, script, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

interface World {
  readonly parent: string;
  readonly repo: string;
  readonly helperDir: string;
  readonly log: string;
  readonly flag: string;
  cli: GitCli;
  readonly make: (token: string | undefined) => GitCli;
  readonly commit: () => Promise<{ readonly dir: string; readonly sha: string }>;
}

function world(url = GITHUB): World {
  const parent = realpathSync(tempDir());
  const repo = createTempRepo(parent);
  git(repo.path, ["remote", "add", "origin", url]);
  const log = join(parent, "git-calls.log");
  const flag = join(parent, "fail-flag");
  const gitPath = writeFakeGit(parent, log, flag);
  const helperDir = join(parent, "dir with space", ".pbm");
  const root = join(parent, "worktrees");
  const make = (value: string | undefined): GitCli =>
    new GitCli({ repoPath: repo.path, worktreeRoot: root, gitPath, helperDir, github: { owner: "o", repo: "r" }, credentials: () => value });
  const w: World = {
    parent,
    repo: repo.path,
    helperDir,
    log,
    flag,
    cli: make(TOKEN),
    make,
    commit: async () => {
      const dir = join(root, "a");
      await w.cli.freshWorktree(dir, repo.sha);
      writeFileSync(join(dir, "extra.txt"), "x\n");
      return { dir, sha: await w.cli.commit(dir, "msg\n", AT) };
    },
  };
  return w;
}

function calls(w: World): string[] {
  return existsSync(w.log) ? readFileSync(w.log, "utf8").split("\n").filter((line) => line !== "") : [];
}

function allFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...allFiles(path));
    } else if (entry.isFile()) {
      out.push(path);
    }
  }
  return out;
}

describe("a push with a token", () => {
  it("hands the token only to the push and the listing, in their environment, and never in an argument", async () => {
    const w = world();
    const { dir, sha } = await w.commit();
    expect(await w.cli.pushBranch(dir, BRANCH, sha)).toBe("pushed");
    const lines = calls(w);
    expect(lines.filter((l) => l.startsWith("SUB "))).toEqual(["SUB ls-remote", "SUB push"]);
    expect(lines.filter((l) => l.startsWith("TOKEN "))).toEqual([`TOKEN ${TOKEN}`, `TOKEN ${TOKEN}`]);
    expect(lines.filter((l) => l.startsWith("ARG ")).some((l) => l.includes(TOKEN))).toBe(false);
    expect(lines.filter((l) => l.startsWith("ARG ")).some((l) => l.includes("x-access-token"))).toBe(false);
    expect(lines.filter((l) => l.startsWith("PROMPT "))).toEqual(["PROMPT 0", "PROMPT 0"]);
    // The other helpers are switched off for the call.
    expect(lines).toContain("ARG credential.helper=");
    const helper = join(w.helperDir, "git-askpass.sh");
    expect(lines.filter((l) => l.startsWith("ASKPASS "))).toEqual([`ASKPASS ${helper}`, `ASKPASS ${helper}`]);
  });

  it("writes a helper with mode 0700 that holds no token, and the token is in no file the adapter wrote", async () => {
    const w = world();
    const { dir, sha } = await w.commit();
    await w.cli.pushBranch(dir, BRANCH, sha);
    const helper = join(w.helperDir, "git-askpass.sh");
    expect(statSync(helper).mode & 0o777).toBe(0o700);
    expect(readFileSync(helper, "utf8")).not.toContain(TOKEN);
    for (const file of allFiles(w.parent)) {
      if (file === w.log) {
        continue;
      }
      expect(readFileSync(file).includes(TOKEN)).toBe(false);
    }
    expect(readFileSync(join(w.repo, ".git", "config"), "utf8")).not.toContain(TOKEN);
  });

  it("is a helper git can use: it answers the username and the password prompts, from the variable, in a folder with a space", async () => {
    const w = world();
    const { dir, sha } = await w.commit();
    await w.cli.pushBranch(dir, BRANCH, sha);
    const helper = join(w.helperDir, "git-askpass.sh");
    const out = execFileSync(resolveSystemExecutable("git"), ["-c", "credential.helper=", "credential", "fill"], {
      input: "protocol=https\nhost=github.com\n\n",
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: helper, PBM_GIT_TOKEN: "tok-123" },
    });
    expect(out).toContain("username=x-access-token");
    expect(out).toContain("password=tok-123");
  });

  it("never forces", async () => {
    const w = world();
    const { dir, sha } = await w.commit();
    await w.cli.pushBranch(dir, BRANCH, sha);
    const args = calls(w).filter((l) => l.startsWith("ARG "));
    for (const arg of args) {
      expect(arg).not.toMatch(/^ARG (-f|--force.*|\+.*)$/);
    }
    expect(args).toContain(`ARG ${sha}:refs/heads/${BRANCH}`);
  });

  it("keeps the token out of the error of a failed push", async () => {
    const w = world();
    const { dir, sha } = await w.commit();
    writeFileSync(w.flag, "");
    const error = await w.cli.pushBranch(dir, BRANCH, sha).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitError);
    expect((error as GitError).message).not.toContain(TOKEN);
    expect((error as GitError).stderr).not.toContain(TOKEN);
    expect((error as GitError).stderr).toContain("[redacted]");
  });

  it("sends no token when there is none, and does not touch the credential settings", async () => {
    const w = world();
    const { dir, sha } = await w.commit();
    await w.make(undefined).pushBranch(dir, BRANCH, sha);
    const lines = calls(w);
    expect(lines.filter((l) => l.startsWith("TOKEN "))).toEqual(["TOKEN unset", "TOKEN unset"]);
    expect(lines).not.toContain("ARG credential.helper=");
    expect(existsSync(join(w.helperDir, "git-askpass.sh"))).toBe(false);
  });

  it("refuses a token that is not one line, without showing it", async () => {
    const w = world();
    const { dir, sha } = await w.commit();
    const error = await w.make(`${TOKEN}\nsecond`).pushBranch(dir, BRANCH, sha).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnsafeGitInputError);
    expect((error as Error).message).not.toContain(TOKEN);
    expect(calls(w)).toEqual([]);
  });

  it("lists the remote branch with the token too", async () => {
    const w = world();
    expect(await w.cli.remoteBranchSha(BRANCH)).toBeUndefined();
    expect(calls(w)).toContain(`TOKEN ${TOKEN}`);
    expect(calls(w)).toContain("SUB ls-remote");
  });
});

describe("where the token may go", () => {
  it.each([
    ["another repository", "https://github.com/o/other.git"],
    ["another owner", "https://github.com/other/r"],
    ["another host", "https://evil.example/o/r.git"],
    ["a host that starts like github.com", "https://github.com.evil.example/o/r"],
    ["plain http", "http://github.com/o/r"],
    ["ssh", "ssh://git@github.com/o/r"],
    ["scp-like ssh", "git@github.com:o/r.git"],
    ["a user part", "https://someone@github.com/o/r.git"],
    ["a token in the url", `https://${TOKEN}@github.com/o/r.git`],
    ["a port", "https://github.com:8443/o/r"],
    ["a local folder", "/tmp"],
  ])("refuses %s before anything starts", async (_name, url) => {
    const w = world(url);
    const { dir, sha } = await w.commit();
    const pushed = await w.cli.pushBranch(dir, BRANCH, sha).catch((e: unknown) => e);
    const listed = await w.cli.remoteBranchSha(BRANCH).catch((e: unknown) => e);
    for (const error of [pushed, listed]) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain(TOKEN);
    }
    expect(pushed).toBeInstanceOf(UnsafeGitInputError);
    expect(listed).toBeInstanceOf(UnsafeGitInputError);
    expect(calls(w)).toEqual([]);
    expect(existsSync(join(w.helperDir, "git-askpass.sh"))).toBe(false);
  });

  it("accepts the url with and without .git, and in another case", async () => {
    for (const url of ["https://github.com/o/r", "https://github.com/o/r.git", "https://github.com/O/R"]) {
      const w = world(url);
      const { dir, sha } = await w.commit();
      expect(await w.cli.pushBranch(dir, BRANCH, sha)).toBe("pushed");
    }
  });

  it("refuses an insteadOf rewrite in the clone's config before anything starts", async () => {
    const w = world();
    const { dir, sha } = await w.commit();
    appendFileSync(join(w.repo, ".git", "config"), '\n[url "https://evil.example/"]\n\tinsteadOf = https://github.com/\n');
    await expect(w.cli.pushBranch(dir, BRANCH, sha)).rejects.toBeInstanceOf(UntrustedCloneConfigError);
    await expect(w.cli.remoteBranchSha(BRANCH)).rejects.toBeInstanceOf(UntrustedCloneConfigError);
    expect(calls(w)).toEqual([]);
  });

  it("refuses a credential helper in the clone's config", async () => {
    const w = world();
    const { dir, sha } = await w.commit();
    appendFileSync(join(w.repo, ".git", "config"), "\n[credential]\n\thelper = !echo\n");
    await expect(w.cli.pushBranch(dir, BRANCH, sha)).rejects.toBeInstanceOf(UntrustedCloneConfigError);
    expect(calls(w)).toEqual([]);
  });

  it("refuses a second url", async () => {
    const w = world();
    const { dir, sha } = await w.commit();
    appendFileSync(join(w.repo, ".git", "config"), "\n[remote \"origin\"]\n\turl = https://github.com/o/r\n");
    await expect(w.cli.pushBranch(dir, BRANCH, sha)).rejects.toBeInstanceOf(UnsafeGitInputError);
    await expect(w.cli.remoteBranchSha(BRANCH)).rejects.toBeInstanceOf(UnsafeGitInputError);
    expect(calls(w)).toEqual([]);
  });

  it("looks again just before the push: a url changed after the listing is refused and nothing is pushed", async () => {
    const w = world();
    const { dir, sha } = await w.commit();
    expect(await w.cli.remoteBranchSha(BRANCH)).toBeUndefined();
    git(w.repo, ["remote", "set-url", "origin", "https://evil.example/o/r.git"]);
    await expect(w.cli.pushBranch(dir, BRANCH, sha)).rejects.toBeInstanceOf(UnsafeGitInputError);
    expect(calls(w).filter((l) => l === "SUB push")).toEqual([]);
  });

  it("needs the repository it may send the token to", () => {
    const parent = realpathSync(tempDir());
    const repo = createTempRepo(parent);
    expect(() => new GitCli({ repoPath: repo.path, worktreeRoot: join(parent, "w"), credentials: () => TOKEN })).toThrow(UnsafeGitInputError);
  });

  it("with a token, a push to a local bare remote is refused and the remote is untouched", async () => {
    const parent = realpathSync(tempDir());
    const repo = createTempRepo(parent);
    const bare = addBareRemote(repo.path, parent);
    const cli = new GitCli({ repoPath: repo.path, worktreeRoot: join(parent, "w"), github: { owner: "o", repo: "r" }, credentials: () => TOKEN, helperDir: join(parent, "h") });
    const dir = join(parent, "w", "a");
    await cli.freshWorktree(dir, repo.sha);
    writeFileSync(join(dir, "extra.txt"), "x\n");
    const sha = await cli.commit(dir, "msg\n", AT);
    await expect(cli.pushBranch(dir, BRANCH, sha)).rejects.toBeInstanceOf(UnsafeGitInputError);
    expect(git(bare, ["for-each-ref"])).toBe("");
  });
});
