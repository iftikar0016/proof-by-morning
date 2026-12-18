import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { GitError, PatchDoesNotApplyError } from "../ports/git.js";
import type { GitPort, PatchRef } from "../ports/git.js";
import { isPlainWord } from "../config/schema.js";
import { atomicWriteFile } from "../state/atomic.js";
import { compareCodeUnits } from "../util/compare.js";
import { checkExecutableOverride, resolveSystemExecutable, SYSTEM_PATH } from "../util/executables.js";
import {
  assertAbsolutePath,
  assertBranchName,
  assertRefName,
  assertRemoteName,
  assertSha,
  resolveInside,
  UnsafeGitInputError,
} from "./git-names.js";
import {
  findUntrustedEntry,
  firstDisallowedConfigKey,
  parseConfigList,
  UntrustedCloneConfigError,
  UntrustedWorktreeError,
} from "./git-trust.js";

export const PBM_AUTHOR_NAME = "Proof by Morning";
export const PBM_AUTHOR_EMAIL = "pbm@users.noreply.github.com";

const NO_HOME = "/nonexistent";
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

// Settings given to every call, so the repo's own config, hooks and the machine's cannot change results.
const FIXED_CONFIG = [
  "core.hooksPath=/dev/null",
  "core.autocrlf=false",
  "core.safecrlf=false",
  "core.fsmonitor=false",
  "core.attributesFile=/dev/null",
  "core.excludesFile=/dev/null",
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
  /**
   * Absolute path of the `git` program. Default: the first `git` in the system folders
   * (`/usr/bin`, `/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, ...), never one found through PATH.
   */
  readonly gitPath?: string;
  /**
   * Refuse to ask or push unless the remote's fetch url and push url (as git resolves them, `git remote get-url`) are each
   * exactly one absolute path of an existing folder on this machine. `--fake` sets it: a fake run must not be able to reach
   * another machine whatever the clone's config says.
   */
  readonly localRemoteOnly?: boolean;
  /**
   * Only `resolve` and `listFiles` work, and nothing is written: no worktree root is made, no `pbm-tmp` in the clone. The
   * clone's config is checked all the same. `worktreeRoot` is not used.
   */
  readonly readOnly?: boolean;
  /**
   * The token for `pushBranch` and `remoteBranchSha`, asked for at each call (undefined: none, and the call is made as without this
   * option). It reaches only that one git child, through its environment and the askpass helper; it is sent only when the remote's
   * fetch url and push url are each exactly `https://github.com/<owner>/<repo>` (optionally `.git`) of `github`, and never forced.
   */
  readonly credentials?: () => string | undefined;
  /** The repository the token may be sent to. Required with `credentials`. */
  readonly github?: { readonly owner: string; readonly repo: string };
  /**
   * A fork night: `pushBranch` and `remoteBranchSha` go to `https://github.com/<owner>/<repo>.git` of this repository, given to git as an
   * explicit url, and never to the remote. No remote is added; the token is required and is sent only to that url.
   */
  readonly publishTo?: { readonly owner: string; readonly repo: string };
  /** Where `git-askpass.sh` is written (mode 0700, no token in it). Default: the folder that holds `worktreeRoot`; `.pbm` in a real run. */
  readonly helperDir?: string;
}

/** The variable the askpass helper prints; set on the one child that pushes or lists. */
const TOKEN_VARIABLE = "PBM_GIT_TOKEN";
const ASKPASS_SCRIPT = `#!/bin/sh\ncase "$1" in\n  Username*) printf '%s\\n' x-access-token ;;\n  *) printf '%s\\n' "$${TOKEN_VARIABLE}" ;;\nesac\n`;

/** An absolute path of a folder that exists, and nothing git could read as a host, a scheme or a remote helper. */
function isLocalFolder(url: string): boolean {
  if (!url.startsWith("/") || url.includes("::") || url.includes("\0")) {
    return false;
  }
  try {
    return statSync(url).isDirectory();
  } catch {
    return false;
  }
}

export { GitError, PatchDoesNotApplyError };

