import { readFileSync } from "node:fs";
import { setTimeout as sleepFor } from "node:timers/promises";
import { AnthropicMessagesProvider } from "@future-agi/omega-core";
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import { functionModel } from "@future-agi/omega-core/testing";
import { z } from "zod";
import type { PbmConfig } from "../config/schema.js";
import { ProviderAuthError } from "./provider.js";
import { REPORTER_AGENT_ID, REVIEWER_AGENT_ID, TRIAGE_AGENT_ID } from "./specs.js";

export type AgentMode = "fake" | "real";

export interface AgentModelOptions {
  /** Where `FAKE_AGENT_SCRIPT` and `ANTHROPIC_API_KEY` are read. Default: `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Real mode only: another server that speaks the Messages protocol (tests use a local one). */
  readonly baseUrl?: string;
  /** Real mode only: replaces `fetch`. */
  readonly fetch?: typeof fetch;
}

/** The name of the environment variable the real provider reads the key from, when a request is made. */
export const API_KEY_VARIABLE = "ANTHROPIC_API_KEY";

const scriptSchema = z.record(
  z.string(),
  z.array(
    z.union([
      z.strictObject({ text: z.string() }),
      z.strictObject({ hangMs: z.number().int().min(0) }),
      // The API answers with this error status (401 for a bad key, 503 for an outage); nothing is generated or billed.
      z.strictObject({ status: z.number().int().min(400).max(599) }),
    ]),
  ),
);

type ScriptEntry = { readonly text: string } | { readonly hangMs: number } | { readonly status: number };

function readScript(env: NodeJS.ProcessEnv): Readonly<Record<string, readonly ScriptEntry[]>> {
  const file = env["FAKE_AGENT_SCRIPT"];
  if (file === undefined || file === "") {
    throw new Error("--fake needs FAKE_AGENT_SCRIPT: the path of a JSON file with a list of answers per agent id");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`FAKE_AGENT_SCRIPT ${file} could not be read as JSON: ${error instanceof Error ? error.message : "unknown error"}`, { cause: error });
  }
  const parsed = scriptSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`FAKE_AGENT_SCRIPT ${file} is not { "<agent id>": [ { "text": "..." } | { "hangMs": n } | { "status": n } ] }`);
  }
  return parsed.data;
}

/** Made-up usage for a scripted answer, so that spend is counted in fake runs: about four characters a token. */
function scriptedUsage(request: ModelRequest, text: string): { inputTokens: number; outputTokens: number } {
  return {
    inputTokens: Math.ceil(JSON.stringify(request.messages).length / 4),
    outputTokens: Math.ceil(text.length / 4),
  };
}

function fakeModel(config: Pick<PbmConfig, "agents">, env: NodeJS.ProcessEnv): ModelProvider {
  const script = readScript(env);
  const used = new Map<string, number>();
  return functionModel({
    id: config.agents.model,
    respond: async (request): Promise<ModelResponse> => {
      const agentId = request.agent.id;
      const index = used.get(agentId) ?? 0;
      const entry = script[agentId]?.[index];
      if (entry === undefined) {
        throw new Error(`FAKE_AGENT_SCRIPT has no answer number ${index + 1} for agent "${agentId}"`);
      }
      used.set(agentId, index + 1);
      if ("status" in entry) {
        throw Object.assign(new Error(`HTTP ${entry.status}`), { status: entry.status });
      }
      if ("hangMs" in entry) {
        await sleepFor(entry.hangMs, undefined, request.signal === undefined ? undefined : { signal: request.signal });
        return { content: "" };
      }
      return { content: entry.text, usage: scriptedUsage(request, entry.text) };
    },
  });
}

/** The effort each agent thinks at (SPEC 8), by agent id. */
function effortOf(config: Pick<PbmConfig, "agents">, agentId: string): string {
  switch (agentId) {
    case REVIEWER_AGENT_ID:
      return config.agents.effort.reviewer;
    case REPORTER_AGENT_ID:
      return config.agents.effort.reporter;
    default:
      return config.agents.effort.triage;
  }
}

function realModel(config: Pick<PbmConfig, "agents">, options: AgentModelOptions): ModelProvider {
  const env = options.env ?? process.env;
  const agents = config.agents;
  const build = (agentId: string): AnthropicMessagesProvider =>
    new AnthropicMessagesProvider({
      id: `${agents.model}:${agentId}`,
      model: agents.model,
      authMode: "apiKey",
      // Read when a request is made, never earlier, and never kept.
      token: () => {
        const key = env[API_KEY_VARIABLE];
        if (key === undefined || key === "") {
          throw new ProviderAuthError(401, `${API_KEY_VARIABLE} is not set`);
        }
        return key;
      },
      maxTokens: agents.maxTokens,
      thinkingEffort: effortOf(config, agentId),
      // Single short calls, no tools of any kind: nothing for the provider to add on its own (SPEC 5.7).
      contextManagement: false,
      serverTools: false,
      clientTools: false,
      promptCaching: false,
      timeoutMs: agents.timeoutSeconds * 1000,
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
  const providers = new Map<string, AnthropicMessagesProvider>(
    [TRIAGE_AGENT_ID, REVIEWER_AGENT_ID, REPORTER_AGENT_ID].map((id) => [id, build(id)]),
  );
  // One provider per agent (the effort differs), behind one id; `generate` only, so requests are never streamed.
  return {
    id: agents.model,
    supports: ["text"],
    generate: (request) => {
      const provider = providers.get(request.agent.id);
      if (provider === undefined) {
        return Promise.reject(new Error(`no model is set up for agent "${request.agent.id}"`));
      }
      return provider.generate(request);
    },
  };
}

/**
 * The model the three agents run on (SPEC 3.12, 5.7). `fake`: a scripted `functionModel`, no network, no key.
 * `real`: Omega's Anthropic provider with server tools, client tools and context management off, one instance per
 * agent. Wrap the result in `MeteredMemoProvider`: this function does no metering and no retrying of its own.
 */
export function createAgentModel(config: Pick<PbmConfig, "agents">, mode: AgentMode, options: AgentModelOptions = {}): ModelProvider {
  return mode === "fake" ? fakeModel(config, options.env ?? process.env) : realModel(config, options);
}

/** What a memo of a model call depends on besides the request (SPEC 5.7 step 1). */
export function agentSettings(config: Pick<PbmConfig, "agents">, mode: AgentMode): Record<string, unknown> {
  return {
    mode,
    model: config.agents.model,
    maxTokens: config.agents.maxTokens,
    effort: config.agents.effort,
    contextManagement: config.agents.contextManagement,
  };
}

/** The values to keep out of errors and logs: the key as it is in `env` right now. */
export function apiKeySecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const key = env[API_KEY_VARIABLE];
  return key === undefined || key === "" ? [] : [key];
}
