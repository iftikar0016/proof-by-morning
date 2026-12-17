import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { TestBoxPort, TestRun } from "../ports/testbox.js";
import { parseVitestJson } from "../proof/vitest-json.js";
import { checkExecutableOverride, resolveSystemExecutable, SYSTEM_BIN_DIRS } from "../util/executables.js";
import { matchesAnyGlob } from "../util/glob.js";

/**
 * Runs the target's test command as a plain child process (SPEC 4, 12.4). Used by `--fake` mode and the
 * tests, only against code we wrote; real mode runs the same command in Docker (task 15).
 *
 * The code under test is untrusted and so is the report it makes. What this box does about that:
 *
 * - The report is written by Vitest itself to a file with a fresh random name inside `reportDir`, a
 *   private folder outside every worktree. The test process gets neither the folder, nor the name, in its
 *   environment. Stdout is never read as a report.
 * - The test process gets a small environment of our own (no `process.env`, so none of our secrets) and a
 *   `HOME` and `TMPDIR` in `scratchDir`, a different folder from `reportDir`.
 * - It runs in its own process group, which is killed when the run ends, so nothing it started keeps
 *   running during the next run or rewrites the report after we read it.
 * - The report counts only if it agrees with the exit code, with itself and with the tests it lists.
 *
 * What it cannot do: code that runs as the same user can read the command line of the test process and
 * so find the report's name, and one that detaches into its own session could write to it in the moment
 * between Vitest finishing and us reading. The Docker box (task 15) and the P2/P3 comparison against the
 * baseline are the answer; see SPEC 12.4.
 */

const MAX_REPORT_BYTES = 64 * 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 2000;

export interface LocalTestBoxOptions {
  /** `config.target.testCommand`. The program is an absolute path, or a bare name found in the system folders only. */
  readonly command: readonly string[];
  /** Absolute path of a private folder for report files (made with mode 0700 if missing). Not inside a worktree. */
  readonly reportDir: string;
  /** Absolute path of a folder for the test process's `HOME` and `TMPDIR`. Not `reportDir`, not inside it. */
  readonly scratchDir: string;
  /** Absolute path of a `node_modules` folder to link into the worktree for the run (SPEC 12.4); removed after. */
  readonly dependencies?: string;
  /** `config.target.testGlobs`: files that match are test files when the first frame of a failure is classified. */
  readonly testGlobs?: readonly string[];
  /** Time between SIGTERM and SIGKILL when a run times out. Default 2000. */
  readonly killGraceMs?: number;
}

function failed(problem: string, extra: Partial<TestRun> = {}): TestRun {
  return { ok: false, timedOut: false, files: [], tests: [], problem, ...extra };
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function checkOnly(only: readonly string[]): string | undefined {
  for (const path of only) {
    const bad =
      path === "" ||
      path.length > 500 ||
      path.startsWith("-") ||
      isAbsolute(path) ||
      path.includes("\0") ||
      path.includes("\n") ||
      path.split(/[\\/]/).includes("..");
    if (bad) {
      return `not a relative test file path: ${JSON.stringify(path.slice(0, 80))}`;
    }
  }
  return undefined;
}

function privateDir(path: string): string {
  if (!isAbsolute(path)) {
    throw new RangeError(`not an absolute path: ${path}`);
  }
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new RangeError(`${path} is not a real folder`);
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new RangeError(`${path} belongs to another user`);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new RangeError(`${path} is open to other users (mode ${(stat.mode & 0o777).toString(8)})`);
  }
  return realpathSync(path);
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is gone already.
  }
}

export class LocalTestBox implements TestBoxPort {
  readonly #options: LocalTestBoxOptions;

  constructor(options: LocalTestBoxOptions) {
    if (options.command.length === 0) {
      throw new RangeError("the test command is empty");
    }
    this.#options = options;
  }

  async run(worktree: string, opts: { readonly only?: readonly string[]; readonly timeoutMs: number }): Promise<TestRun> {
    try {
      return await this.#run(worktree, opts);
    } catch (error) {
      // A box that is not set up right proves nothing; it does not throw into the proof.
      return failed(`test box failed: ${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}`);
    }
  }

