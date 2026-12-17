import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider, ModelRequest, ModelResponse, OmegaAgent } from "@future-agi/omega-core";
import { configSchema } from "../../src/config/schema.js";
import type { PbmConfig } from "../../src/config/schema.js";
import { MeteredMemoProvider } from "../../src/agents/provider.js";
import type { CheckCaps, Clock } from "../../src/agents/provider.js";
import { reviewerAgent, triageAgent } from "../../src/agents/specs.js";
import { EventLog, readEvents } from "../../src/log/events.js";
import { LedgerStore } from "../../src/state/ledger.js";
import type { Ledger, PbmEvent } from "../../src/types.js";

export const NIGHT = "2026-12-18";
export const START_MS = Date.parse("2026-12-18T22:00:00.000Z");
export const DEADLINE = "2026-12-19T06:30:00.000Z";
export const TEST_KEY = "sk-ant-test-0123456789abcdef";

export function makeConfig(overrides: { agents?: Record<string, unknown>; spend?: Record<string, unknown>; outage?: Record<string, unknown> } = {}): PbmConfig {
  return configSchema.parse({
    target: { repoPath: "x", github: { owner: "o", repo: "r" } },
    // The metering tests count with a priced, large model whatever the defaults of the config are.
    agents: { model: "claude-opus-5-5", maxTokens: 32000, pricing: { inputUsdPerMTok: 4, outputUsdPerMTok: 20 }, ...overrides.agents },
    ...(overrides.spend === undefined ? {} : { spend: overrides.spend }),
    ...(overrides.outage === undefined ? {} : { outage: overrides.outage }),
  });
}

export function makeLedger(): Ledger {
  return {
    version: 1,
    nightId: NIGHT,
    configHash: "h",
    baseSha: "abc",
    phase: "bugs",
    startedAt: "2026-12-18T22:00:00.000Z",
    deadlineAt: DEADLINE,
    backlog: [],
    bugs: { "gh-1": { key: "gh-1", state: "checking", attempts: 1, vetoes: 0, updatedAt: "t0" } },
    counters: {
      tirionCalls: 0,
      agentCalls: 0,
      agentRequests: 0,
      prsOpened: 0,
      spendUsd: { agents: 0, tirion: 0, tirionUnmeasuredCalls: 0 },
    },
    processes: [],
  };
}

/** A clock that never waits: `sleep` moves the time forward and records the delay. */
export class FakeClock implements Clock {
  time = START_MS;
  readonly sleeps: number[] = [];
  now(): number {
    return this.time;
  }
  sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    this.time += ms;
    return Promise.resolve();
  }
}

export type Step = ModelResponse | Error | ((request: ModelRequest) => ModelResponse | Promise<ModelResponse>);

/** An inner provider that answers from a list (the last entry repeats), and remembers every request. */
export class StubInner implements ModelProvider {
  readonly id = "stub";
  readonly supports = ["text" as const];
  readonly requests: ModelRequest[] = [];
  private readonly steps: Step[];
  /** What the ledger said at the moment each request arrived. */
  readonly onRequest: ((request: ModelRequest) => void | Promise<void>)[] = [];

  constructor(steps: Step[]) {
    this.steps = steps;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    for (const hook of this.onRequest) {
      await hook(request);
    }
    const index = Math.min(this.requests.length - 1, this.steps.length - 1);
    const step = this.steps[index];
    if (step === undefined) {
      throw new Error("stub has no answer");
    }
    if (step instanceof Error) {
      throw step;
    }
    return typeof step === "function" ? step(request) : step;
  }
}

export function httpError(status: number, message = `HTTP ${status}`): Error {
  return Object.assign(new Error(message), { status });
}

export function networkError(): Error {
  return Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
}

export const USAGE = { inputTokens: 1000, outputTokens: 500 };
/** Cost of USAGE at the default prices: 1000 x $4 + 500 x $20 per million. */
export const USAGE_COST = 0.014;

export function answer(text: string, extra: Partial<ModelResponse> = {}): ModelResponse {
  return { content: text, usage: USAGE, ...extra };
}

export const TRIAGE_JSON = JSON.stringify({ duplicates: [], severity: { "gh-1": "low" }, notes: {} });

export function reviewJson(attempt: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ attempt, veto: false, capturesReportedBug: true, specialCasesTest: false, reason: "ok", ...extra });
}

/** A request as Omega builds it for an agent step: the instructions, then the step input. */
export function requestFor(agent: OmegaAgent, input: string, extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: agent.spec,
    messages: [
      { role: "system", content: agent.spec.instructions },
      { role: "user", content: input },
    ],
    tools: [],
    modalities: ["text"],
    ...extra,
  };
}

export const triageRequest = (input = "candidates"): ModelRequest => requestFor(triageAgent("stub"), input);
export const reviewRequest = (attempt: number, body = "data"): ModelRequest => requestFor(reviewerAgent("stub"), `PBM-ATTEMPT: ${attempt}\n\n${body}\n`);

export interface Rig {
  readonly dir: string;
  readonly memoDir: string;
  readonly config: PbmConfig;
  readonly ledger: LedgerStore;
  readonly events: EventLog;
  readonly clock: FakeClock;
  readonly provider: MeteredMemoProvider;
  readonly inner: StubInner;
  readLedger(): Promise<Ledger>;
  readEvents(): PbmEvent[];
  memoFiles(): string[];
}

export interface RigOptions {
  readonly config?: PbmConfig;
  readonly checkCaps?: CheckCaps;
  readonly secrets?: () => readonly string[];
  readonly clock?: FakeClock;
  /** Reuse an earlier rig's night folder: a second process over the same files. */
  readonly dir?: string;
  readonly settings?: Record<string, unknown>;
}

export async function makeRig(dir: string, steps: Step[], options: RigOptions = {}): Promise<Rig> {
  const config = options.config ?? makeConfig();
  const clock = options.clock ?? new FakeClock();
  const ledger = new LedgerStore(dir);
  if ((await ledger.load(NIGHT)) === undefined) {
    await ledger.create(makeLedger());
  }
  const eventsFile = join(dir, "nights", NIGHT, "events.jsonl");
  const events = EventLog.open(eventsFile, { nightId: NIGHT, now: () => new Date(clock.now()) });
  const memoDir = join(dir, "nights", NIGHT, "model-memo");
  const inner = new StubInner(steps);
  const provider = new MeteredMemoProvider({
    inner,
    id: "stub",
    ledger,
    events,
    memoDir,
    config,
    clock,
    ...(options.checkCaps === undefined ? {} : { checkCaps: options.checkCaps }),
    ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
    ...(options.settings === undefined ? {} : { settings: options.settings }),
  });
  return {
    dir,
    memoDir,
    config,
    ledger,
    events,
    clock,
    provider,
    inner,
    readLedger: async () => {
      const fresh = new LedgerStore(dir);
      const loaded = await fresh.load(NIGHT);
      if (loaded === undefined) {
        throw new Error("no ledger");
      }
      return loaded;
    },
    readEvents: () => readEvents(eventsFile),
    memoFiles: () => {
      try {
        return readdirSync(memoDir).filter((f) => f.endsWith(".json"));
      } catch {
        return [];
      }
    },
  };
}
