import { agentStep, defineWorkflow, inputStep, outputStep, ToolRegistry, toolStep, workflowEdge } from "@future-agi/omega-core";
import type { AgentWorkflow, AgentWorkflowEdge, JsonObject, JsonValue, OmegaAgentLike, OmegaWorkflowStepLike, ToolExecutionContext } from "@future-agi/omega-core";
import { stepContext } from "../roles/context.js";
import type { BugDeps, StepContext } from "../roles/context.js";
import { fixStep } from "../roles/fixer.js";
import { disputeStep, giveupStep, publishStep, questionStep, unreviewedStep } from "../roles/reporter.js";
import { reproduceStep } from "../roles/reproducer.js";
import { skepticStep, verdictStep } from "../roles/skeptic-step.js";
import type { FailureTap } from "./tools.js";

/** The per-bug graph of SPEC 5.2: workflow id `pbm-bug`, version `1`. */
export const BUG_WORKFLOW_ID = "pbm-bug";
export const BUG_WORKFLOW_VERSION = "1";

/** The nodes that end a bug; the driver reads the bug's result from the last one that succeeded (SPEC 5.3). */
export const TERMINAL_NODES = ["publish", "question", "dispute", "unreviewed", "giveup"] as const;

/** Every tool takes the same two arguments (SPEC 5.2); everything else a tool needs it reads from disk. */
const ARGS = { nightId: "{{input.nightId}}", bugKey: "{{input.bugKey}}" } as const;

export interface BugInput {
  readonly nightId: string;
  readonly bugKey: string;
}

const accepted = { path: "output.content.accepted", equals: true } as const;
const disputed = { path: "output.content.disputed", equals: true } as const;
const unreviewed = { path: "output.content.unreviewed", equals: true } as const;
const capped = { path: "output.content.capped", equals: true } as const;

/**
 * The graph, as SPEC 5.2 draws it. `reviewer` is the Skeptic reviewer agent (`reviewerAgent(model)`); the runner is
 * given its `.spec`. The loop from `verdict` back to `fix` has `maxPasses = maxFixAttempts`, the fallback edge to
 * `giveup` is required (an exhausted loop would otherwise end the run as a success with no output, SPEC 3.2), and the
 * `skeptic -> review` edge is conditional with a fallback around it, so no model call is made for a rejected attempt.
 */
export function bugWorkflow(maxFixAttempts: number, reviewer: OmegaAgentLike): AgentWorkflow {
  if (!Number.isInteger(maxFixAttempts) || maxFixAttempts < 1 || maxFixAttempts > 11) {
    throw new RangeError("maxFixAttempts must be a whole number from 1 to 11 (10 and one more in a second pass)");
  }
  const steps: OmegaWorkflowStepLike[] = [
    inputStep("in"),
    toolStep("reproduce", "reproduce", { arguments: { ...ARGS } }),
    toolStep("fix", "fix", { arguments: { ...ARGS } }),
    toolStep("skeptic", "skeptic", { arguments: { ...ARGS } }),
    agentStep("review", reviewer, { input: "{{nodes.skeptic.content.reviewInput}}" }),
    toolStep("verdict", "verdict", { arguments: { ...ARGS, review: "{{nodes.review.content}}" } }),
    toolStep("publish", "publish", { arguments: { ...ARGS } }),
    toolStep("question", "question", { arguments: { ...ARGS } }),
    toolStep("dispute", "dispute", { arguments: { ...ARGS } }),
    toolStep("unreviewed", "unreviewed", { arguments: { ...ARGS } }),
    toolStep("giveup", "giveup", { arguments: { ...ARGS } }),
    outputStep("out", { inputFrom: "nodes" }),
  ];
  const retry: AgentWorkflowEdge = {
    id: "verdict-retry",
    source: "verdict",
    target: "fix",
    loop: { until: { any: [accepted, disputed, unreviewed, capped] }, maxPasses: maxFixAttempts },
  };
  const edges: AgentWorkflowEdge[] = [
    workflowEdge("in", "reproduce"),
    workflowEdge("reproduce", "fix", { condition: { path: "output.content.reproduced", equals: true } }),
    workflowEdge("reproduce", "question", { kind: "fallback" }),
    workflowEdge("fix", "skeptic"),
    workflowEdge("skeptic", "review", { condition: { path: "output.content.rulesPassed", equals: true } }),
    workflowEdge("skeptic", "verdict", { kind: "fallback" }),
    workflowEdge("review", "verdict"),
    retry,
    workflowEdge("verdict", "publish", { condition: accepted }),
    workflowEdge("verdict", "dispute", { condition: disputed }),
    workflowEdge("verdict", "unreviewed", { condition: unreviewed }),
    workflowEdge("verdict", "giveup", { kind: "fallback" }),
    ...TERMINAL_NODES.map((node) => workflowEdge(node, "out")),
  ];
  return defineWorkflow({
    id: BUG_WORKFLOW_ID,
    name: "Proof by Morning: one bug",
    version: BUG_WORKFLOW_VERSION,
    steps,
    edges,
    entryNodeIds: ["in"],
    outputNodeId: "out",
  }).workflow;
}

const asJson = (value: unknown): JsonValue => value as JsonValue;

interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly run: (ctx: StepContext, input: JsonObject) => Promise<unknown>;
  readonly withReview?: true;
}

const TOOLS: readonly ToolSpec[] = [
  { name: "reproduce", description: "Write and check a failing test for the bug (P1).", run: (ctx) => reproduceStep(ctx) },
  { name: "fix", description: "Have the Fixer write a patch for the failing test.", run: (ctx) => fixStep(ctx) },
  { name: "skeptic", description: "Check the fix against rules P0 to P5.", run: (ctx) => skepticStep(ctx) },
  { name: "verdict", description: "Decide the attempt from the rules and the review.", withReview: true, run: (ctx, input) => verdictStep(ctx, input["review"]) },
  { name: "publish", description: "Open the draft PR for an accepted attempt.", run: (ctx) => publishStep(ctx) },
  { name: "question", description: "End the bug as not reproduced.", run: (ctx) => questionStep(ctx) },
  { name: "dispute", description: "End the bug as disputed.", run: (ctx) => disputeStep(ctx) },
  { name: "unreviewed", description: "End the bug as proven but not reviewed.", run: (ctx) => unreviewedStep(ctx) },
  { name: "giveup", description: "End the bug as given up.", run: (ctx) => giveupStep(ctx) },
];

/**
 * The tools of the graph (SPEC 5.2), each idempotent by construction and annotated so. Every one takes `{ nightId,
 * bugKey }` (the verdict also the review text) and reads everything else from disk; a call for another night or a bug
 * key of another shape fails. `context.signal` reaches Tirion, so aborting the run cancels it.
 */
export function bugTools(deps: BugDeps, tap?: FailureTap): ToolRegistry {
  const registry = new ToolRegistry();
  for (const spec of TOOLS) {
    registry.register({
      name: spec.name,
      description: spec.description,
      inputSchema: {
        type: "object",
        properties: { nightId: { type: "string" }, bugKey: { type: "string" }, ...(spec.withReview === true ? { review: { type: ["string", "null"] } } : {}) },
        required: ["nightId", "bugKey"],
      },
      annotations: { idempotent: true },
      execute: async (input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> => {
        try {
          const ctx = stepContext(deps, { nightId: input["nightId"], bugKey: input["bugKey"] }, context.signal);
          return asJson(await spec.run(ctx, input));
        } catch (error) {
          // The driver reads the type of the error from here: the failed step Omega reports holds only its text.
          tap?.(error);
          throw error;
        }
      },
    });
  }
  return registry;
}