// What `git apply` says when the fault is in the patch and nowhere else: its text does not fit the files it is applied to,
// or it is not a well-formed patch. These are all the error lines git writes for that (builtin/apply.c). Anything else
// it can say, "unable to write file", "No space left on device", "Permission denied", "outside repository", an
// unreadable patch file, belongs to the machine or to something this list does not know, and is thrown as a plain
// `GitError`: a patch is called wrong only for a reason git is known to give for a wrong patch.
const PATCH_FAULT_LINES: readonly RegExp[] = [
  /^error: patch failed: .+:\d+$/,
  /^error: .+: patch does not apply$/,
  /^error: corrupt patch at line \d+$/,
  /^error: patch with only garbage at line \d+$/,
  /^error: .+: already exists in (?:working directory|index)$/,
  /^error: .+: does not exist in (?:working directory|index)$/,
  /^error: git apply: bad git-diff - .*$/,
];

/**
 * True when every `error:` line of `git apply`'s stderr is one that only a wrong patch causes, and there is at least one.
 * "X: No such file or directory" is git telling that a file the patch changes is not there; it is the patch's fault only
 * if the file really is not in the tree, which `isMissing` must confirm for that path (the default confirms nothing, so
 * without it the line is not accepted). A quoted path cannot be checked and is not accepted.
 */
export function isPatchFault(exitCode: number | undefined, stderr: string, isMissing: (path: string) => boolean = () => false): boolean {
  if (exitCode !== 1) {
    return false;
  }
  const errors = stderr.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("error:"));
  return (
    errors.length > 0 &&
    errors.every((line) => {
      if (PATCH_FAULT_LINES.some((pattern) => pattern.test(line))) {
        return true;
      }
      const missing = /^error: ([^"].*): No such file or directory$/.exec(line);
      return missing?.[1] !== undefined && isMissing(missing[1]);
    })
  );
}

/** What every git call needs besides its arguments. */
interface GitContext {
  readonly git: string;
  /** A private folder for git's temporary files; undefined only before the clone has been checked. */
  readonly tmp?: string;
}

interface RunOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string;
}

interface RunResult {
  readonly code: number;
  readonly stdout: Buffer;
}

/**
 * The environment git sees: nothing inherited, a PATH of system folders only, a private TMPDIR, no user
 * or system config, no prompts.
 */
function gitEnv(context: GitContext, cwd: string, extra: Readonly<Record<string, string>>): Record<string, string> {
  let ceiling: string;
  try {
    // Git must not climb out of `cwd`'s parent looking for a repository: a folder that is not a
    // worktree would otherwise act on whatever repository encloses it.
    ceiling = dirname(realpathSync(cwd));
  } catch {
    ceiling = dirname(cwd);
  }
  return {
    PATH: SYSTEM_PATH,
    ...(context.tmp === undefined ? {} : { TMPDIR: context.tmp }),
    // A home that does not exist: git finds no ~/.config/git/{attributes,ignore} to read, and the
    // shared temp folder (where a worktree's Tirion may write) is not anyone's home.
    HOME: NO_HOME,
    XDG_CONFIG_HOME: NO_HOME,
    LC_ALL: "C",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CEILING_DIRECTORIES: ceiling,
    ...extra,
  };
}

function run(context: GitContext, cwd: string, args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  const fullArgs = [...FIXED_CONFIG.flatMap((setting) => ["-c", setting]), ...args];
  return new Promise<RunResult>((resolvePromise, reject) => {
    // execFile semantics: an argument array and no shell.
    const child = spawn(context.git, fullArgs, {
      cwd,
      env: gitEnv(context, cwd, options.env ?? {}),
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
      } else if (code !== 0) {
        reject(new GitError(args, code ?? undefined, stderr));
      } else {
        resolvePromise({ code: code ?? -1, stdout: Buffer.concat(out) });
      }
    });
    child.stdin.end(options.input);
  });
}

