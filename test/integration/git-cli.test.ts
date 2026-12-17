import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { GitCli, GitError, PatchDoesNotApplyError, PBM_AUTHOR_EMAIL, PBM_AUTHOR_NAME } from "../../src/adapters/git-cli.js";
import { UnsafeGitInputError } from "../../src/adapters/git-names.js";
import { UntrustedWorktreeError } from "../../src/adapters/git-trust.js";
import { setupGit, worktreeAt } from "../helpers/git-setup.js";
import type { Setup } from "../helpers/git-setup.js";
import { addBareRemote, createTempRepo, git, snapshotTree } from "../helpers/temp-repo.js";
import { useTempDirs } from "../helpers/tmp.js";

const tempDir = useTempDirs();

// Whatever these tests do, this repository's own refs, worktrees and config must not change.
function ownGitState(): string {
  const read = (args: string[]): string => {
    try {
      return execFileSync("git", args, { cwd: process.cwd(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return "no repository";
    }
  };
  return JSON.stringify([read(["for-each-ref"]), read(["worktree", "list", "--porcelain"]), read(["config", "--local", "--list"])]);
}

let ownStateBefore = "";
beforeAll(() => {
  ownStateBefore = ownGitState();
});
afterAll(() => {
  expect(ownGitState()).toBe(ownStateBefore);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function setup(options: { remote?: string } = {}): Setup {
  return setupGit(tempDir(), options);
}

const SEED_EPOCH = 1577836800; // 2020-01-01T00:00:00Z

describe("GitCli construction", () => {
  it("refuses a worktree root that holds the repository, relative paths and a bad remote name", () => {
    const parent = realpathSync(tempDir());
    const repo = createTempRepo(parent).path;
    expect(() => new GitCli({ repoPath: repo, worktreeRoot: parent })).toThrow(UnsafeGitInputError);
    expect(() => new GitCli({ repoPath: repo, worktreeRoot: repo })).toThrow(UnsafeGitInputError);
    expect(() => new GitCli({ repoPath: "repo", worktreeRoot: join(parent, "w") })).toThrow(UnsafeGitInputError);
    expect(() => new GitCli({ repoPath: repo, worktreeRoot: "w" })).toThrow(UnsafeGitInputError);
    for (const remote of ["-x", "--upload-pack=sh", "ext::sh -c id", "a/b", ""]) {
      expect(() => new GitCli({ repoPath: repo, worktreeRoot: join(parent, "w"), remote })).toThrow(UnsafeGitInputError);
    }
  });
});

describe("resolve", () => {
  it("returns the commit sha of a branch, HEAD or a sha, and fails for an unknown ref", async () => {
    const s = setup();
    expect(await s.cli.resolve("main")).toBe(s.base);
    expect(await s.cli.resolve("HEAD")).toBe(s.base);
    expect(await s.cli.resolve(s.base)).toBe(s.base);
    await expect(s.cli.resolve("no-such-branch")).rejects.toBeInstanceOf(GitError);
  });

  it("returns the commit for a tag that points at a tag object", async () => {
    const s = setup();
    git(s.repo, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "tag", "-a", "-m", "release", "v1"]);
    expect(await s.cli.resolve("v1")).toBe(s.base);
  });

  it("refuses refs that are options or reach outside the name rules", async () => {
    const s = setup();
    for (const ref of ["--help", "-x", "--output=/tmp/x", "main..HEAD", "main:../x", "HEAD~1", "main^", "@{u}", "a b", ""]) {
      await expect(s.cli.resolve(ref)).rejects.toBeInstanceOf(UnsafeGitInputError);
    }
  });
});

describe("listFiles", () => {
  it("lists the tracked paths of a commit with names that have spaces, quotes and non-ASCII letters intact", async () => {
    const s = setup();
    const before = await s.cli.listFiles(s.base);
    const names = ["plain.txt", "with space.txt", 'quote"s.txt', "caf\u00e9 \u00fc.md", "dir x/nested \u00e9.ts"];
    mkdirSync(join(s.repo, "dir x"));
    for (const name of names) {
      writeFileSync(join(s.repo, name), "x\n");
    }
    git(s.repo, ["add", "--", ...names]);
    git(s.repo, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "odd names"]);
    const sha = git(s.repo, ["rev-parse", "HEAD"]);
    const after = await s.cli.listFiles(sha);
    expect(after).toEqual(expect.arrayContaining(names));
    expect(after.length).toBe(before.length + names.length);
    expect(after.filter((path) => !before.includes(path)).sort()).toEqual([...names].sort());
  });

  it("refuses a ref or any text that is not a full sha before git sees it", async () => {
    const s = setup();
    for (const bad of ["HEAD", "main", "--output=/tmp/x", s.base.slice(0, 12), `${s.base}:src`, ""]) {
      await expect(s.cli.listFiles(bad)).rejects.toBeInstanceOf(UnsafeGitInputError);
    }
  });

  it("fails with a git error for a well-formed sha that is not in the clone", async () => {
    const s = setup();
    await expect(s.cli.listFiles("0".repeat(40))).rejects.toBeInstanceOf(GitError);
  });
});

describe("freshWorktree", () => {
  it("makes a clean detached worktree at the base sha", async () => {
    const s = setup();
    const dir = await worktreeAt(s, "one");
    expect(git(dir, ["rev-parse", "HEAD"])).toBe(s.base);
    expect(git(dir, ["status", "--porcelain"])).toBe("");
    expect(() => git(dir, ["symbolic-ref", "-q", "HEAD"])).toThrow();
    expect(readFileSync(join(dir, "src", "cart.ts"), "utf8")).toBe(readFileSync(join(s.repo, "src", "cart.ts"), "utf8"));
  });

  it("twice at the same path gives a clean tree even if files were left in it", async () => {
    const s = setup();
    const dir = await worktreeAt(s, "one");
    writeFileSync(join(dir, "src", "cart.ts"), "// edited\n");
    writeFileSync(join(dir, "untracked.txt"), "x");
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", "ignored.js"), "x");
    writeFileSync(join(dir, "staged.txt"), "x");
    git(dir, ["add", "staged.txt"]);
    rmSync(join(dir, "test", "dates.test.ts"));
    git(dir, ["add", "-A"]);
    git(dir, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "moved HEAD"]);
    writeFileSync(join(dir, "after-commit.txt"), "x");
    expect(git(dir, ["rev-parse", "HEAD"])).not.toBe(s.base);

    await s.cli.freshWorktree(dir, s.base);

    expect(git(dir, ["rev-parse", "HEAD"])).toBe(s.base);
    expect(git(dir, ["status", "--porcelain", "--ignored"])).toBe("");
    for (const gone of ["untracked.txt", "staged.txt", "after-commit.txt", join("node_modules", "ignored.js")]) {
      expect(existsSync(join(dir, gone))).toBe(false);
    }
    expect(readFileSync(join(dir, "src", "cart.ts"), "utf8")).toBe(readFileSync(join(s.repo, "src", "cart.ts"), "utf8"));
    expect(existsSync(join(dir, "test", "dates.test.ts"))).toBe(true);
    // One registration for the worktree, not two.
    expect(git(s.repo, ["worktree", "list", "--porcelain"]).split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(2);
  });

  it("recovers when the folder was deleted behind git's back, or is a plain folder", async () => {
    const s = setup();
    const dir = await worktreeAt(s, "one");
    rmSync(dir, { recursive: true });
    await s.cli.freshWorktree(dir, s.base);
    expect(git(dir, ["status", "--porcelain"])).toBe("");

    const plain = s.wt("plain");
    mkdirSync(plain, { recursive: true });
    writeFileSync(join(plain, "junk.txt"), "x");
    await s.cli.freshWorktree(plain, s.base);
    expect(existsSync(join(plain, "junk.txt"))).toBe(false);
    expect(git(plain, ["rev-parse", "HEAD"])).toBe(s.base);
  });

  it("creates parent folders, and works for a path with spaces and shell characters without running anything", async () => {
    const s = setup();
    const name = join("deep", "er", "a b; touch pwned; $(touch pwned2) `touch pwned3`");
    const dir = await worktreeAt(s, name);
    expect(git(dir, ["status", "--porcelain"])).toBe("");
    for (const where of [s.repo, s.root, dir, process.cwd()]) {
      for (const marker of ["pwned", "pwned2", "pwned3"]) {
        expect(existsSync(join(where, marker))).toBe(false);
      }
    }
  });

  it("fails for a sha the repository does not have, and refuses anything but a full sha", async () => {
    const s = setup();
    await expect(s.cli.freshWorktree(s.wt("x"), "a".repeat(40))).rejects.toBeInstanceOf(GitError);
    for (const bad of ["main", "HEAD", "--detach", "-f", s.base.slice(0, 10), `${s.base}\n`, ""]) {
      await expect(s.cli.freshWorktree(s.wt("x"), bad)).rejects.toBeInstanceOf(UnsafeGitInputError);
    }
    expect(existsSync(s.wt("x"))).toBe(false);
  });

  it("never deletes anything outside the worktree root", async () => {
    const s = setup();
    const outside = join(s.parent, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "canary.txt"), "keep me");
    writeFileSync(join(s.parent, "sibling-canary.txt"), "keep me");
    symlinkSync(outside, join(s.root, "link"));
    const hostile = [
      outside,
      join(s.root, "..", "outside"),
      `${s.root}/a/../../outside`,
      s.root,
      `${s.root}/`,
      s.repo,
      join(s.repo, "src"),
      s.parent,
      "/",
      join(s.root, "link", "wt"),
      "-f",
      "--force",
      "relative/path",
      "",
      `${s.root}/a\0b`,
    ];
    for (const path of hostile) {
      await expect(s.cli.freshWorktree(path, s.base)).rejects.toBeInstanceOf(UnsafeGitInputError);
    }
    expect(readFileSync(join(outside, "canary.txt"), "utf8")).toBe("keep me");
    expect(readFileSync(join(s.parent, "sibling-canary.txt"), "utf8")).toBe("keep me");
    expect(existsSync(join(s.repo, ".git"))).toBe(true);
    expect(existsSync(join(s.repo, "src", "cart.ts"))).toBe(true);
    expect(readdirSync(outside)).toEqual(["canary.txt"]);

    // A symlink inside the root is removed as a link; what it points to stays.
    await s.cli.freshWorktree(join(s.root, "link"), s.base);
    expect(readFileSync(join(outside, "canary.txt"), "utf8")).toBe("keep me");
    expect(git(join(s.root, "link"), ["rev-parse", "HEAD"])).toBe(s.base);
  });
});

const BLOB = Buffer.from(Array.from({ length: 600 }, (_, i) => (i * 7) % 256));
const EXPECTED_FILES = [
  "BUGS.md",
  "assets/blob.bin",
  "crlf.txt",
  "docs/my notes.md",
  "données.txt",
  "empty.txt",
  "no-newline.txt",
  "src/cart.ts",
  "src/new.ts",
  "test/cart-renamed.test.ts",
  "test/cart.test.ts",
  "test/dates.test.ts",
];

/** Change, add and delete files in a worktree: text, binary, empty, CRLF, odd names, a mode change. */
function messUp(dir: string): void {
  writeFileSync(join(dir, "src", "cart.ts"), `${readFileSync(join(dir, "src", "cart.ts"), "utf8")}// changed\n`);
  writeFileSync(join(dir, "src", "new.ts"), "export const n = 1;\n");
  rmSync(join(dir, "test", "dates.test.ts"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "assets", "blob.bin"), BLOB);
  chmodSync(join(dir, "BUGS.md"), 0o755);
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs", "my notes.md"), "notes\n");
  writeFileSync(join(dir, "données.txt"), "d\n");
  writeFileSync(join(dir, "crlf.txt"), "a\r\nb\r\n");
  writeFileSync(join(dir, "no-newline.txt"), "x");
  writeFileSync(join(dir, "empty.txt"), "");
  // A rename with identical content: both paths must be listed and the patch must still apply.
  renameSync(join(dir, "test", "cart.test.ts"), join(dir, "test", "cart-renamed.test.ts"));
  mkdirSync(join(dir, "node_modules"));
  writeFileSync(join(dir, "node_modules", "ignored.js"), "ignored");
}

function withoutIgnored(tree: ReturnType<typeof snapshotTree>): ReturnType<typeof snapshotTree> {
  return Object.fromEntries(Object.entries(tree).filter(([name]) => !name.startsWith("node_modules")));
}

describe("diffToPatch and applyPatch", () => {
  it("round trip: change, add and delete files, then apply to a fresh worktree gives an identical tree", async () => {
    const s = setup();
    const a = await worktreeAt(s, "a");
    messUp(a);
    const patchFile = join(s.parent, "patches", "fix.patch");
    const ref = await s.cli.diffToPatch(a, patchFile);

    expect(ref.path).toBe(patchFile);
    expect(ref.files).toEqual(EXPECTED_FILES);
    const bytes = readFileSync(patchFile);
    expect(ref.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(bytes.toString("latin1")).toContain("GIT binary patch");

    const b = await worktreeAt(s, "b");
    await s.cli.applyPatch(b, patchFile);
    const expected = withoutIgnored(snapshotTree(a));
    expect(Object.keys(expected)).toContain("assets/blob.bin");
    expect(withoutIgnored(snapshotTree(b))).toEqual(expected);
    expect(existsSync(join(b, "node_modules"))).toBe(false);
    expect(readFileSync(join(b, "assets", "blob.bin")).equals(BLOB)).toBe(true);
    expect(statSync(join(b, "BUGS.md")).mode & 0o111).not.toBe(0);
    expect(readFileSync(join(b, "crlf.txt"), "utf8")).toBe("a\r\nb\r\n");
  });

  it("does not stage anything in the worktree it reads, and gives the same patch again", async () => {
    const s = setup();
    const a = await worktreeAt(s, "a");
    messUp(a);
    const first = await s.cli.diffToPatch(a, join(s.parent, "one.patch"));
    expect(git(a, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(a, ["ls-files", "--others", "--exclude-standard"]).split("\n")).toContain("src/new.ts");
    const second = await s.cli.diffToPatch(a, join(s.parent, "two.patch"));
    expect(second.sha256).toBe(first.sha256);
    expect(second.files).toEqual(first.files);
  });

  it("an unchanged worktree gives an empty patch with no files, and applying it changes nothing", async () => {
    const s = setup();
    const a = await worktreeAt(s, "a");
    const ref = await s.cli.diffToPatch(a, join(s.parent, "empty.patch"));
    expect(ref.files).toEqual([]);
    expect(statSync(ref.path).size).toBe(0);
    expect(ref.sha256).toBe(createHash("sha256").digest("hex"));
    await s.cli.applyPatch(a, ref.path);
    expect(git(a, ["status", "--porcelain"])).toBe("");
  });

  it("a patch that does not apply fails and leaves the worktree as it was", async () => {
    const s = setup();
    const a = await worktreeAt(s, "a");
    messUp(a);
    const ref = await s.cli.diffToPatch(a, join(s.parent, "fix.patch"));
    const b = await worktreeAt(s, "b");
    await s.cli.applyPatch(b, ref.path);
    const before = snapshotTree(b);
    // git's own word that it does not fit: the one failure a proof rule may judge.
    await expect(s.cli.applyPatch(b, ref.path)).rejects.toBeInstanceOf(PatchDoesNotApplyError);
    await expect(s.cli.applyPatch(b, ref.path)).rejects.toBeInstanceOf(GitError);
    expect(snapshotTree(b)).toEqual(before);
    await expect(s.cli.applyPatch(b, join(s.parent, "missing.patch"))).rejects.toThrow();
  });

  it.each([
    ["a path that climbs out of the worktree", "../escape.txt"],
    ["a path into .git", ".git/hooks/pre-commit"],
  ])("refuses a patch with %s and writes nothing", async (_name, target) => {
    const s = setup();
    const b = await worktreeAt(s, "b");
    const patch = join(s.parent, "hostile.patch");
    writeFileSync(patch, `diff --git a/${target} b/${target}\nnew file mode 100755\n--- /dev/null\n+++ b/${target}\n@@ -0,0 +1 @@\n+pwned\n`);
    await expect(s.cli.applyPatch(b, patch)).rejects.toBeInstanceOf(GitError);
    // A path git refuses for safety is not a patch that "does not apply": it is thrown as a plain GitError.
    await expect(s.cli.applyPatch(b, patch)).rejects.not.toBeInstanceOf(PatchDoesNotApplyError);
    expect(existsSync(join(s.root, "escape.txt"))).toBe(false);
    expect(existsSync(join(b, "..", "escape.txt"))).toBe(false);
    expect(git(b, ["status", "--porcelain"])).toBe("");
  });

  it("refuses a patch that writes through a symlink it creates", async () => {
    const s = setup();
    const b = await worktreeAt(s, "b");
    const outside = join(s.parent, "outside");
    mkdirSync(outside);
    const patch = join(s.parent, "link.patch");
    writeFileSync(
      patch,
      "diff --git a/lnk b/lnk\nnew file mode 120000\n--- /dev/null\n+++ b/lnk\n@@ -0,0 +1 @@\n+../../outside\n\\ No newline at end of file\n" +
        "diff --git a/lnk/pwn.txt b/lnk/pwn.txt\nnew file mode 100644\n--- /dev/null\n+++ b/lnk/pwn.txt\n@@ -0,0 +1 @@\n+pwned\n",
    );
    await expect(s.cli.applyPatch(b, patch)).rejects.toBeInstanceOf(GitError);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("refuses a patch file name that is an option or relative", async () => {
    const s = setup();
    const b = await worktreeAt(s, "b");
    for (const bad of ["--stat", "-", "--unsafe-paths", "--directory=/tmp", "fix.patch", ""]) {
      await expect(s.cli.applyPatch(b, bad)).rejects.toBeInstanceOf(UnsafeGitInputError);
      await expect(s.cli.diffToPatch(b, bad)).rejects.toBeInstanceOf(UnsafeGitInputError);
    }
  });
});

describe("worktree arguments are checked for every operation", () => {
  const operations: [string, (cli: GitCli, worktree: string, s: Setup) => Promise<unknown>][] = [
    ["applyPatch", (cli, w, s) => cli.applyPatch(w, join(s.parent, "p.patch"))],
    ["diffToPatch", (cli, w, s) => cli.diffToPatch(w, join(s.parent, "made.patch"))],
    ["commit", (cli, w) => cli.commit(w, "msg", "2020-01-01T00:00:00Z")],
    ["pushBranch", (cli, w, s) => cli.pushBranch(w, "pbm/gh-1", s.base)],
  ];

  it.each(operations)("%s refuses the main repository, paths outside the root and option-like paths", async (_name, op) => {
    const s = setup();
    addBareRemote(s.repo, s.parent);
    writeFileSync(join(s.parent, "p.patch"), "");
    writeFileSync(join(s.repo, "stray.txt"), "stray");
    const hostile = [s.repo, join(s.repo, "src"), join(s.root, "..", "repo"), s.parent, s.root, "-C", "--git-dir=/x", "", "/"];
    for (const path of hostile) {
      await expect(op(s.cli, path, s)).rejects.toBeInstanceOf(UnsafeGitInputError);
    }
    expect(git(s.repo, ["rev-parse", "HEAD"])).toBe(s.base);
    expect(git(s.repo, ["status", "--porcelain"])).toBe("?? stray.txt");
    expect(existsSync(join(s.parent, "made.patch"))).toBe(false);
    expect(git(s.repo, ["ls-remote", "origin"])).toBe("");
  });

  it("a folder that is not a worktree of the clone is refused, never read as the repository around it", async () => {
    const parent = realpathSync(tempDir());
    const repo = createTempRepo(parent).path;
    const root = join(repo, ".wt");
    const cli = new GitCli({ repoPath: repo, worktreeRoot: root });
    const plain = join(root, "plain");
    mkdirSync(plain, { recursive: true });
    writeFileSync(join(plain, "stray.txt"), "stray");
    await expect(cli.commit(plain, "msg", "2020-01-01T00:00:00Z")).rejects.toBeInstanceOf(UntrustedWorktreeError);
    await expect(cli.diffToPatch(plain, join(parent, "x.patch"))).rejects.toBeInstanceOf(UntrustedWorktreeError);
    expect(git(repo, ["log", "--format=%H"]).split("\n")).toHaveLength(1);
    expect(git(repo, ["diff", "--cached", "--name-only"])).toBe("");
  });
});

const MSG = "Fix cart total\n\nBug gh-1.\n";
const AT = "2020-01-01T00:00:00Z";

/** A worktree at the base with the same edits every time (or other `content`). */
async function edited(s: Setup, name: string, content = "// fixed\n"): Promise<string> {
  const dir = await worktreeAt(s, name);
  writeFileSync(join(dir, "src", "cart.ts"), content);
  writeFileSync(join(dir, "test", "extra.test.ts"), "extra\n");
  rmSync(join(dir, "test", "dates.test.ts"));
  return dir;
}

describe("commit", () => {
  it("gives the same sha twice for the same tree, message and date", async () => {
    const s = setup();
    const a = await edited(s, "a");
    const b = await edited(s, "b");
    const first = await s.cli.commit(a, MSG, AT);
    const second = await s.cli.commit(b, MSG, AT);
    expect(first).toMatch(/^[0-9a-f]{40}$/);
    expect(second).toBe(first);
    expect(git(a, ["rev-parse", "HEAD"])).toBe(first);
    expect(git(a, ["status", "--porcelain"])).toBe("");
  });

  it("does not depend on whether the message ends with a newline", async () => {
    const s = setup();
    const withNewline = await s.cli.commit(await edited(s, "a"), "Fix cart total\n", AT);
    expect(await s.cli.commit(await edited(s, "b"), "Fix cart total", AT)).toBe(withNewline);
  });

  it.each([
    ["another date", MSG, "2020-01-01T00:00:01Z", "// fixed\n"],
    ["another message", "Fix cart totals\n", AT, "// fixed\n"],
    ["another tree", MSG, AT, "// fixed differently\n"],
  ])("gives another sha for %s", async (_name, msg, at, content) => {
    const s = setup();
    const reference = await s.cli.commit(await edited(s, "a"), MSG, AT);
    expect(await s.cli.commit(await edited(s, "b", content), msg, at)).not.toBe(reference);
  });

  it("fixes author, committer and both dates, and the parent is the base", async () => {
    const s = setup();
    const sha = await s.cli.commit(await edited(s, "a"), MSG, AT);
    const object = git(s.repo, ["cat-file", "-p", sha]).split("\n");
    const identity = `${PBM_AUTHOR_NAME} <${PBM_AUTHOR_EMAIL}> ${SEED_EPOCH} +0000`;
    expect(PBM_AUTHOR_EMAIL).toBe("pbm@users.noreply.github.com");
    expect(object).toContain(`author ${identity}`);
    expect(object).toContain(`committer ${identity}`);
    expect(object).toContain(`parent ${s.base}`);
    expect(git(s.repo, ["log", "-1", "--format=%B", sha])).toBe(MSG.trim());
  });

  it("turns any ISO instant into the same moment: an offset gives the same sha as Z", async () => {
    const s = setup();
    const z = await s.cli.commit(await edited(s, "a"), MSG, AT);
    const offset = await s.cli.commit(await edited(s, "b"), MSG, "2020-01-01T05:30:00.250+05:30");
    expect(offset).toBe(z);
  });

  it("commits added, changed and deleted files, and nothing is left over", async () => {
    const s = setup();
    const a = await edited(s, "a");
    mkdirSync(join(a, "node_modules"));
    writeFileSync(join(a, "node_modules", "x.js"), "x");
    const sha = await s.cli.commit(a, MSG, AT);
    expect(git(a, ["show", "--name-status", "--format=", "--no-renames", sha]).split("\n")).toEqual([
      "M\tsrc/cart.ts",
      "D\ttest/dates.test.ts",
      "A\ttest/extra.test.ts",
    ]);
    expect(git(a, ["ls-files", "node_modules"])).toBe("");
  });

  it("keeps a message that looks like options or shell code exactly as written, and runs nothing", async () => {
    const s = setup();
    const msg = "- not an option\n\n$(touch pwned) `touch pwned2`; touch pwned3 && echo \"q\" 'r' \\n %s\n";
    const sha = await s.cli.commit(await edited(s, "a"), msg, AT);
    expect(git(s.repo, ["log", "-1", "--format=%B", sha])).toBe(msg.trim());
    for (const marker of ["pwned", "pwned2", "pwned3"]) {
      expect(existsSync(join(s.repo, marker)) || existsSync(join(s.root, marker)) || existsSync(join(process.cwd(), marker))).toBe(false);
    }
  });

  it("refuses an empty message and dates that are not a full ISO instant, and commits nothing", async () => {
    const s = setup();
    const a = await edited(s, "a");
    for (const msg of ["", "  \n", "a\0b"]) {
      await expect(s.cli.commit(a, msg, AT)).rejects.toBeInstanceOf(UnsafeGitInputError);
    }
    for (const at of ["", "yesterday", "2020-01-01", "2020-01-01T00:00:00", "2020-13-45T00:00:00Z", "@1577836800", "1577836800 +0000", "2020-01-01T00:00:00Z; touch pwned", "2020-01-01T00:00:00Z\n"]) {
      await expect(s.cli.commit(a, MSG, at)).rejects.toBeInstanceOf(UnsafeGitInputError);
    }
    expect(git(a, ["rev-parse", "HEAD"])).toBe(s.base);
  });

  it("fails when there is nothing to commit", async () => {
    const s = setup();
    await expect(s.cli.commit(await worktreeAt(s, "a"), MSG, AT)).rejects.toBeInstanceOf(GitError);
  });

  it("ignores the surrounding environment, the machine's git config and the repository's hooks", async () => {
    const s = setup();
    const a = await edited(s, "a");
    const reference = await s.cli.commit(await edited(s, "ref"), MSG, AT);

    const hooks = join(s.repo, ".git", "hooks");
    const marker = join(s.parent, "hook-ran");
    for (const hook of ["pre-commit", "commit-msg", "post-commit", "reference-transaction"]) {
      writeFileSync(join(hooks, hook), `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`);
      chmodSync(join(hooks, hook), 0o755);
    }
    const globalConfig = join(s.parent, "global-config");
    writeFileSync(globalConfig, "[user]\n\tname = Mallory\n\temail = mallory@example.invalid\n[commit]\n\tgpgsign = true\n");
    vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
    vi.stubEnv("GIT_AUTHOR_NAME", "Mallory");
    vi.stubEnv("GIT_AUTHOR_EMAIL", "mallory@example.invalid");
    vi.stubEnv("GIT_COMMITTER_NAME", "Mallory");
    vi.stubEnv("GIT_AUTHOR_DATE", "2001-02-03T04:05:06Z");
    vi.stubEnv("GIT_COMMITTER_DATE", "2001-02-03T04:05:06Z");
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "core.hooksPath");
    vi.stubEnv("GIT_CONFIG_VALUE_0", hooks);
    vi.stubEnv("GIT_DIR", join(s.repo, ".git"));
    vi.stubEnv("GIT_WORK_TREE", s.repo);
    vi.stubEnv("GIT_INDEX_FILE", join(s.parent, "elsewhere-index"));

    expect(await s.cli.commit(a, MSG, AT)).toBe(reference);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(s.parent, "elsewhere-index"))).toBe(false);
    expect(git(s.repo, ["status", "--porcelain"])).toBe("");
  });
});

const BRANCH = "pbm/gh-1";

/** A bare repository in a folder of its own that no remote of the clone names. */
function bareFolder(parent: string, name: string): string {
  const path = join(parent, name);
  mkdirSync(path, { recursive: true });
  git(path, ["init", "-q", "--bare"]);
  return path;
}

function remoteRef(bare: string, branch: string): string | undefined {
  try {
    return git(bare, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  } catch {
    return undefined;
  }
}

describe("pushBranch and remoteBranchSha", () => {
  it("pushes a new branch, reports it, and says already when the remote has the same sha", async () => {
    const s = setup();
    const bare = addBareRemote(s.repo, s.parent);
    const sha = await s.cli.commit(await edited(s, "a"), MSG, AT);
    expect(await s.cli.remoteBranchSha(BRANCH)).toBeUndefined();

    expect(await s.cli.pushBranch(s.wt("a"), BRANCH, sha)).toBe("pushed");
    expect(remoteRef(bare, BRANCH)).toBe(sha);
    expect(await s.cli.remoteBranchSha(BRANCH)).toBe(sha);

    expect(await s.cli.pushBranch(s.wt("a"), BRANCH, sha)).toBe("already");
    expect(remoteRef(bare, BRANCH)).toBe(sha);
  });

  it("pushes a fast-forward but never overwrites a branch that moved somewhere else", async () => {
    const s = setup();
    const bare = addBareRemote(s.repo, s.parent);
    const a = await edited(s, "a");
    const first = await s.cli.commit(a, MSG, AT);
    await s.cli.pushBranch(a, BRANCH, first);

    const other = await s.cli.commit(await edited(s, "b", "// other\n"), MSG, AT);
    expect(other).not.toBe(first);
    await expect(s.cli.pushBranch(s.wt("b"), BRANCH, other)).rejects.toBeInstanceOf(GitError);
    expect(remoteRef(bare, BRANCH)).toBe(first);

    writeFileSync(join(a, "more.txt"), "more\n");
    const child = await s.cli.commit(a, "More\n", AT);
    expect(await s.cli.pushBranch(a, BRANCH, child)).toBe("pushed");
    expect(remoteRef(bare, BRANCH)).toBe(child);
  });

  it("remoteBranchSha matches the exact branch, not refs that merely end the same way", async () => {
    const s = setup();
    const bare = addBareRemote(s.repo, s.parent);
    git(s.repo, ["push", "-q", "origin", "main"]);
    git(bare, ["update-ref", "refs/heads/pbm/gh-10", s.base]);
    git(bare, ["update-ref", "refs/heads/x/pbm/gh-1", s.base]);
    git(bare, ["update-ref", "refs/tags/pbm/gh-1", s.base]);
    // git's pattern matching also lists a ref that has our ref as its tail.
    git(bare, ["update-ref", "refs/heads/refs/heads/pbm/gh-1", s.base]);
    expect(await s.cli.remoteBranchSha(BRANCH)).toBeUndefined();
    expect(await s.cli.remoteBranchSha("pbm/gh-10")).toBe(s.base);
    expect(await s.cli.remoteBranchSha("main")).toBe(s.base);
  });

  it("uses the remote named in the constructor", async () => {
    const s = setup({ remote: "upstream" });
    const origin = addBareRemote(s.repo, s.parent, "origin.git");
    const upstream = join(s.parent, "upstream.git");
    mkdirSync(upstream);
    git(upstream, ["init", "-q", "--bare"]);
    git(s.repo, ["remote", "add", "upstream", upstream]);
    const a = await edited(s, "a");
    const sha = await s.cli.commit(a, MSG, AT);
    expect(await s.cli.pushBranch(a, BRANCH, sha)).toBe("pushed");
    expect(remoteRef(upstream, BRANCH)).toBe(sha);
    expect(remoteRef(origin, BRANCH)).toBeUndefined();
    expect(await s.cli.remoteBranchSha(BRANCH)).toBe(sha);
  });

  it("refuses to push when the remote has two push urls; nothing is pushed", async () => {
    const s = setup();
    const first = addBareRemote(s.repo, s.parent);
    const second = bareFolder(s.parent, "second.git");
    const a = await edited(s, "a");
    const sha = await s.cli.commit(a, MSG, AT);
    appendFileSync(join(s.repo, ".git", "config"), `\n[remote "origin"] url = ${second}\n`);
    await expect(s.cli.pushBranch(a, BRANCH, sha)).rejects.toThrow(/2 push urls/);
    expect(remoteRef(first, BRANCH)).toBeUndefined();
    expect(remoteRef(second, BRANCH)).toBeUndefined();
  });

  it("looks again before each push: a second url added after a first push is refused", async () => {
    const s = setup();
    const first = addBareRemote(s.repo, s.parent);
    const second = bareFolder(s.parent, "second.git");
    const a = await edited(s, "a");
    const sha = await s.cli.commit(a, MSG, AT);
    expect(await s.cli.pushBranch(a, BRANCH, sha)).toBe("pushed");
    writeFileSync(join(a, "more.txt"), "more\n");
    const child = await s.cli.commit(a, "More\n", AT);
    appendFileSync(join(s.repo, ".git", "config"), `\n[REMOTE "origin"]\n\turl = ${second}\n`);
    await expect(s.cli.pushBranch(a, BRANCH, child)).rejects.toThrow(/push urls/);
    expect(remoteRef(first, BRANCH)).toBe(sha);
    expect(remoteRef(second, BRANCH)).toBeUndefined();
  });

  it("in local-only mode asks and pushes only when fetch and push are each one existing folder", async () => {
    const s = setup();
    const bare = addBareRemote(s.repo, s.parent);
    const cli = new GitCli({ repoPath: s.repo, worktreeRoot: join(s.parent, "wt"), localRemoteOnly: true });
    expect(await cli.remoteBranchSha(BRANCH)).toBeUndefined();
    expect(await cli.remoteUrls()).toEqual({ fetch: [bare], push: [bare] });
    git(s.repo, ["remote", "set-url", "origin", "https://example.invalid/x.git"]);
    await expect(cli.remoteBranchSha(BRANCH)).rejects.toBeInstanceOf(UnsafeGitInputError);
  });

  it("fails with a git error when the remote does not exist", async () => {
    const s = setup();
    await expect(s.cli.remoteBranchSha(BRANCH)).rejects.toBeInstanceOf(GitError);
  });

  it("refuses hostile branch names and shas before git sees them, and the remote is untouched", async () => {
    const s = setup();
    const bare = addBareRemote(s.repo, s.parent);
    git(s.repo, ["push", "-q", "origin", "main"]);
    const a = await edited(s, "a");
    const sha = await s.cli.commit(a, MSG, AT);
    const before = git(bare, ["for-each-ref"]);
    const branches = ["--delete", "-f", "--mirror", "--all", "-", "../x", "pbm/../x", "refs/heads/x:refs/heads/main", ":main", "+main", "main:main", "a b", "pbm/gh-1;touch pwned", "", "pbm/", "/pbm"];
    for (const branch of branches) {
      await expect(s.cli.pushBranch(a, branch, sha)).rejects.toBeInstanceOf(UnsafeGitInputError);
      await expect(s.cli.remoteBranchSha(branch)).rejects.toBeInstanceOf(UnsafeGitInputError);
    }
    for (const badSha of ["--force", "HEAD", "main", "", sha.slice(0, 12), `${sha}:refs/heads/main`, `+${sha}`]) {
      await expect(s.cli.pushBranch(a, BRANCH, badSha)).rejects.toBeInstanceOf(UnsafeGitInputError);
    }
    expect(git(bare, ["for-each-ref"])).toBe(before);
    expect(existsSync(join(s.repo, "pwned"))).toBe(false);
  });
});
