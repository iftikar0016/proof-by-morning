import { join } from "node:path";
import { setTimeout as sleepFor } from "node:timers/promises";
import { isTransientModelError, modelErrorHttpStatus } from "@future-agi/omega-core";
import type { ModelProvider, ModelRequest, ModelResponse, ModelUsage } from "@future-agi/omega-core";
import type { PbmConfig } from "../config/schema.js";
import { logCapOnce } from "../log/events.js";
import type { EventLog } from "../log/events.js";
import { readMemo, writeMemo } from "../state/memo.js";
import { hashCanonical } from "../state/hash.js";
import type { LedgerStore } from "../state/ledger.js";
import type { Ledger } from "../types.js";
import { attemptOfInput } from "./input.js";
import { unusableMarker } from "./marker.js";
import type { UnusableReason } from "./marker.js";
import { parseAgentJson, parseStrictAgentJson, reporterOutputSchema, reviewerOutputSchema, triageOutputSchema } from "./schemas.js";
import { containsSecret, redactSecrets } from "./secrets.js";
import { REPORTER_AGENT_ID, REVIEWER_AGENT_ID, TRIAGE_AGENT_ID } from "./specs.js";

/**
 * The one place every model call of the three agents goes through (SPEC 5.7): memo of usable answers, cap check,
 * counter raised before the call, retries through an outage, usability check with one fresh retry, spend from every
 * billed response. It wraps any Omega model provider and exposes `generate` only, so every request is non-streaming.
 */

/** The API refused the key (401 or 403). The night stops: a bad or revoked key does not fix itself (SPEC 9.3). */
export class ProviderAuthError extends Error {
  readonly status: number;

  constructor(status: number, detail?: string) {
    super(detail ?? `the model API refused the key (HTTP ${status})`);
    this.name = "ProviderAuthError";
    this.status = status;
  }
}

/** The model API stayed down for the whole retry budget (or until the night's deadline). The driver pauses (SPEC 9.3). */
export class TransientOutageError extends Error {
  readonly lastStatus: number | undefined;
  readonly requests: number;
  readonly waitedMs: number;

  constructor(lastStatus: number | undefined, requests: number, waitedMs: number) {
    super(
      `the model API did not recover: ${lastStatus === undefined ? "network error" : `HTTP ${lastStatus}`} after ${requests} request(s) and ${Math.round(waitedMs / 1000)} s of waiting`,
    );
    this.name = "TransientOutageError";
    this.lastStatus = lastStatus;
    this.requests = requests;
    this.waitedMs = waitedMs;
  }
}

