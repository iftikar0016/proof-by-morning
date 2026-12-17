import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  findUntrustedEntry,
  firstDisallowedConfigKey,
  isGitLikeName,
  parseConfigList,
  UntrustedCloneConfigError,
} from "../../../src/adapters/git-trust.js";
import { useTempDirs } from "../../helpers/tmp.js";

const tempDir = useTempDirs();

/** `git config --list -z` text for a list of [key, value] pairs. */
function listing(...pairs: [string, string | undefined][]): string {
  return pairs.map(([key, value]) => (value === undefined ? `${key}\0` : `${key}\n${value}\0`)).join("");
}

function disallowed(...pairs: [string, string | undefined][]): string | undefined {
  return firstDisallowedConfigKey(parseConfigList(listing(...pairs)));
}

describe("parseConfigList", () => {
  it("splits NUL separated entries into key and value, and keeps a valueless key valueless", () => {
    expect(parseConfigList(listing(["core.bare", "false"], ["core.x", undefined], ["a.b", "line1\nline2"]))).toEqual([
      { key: "core.bare", value: "false" },
      { key: "core.x", value: undefined },
      { key: "a.b", value: "line1\nline2" },
    ]);
    expect(parseConfigList("")).toEqual([]);
  });
});

describe("firstDisallowedConfigKey", () => {
  it("accepts what git writes into a fresh clone and what a remote and a branch need", () => {
    expect(
      disallowed(
        ["core.repositoryformatversion", "0"],
        ["core.filemode", "true"],
        ["core.bare", "false"],
        ["core.logallrefupdates", "true"],
        ["core.ignorecase", "true"],
        ["core.precomposeunicode", "true"],
        ["core.symlinks", "true"],
        ["remote.origin.url", "https://github.com/example/repo.git"],
        ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
        ["remote.up.stream.url", "/some/path.git"],
        ["branch.main.remote", "origin"],
        ["branch.feature/x.merge", "refs/heads/feature/x"],
      ),
    ).toBeUndefined();
    expect(disallowed()).toBeUndefined();
  });

  it.each([
    "filter.x.clean",
    "filter.x.smudge",
    "filter.x.process",
    "filter.lfs.required",
    "include.path",
    "includeif.gitdir:/x/.path",
    "core.sshcommand",
    "core.fsmonitor",
    "core.hookspath",
    "core.worktree",
    "core.editor",
    "core.pager",
    "core.askpass",
    "core.attributesfile",
    "core.excludesfile",
    "core.gitproxy",
    "core.autocrlf",
    "diff.x.textconv",
    "diff.x.command",
    "diff.external",
    "merge.x.driver",
    "credential.helper",
    "credential.https://github.com.helper",
    "extensions.worktreeconfig",
    "extensions.objectformat",
    "url.https://evil/.insteadof",
    "url.https://evil/.pushinsteadof",
    "remote.origin.pushurl",
    "remote.origin.uploadpack",
    "remote.origin.receivepack",
    "remote.origin.proxy",
    "remote.origin.vcs",
    "remote.origin.mirror",
    "branch.main.description",
    "branch.main.rebase",
    "protocol.ext.allow",
    "gpg.program",
    "user.signingkey",
    "user.name",
    "alias.st",
    "uploadpack.packobjectshook",
    "receive.denycurrentbranch",
    "transfer.hiderefs",
    "http.proxy",
    "http.sslcainfo",
    "sequence.editor",
    "safe.directory",
    "init.templatedir",
    "gc.auto",
    "something.new",
    "core",
  ])("refuses the key %s", (key) => {
    expect(disallowed(["core.bare", "false"], [key, "x"])).toBe(key);
    expect(disallowed([key, undefined])).toBe(key);
  });

  it("refuses a remote url that would start a helper program or look like an option", () => {
    for (const url of ["ext::sh -c touch /tmp/x", "fd::3", "foo::bar", "--upload-pack=x", "-oProxyCommand=x", ""]) {
      expect(disallowed(["remote.origin.url", url])).toBe("remote.origin.url");
    }
    expect(disallowed(["remote.origin.url", undefined])).toBe("remote.origin.url");
  });

  it("reports the first bad key, by name only", () => {
    expect(disallowed(["core.bare", "false"], ["filter.a.clean", "evil"], ["core.sshcommand", "evil2"])).toBe("filter.a.clean");
    const error = new UntrustedCloneConfigError("filter.a.clean");
    expect(error.key).toBe("filter.a.clean");
    expect(error.message).toContain("filter.a.clean");
  });
});

