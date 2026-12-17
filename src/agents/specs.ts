import { agent } from "@future-agi/omega-core";
import type { OmegaAgent } from "@future-agi/omega-core";
import { REPORTER_PROMPT, REVIEWER_PROMPT, TRIAGE_PROMPT } from "./prompts.js";

/** Ids and names as in SPEC 5.7. None of the agents has a tool: they read only what the step input gives them. */
export const TRIAGE_AGENT_ID = "triage-agent";
export const REVIEWER_AGENT_ID = "skeptic-reviewer";
export const REPORTER_AGENT_ID = "reporter-agent";

export type AgentId = typeof TRIAGE_AGENT_ID | typeof REVIEWER_AGENT_ID | typeof REPORTER_AGENT_ID;

/** `model` is the id of the provider that serves the agent (the metering wrapper's id). */
export function triageAgent(model: string): OmegaAgent {
  return agent({ id: TRIAGE_AGENT_ID, name: "Triage agent", model, tools: [], instructions: TRIAGE_PROMPT.text });
}

export function reviewerAgent(model: string): OmegaAgent {
  return agent({ id: REVIEWER_AGENT_ID, name: "Skeptic reviewer", model, tools: [], instructions: REVIEWER_PROMPT.text });
}

export function reporterAgent(model: string): OmegaAgent {
  return agent({ id: REPORTER_AGENT_ID, name: "Reporter agent", model, tools: [], instructions: REPORTER_PROMPT.text });
}
