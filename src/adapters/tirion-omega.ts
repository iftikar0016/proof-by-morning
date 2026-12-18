// The Tirion adapter (docs/SPEC.md 5.6): Tirion headless, supervised by Omega's SubagentSupervisor and
// started through pbm-guard so it cannot outlive this process.
import { constants, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { cp } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
} from "@future-agi/omega-core";
import type { SubagentSessionRecord, TraceSink } from "@future-agi/omega-core";
import type { PbmConfig } from "../config/schema.js";
import { DependencyCopyError } from "../ports/tirion.js";
import type { TirionPort, TirionRequest, TirionResult, TirionStatus } from "../ports/tirion.js";
import type { NightId } from "../types.js";

/** `bin/pbm-guard.mjs`, found the same way from `src/adapters` and from `dist/adapters`. */
export const GUARD_PATH = fileURLToPath(new URL("../../bin/pbm-guard.mjs", import.meta.url));

/** Waits between tries after exit 75 (SPEC 9.3): 30 s, 60 s, 120 s, then every 5 minutes. */
const OUTAGE_DELAYS_MS: readonly number[] = [30_000, 60_000, 120_000];
const OUTAGE_STEADY_DELAY_MS = 300_000;
const STDERR_TAIL_BYTES = 4096;
const ANSWER_MAX_CHARS = 200_000;
/** Omega's own limit is only the backstop: Tirion's `--timeout` fires first. */
const DEFAULT_BACKSTOP_MS = 30_000;

export function outageDelayMs(retryIndex: number): number {
  return OUTAGE_DELAYS_MS[retryIndex] ?? OUTAGE_STEADY_DELAY_MS;
}

// ---- environment (SPEC 12.2) ----

export interface TirionEnvExtra {
  /** Value of `PBM_GUARD_PIDFILE`. */
  readonly guardPidfile?: string;
  /**
   * Value of `PBM_GUARD_PARENT_PID`: the pid of this process. The guard compares it with its own parent
   * before it starts anything, so a parent that dies in the first milliseconds is noticed. Both guard
   * variables are for the guard only: it removes them before it starts Tirion.
   */
  readonly guardParentPid?: number;
  /** What a relative `tirion.home` is resolved against. Default: the current directory. */
  readonly baseDir?: string;
}

/** Directory Tirion keeps its settings, auth and state in (`TIRION_HOME`). */
export function tirionHome(config: Pick<PbmConfig, "tirion">, baseDir: string = process.cwd()): string {
  return resolve(baseDir, config.tirion.home);
}

const SYSTEM_PATH = ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/** `node` and `npx` of the Node that runs this process, then the system folders: never the user's own PATH. */
export function tirionPath(nodeExecutable: string = process.execPath): string {
  const folder = dirname(nodeExecutable);
  return [folder, ...SYSTEM_PATH.filter((entry) => entry !== folder)].join(":");
}

function formatUsd(usd: number): string {
  return String(Math.round(usd * 10_000) / 10_000);
}

/**
 * The environment Tirion runs with: an allowlist built from scratch, never a filtered copy of the
 * whole environment. Anything not named here (`GITHUB_TOKEN`, `SONAR_TOKEN`, `ANTHROPIC_API_KEY`,
 * `ANTHROPIC_BASE_URL`, ...) does not reach Tirion. `ANTHROPIC_BASE_URL` matters: Tirion 0.5.0.983
 * uses it when set, and the request can then fail with 404 (SPEC 3.11).
 *
 * `HOME` is `<TIRION_HOME>/home`, so `$HOME` leads to neither `~/.ssh` nor `~/.config/gh`.
 */