export interface Clock {
  now(): number;
  /** Resolves after `ms`; rejects when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: async (ms, signal) => {
    await sleepFor(ms, undefined, signal === undefined ? undefined : { signal });
  },
};

export type CapCheck = { readonly hit: false } | { readonly hit: true; readonly cap: string; readonly detail: string };

/** What the cap check is told about the call about to be made. */
export interface CallEstimate {
  /**
   * The most this call could cost, plus the most every call that was started and not settled could cost (those of
   * other calls in flight, and those a crash left behind): the sum is held against the spend cap.
   */
  readonly worstCaseUsd: number;
}

/** Decides from the ledger as it is now, inside the ledger's own serialised update, so two calls cannot both pass. */
export type CheckCaps = (ledger: Ledger, call: CallEstimate) => CapCheck;

/** `agents.maxCallsPerNight`, and `spend.maxUsdPerNight` against agents + Tirion spend plus the worst case of this call. */
export function defaultCheckCaps(config: Pick<PbmConfig, "agents" | "spend">): CheckCaps {
  return (ledger, call) => {
    if (ledger.counters.agentCalls >= config.agents.maxCallsPerNight) {
      return { hit: true, cap: "agents.maxCallsPerNight", detail: `${ledger.counters.agentCalls} of ${config.agents.maxCallsPerNight} model calls used` };
    }
    const spent = committedUsd(ledger, { withAgentReservations: false });
    if (!(spent + call.worstCaseUsd <= config.spend.maxUsdPerNight)) {
      return { hit: true, cap: "spend.maxUsdPerNight", detail: `$${spent.toFixed(4)} spent, calls under way could cost $${call.worstCaseUsd.toFixed(4)} more` };
    }
    return { hit: false };
  };
}

/** The sum of the saved reservations (USD). An entry that is not a plain non-negative number counts as unbounded. */
export function reservedAgentUsd(ledger: Ledger, exceptCallId?: string): number {
  let sum = 0;
  for (const [id, value] of Object.entries(ledger.counters.agentReserved ?? {})) {
    if (id !== exceptCallId) {
      sum += typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : Infinity;
    }
  }
  return sum;
}

/** The sum of the saved Tirion reservations (USD), not counting the one under `exceptKey`. A damaged entry counts as unbounded. */
export function reservedTirionUsd(ledger: Ledger, exceptKey?: string): number {
  let sum = 0;
  for (const [id, value] of Object.entries(ledger.counters.tirionReserved ?? {})) {
    if (id !== exceptKey) {
      sum += typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : Infinity;
    }
  }
  return sum;
}

/**
 * What the night has spent or may still have to pay (USD): agents and Tirion as measured, plus every saved reservation of a
 * Tirion call, and, unless `withAgentReservations` is false (the provider adds the call under way itself), those of model calls.
 * The one place that adds money up for every cap check.
 */
export function committedUsd(ledger: Ledger, options: { readonly withAgentReservations?: boolean; readonly exceptTirionKey?: string } = {}): number {
  const agents = options.withAgentReservations === false ? 0 : reservedAgentUsd(ledger);
  return ledger.counters.spendUsd.agents + ledger.counters.spendUsd.tirion + agents + reservedTirionUsd(ledger, options.exceptTirionKey);
}

/** `ok`, or why an answer text cannot be used. `stale`: a reviewer answer for another attempt. */
export type UsableCheck = (text: string, request: ModelRequest) => "ok" | "invalid" | "stale";

/** The text of the last user message: the input our code built for the agent. */
export function inputTextOf(request: ModelRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const message = request.messages[i];
    if (message !== undefined && message.role === "user") {
      return contentText(message.content);
    }
  }
  return "";
}

