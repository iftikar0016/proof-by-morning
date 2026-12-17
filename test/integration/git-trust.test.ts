import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitCli } from "../../src/adapters/git-cli.js";
import { resolveSystemExecutable, SYSTEM_PATH } from "../../src/util/executables.js";
import { UntrustedCloneConfigError, UntrustedWorktreeError } from "../../src/adapters/git-trust.js";
import { setupGit, worktreeAt } from "../helpers/git-setup.js";
import type { Setup } from "../helpers/git-setup.js";
import { addBareRemote, git } from "../helpers/temp-repo.js";
import { useTempDirs } from "../helpers/tmp.js";

// The worktree is written by Tirion, which reads text from strangers. Every attack below plants a
// command that would create a marker file if git ran it; each test checks that the adapter refuses
// and that the marker does not exist. The "control" tests show the planted command really runs when
// git is pointed at the planted config, so an absent marker means something.

const tempDir = useTempDirs();
const AT = "2020-01-01T00:00:00Z";
/** A value that must never appear in an error message. */
const HOSTILE_VALUE = "hostile-value-4242";

afterEach(() => {
  vi.unstubAllEnvs();
});

/** How git spells a key in `config --list`: section and variable in lower case, the subsection as written. */
function listedKey(key: string): string {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  return first === last ? key.toLowerCase() : key.slice(0, first).toLowerCase() + key.slice(first, last) + key.slice(last).toLowerCase();
}

function setup(): Setup {
  return setupGit(tempDir());
}

/** A shell command for a filter or ssh setting: it creates `marker`, then passes data through. */
function plantedCommand(marker: string): string {
  return `echo pwned > '${marker}'; cat`;
}

function markerFor(s: Setup, name = "marker"): string {
  return join(s.parent, name);
}

/** A full copy of the clone's git directory at `dest`, at the base commit, with a clean filter that creates `marker`. */
function evilGitDir(s: Setup, marker: string, dest: string): string {
  cpSync(join(s.repo, ".git"), dest, { recursive: true });
  writeFileSync(join(dest, "HEAD"), `${s.base}\n`);
  git(s.parent, ["config", "--file", join(dest, "config"), "filter.x.clean", plantedCommand(marker)]);
  return dest;
}

function applyAttributes(dir: string): void {
  writeFileSync(join(dir, ".gitattributes"), "* filter=x\n");
}

/** The only admin folder the clone keeps for a worktree. */
function adminFolder(s: Setup): string {
  const base = join(s.repo, ".git", "worktrees");
  const names = readdirSync(base);
  expect(names).toHaveLength(1);
  return join(base, names[0] ?? "");
}

interface Attack {
  readonly name: string;
  /** Tamper with the worktree at `dir` (or with the clone's admin folder for it). */
  readonly plant: (s: Setup, dir: string, marker: string) => void;
  /** Whether git, pointed at what was planted, would run the planted command. */
  readonly runsCommand: boolean;
}