  async #run(worktree: string, opts: { readonly only?: readonly string[]; readonly timeoutMs: number }): Promise<TestRun> {
    const { command, dependencies } = this.#options;
    if (!isAbsolute(worktree)) {
      return failed("the worktree path is not absolute");
    }
    if (!(opts.timeoutMs > 0)) {
      return failed("the timeout is not positive");
    }
    const onlyProblem = checkOnly(opts.only ?? []);
    if (onlyProblem !== undefined) {
      return failed(onlyProblem);
    }
    const root = realpathSync(worktree);
    const reportDir = privateDir(this.#options.reportDir);
    const scratchBase = privateDir(this.#options.scratchDir);
    if (isInside(root, reportDir) || isInside(root, scratchBase) || isInside(reportDir, scratchBase) || isInside(scratchBase, reportDir)) {
      return failed("the report folder and the scratch folder must be outside the worktree and apart from each other");
    }

    const program = isAbsolute(command[0] as string)
      ? checkExecutableOverride("the test command", command[0] as string)
      : resolveSystemExecutable(command[0] as string);

    const reportFile = join(reportDir, `${randomBytes(16).toString("hex")}.json`);
    const scratch = join(scratchBase, randomBytes(8).toString("hex"));
    mkdirSync(join(scratch, "home"), { recursive: true, mode: 0o700 });
    mkdirSync(join(scratch, "tmp"), { recursive: true, mode: 0o700 });

    const link = join(root, "node_modules");
    let linked = false;
    try {
      if (dependencies !== undefined) {
        if (lstatExists(link)) {
          return failed("the worktree already has a node_modules, which the test box would have to replace");
        }
        symlinkSync(dependencies, link, "dir");
        linked = true;
      }
      const args = [...command.slice(1), "--reporter=json", `--outputFile=${reportFile}`, ...(opts.only ?? [])];
      const env: Record<string, string> = {
        PATH: [dirname(process.execPath), ...SYSTEM_BIN_DIRS].join(":"),
        HOME: join(scratch, "home"),
        TMPDIR: join(scratch, "tmp"),
        CI: "true",
        NO_COLOR: "1",
        FORCE_COLOR: "0",
        TERM: "dumb",
      };
      const outcome = await this.#spawnAndWait(program, args, root, env, opts.timeoutMs);
      if (outcome.error !== undefined) {
        return failed(`the test command could not be started: ${outcome.error}`);
      }
      if (outcome.timedOut) {
        return failed(`the test run timed out after ${opts.timeoutMs} ms`, { timedOut: true });
      }
      const exit: Partial<TestRun> = outcome.code === null ? {} : { exitCode: outcome.code };
      const how = outcome.code === null ? `was killed by ${outcome.signal ?? "a signal"}` : `exited ${outcome.code}`;
      return this.#readReport(reportFile, root, outcome.code, how, exit);
    } finally {
      if (linked) {
        try {
          if (lstatSync(link).isSymbolicLink() && readlinkSync(link) === dependencies) {
            unlinkSync(link);
          }
        } catch {
          // Already gone.
        }
      }
      rmSync(scratch, { recursive: true, force: true });
      rmSync(reportFile, { force: true });
    }
  }

  #readReport(reportFile: string, root: string, code: number | null, how: string, exit: Partial<TestRun>): TestRun {
    let stat;
    try {
      stat = lstatSync(reportFile);
    } catch {
      return failed(`no report was written (the test command ${how})`, exit);
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return failed("the report is not a regular file", exit);
    }
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      return failed("the report belongs to another user", exit);
    }
    if (stat.size > MAX_REPORT_BYTES) {
      return failed("the report is too big", exit);
    }
    const globs = this.#options.testGlobs;
    const parsed = parseVitestJson(readFileSync(reportFile, "utf8"), {
      root,
      ...(globs === undefined ? {} : { isTestFile: (rel: string): boolean => matchesAnyGlob(globs, rel) }),
    });
    if (parsed.problem !== undefined) {
      return { ...parsed, ...exit };
    }
    // The exit code and the report must say the same: exit 0 with a failure in the report, or a failing
    // exit with an all-green report, means something other than Vitest wrote one of them.
    if ((code === 0) !== parsed.ok) {
      return { ...parsed, ...exit, ok: false, problem: `the test command ${how} but the report says it ${parsed.ok ? "passed" : "failed"}` };
    }
    return { ...parsed, ...exit };
  }

  #spawnAndWait(
    program: string,
    args: readonly string[],
    cwd: string,
    env: Record<string, string>,
    timeoutMs: number,
  ): Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; error?: string }> {
    const grace = this.#options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    return new Promise((resolve) => {
      const child = spawn(program, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      const pid = child.pid;
      let timedOut = false;
      let settled = false;
      let graceTimer: NodeJS.Timeout | undefined;
      // Output is read only to keep the pipes from filling up; nothing in it is used.
      child.stdout.resume();
      child.stderr.resume();
      const timer = setTimeout(() => {
        timedOut = true;
        if (pid !== undefined) {
          killGroup(pid, "SIGTERM");
          graceTimer = setTimeout(() => killGroup(pid, "SIGKILL"), grace);
        }
      }, timeoutMs);
      const settle = (value: { code: number | null; signal: NodeJS.Signals | null; error?: string }): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        clearTimeout(graceTimer);
        // Whatever the test run left behind in its group dies now, before the report is read.
        if (pid !== undefined) {
          killGroup(pid, "SIGKILL");
        }
        child.stdout.destroy();
        child.stderr.destroy();
        resolve({ ...value, timedOut });
      };
      child.once("error", (error) => settle({ code: null, signal: null, error: error.message }));
      child.once("exit", (code, signal) => settle({ code, signal }));
    });
  }
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