export function tirionEnv(
  processEnv: NodeJS.ProcessEnv,
  config: Pick<PbmConfig, "tirion">,
  remainingUsd: number,
  extra: TirionEnvExtra = {},
): Record<string, string> {
  if (!Number.isFinite(remainingUsd) || remainingUsd <= 0) {
    // A cap of 0 might mean "no cap" to Tirion, so never send one: the caller checks the night cap first.
    throw new RangeError("tirionEnv needs a positive remainingUsd");
  }
  const home = tirionHome(config, extra.baseDir);
  const env: Record<string, string> = {};
  const providerKey = processEnv.PBM_TIRION_PROVIDER_KEY;
  if (providerKey !== undefined && providerKey !== "") {
    env.PBM_TIRION_PROVIDER_KEY = providerKey;
  }
  env.TIRION_HOME = home;
  env.HOME = join(home, "home");
  env.TIRION_SESSION_COST_CAP_USD = formatUsd(Math.min(config.tirion.maxUsdPerCall, remainingUsd));
  env.TIRION_DISABLE_TELEMETRY = "1";
  env.TIRION_DISABLE_UPDATE_CHECK = "1";
  env.TIRION_DISABLE_SELF_UPDATE = "1";
  env.PATH = tirionPath();
  env.TERM = "dumb";
  env.NO_COLOR = "1";
  if (extra.guardPidfile !== undefined) {
    env.PBM_GUARD_PIDFILE = extra.guardPidfile;
  }
  if (extra.guardParentPid !== undefined) {
    env.PBM_GUARD_PARENT_PID = String(extra.guardParentPid);
  }
  return env;
}

// ---- argv (SPEC 5.6) ----

export interface TirionArgsInput {
  readonly guardPath: string;
  /** `config.tirion.command`. */
  readonly command: string;
  readonly worktree: string;
  readonly resultFile: string;
  readonly answerFile: string;
  readonly timeoutMs: number;
  readonly maxModelRequests: number;
  readonly sessionId: string;
  readonly sessionStorageDir: string;
  /**
   * Hosts Tirion's commands may reach. Headless network access needs the host named in the command
   * and in `--allow-network=<host>` (SPEC 3.11); none by default.
   */
  readonly allowNetwork?: readonly string[];
  /** `config.tirion.denyTools`: each is passed as `--deny-tool` (deny wins over any allow). */
  readonly denyTools?: readonly string[];
}

const HOST_PATTERN = /^[A-Za-z0-9*]([A-Za-z0-9.*-]*[A-Za-z0-9])?$/;

/** The arguments of the `node` process: the guard, then Tirion. The prompt is not here: it goes on stdin. */
export function tirionArgs(input: TirionArgsInput): string[] {
  const allowNetwork = input.allowNetwork ?? [];
  for (const host of allowNetwork) {
    if (!HOST_PATTERN.test(host)) {
      throw new RangeError(`not a host name: ${JSON.stringify(host)}`);
    }
  }
  return [
    input.guardPath,
    input.command,
    "--prompt",
    "-",
    "--cd",
    input.worktree,
    "--mode",
    "build",
    "--in-process",
    "--access",
    "workspace",
    "--shell-sandbox",
    "required",
    "--prompt-permission-mode",
    "fail-on-ask",
    ...(allowNetwork.length > 0 ? [`--allow-network=${allowNetwork.join(",")}`] : []),
    ...(input.denyTools ?? []).flatMap((pattern) => ["--deny-tool", pattern]),
    "--format",
    "result-json",
    "--result-file",
    input.resultFile,
    "--output-last-message",
    input.answerFile,
    "--timeout",
    String(Math.max(1, Math.floor(input.timeoutMs / 1000))),
    "--max-model-requests",
    String(input.maxModelRequests),
    "--session-id",
    input.sessionId,
    "--session-storage-dir",
    input.sessionStorageDir,
  ];
}

export function tirionSessionId(
  nightId: NightId,
  req: Pick<TirionRequest, "bugKey" | "role" | "attempt">,
  tryNo: number,
): string {
  return `pbm-${nightId}-${req.bugKey}-${req.role}-a${req.attempt}-t${tryNo}`;
}

// ---- status and result file ----

