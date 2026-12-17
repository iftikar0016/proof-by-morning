// The test box of a real run (SPEC 12.4): the target's test command in a container with no network, a read-only root, no
// capabilities and limits on memory, processes and time. The code under test is untrusted and so is the report it writes.
//
// Which side a fault is on (see `TestBoxError`): docker missing, the daemon not answering, the image missing, a container that
// cannot be made (docker's own exit 125, 126, 127) and the box's own folders are `TestBoxError`. Whatever the code under test can
// cause (a timeout, running out of memory, any exit code, no report, a bad report, a worktree it has changed) is an ordinary run
// with a `problem`.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { TestBoxError } from "../ports/testbox.js";
import type { TestBoxPort, TestRun } from "../ports/testbox.js";
import { dockerEnv, resolveDocker } from "../util/docker.js";
import type { PrivateCopy } from "./private-copy.js";
import { copyWorktree, exceedsBytes, sweepCopies } from "./private-copy.js";
import { checkOnly, failed, isInside, lstatExists, privateDir, readReport, setup } from "./testbox-shared.js";

/** Where the worktree is inside the container; the names in the report are relative to it. */
export const WORK = "/work";
const REPORT_MOUNT = "/report";
const MAX_LOCK_BYTES = 64 * 1024 * 1024;
const DEFAULT_INSTALL_TIMEOUT_MS = 15 * 60_000;
const QUICK_TIMEOUT_MS = 30_000;
const GONE_TIMEOUT_MS = 30_000;
const STDERR_BYTES = 4096;
const OUTPUT_BYTES = 8192;
/** What a test run may leave in its copy of node_modules; more and the copy is removed and the run counts as failed. */
const MAX_MODULES_BYTES = 2 * 1024 * 1024 * 1024;

export interface DockerTestBoxOptions {
  /** `config.target.testCommand`, run in the container as it is. */
  readonly command: readonly string[];
  /** `config.sandbox.image`, `memory` and `cpus`. */
  readonly image: string;
  readonly memory: string;
  readonly cpus: number;
  readonly nightId: string;
  readonly stateDir: string;
  /** Absolute path of a private folder for the report of each run (made with mode 0700 if missing). Not inside a worktree. */
  readonly reportDir: string;
  readonly testGlobs?: readonly string[];
  /** The abort signal of the night: the container is killed and gone before the run ends. */
  readonly signal?: AbortSignal;
  /** For tests only. */
  readonly dockerProgram?: string;
  readonly uid?: number;
  readonly gid?: number;
  readonly installTimeoutMs?: number;
  readonly pollMs?: number;
  /** The host's `process.platform` and `process.arch`; only plain known words are accepted. */
  readonly platform?: string;
  readonly arch?: string;
}

const PLATFORMS: ReadonlySet<string> = new Set(["aix", "android", "darwin", "freebsd", "linux", "openbsd", "sunos", "win32"]);
const ARCHS: ReadonlySet<string> = new Set(["arm", "arm64", "ia32", "loong64", "mips", "mipsel", "ppc64", "riscv64", "s390x", "x64"]);

export interface RunArgsInput {
  readonly name: string;
  readonly image: string;
  readonly memory: string;
  readonly cpus: number;
  readonly uid: number;
  readonly gid: number;
  /** Host folder of the private copy of the worktree made for this one run. */
  readonly worktree: string;
  /** Host folder of this run's own copy of `node_modules` (never the night's dependency folder), mounted read-write. */
  readonly nodeModules: string;
  /** Host folder for this run's report. */
  readonly reportDir: string;
  readonly reportName: string;
  readonly command: readonly string[];
  readonly only: readonly string[];
}

/** A host path that can sit in `--mount` (the comma and the colon would let a path add options of its own). */
function mountable(path: string): string {
  if (!isAbsolute(path) || path.includes(",") || path.includes(":") || path.includes("\n") || path.includes("\0") || path.includes("=")) {
    throw new RangeError(`a path that cannot be mounted: ${JSON.stringify(path.slice(0, 120))}`);
  }
  return path;
}

function bind(src: string, dst: string, readonly: boolean): string[] {
  return ["--mount", `type=bind,src=${mountable(src)},dst=${dst}${readonly ? ",readonly" : ""}`];
}

