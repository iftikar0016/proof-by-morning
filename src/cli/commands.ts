import { existsSync, readFileSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig } from "../config/load.js";
import { prepareFakePorts } from "../fakes/index.js";
import { redactorFor } from "../log/redact.js";
import { runNight, summaryLines } from "../night/driver.js";
import { classifyFailure, describeError } from "../night/failures.js";
import { cleanText } from "../proof/vitest-json.js";
import { LedgerStore } from "../state/ledger.js";
import { parseArgs } from "./args.js";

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

/** What a run without `--fake` would need that is not built yet (docs/SPEC.md 15.5). It is never silently replaced by a fake. */
export const NOT_BUILT: readonly string[] = [
  "the GitHub client (task 13)",
  "the SonarQube client (tasks 11 and 12)",
  "the Docker test box (task 15)",
  "the health check of the real services (task 12)",
];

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

/**
 * `pbm run` and `pbm status` (docs/SPEC.md 6.5). Returns the exit code: 0 done, 1 any other error (one line on stderr, no stack,
 * never a secret), 3 already running, 4 config or base commit changed, 5 stopped by an unrecoverable failure, 130 interrupted by
 * SIGINT or SIGTERM (`options.signal` was aborted).
 */
export async function main(argv: readonly string[], env: NodeJS.ProcessEnv, io: Io, options: { readonly signal?: AbortSignal } = {}): Promise<number> {
  const redact = redactorFor(env);
  try {
    const command = parseArgs(argv);
    const configPath = resolve(command.config);
    const loaded = loadConfig(configPath);
    if (command.name === "status") {
      return await status(loaded.config.paths.state, loaded.config, io, redact);
    }
    if (!command.fake) {
      io.err(`pbm: running without --fake is not possible yet: ${NOT_BUILT.join(", ")} are not built. Nothing was started and nothing was written; a fake run needs --fake.`);
      return 1;
    }
    const makePorts = await prepareFakePorts(loaded.config, env);
    const result = await runNight({ config: loaded.config, configHash: loaded.hash, makePorts, env }, { mode: "fake", newNight: command.newNight, ...(options.signal === undefined ? {} : { signal: options.signal }) });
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
