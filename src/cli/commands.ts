import { existsSync, readFileSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { GitCli } from "../adapters/git-cli.js";
import { loadConfig } from "../config/load.js";
import type { PbmConfig } from "../config/schema.js";
import { prepareFakePorts } from "../fakes/index.js";
import { redactorFor } from "../log/redact.js";
import { runNight, summaryLines } from "../night/driver.js";
import { classifyFailure, describeError } from "../night/failures.js";
import { realSources } from "../night/sources.js";
import type { PortsFactory } from "../night/ports.js";
import { prepareRealPorts, RealPreflightError, realRunWarnings } from "../night/real.js";
import type { RealOptions } from "../night/real.js";
import { runSetup, TIRION_PROVIDER_KEY_VARIABLE } from "../night/tirion-settings.js";
import { leftOutText } from "../log/render.js";
import { openDrafts, withoutOpenDrafts } from "../roles/drafts.js";
import { rankCandidates } from "../roles/triage.js";
import { cleanText } from "../proof/vitest-json.js";
import { LedgerStore } from "../state/ledger.js";
import { lastLines, screenLines, WATCH_INTERVAL_MS, WATCH_LOG_LINES } from "./watch.js";
import { startCityServer } from "../city/server.js";
import { parseArgs } from "./args.js";
import type { Command } from "./args.js";

type Sources = ReturnType<typeof realSources>;

/** Where `main` prints. One call is one line. */
export interface Io {
  out(line: string): void;
  err(line: string): void;
}

function writeAll(fd: number, text: string): void {
  try {
    writeSync(fd, text);
  } catch {
    // A closed pipe or a full one: there is nobody to tell.
  }
}

export const stdIo: Io = {
  out: (line) => writeAll(1, `${line}\n`),
  err: (line) => writeAll(2, `${line}\n`),
};

/** Redacted whole first, then made one line and cut, then redacted again at the edge: a secret is never cut in two before it is looked for. */
function safeLine(redact: (text: string) => string, text: string): string {
  return redact(oneLine(redact(text)));
}

function oneLine(text: string): string {
  return joinNewlineRuns(cleanText(text)).trim().slice(0, 600);
}

const WHITESPACE = /\s/;

// Same result as the old replace of every whitespace run that holds a newline with "; " (the old pattern was slow on long runs of spaces).
// Other whitespace stays as it is. Each character is scanned once, so the time grows in step with the length of the text.
export function joinNewlineRuns(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (!WHITESPACE.test(text.charAt(i))) {
      out += text.charAt(i);
      i += 1;
      continue;
    }
    let end = i;
    let sawNewline = false;
    while (end < text.length && WHITESPACE.test(text.charAt(end))) {
      if (text.charAt(end) === "\n") {
        sawNewline = true;
      }
      end += 1;
    }
    out += sawNewline ? "; " : text.slice(i, end);
    i = end;
  }
  return out;
}

/** `sources` replaces the real GitHub and SonarQube clients of `pbm triage`; a disabled source has none. */
export interface MainOptions {
  readonly signal?: AbortSignal;
  readonly sources?: Sources;
  /** For tests only: stand-ins for the services of a real run. */
  readonly real?: Omit<RealOptions, "allowLocalTests">;
  /** Whether `io.out` is a terminal: `pbm status --watch` redraws one screen only then, else it prints once. */
  readonly tty?: boolean;
  /** For tests only: the time between two screens of `pbm status --watch` (default 10 s). */
  readonly watchIntervalMs?: number;
}

/**
 * `pbm run`, `pbm status` and `pbm triage` (docs/SPEC.md 6.5). Returns the exit code: 0 done, 1 any other error (one line on stderr, no stack,
 * never a secret), 3 already running, 4 config or base commit changed, 5 stopped by an unrecoverable failure, 130 interrupted by
 * SIGINT or SIGTERM (`options.signal` was aborted).
 */