function isSize(text: string): boolean {
  if (text === "" || text.length > 12) {
    return false;
  }
  let digits = 0;
  while (digits < text.length && text.charCodeAt(digits) >= 48 && text.charCodeAt(digits) <= 57) {
    digits += 1;
  }
  const unit = text.slice(digits);
  return digits > 0 && (unit === "" || unit === "b" || unit === "k" || unit === "m" || unit === "g");
}

function hardening(input: Pick<RunArgsInput, "name" | "image" | "memory" | "cpus" | "uid" | "gid">, tmpSize: string): string[] {
  if (input.image === "" || input.image.startsWith("-") || /\s/u.test(input.image)) {
    throw new RangeError("the image name cannot be used");
  }
  if (!isSize(input.memory) || !(input.cpus > 0) || !Number.isFinite(input.cpus)) {
    throw new RangeError("the memory or cpu limit cannot be used");
  }
  return [
    "--rm",
    "--name",
    input.name,
    "--init",
    "--pull",
    "never",
    "--ipc",
    "none",
    "--log-driver",
    "none",
    "--ulimit",
    "core=0",
    "--read-only",
    "--tmpfs",
    `/tmp:rw,size=${tmpSize}`,
    "--user",
    `${String(input.uid)}:${String(input.gid)}`,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--memory",
    input.memory,
    "--memory-swap",
    input.memory,
    "--cpus",
    String(input.cpus),
    "--pids-limit",
    "512",
  ];
}

/** What follows the program name in `docker run` for the tests (SPEC 12.4). Pure: nothing here reads the machine. */
export function testRunArgs(input: RunArgsInput): string[] {
  return [
    "run",
    ...hardening(input, "256m"),
    "--network",
    "none",
    ...bind(input.worktree, WORK, false),
    ...bind(input.nodeModules, `${WORK}/node_modules`, false),
    // A worktree's `.git` is a file that points into the clone; the file is hidden, not just the clone.
    ...bind("/dev/null", `${WORK}/.git`, true),
    ...bind(input.reportDir, REPORT_MOUNT, false),
    "-w",
    WORK,
    "-e",
    "CI=true",
    "-e",
    "NO_COLOR=1",
    "-e",
    "FORCE_COLOR=0",
    "-e",
    "TERM=dumb",
    "-e",
    "HOME=/tmp",
    "-e",
    "TMPDIR=/tmp",
    input.image,
    ...input.command,
    "--reporter=json",
    `--outputFile=${REPORT_MOUNT}/${input.reportName}`,
    ...input.only,
  ];
}

export interface InstallArgsInput {
  readonly name: string;
  readonly image: string;
  readonly memory: string;
  readonly cpus: number;
  readonly uid: number;
  readonly gid: number;
  /** Host folder holding a copy of `package.json` and the lock file and nothing else. */
  readonly folder: string;
  /** Install the packages of this host (`--os`, `--cpu`) instead of the container's own. */
  readonly target?: { readonly os: string; readonly cpu: string };
}

/** `docker run` for `npm ci`: the only container with a network, and it gets neither a worktree nor an environment of ours. */
export function installArgs(input: InstallArgsInput): string[] {
  const target = input.target;
  if (target !== undefined && (!PLATFORMS.has(target.os) || !ARCHS.has(target.cpu))) {
    throw new RangeError("the platform or cpu cannot be used");
  }
  return [
    "run",
    ...hardening(input, "1g"),
    ...bind(input.folder, WORK, false),
    "-w",
    WORK,
    "-e",
    "HOME=/tmp",
    "-e",
    "npm_config_cache=/tmp/npm-cache",
    "-e",
    "npm_config_update_notifier=false",
    "-e",
    "CI=true",
    input.image,
    "npm",
    "ci",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    ...(target === undefined ? [] : [`--os=${target.os}`, `--cpu=${target.cpu}`]),
  ];
}

