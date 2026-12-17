import { join } from "node:path";
import { AgentWorkflowRunner, FileTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, agentStep, defineWorkflow, inputStep, outputStep, workflowEdge } from "@future-agi/omega-core";
import type { AgentWorkflowCheckpoint, AgentWorkflowRunOutput, AgentWorkflowStreamEvent, ModelProvider, OmegaAgent } from "@future-agi/omega-core";

/** A workflow of one agent step, `in -> review -> out`, run on a runtime built as SPEC 6.2 says (modelRetry off). */
export function oneStepWorkflow(agent: OmegaAgent, provider: ModelProvider, dir: string) {
  const wf = defineWorkflow({
    id: "agent-spike",
    name: "agent spike",
    steps: [inputStep("in"), agentStep("review", agent, { input: "{{input}}" }), outputStep("out")],
    edges: [workflowEdge("in", "review"), workflowEdge("review", "out")],
  });
  const traceFile = join(dir, "omega-trace.jsonl");
  const events: AgentWorkflowStreamEvent[] = [];
  const checkpoints: AgentWorkflowCheckpoint[] = [];
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry(),
    trace: new FileTraceSink(traceFile),
    modelRetry: false,
  });
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [agent.spec],
    durability: "sync",
    journal: false,
    onCheckpoint: (checkpoint) => {
      checkpoints.push(checkpoint);
    },
    onEvent: (event) => {
      events.push(event);
    },
  });
  return {
    traceFile,
    events,
    checkpoints,
    run: (input: string): Promise<AgentWorkflowRunOutput> => runner.run(wf.workflow, { input }),
    resume: (input: string, checkpoint: AgentWorkflowCheckpoint): Promise<AgentWorkflowRunOutput> =>
      runner.resume(wf.workflow, { input }, { checkpoint }),
  };
}

/** The text the `review` step produced. */
export function reviewContent(out: AgentWorkflowRunOutput): string | undefined {
  const step = out.steps.find((s) => s.nodeId === "review");
  const output = step?.output as { content?: unknown } | undefined;
  return typeof output?.content === "string" ? output.content : undefined;
}