/** SPEC 5.6: Omega's own verdicts first, then Tirion's exit code (3.11). */
export function mapTirionStatus(sessionStatus: string, exitCode: number, outcome?: string): TirionStatus {
  if (sessionStatus === "timed_out") {
    return "timed_out";
  }
  if (sessionStatus === "cancelled") {
    return "cancelled";
  }
  // A run whose last check fails ends with exit 1 and outcome `incomplete`: it ended normally (SPEC 3.11).
  if (exitCode === 1 && outcome === "incomplete") {
    return "ok";
  }
  switch (exitCode) {
    case 0:
      return "ok";
    case 75:
      return "retryable";
    case 143:
      return "timed_out";
    case 130:
      return "cancelled";
    default:
      return "failed";
  }
}

export interface ParsedTirionResult {
  readonly outcome?: string;
  readonly exitClassification?: string;
  /** `usage.session.estimated_usd_micros` converted to dollars; undefined when null or missing. */
  readonly costUsd?: number;
  readonly error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads a `--result-file` (schema_version 1). Unknown fields are ignored. `undefined` if it is not a result. */
export function parseTirionResult(text: string): ParsedTirionResult | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(json) || json.schema_version !== 1) {
    return undefined;
  }
  const outcome = isRecord(json.outcome) && typeof json.outcome.status === "string" ? json.outcome.status : undefined;
  const session = isRecord(json.usage) && isRecord(json.usage.session) ? json.usage.session : undefined;
  const micros = session?.estimated_usd_micros;
  return {
    ...(outcome !== undefined ? { outcome } : {}),
    ...(typeof json.exit_classification === "string" ? { exitClassification: json.exit_classification } : {}),
    // null is a real answer ("not measured"); so is anything that is not a plain number.
    ...(typeof micros === "number" && Number.isFinite(micros) && micros >= 0 ? { costUsd: micros / 1_000_000 } : {}),
    ...(typeof json.error === "string" ? { error: json.error } : {}),
  };
}

function readText(path: string, maxChars: number): string | undefined {
  try {
    return readFileSync(path, "utf8").slice(0, maxChars);
  } catch {
    return undefined;
  }
}

function tail(text: string, bytes: number): string {
  const buffer = Buffer.from(text, "utf8");
  return buffer.length <= bytes ? text : buffer.subarray(buffer.length - bytes).toString("utf8");
}

// ---- the adapter ----

export interface AdapterClock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const realClock: AdapterClock = {
  now: () => Date.now(),
  async sleep(ms, signal) {
    try {
      await delay(ms, undefined, signal === undefined ? {} : { signal });
    } catch {
      // aborted: the caller checks the signal
    }
  },
};

export interface WaitingInfo {
  readonly status: "retryable";
  /** 1 for the first wait. */
  readonly attempt: number;
  readonly delayMs: number;
  readonly waitedMs: number;
}

export interface OmegaTirionOptions {
  readonly nightId: NightId;
  /** Absolute path of `.pbm`. */
  readonly stateDir: string;
  readonly config: Pick<PbmConfig, "tirion" | "outage">;
  /** What Tirion's own environment is built from. Default: `process.env`. */
  readonly processEnv?: NodeJS.ProcessEnv;
  /** Dollars the night has left, read before every try. */
  /** Given the request, so that the reservation the caller saved for this very call is not held against it (`firstTry`). */
  readonly remainingUsd: (req: TirionRequest) => number;
  readonly guardPath?: string;
  readonly baseDir?: string;
  readonly allowNetwork?: readonly string[];
  /** Added to the allowlist as is: for proxies or, in tests, fake-tirion's own variables. Never copied from `process.env`. */
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly clock?: AdapterClock;
  /** Added to the per-call timeout for Omega's own limit. Default 30 s. */
  readonly backstopMs?: number;
  readonly onWaiting?: (info: WaitingInfo) => void;
  /** Applied to stderr and to Tirion's error text. SPEC 10.4's redaction plugs in here. */
  readonly redact?: (text: string) => string;
  readonly trace?: TraceSink;
  /**
   * The dependency folder of the target (`node_modules`). Each call gets its own copy of it inside the worktree, removed after the
   * call (SPEC 5.6). Never a link. None: nothing is copied. A function is asked at each call, for a cache that is made after the
   * adapter (the Docker box makes it at the start of the night).
   */
  readonly dependencies?: string | (() => string | undefined);
}