/** Delete a folder even if it holds read-only or unreadable folders (a tampered worktree may). Links are never followed. */
function removeTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
    return;
  } catch {
    // Probably a folder without permission to list or delete in it: open them all up, then try again.
  }
  const open = (dir: string): void => {
    if (!lstatSync(dir).isDirectory()) {
      return;
    }
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        open(join(dir, entry.name));
      }
    }
  };
  open(path);
  rmSync(path, { recursive: true, force: true });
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
  readonly #localOnly: boolean;
  readonly #readOnly: boolean;
  readonly #git: string;
  readonly #credentials: (() => string | undefined) | undefined;
  readonly #github: { readonly owner: string; readonly repo: string } | undefined;
  readonly #helperDir: string;
  /** The explicit url of the publish repository, or undefined: the remote is used. */
  readonly #publishUrl: string | undefined;
  /** `<clone>/.git/pbm-tmp`, set by the first `#guardClone`. */
  #tmp: string | undefined;

  constructor(options: GitCliOptions) {
    const repoPath = assertAbsolutePath("repo path", options.repoPath);
    const root = assertAbsolutePath("worktree root", options.worktreeRoot);
    this.#readOnly = options.readOnly === true;
    if (!this.#readOnly) {
      mkdirSync(root, { recursive: true });
      const realRoot = realpathSync(root);
      const realRepo = realpathSync(repoPath);
      if (realRepo === realRoot || realRepo.startsWith(`${realRoot}/`)) {
        throw new UnsafeGitInputError("worktree root", "it contains the repository");
      }
    }
    const remote = options.remote ?? "origin";
    assertRemoteName(remote);
    this.#repoPath = repoPath;
    this.#worktreeRoot = root;
    this.#remote = remote;
    this.#localOnly = options.localRemoteOnly === true;
    if (options.credentials !== undefined && options.github === undefined) {
      throw new UnsafeGitInputError("credentials", "a token needs the owner and repository it may be sent to");
    }
    const publishTo = options.publishTo;
    if (publishTo !== undefined && !(isPlainWord(publishTo.owner) && isPlainWord(publishTo.repo))) {
      throw new UnsafeGitInputError("publish repository", "the owner and the repository must be plain words");
    }
    this.#publishUrl = publishTo === undefined ? undefined : `https://github.com/${publishTo.owner}/${publishTo.repo}.git`;
    this.#credentials = options.credentials;
    this.#github = options.github;
    this.#helperDir = options.helperDir === undefined ? dirname(root) : assertAbsolutePath("helper folder", options.helperDir);
    this.#git = options.gitPath === undefined ? resolveSystemExecutable("git") : checkExecutableOverride("gitPath", options.gitPath);
  }

  #run(cwd: string, args: readonly string[], options?: RunOptions): Promise<RunResult> {
    return run({ git: this.#git, ...(this.#tmp === undefined ? {} : { tmp: this.#tmp }) }, cwd, args, options);
  }

  #privateTmpDir(): string {
    if (this.#tmp === undefined) {
      throw new UntrustedWorktreeError(this.#repoPath, "the clone has not been checked yet");
    }
    return this.#tmp;
  }

  /**
   * A folder for git's temporary files that only this user can use: `pbm-tmp` inside the clone's git
   * folder, made with mode 0700. If it is already there it must be a real folder (not a link) owned by
   * this user and closed to everyone else, or the clone is refused.
   */
  #privateTmp(realGitDir: string): string {
    const path = join(realGitDir, "pbm-tmp");
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const stat = lstatSync(path);
    const uid = process.getuid?.();
    if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid) || (stat.mode & 0o077) !== 0) {
      throw new UntrustedWorktreeError(this.#repoPath, "pbm-tmp in the clone's git folder is not a private folder of this user");
    }
    return path;
  }

  #worktree(path: string): string {
    return resolveInside("worktree path", this.#worktreeRoot, path);
  }

  async #text(cwd: string, args: readonly string[], options?: RunOptions): Promise<string> {
    return (await this.#run(cwd, args, options)).stdout.toString("utf8").trim();
  }

  /**
   * Before any call: the clone's `.git` must be a folder and its own config may hold only keys on
   * the allow-list (SPEC 12.6). Git reads that config for every command, including `worktree add`
   * (checkout runs smudge filters) and `push`/`ls-remote` (ssh, credential helpers).
   */
  async #guardClone(write = true): Promise<string> {
    if (write && this.#readOnly) {
      throw new UntrustedWorktreeError(this.#repoPath, "this adapter was made read-only");
    }
    const gitDir = join(this.#repoPath, ".git");
    let stat: Stats;
    try {
      stat = lstatSync(gitDir);
    } catch {
      throw new UntrustedWorktreeError(this.#repoPath, "the clone has no .git folder");
    }
    if (!stat.isDirectory()) {
      throw new UntrustedWorktreeError(this.#repoPath, "the clone's .git is not a plain folder");
    }
    if (!this.#readOnly) {
      this.#tmp = this.#privateTmp(realpathSync(gitDir));
    }
    // Run from our own worktree root with an explicit file: no repository is discovered or read for this.
    const listing = await this.#run(this.#readOnly ? dirname(this.#repoPath) : this.#worktreeRoot, ["config", "--file", join(gitDir, "config"), "--list", "-z"]);
    const bad = firstDisallowedConfigKey(parseConfigList(listing.stdout.toString("utf8")));
    if (bad !== undefined) {
      throw new UntrustedCloneConfigError(bad);
    }
    return realpathSync(gitDir);
  }

  /**
   * Check a worktree and return what git needs to work on it without ever reading `.git` inside it:
   * `GIT_DIR` is the admin folder the clone keeps for it (found from the clone's
   * `.git/worktrees/*\/gitdir`, so it survives a restart) and `GIT_WORK_TREE` is the folder itself.
   */
  async #trusted(path: string): Promise<{ readonly dir: string; readonly env: Readonly<Record<string, string>> }> {
    const dir = this.#worktree(path);
    const realGitDir = await this.#guardClone();
    const refuse = (reason: string): never => {
      throw new UntrustedWorktreeError(dir, reason);
    };
    let folder: Stats;
    try {
      folder = lstatSync(dir);
    } catch {
      return refuse("the folder does not exist");
    }
    if (!folder.isDirectory()) {
      refuse("it is not a plain folder (it is a symlink or a file)");
    }
    const realDir = realpathSync(dir);

    const admin = this.#adminFolderOf(realGitDir, realDir);
    if (admin === undefined) {
      return refuse("the clone does not know it as exactly one of its worktrees");
    }
    let commonDir: string | undefined;
    try {
      commonDir = realpathSync(resolve(admin, readFileSync(join(admin, "commondir"), "utf8").trim()));
    } catch {
      commonDir = undefined;
    }
    if (commonDir !== realGitDir) {
      refuse("its admin folder in the clone points at another repository");
    }

    let gitEntry: Stats;
    try {
      gitEntry = lstatSync(join(dir, ".git"));
    } catch {
      return refuse(".git is missing");
    }
    if (!gitEntry.isFile() || gitEntry.size > 4096) {
      refuse(".git is not the small regular file git wrote (it is a folder, a symlink or something else)");
    }
    const pointer = /^gitdir: (\/[^\n]+)\n$/.exec(readFileSync(join(dir, ".git"), "utf8"));
    let pointsAt: string | undefined;
    try {
      pointsAt = pointer?.[1] === undefined ? undefined : realpathSync(pointer[1]);
    } catch {
      pointsAt = undefined;
    }
    if (pointsAt !== admin) {
      refuse(".git does not hold the one line git wrote for this worktree");
    }

    const found = findUntrustedEntry(dir);
    if (found !== undefined) {
      refuse(found);
    }
    return { dir, env: { GIT_DIR: admin, GIT_WORK_TREE: realDir } };
  }

  /** The clone's admin folder whose `gitdir` file says it belongs to `realDir`; exactly one, or undefined. */
  #adminFolderOf(realGitDir: string, realDir: string): string | undefined {
    const worktrees = join(realGitDir, "worktrees");
    let names: string[];
    try {
      names = readdirSync(worktrees);
    } catch {
      return undefined;
    }
    const matches: string[] = [];
    for (const name of names) {
      try {
        const backlink = readFileSync(join(worktrees, name, "gitdir"), "utf8").trim();
        if (basename(backlink) === ".git" && realpathSync(dirname(backlink)) === realDir) {
          matches.push(realpathSync(join(worktrees, name)));
        }
      } catch {
        // An entry for a folder that is gone, or one we cannot read, is not ours.
      }
    }
    return matches.length === 1 ? matches[0] : undefined;
  }

  async resolve(ref: string): Promise<string> {
    assertRefName(ref);
    await this.#guardClone(false);
    const sha = await this.#text(this.#repoPath, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
    assertSha(sha);
    return sha;
  }

  async listFiles(sha: string): Promise<readonly string[]> {
    assertSha(sha);
    await this.#guardClone(false);
    const listing = await this.#run(this.#repoPath, ["ls-tree", "-r", "--name-only", "-z", sha]);
    return listing.stdout.toString("utf8").split("\0").filter((path) => path !== "");
  }

  async freshWorktree(path: string, baseSha: string): Promise<void> {
    const dir = this.#worktree(path);
    assertSha(baseSha);
    await this.#guardClone();
    await this.#text(this.#repoPath, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${baseSha}^{commit}`]);
    // Git is never run inside the old folder: it may be tampered with. Delete it, then let git forget
    // the registration of a worktree whose folder is gone.
    removeTree(dir);
    await this.#run(this.#repoPath, ["worktree", "prune"]);
    mkdirSync(dirname(dir), { recursive: true });
    await this.#run(this.#repoPath, ["worktree", "add", "--detach", "--", dir, baseSha]);
  }

  async applyPatch(worktree: string, patchFile: string): Promise<void> {
    this.#worktree(worktree);
    const patch = assertAbsolutePath("patch file", patchFile);
    const { dir, env } = await this.#trusted(worktree);
    if (statSync(patch).size === 0) {
      return;
    }
    try {
      await this.#run(dir, ["apply", "--whitespace=nowarn", "--", patch], { env });
    } catch (error) {
      const missing = (path: string): boolean => {
        try {
          lstatSync(join(dir, path));
          return false;
        } catch (statError) {
          return (statError as NodeJS.ErrnoException).code === "ENOENT";
        }
      };
      if (error instanceof GitError && isPatchFault(error.exitCode, error.stderr, missing)) {
        throw new PatchDoesNotApplyError(error.args, error.exitCode, error.stderr);
      }
      throw error;
    }
  }

  async diffToPatch(worktree: string, patchFile: string): Promise<PatchRef> {
    this.#worktree(worktree);
    const patch = assertAbsolutePath("patch file", patchFile);
    const trusted = await this.#trusted(worktree);
    const dir = trusted.dir;
    // A throw-away index: the worktree's own index is not touched, and untracked files show up.
    const scratch = mkdtempSync(join(this.#privateTmpDir(), "index-"));
    try {
      const env = { ...trusted.env, GIT_INDEX_FILE: join(scratch, "index") };
      await this.#run(dir, ["read-tree", "HEAD"], { env });
      await this.#run(dir, ["add", "-A"], { env });
      const common = ["--cached", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];
      const diff = (await this.#run(dir, ["diff", ...common, "--binary", "--full-index", "HEAD"], { env })).stdout;
      const names = (await this.#run(dir, ["diff", ...common, "--name-only", "-z", "HEAD"], { env })).stdout.toString("utf8");
      await atomicWriteFile(patch, diff);
      return {
        path: patch,
        sha256: createHash("sha256").update(diff).digest("hex"),
        files: names.split("\0").filter((name) => name !== "").sort(compareCodeUnits),
      };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  async commit(worktree: string, msg: string, at: string): Promise<string> {
    this.#worktree(worktree);
    if (msg.trim() === "" || msg.includes("\0")) {
      throw new UnsafeGitInputError("commit message", "empty or contains NUL");
    }
    const date = toGitDate(at);
    const trusted = await this.#trusted(worktree);
    const dir = trusted.dir;
    const env = {
      ...trusted.env,
      GIT_AUTHOR_NAME: PBM_AUTHOR_NAME,
      GIT_AUTHOR_EMAIL: PBM_AUTHOR_EMAIL,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: PBM_AUTHOR_NAME,
      GIT_COMMITTER_EMAIL: PBM_AUTHOR_EMAIL,
      GIT_COMMITTER_DATE: date,
    };
    await this.#run(dir, ["add", "-A"], { env: trusted.env });
    // The message goes in on stdin, never in argv.
    await this.#run(dir, ["commit", "--no-verify", "--no-gpg-sign", "--cleanup=verbatim", "-F", "-"], {
      env,
      input: msg.endsWith("\n") ? msg : `${msg}\n`,
    });
    const sha = await this.#text(dir, ["rev-parse", "--verify", "HEAD"], { env: trusted.env });
    assertSha(sha);
    return sha;
  }

  /**
   * The urls git would fetch from and push to for the remote, after its own rewriting, one per line of
   * `git remote get-url [--push] --all`. The clone's config is checked first, as for every call.
   */
  async remoteUrls(): Promise<{ readonly fetch: readonly string[]; readonly push: readonly string[] }> {
    await this.#guardClone(false);
    const lines = async (args: readonly string[]): Promise<string[]> =>
      (await this.#text(this.#repoPath, ["remote", "get-url", ...args, "--", this.#remote])).split("\n").filter((line) => line !== "");
    return { fetch: await lines(["--all"]), push: await lines(["--push", "--all"]) };
  }

  /**
   * A push goes to every push url of the remote, so a real run must push to one known place: more than one is refused, in fake
   * and real mode alike. In local-only mode every url must also be an existing folder on this machine. Asked again before each
   * push (and each listing), never trusted from an earlier look: the config can change between two calls.
   */
  async #assertRemote(forPush: boolean): Promise<{ readonly fetch: readonly string[]; readonly push: readonly string[] }> {
    let urls: { readonly fetch: readonly string[]; readonly push: readonly string[] };
    try {
      urls = await this.remoteUrls();
    } catch (error) {
      if (this.#localOnly || forPush) {
        throw new UnsafeGitInputError("remote", `git cannot tell where ${this.#remote} goes (${error instanceof GitError ? "no such remote" : "unreadable"})`);
      }
      throw error;
    }
    if (forPush && urls.push.length !== 1) {
      throw new UnsafeGitInputError("remote", `${this.#remote} has ${urls.push.length} push urls; a push goes to every one of them, so exactly one is required`);
    }
    if (this.#localOnly) {
      const bad = urls.fetch.length !== 1 || urls.push.length !== 1 || ![...urls.fetch, ...urls.push].every(isLocalFolder);
      if (bad) {
        throw new UnsafeGitInputError("remote", `${this.#remote} is not exactly one absolute path of a folder on this machine, so a fake run could reach another place`);
      }
    }
    return urls;
  }

  /**
   * The token is sent only where git, after its own rewriting, goes to exactly `https://github.com/<owner>/<repo>` (or with `.git`):
   * one fetch url and one push url, no user part, no other scheme or host. `url.*.insteadOf` is not on the clone's allow-list, so a
   * rewrite is refused earlier still. Nothing has been started when this throws, and the url is not shown in the message.
   */
  #assertTokenUrl(urls: { readonly fetch: readonly string[]; readonly push: readonly string[] }): void {
    const github = this.#github;
    const exact = github === undefined ? [] : [`https://github.com/${github.owner}/${github.repo}`.toLowerCase(), `https://github.com/${github.owner}/${github.repo}.git`.toLowerCase()];
    const all = [...urls.fetch, ...urls.push];
    if (urls.fetch.length !== 1 || urls.push.length !== 1 || !all.every((url) => exact.includes(url.toLowerCase()))) {
      throw new UnsafeGitInputError("remote", `${this.#remote} does not go to exactly https://github.com/<owner>/<repo> of the config (one fetch url, one push url, no user part), so the token is not sent`);
    }
  }

  /** The token for this call, or undefined; a value that cannot be an environment variable is refused without being shown. */
  #token(): string | undefined {
    const token = this.#credentials?.();
    if (token === undefined || token === "") {
      return undefined;
    }
    if (token.includes("\0") || token.includes("\n") || token.includes("\r")) {
      throw new UnsafeGitInputError("credentials", "the token is not a single line of text");
    }
    return token;
  }

  /** `git-askpass.sh`: written fresh with mode 0700, no token in it; it prints the variable of the child that runs it. */
  #askpass(): string {
    mkdirSync(this.#helperDir, { recursive: true });
    const path = join(this.#helperDir, "git-askpass.sh");
    if (path.includes("\n") || path.includes("\0")) {
      throw new UnsafeGitInputError("helper folder", "its path holds a line break");
    }
    rmSync(path, { force: true });
    writeFileSync(path, ASKPASS_SCRIPT, { flag: "wx", mode: 0o700 });
    chmodSync(path, 0o700);
    return path;
  }

  /** One git call that carries the token, in this child's environment only. Its errors never hold the token. */
  async #withToken(token: string, cwd: string, args: readonly string[], env: Readonly<Record<string, string>>): Promise<RunResult> {
    // Git runs the helper itself, not through a shell, so the path is given as it is, spaces and all.
    const childEnv = { ...env, GIT_ASKPASS: this.#askpass(), [TOKEN_VARIABLE]: token };
    try {
      return await this.#run(cwd, ["-c", "credential.helper=", ...args], { env: childEnv });
    } catch (error) {
      if (error instanceof GitError) {
        throw new GitError(error.args, error.exitCode, error.stderr.split(token).join("[redacted]"));
      }
      throw error;
    }
  }

  async pushBranch(worktree: string, branch: string, sha: string): Promise<"pushed" | "already"> {
    this.#worktree(worktree);
    assertBranchName(branch);
    assertSha(sha);
    const { dir, env } = await this.#trusted(worktree);
    const token = this.#token();
    const publishUrl = this.#publishUrl;
    if (publishUrl !== undefined) {
      return this.#pushToPublish(publishUrl, token, dir, env, branch, sha);
    }
    const first = await this.#assertRemote(true);
    if (token !== undefined) {
      this.#assertTokenUrl(first);
    }
    if ((await this.remoteBranchSha(branch)) === sha) {
      return "already";
    }
    // The last look before the bytes leave: nothing between the first check and here is trusted.
    const last = await this.#assertRemote(true);
    const args = ["push", "--no-verify", "--", this.#remote, `${sha}:refs/heads/${branch}`];
    if (token !== undefined) {
      this.#assertTokenUrl(last);
      // A plain push, never forced: a branch that moved on the remote is refused, not overwritten here.
      await this.#withToken(token, dir, args, env);
    } else {
      await this.#run(dir, args, { env });
    }
    return "pushed";
  }

  /** A push to the publish repository by its explicit url: the remote is never asked and never named. A plain push, never forced. */
  async #pushToPublish(url: string, token: string | undefined, dir: string, env: Readonly<Record<string, string>>, branch: string, sha: string): Promise<"pushed" | "already"> {
    if (token === undefined) {
      throw new UnsafeGitInputError("credentials", "a push to the publish repository needs the token");
    }
    if ((await this.remoteBranchSha(branch)) === sha) {
      return "already";
    }
    await this.#withToken(token, dir, ["push", "--no-verify", "--", url, `${sha}:refs/heads/${branch}`], env);
    return "pushed";
  }

  async remoteBranchSha(branch: string): Promise<string | undefined> {
    assertBranchName(branch);
    const ref = `refs/heads/${branch}`;
    await this.#guardClone();
    const token = this.#token();
    const publishUrl = this.#publishUrl;
    if (publishUrl !== undefined && token === undefined) {
      throw new UnsafeGitInputError("credentials", "a listing of the publish repository needs the token");
    }
    if (publishUrl === undefined && (this.#localOnly || token !== undefined)) {
      const urls = await this.#assertRemote(false);
      if (token !== undefined) {
        this.#assertTokenUrl(urls);
      }
    }
    const args = ["ls-remote", "--refs", "--", publishUrl ?? this.#remote, ref];
    const listing = token === undefined ? await this.#text(this.#repoPath, args) : (await this.#withToken(token, this.#repoPath, args, {})).stdout.toString("utf8").trim();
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