function contentText(content: ModelResponse["content"]): string {
  if (typeof content === "string") {
    return content;
  }
  return content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

export const DEFAULT_CHECKS: Readonly<Record<string, UsableCheck>> = {
  [TRIAGE_AGENT_ID]: (text) => (parseAgentJson(text, triageOutputSchema).ok ? "ok" : "invalid"),
  [REPORTER_AGENT_ID]: (text) => (parseAgentJson(text, reporterOutputSchema).ok ? "ok" : "invalid"),
  [REVIEWER_AGENT_ID]: (text, request) => {
    // Strict: the whole answer is one object. A quoted answer before the real one must not be the one that counts.
    const parsed = parseStrictAgentJson(text, reviewerOutputSchema);
    if (!parsed.ok) {
      return "invalid";
    }
    // The attempt comes from the trusted first line of our own input, never from text inside a frame.
    const expected = attemptOfInput(inputTextOf(request));
    return expected !== undefined && parsed.value.attempt === expected ? "ok" : "stale";
  },
};

export interface MeteredMemoOptions {
  /** The provider that makes the real requests. Only its `generate` is used. */
  readonly inner: ModelProvider;
  /** The id agents name in `model`. Default: the inner provider's id. */
  readonly id?: string;
  readonly ledger: LedgerStore;
  readonly events: EventLog;
  /** `.pbm/nights/<id>/model-memo` */
  readonly memoDir: string;
  readonly config: Pick<PbmConfig, "agents" | "outage" | "spend">;
  /** Default: `defaultCheckCaps(config)`. Task 14 swaps in the shared caps module. */
  readonly checkCaps?: CheckCaps;
  readonly clock?: Clock;
  /** The secret values to keep out of errors and events, read at the moment they are needed. */
  readonly secrets?: () => readonly string[];
  /** What else a memo depends on (model id, effort, max tokens). Part of the memo key. */
  readonly settings?: Readonly<Record<string, unknown>>;
  /** Per agent id; default: `DEFAULT_CHECKS`. An agent without a check cannot be called. */
  readonly checks?: Readonly<Record<string, UsableCheck>>;
}

const FIRST_DELAY_MS = 5_000;
const MAX_DELAY_MS = 120_000;
/** Longest answer text kept in a memo and handed on. */
const MAX_ANSWER_CHARS = 200_000;

/** Waits between requests during an outage (SPEC 9.3): 5 s, doubling, at most 2 minutes. */
export function outageDelayMs(retryIndex: number): number {
  return Math.min(FIRST_DELAY_MS * 2 ** Math.min(retryIndex, 20), MAX_DELAY_MS);
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function estimateInputTokens(request: ModelRequest): number {
  // Deliberately high: two characters a token. Used for the worst case, never as a bill.
  return Math.ceil(JSON.stringify([request.agent.instructions, request.messages]).length / 2);
}

/**
 * What a response cost, or undefined when its usage is not usable. Reasoning tokens are output. Cache reads are
 * charged at the full input price and cache writes at 25% (5 minutes) or 100% (1 hour) more: never under-counting.
 */
export function usageCostUsd(usage: ModelUsage | undefined, pricing: PbmConfig["agents"]["pricing"]): number | undefined {
  if (usage === undefined || !finiteNonNegative(usage.inputTokens) || !finiteNonNegative(usage.outputTokens)) {
    return undefined;
  }
  const reasoning = usage.reasoningTokens === undefined ? 0 : usage.reasoningTokens;
  const write = usage.cacheWriteInputTokens === undefined ? 0 : usage.cacheWriteInputTokens;
  const write1h = usage.cacheWrite1hInputTokens === undefined ? 0 : usage.cacheWrite1hInputTokens;
  if (!finiteNonNegative(reasoning) || !finiteNonNegative(write) || !finiteNonNegative(write1h)) {
    return undefined;
  }
  const surcharge = Math.max(0, write - write1h) * 0.25 + write1h * 1.0;
  const input = (usage.inputTokens + surcharge) * pricing.inputUsdPerMTok;
  const output = (usage.outputTokens + reasoning) * pricing.outputUsdPerMTok;
  return (input + output) / 1_000_000;
}

interface Memoised {
  readonly text: string;
}

function isMemoised(value: unknown): value is Memoised {
  return value !== null && typeof value === "object" && typeof (value as { text?: unknown }).text === "string";
}

/** What one logical call has used so far; filled in as it goes, so a call that ends in an error still reports it. */
interface Tally {
  requests: number;
  waitedMs: number;
  costUsd: number;
}

type Attempt =
  | { readonly kind: "capped"; readonly cap: string; readonly detail: string }
  | { readonly kind: "rejected" }
  | { readonly kind: "answer"; readonly response: ModelResponse; readonly text: string; readonly usageReported: boolean };

export class MeteredMemoProvider implements ModelProvider {
  readonly id: string;
  readonly supports: ModelProvider["supports"];
  private readonly options: MeteredMemoOptions;
  private readonly clock: Clock;
  private readonly checkCaps: CheckCaps;
  private readonly checks: Readonly<Record<string, UsableCheck>>;

  constructor(options: MeteredMemoOptions) {
    this.options = options;
    this.id = options.id ?? options.inner.id;
    this.supports = options.inner.supports;
    this.clock = options.clock ?? systemClock;
    this.checkCaps = options.checkCaps ?? defaultCheckCaps(options.config);
    this.checks = options.checks ?? DEFAULT_CHECKS;
  }

  private secrets(): readonly string[] {
    return this.options.secrets?.() ?? [];
  }

  /** An error safe to throw on: no key in its text, none in a `cause` or a property. */
  private sanitized(error: unknown): Error {
    const raw = error instanceof Error ? error.message : String(error);
    const out = new Error(redactSecrets(raw, this.secrets()).slice(0, 2000));
    out.name = error instanceof Error ? redactSecrets(error.name, this.secrets()) : "Error";
    return out;
  }

  private memoKey(request: ModelRequest): string {
    return hashCanonical({
      v: 1,
      agentId: request.agent.id,
      model: request.agent.model,
      instructions: request.agent.instructions,
      provider: this.id,
      settings: this.options.settings ?? {},
      modalities: request.modalities,
      toolChoice: request.toolChoice ?? null,
      messages: request.messages.map((m) => ({
        role: m.role,
        content: m.content,
        name: m.name ?? null,
      })),
    });
  }

  private async readHit(file: string, key: string, request: ModelRequest, check: UsableCheck): Promise<string | undefined> {
    let stored: unknown;
    try {
      stored = await readMemo(file, key);
    } catch {
      return undefined; // unreadable: a miss, the call is made again
    }
    if (!isMemoised(stored) || stored.text.length > MAX_ANSWER_CHARS) {
      return undefined;
    }
    // A memo is a claim, not an answer: it must still pass the check for this very request.
    return check(stored.text, request) === "ok" && !containsSecret(stored.text, this.secrets()) ? stored.text : undefined;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const agentId = request.agent.id;
    const check = this.checks[agentId];
    if (check === undefined) {
      throw new Error(`no answer check is defined for agent "${agentId}"`);
    }
    if (request.tools.length > 0) {
      throw new Error(`agent "${agentId}" must have no tools, but the request offers ${request.tools.length}`);
    }
    const key = this.memoKey(request);
    const file = join(this.options.memoDir, `${key}.json`);
    const hit = await this.readHit(file, key, request, check);
    if (hit !== undefined) {
      this.options.events.append("agent.call", { agent: agentId, memo: true, requests: 0, costUsd: 0 });
      return { content: hit };
    }

    const tally: Tally = { requests: 0, waitedMs: 0, costUsd: 0 };
    const report = (extra: Record<string, unknown>): void => {
      this.options.events.append("agent.call", { agent: agentId, requests: tally.requests, waitedMs: tally.waitedMs, costUsd: tally.costUsd, ...extra });
    };
    let reason: UnusableReason = "invalid";
    let tries = 0;
    try {
      while (tries < 2) {
        tries += 1;
        const attempt = await this.attempt(request, agentId, tally);
        if (attempt.kind === "capped") {
          logCapOnce(this.options.events, attempt.cap, attempt.detail, { data: { agent: agentId } });
          if (tally.requests > 0) {
            // Something was sent and billed before the cap stopped the call (the first try, or a request that timed out):
            // it is reported even though the call did not finish.
            report({ tries: tries > 1 ? tries - 1 : 1, usable: false, endedBy: "capped" });
          }
          if (tries > 1) {
            this.options.events.append("agent.unusable", { agent: agentId, reason, tries: tries - 1 });
          }
          return { content: unusableMarker("capped") };
        }
        if (attempt.kind === "rejected") {
          reason = "rejected";
          break;
        }
        const verdict = this.judge(attempt.response, attempt.text, request, check);
        if (verdict === "ok") {
          try {
            await writeMemo(file, key, { text: attempt.text });
          } catch {
            // The memo only saves a later call: an answer that was paid for is not thrown away because it cannot be kept.
          }
          report({ usageReported: attempt.usageReported, tries, usable: true });
          return { content: attempt.text };
        }
        reason = verdict;
      }
    } catch (error) {
      if (tally.requests > 0) {
        report({ tries, usable: false, endedBy: "error" });
      }
      throw error;
    }
    report({ tries, usable: false });
    this.options.events.append("agent.unusable", { agent: agentId, reason, tries });
    return { content: unusableMarker(reason) };
  }

  /** Why an answer cannot be used, or `ok`. Reads the provider's own signals first: only they tell a refusal from prose. */
  private judge(response: ModelResponse, text: string, request: ModelRequest, check: UsableCheck): "ok" | UnusableReason {
    if (response.decline !== undefined) {
      return "refusal";
    }
    if (response.truncation !== undefined) {
      return "cut_off";
    }
    if ((response.toolCalls?.length ?? 0) > 0 || response.handoff !== undefined) {
      return "invalid"; // agents have no tools and no one to hand over to
    }
    if (text.length > MAX_ANSWER_CHARS || containsSecret(text, this.secrets())) {
      return "invalid";
    }
    return check(text, request);
  }

  /**
   * One logical call (SPEC 5.7 steps 2, 3 and 5). The cap is checked and the counter raised in one update of the
   * ledger, which runs one at a time: two calls at the same moment cannot both see room for one. The same update
   * saves a reservation of the call's worst case, so a kill before the answer is recorded leaves it in the ledger,
   * where it is counted against the spend cap from then on.
   */
  private async attempt(request: ModelRequest, agentId: string, tally: Tally): Promise<Attempt> {
    const { agents, outage } = this.options.config;
    const pricing = agents.pricing;
    const worstCaseUsd =
      (estimateInputTokens(request) * pricing.inputUsdPerMTok + agents.maxTokens * pricing.outputUsdPerMTok) / 1_000_000;

    const decision: { capped: CapCheck; deadlineAt: string; callId: string } = { capped: { hit: false }, deadlineAt: "", callId: "" };
    await this.options.ledger.update((ledger) => {
      decision.deadlineAt = ledger.deadlineAt;
      const verdict = this.checkCaps(ledger, { worstCaseUsd: worstCaseUsd + reservedAgentUsd(ledger) });
      if (verdict.hit) {
        decision.capped = verdict;
        return ledger;
      }
      const calls = ledger.counters.agentCalls + 1;
      decision.callId = `call-${calls}`;
      return {
        ...ledger,
        counters: {
          ...ledger.counters,
          agentCalls: calls,
          agentRequests: ledger.counters.agentRequests + 1,
          agentReserved: { ...ledger.counters.agentReserved, [decision.callId]: worstCaseUsd },
        },
      };
    });
    if (decision.capped.hit) {
      return { kind: "capped", cap: decision.capped.cap, detail: decision.capped.detail };
    }

    tally.requests += 1; // the first request is counted in the ledger already
    const settled = { done: false };
    try {
      return await this.send(request, agentId, tally, {
        budgetMs: outage.budgetMinutes * 60_000,
        deadlineMs: Date.parse(decision.deadlineAt),
        worstCaseUsd,
        callId: decision.callId,
        settled,
      });
    } finally {
      if (!settled.done) {
        try {
          await this.settle(decision.callId, 0);
        } catch {
          // The reservation stays in the ledger and counts at its worst case: the safe side.
        }
      }
    }
  }

  /** Replaces a call's reservation by what it really cost. */
  private async settle(callId: string, costUsd: number): Promise<void> {
    await this.options.ledger.update((ledger) => {
      const rest = Object.fromEntries(Object.entries(ledger.counters.agentReserved ?? {}).filter(([id]) => id !== callId));
      return {
        ...ledger,
        counters: {
          ...ledger.counters,
          agentReserved: rest,
          spendUsd: { ...ledger.counters.spendUsd, agents: ledger.counters.spendUsd.agents + costUsd },
        },
      };
    });
  }

  /** Adds to the agents' spend without touching the reservation: a request that may have been billed although it failed. */
  private async addSpend(costUsd: number): Promise<void> {
    await this.options.ledger.update((ledger) => ({
      ...ledger,
      counters: { ...ledger.counters, spendUsd: { ...ledger.counters.spendUsd, agents: ledger.counters.spendUsd.agents + costUsd } },
    }));
  }

  /**
   * What a request is charged when it does not come back with a 2xx answer (SPEC 5.7 step 5):
   * - sent, then aborted by our side (a step timeout, SIGINT), or sent and timed out waiting for the response: the API
   *   may have generated, and bills what it generated, so the call's worst case is charged;
   * - answered with an error status (4xx, 429, 5xx), refused or unreachable (connection refused, DNS, connect time-out),
   *   aborted before it was sent, or aborted while waiting between requests: nothing is charged.
   */
  private async send(
    request: ModelRequest,
    agentId: string,
    tally: Tally,
    call: { budgetMs: number; deadlineMs: number; worstCaseUsd: number; callId: string; settled: { done: boolean } },
  ): Promise<Attempt> {
    let outageStart: number | undefined;
    let chargedTimeouts = 0;
    const aborted = (): boolean => request.signal?.aborted === true;
    for (let retry = 0; ; retry += 1) {
      let response: ModelResponse;
      if (aborted()) {
        throw this.sanitized(request.signal?.reason ?? new Error("aborted")); // not sent: nothing to charge
      }
      try {
        response = await this.options.inner.generate(request);
      } catch (error) {
        if (aborted() && statusOf(error) === undefined) {
          // Sent, and then cut off by us: the API may bill it, and nobody can tell what it generated.
          await this.settle(call.callId, call.worstCaseUsd);
          call.settled.done = true;
          tally.costUsd += call.worstCaseUsd;
          throw this.sanitized(error);
        }
        const failure = classify(error);
        if (failure === "auth") {
          // Our own error (a key that is not set) keeps its words; a status from the API gets the fixed text, never the API's.
          throw error instanceof ProviderAuthError
            ? new ProviderAuthError(error.status, redactSecrets(error.message, this.secrets()))
            : new ProviderAuthError(authStatusOf(error));
        }
        if (failure === "rejected") {
          return { kind: "rejected" };
        }
        if (failure === "fatal") {
          throw this.sanitized(error);
        }
        if (failure.timedOut) {
          await this.addSpend(call.worstCaseUsd);
          tally.costUsd += call.worstCaseUsd;
          chargedTimeouts += 1;
        }
        const now = this.clock.now();
        outageStart ??= now;
        const limit = Math.min(outageStart + call.budgetMs, Number.isNaN(call.deadlineMs) ? Infinity : call.deadlineMs);
        const delay = Math.min(outageDelayMs(retry), limit - now);
        if (delay <= 0) {
          throw new TransientOutageError(failure.status, tally.requests, tally.waitedMs);
        }
        this.options.events.append("provider.waiting", {
          who: `agent:${agentId}`,
          status: failure.status ?? "network",
          attempt: retry + 1,
          delayMs: delay,
          waitedMs: tally.waitedMs,
        });
        try {
          await this.clock.sleep(delay, request.signal);
        } catch (sleepError) {
          throw this.sanitized(sleepError);
        }
        tally.waitedMs += delay;
        // A request that timed out was charged, so the money may be gone: look at the caps again before sending another.
        const stopped: { verdict: CapCheck } = { verdict: { hit: false } };
        await this.options.ledger.update((ledger) => {
          if (chargedTimeouts > 0) {
            const verdict = this.checkCaps(ledger, { worstCaseUsd: call.worstCaseUsd + reservedAgentUsd(ledger, call.callId) });
            if (verdict.hit) {
              stopped.verdict = verdict;
              return ledger;
            }
          }
          return { ...ledger, counters: { ...ledger.counters, agentRequests: ledger.counters.agentRequests + 1 } };
        });
        if (stopped.verdict.hit) {
          return { kind: "capped", cap: stopped.verdict.cap, detail: stopped.verdict.detail };
        }
        tally.requests += 1;
        continue;
      }

      // A 2xx answer is billed whatever it holds, a refusal or a cut-off one included. Usage that is missing or
      // not a plain number is charged at the call's worst case.
      const reported = usageCostUsd(response.usage, this.options.config.agents.pricing);
      const costUsd = reported ?? call.worstCaseUsd;
      tally.costUsd += costUsd;
      await this.settle(call.callId, costUsd);
      call.settled.done = true;
      return { kind: "answer", response, text: contentText(response.content), usageReported: reported !== undefined };
    }
  }
}

type Failure = "auth" | "rejected" | "fatal" | { readonly status: number | undefined; readonly timedOut: boolean };

/** Codes of errors that happen before a request is sent: nothing was generated, so nothing is billed. */
const NOT_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"]);
const WAITING_CODES = new Set(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

/** Every error along the `cause` chain (at most 8, no loops). */
function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current !== undefined && current !== null && chain.length < 8 && !chain.includes(current)) {
    chain.push(current);
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return chain;
}

/**
 * True when the request was sent and the answer did not come in time: a `TimeoutError` (Omega's call limit, an abort
 * signal's time-out) or undici's headers/body time-out, with no sign anywhere in the chain that the connection was
 * never made. A connect time-out or a refused connection is not this.
 */
export function timedOutWaitingForResponse(error: unknown): boolean {
  const chain = causeChain(error).filter((e): e is object => typeof e === "object");
  const code = (e: object): unknown => (e as { code?: unknown }).code;
  if (chain.some((e) => typeof code(e) === "string" && NOT_SENT_CODES.has(code(e) as string))) {
    return false;
  }
  return chain.some((e) => (e as { name?: unknown }).name === "TimeoutError" || (typeof code(e) === "string" && WAITING_CODES.has(code(e) as string)));
}

function statusOf(error: unknown): number | undefined {
  if (error instanceof ProviderAuthError) {
    return error.status;
  }
  return modelErrorHttpStatus(error);
}

function authStatusOf(error: unknown): number {
  const status = statusOf(error);
  return status === 401 || status === 403 ? status : 401;
}

/** Sorts a failed request: the key was refused, the request was refused for good, an outage (retry), or a bug (throw). */
function classify(error: unknown): Failure {
  const status = statusOf(error);
  if (error instanceof ProviderAuthError || status === 401 || status === 403) {
    return "auth";
  }
  if (status !== undefined) {
    return status === 408 || status === 429 || status >= 500 ? { status, timedOut: false } : "rejected";
  }
  const timedOut = timedOutWaitingForResponse(error);
  return timedOut || isTransientModelError(error) ? { status: undefined, timedOut } : "fatal";
}