const DEPENDENCIES_NAME = "node_modules";

export function nightDir(stateDir: string, nightId: NightId): string {
  return join(stateDir, "nights", nightId);
}

export function guardsDir(stateDir: string, nightId: NightId): string {
  return join(nightDir(stateDir, nightId), "guards");
}

interface Attempt {
  readonly status: TirionStatus;
  readonly exitCode: number;
  readonly sessionId: string;
  readonly finalText: string;
  readonly outcome?: string;
  readonly costUsd?: number;
  readonly reason?: string;
  readonly stderrTail: string;
}

export class OmegaTirionAdapter implements TirionPort {
  readonly supervisor: SubagentSupervisor;
  readonly #options: OmegaTirionOptions;
  readonly #clock: AdapterClock;

  constructor(options: OmegaTirionOptions) {
    this.#options = options;
    this.#clock = options.clock ?? realClock;
    this.supervisor = new SubagentSupervisor({
      // Stable: lets sweepStaleSessions find the sessions of a dead run (SPEC 3.6).
      supervisorId: `pbm-${options.nightId}`,
      store: new FileSubagentSessionStore(join(nightDir(options.stateDir, options.nightId), "subagent-sessions.json")),
    });
  }

  /** Releases the supervisor id; Omega allows one live supervisor per id in a process. */
  dispose(): void {
    this.supervisor.dispose();
  }

