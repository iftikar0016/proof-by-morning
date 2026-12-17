import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { TestBoxError } from "../ports/testbox.js";
import type { TestBoxPort, TestRun } from "../ports/testbox.js";
import { checkExecutableOverride, resolveSystemExecutable, SYSTEM_BIN_DIRS } from "../util/executables.js";
import { checkOnly, failed, isInside, lstatExists, privateDir, readReport, setup } from "./testbox-shared.js";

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
  /**
   * Folder for a pidfile of each run (`pbm-guard` style, SPEC 5.6): a test run has no guard, so if this process is killed the
   * next start finds the run here and ends its group, once it has proven by the random name of the report file on its command
   * line, by its group and by its start time that the process is the one that was started.
   */
  readonly pidfileDir?: string;
}

interface SpawnOutcome {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly error?: string;
}

/** Writes the pidfile of a test run, whole or not at all; returns the function that removes it. A folder that cannot be written to is no reason to fail the run. */
function writePidfile(dir: string | undefined, pid: number, args: readonly string[]): () => void {
  const marker = args.find((arg) => arg.startsWith("--outputFile="))?.split(/[\\/]/).pop();
  if (dir === undefined || marker === undefined) {
    return () => undefined;
  }
  const file = join(dir, `testbox-${String(pid)}.json`);
  try {
    mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp-${String(process.pid)}`;
    writeFileSync(tmp, `${JSON.stringify({ pid, pgid: pid, startedAt: new Date().toISOString(), command: "testbox", marker })}\n`);
    renameSync(tmp, file);
  } catch {
    return () => undefined;
  }
  return () => rmSync(file, { force: true });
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

  /**
   * Which side a fault is on (see `TestBoxError`): the box's own set-up (the folders, the program, the worktree folder we were
   * given, the scratch folders, the link to `node_modules`, starting the process) throws `TestBoxError`, because the code
   * under test cannot reach any of those; it only has a say in what happens after the process runs. What the process does
   * (time-out, crash, signal, no report, a report that is damaged, oversized, foreign or disagrees with the exit code) is
   * an ordinary run with a `problem`. A worktree that already has a `node_modules` is on that side too, because a fix
   * could have created one. Wrong arguments (a relative worktree path, a timeout that is not positive, a bad `only` path)
   * are our own mistakes, not the box's, and stay problems.
   */
  async run(worktree: string, opts: { readonly only?: readonly string[]; readonly timeoutMs: number }): Promise<TestRun> {
    return this.#run(worktree, opts);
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
    const root = setup("the worktree folder cannot be opened", () => realpathSync(worktree));
    const reportDir = setup("the report folder", () => privateDir(this.#options.reportDir));
    const scratchBase = setup("the scratch folder", () => privateDir(this.#options.scratchDir));
    if (isInside(root, reportDir) || isInside(root, scratchBase) || isInside(reportDir, scratchBase) || isInside(scratchBase, reportDir)) {
      throw new TestBoxError("the report folder and the scratch folder must be outside the worktree and apart from each other");
    }

    const program = setup("the test program", () =>
      isAbsolute(command[0] as string) ? checkExecutableOverride("the test command", command[0] as string) : resolveSystemExecutable(command[0] as string),
    );

    const reportFile = join(reportDir, `${randomBytes(16).toString("hex")}.json`);
    const scratch = join(scratchBase, randomBytes(8).toString("hex"));
    setup("the scratch folder", () => {
      mkdirSync(join(scratch, "home"), { recursive: true, mode: 0o700 });
      mkdirSync(join(scratch, "tmp"), { recursive: true, mode: 0o700 });
    });

    const link = join(root, "node_modules");
    let linked = false;
    try {
      if (dependencies !== undefined) {
        if (lstatExists(link)) {
          return failed("the worktree already has a node_modules, which the test box would have to replace");
        }
        setup("the link to node_modules", () => symlinkSync(dependencies, link, "dir"));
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
      let outcome: SpawnOutcome;
      try {
        outcome = await this.#spawnAndWait(program, args, root, env, opts.timeoutMs);
      } catch (error) {
        // `spawn` itself threw (a program the system refuses to execute): the box's, not the code's.
        throw new TestBoxError(`the test command could not be started: ${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}`, { cause: error });
      }
      if (outcome.error !== undefined) {
        throw new TestBoxError(`the test command could not be started: ${outcome.error.slice(0, 200)}`);
      }
      if (outcome.timedOut) {
        return failed(`the test run timed out after ${opts.timeoutMs} ms`, { timedOut: true });
      }
      const exit: Partial<TestRun> = outcome.code === null ? {} : { exitCode: outcome.code };
      const how = outcome.code === null ? `was killed by ${outcome.signal ?? "a signal"}` : `exited ${outcome.code}`;
      return readReport({ reportFile, root, code: outcome.code, how, exit, testGlobs: this.#options.testGlobs });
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

  #spawnAndWait(
    program: string,
    args: readonly string[],
    cwd: string,
    env: Record<string, string>,
    timeoutMs: number,
  ): Promise<SpawnOutcome> {
    const grace = this.#options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    return new Promise((resolve) => {
      const child = spawn(program, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      const pid = child.pid;
      const removePidfile = pid === undefined ? (): void => undefined : writePidfile(this.#options.pidfileDir, pid, args);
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
        removePidfile();
        child.stdout.destroy();
        child.stderr.destroy();
        resolve({ ...value, timedOut });
      };
      child.once("error", (error) => settle({ code: null, signal: null, error: error.message }));
      child.once("exit", (code, signal) => settle({ code, signal }));
    });
  }
}
