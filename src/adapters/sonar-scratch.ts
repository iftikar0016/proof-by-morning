// P5 of the proof (SPEC 7.3): SonarQube on a scratch project, analysed on its main branch only. The worktree is written by a fix
// that a stranger can influence, so nothing in it decides what is analysed or where the token goes: every setting that matters
// is on the command line, the project's own properties file is replaced by an empty one, and the token reaches Docker only
// through the environment of the one child that needs it.
import { spawn } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { SonarCheck } from "../ports/sonar.js";
import { SonarSetupError, SonarUnavailableError } from "../ports/sonar.js";
import { SourceAuthError, SourceConfigError, SourceUnavailableError } from "../ports/source-errors.js";
import { atomicWriteJson, readJsonIfExists } from "../state/atomic.js";
import { dockerEnv, resolveDocker } from "../util/docker.js";
import { copyWorktree, sweepCopies } from "./private-copy.js";
import type { PrivateCopy } from "./private-copy.js";
import { getJson } from "./http-json.js";
import type { JsonQuery, JsonSource } from "./http-json.js";

export const SCANNER_IMAGE = "sonarsource/sonar-scanner-cli:12.5.0.4351_8.5.0";
const DEFAULT_HOST = "https://sonarcloud.io";
const POLL_MS = 2_000;
const TASK_LIMIT_MS = 5 * 60_000;
const SCANNER_LIMIT_MS = 10 * 60_000;
const PAGE_SIZE = 500;
const MAX_RESULTS = 10_000;
const FILES_PER_QUERY = 50;
const MAX_ENTRY_CHARS = 300;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set([".git", "node_modules", "dist", "coverage"]);
const NOSONAR = "NOSONAR";

export interface SonarScratchOptions {
  /** The scratch project's key, normally `scratchKey(<projectKey>)`. */
  readonly projectKey: string;
  readonly organization?: string;
  readonly token: string;
  readonly nightId: string;
  /** `<stateDir>/nights/<nightId>/sonar-baseline.json` is kept here. */
  readonly stateDir: string;
  /** Where the folders for one analysis's output are made. Default: the system's temporary folder. */
  readonly workDir?: string;
  /** For tests only: never read from the config or the environment. */
  readonly hostUrl?: string;
  readonly dockerProgram?: string;
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly scannerTimeoutMs?: number;
  /** The abort signal of the night. */
  readonly signal?: AbortSignal;
}

export function scratchKey(projectKey: string): string {
  return `${projectKey}-pbm-scratch`;
}

export interface ScannerArgsInput {
  readonly name: string;
  readonly worktree: string;
  readonly out: string;
  /** The scanner's cache, kept between analyses. */
  readonly cache: string;
  readonly projectKey: string;
  readonly organization?: string | undefined;
}

/** What follows the program name in `docker run`. The token and the host are given by name only: their values are in the environment. */
export function scannerArgs(input: ScannerArgsInput): string[] {
  return [
    "run",
    "--rm",
    "--platform",
    "linux/amd64",
    "--name",
    input.name,
    "-e",
    "SONAR_TOKEN",
    "-e",
    "SONAR_HOST_URL",
    "-v",
    `${input.worktree}:/usr/src:ro`,
    "-v",
    `${input.out}:/out`,
    "-v",
    `${input.cache}:/opt/sonar-scanner/.sonar/cache`,
    SCANNER_IMAGE,
    `-Dsonar.projectKey=${input.projectKey}`,
    ...(input.organization === undefined ? [] : [`-Dsonar.organization=${input.organization}`]),
    "-Dsonar.projectBaseDir=/usr/src",
    "-Dsonar.working.directory=/out/work",
    "-Dsonar.scanner.metadataFilePath=/out/report-task.txt",
    "-Dsonar.scm.disabled=true",
    "-Dsonar.sources=.",
    "-Dsonar.exclusions=**/node_modules/**,**/dist/**,**/coverage/**,**/.git/**",
    "-Dproject.settings=/out/empty.properties",
  ];
}

interface BaselineIssue {
  readonly rule: string;
  readonly file: string;
  readonly message: string;
  readonly text: string;
}

const baselineSchema = z.object({
  version: z.literal(1),
  baseSha: z.string(),
  projectKey: z.string(),
  issues: z.array(z.object({ rule: z.string(), file: z.string(), message: z.string(), text: z.string() })),
  nosonar: z.record(z.string(), z.number().int().nonnegative()),
});
type Baseline = z.infer<typeof baselineSchema>;

