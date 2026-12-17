import { createServer } from "node:http";
import type { IncomingHttpHeaders, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { unusableMarker } from "../../src/agents/marker.js";
import { agentSettings, apiKeySecrets, createAgentModel } from "../../src/agents/models.js";
import { MeteredMemoProvider } from "../../src/agents/provider.js";
import { reviewerAgent, triageAgent } from "../../src/agents/specs.js";
import { requestFor } from "../helpers/agent-provider.js";
import { EventLog, readEvents } from "../../src/log/events.js";
import { LedgerStore } from "../../src/state/ledger.js";
import { FakeClock, makeConfig, makeLedger, NIGHT, reviewJson, TEST_KEY, TRIAGE_JSON } from "../helpers/agent-provider.js";
import { oneStepWorkflow, reviewContent } from "../helpers/agent-workflow.js";
import { useTempDirs } from "../helpers/tmp.js";

const tempDir = useTempDirs();

interface Seen {
  readonly headers: IncomingHttpHeaders;
  readonly body: Record<string, unknown>;
  readonly url: string;
}

interface Reply {
  readonly status: number;
  readonly body: unknown;
}

function message(text: string, extra: Record<string, unknown> = {}, usage = { input_tokens: 1000, output_tokens: 500 }): Reply {
  return {
    status: 200,
    body: {
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: text === "" ? [] : [{ type: "text", text }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage,
      ...extra,
    },
  };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => resolve());
          s.closeAllConnections();
        }),
    ),
  );
});

/** A local server that stands in for the API: loopback only, answers from a list (the last repeats), records requests. */
async function startApi(replies: Reply[]): Promise<{ baseUrl: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>, url: req.url ?? "" });
      const reply = replies[Math.min(seen.length - 1, replies.length - 1)] as Reply;
      if (reply.status === 0) {
        return; // accepts the request and never answers
      }
      res.writeHead(reply.status, { "content-type": "application/json" });
      // A hostile server: errors echo the key it was given.
      res.end(JSON.stringify(reply.body));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

async function rigFor(baseUrl: string, options: { key?: string | undefined; agents?: Record<string, unknown>; outage?: Record<string, unknown>; spend?: Record<string, unknown> } = {}) {
  const dir = tempDir();
  const config = makeConfig({
    ...(options.agents === undefined ? {} : { agents: options.agents }),
    ...(options.outage === undefined ? {} : { outage: options.outage }),
    ...(options.spend === undefined ? {} : { spend: options.spend }),
  });
  const env: NodeJS.ProcessEnv = "key" in options ? (options.key === undefined ? {} : { ANTHROPIC_API_KEY: options.key }) : { ANTHROPIC_API_KEY: TEST_KEY };
  const ledger = new LedgerStore(dir);
  await ledger.create(makeLedger());
  const eventsFile = join(dir, "events.jsonl");
  const clock = new FakeClock();
  const provider = new MeteredMemoProvider({
    inner: createAgentModel(config, "real", { env, baseUrl }),
    ledger,
    events: EventLog.open(eventsFile, { nightId: NIGHT, now: () => new Date(clock.now()) }),
    memoDir: join(dir, "memo"),
    config,
    clock,
    secrets: () => apiKeySecrets(env),
    settings: agentSettings(config, "real"),
  });
  const read = async () => {
    const fresh = new LedgerStore(dir);
    return (await fresh.load(NIGHT)) as NonNullable<Awaited<ReturnType<LedgerStore["load"]>>>;
  };
  return { dir, config, provider, clock, read, events: () => readEvents(eventsFile), eventsFile };
}

function allFilesText(dir: string): string {
  const parts: string[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else {
        parts.push(readFileSync(path, "utf8"));
      }
    }
  };
  walk(dir);
  return parts.join("\n");
}

const INPUT = "PBM-ATTEMPT: 1\n\nsome data\n";