  #dependencies(): string | undefined {
    const wanted = this.#options.dependencies;
    return typeof wanted === "function" ? wanted() : wanted;
  }

  /** Removes the copy of the dependency folder from a worktree: before any diff, and after a crash. */
  release(worktree: string): void {
    if (this.#dependencies() === undefined) {
      return;
    }
    const target = join(worktree, DEPENDENCIES_NAME);
    try {
      lstatSync(target);
    } catch {
      return;
    }
    // A link is removed as a link: rmSync never follows it.
    rmSync(target, { recursive: true, force: true });
  }

  async #copyDependencies(worktree: string): Promise<void> {
    const source = this.#dependencies();
    if (source === undefined) {
      return;
    }
    this.release(worktree);
    try {
      // verbatimSymlinks keeps the relative links of `.bin` pointing inside the copy.
      await cp(source, join(worktree, DEPENDENCIES_NAME), { recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true });
    } catch (error) {
      this.release(worktree);
      throw new DependencyCopyError(`could not copy the dependency folder ${source} into the worktree: ${error instanceof Error ? error.message.split("\n")[0] : "unknown error"}`, { cause: error });
    }
  }

  /** Marks sessions a dead run left as `running` as failed. It does not kill anything: see `killOrphans`. */
  sweepStaleSessions(reason = "orchestrator restarted"): Promise<readonly SubagentSessionRecord[]> {
    return this.supervisor.sweepStaleSessions(reason);
  }

  adopt(req: TirionRequest, firstTry: number): TirionResult | undefined {
    const options = this.#options;
    const runDir = join(nightDir(options.stateDir, options.nightId), "tirion-runs");
    let found: { readonly sessionId: string; readonly answerFile: string; readonly parsed: ParsedTirionResult; readonly exitCode: unknown } | undefined;
    for (let tryNo = firstTry; tryNo < firstTry + 100; tryNo += 1) {
      const sessionId = tirionSessionId(options.nightId, req, tryNo);
      const text = readText(join(runDir, `${sessionId}.result.json`), 1_000_000);
      const parsed = text === undefined ? undefined : parseTirionResult(text);
      if (text === undefined || parsed === undefined) {
        break;
      }
      found = { sessionId, answerFile: join(runDir, `${sessionId}.answer.txt`), parsed, exitCode: (JSON.parse(text) as { exit_code?: unknown }).exit_code };
    }
    const parsed = found?.parsed;
    if (found === undefined || parsed === undefined || !(found.exitCode === 0 || (found.exitCode === 1 && parsed.outcome === "incomplete")) || parsed.outcome === undefined || parsed.outcome === "failed" || parsed.exitClassification === "failure") {
      return undefined;
    }
    return {
      status: "ok",
      exitCode: found.exitCode === 1 ? 1 : 0,
      finalText: { text: readText(found.answerFile, ANSWER_MAX_CHARS) ?? "", untrusted: true },
      outcome: parsed.outcome,
      sessionId: found.sessionId,
      ...(parsed.costUsd === undefined ? {} : { costUsd: parsed.costUsd }),
      unmeasuredTries: parsed.costUsd === undefined ? 1 : 0,
      tries: 1,
      durationMs: 0,
      waitedMs: 0,
      stderrTail: "",
    };
  }

  async run(req: TirionRequest, signal?: AbortSignal): Promise<TirionResult> {
    const options = this.#options;
    const redact = options.redact ?? ((text: string) => text);
    const startedAt = this.#clock.now();
    let tryNo = req.firstTry ?? 1;
    let tries = 0;
    let waitedMs = 0;
    let costUsd: number | undefined;
    let unmeasuredTries = 0;
    let firstOutageAt: number | undefined;

    for (;;) {
      const attempt = await this.#once(req, tryNo, signal);
      tries += 1;
      if (attempt.costUsd === undefined) {
        unmeasuredTries += 1;
      } else {
        costUsd = (costUsd ?? 0) + attempt.costUsd;
      }
      const finish = (last: Attempt, reason?: string): TirionResult => {
        const why = reason ?? last.reason;
        return {
          status: last.status,
          exitCode: last.exitCode,
          finalText: { text: last.finalText, untrusted: true },
          ...(last.outcome !== undefined ? { outcome: last.outcome } : {}),
          sessionId: last.sessionId,
          ...(costUsd !== undefined ? { costUsd } : {}),
          unmeasuredTries,
          tries,
          ...(why !== undefined ? { reason: redact(why) } : {}),
          durationMs: this.#clock.now() - startedAt,
          waitedMs,
          stderrTail: redact(last.stderrTail),
        };
      };

      if (attempt.status !== "retryable") {
        return finish(attempt);
      }
      // Exit 75: the provider was unreachable after Tirion's own retries; the same command is safe to run again.
      const now = this.#clock.now();
      firstOutageAt ??= now;
      const wait = outageDelayMs(tries - 1);
      if (now - firstOutageAt + wait > options.config.outage.budgetMinutes * 60_000) {
        return finish(attempt, "provider unreachable: the outage budget is used up");
      }
      if (req.deadlineAt !== undefined && now + wait > req.deadlineAt) {
        return finish(attempt, "provider unreachable: the night deadline is too close to wait again");
      }
      options.onWaiting?.({ status: "retryable", attempt: tries, delayMs: wait, waitedMs });
      await this.#clock.sleep(wait, signal);
      waitedMs += wait;
      if (signal?.aborted === true) {
        return finish({ ...attempt, status: "cancelled", reason: "cancelled while waiting for the provider" });
      }
      tryNo += 1;
    }
  }

  async #once(req: TirionRequest, tryNo: number, signal: AbortSignal | undefined): Promise<Attempt> {
    const options = this.#options;
    const { config } = options;
    const sessionId = tirionSessionId(options.nightId, req, tryNo);
    const runDir = join(nightDir(options.stateDir, options.nightId), "tirion-runs");
    const resultFile = join(runDir, `${sessionId}.result.json`);
    const answerFile = join(runDir, `${sessionId}.answer.txt`);
    const pidfile = join(guardsDir(options.stateDir, options.nightId), `${sessionId}.json`);
    mkdirSync(runDir, { recursive: true });
    mkdirSync(guardsDir(options.stateDir, options.nightId), { recursive: true });
    rmSync(resultFile, { force: true });
    rmSync(answerFile, { force: true });

    const baseEnvInput = { guardPidfile: pidfile, guardParentPid: process.pid, ...(options.baseDir !== undefined ? { baseDir: options.baseDir } : {}) };
    const env = {
      ...tirionEnv(options.processEnv ?? process.env, config, options.remainingUsd(req), baseEnvInput),
      ...options.extraEnv,
    };
    mkdirSync(env.HOME ?? "", { recursive: true });

    const profile = createShellSubagentProfile({
      id: `tirion-${req.role}`,
      name: `Tirion ${req.role}`,
      command: process.execPath,
      args: tirionArgs({
        guardPath: options.guardPath ?? GUARD_PATH,
        command: config.tirion.command,
        worktree: req.worktree,
        resultFile,
        answerFile,
        timeoutMs: req.timeoutMs,
        maxModelRequests: config.tirion.maxModelRequestsPerTurn,
        sessionId,
        sessionStorageDir: join(nightDir(options.stateDir, options.nightId), "tirion-sessions"),
        ...(options.allowNetwork !== undefined ? { allowNetwork: options.allowNetwork } : {}),
        ...(config.tirion.denyTools !== undefined ? { denyTools: config.tirion.denyTools } : {}),
      }),
      env,
      timeoutMs: req.timeoutMs + (options.backstopMs ?? DEFAULT_BACKSTOP_MS),
    });
    const sandbox = new LocalSandbox({ mode: "local", root: req.worktree, inheritEnv: false });
    let record: SubagentSessionRecord;
    try {
      await this.#copyDependencies(req.worktree);
      const started = await this.supervisor.start({
        task: req.prompt,
        profile,
        sandbox,
        ...(signal !== undefined ? { signal } : {}),
        ...(options.trace !== undefined ? { trace: options.trace } : {}),
        parent: { workflowNodeId: req.role },
      });
      record = await this.supervisor.wait(started.id);
    } finally {
      await sandbox.dispose();
      this.release(req.worktree);
    }

    const run = record.result;
    if (run === undefined) {
      return {
        status: mapTirionStatus(record.status, 1),
        exitCode: 1,
        sessionId,
        finalText: "",
        reason: record.message ?? record.error ?? "the session produced no result",
        stderrTail: "",
      };
    }
    const resultText = readText(resultFile, 1_000_000);
    const parsed = resultText === undefined ? undefined : parseTirionResult(resultText);
    const status = mapTirionStatus(record.status, run.exitCode, parsed?.outcome);
    const finalText = readText(answerFile, ANSWER_MAX_CHARS) ?? "";
    const base = {
      exitCode: run.exitCode,
      sessionId,
      finalText,
      ...(parsed?.outcome !== undefined ? { outcome: parsed.outcome } : {}),
      ...(parsed?.costUsd !== undefined ? { costUsd: parsed.costUsd } : {}),
      stderrTail: tail(run.stderr, STDERR_TAIL_BYTES),
    };
    if (status === "ok") {
      if (parsed === undefined) {
        return { ...base, status: "failed", reason: "unparseable tirion result" };
      }
      if (parsed.exitClassification === "failure" || parsed.outcome === "failed") {
        return { ...base, status: "failed", reason: parsed.error ?? "tirion reported a failed outcome" };
      }
      return { ...base, status };
    }
    const reason = parsed?.error ?? (status === "failed" && parsed === undefined ? "unparseable tirion result" : undefined);
    return { ...base, status, ...(reason !== undefined ? { reason } : {}) };
  }
}