const issueSchema = z.object({
  rule: z.string(),
  message: z.string(),
  component: z.string(),
  line: z.number().int().positive().optional(),
});
const pageSchema = z.object({ paging: z.object({ total: z.number().int().nonnegative() }), issues: z.array(z.unknown()) });
const taskSchema = z.object({ task: z.object({ status: z.string() }) });

interface Found {
  readonly rule: string;
  readonly file: string;
  readonly line: number | undefined;
  readonly message: string;
}

export class SonarScratch {
  readonly #options: SonarScratchOptions;
  readonly #source: JsonSource;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  #tail: Promise<unknown> = Promise.resolve();
  #count = 0;
  #swept = false;
  #baseline: Baseline | undefined;

  constructor(options: SonarScratchOptions) {
    if (!isPlainName(options.nightId)) {
      throw new RangeError("the night id is not usable in a container name");
    }
    this.#options = options;
    this.#sleep = options.sleep ?? ((ms) => delay(ms, undefined, options.signal === undefined ? {} : { signal: options.signal }));
    this.#now = options.now ?? Date.now;
    this.#source = {
      service: "SonarQube",
      baseUrl: options.hostUrl ?? DEFAULT_HOST,
      token: options.token,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    };
  }

  /** Analyses a clean worktree at `baseSha` once per night; a file for the same sha and project is used as it is. */
  prepareBaseline(worktree: string, baseSha: string): Promise<{ readonly issues: number }> {
    return this.#exclusive(async () => {
      const file = this.#baselineFile();
      const kept = this.#baseline ?? (await this.#load(file));
      if (kept !== undefined && kept.baseSha === baseSha && kept.projectKey === this.#options.projectKey) {
        this.#baseline = kept;
        return { issues: kept.issues.length };
      }
      this.#baseline = undefined;
      await this.#analyse(worktree);
      const lines = new LineReader(worktree);
      const issues: BaselineIssue[] = [];
      for (const found of await this.#search(this.#options.projectKey)) {
        issues.push({ rule: found.rule, file: found.file, message: found.message, text: await lines.text(found.file, found.line) });
      }
      const baseline: Baseline = { version: 1, baseSha, projectKey: this.#options.projectKey, issues, nosonar: await countAll(worktree) };
      await atomicWriteJson(file, baseline);
      this.#baseline = baseline;
      return { issues: issues.length };
    });
  }

  checkChange(worktree: string, changedFiles: readonly string[]): Promise<SonarCheck> {
    return this.#exclusive(async () => {
      const baseline = this.#baseline;
      if (baseline === undefined) {
        throw new SonarUnavailableError("no baseline was made for this night");
      }
      const entries: string[] = [];
      const files: string[] = [];
      for (const file of new Set(changedFiles)) {
        if (usableFile(file) && isSkipped(file)) {
          entries.push(cut(`not analysed: ${file}`));
        } else if (usableFile(file)) {
          files.push(file);
        } else {
          entries.push(cut(`file name cannot be checked: ${printable(file)}`));
        }
      }
      if (files.length === 0) {
        return result(entries);
      }
      await this.#analyse(worktree);
      const lines = new LineReader(worktree);
      const known = new Map<string, number>();
      for (const issue of baseline.issues) {
        const key = JSON.stringify([issue.rule, issue.file, issue.message, issue.text]);
        known.set(key, (known.get(key) ?? 0) + 1);
      }
      for (const found of await this.#changedIssues(files)) {
        const key = JSON.stringify([found.rule, found.file, found.message, await lines.text(found.file, found.line)]);
        const left = known.get(key) ?? 0;
        if (left > 0) {
          known.set(key, left - 1);
        } else {
          entries.push(cut(`${found.rule} ${found.file}:${found.line ?? 0} ${printable(found.message)}`));
        }
      }
      for (const file of files) {
        if ((await lines.nosonar(file)) > (baseline.nosonar[file] ?? 0)) {
          entries.push(cut(`${NOSONAR} added in ${file}`));
        }
      }
      return result(entries);
    });
  }

  /** Two calls in one process never overlap. */
  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(work, work);
    this.#tail = next.catch(() => undefined);
    return next;
  }

  #baselineFile(): string {
    return join(this.#options.stateDir, "nights", this.#options.nightId, "sonar-baseline.json");
  }

  async #load(file: string): Promise<Baseline | undefined> {
    try {
      return await readJsonIfExists(file, (raw) => baselineSchema.parse(raw));
    } catch {
      return undefined;
    }
  }

  /** A service that cannot be asked is `SonarUnavailableError`; a refused token or a missing project is `SonarSetupError`. */
  async #get(path: string, query: JsonQuery): Promise<unknown> {
    const key = this.#options.projectKey;
    try {
      return await getJson(this.#source, path, query);
    } catch (error) {
      if (error instanceof SourceAuthError) {
        throw new SonarSetupError(
          `SonarQube refused the token for the scratch project "${key}": give the token (SONAR_TOKEN) the right to analyse and browse that project`,
          { cause: error },
        );
      }
      if (error instanceof SourceConfigError) {
        throw new SonarSetupError(
          `SonarQube has no scratch project "${key}" that the token can see: create a project with exactly that key (Projects, Create project, manually) and give the token access to it`,
          { cause: error },
        );
      }
      if (error instanceof SourceUnavailableError) {
        throw new SonarUnavailableError(error.message, { cause: error });
      }
      throw error;
    }
  }

  #aborted(): void {
    if (this.#options.signal?.aborted === true) {
      throw new SonarUnavailableError("the night was stopped");
    }
  }

  /** One analysis, from the scanner to the end of the compute task. */
  async #analyse(worktree: string): Promise<void> {
    this.#aborted();
    const o = this.#options;
    if (worktree === "" || !worktree.startsWith("/") || worktree.includes(":") || worktree.includes("\n")) {
      throw new SonarUnavailableError("the worktree path cannot be given to the scanner");
    }
    // A missing project is a 404 here, which the scanner would only report as a failure.
    const shown = await this.#get("/api/components/show", { component: o.projectKey, ...organization(o) });
    if (typeof shown !== "object" || shown === null) {
      throw new SonarUnavailableError("the project check answered with something unexpected");
    }
    let program: string;
    try {
      program = o.dockerProgram ?? resolveDocker();
    } catch {
      throw new SonarUnavailableError("Docker is not installed");
    }
    this.#count += 1;
    const name = `pbm-${o.nightId}-sonar-${this.#count}`;
    const cache = join(o.stateDir, "sonar-cache");
    await mkdir(cache, { recursive: true, mode: 0o700 });
    await chmod(cache, 0o700);
    const out = await mkdtemp(join(o.workDir ?? tmpdir(), "pbm-sonar-"));
    let copy: PrivateCopy | undefined;
    try {
      // The scanner reads a copy made now, at a path no container has seen, never the worktree's own folder.
      const copies = join(o.stateDir, "nights", o.nightId, "sonar-copy");
      try {
        if (!this.#swept) {
          this.#swept = true;
          sweepCopies(copies, o.nightId);
        }
        copy = await copyWorktree(worktree, copies, o.nightId);
      } catch (error) {
        throw new SonarUnavailableError(`the private copy of the worktree cannot be made: ${error instanceof Error ? printable(error.message).slice(0, 200) : "unknown error"}`, { cause: error });
      }
      if (copy.path.includes(":") || copy.path.includes("\n")) {
        throw new SonarUnavailableError("the worktree path cannot be given to the scanner");
      }
      await writeFile(join(out, "empty.properties"), "");
      await mkdir(join(out, "work"), { recursive: true });
      await this.#run(program, name, scannerArgs({ name, worktree: copy.path, out, cache, projectKey: o.projectKey, organization: o.organization }));
      await this.#wait(await taskIdOf(join(out, "report-task.txt")));
    } finally {
      copy?.remove();
      await rm(out, { recursive: true, force: true });
    }
  }

  async #run(program: string, name: string, args: string[]): Promise<void> {
    const o = this.#options;
    await this.#quick(program, ["rm", "-f", name]);
    const env = dockerEnv();
    env["SONAR_TOKEN"] = o.token;
    env["SONAR_HOST_URL"] = o.hostUrl ?? DEFAULT_HOST;
    const outcome = await new Promise<"done" | "timeout" | "aborted" | { error: string } | { code: number | null }>((resolve) => {
      const child = spawn(program, args, { env, stdio: "ignore" });
      let settled = false;
      const finish = (value: "done" | "timeout" | "aborted" | { error: string } | { code: number | null }): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        o.signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const stop = (why: "timeout" | "aborted"): void => {
        void this.#quick(program, ["kill", name]).then(() => {
          child.kill("SIGKILL");
          finish(why);
        });
      };
      const onAbort = (): void => stop("aborted");
      const timer = setTimeout(() => stop("timeout"), o.scannerTimeoutMs ?? SCANNER_LIMIT_MS);
      o.signal?.addEventListener("abort", onAbort, { once: true });
      if (o.signal?.aborted === true) {
        onAbort();
      }
      child.once("error", (error) => finish({ error: (error as NodeJS.ErrnoException).code ?? "error" }));
      child.once("exit", (code) => finish(code === 0 ? "done" : { code }));
    });
    if (outcome === "done") {
      return;
    }
    if (outcome === "timeout") {
      throw new SonarUnavailableError("the scanner ran out of time");
    }
    if (outcome === "aborted") {
      throw new SonarUnavailableError("the night was stopped");
    }
    if ("error" in outcome) {
      throw new SonarUnavailableError(outcome.error === "ENOENT" ? "Docker is not installed" : `the scanner could not be started (${outcome.error})`);
    }
    throw new SonarUnavailableError(`the scanner exited with ${outcome.code ?? "a signal"}`);
  }

  /** A short docker command whose result does not matter (`rm -f`, `kill`). */
  #quick(program: string, args: string[]): Promise<void> {
    return new Promise((resolve) => {
      const child = spawn(program, args, { env: dockerEnv(), stdio: "ignore" });
      const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      child.once("error", done);
      child.once("exit", done);
    });
  }

  async #wait(taskId: string): Promise<void> {
    const started = this.#now();
    for (;;) {
      this.#aborted();
      const body = await this.#get("/api/ce/task", { id: taskId });
      const parsed = taskSchema.safeParse(body);
      if (!parsed.success) {
        throw new SonarUnavailableError("the compute task answered with something unexpected");
      }
      const status = parsed.data.task.status;
      if (status === "SUCCESS") {
        return;
      }
      if (status === "FAILED" || status === "CANCELED") {
        throw new SonarUnavailableError(`the compute task ${status === "FAILED" ? "failed" : "was canceled"}`);
      }
      if (this.#now() - started >= TASK_LIMIT_MS) {
        throw new SonarUnavailableError("the compute task did not finish in 5 minutes");
      }
      try {
        await this.#sleep(POLL_MS);
      } catch (error) {
        this.#aborted();
        throw error;
      }
    }
  }

  async #changedIssues(files: readonly string[]): Promise<Found[]> {
    const all: Found[] = [];
    for (let i = 0; i < files.length; i += FILES_PER_QUERY) {
      const keys = files.slice(i, i + FILES_PER_QUERY).map((file) => `${this.#options.projectKey}:${file}`);
      all.push(...(await this.#search(keys.join(","))));
    }
    return all.sort((a, b) => compare(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0) || compare(a.rule, b.rule) || compare(a.message, b.message));
  }

  /** Every open issue of the components, every type and severity, to the last page. */
  async #search(componentKeys: string): Promise<Found[]> {
    const found: Found[] = [];
    for (let page = 1; ; page += 1) {
      const body = await this.#get("/api/issues/search", {
        componentKeys,
        issueStatuses: "OPEN,CONFIRMED",
        ps: PAGE_SIZE,
        p: page,
        ...organization(this.#options),
      });
      const parsed = pageSchema.safeParse(body);
      if (!parsed.success) {
        throw new SonarUnavailableError("the issue search answered with something unexpected");
      }
      if (parsed.data.paging.total > MAX_RESULTS) {
        throw new SonarUnavailableError("the issue search has more results than can be read");
      }
      for (const raw of parsed.data.issues) {
        const issue = issueSchema.safeParse(raw);
        if (!issue.success) {
          throw new SonarUnavailableError("the issue search answered with an issue of an unexpected shape");
        }
        const file = this.#fileOf(issue.data.component);
        if (file !== undefined) {
          found.push({ rule: issue.data.rule, file, line: issue.data.line, message: issue.data.message });
        }
      }
      if (parsed.data.issues.length < PAGE_SIZE || page * PAGE_SIZE >= parsed.data.paging.total) {
        return found;
      }
    }
  }

  #fileOf(component: string): string | undefined {
    const prefix = `${this.#options.projectKey}:`;
    if (!component.startsWith(prefix)) {
      return undefined;
    }
    const file = component.slice(prefix.length);
    return usableFile(file) ? file : undefined;
  }
}