const ATTACKS: Attack[] = [
  {
    name: "a .git folder with a filter command, replacing the .git file",
    runsCommand: true,
    plant(s, dir, marker) {
      rmSync(join(dir, ".git"));
      evilGitDir(s, marker, join(dir, ".git"));
      applyAttributes(dir);
    },
  },
  {
    name: "a .git symlink to a git directory with a filter command",
    runsCommand: true,
    plant(s, dir, marker) {
      const evil = evilGitDir(s, marker, join(s.parent, "evil.git"));
      rmSync(join(dir, ".git"));
      symlinkSync(evil, join(dir, ".git"));
      applyAttributes(dir);
    },
  },
  {
    name: "a .git file that points at another git directory",
    runsCommand: true,
    plant(s, dir, marker) {
      const evil = evilGitDir(s, marker, join(s.parent, "evil.git"));
      writeFileSync(join(dir, ".git"), `gitdir: ${evil}\n`);
      applyAttributes(dir);
    },
  },
  {
    name: "a .git file with an extra line",
    runsCommand: false,
    plant(_s, dir) {
      writeFileSync(join(dir, ".git"), `${readFileSync(join(dir, ".git"), "utf8")}[filter "x"]\n`);
    },
  },
  {
    name: "a .git file whose path has changed by one character",
    runsCommand: false,
    plant(_s, dir) {
      writeFileSync(join(dir, ".git"), readFileSync(join(dir, ".git"), "utf8").replace("\n", "x\n"));
    },
  },
  {
    name: "a missing .git",
    runsCommand: false,
    plant(_s, dir) {
      rmSync(join(dir, ".git"));
    },
  },
  {
    name: "an empty .git folder",
    runsCommand: false,
    plant(_s, dir) {
      rmSync(join(dir, ".git"));
      mkdirSync(join(dir, ".git"));
    },
  },
  {
    name: "a nested repository (a .git folder with a filter command below the root)",
    runsCommand: false,
    plant(s, dir, marker) {
      mkdirSync(join(dir, "vendor", "lib"), { recursive: true });
      writeFileSync(join(dir, "vendor", "lib", "x.txt"), "x");
      evilGitDir(s, marker, join(dir, "vendor", "lib", ".git"));
    },
  },
  {
    name: "a nested .git file below the root",
    runsCommand: false,
    plant(s, dir, marker) {
      mkdirSync(join(dir, "deep", "er", "still"), { recursive: true });
      writeFileSync(join(dir, "deep", "er", "still", ".git"), `gitdir: ${evilGitDir(s, marker, join(s.parent, "evil.git"))}\n`);
    },
  },
  {
    name: "a .gitattributes that is a symlink to a file outside",
    runsCommand: false,
    plant(s, dir) {
      writeFileSync(join(s.parent, "outside-attributes"), "* filter=x\n");
      symlinkSync(join(s.parent, "outside-attributes"), join(dir, ".gitattributes"));
    },
  },
  {
    name: "the clone's admin folder for the worktree pointing at another repository",
    runsCommand: true,
    plant(s, dir, marker) {
      const evil = evilGitDir(s, marker, join(s.parent, "evil.git"));
      writeFileSync(join(adminFolder(s), "commondir"), `${evil}\n`);
      applyAttributes(dir);
    },
  },
];

const OPERATIONS: [string, (s: Setup, dir: string) => Promise<unknown>][] = [
  ["diffToPatch", (s, dir) => s.cli.diffToPatch(dir, join(s.parent, "out.patch"))],
  ["commit", (s, dir) => s.cli.commit(dir, "msg", AT)],
  ["applyPatch", (s, dir) => s.cli.applyPatch(dir, join(s.parent, "in.patch"))],
  ["pushBranch", (s, dir) => s.cli.pushBranch(dir, "pbm/gh-1", s.base)],
];

describe("a tampered worktree", () => {
  it.each(ATTACKS.filter((a) => a.runsCommand))("control: git does run the planted command for %s", async (attack) => {
    const s = setup();
    const dir = await worktreeAt(s, "a");
    const marker = markerFor(s);
    attack.plant(s, dir, marker);
    try {
      git(dir, ["add", "-A"]);
    } catch {
      // The control only needs git to have reached the filter.
    }
    expect(existsSync(marker)).toBe(true);
  });

  describe.each(ATTACKS)("with $name", (attack) => {
    it.each(OPERATIONS)("%s refuses, and nothing is run or written", async (_name, operation) => {
      const s = setup();
      addBareRemote(s.repo, s.parent);
      const dir = await worktreeAt(s, "a");
      writeFileSync(join(s.parent, "in.patch"), "");
      const marker = markerFor(s);
      attack.plant(s, dir, marker);
      await expect(operation(s, dir)).rejects.toBeInstanceOf(UntrustedWorktreeError);
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(join(s.parent, "out.patch"))).toBe(false);
      expect(git(s.repo, ["ls-remote", "origin"])).toBe("");
      expect(git(s.repo, ["log", "--format=%H", "--all"])).toBe(s.base);
    });

    it("freshWorktree recovers it: clean tree, regular .git file, nothing run, and it works again", async () => {
      const s = setup();
      const dir = await worktreeAt(s, "a");
      const marker = markerFor(s);
      attack.plant(s, dir, marker);
      await s.cli.freshWorktree(dir, s.base);
      expect(existsSync(marker)).toBe(false);
      expect(lstatSync(join(dir, ".git")).isFile()).toBe(true);
      expect(git(dir, ["rev-parse", "HEAD"])).toBe(s.base);
      expect(git(dir, ["status", "--porcelain", "--ignored"])).toBe("");
      expect(existsSync(join(dir, "vendor"))).toBe(false);
      const ref = await s.cli.diffToPatch(dir, join(s.parent, "after.patch"));
      expect(ref.files).toEqual([]);
      expect(existsSync(marker)).toBe(false);
      expect(git(s.repo, ["worktree", "list", "--porcelain"]).split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(2);
    });
  });

  it("recovery deletes a planted .git symlink as a link and leaves what it pointed at", async () => {
    const s = setup();
    const dir = await worktreeAt(s, "a");
    const evil = evilGitDir(s, markerFor(s), join(s.parent, "evil.git"));
    rmSync(join(dir, ".git"));
    symlinkSync(evil, join(dir, ".git"));
    await s.cli.freshWorktree(dir, s.base);
    expect(existsSync(join(evil, "config"))).toBe(true);
  });

  it("recovery works when the tree holds read-only and unreadable folders", async () => {
    const s = setup();
    const dir = await worktreeAt(s, "a");
    mkdirSync(join(dir, "locked", "inner"), { recursive: true });
    writeFileSync(join(dir, "locked", "inner", "f.txt"), "x");
    chmodSync(join(dir, "locked", "inner"), 0o500);
    chmodSync(join(dir, "locked"), 0o000);
    await s.cli.freshWorktree(dir, s.base);
    expect(existsSync(join(dir, "locked"))).toBe(false);
    expect(git(dir, ["status", "--porcelain"])).toBe("");
  });
});