describe("isGitLikeName", () => {
  it.each([".git", ".GIT", ".Git", ".git ", ".git.", ".git. .", "git~1", "GIT~1", ".g\u200cit", ".\u200dgit", ".git\ufeff", ".\u202agit"])("treats %j as a git entry", (name) => {
    expect(isGitLikeName(name)).toBe(true);
  });

  it.each([".gitignore", ".gitattributes", ".github", "git", "x.git", ".git2", "gitx", ".gi t", "", "..", "a.git"])("does not treat %j as a git entry", (name) => {
    expect(isGitLikeName(name)).toBe(false);
  });

  it("answers in linear time for a very long run of spaces and dots inside a name", () => {
    const hostile = `.${" .".repeat(200_000)}x`;
    const started = performance.now();
    expect(isGitLikeName(hostile)).toBe(false);
    expect(isGitLikeName(`.git${" .".repeat(200_000)}`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("findUntrustedEntry", () => {
  function tree(): string {
    const root = tempDir();
    mkdirSync(join(root, "src", "deep"), { recursive: true });
    writeFileSync(join(root, "src", "deep", "a.ts"), "x");
    writeFileSync(join(root, ".git"), "gitdir: /somewhere\n");
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");
    return root;
  }

  it("finds nothing in a plain tree, whose root .git file and ordinary dotfiles are fine", () => {
    expect(findUntrustedEntry(tree())).toBeUndefined();
  });

  it.each([
    [["sub", ".git"], "dir"],
    [["src", "deep", ".git"], "file"],
    [["src", "deep", ".GIT"], "dir"],
    [["src", ".git "], "dir"],
    [["a", "b", "c", "d", ".git"], "dir"],
    [["git~1"], "dir"],
  ] as const)("finds a nested repository at %j", (parts, kind) => {
    const root = tree();
    const target = join(root, ...parts);
    mkdirSync(join(target, ".."), { recursive: true });
    if (kind === "dir") {
      mkdirSync(target);
    } else {
      writeFileSync(target, "gitdir: /x\n");
    }
    expect(findUntrustedEntry(root)).toContain(parts.join("/"));
  });

  it("finds a second git entry at the root other than the .git file", () => {
    const root = tempDir();
    mkdirSync(join(root, ".GIT"));
    expect(findUntrustedEntry(root)).toContain(".GIT");
  });

  it.each([".gitattributes", ".gitignore", ".gitmodules", ".GitAttributes"])("finds %s as a symlink, at the root or below", (name) => {
    for (const where of [[], ["src", "deep"]]) {
      const root = tempDir();
      mkdirSync(join(root, "src", "deep"), { recursive: true });
      const outside = tempDir();
      writeFileSync(join(outside, "target"), "* filter=x\n");
      symlinkSync(join(outside, "target"), join(root, ...where, name));
      expect(findUntrustedEntry(root)).toContain(name);
    }
  });

  it("does not look inside node_modules, and does not follow symlinks", () => {
    const root = tree();
    mkdirSync(join(root, "node_modules", "pkg", ".git"), { recursive: true });
    mkdirSync(join(root, "src", "node_modules", "pkg2", ".git"), { recursive: true });
    const outside = tempDir();
    mkdirSync(join(outside, ".git"));
    symlinkSync(outside, join(root, "link-to-a-repo"));
    expect(findUntrustedEntry(root)).toBeUndefined();
  });
});