function result(entries: readonly string[]): SonarCheck {
  return { clean: entries.length === 0, newIssues: entries, source: "scratch-project" };
}

function organization(o: SonarScratchOptions): Record<string, string> {
  return o.organization === undefined ? {} : { organization: o.organization };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A file below a folder the analysis leaves out, at any depth. */
function isSkipped(file: string): boolean {
  return file
    .split("/")
    .slice(0, -1)
    .some((part) => SKIPPED_DIRECTORIES.has(part));
}

function isPlainName(text: string): boolean {
  if (text === "" || text.length > 64) {
    return false;
  }
  for (const char of text) {
    const ok = (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || (char >= "0" && char <= "9") || char === "-" || char === "_" || char === ".";
    if (!ok) {
      return false;
    }
  }
  return true;
}

/** A relative path of the worktree that can sit in a comma-separated list of component keys. */
function usableFile(file: string): boolean {
  if (file === "" || file.length > 500 || file.startsWith("/") || file.startsWith("-") || file.includes("\\")) {
    return false;
  }
  for (const char of file) {
    if (char < " " || char === "," || char === ":" || char === "\u007f") {
      return false;
    }
  }
  return !file.split("/").some((part) => part === ".." || part === "." || part === "");
}

function printable(text: string): string {
  let out = "";
  for (const char of text) {
    out += char < " " || char === "\u007f" ? " " : char;
  }
  return out.trim();
}

function cut(text: string): string {
  return text.length > MAX_ENTRY_CHARS ? text.slice(0, MAX_ENTRY_CHARS) : text;
}

/** `ceTaskId` of the scanner's report file, checked before it goes into a URL. */
async function taskIdOf(file: string): Promise<string> {
  let text: string;
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 64 * 1024) {
      throw new Error("not usable");
    }
    text = await readFile(file, "utf8");
  } catch {
    throw new SonarUnavailableError("the scanner left no report of its task");
  }
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0 && line.slice(0, at) === "ceTaskId") {
      const id = line.slice(at + 1).trim();
      if (isTaskId(id)) {
        return id;
      }
      break;
    }
  }
  throw new SonarUnavailableError("the scanner's report has no usable task id");
}