function isNameChar(char: string): boolean {
  return (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || (char >= "0" && char <= "9") || char === "-" || char === "_" || char === ".";
}

function allNameChars(text: string, max: number): boolean {
  if (text === "" || text.length > max) {
    return false;
  }
  for (const char of text) {
    if (!isNameChar(char)) {
      return false;
    }
  }
  return true;
}

/** `gh-12`, `sq-…`: the part of a container name that tells the bug. */
function keyOf(name: string): boolean {
  if (name.startsWith("gh-")) {
    const digits = name.slice(3);
    return digits.length > 0 && digits.length <= 15 && [...digits].every((c) => c >= "0" && c <= "9");
  }
  return name.startsWith("sq-") && name.length <= 103 && allNameChars(name, 103) && !name.includes(".");
}

/** The worktrees of a bug are `<state>/worktrees/<bug key>/<name>`; the baseline's is `<state>/worktrees/baseline`. */
function labelOf(worktree: string): string {
  const parent = basename(dirname(worktree));
  if (keyOf(parent)) {
    return parent;
  }
  return basename(worktree) === "baseline" ? "baseline" : "run";
}

interface Outcome {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
  readonly stdout: string;
  /** The end of stdout and stderr together, in the order they came; only for the test container. */
  readonly output?: string;
  readonly error?: string;
}

function quick(program: string, args: readonly string[]): Promise<Outcome> {
  return new Promise((resolve) => {
    let stderr = "";
    let stdout = "";
    let done = false;
    const child = spawn(program, args, { env: dockerEnv(), stdio: ["ignore", "pipe", "pipe"] });
    const finish = (value: Pick<Outcome, "code" | "signal"> & { error?: string }): void => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      resolve({ stderr, stdout, ...value });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, signal: "SIGKILL", error: "docker did not answer in time" });
    }, QUICK_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = (stdout + chunk.toString("utf8")).slice(0, 65536);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_BYTES);
    });
    child.once("error", (error) => finish({ code: null, signal: null, error: error.message }));
    child.once("close", (code, signal) => finish({ code, signal }));
  });
}

function snippet(text: string): string {
  let out = "";
  for (const char of text.trim().slice(-200)) {
    out += char < " " || char === "\u007f" ? " " : char;
  }
  return out;
}

type Ended = { readonly kind: "exit"; readonly outcome: Outcome } | { readonly kind: "timeout" } | { readonly kind: "aborted" };

export class DockerTestBox implements TestBoxPort {
  readonly #options: DockerTestBoxOptions;
  readonly #uid: number;
  readonly #gid: number;
  readonly #installs = new Map<string, Promise<string>>();
  #count = 0;
  #nodeModules: string | undefined;
  #hostModules: string | undefined;
  #swept = false;

  constructor(options: DockerTestBoxOptions) {
    if (options.command.length === 0) {
      throw new RangeError("the test command is empty");
    }
    if (!allNameChars(options.nightId, 64)) {
      throw new RangeError("the night id is not usable in a container name");
    }
    if (!PLATFORMS.has(options.platform ?? process.platform) || !ARCHS.has(options.arch ?? process.arch)) {
      throw new RangeError("the platform or cpu is not one that can be used");
    }
    this.#options = options;
    this.#uid = options.uid ?? process.getuid?.() ?? 1000;
    this.#gid = options.gid ?? process.getgid?.() ?? 1000;
  }

  /**
   * The `node_modules` for programs on this machine (Tirion's), once `prepare` has made or found it: a second install for the host
   * when it is not Linux, the container's own otherwise. The container's folder is private to the box.
   */
  get dependencies(): string | undefined {
    return this.#hostModules;
  }

  #hostTarget(): { readonly os: string; readonly cpu: string } | undefined {
    const os = this.#options.platform ?? process.platform;
    return os === "linux" ? undefined : { os, cpu: this.#options.arch ?? process.arch };
  }

  #copies(): string {
    return join(dirname(privateDir(this.#options.reportDir)), "box");
  }

  #program(): string {
    try {
      return this.#options.dockerProgram ?? resolveDocker();
    } catch {
      throw new TestBoxError("Docker is not installed (no docker program in the system folders): install Docker, or set sandbox.tests to \"local\" with --allow-local-tests");
    }
  }

  #name(label: string): string {
    this.#count += 1;
    return `pbm-${this.#options.nightId}-${label}-${String(this.#count)}`;
  }

