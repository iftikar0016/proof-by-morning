// The night driver (docs/SPEC.md 6.5): lock, pick the night, check the config, orphans, the events a kill left out, triage, the
// bugs, the report. `options.signal` (SIGINT, SIGTERM) is passed on to the workflows and looked at wherever a failure could be
// mistaken for a verdict or an outage: an abort is neither, it ends the run with exit 130 and `night.interrupted`.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { ProviderRegistry } from "@future-agi/omega-core";
import type { AgentWorkflowRunOutput, ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import { agentSettings } from "../agents/models.js";
import { MeteredMemoProvider } from "../agents/provider.js";
import { reporterAgent, reviewerAgent, triageAgent } from "../agents/specs.js";
import type { PbmConfig } from "../config/schema.js";
import { EventLog, logCapOnce, readEvents } from "../log/events.js";
import { redactorFor, secretValues } from "../log/redact.js";
import { stateWords, watchLine } from "../log/render.js";
import { recoveredData, recoverMissingEvents } from "../log/recover.js";
import type { TestRun } from "../ports/testbox.js";
import { buildFacts } from "../report/render.js";
import { BugLayout, stepContext } from "../roles/context.js";
import type { BugDeps } from "../roles/context.js";
import { isTerminalDecision, loadBugDisk } from "../roles/records.js";
import { ASKED_REASON } from "../roles/tirion-call.js";
import { openDrafts, withoutOpenDrafts } from "../roles/drafts.js";
import { finalizeTriage, rankCandidates } from "../roles/triage.js";
import { atomicWriteFile, atomicWriteJson, readJsonIfExists } from "../state/atomic.js";
import { acquireLock, LockHeldError } from "../state/lock.js";
import type { Lock } from "../state/lock.js";
import { SonarSetupError } from "../ports/sonar.js";
import { isTerminal, LedgerStore, setBugState } from "../state/ledger.js";
import type { BugKey, BugLedgerEntry, BugState, Ledger, NightId, TriagedBug } from "../types.js";
import { BUG_WORKFLOW_ID, BUG_WORKFLOW_VERSION, bugTools, bugWorkflow, TERMINAL_NODES } from "../workflows/bug.js";
import { eventsFile, nightRunsDir, reportFile, REPORT_WORKFLOW_ID, REPORT_WORKFLOW_VERSION, reportTools, reportWorkflow, writeReport } from "../workflows/report.js";
import type { ReportDeps } from "../workflows/report.js";
import { createRunner, runOrResume } from "../workflows/runner.js";
import { finalizeFile, readSourcesNow, TRIAGE_WORKFLOW_ID, TRIAGE_WORKFLOW_VERSION, triageDir, triageTools, triageWorkflow } from "../workflows/triage.js";
import type { FinalizeRecord } from "../workflows/triage.js";
import { nextLocalTime, nightCapReason, perBugLimits } from "./caps.js";
import { authStopLine, classifyFailure, describeError, FailureTap, MAX_BUG_FAILURES, MAX_INFRA_FAILURES, NoTerminalStepError } from "./failures.js";
import { Heartbeat } from "./heartbeat.js";
import type { HeartbeatTimer } from "./heartbeat.js";
import { NightInterrupted, signalNameOf } from "./interrupt.js";
import { recoverNightOrphans, removeNightContainers } from "./orphans.js";
import type { NightPorts, PortsFactory } from "./ports.js";
import { isPbmProcess } from "./process.js";

export interface NightDeps {
  readonly config: PbmConfig;
  readonly configHash: string;
  readonly makePorts: PortsFactory;
  /** Only to find the secret values to keep out of everything written. */
  readonly env: NodeJS.ProcessEnv;
  /** Default: `isPbmProcess`. */
  readonly isOurProcess?: (pid: number) => boolean | Promise<boolean>;
  /** Drives the heartbeat; default: a real `setInterval` of 15 s. Tests give one they tick by hand. */
  readonly heartbeatTimer?: HeartbeatTimer;
}

export interface RunOptions {
  readonly mode: "fake" | "real";
  /** Start a new night even if the current one is not finished. */
  readonly newNight: boolean;
  /** Lines a person must see before anything else: they go into `night.started` and so into the report. */
  readonly warnings?: readonly string[];
  /** Aborted by SIGINT or SIGTERM (reason: `InterruptSignal`): ends the run with exit 130, the night saved for the next run. */
  readonly signal?: AbortSignal;
}

/** Exit codes of `pbm run`: 0 done, 3 already running, 4 config or base commit changed, 5 stopped by an unrecoverable failure, 130 interrupted. */
export type NightExit = 0 | 3 | 4 | 5 | 130;

export interface NightResult {
  readonly exitCode: NightExit;
  /** What to print, one line each; never a secret. */
  readonly lines: readonly string[];
  /** Set when the run did not end well (exit code other than 0): the one line for stderr. */
  readonly error?: string;
  readonly nightId?: NightId;
}

/**
 * The night cannot go on (SPEC 9.3): it is logged, reported and ends with exit code 5. `fatal`: a refused key or a full disk,
 * which no later step can get past (the report is not tried with the model either). `closes`: nothing is left to resume.
 */
class NightStopped extends Error {
  readonly reason: string;
  readonly fatal: boolean;
  readonly closes: boolean;
  constructor(reason: string, flags: { readonly fatal?: boolean; readonly closes?: boolean } = {}) {
    super(reason);
    this.name = "NightStopped";
    this.reason = reason;
    this.fatal = flags.fatal ?? false;
    this.closes = flags.closes ?? false;
  }
}


/** How the reproduce step words a run that wrote no test (`judge` in roles/reproducer.ts). */
const NO_TEST_REASON = "the reproducer wrote no test";

const NIGHT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const nightDir = (stateDir: string, nightId: NightId): string => join(stateDir, "nights", nightId);

function two(n: number): string {
  return String(n).padStart(2, "0");
}

/** "2026-12-18", plus "-2", "-3" if that night exists already (SPEC 4.1). */
function pickNightId(config: PbmConfig, now: Date): NightId {
  const date = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
  let id = date;
  for (let n = 2; existsSync(nightDir(config.paths.state, id)) || existsSync(nightRunsDir(config, id)); n += 1) {
    id = `${date}-${n}`;
  }
  return id;
}

/** "second pass, bug 3 of 18" while it is on; "Second pass: N bugs, M newly proven." once bugs had one. */
function secondPassLines(ledger: Ledger): string[] {
  const second = ledger.secondPass;
  if (second === undefined || second.keys.length === 0) {
    return [];
  }
  if (second.endedAt === undefined) {
    const done = second.keys.filter((key) => ledger.bugs[key]?.secondPass?.endedAt !== undefined).length;
    return ledger.stop === undefined && ledger.phase === "bugs" ? [`second pass, bug ${Math.min(done + 1, second.keys.length)} of ${second.keys.length}`] : [];
  }
  const had = second.keys.filter((key) => ledger.bugs[key]?.secondPass !== undefined);
  if (had.length === 0) {
    return [];
  }
  const proven = had.filter((key) => PROVEN.includes(ledger.bugs[key]?.state ?? "queued")).length;
  return [`Second pass: ${had.length} bugs, ${proven} newly proven.`];
}

const PROVEN: readonly BugState[] = ["published", "publish_skipped_cap", "disputed", "unreviewed", "accepted"];

/** One line per fact for a night that is already there. */
export function summaryLines(ledger: Ledger, config: Pick<PbmConfig, "paths">): string[] {
  const counts = new Map<BugState, number>();
  for (const bug of ledger.backlog) {
    const state = ledger.bugs[bug.key]?.state;
    if (state !== undefined) {
      counts.set(state, (counts.get(state) ?? 0) + 1);
    }
  }
  const parts = [...counts.entries()].map(([state, n]) => `${n} ${stateWords(state)}`);
  return [
    `night ${ledger.nightId}${ledger.mode === "fake" ? " (FAKE RUN: Tirion, the model, GitHub and SonarQube were stand-ins)" : ""}: phase ${ledger.phase}`,
    `${ledger.backlog.length} bug(s)${parts.length === 0 ? "" : `: ${parts.join(", ")}`}`,
    ...secondPassLines(ledger),
    ...(ledger.watch?.nextCheckAt !== undefined && ledger.phase === "bugs" && ledger.stop === undefined ? [watchLine(ledger.watch.nextCheckAt)] : []),
    ...(ledger.stop === undefined ? [] : [`stopped: ${ledger.stop.reason}`]),
    `report: ${reportFile(config, ledger.nightId)}`,
  ];
}

/** Wraps a model provider and hands every error it throws to the tap before it is thrown on. */
class TappedProvider implements ModelProvider {
  readonly id: string;
  readonly supports: ModelProvider["supports"];
  readonly #inner: ModelProvider;
  readonly #tap: (error: unknown) => void;

  constructor(inner: ModelProvider, tap: (error: unknown) => void) {
    this.#inner = inner;
    this.#tap = tap;
    this.id = inner.id;
    this.supports = inner.supports;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    try {
      return await this.#inner.generate(request);
    } catch (error) {
      this.#tap(error);
      throw error;
    }
  }
}

function terminalStateOf(output: AgentWorkflowRunOutput): BugState | undefined {
  for (const step of [...output.steps].reverse()) {
    if (step.status === "succeeded" && (TERMINAL_NODES as readonly string[]).includes(step.nodeId)) {
      const state = (step.output as { content?: { state?: unknown } } | undefined)?.content?.state;
      return typeof state === "string" ? (state as BugState) : undefined;
    }
  }
  return undefined;
}

function failedStep(output: AgentWorkflowRunOutput): { readonly step: string; readonly error: string | undefined; readonly progress: number } {
  const failed = [...output.steps].reverse().find((step) => step.status === "failed");
  return { step: failed?.nodeId ?? "unknown", error: failed?.error, progress: output.steps.filter((step) => step.status === "succeeded").length };
}

async function readLedgerOnDisk(stateDir: string, nightId: NightId): Promise<Ledger | undefined> {
  return new LedgerStore(stateDir).load(nightId);
}

/** The state of the world for one run of `pbm run`: everything below needs it, so it lives in one object. */
class Night {
  readonly #options: RunOptions;
  readonly #env: NodeJS.ProcessEnv;
  readonly #stateDir: string;
  readonly #ledger: LedgerStore;
  readonly #ports: NightPorts;
  readonly #events: EventLog;
  readonly #nightId: NightId;
  readonly #tap = new FailureTap();
  readonly #redact: (text: string) => string;
  readonly #providers: ProviderRegistry;
  readonly #config: PbmConfig;
  #baseline: TestRun | undefined;
  /** The baseline worktree was made by this process, so it is clean at the base commit. */
  #baselineFresh = false;
  #testBoxPrepared = false;
  #sonarPrepared = false;
  #deadlineReached = false;

  constructor(deps: NightDeps, options: RunOptions, parts: { ledger: LedgerStore; ports: NightPorts; events: EventLog; nightId: NightId; redact: (text: string) => string }) {
    this.#options = options;
    this.#env = deps.env;
    this.#config = deps.config;
    this.#stateDir = deps.config.paths.state;
    this.#ledger = parts.ledger;
    this.#ports = parts.ports;
    this.#events = parts.events;
    this.#nightId = parts.nightId;
    this.#redact = parts.redact;
    const metered = new MeteredMemoProvider({
      inner: parts.ports.model,
      ledger: parts.ledger,
      events: parts.events,
      memoDir: join(nightDir(this.#stateDir, parts.nightId), "model-memo"),
      config: deps.config,
      clock: parts.ports.clock,
      secrets: () => secretValues(deps.env),
      settings: agentSettings(deps.config, options.mode),
    });
    this.#providers = new ProviderRegistry().register(new TappedProvider(metered, this.#tap.record));
  }

  get #now(): Date {
    return new Date(this.#ports.clock.now());
  }

  /** An abort is not a failure of the step it hit and not an outage: nothing is counted, the night is left as it is. */
  #throwIfInterrupted(): void {
    const signal = this.#options.signal;
    if (signal?.aborted === true) {
      throw new NightInterrupted(signalNameOf(signal));
    }
  }

  async #ledgerNow(): Promise<Ledger> {
    const ledger = await this.#ledger.load(this.#nightId);
    if (ledger === undefined) {
      throw new Error(`night ${this.#nightId} has no ledger`);
    }
    return ledger;
  }

  /** The whole of phases triage, bugs and report. Throws `NightStopped` for an unrecoverable failure. */
  async run(): Promise<void> {
    let ledger = await this.#ledgerNow();
    this.#throwIfInterrupted();
    if (ledger.phase === "triage") {
      await this.#triage();
      ledger = await this.#ledgerNow();
    }
    this.#throwIfInterrupted();
    if (ledger.phase !== "triage") {
      this.#addedEventsFromLedger(ledger);
    }
    if (ledger.phase === "bugs") {
      if ((await this.#bugs()) === "done" && this.#config.night.watch) {
        if (this.#config.night.secondPass) {
          await this.#secondPass();
        }
        await this.#watch();
      }
      this.#throwIfInterrupted();
      await this.#ledger.update((l) => (l.phase === "bugs" ? { ...l, phase: "report" } : l));
      ledger = await this.#ledgerNow();
    }
    if (ledger.phase === "report") {
      await this.#report();
    }
  }

  // ---- stages: a failure is waited out, or counted, or stops the night ----

  /** Sleeps on the night's clock; an abort ends it, and is the night being interrupted, not a failure of the sleep. */
  async #sleep(ms: number): Promise<void> {
    try {
      await this.#ports.clock.sleep(ms, this.#options.signal);
    } catch (error) {
      this.#throwIfInterrupted();
      throw error;
    }
  }

  async #pause(reason: string): Promise<"ok" | "deadline"> {
    const ledger = await this.#ledgerNow();
    const deadline = Date.parse(ledger.deadlineAt);
    const since = this.#now.toISOString();
    const startedMs = this.#ports.clock.now();
    this.#events.append("night.paused", { reason: this.#redact(reason), since });
    let checks = 0;
    let outcome: "ok" | "deadline" = "ok";
    try {
      for (;;) {
        if (!(this.#ports.clock.now() < deadline)) {
          outcome = "deadline";
          break;
        }
        await this.#sleep(this.#config.outage.pauseMinutes * 60_000);
        checks += 1;
        if ((await this.#ports.health.check()).ok) {
          break;
        }
      }
    } finally {
      this.#events.append("night.unpaused", { pausedMs: this.#ports.clock.now() - startedMs, checks });
    }
    return outcome;
  }

  /**
   * The wait between two counted infrastructure failures of one thing (SPEC 9.3): 1 minute after the first, `outage.pauseMinutes`
   * after the later ones, so that three quick answers of a service that is only blinking do not end a good bug. Logged as a
   * pause, on the injected clock, never past the deadline, and ended by the abort signal (the sleep rejects then).
   */
  async #backoff(reason: string, count: number): Promise<"ok" | "deadline"> {
    const ledger = await this.#ledgerNow();
    const deadline = Date.parse(ledger.deadlineAt);
    const clock = this.#ports.clock;
    if (!(clock.now() < deadline)) {
      return "deadline";
    }
    const wanted = count <= 1 ? 60_000 : this.#config.outage.pauseMinutes * 60_000;
    const startedMs = clock.now();
    this.#events.append("night.paused", { reason: this.#redact(reason), since: new Date(startedMs).toISOString() });
    try {
      await this.#sleep(Math.max(0, Math.min(wanted, deadline - startedMs)));
    } finally {
      this.#events.append("night.unpaused", { pausedMs: clock.now() - startedMs, checks: 0 });
    }
    return clock.now() < deadline ? "ok" : "deadline";
  }

  /**
   * Runs `attempt` until it works. An outage (the health check fails) is waited out and counts against nothing. A failure of a
   * tool while the health check passes is counted: three in a row for infrastructure, two for anything else stop the night. A
   * refused key or a full disk stops it at once.
   */
  async #stage(name: string, attempt: () => Promise<void>): Promise<"ok" | "deadline"> {
    let failures = 0;
    for (;;) {
      // An error left by an earlier attempt, or by something else, is never blamed on this one.
      this.#tap.take();
      try {
        await attempt();
        return "ok";
      } catch (error) {
        this.#throwIfInterrupted();
        const kind = classifyFailure(error);
        const text = this.#redact(describeError(error));
        if (kind === "auth" || kind === "disk") {
          throw new NightStopped(kind === "auth" ? authStopLine(error, this.#redact) : `the disk is full: ${text}`, { fatal: true });
        }
        if (kind === "infra" && !(await this.#ports.health.check()).ok) {
          if ((await this.#pause(`${name}: ${text}`)) === "deadline") {
            return "deadline";
          }
          continue;
        }
        failures += 1;
        if (failures >= (kind === "infra" ? MAX_INFRA_FAILURES : MAX_BUG_FAILURES)) {
          throw new NightStopped(`${name} failed ${failures} times in a row: ${text}`);
        }
        if (kind === "infra" && (await this.#backoff(`${name}: ${text}`, failures)) === "deadline") {
          return "deadline";
        }
      }
    }
  }

  /** Turns a failed workflow run into the error that failed it: the one a tool or the model threw, else Omega's own text. */
  #failure(output: AgentWorkflowRunOutput): Error {
    const thrown = this.#tap.take();
    if (thrown !== undefined) {
      return thrown instanceof Error ? thrown : new Error(describeError(thrown));
    }
    return new Error(failedStep(output).error ?? `the workflow ended ${output.status}`);
  }

  // ---- phase triage ----

  async #triage(): Promise<void> {
    const dir = triageDir(this.#stateDir, this.#nightId);
    const agent = triageAgent(this.#config.agents.model);
    const workflow = triageWorkflow(agent.spec);
    const { baseSha } = await this.#ledgerNow();
    const result = await this.#stage("triage", async () => {
      mkdirSync(dir, { recursive: true });
      const runner = createRunner({
        workflowId: TRIAGE_WORKFLOW_ID,
        workflowVersion: TRIAGE_WORKFLOW_VERSION,
        checkpointFile: join(dir, "checkpoint.json"),
        tools: triageTools({ nightId: this.#nightId, config: this.#config, stateDir: this.#stateDir, github: this.#ports.github, sonar: this.#ports.sonar, git: this.#ports.git, baseSha }, this.#tap.record),
        agents: [agent.spec],
        providers: this.#providers,
        traceFile: join(dir, "trace.json"),
        now: () => this.#now,
      });
      const outcome = await runOrResume(runner, workflow, { nightId: this.#nightId }, join(dir, "checkpoint.json"), { workflowVersion: TRIAGE_WORKFLOW_VERSION, ...(this.#options.signal === undefined ? {} : { signal: this.#options.signal }) });
      if (outcome.output.status !== "succeeded") {
        throw this.#failure(outcome.output);
      }
    });
    if (result === "deadline") {
      throw new NightStopped("the night deadline passed while triage was waiting for an outage to end");
    }
    const record = await readJsonIfExists<FinalizeRecord>(finalizeFile(this.#stateDir, this.#nightId));
    if (record === undefined || !Array.isArray(record.backlog)) {
      throw new NightStopped("triage finished without a result");
    }
    const now = this.#now.toISOString();
    await this.#ledger.update((ledger) => ({
      ...ledger,
      phase: "bugs",
      backlog: record.backlog,
      bugs: Object.fromEntries(record.backlog.map((bug) => [bug.key, { key: bug.key, state: "queued", attempts: 0, vetoes: 0, updatedAt: now }])),
    }));
    this.#triageEvents(record, undefined);
  }

  /**
   * `triage.finished` (or `triage.fallback`) once, whichever process gets here first after the backlog was saved. Written by a
   * later process than the one that saved the backlog, it is marked as recovered (`happenedAt` is when the result was saved).
   */
  #triageEvents(record: FinalizeRecord, happenedAt: string | undefined): void {
    const seen = new Set(readEvents(this.#events.file).map((event) => event.type));
    const mark = happenedAt === undefined ? {} : recoveredData(happenedAt);
    if (record.fellBack && !seen.has("triage.fallback")) {
      this.#events.append("triage.fallback", { reason: record.reason ?? "the agent's answer was not used", ...mark });
    }
    if (!seen.has("triage.finished")) {
      this.#events.append("triage.finished", {
        ...mark,
        bugs: this.#bugRows(record.backlog),
        ...(record.putLast === undefined ? {} : { putLast: record.putLast }),
        ...(record.leftOut === undefined || record.leftOut.length === 0 ? {} : { leftOut: record.leftOut }),
      });
    }
  }

  #bugRows(bugs: readonly TriagedBug[]): { key: BugKey; rank: number; title: string; members: readonly BugKey[]; source: string }[] {
    return bugs.map((bug) => ({
      key: bug.key,
      rank: bug.rank,
      title: this.#redact(bug.title.text).slice(0, 120),
      members: bug.members,
      source: bug.reports[0]?.source ?? "github",
    }));
  }

  // ---- watch (SPEC 5.1): the night stays on duty after its list is done ----

  /** `triage.added` for a check whose bugs the ledger holds and the log lacks (a kill between the two writes). */
  #addedEventsFromLedger(ledger: Ledger): void {
    const batches = ledger.watch?.added ?? [];
    if (batches.length === 0) {
      return;
    }
    const logged = readEvents(this.#events.file).filter((event) => event.type === "triage.added");
    for (const batch of batches) {
      const first = batch.keys[0];
      const seen = logged.some((event) => Array.isArray(event.data["bugs"]) && (event.data["bugs"] as { key?: unknown }[]).some((row) => row.key === first));
      if (first !== undefined && !seen) {
        const bugs = ledger.backlog.filter((bug) => batch.keys.includes(bug.key));
        this.#events.append("triage.added", { ...recoveredData(batch.at), bugs: this.#bugRows(bugs) });
      }
    }
  }

  /** `watch.waiting` once for the wait the ledger holds, also when a kill came between the ledger write and the event. */
  #announceWait(watch: NonNullable<Ledger["watch"]>): void {
    const round = watch.checks + 1;
    const logged = readEvents(this.#events.file).some((event) => event.type === "watch.waiting" && event.data["round"] === round && event.data["nextCheckAt"] === watch.nextCheckAt);
    if (!logged) {
      this.#events.append("watch.waiting", { nextCheckAt: watch.nextCheckAt, round });
    }
  }

  /**
   * Until the deadline (or a night cap): wait `night.watchMinutes`, read the sources again, and work on the bugs that are new. A
   * check is one ledger write (the new bugs, the count of checks, the end of the wait), so a kill leaves it done or not done.
   */
  async #watch(): Promise<void> {
    const night = this.#config.night;
    for (;;) {
      this.#throwIfInterrupted();
      const clock = this.#ports.clock;
      let ledger = await this.#ledgerNow();
      if (nightCapReason(ledger, this.#config, clock.now()) !== undefined) {
        break;
      }
      const deadline = Date.parse(ledger.deadlineAt);
      if (ledger.watch?.nextCheckAt === undefined) {
        const at = new Date(Math.min(clock.now() + night.watchMinutes * 60_000, deadline)).toISOString();
        ledger = await this.#ledger.update((l) => ({ ...l, watch: { since: new Date(clock.now()).toISOString(), checks: 0, added: [], ...l.watch, nextCheckAt: at } }));
      }
      const watch = ledger.watch;
      if (watch?.nextCheckAt === undefined) {
        throw new Error("the watch has no next check");
      }
      this.#announceWait(watch);
      await this.#sleep(Math.max(0, Date.parse(watch.nextCheckAt) - clock.now()));
      if (!(clock.now() < deadline)) {
        break;
      }
      const found: { reports: Awaited<ReturnType<typeof readSourcesNow>>; repoFiles: ReadonlySet<string>; drafts: Awaited<ReturnType<typeof openDrafts>> } = { reports: [], repoFiles: new Set(), drafts: undefined };
      const read = await this.#stage("watch check", async () => {
        const { baseSha } = await this.#ledgerNow();
        const deps = { nightId: this.#nightId, config: this.#config, stateDir: this.#stateDir, github: this.#ports.github, sonar: this.#ports.sonar, git: this.#ports.git, baseSha };
        found.reports = await readSourcesNow(deps);
        found.repoFiles = new Set(await this.#ports.git.listFiles(baseSha));
        found.drafts = await openDrafts(this.#config, this.#ports.github);
      });
      if (read === "deadline") {
        break;
      }
      const at = new Date(clock.now()).toISOString();
      let added: readonly TriagedBug[] = [];
      await this.#ledger.update((l) => {
        const known = new Set<string>([...Object.keys(l.bugs), ...l.backlog.flatMap((bug) => bug.members)]);
        const room = Math.max(0, night.maxBugs - l.backlog.length);
        const fresh = found.reports.filter((report) => !known.has(report.key));
        const ranked = rankCandidates(fresh, { limit: Number.MAX_SAFE_INTEGER, labelWeights: this.#config.triage.labelWeights, penaltyLabels: this.#config.triage.penaltyLabels, repoFiles: found.repoFiles });
        const candidates = withoutOpenDrafts(ranked, found.drafts).kept.slice(0, room);
        added = finalizeTriage(candidates, null, room).backlog.map((bug, index) => ({ ...bug, rank: l.backlog.length + index + 1 }));
        const current = l.watch ?? { since: at, checks: 0, added: [] };
        return {
          ...l,
          backlog: [...l.backlog, ...added],
          bugs: { ...l.bugs, ...Object.fromEntries(added.map((bug) => [bug.key, { key: bug.key, state: "queued" as const, attempts: 0, vetoes: 0, updatedAt: at }])) },
          watch: { since: current.since, ...(current.endedAt === undefined ? {} : { endedAt: current.endedAt }), checks: current.checks + 1, added: added.length === 0 ? current.added : [...current.added, { at, keys: added.map((bug) => bug.key) }] },
        };
      });
      if (added.length > 0) {
        this.#events.append("triage.added", { bugs: this.#bugRows(added) });
        if ((await this.#bugs()) !== "done") {
          break;
        }
      }
    }
    await this.#ledger.update((l) => (l.watch === undefined || l.watch.endedAt !== undefined ? l : { ...l, watch: { since: l.watch.since, checks: l.watch.checks, added: l.watch.added, endedAt: new Date(this.#ports.clock.now()).toISOString() } }));
  }

  // ---- second pass (SPEC 5.1): once, when the list is done and the night goes on watch ----

  /** What a second pass would do for this bug, or undefined when it gets none: only a bug the first pass could not finish, once. */
  async #secondPassKind(key: BugKey, ledger: Ledger): Promise<"reproduce" | "fix" | undefined> {
    const entry = ledger.bugs[key];
    if (entry === undefined || entry.secondPass !== undefined || (entry.state !== "not_reproduced" && entry.state !== "errored" && entry.state !== "gave_up")) {
      return undefined;
    }
    try {
      const deps = this.#bugDeps(async () => (await this.#baselineRun(ledger)), this.#config);
      const disk = await loadBugDisk(stepContext(deps, { nightId: this.#nightId, bugKey: key }), this.#config.night.maxFixAttempts);
      const repro = disk.reproduce?.record;
      if (repro?.reproduced === true) {
        const last = disk.verdicts[disk.verdicts.length - 1]?.record;
        return entry.state === "not_reproduced" || (last !== undefined && isTerminalDecision(last.decision)) ? undefined : "fix";
      }
      if (entry.state === "gave_up" || (repro === undefined && entry.state === "not_reproduced")) {
        return undefined;
      }
      if (repro === undefined) {
        return "reproduce";
      }
      // No test written, or the run failed: a failure. A test that was written and did not fail is an answer.
      return !repro.capped && (repro.reason.startsWith(NO_TEST_REASON) || repro.reason.startsWith(ASKED_REASON)) ? "reproduce" : undefined;
    } catch (error) {
      this.#throwIfInterrupted();
      if (error instanceof NightStopped) {
        throw error;
      }
      return undefined;
    }
  }

  /** `secondpass.bug` (and the move out of the end state) once, whichever process gets here first after the ledger holds the begin. */
  #announceSecondPassBug(key: BugKey, entry: BugLedgerEntry): void {
    const second = entry.secondPass;
    if (second === undefined || readEvents(this.#events.file).some((event) => event.type === "secondpass.bug" && event.bugKey === key)) {
      return;
    }
    this.#events.append("bug.state", { from: second.wasState, to: entry.state, reason: "second pass" }, { bugKey: key });
    this.#events.append("secondpass.bug", { kind: second.kind, was: second.wasState }, { bugKey: key });
  }

  /** One ledger write: the bug leaves its end state for the state its second pass starts from, and the pass is on its record. */
  async #beginSecondPass(key: BugKey, kind: "reproduce" | "fix", ledger: Ledger): Promise<void> {
    const entry = ledger.bugs[key];
    if (entry === undefined) {
      return;
    }
    let earlierAnswer: string | undefined;
    const layout = new BugLayout(this.#stateDir, this.#nightId, key);
    if (kind === "reproduce") {
      try {
        const deps = this.#bugDeps(async () => (await this.#baselineRun(ledger)), this.#config);
        const disk = await loadBugDisk(stepContext(deps, { nightId: this.#nightId, bugKey: key }), this.#config.night.maxFixAttempts);
        earlierAnswer = disk.reproduce?.record.answer;
      } catch {
        earlierAnswer = undefined;
      }
      for (const file of [layout.memo("reproduce"), layout.memo("tirion-reproducer"), layout.testPatch]) {
        rmSync(file, { force: true });
      }
    }
    // The finished workflow of the first pass is not resumed: this is a new run, from the memos that are left.
    rmSync(join(layout.dir, "checkpoint.json"), { force: true });
    const at = this.#now.toISOString();
    await this.#ledger.update((l) => {
      const current = l.bugs[key];
      if (current === undefined || current.secondPass !== undefined) {
        return l;
      }
      const next: { -readonly [K in keyof BugLedgerEntry]: BugLedgerEntry[K] } = {
        ...current,
        state: kind === "reproduce" ? "reproducing" : "rejected",
        updatedAt: at,
        secondPass: {
          wasState: current.state,
          ...(current.reason === undefined ? {} : { wasReason: current.reason }),
          kind,
          beganAt: at,
          callsAtStart: current.tirionCalls ?? 0,
          ...(earlierAnswer === undefined ? {} : { earlierAnswer }),
        },
      };
      delete next.reason;
      delete next.failures;
      return { ...l, bugs: { ...l.bugs, [key]: next } };
    });
  }

  /**
   * ONE second pass, in rank order, over the bugs of this night the first pass could not finish. The ledger holds when it started,
   * its keys (fixed then) and, per bug, that its pass began and ended, each in one write: a kill at any point and a restart neither
   * repeat a finished bug nor skip a pending one. A bug that was on when the kill came is finished by `#bugs` first.
   */
  async #secondPass(): Promise<void> {
    let ledger = await this.#ledgerNow();
    if (ledger.secondPass?.endedAt !== undefined) {
      return;
    }
    if (ledger.secondPass === undefined) {
      if (nightCapReason(ledger, this.#config, this.#ports.clock.now()) !== undefined) {
        return;
      }
      const keys: BugKey[] = [];
      for (const bug of [...ledger.backlog].sort((a, b) => a.rank - b.rank)) {
        if ((await this.#secondPassKind(bug.key, ledger)) !== undefined) {
          keys.push(bug.key);
        }
      }
      const at = this.#now.toISOString();
      ledger = await this.#ledger.update((l) => (l.secondPass !== undefined ? l : { ...l, secondPass: { startedAt: at, keys, ...(keys.length === 0 ? { endedAt: at } : {}) } }));
    }
    const started = ledger.secondPass;
    if (started === undefined || started.endedAt !== undefined) {
      return;
    }
    if (!readEvents(this.#events.file).some((event) => event.type === "secondpass.started")) {
      this.#events.append("secondpass.started", { keys: started.keys });
    }
    let prepared: { readonly baseline: TestRun; readonly agent: ReturnType<typeof reviewerAgent> } | undefined;
    for (const key of started.keys) {
      this.#throwIfInterrupted();
      ledger = await this.#ledgerNow();
      let entry = ledger.bugs[key];
      if (entry === undefined || entry.secondPass?.endedAt !== undefined) {
        continue;
      }
      if (entry.secondPass === undefined) {
        const reason = this.#deadlineReached ? "the night deadline passed while an outage was waited out" : nightCapReason(ledger, this.#config, this.#ports.clock.now());
        if (reason !== undefined) {
          logCapOnce(this.#events, "night", this.#redact(reason));
          break;
        }
        const kind = await this.#secondPassKind(key, ledger);
        if (kind === undefined) {
          continue;
        }
        await this.#beginSecondPass(key, kind, ledger);
        entry = (await this.#ledgerNow()).bugs[key];
      }
      if (entry?.secondPass === undefined) {
        continue;
      }
      this.#announceSecondPassBug(key, entry);
      if (!isTerminal(entry.state)) {
        if (prepared === undefined) {
          await this.#prepareTestBox(ledger);
          const baseline = await this.#baselineRun(ledger);
          if (!baseline.ok) {
            return;
          }
          await this.#sonarBaseline(ledger);
          prepared = { baseline, agent: reviewerAgent(this.#config.agents.model) };
        }
        if ((await this.#bug(key, prepared.baseline, prepared.agent)) === "deadline") {
          this.#deadlineReached = true;
          await this.#skipRemaining("the night deadline passed while an outage was waited out");
          return;
        }
      }
      const endedAt = this.#now.toISOString();
      await this.#ledger.update((l) => {
        const current = l.bugs[key];
        return current?.secondPass === undefined || current.secondPass.endedAt !== undefined ? l : { ...l, bugs: { ...l.bugs, [key]: { ...current, secondPass: { ...current.secondPass, endedAt } } } };
      });
    }
    ledger = await this.#ledgerNow();
    const counts: Record<string, number> = {};
    for (const key of started.keys) {
      const state = ledger.bugs[key]?.secondPass === undefined ? undefined : ledger.bugs[key]?.state;
      if (state !== undefined) {
        counts[state] = (counts[state] ?? 0) + 1;
      }
    }
    const endedAt = this.#now.toISOString();
    await this.#ledger.update((l) => (l.secondPass === undefined || l.secondPass.endedAt !== undefined ? l : { ...l, secondPass: { ...l.secondPass, endedAt } }));
    if (!readEvents(this.#events.file).some((event) => event.type === "secondpass.finished")) {
      this.#events.append("secondpass.finished", { counts });
    }
  }

  // ---- phase bugs ----

  /** P0: the whole suite at the base commit, once per night, kept on disk (the proof of every bug is judged against it). */
  async #baselineRun(ledger: Ledger): Promise<TestRun> {
    if (this.#baseline !== undefined) {
      return this.#baseline;
    }
    const file = join(nightDir(this.#stateDir, this.#nightId), "baseline.json");
    const cached = await readJsonIfExists<{ baseSha?: string; run?: TestRun }>(file).catch(() => undefined);
    if (cached?.baseSha === ledger.baseSha && cached.run !== undefined && typeof cached.run.ok === "boolean" && Array.isArray(cached.run.tests) && Array.isArray(cached.run.files)) {
      this.#baseline = cached.run;
      return cached.run;
    }
    const made: { run?: TestRun } = {};
    const result = await this.#stage("baseline run", async () => {
      const path = join(this.#stateDir, "worktrees", "baseline");
      await this.#ports.git.freshWorktree(path, ledger.baseSha);
      this.#baselineFresh = true;
      made.run = await this.#ports.testbox.run(path, { timeoutMs: this.#config.sandbox.testTimeoutMinutes * 60_000 });
    });
    if (result === "deadline" || made.run === undefined) {
      throw new NightStopped("the night deadline passed while the baseline run was waiting for an outage to end");
    }
    // What the test command printed is for the stop line only; it is kept out of the file and out of every later use of the run.
    const kept: TestRun = { ok: made.run.ok, timedOut: made.run.timedOut, files: made.run.files, tests: made.run.tests, ...(made.run.problem === undefined ? {} : { problem: made.run.problem }), ...(made.run.exitCode === undefined ? {} : { exitCode: made.run.exitCode }) };
    await atomicWriteJson(file, { baseSha: ledger.baseSha, run: kept });
    this.#baseline = made.run;
    return made.run;
  }

  /**
   * P5 needs SonarQube's issues at the base commit, made once per night. After a resume the baseline run is read from disk, so
   * the clean worktree is made again; the adapter itself keeps its own file and asks nothing when that fits.
   */
  async #sonarBaseline(ledger: Ledger): Promise<void> {
    const sonar = this.#ports.sonar;
    if (sonar.prepare === undefined || this.#sonarPrepared) {
      return;
    }
    const path = join(this.#stateDir, "worktrees", "baseline");
    let setup: string | undefined;
    const result = await this.#stage("sonar baseline", async () => {
      try {
        if (!this.#baselineFresh) {
          await this.#ports.git.freshWorktree(path, ledger.baseSha);
          this.#baselineFresh = true;
        }
        const started = this.#ports.clock.now();
        const made = await sonar.prepare?.(path, ledger.baseSha);
        this.#events.append("sonar.baseline", { issues: made?.issues ?? 0, seconds: Math.round((this.#ports.clock.now() - started) / 100) / 10 });
      } catch (error) {
        if (error instanceof SonarSetupError) {
          setup = error.message;
          return;
        }
        throw error;
      }
    });
    if (result === "deadline") {
      throw new NightStopped("the night deadline passed while the SonarQube baseline was waiting for an outage to end");
    }
    if (setup !== undefined) {
      throw new NightStopped(this.#redact(setup), { fatal: true });
    }
    this.#sonarPrepared = true;
  }

  /** The test box's dependencies (SPEC 12.4), made once per night from a clean checkout of the base commit; a box that needs none has no `prepare`. */
  async #prepareTestBox(ledger: Ledger): Promise<void> {
    if (this.#ports.testbox.prepare === undefined || this.#testBoxPrepared) {
      return;
    }
    const path = join(this.#stateDir, "worktrees", "baseline");
    const result = await this.#stage("test box dependencies", async () => {
      await this.#ports.git.freshWorktree(path, ledger.baseSha);
      this.#baselineFresh = true;
      await this.#ports.testbox.prepare?.(ledger.baseSha, path);
    });
    if (result === "deadline") {
      throw new NightStopped("the night deadline passed while the test box dependencies were waiting for an outage to end");
    }
    this.#testBoxPrepared = true;
  }

  /** "done": every bug has an end state or was worked on; "capped": a cap or the deadline skipped what was left. */
  async #bugs(): Promise<"done" | "capped"> {
    const ledger = await this.#ledgerNow();
    this.#triageEventsFromDisk();
    if (!ledger.backlog.some((bug) => !isTerminal(ledger.bugs[bug.key]?.state ?? "queued"))) {
      return "done";
    }
    await this.#prepareTestBox(ledger);
    const baseline = await this.#baselineRun(ledger);
    if (!baseline.ok) {
      await this.#redBaseline(baseline);
      return "capped";
    }
    await this.#sonarBaseline(ledger);
    const agent = reviewerAgent(this.#config.agents.model);
    for (const bug of ledger.backlog) {
      this.#throwIfInterrupted();
      const current = await this.#ledgerNow();
      const entry = current.bugs[bug.key];
      if (entry === undefined || isTerminal(entry.state)) {
        continue;
      }
      if (entry.state === "queued") {
        const reason = this.#deadlineReached ? "the night deadline passed while an outage was waited out" : nightCapReason(current, this.#config, this.#ports.clock.now());
        if (reason !== undefined) {
          await this.#skipRemaining(reason);
          return "capped";
        }
      }
      if ((await this.#bug(bug.key, baseline, agent)) === "deadline") {
        this.#deadlineReached = true;
        await this.#skipRemaining("the night deadline passed while an outage was waited out");
        return "capped";
      }
    }
    return "done";
  }

  #triageEventsFromDisk(): void {
    // A kill between the ledger write and the events leaves the events missing; they are written from the saved result.
    const file = finalizeFile(this.#stateDir, this.#nightId);
    if (existsSync(file)) {
      try {
        const record = JSON.parse(readFileSync(file, "utf8")) as FinalizeRecord;
        if (Array.isArray(record.backlog)) {
          this.#triageEvents(record, statSync(file).mtime.toISOString());
        }
      } catch {
        // Unreadable: the ledger has the backlog, and the events stay as they are.
      }
    }
  }

  async #changeStates(states: readonly BugState[], to: BugState, reason: string): Promise<void> {
    const moved: { key: BugKey; from: BugState }[] = [];
    await this.#ledger.update((ledger) => {
      moved.length = 0;
      let next = ledger;
      for (const bug of ledger.backlog) {
        const state = next.bugs[bug.key]?.state;
        if (state !== undefined && states.includes(state)) {
          moved.push({ key: bug.key, from: state });
          next = setBugState(next, bug.key, to, reason, this.#now.toISOString());
        }
      }
      return next;
    });
    for (const item of moved) {
      this.#events.append("bug.state", { from: item.from, to, reason }, { bugKey: item.key });
    }
  }

  async #skipRemaining(reason: string): Promise<void> {
    const text = this.#redact(reason);
    logCapOnce(this.#events, "night", text);
    await this.#changeStates(["queued"], "skipped_cap", text);
  }

  /** The suite is red (or unusable) at the base commit: nothing can be judged against it, so no bug is tried (SPEC 7.1). */
  async #redBaseline(baseline: TestRun): Promise<void> {
    const failing = baseline.tests.filter((test) => test.status === "failed").map((test) => test.name);
    const unloaded = baseline.files.filter((file) => file.loadError !== undefined);
    let why: string;
    if (failing.length > 0) {
      why = `${failing.length} test(s) failed, the first ${Math.min(3, failing.length)}: ${failing.slice(0, 3).join(", ")}`;
    } else if (unloaded.length > 0) {
      why = `a test file did not load: ${unloaded[0]?.file ?? "?"}: ${(unloaded[0]?.loadError ?? "").slice(0, 200)}`;
    } else if (baseline.timedOut) {
      why = "the tests timed out";
    } else if (baseline.output !== undefined && baseline.exitCode !== undefined) {
      why = `the test command ended with code ${baseline.exitCode} although the report shows no failure; the end of what it printed: ${baseline.output.split("\n").map((line) => line.trim()).filter((line) => line !== "").join(" | ").slice(-600)}`;
    } else if (baseline.problem !== undefined) {
      why = `the report could not be used: ${baseline.problem}`;
    } else {
      why = "the run was not ok";
    }
    const reason = this.#redact(`the tests are not green at the base commit, so no fix can be proven against them: ${why}`).slice(0, 1000);
    await this.#changeStates(["queued", "reproducing", "reproduced", "fixing", "checking", "rejected", "accepted"], "errored", reason);
    throw new NightStopped(reason, { closes: true });
  }

  async #markErrored(key: BugKey, reason: string): Promise<void> {
    let from: BugState | undefined;
    await this.#ledger.update((ledger) => {
      from = ledger.bugs[key]?.state;
      return from === undefined || isTerminal(from) ? ledger : setBugState(ledger, key, "errored", reason, this.#now.toISOString());
    });
    if (from !== undefined && !isTerminal(from)) {
      this.#events.append("bug.state", { from, to: "errored", reason }, { bugKey: key });
    }
  }

  /** An accepted bug whose publishing failed for good: `publish_skipped_cap`, "proven, no PR", with the reason and the patches' place. */
  async #keepProven(key: BugKey, reason: string): Promise<void> {
    let from: BugState | undefined;
    await this.#ledger.update((ledger) => {
      from = ledger.bugs[key]?.state;
      return from === "accepted" ? setBugState(ledger, key, "publish_skipped_cap", reason, this.#now.toISOString()) : ledger;
    });
    if (from === "accepted") {
      this.#events.append("bug.state", { from, to: "publish_skipped_cap", reason }, { bugKey: key });
    }
  }

  /** Counts a failure at `step`; the count restarts when another step failed or a step finished in between. */
  async #countFailure(key: BugKey, step: string, progress: number): Promise<number> {
    let count = 1;
    await this.#ledger.update((ledger) => {
      const entry = ledger.bugs[key];
      if (entry === undefined) {
        return ledger;
      }
      const previous = entry.failures;
      count = previous !== undefined && previous.step === step && previous.progress === progress ? previous.count + 1 : 1;
      return { ...ledger, bugs: { ...ledger.bugs, [key]: { ...entry, failures: { step, count, progress } } } };
    });
    return count;
  }

  #bugDeps(baseline: () => Promise<TestRun>, config: PbmConfig): BugDeps {
    return {
      nightId: this.#nightId,
      config,
      stateDir: this.#stateDir,
      ledger: this.#ledger,
      events: this.#events,
      clock: { now: () => this.#now },
      git: this.#ports.git,
      testbox: this.#ports.testbox,
      sonar: this.#ports.sonar,
      tirion: this.#ports.tirion,
      github: this.#ports.github,
      baseline,
      redact: this.#redact,
      secrets: () => secretValues(this.#env),
    };
  }

  async #bug(key: BugKey, baseline: TestRun, reviewer: ReturnType<typeof reviewerAgent>): Promise<"done" | "deadline"> {
    const dir = join(nightDir(this.#stateDir, this.#nightId), "bugs", key);
    const checkpointFile = join(dir, "checkpoint.json");
    // A bug in its second pass has one more fix attempt (or the same again): caps.ts says exactly how many.
    const entry = (await this.#ledgerNow()).bugs[key];
    const attempts = perBugLimits(entry ?? {}, this.#config).attempts;
    const config: PbmConfig = attempts === this.#config.night.maxFixAttempts ? this.#config : { ...this.#config, night: { ...this.#config.night, maxFixAttempts: attempts } };
    const deps = this.#bugDeps(() => Promise.resolve(baseline), config);
    // The second pass of a given-up bug is a new workflow run with one pass through fix, checks and verdict: its one more attempt.
    const workflow = bugWorkflow(entry?.secondPass?.kind === "fix" ? 1 : attempts, reviewer.spec);
    for (;;) {
      this.#throwIfInterrupted();
      mkdirSync(dir, { recursive: true });
      this.#tap.take();
      const runner = createRunner({
        workflowId: BUG_WORKFLOW_ID,
        workflowVersion: BUG_WORKFLOW_VERSION,
        checkpointFile,
        tools: bugTools(deps, this.#tap.record),
        agents: [reviewer.spec],
        providers: this.#providers,
        traceFile: join(dir, "trace.json"),
        now: () => this.#now,
      });
      const outcome = await runOrResume(runner, workflow, { nightId: this.#nightId, bugKey: key }, checkpointFile, { workflowVersion: BUG_WORKFLOW_VERSION, ...(this.#options.signal === undefined ? {} : { signal: this.#options.signal }) });
      if (outcome.restarted !== undefined) {
        this.#events.append("bug.restarted", { reason: outcome.restarted }, { bugKey: key });
      }
      const output = outcome.output;
      let error: Error | undefined;
      let step = failedStep(output);
      if (output.status !== "succeeded") {
        this.#throwIfInterrupted();
        error = this.#failure(output);
      } else {
        const state = terminalStateOf(output);
        const entry = (await this.#ledgerNow()).bugs[key];
        if (state === undefined) {
          error = new NoTerminalStepError();
          step = { ...step, step: "out" };
        } else if (entry?.state !== state) {
          await this.#markErrored(key, `the ledger says ${entry?.state ?? "nothing"} but the workflow ended ${state}`);
          return "done";
        } else {
          return "done";
        }
      }
      const kind = classifyFailure(error);
      const text = this.#redact(describeError(error));
      if (kind === "auth" || kind === "disk") {
        throw new NightStopped(kind === "auth" ? authStopLine(error, this.#redact) : `the disk is full: ${text}`, { fatal: true });
      }
      this.#events.append("step.finished", { step: step.step, failed: true, kind, error: text }, { bugKey: key });
      if (kind === "infra" && !(await this.#ports.health.check()).ok) {
        // An outage, not a verdict: wait for it to end, then the same workflow goes on from its checkpoint.
        if ((await this.#pause(`${key} ${step.step}: ${text}`)) === "deadline") {
          return "deadline";
        }
        continue;
      }
      const count = await this.#countFailure(key, step.step, step.progress);
      const limit = kind === "infra" ? MAX_INFRA_FAILURES : MAX_BUG_FAILURES;
      if (count >= limit) {
        const what = `${kind === "infra" ? "infrastructure failure" : "failure"} at ${step.step}, ${count} in a row: ${text}`;
        if ((await this.#ledgerNow()).bugs[key]?.state === "accepted") {
          // The proof passed: the fix is good and only the publishing failed. It is not thrown away as an error.
          await this.#keepProven(key, `proven fix, not published; patches in ${join(nightDir(this.#stateDir, this.#nightId), "bugs", key)}; ${what}`.slice(0, 500));
        } else {
          await this.#markErrored(key, what.slice(0, 500));
        }
        if (!(await this.#ports.health.check()).ok && (await this.#pause(`after ${key} ended`)) === "deadline") {
          return "deadline";
        }
        return "done";
      }
      if (kind === "infra" && (await this.#backoff(`${key} ${step.step}: ${text}`, count)) === "deadline") {
        return "deadline";
      }
    }
  }

  // ---- phase report ----

  async #report(): Promise<void> {
    const reportDeps: ReportDeps = { nightId: this.#nightId, config: this.#config, ledger: this.#ledger, events: this.#events, redact: this.#redact };
    const agent = reporterAgent(this.#config.agents.model);
    const workflow = reportWorkflow(agent.spec);
    const dir = join(nightDir(this.#stateDir, this.#nightId), "report");
    let result: "ok" | "deadline" | "template";
    try {
      result = await this.#stage("report", async () => {
      mkdirSync(dir, { recursive: true });
      const runner = createRunner({
        workflowId: REPORT_WORKFLOW_ID,
        workflowVersion: REPORT_WORKFLOW_VERSION,
        checkpointFile: join(dir, "checkpoint.json"),
        tools: reportTools(reportDeps, this.#tap.record),
        agents: [agent.spec],
        providers: this.#providers,
        traceFile: join(dir, "trace.json"),
        now: () => this.#now,
      });
      // The report is rewritten from the ledger and the events every time: no checkpoint of an earlier report is believed.
        const outcome = await runOrResume(runner, workflow, { nightId: this.#nightId }, join(dir, "checkpoint.json"), { workflowVersion: REPORT_WORKFLOW_VERSION, ...(this.#options.signal === undefined ? {} : { signal: this.#options.signal }) });
        if (outcome.output.status !== "succeeded") {
          throw this.#failure(outcome.output);
        }
      });
    } catch (error) {
      if (!(error instanceof NightStopped) || error.fatal) {
        throw error;
      }
      result = "template"; // the model's summary is a nicety: the report is written without it
    }
    if (result !== "ok") {
      await writeReport(reportDeps, null);
    }
    await this.#finish();
  }

  /** `night.finished` once, then the phase. */
  async #finish(): Promise<void> {
    const ledger = await this.#ledgerNow();
    if (!readEvents(this.#events.file).some((event) => event.type === "night.finished")) {
      const facts = buildFacts(ledger, readEvents(this.#events.file));
      this.#events.append("night.finished", { counts: facts.counts, prs: facts.prs, tirionCalls: facts.tirionCalls, durationMs: facts.durationMs });
    }
    await this.#ledger.update((l) => ({ ...l, phase: "done" }));
  }

  /** The report of a night that was stopped: the model is not asked, the template fills the summary. */
  async stopReport(reason: string): Promise<void> {
    const redacted = this.#redact(reason);
    this.#events.append("night.stopped", { reason: redacted, unrecoverable: true });
    await this.#ledger.update((ledger) => ({ ...ledger, stop: { reason: redacted, at: this.#now.toISOString() } }));
    try {
      await writeReport({ nightId: this.#nightId, config: this.#config, ledger: this.#ledger, events: this.#events, redact: this.#redact }, null);
    } catch {
      // A disk that is too full for the report does not change why the night stopped: the exit code and the message say it.
    }
  }

  /** A baseline that is red ends the night for good: nothing is left to resume, so the phase is `done`. */
  async closeAfterRedBaseline(): Promise<void> {
    await this.#ledger.update((ledger) => ({ ...ledger, phase: "done" }));
  }
}

/** Runs one `pbm run` (SPEC 6.5). Never throws for a failure of the night; an unexpected error is thrown for the caller to print. */
export async function runNight(deps: NightDeps, options: RunOptions): Promise<NightResult> {
  const config = deps.config;
  const stateDir = config.paths.state;
  mkdirSync(stateDir, { recursive: true });
  let lock: Lock;
  try {
    lock = await acquireLock(join(stateDir, "lock"), deps.isOurProcess ?? isPbmProcess);
  } catch (error) {
    if (error instanceof LockHeldError) {
      return { exitCode: 3, lines: [], error: `pbm is already running (process ${error.holder.pid}); this run changed nothing` };
    }
    throw error;
  }
  try {
    if (options.signal?.aborted === true) {
      // Told to stop before anything was done: nothing is written, nothing is logged, and the lock goes at once.
      return { exitCode: 130, lines: [], error: `pbm was interrupted by ${signalNameOf(options.signal)} before it started anything; nothing was changed` };
    }
    return await withLock(deps, options, stateDir);
  } finally {
    lock.release();
  }
}

/** The ledger's list of the processes that worked on the night: this one is added, and what an earlier one left open is closed. */
async function registerProcess(store: LedgerStore): Promise<{ readonly previousPid: number | undefined }> {
  let previousPid: number | undefined;
  const now = new Date().toISOString();
  await store.update((ledger) => {
    previousPid = ledger.processes[ledger.processes.length - 1]?.pid;
    const closed = ledger.processes.map((entry) =>
      entry.endedAt === undefined && entry.endReason === undefined
        ? { ...entry, endReason: `no end was recorded: it was killed or the machine stopped; found by process ${String(process.pid)} at ${now}` }
        : entry,
    );
    return { ...ledger, processes: [...closed, { pid: process.pid, startedAt: now }] };
  });
  return { previousPid };
}

/** Writes how this process ended. A ledger that cannot be written (a full disk) does not change how the run ends. */
async function endProcess(store: LedgerStore, reason: string): Promise<void> {
  const now = new Date().toISOString();
  try {
    await store.update((ledger) => ({
      ...ledger,
      processes: ledger.processes.map((entry) => (entry.pid === process.pid && entry.endedAt === undefined && entry.endReason === undefined ? { ...entry, endedAt: now, endReason: reason } : entry)),
    }));
  } catch {
    // see above
  }
}

/** SPEC 6.5 step 2: what a dead run left running is ended, and what the log lacks is said. */
async function recoverOrphans(stateDir: string, ports: NightPorts, events: EventLog, config: PbmConfig, nightId: NightId): Promise<void> {
  // Containers of this night only; fake runs never touch Docker.
  if (ports.mode === "real" && config.sandbox.tests === "docker") {
    const containers = await removeNightContainers(nightId);
    if (containers.removed.length > 0 || containers.note !== undefined) {
      events.append("orphan.containers", { removed: containers.removed, ...(containers.note === undefined ? {} : { note: containers.note }) });
    }
  }
  const result = await recoverNightOrphans(stateDir, {
    onKilled: (killed) => {
      events.append("orphan.killed", { pid: killed.pid, pgid: killed.pgid, signal: killed.signal });
    },
  });
  if (result.unchecked !== undefined) {
    events.append("orphan.unchecked", { reason: result.unchecked.reason, pidfiles: result.unchecked.pidfiles });
    return;
  }
  await ports.sweepStaleSessions?.("orchestrator restarted");
}

async function withLock(deps: NightDeps, options: RunOptions, stateDir: string): Promise<NightResult> {
  const config = deps.config;
  const redact = redactorFor(deps.env);
  const ledger = new LedgerStore(stateDir);
  const pointer = join(stateDir, "current-night");
  const current = existsSync(pointer) ? readFileSync(pointer, "utf8").trim() : "";
  const existing = await loadCurrent(ledger, current, options.newNight);

  if (existing !== undefined && existing.phase === "done" && !options.newNight) {
    const lines = [...summaryLines(existing, config), "this night is finished: nothing was done; start another with --new"];
    return existing.stop === undefined
      ? { exitCode: 0, lines, nightId: existing.nightId }
      : { exitCode: 5, lines, error: `night ${existing.nightId} was stopped and is finished, nothing was done: ${redact(existing.stop.reason)}`, nightId: existing.nightId };
  }
  const resuming = existing !== undefined && existing.phase !== "done" && !options.newNight;
  const nightId = resuming ? existing.nightId : pickNightId(config, new Date());
  const events = EventLog.open(eventsFile(config, nightId), { nightId, redact });
  const ports = deps.makePorts({ nightId, config, stateDir, ledger, events, redact, ...(options.signal === undefined ? {} : { signal: options.signal }) });
  let announced = false;
  let ended = "error";
  const heartbeat = new Heartbeat(events, deps.heartbeatTimer);
  try {
    let baseSha: string;
    if (resuming) {
      baseSha = await ports.git.resolve(config.target.baseBranch);
      const refusal = refuseChanged(existing, deps.configHash, baseSha, options.mode);
      if (refusal !== undefined) {
        return { exitCode: 4, lines: [], error: refusal, nightId };
      }
    } else {
      baseSha = await ports.git.resolve(config.target.baseBranch);
      const started = new Date(ports.clock.now());
      await ledger.create({
        version: 1,
        nightId,
        configHash: deps.configHash,
        mode: options.mode,
        baseSha,
        phase: "triage",
        startedAt: started.toISOString(),
        deadlineAt: nextLocalTime(started, config.night.deadline).toISOString(),
        backlog: [],
        bugs: {},
        counters: { tirionCalls: 0, agentCalls: 0, agentRequests: 0, prsOpened: 0, spendUsd: { agents: 0, tirion: 0, tirionUnmeasuredCalls: 0 } },
        processes: [],
      });
      await atomicWriteFile(pointer, `${nightId}\n`);
    }
    const night = new Night(deps, options, { ledger, ports, events, nightId, redact });
    const loaded = await ledger.load(nightId);
    if (loaded === undefined) {
      throw new Error(`night ${nightId} has no ledger`);
    }
    const { previousPid } = await registerProcess(ledger);
    const registered = await ledger.load(nightId);
    if (registered === undefined) {
      throw new Error(`night ${nightId} has no ledger`);
    }
    announce(events, registered, resuming, options.mode, config, previousPid, options.warnings ?? []);
    announced = true;
    heartbeat.start();
    // Orphans of any night of this state folder, then the moves the ledger holds and the log lacks, all after the announcement
    // (which is what a refused run never gets to) and before any work.
    await recoverOrphans(stateDir, ports, events, config, nightId);
    if (resuming) {
      recoverMissingEvents(registered, events);
    }
    if (resuming && registered.stop !== undefined) {
      await ledger.update((l) => {
        const copy: { -readonly [K in keyof Ledger]: Ledger[K] } = { ...l };
        delete copy.stop;
        return copy;
      });
    }
    try {
      await night.run();
    } catch (error) {
      if (error instanceof NightStopped) {
        await night.stopReport(error.reason);
        if (error.closes) {
          await night.closeAfterRedBaseline();
        }
        ended = "stopped";
        const after = await readLedgerOnDisk(stateDir, nightId);
        return { exitCode: 5, lines: after === undefined ? [] : summaryLines(after, config), error: `pbm stopped: ${redact(error.reason)}`, nightId };
      }
      // An abort that surfaces as some other error (a step that threw because it was cut short) is still only an abort.
      if (!(error instanceof NightInterrupted) && options.signal?.aborted !== true) {
        throw error;
      }
      const signalName = error instanceof NightInterrupted ? error.signalName : signalNameOf(options.signal);
      const at = await readLedgerOnDisk(stateDir, nightId);
      events.append("night.interrupted", { signal: signalName, ...(at === undefined ? {} : { phase: at.phase }) });
      ended = "interrupted";
      return { exitCode: 130, lines: at === undefined ? [] : summaryLines(at, config), error: `pbm was interrupted by ${signalName}; the night is saved, run pbm again to finish it`, nightId };
    }
    ended = "finished";
    const done = await readLedgerOnDisk(stateDir, nightId);
    return { exitCode: 0, lines: done === undefined ? [] : summaryLines(done, config), nightId };
  } finally {
    heartbeat.stop();
    if (announced) {
      await endProcess(ledger, ended);
    }
    ports.dispose();
  }
}

/** The first thing a person must know about a night that was started with other settings than this run has. */
function refuseChanged(existing: Ledger, configHash: string, baseSha: string, mode: "fake" | "real"): string | undefined {
  if ((existing.mode ?? mode) !== mode) {
    return `night ${existing.nightId} was started as a ${existing.mode ?? "?"} run and this is a ${mode} run; nothing was changed. Finish it the way it started, or start another with --new`;
  }
  if (existing.configHash !== configHash) {
    return `the config changed since night ${existing.nightId} started (it was ${existing.configHash.slice(0, 12)}, it is ${configHash.slice(0, 12)}); nothing was changed. Restore the config, or start another night with --new`;
  }
  if (existing.baseSha !== baseSha) {
    return `the base commit changed since night ${existing.nightId} started (it was ${existing.baseSha.slice(0, 12)}, it is ${baseSha.slice(0, 12)}); nothing was changed. Start another night with --new`;
  }
  return undefined;
}

/** The night `current-night` names, if it has a ledger. A damaged ledger stops a plain run with its message; `--new` is the way out and leaves it as it is. */
async function loadCurrent(store: LedgerStore, current: string, newNight: boolean): Promise<Ledger | undefined> {
  try {
    return NIGHT_ID.test(current) ? await store.load(current) : undefined;
  } catch (error) {
    if (!newNight) {
      throw error;
    }
    return undefined;
  }
}

/** `night.started` (the first event of a night, which says whether it is fake) or `night.resumed`. */
function announce(events: EventLog, ledger: Ledger, resuming: boolean, mode: "fake" | "real", config: PbmConfig, previousPid: number | undefined, warnings: readonly string[]): void {
  const started = (late: boolean): void => {
    events.append("night.started", {
      ...(late ? recoveredData(ledger.startedAt) : {}),
      mode,
      ...(warnings.length > 0 ? { warnings } : {}),
      fake: mode === "fake",
      baseSha: ledger.baseSha,
      configHash: ledger.configHash,
      deadlineAt: ledger.deadlineAt,
      caps: { maxBugs: config.night.maxBugs, maxFixAttempts: config.night.maxFixAttempts, maxDraftPrs: config.night.maxDraftPrs },
    });
  };
  if (!resuming) {
    started(false);
    return;
  }
  const seen = readEvents(events.file);
  const last = seen[seen.length - 1];
  if (last === undefined) {
    // A kill between the ledger and its first event: the first event is still the one that says what kind of night this is.
    started(true);
    return;
  }
  const open = ledger.backlog.find((bug) => {
    const state = ledger.bugs[bug.key]?.state;
    return state !== undefined && state !== "queued" && !isTerminal(state);
  });
  events.append("night.resumed", {
    lastSeq: last.seq,
    gapMs: Math.max(0, Date.now() - Date.parse(last.ts)),
    // The process the ledger lists last is the one that was running, also when it died before it logged anything.
    previousPid: previousPid ?? last.pid,
    bugsDone: ledger.backlog.filter((bug) => isTerminal(ledger.bugs[bug.key]?.state ?? "queued")).length,
    ...(open === undefined ? {} : { currentBug: open.key }),
  });
}