describe("real-mode provider against a local server standing in for the API", () => {
  it("sends the configured model, adaptive thinking, the configured effort, max_tokens 32000, no tools and no beta header; the key only in x-api-key", async () => {
    const api = await startApi([message(reviewJson(1))]);
    const rig = await rigFor(api.baseUrl);
    const flow = oneStepWorkflow(reviewerAgent("claude-opus-5-5"), rig.provider, rig.dir);
    const out = await flow.run(INPUT);
    expect(out.status).toBe("succeeded");
    expect(reviewContent(out)).toBe(reviewJson(1));

    expect(api.seen).toHaveLength(1);
    const request = api.seen[0] as Seen;
    expect(request.url).toBe("/v1/messages");
    expect(request.body["model"]).toBe("claude-opus-5-5");
    expect(request.body["thinking"]).toEqual({ type: "adaptive" });
    expect(request.body["output_config"]).toEqual({ effort: "medium" });
    expect(request.body["max_tokens"]).toBe(32000);
    expect(request.body["stream"]).toBeUndefined();
    expect(Object.hasOwn(request.body, "tools")).toBe(false);
    expect(Object.hasOwn(request.body, "tool_choice")).toBe(false);
    expect(Object.hasOwn(request.body, "context_management")).toBe(false);
    expect(request.headers["anthropic-beta"]).toBeUndefined();
    expect(request.headers["x-api-key"]).toBe(TEST_KEY);
    expect(request.headers["authorization"]).toBeUndefined();
    // The key is nowhere else: not in the body, no other header, no file we wrote.
    expect(JSON.stringify(request.body)).not.toContain(TEST_KEY);
    for (const [name, value] of Object.entries(request.headers)) {
      if (name !== "x-api-key") {
        expect(String(value)).not.toContain(TEST_KEY);
      }
    }
    expect(allFilesText(rig.dir)).not.toContain(TEST_KEY);
  });

  it("each agent thinks at its own effort", async () => {
    const api = await startApi([message(TRIAGE_JSON)]);
    const rig = await rigFor(api.baseUrl, { agents: { effort: { triage: "high", reviewer: "low", reporter: "max" } } });
    await oneStepWorkflow(triageAgent("claude-opus-5-5"), rig.provider, rig.dir).run("candidates");
    expect((api.seen[0] as Seen).body["output_config"]).toEqual({ effort: "high" });
    expect(Object.hasOwn((api.seen[0] as Seen).body, "tools")).toBe(false);
  });

  it("a refusal (stop_reason refusal) reaches the step as the refusal marker after two calls, and both are billed", async () => {
    const api = await startApi([message("", { stop_reason: "refusal" })]);
    const rig = await rigFor(api.baseUrl);
    const out = await oneStepWorkflow(reviewerAgent("claude-opus-5-5"), rig.provider, rig.dir).run(INPUT);
    expect(out.status).toBe("succeeded");
    expect(reviewContent(out)).toBe(unusableMarker("refusal"));
    expect(api.seen).toHaveLength(2);
    const ledger = await rig.read();
    expect(ledger.counters.agentCalls).toBe(2);
    expect(ledger.counters.spendUsd.agents).toBeCloseTo(2 * 0.014, 10);
    expect(rig.events().find((e) => e.type === "agent.unusable")?.data).toMatchObject({ reason: "refusal", tries: 2 });
  });

  it("a cut-off answer (stop_reason max_tokens) reaches the step as the cut_off marker", async () => {
    const api = await startApi([message('{"attempt":1,"veto":tr', { stop_reason: "max_tokens" })]);
    const rig = await rigFor(api.baseUrl);
    const out = await oneStepWorkflow(reviewerAgent("claude-opus-5-5"), rig.provider, rig.dir).run(INPUT);
    expect(reviewContent(out)).toBe(unusableMarker("cut_off"));
    expect(api.seen).toHaveLength(2);
  });

  it("529 then 200: the step sees the answer, one logical call, two requests", async () => {
    const api = await startApi([{ status: 529, body: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } } }, message(reviewJson(1))]);
    const rig = await rigFor(api.baseUrl);
    const out = await oneStepWorkflow(reviewerAgent("claude-opus-5-5"), rig.provider, rig.dir).run(INPUT);
    expect(out.status).toBe("succeeded");
    expect(reviewContent(out)).toBe(reviewJson(1));
    expect(api.seen).toHaveLength(2);
    const ledger = await rig.read();
    expect(ledger.counters.agentCalls).toBe(1);
    expect(ledger.counters.agentRequests).toBe(2);
    expect(rig.clock.sleeps).toEqual([5000]);
  });

  it("401 fails the run after one request, and the key is in no error, event, ledger, memo or trace even when the server echoes it", async () => {
    const api = await startApi([{ status: 401, body: { type: "error", error: { type: "authentication_error", message: `invalid x-api-key: ${TEST_KEY}` } } }]);
    const rig = await rigFor(api.baseUrl);
    const flow = oneStepWorkflow(reviewerAgent("claude-opus-5-5"), rig.provider, rig.dir);
    const out = await flow.run(INPUT);
    expect(out.status).toBe("failed");
    expect(api.seen).toHaveLength(1);
    expect(JSON.stringify(out)).not.toContain(TEST_KEY);
    expect(JSON.stringify(flow.events)).not.toContain(TEST_KEY);
    expect(allFilesText(rig.dir)).not.toContain(TEST_KEY);
    expect(JSON.stringify(out)).toContain("refused the key");
  });

  it("a 400 gives the rejected marker after one request", async () => {
    const api = await startApi([{ status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "model: not found" } } }]);
    const rig = await rigFor(api.baseUrl);
    const out = await oneStepWorkflow(reviewerAgent("claude-opus-5-5"), rig.provider, rig.dir).run(INPUT);
    expect(reviewContent(out)).toBe(unusableMarker("rejected"));
    expect(api.seen).toHaveLength(1);
  });

  it("with no key in the environment no request is made, and the run fails as an auth failure", async () => {
    const api = await startApi([message(reviewJson(1))]);
    const rig = await rigFor(api.baseUrl, { key: undefined });
    const out = await oneStepWorkflow(reviewerAgent("claude-opus-5-5"), rig.provider, rig.dir).run(INPUT);
    expect(out.status).toBe("failed");
    expect(api.seen).toHaveLength(0);
    expect(JSON.stringify(out)).toContain("ANTHROPIC_API_KEY is not set");
  });

  it("a request aborted after it was sent is charged at the worst case, through the real provider", async () => {
    const api = await startApi([{ status: 0, body: null }]);
    const rig = await rigFor(api.baseUrl);
    const controller = new AbortController();
    const call = rig.provider.generate({ ...requestFor(reviewerAgent("claude-opus-5-5"), INPUT), signal: controller.signal }).catch((e: unknown) => e);
    for (let i = 0; i < 200 && api.seen.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(api.seen).toHaveLength(1);
    controller.abort();
    expect(await call).toBeInstanceOf(Error);
    const ledger = await rig.read();
    expect(ledger.counters.spendUsd.agents).toBeGreaterThan(0.64);
    expect(ledger.counters.agentReserved).toEqual({});
  });

  it("a request that times out waiting for the response is charged each time, and the dollar cap ends the retries", async () => {
    const api = await startApi([{ status: 0, body: null }]);
    const rig = await rigFor(api.baseUrl, { agents: { timeoutSeconds: 1 }, spend: { maxUsdPerNight: 1.5 } });
    const out = await rig.provider.generate(requestFor(reviewerAgent("claude-opus-5-5"), INPUT));
    expect(out.content).toBe(unusableMarker("capped"));
    expect(api.seen).toHaveLength(2);
    const spent = (await rig.read()).counters.spendUsd.agents;
    expect(spent).toBeGreaterThan(1.28);
    expect(spent).toBeLessThan(1.5);
  }, 20_000);

  it("the same request twice costs one call: the second is from the memo", async () => {
    const api = await startApi([message(reviewJson(1))]);
    const rig = await rigFor(api.baseUrl);
    const flow = oneStepWorkflow(reviewerAgent("claude-opus-5-5"), rig.provider, rig.dir);
    await flow.run(INPUT);
    await flow.run(INPUT);
    expect(api.seen).toHaveLength(1);
  });
});