  /** Is the engine answering and does it have the image? Both are the machine's, never the code's. */
  async #preflight(program: string): Promise<void> {
    const image = this.#options.image;
    const answer = await quick(program, ["image", "inspect", "--format", "{{.Id}}", image]);
    if (answer.error !== undefined) {
      throw new TestBoxError(`docker could not be started: ${snippet(answer.error)}`);
    }
    if (answer.code === 0) {
      return;
    }
    if (answer.stderr.includes("No such image") || answer.stderr.includes("No such object")) {
      throw new TestBoxError(`the Docker image ${image} is not on this machine (it is never pulled during a run): run "docker pull ${image}"`);
    }
    throw new TestBoxError(`the Docker daemon is not running or does not answer: start Docker (${snippet(answer.stderr)})`);
  }

  /**
   * Runs `docker run` with these arguments and waits. On a timeout or an abort: `docker kill <name>`, then waits until the
   * container is gone (the caller reads nothing before that, so nothing in it can write the report afterwards).
   */
  async #container(program: string, name: string, args: readonly string[], timeoutMs: number): Promise<Ended> {
    const options = this.#options;
    const exited = new Promise<Outcome>((resolve) => {
      let stderr = "";
      let output = "";
      let settled = false;
      const child = spawn(program, args, { env: dockerEnv(), stdio: ["ignore", "pipe", "pipe"] });
      const finish = (value: Pick<Outcome, "code" | "signal"> & { error?: string }): void => {
        if (!settled) {
          settled = true;
          resolve({ stderr, stdout: "", output, ...value });
        }
      };
      child.stdout.on("data", (chunk: Buffer) => {
        output = (output + chunk.toString("utf8")).slice(-OUTPUT_BYTES);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stderr = (stderr + text).slice(-STDERR_BYTES);
        output = (output + text).slice(-OUTPUT_BYTES);
      });
      child.once("error", (error) => finish({ code: null, signal: null, error: error.message }));
      child.once("close", (code, signal) => finish({ code, signal }));
    });
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const interrupted = new Promise<"timeout" | "aborted">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
      onAbort = (): void => resolve("aborted");
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted === true) {
        resolve("aborted");
      }
    });
    const first = await Promise.race([exited.then((outcome) => ({ outcome })), interrupted.then((why) => ({ why }))]);
    clearTimeout(timer);
    if (onAbort !== undefined) {
      options.signal?.removeEventListener("abort", onAbort);
    }
    if ("outcome" in first) {
      return { kind: "exit", outcome: first.outcome };
    }
    await quick(program, ["kill", name]);
    await Promise.race([exited, sleep(QUICK_TIMEOUT_MS)]);
    await this.#gone(program, name);
    return { kind: first.why };
  }

  /** Waits until no container of this name is left; removes it by force if it lingers. */
  async #gone(program: string, name: string): Promise<void> {
    const deadline = Date.now() + GONE_TIMEOUT_MS;
    let removed = false;
    for (;;) {
      const listed = await quick(program, ["ps", "-a", "--filter", `name=^${name}$`, "--format", "{{.Names}}"]);
      if (listed.error !== undefined || listed.code !== 0) {
        throw new TestBoxError(`docker could not say whether the container ${name} is gone: ${snippet(listed.error ?? listed.stderr)}`);
      }
      if (!listed.stdout.split("\n").some((line) => line.trim() === name)) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new TestBoxError(`the container ${name} is still there after it was killed`);
      }
      if (!removed) {
        removed = true;
        await quick(program, ["rm", "-f", name]);
      } else {
        await sleep(this.#options.pollMs ?? 200);
      }
    }
  }

  /**
   * Installs the dependencies of the night once (SPEC 12.4): `npm ci --ignore-scripts` from a copy of `package.json` and the lock
   * file only, in a container with a network and nothing else, built in a temporary folder and renamed when whole. The cache folder is
   * named by a hash of the lock file and the image, so a different lock file or image never uses it. `worktree` is a clean checkout
   * of `baseSha`; nothing else of it is given to the container.
   */
  async prepare(baseSha: string, worktree: string): Promise<void> {
    void baseSha;
    const options = this.#options;
    const root = setup("the worktree folder cannot be opened", () => realpathSync(worktree));
    const packageJson = setup("package.json", () => readRegular(join(root, "package.json"), "package.json"));
    const lock = this.#readLock(root);
    if (!this.#swept) {
      this.#swept = true;
      setup("the box folder", () => sweepCopies(this.#copies(), options.nightId));
    }
    const base = createHash("sha256").update(lock).update("\0").update(options.image);
    const inContainer = await this.#cached(base.copy().digest("hex"), packageJson, lock, undefined);
    this.#nodeModules = inContainer;
    const target = this.#hostTarget();
    // One after the other: two npm installs at once would only fight over the network and the disk.
    this.#hostModules = target === undefined ? inContainer : await this.#cached(base.update(`\0${target.os}\0${target.cpu}`).digest("hex"), packageJson, lock, target);
  }

  #cached(hash: string, packageJson: Buffer, lock: Buffer, target: { readonly os: string; readonly cpu: string } | undefined): Promise<string> {
    let pending = this.#installs.get(hash);
    if (pending === undefined) {
      pending = this.#install(hash, packageJson, lock, target);
      this.#installs.set(hash, pending);
      pending.catch(() => this.#installs.delete(hash));
    }
    return pending;
  }

  #readLock(root: string): Buffer {
    const file = join(root, "package-lock.json");
    if (!lstatExists(file)) {
      throw new TestBoxError("package.json has no lock file (package-lock.json): npm ci cannot install without one, so the dependencies cannot be made; commit a lock file to the target");
    }
    return setup("package-lock.json", () => readRegular(file, "package-lock.json"));
  }

  async #install(hash: string, packageJson: Buffer, lock: Buffer, target: { readonly os: string; readonly cpu: string } | undefined): Promise<string> {
    const options = this.#options;
    const depsDir = join(options.stateDir, "nights", options.nightId, "deps");
    const final = join(depsDir, hash);
    const modules = join(final, "node_modules");
    if (isFolder(modules)) {
      return realpathSync(modules);
    }
    const program = this.#program();
    await this.#preflight(program);
    const temp = `${final}.tmp-${randomBytes(6).toString("hex")}`;
    try {
      setup("the dependency folder", () => {
        mkdirSync(temp, { recursive: true, mode: 0o700 });
        writeFileSync(join(temp, "package.json"), packageJson);
        writeFileSync(join(temp, "package-lock.json"), lock);
      });
      const name = this.#name("deps");
      let args: string[];
      try {
        args = installArgs({ name, image: options.image, memory: options.memory, cpus: options.cpus, uid: this.#uid, gid: this.#gid, folder: realpathSync(temp), ...(target === undefined ? {} : { target }) });
      } catch (error) {
        throw new TestBoxError(error instanceof Error ? error.message : "the install command cannot be made");
      }
      const ended = await this.#container(program, name, args, options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS);
      if (ended.kind === "aborted") {
        throw new TestBoxError("the night was stopped during the dependency install");
      }
      if (ended.kind === "timeout") {
        throw new TestBoxError("the dependency install (npm ci) ran out of time");
      }
      const { outcome } = ended;
      if (outcome.error !== undefined || outcome.code !== 0) {
        throw new TestBoxError(`the dependency install (npm ci) failed (${outcome.code === null ? `signal ${outcome.signal ?? "?"}` : `exit ${String(outcome.code)}`}): ${snippet(outcome.error ?? outcome.stderr)}`);
      }
      setup("the dependency folder", () => {
        const installed = join(temp, "node_modules");
        if (!isFolder(installed)) {
          throw new Error("npm ci made no node_modules");
        }
        try {
          renameSync(temp, final);
        } catch (error) {
          if (!isFolder(modules)) {
            throw error;
          }
        }
      });
      return realpathSync(modules);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  async run(worktree: string, opts: { readonly only?: readonly string[]; readonly timeoutMs: number }): Promise<TestRun> {
    const options = this.#options;
    if (!isAbsolute(worktree)) {
      return failed("the worktree path is not absolute");
    }
    if (!(opts.timeoutMs > 0)) {
      return failed("the timeout is not positive");
    }
    const only = opts.only ?? [];
    const onlyProblem = checkOnly(only);
    if (onlyProblem !== undefined) {
      return failed(onlyProblem);
    }
    const nodeModules = this.#nodeModules;
    if (nodeModules === undefined) {
      throw new TestBoxError("the dependencies were not prepared before the first test run");
    }
    const root = setup("the worktree folder cannot be opened", () => realpathSync(worktree));
    const reports = setup("the report folder", () => privateDir(options.reportDir));
    if (isInside(root, reports) || isInside(reports, root)) {
      throw new TestBoxError("the report folder must be outside the worktree and apart from it");
    }
    // What a fix can have done to the worktree that docker could not mount over: the code's side.
    if (lstatExists(join(root, "node_modules"))) {
      return failed("the worktree already has a node_modules, which the test box would have to replace");
    }
    let gitFile;
    try {
      gitFile = lstatSync(join(root, ".git"));
    } catch {
      return failed("the worktree has no .git file");
    }
    if (!gitFile.isFile()) {
      return failed("the .git of the worktree is not a file");
    }

    const program = this.#program();
    await this.#preflight(program);

    const runDir = join(reports, randomBytes(8).toString("hex"));
    setup("the report folder", () => mkdirSync(runDir, { mode: 0o700 }));
    const reportName = `${randomBytes(16).toString("hex")}.json`;
    const name = this.#name(labelOf(root));
    let copy: PrivateCopy | undefined;
    try {
      try {
        copy = await copyWorktree(root, this.#copies(), options.nightId, nodeModules);
      } catch (error) {
        throw new TestBoxError(`the private copy of the worktree cannot be made: ${error instanceof Error ? snippet(error.message) : "unknown error"}`, { cause: error });
      }
      let args: string[];
      try {
        args = testRunArgs({
          name,
          image: options.image,
          memory: options.memory,
          cpus: options.cpus,
          uid: this.#uid,
          gid: this.#gid,
          worktree: copy.path,
          nodeModules: copy.modules ?? nodeModules,
          reportDir: realpathSync(runDir),
          reportName,
          command: options.command,
          only,
        });
      } catch (error) {
        throw new TestBoxError(error instanceof Error ? error.message : "the docker command cannot be made");
      }
      const ended = await this.#container(program, name, args, opts.timeoutMs);
      if (ended.kind === "aborted") {
        throw new TestBoxError("the night was stopped during a test run");
      }
      if (ended.kind === "timeout") {
        return failed(`the test run timed out after ${opts.timeoutMs} ms`, { timedOut: true });
      }
      const { outcome } = ended;
      const reportFile = join(runDir, reportName);
      if (outcome.error !== undefined) {
        throw new TestBoxError(`docker could not be started: ${snippet(outcome.error)}`);
      }
      if (outcome.code === null) {
        throw new TestBoxError(`the docker program was ended by ${outcome.signal ?? "a signal"}`);
      }
      // 125, 126 and 127 are what docker says when it could not run the container. A test command can only end that way by
      // chance, and then it has written no report; one that left a report is judged like any other run.
      if ((outcome.code === 125 || outcome.code === 126 || outcome.code === 127) && !lstatExists(reportFile)) {
        throw new TestBoxError(`docker could not run the container (exit ${String(outcome.code)}): ${snippet(outcome.stderr)}`);
      }
      if (copy.modules !== undefined && exceedsBytes(copy.modules, MAX_MODULES_BYTES)) {
        copy.remove();
        return failed("the test run made its node_modules grow past 2 GB", { exitCode: outcome.code });
      }
      return readReport({
        ...(outcome.output === undefined ? {} : { output: outcome.output }),
        reportFile,
        root: WORK,
        code: outcome.code,
        how: `exited ${String(outcome.code)}`,
        exit: { exitCode: outcome.code },
        testGlobs: options.testGlobs,
      });
    } finally {
      rmSync(runDir, { recursive: true, force: true });
      copy?.remove();
    }
  }
}

function isFolder(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function readRegular(path: string, what: string): Buffer {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${what} is not a regular file`);
  }
  if (stat.size > MAX_LOCK_BYTES) {
    throw new Error(`${what} is too big`);
  }
  return readFileSync(path);
}