function isTaskId(id: string): boolean {
  if (id === "" || id.length > 64) {
    return false;
  }
  for (const char of id) {
    const ok = (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || (char >= "0" && char <= "9") || char === "-" || char === "_";
    if (!ok) {
      return false;
    }
  }
  return true;
}

function countNosonar(text: string): number {
  let count = 0;
  let at = text.indexOf(NOSONAR);
  while (at !== -1) {
    count += 1;
    at = text.indexOf(NOSONAR, at + NOSONAR.length);
  }
  return count;
}

/** `NOSONAR` per file over the whole worktree. Symbolic links are not followed; big files and binary ones are left out. */
async function countAll(root: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) {
          await walk(join(dir, entry.name), rel);
        }
      } else if (entry.isFile()) {
        const stat = await lstat(join(dir, entry.name));
        if (stat.size <= MAX_FILE_BYTES) {
          const text = await readFile(join(dir, entry.name), "utf8");
          const count = text.includes("\0") ? 0 : countNosonar(text);
          if (count > 0) {
            counts[rel] = count;
          }
        }
      }
    }
  };
  await walk(root, "");
  return counts;
}

/** Reads files of the analysed worktree, never one that leads out of it. */
class LineReader {
  readonly #root: string;
  readonly #cache = new Map<string, string | undefined>();

  constructor(root: string) {
    this.#root = root;
  }

  async #read(file: string): Promise<string | undefined> {
    if (this.#cache.has(file)) {
      return this.#cache.get(file);
    }
    let text: string | undefined;
    try {
      const root = await realpath(this.#root);
      const full = join(root, file);
      const stat = await lstat(full);
      const real = await realpath(full);
      if (stat.isFile() && !stat.isSymbolicLink() && real.startsWith(root + sep) && stat.size <= MAX_FILE_BYTES) {
        text = await readFile(real, "utf8");
      }
    } catch {
      text = undefined;
    }
    this.#cache.set(file, text);
    return text;
  }

  /** The trimmed text of a line; empty when the issue has no line or the file is not readable. */
  async text(file: string, line: number | undefined): Promise<string> {
    const text = await this.#read(file);
    if (text === undefined || line === undefined) {
      return "";
    }
    return (text.split("\n")[line - 1] ?? "").trim();
  }

  async nosonar(file: string): Promise<number> {
    const text = await this.#read(file);
    return text === undefined ? 0 : countNosonar(text);
  }
}