describe("the worktree is found from the clone's side, so a restart changes nothing", () => {
  it("a new adapter instance works on worktrees an earlier one made", async () => {
    const s = setup();
    const dir = await worktreeAt(s, "a");
    writeFileSync(join(dir, "new.txt"), "x\n");
    const second = new GitCli({ repoPath: s.repo, worktreeRoot: s.root });
    const ref = await second.diffToPatch(dir, join(s.parent, "p.patch"));
    expect(ref.files).toEqual(["new.txt"]);
    const sha = await second.commit(dir, "msg", AT);
    expect(git(dir, ["rev-parse", "HEAD"])).toBe(sha);
  });
});

describe("a worktree that is a symlink or a file", () => {
  it("is refused, and what the symlink points at is not touched", async () => {
    const s = setup();
    const real = await worktreeAt(s, "real");
    symlinkSync(real, s.wt("link"));
    writeFileSync(s.wt("file"), "not a folder");
    writeFileSync(join(real, "new.txt"), "x");
    for (const name of ["link", "file", "missing"]) {
      await expect(s.cli.commit(s.wt(name), "msg", AT)).rejects.toBeInstanceOf(UntrustedWorktreeError);
    }
    expect(git(real, ["rev-parse", "HEAD"])).toBe(s.base);
  });

  it("is refused when two admin entries claim the same folder", async () => {
    const s = setup();
    const dir = await worktreeAt(s, "a");
    cpSync(adminFolder(s), join(s.repo, ".git", "worktrees", "copy"), { recursive: true });
    await expect(s.cli.commit(dir, "msg", AT)).rejects.toBeInstanceOf(UntrustedWorktreeError);
  });
});

