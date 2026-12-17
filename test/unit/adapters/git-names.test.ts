import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertAbsolutePath,
  assertBranchName,
  assertBugKey,
  assertRefName,
  assertRemoteName,
  assertSha,
  branchForBug,
  resolveInside,
  UnsafeGitInputError,
  worktreePathFor,
} from "../../../src/adapters/git-names.js";
import { useTempDirs } from "../../helpers/tmp.js";

const tempDir = useTempDirs();

const SHA40 = "0123456789abcdef0123456789abcdef01234567";

function rejects(fn: () => unknown): void {
  expect(fn).toThrow(UnsafeGitInputError);
}

describe("assertBugKey", () => {
  it.each(["gh-1", "gh-12345", "sq-AX3_f-9", "sq--x", "sq-a"])("accepts %s", (key) => {
    expect(() => assertBugKey(key)).not.toThrow();
  });

  it.each([
    "",
    "-rf",
    "--upload-pack=evil",
    "gh-0",
    "gh-01",
    "gh-1a",
    "gh--1",
    "gh-1/../../x",
    "gh-1\n",
    "sq-",
    "sq-../x",
    "sq-a/b",
    "sq-a b",
    "sq-a;rm -rf x",
    "sq-$(id)",
    "sq-`id`",
    "sq-a\0b",
    "sq-é",
    `sq-${"a".repeat(101)}`,
    "xx-1",
  ])("rejects %j", (key) => {
    rejects(() => assertBugKey(key));
  });
});

describe("branch and ref names", () => {
  it.each(["pbm/gh-12", "pbm/sq-AX3_f", "main", "release/1.2.3", "a.b"])("accepts the branch %s", (name) => {
    expect(() => assertBranchName(name)).not.toThrow();
  });

  const hostile = [
    "",
    "-d",
    "--delete",
    "--mirror",
    "-",
    "pbm/-x",
    "../x",
    "pbm/../x",
    "a..b",
    "/abs",
    "a//b",
    "a/",
    "a.",
    ".hidden",
    "a/.hidden",
    "x.lock",
    "a/x.lock/b",
    "a b",
    "a\tb",
    "a\nb",
    "a:b",
    "a~1",
    "a^",
    "a@{1}",
    "a*",
    "a?",
    "a[",
    "a\\b",
    "a;b",
    "$(id)",
    "a\0b",
    "é",
    "a".repeat(201),
  ];

  it.each(hostile)("rejects the branch %j", (name) => {
    rejects(() => assertBranchName(name));
  });

  it.each(["main", "origin/main", "v1.2.3", SHA40, "HEAD"])("accepts the ref %s", (ref) => {
    expect(() => assertRefName(ref)).not.toThrow();
  });

  it.each(hostile)("rejects the ref %j", (ref) => {
    rejects(() => assertRefName(ref));
  });
});

describe("assertSha", () => {
  it("accepts 40 and 64 lowercase hex digits", () => {
    expect(() => assertSha(SHA40)).not.toThrow();
    expect(() => assertSha("a".repeat(64))).not.toThrow();
  });

  it.each(["", "HEAD", SHA40.toUpperCase(), SHA40.slice(1), `${SHA40}0`, `-${SHA40.slice(1)}`, `${SHA40.slice(1)}\n`, "a".repeat(41)])(
    "rejects %j",
    (sha) => {
      rejects(() => assertSha(sha));
    },
  );
});

describe("assertRemoteName", () => {
  it.each(["origin", "up-stream", "r.1"])("accepts %s", (name) => {
    expect(() => assertRemoteName(name)).not.toThrow();
  });

  it.each(["", "-origin", "--upload-pack=x", "a/b", "a b", "ext::sh -c id", "https://example.com/x.git", ".x"])("rejects %j", (name) => {
    rejects(() => assertRemoteName(name));
  });
});

describe("names built from a bug key", () => {
  it("builds the branch from a valid key only", () => {
    expect(branchForBug("gh-12")).toBe("pbm/gh-12");
    rejects(() => branchForBug("--delete"));
    rejects(() => branchForBug("sq-../../x"));
  });

  it("builds the worktree path from a valid key and a known worktree name only", () => {
    expect(worktreePathFor("/w", "gh-12", "a2")).toBe("/w/gh-12/a2");
    expect(worktreePathFor("/w", "sq-ab_c", "repro")).toBe("/w/sq-ab_c/repro");
    expect(worktreePathFor("/w", "gh-1", "proof")).toBe("/w/gh-1/proof");
    rejects(() => worktreePathFor("/w", "sq-../../etc", "a1"));
    rejects(() => worktreePathFor("/w", "gh-1", "../../etc"));
    rejects(() => worktreePathFor("/w", "gh-1", "-rf"));
    rejects(() => worktreePathFor("/w", "gh-1", "a0"));
    rejects(() => worktreePathFor("/w", "gh-1", ""));
  });
});

describe("paths", () => {
  it("requires an absolute path without NUL, so it can never start with a dash", () => {
    expect(assertAbsolutePath("p", "/a/b/../c")).toBe("/a/c");
    for (const bad of ["-rf", "--output=/x", "a/b", "", ".", "..", "/a\0b"]) {
      rejects(() => assertAbsolutePath("p", bad));
    }
  });

  it("resolveInside accepts paths below the root and refuses the rest", () => {
    const root = tempDir();
    expect(resolveInside("w", root, join(root, "a", "b"))).toBe(join(root, "a", "b"));
    expect(resolveInside("w", root, `${root}/a/../b`)).toBe(join(root, "b"));
    rejects(() => resolveInside("w", root, root));
    rejects(() => resolveInside("w", root, `${root}/`));
    rejects(() => resolveInside("w", root, join(root, "..")));
    rejects(() => resolveInside("w", root, join(root, "..", "elsewhere")));
    rejects(() => resolveInside("w", root, `${root}/a/../../elsewhere`));
    rejects(() => resolveInside("w", root, `${root}-sibling/x`));
    rejects(() => resolveInside("w", root, "/etc/passwd"));
    rejects(() => resolveInside("w", root, "relative/path"));
    rejects(() => resolveInside("w", root, "-rf"));
  });

  it("resolveInside refuses a path that reaches outside through a symlink", () => {
    const root = tempDir();
    const outside = tempDir();
    mkdirSync(join(outside, "deep"));
    symlinkSync(outside, join(root, "link"));
    rejects(() => resolveInside("w", root, join(root, "link", "wt")));
    rejects(() => resolveInside("w", root, join(root, "link", "deep", "wt")));
    // The link itself is inside the root; removing it removes only the link.
    expect(resolveInside("w", root, join(root, "link"))).toBe(join(root, "link"));
  });
});