export async function main(argv: readonly string[], env: NodeJS.ProcessEnv, io: Io, options: MainOptions = {}): Promise<number> {
  const redact = redactorFor(env);
  try {
    const command = parseArgs(argv);
    const configPath = resolve(command.config);
    const loaded = loadConfig(configPath);
    if (command.name === "status") {
      if (command.watch === true) {
        await watchStatus(loaded.config, io, redact, options);
        return 0;
      }
      return await status(loaded.config.paths.state, loaded.config, io, redact);
    }
    if (command.name === "city") {
      return await city(command, loaded.config, io, options.signal);
    }
    if (command.name === "setup") {
      const done = runSetup(loaded.config, { force: command.force });
      for (const line of done.lines) {
        io.out(safeLine(redact, line));
      }
      if (done.exitCode === 0) {
        io.out(`Tirion reads its provider key from the environment variable ${TIRION_PROVIDER_KEY_VARIABLE}; nothing was read from or copied out of ~/.tirion.`);
      }
      return done.exitCode;
    }
    if (command.name === "triage") {
      return await triage(loaded.config, options.sources ?? realSources(loaded.config, env), io, redact, (env.GITHUB_TOKEN ?? "") !== "");
    }
    let makePorts: PortsFactory;
    let warnings: string[] = [];
    if (command.fake) {
      makePorts = await prepareFakePorts(loaded.config, env);
    } else {
      try {
        makePorts = await prepareRealPorts(loaded.config, env, { ...options.real, allowLocalTests: command.allowLocalTests });
      } catch (error) {
        if (!(error instanceof RealPreflightError)) {
          throw error;
        }
        io.err(`pbm: a real run cannot start (${error.problems.length} problem(s)); nothing was started and nothing was written:`);
        for (const problem of error.problems) {
          io.err(`  - ${safeLine(redact, problem)}`);
        }
        return 1;
      }
      warnings = realRunWarnings(loaded.config);
      for (const warning of warnings) {
        io.err(safeLine(redact, warning));
      }
    }
    const result = await runNight(
      { config: loaded.config, configHash: loaded.hash, makePorts, env },
      { mode: command.fake ? "fake" : "real", newNight: command.newNight, ...(warnings.length === 0 ? {} : { warnings }), ...(options.signal === undefined ? {} : { signal: options.signal }) },
    );
    for (const line of result.lines) {
      io.out(safeLine(redact, line));
    }
    if (result.error !== undefined) {
      io.err(safeLine(redact, result.error));
    }
    return result.exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : describeError(error);
    io.err(`pbm: ${safeLine(redact, message)}`);
    // A full disk or a refused key stops the night for good (SPEC 9.3), also when it is found outside a workflow.
    const kind = classifyFailure(error);
    return kind === "disk" || kind === "auth" ? 5 : 1;
  }
}

/** `pbm city` (SPEC 10.3): serves the city screen on this machine until the signal aborts, then exits 0. It reads only `events.jsonl`. */
async function city(command: Extract<Command, { name: "city" }>, config: PbmConfig, io: Io, signal: AbortSignal | undefined): Promise<number> {
  const server = await startCityServer({
    runsDir: config.paths.runs,
    stateDir: config.paths.state,
    port: command.port,
    ...(command.night === undefined ? {} : { night: command.night }),
    ...(command.replay === undefined ? {} : { replay: command.replay }),
  });
  io.out(`${command.replay === undefined ? "city screen" : "replay of a recorded night"}: ${server.url} (Ctrl+C ends it)`);
  await new Promise<void>((resolve) => {
    if (signal?.aborted === true) {
      resolve();
    } else {
      signal?.addEventListener("abort", () => resolve(), { once: true });
    }
  });
  await server.close();
  return 0;
}

const TRIAGE_TITLE_LENGTH = 80;