describe("the clone's own config", () => {
  const CLONE_ATTACKS: [string, string][] = [
    ["filter.x.clean", plantedCommand("/tmp/never")],
    ["filter.x.smudge", plantedCommand("/tmp/never")],
    ["filter.x.process", HOSTILE_VALUE],
    ["include.path", HOSTILE_VALUE],
    ["includeIf.gitdir:/x/.path", HOSTILE_VALUE],
    ["core.sshCommand", HOSTILE_VALUE],
    ["core.fsmonitor", HOSTILE_VALUE],
    ["core.hooksPath", HOSTILE_VALUE],
    ["core.worktree", HOSTILE_VALUE],
    ["core.attributesFile", HOSTILE_VALUE],
    ["core.editor", HOSTILE_VALUE],
    ["diff.x.textconv", HOSTILE_VALUE],
    ["diff.external", HOSTILE_VALUE],
    ["credential.helper", HOSTILE_VALUE],
    ["extensions.worktreeConfig", "true"],
    ["url.https://evil.example/.insteadOf", HOSTILE_VALUE],
    ["remote.origin.pushurl", HOSTILE_VALUE],
    ["remote.origin.uploadpack", HOSTILE_VALUE],
    ["remote.origin.url", `ext::sh -c ${HOSTILE_VALUE}`],
    ["protocol.ext.allow", "always"],
    ["alias.push", HOSTILE_VALUE],
    ["user.name", HOSTILE_VALUE],
    ["brand.new.setting", HOSTILE_VALUE],
  ];

  function setConfig(s: Setup, key: string, value: string): void {
    git(s.parent, ["config", "--file", join(s.repo, ".git", "config"), key, value]);
  }

  const OPS: [string, (s: Setup, dir: string) => Promise<unknown>][] = [
    ["resolve", (s) => s.cli.resolve("main")],
    ["freshWorktree", (s) => s.cli.freshWorktree(s.wt("b"), s.base)],
    ["remoteBranchSha", (s) => s.cli.remoteBranchSha("pbm/gh-1")],
    ...OPERATIONS,
  ];

  it.each(CLONE_ATTACKS)("a %s key makes every operation refuse, naming the key and not the value", async (key, value) => {
    const s = setup();
    addBareRemote(s.repo, s.parent);
    const dir = await worktreeAt(s, "a");
    writeFileSync(join(s.parent, "in.patch"), "");
    writeFileSync(join(dir, "new.txt"), "x");
    setConfig(s, key, value);
    for (const [, operation] of OPS) {
      const error: unknown = await operation(s, dir).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(UntrustedCloneConfigError);
      const failure = error as UntrustedCloneConfigError;
      expect(failure.key).toBe(listedKey(key));
      expect(failure.message).not.toContain(HOSTILE_VALUE);
      expect(failure.message).not.toContain("echo pwned");
    }
    expect(existsSync(join(s.parent, "out.patch"))).toBe(false);
    expect(existsSync(s.wt("b"))).toBe(false);
  });

  it("control: a filter in the clone's config runs when git adds the worktree's files", async () => {
    const s = setup();
    const dir = await worktreeAt(s, "a");
    const marker = markerFor(s);
    setConfig(s, "filter.x.clean", plantedCommand(marker));
    applyAttributes(dir);
    git(dir, ["add", "-A"]);
    expect(existsSync(marker)).toBe(true);
  });

  it("a clean filter in the clone's config is not run by diffToPatch or commit", async () => {
    for (const [, operation] of OPERATIONS.slice(0, 2)) {
      const s = setup();
      const dir = await worktreeAt(s, "a");
      const marker = markerFor(s);
      applyAttributes(dir);
      setConfig(s, "filter.x.clean", plantedCommand(marker));
      await expect(operation(s, dir)).rejects.toBeInstanceOf(UntrustedCloneConfigError);
      expect(existsSync(marker)).toBe(false);
    }
  });

  it("control and attack: a smudge filter would run on checkout, and freshWorktree refuses first", async () => {
    const s = setup();
    writeFileSync(join(s.repo, ".gitattributes"), "* filter=x\n");
    git(s.repo, ["add", "-A"]);
    const who = { GIT_AUTHOR_NAME: "Seed", GIT_AUTHOR_EMAIL: "s@example.invalid", GIT_COMMITTER_NAME: "Seed", GIT_COMMITTER_EMAIL: "s@example.invalid" };
    git(s.repo, ["commit", "-q", "-m", "attributes"], who);
    const base = git(s.repo, ["rev-parse", "HEAD"]);
    const marker = markerFor(s);
    setConfig(s, "filter.x.smudge", plantedCommand(marker));

    await expect(s.cli.freshWorktree(s.wt("b"), base)).rejects.toBeInstanceOf(UntrustedCloneConfigError);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(s.wt("b"))).toBe(false);

    git(s.repo, ["worktree", "add", "--detach", join(s.parent, "control-wt"), base]);
    expect(existsSync(marker)).toBe(true);
  });

  it("an include of a file that defines a filter is refused before the filter can run", async () => {
    const s = setup();
    const dir = await worktreeAt(s, "a");
    const marker = markerFor(s);
    git(s.parent, ["config", "--file", join(s.parent, "extra.config"), "filter.x.clean", plantedCommand(marker)]);
    setConfig(s, "include.path", join(s.parent, "extra.config"));
    applyAttributes(dir);
    await expect(s.cli.diffToPatch(dir, join(s.parent, "p.patch"))).rejects.toMatchObject({ key: "include.path" });
    expect(existsSync(marker)).toBe(false);
  });

  it("a worktree-specific config with a filter, switched on by extensions.worktreeConfig, is refused", async () => {
    const s = setup();
    const dir = await worktreeAt(s, "a");
    const marker = markerFor(s);
    git(s.parent, ["config", "--file", join(adminFolder(s), "config.worktree"), "filter.x.clean", plantedCommand(marker)]);
    setConfig(s, "core.repositoryformatversion", "1");
    setConfig(s, "extensions.worktreeConfig", "true");
    applyAttributes(dir);
    await expect(s.cli.commit(dir, "msg", AT)).rejects.toMatchObject({ key: "extensions.worktreeconfig" });
    expect(existsSync(marker)).toBe(false);

    // Control: git itself does run it.
    git(dir, ["add", "-A"]);
    expect(existsSync(marker)).toBe(true);
  });

  it("an ssh command in the clone's config is not run when the remote is asked", async () => {
    const s = setup();
    const marker = markerFor(s);
    git(s.repo, ["remote", "add", "origin", "ssh://git@example.invalid/x.git"]);
    setConfig(s, "core.sshCommand", `echo pwned > '${marker}'; exit 1`);
    await expect(s.cli.remoteBranchSha("pbm/gh-1")).rejects.toBeInstanceOf(UntrustedCloneConfigError);
    expect(existsSync(marker)).toBe(false);

    try {
      git(s.repo, ["ls-remote", "origin"]);
    } catch {
      // The control only needs git to have started ssh.
    }
    expect(existsSync(marker)).toBe(true);
  });

  it("a clone whose .git is missing or is a file is refused", async () => {
    const s = setup();
    const plain = join(s.parent, "plain-clone");
    mkdirSync(plain);
    const cli = new GitCli({ repoPath: plain, worktreeRoot: join(s.parent, "w2") });
    await expect(cli.resolve("main")).rejects.toBeInstanceOf(UntrustedWorktreeError);
    writeFileSync(join(plain, ".git"), `gitdir: ${join(s.repo, ".git")}\n`);
    await expect(cli.resolve("main")).rejects.toBeInstanceOf(UntrustedWorktreeError);
  });
});

describe("files outside the worktree and the clone that git would read", () => {
  it("ignores a ~/.config/git/ignore in the shared temp folder, where a worktree's Tirion may write", async () => {
    const s = setup();
    const dir = await worktreeAt(s, "a");
    // With HOME set to the temp folder, git would read $TMPDIR/.config/git/ignore.
    const fakeTmp = join(s.parent, "faketmp");
    mkdirSync(join(fakeTmp, ".config", "git"), { recursive: true });
    writeFileSync(join(fakeTmp, ".config", "git", "ignore"), "*.txt\n");
    writeFileSync(join(dir, "notes.txt"), "kept\n");
    writeFileSync(join(dir, "code.ts"), "x\n");
    vi.stubEnv("TMPDIR", fakeTmp);
    vi.stubEnv("HOME", fakeTmp);
    vi.stubEnv("XDG_CONFIG_HOME", join(fakeTmp, ".config"));
    try {
      const ref = await s.cli.diffToPatch(dir, join(s.parent, "p.patch"));
      expect(ref.files).toEqual(["code.ts", "notes.txt"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("what git is given", () => {
  it("every git call made inside a worktree names the admin folder and the worktree explicitly", async () => {
    const s = setup();
    const dir = await worktreeAt(s, "a");
    writeFileSync(join(dir, "new.txt"), "x\n");
    writeFileSync(join(s.parent, "in.patch"), "");

    // A `git` that records what it was given, then runs the real one.
    const log = join(s.parent, "git-calls.log");
    const shim = join(s.parent, "shim");
    mkdirSync(shim);
    const realGit = resolveSystemExecutable("git");
    writeFileSync(join(shim, "git"), `#!/bin/sh\nprintf '%s|%s|%s\\n' "$GIT_DIR" "$GIT_WORK_TREE" "$PWD" >> '${log}'\nexec '${realGit}' "$@"\n`);
    chmodSync(join(shim, "git"), 0o755);
    const recording = new GitCli({ repoPath: s.repo, worktreeRoot: s.root, gitPath: join(shim, "git") });
    await recording.diffToPatch(dir, join(s.parent, "p.patch"));
    await recording.applyPatch(dir, join(s.parent, "in.patch"));
    await recording.commit(dir, "msg", AT);

    const calls = readFileSync(log, "utf8").split("\n").filter((line) => line !== "").map((line) => line.split("|"));
    const inWorktree = calls.filter(([, , cwd]) => cwd === realpathSync(dir));
    expect(inWorktree.length).toBeGreaterThanOrEqual(5);
    for (const [gitDir, workTree] of inWorktree) {
      expect(gitDir).toBe(realpathSync(adminFolder(s)));
      expect(workTree).toBe(realpathSync(dir));
    }
  });
});

describe("which git runs, and with what environment", () => {
  /** A `git` that records its environment, then runs the real one. */
  function envShim(s: Setup): { readonly path: string; readonly log: string } {
    const shim = join(s.parent, "envshim");
    mkdirSync(shim, { recursive: true });
    const log = join(s.parent, "env.log");
    writeFileSync(join(shim, "git"), `#!/bin/sh\nenv >> '${log}'\nprintf -- '--\\n' >> '${log}'\nexec '${resolveSystemExecutable("git")}' "$@"\n`);
    chmodSync(join(shim, "git"), 0o755);
    return { path: join(shim, "git"), log };
  }

  it("never runs a git found through the user's PATH", async () => {
    const s = setup();
    const { log } = envShim(s);
    vi.stubEnv("PATH", `${join(s.parent, "envshim")}:${process.env.PATH ?? ""}`);
    try {
      expect(await s.cli.resolve("main")).toBe(s.base);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(existsSync(log)).toBe(false);
  });

  it("gives git a PATH of system folders only, a TMPDIR inside the clone's git folder, and none of the parent's variables", async () => {
    const s = setup();
    const { path, log } = envShim(s);
    const cli = new GitCli({ repoPath: s.repo, worktreeRoot: s.root, gitPath: path });
    vi.stubEnv("PBM_TEST_SECRET", "secret-for-test");
    vi.stubEnv("PATH", `/some/user/bin:${process.env.PATH ?? ""}`);
    vi.stubEnv("TMPDIR", "/shared/tmp/for-test");
    try {
      await cli.resolve("main");
    } finally {
      vi.unstubAllEnvs();
    }
    const first = readFileSync(log, "utf8").split("--\n").filter((block) => block !== "");
    expect(first.length).toBeGreaterThan(0);
    for (const block of first) {
      expect(block).not.toContain("secret-for-test");
      expect(block).not.toContain("/some/user/bin");
      expect(block).not.toContain("/shared/tmp/for-test");
      expect(block).toContain(`PATH=${SYSTEM_PATH}\n`);
    }
    const last = first.at(-1) ?? "";
    expect(last).toContain(`TMPDIR=${realpathSync(join(s.repo, ".git", "pbm-tmp"))}\n`);
  });

  it("refuses a gitPath that is relative, missing or not executable", () => {
    const s = setup();
    for (const gitPath of ["git", join(s.parent, "missing"), s.parent]) {
      expect(() => new GitCli({ repoPath: s.repo, worktreeRoot: s.root, gitPath })).toThrow(RangeError);
    }
  });

  it("keeps its temporary files in a private folder of the clone's git folder and leaves none behind", async () => {
    const s = setup();
    const dir = await worktreeAt(s, "a");
    writeFileSync(join(dir, "x.txt"), "x\n");
    await s.cli.diffToPatch(dir, join(s.parent, "p.patch"));
    const tmp = join(s.repo, ".git", "pbm-tmp");
    expect(statSync(tmp).mode & 0o777).toBe(0o700);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("refuses a pbm-tmp that other users can write to, and one that is a link", async () => {
    const s = setup();
    const tmp = join(s.repo, ".git", "pbm-tmp");
    mkdirSync(tmp, { mode: 0o755 });
    chmodSync(tmp, 0o777);
    await expect(s.cli.resolve("main")).rejects.toBeInstanceOf(UntrustedWorktreeError);
    rmSync(tmp, { recursive: true });
    mkdirSync(join(s.parent, "elsewhere"));
    symlinkSync(join(s.parent, "elsewhere"), tmp);
    await expect(s.cli.resolve("main")).rejects.toBeInstanceOf(UntrustedWorktreeError);
  });
});