/** `pbm triage` (SPEC 6.5): reads the sources and ranks by the code's rules; nothing is written and no agent runs. */
async function triage(config: PbmConfig, sources: Sources, io: Io, redact: (text: string) => string, hasToken: boolean): Promise<number> {
  const out = (line: string): void => io.out(safeLine(redact, line));
  const settings = config.sources;
  const github = settings.github.enabled && sources.github !== undefined ? await sources.github.listOpenIssues({ labels: settings.github.labels, max: settings.github.max }) : undefined;
  const sonar = settings.sonar.enabled && settings.sonar.readIssues && sources.sonar !== undefined ? await sources.sonar.listOpenIssues({ types: settings.sonar.types, severities: settings.sonar.severities, max: settings.sonar.max }) : undefined;

  let repoFiles: ReadonlySet<string> = new Set();
  const clone = config.target.repoPath;
  if (existsSync(join(clone, ".git"))) {
    const git = new GitCli({ repoPath: clone, worktreeRoot: clone, readOnly: true });
    repoFiles = new Set(await git.listFiles(await git.resolve(config.target.baseBranch)));
  } else {
    out(`the clone ${clone} is missing: ranking without the file bonus`);
  }

  let drafts: Awaited<ReturnType<typeof openDrafts>>;
  let notLooked = false;
  if (config.publish.mode === "draft-pr") {
    if (!hasToken || sources.github === undefined) {
      notLooked = true;
    } else {
      drafts = await openDrafts(config, sources.github);
    }
  }
  const maxBugs = config.night.maxBugs;
  const ranked = rankCandidates([...(github ?? []), ...(sonar ?? [])], { limit: Number.MAX_SAFE_INTEGER, labelWeights: config.triage.labelWeights, penaltyLabels: config.triage.penaltyLabels, repoFiles });
  const { kept, leftOut } = withoutOpenDrafts(ranked, drafts);
  const all = kept.map((bug, index) => ({ ...bug, rank: index + 1 }));

  const shown = all.slice(0, maxBugs * 2);
  const counted = (reports: readonly unknown[] | undefined, name: string, why = "disabled"): string => (reports === undefined ? `${name} ${why}` : `${reports.length} ${name} issue(s)`);
  out(`read ${counted(github, "GitHub")} and ${counted(sonar, "SonarQube", settings.sonar.enabled ? "not read" : "disabled")}; ${all.length} bug(s) after merging; the night would work on the first ${Math.min(maxBugs, all.length)}`);
  if (leftOut.length > 0) {
    out(`${leftOutText(leftOut.length)}: ${leftOut.map((bug) => `${bug.key} ${bug.url}`).join(", ")}`);
  }
  shown.forEach((bug, index) => {
    const others = bug.members.filter((key) => key !== bug.key);
    const title = safeLine(redact, bug.title.text).slice(0, TRIAGE_TITLE_LENGTH);
    out(`${bug.rank}  score ${bug.score}  ${bug.key}${others.length === 0 ? "" : ` (+ ${others.join(", ")})`}  ${title}`);
    for (const reason of bug.reasons) {
      io.out(`    ${safeLine(redact, reason)}`);
    }
    if (index + 1 === maxBugs && index + 1 < shown.length) {
      out(`---- night.maxBugs = ${maxBugs}: the night stops here ----`);
    }
  });
  if (notLooked) {
    out("could not look for draft pull requests from an earlier night: no GitHub token is set");
  }
  out("The Triage agent may still reorder this list; nothing was written.");
  return 0;
}

const CLEAR_SCREEN = "\u001b[H\u001b[2J";

async function currentLedger(stateDir: string): Promise<Awaited<ReturnType<LedgerStore["load"]>>> {
  const pointer = join(stateDir, "current-night");
  const current = existsSync(pointer) ? readFileSync(pointer, "utf8").trim() : "";
  return current === "" ? undefined : await new LedgerStore(stateDir).load(current);
}

function sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * `pbm status --watch`: one screen of the night, drawn again every 10 s until the night is over or the signal aborts (Ctrl+C; the caller exits with 0).
 * Without a terminal (`options.tty` not true) it prints the screen once.
 */
async function watchStatus(config: PbmConfig, io: Io, redact: (text: string) => string, options: MainOptions): Promise<void> {
  const tty = options.tty === true;
  const interval = options.watchIntervalMs ?? WATCH_INTERVAL_MS;
  const aborted = (): boolean => options.signal?.aborted === true;
  for (;;) {
    const ledger = await currentLedger(config.paths.state);
    const lines =
      ledger === undefined
        ? [`no night has been started in ${config.paths.state}`]
        : screenLines(ledger, config, Date.now(), lastLines(join(config.paths.runs, ledger.nightId, "run.log"), WATCH_LOG_LINES));
    lines.forEach((line, index) => {
      const indent = line.length - line.trimStart().length;
      io.out(`${tty && index === 0 ? CLEAR_SCREEN : ""}${" ".repeat(indent)}${safeLine(redact, line)}`);
    });
    const over = ledger !== undefined && (ledger.phase === "done" || ledger.stop !== undefined);
    if (!tty || over || aborted()) {
      return;
    }
    await sleepUnlessAborted(interval, options.signal);
    if (aborted()) {
      return;
    }
  }
}

async function status(stateDir: string, config: Parameters<typeof summaryLines>[1], io: Io, redact: (text: string) => string): Promise<number> {
  const pointer = join(stateDir, "current-night");
  const current = existsSync(pointer) ? readFileSync(pointer, "utf8").trim() : "";
  const ledger = current === "" ? undefined : await new LedgerStore(stateDir).load(current);
  if (ledger === undefined) {
    io.out(`no night has been started in ${stateDir}`);
    return 0;
  }
  for (const line of summaryLines(ledger, config)) {
    io.out(safeLine(redact, line));
  }
  for (const bug of ledger.backlog) {
    const entry = ledger.bugs[bug.key];
    if (entry !== undefined) {
      const pr = entry.pr === undefined ? "" : ` PR #${entry.pr.number} ${entry.pr.url}`;
      const reason = entry.reason === undefined ? "" : ` (${entry.reason})`;
      io.out(safeLine(redact, `  ${bug.key}  ${entry.state}${pr}${reason}`));
    }
  }
  return 0;
}
