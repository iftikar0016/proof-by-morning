import { rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { AgentWorkflowRunner, FileTraceSink, OmegaRuntime, WorkflowGraphChangedError } from "@future-agi/omega-core";
import type { AgentSpec, AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowRunOutput, AgentWorkflowStreamEvent, JsonValue, ProviderRegistry, ToolRegistry } from "@future-agi/omega-core";
import { z } from "zod";
import { atomicWriteJson } from "../state/atomic.js";
import { hashCanonical } from "../state/hash.js";

/** What a checkpoint file holds (SPEC 6.1). */
export interface SavedCheckpoint {
  readonly workflowId: string;
  readonly workflowVersion: string;
  readonly savedAt: string;
  readonly checkpoint: AgentWorkflowCheckpoint;
}

export interface RunnerOptions {
  readonly workflowId: string;
  readonly workflowVersion: string;
  readonly checkpointFile: string;
  readonly tools: ToolRegistry;
  /** `agent(...).spec` of the agents the workflow uses (SPEC 3.10). */
  readonly agents: readonly AgentSpec[];
  /** Holds the metering and memo provider (SPEC 5.7). */
  readonly providers: ProviderRegistry;
  readonly onEvent?: (event: AgentWorkflowStreamEvent) => void | Promise<void>;
  /** One trace file per bug. */
  readonly traceFile: string;
  readonly now?: () => Date;
}

/**
 * The one place a runner is built (SPEC 6.2): synchronous durability so each superstep is saved before the next one
 * starts, no Omega tool journal (steps are idempotent through their memos), model retries off (the provider wrapper
 * retries), and a checkpoint saver that ignores every run but the top-level workflow's (child runners share the hook).
 */
export function createRunner(o: RunnerOptions): AgentWorkflowRunner {
  return new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools: o.tools, providers: o.providers, trace: new FileTraceSink(o.traceFile), modelRetry: false }),
    agents: o.agents,
    durability: "sync",
    journal: false,
    onCheckpoint: async (checkpoint, context) => {
      if (context.workflowId !== o.workflowId) {
        return;
      }
      const saved: SavedCheckpoint = { workflowId: context.workflowId, workflowVersion: o.workflowVersion, savedAt: (o.now?.() ?? new Date()).toISOString(), checkpoint };
      await atomicWriteJson(o.checkpointFile, saved);
    },
    ...(o.onEvent === undefined ? {} : { onEvent: o.onEvent }),
  });
}

const savedShape = z.object({
  workflowId: z.string(),
  workflowVersion: z.string(),
  savedAt: z.string(),
  checkpoint: z.object({ phase: z.string(), state: z.object({ input: z.unknown() }).passthrough() }).passthrough(),
});

export interface RunOutcome {
  readonly output: AgentWorkflowRunOutput;
  /** True when the run continued from a checkpoint. */
  readonly resumed: boolean;
  /** Set when a checkpoint was thrown away and the run began again from the start: the caller logs `bug.restarted`. */
  readonly restarted?: string;
}

/**
 * A checkpoint is a claim about where the run was, not a proof, so it is used only if it is a readable file of the right
 * workflow and version, was saved for exactly this input (a checkpoint of another bug or night is refused), is not a
 * finished one, and the graph has not changed since. Anything else removes the file and runs from the start: every
 * tool reads what it needs from disk and returns its memo when it has one, so that costs no second Tirion call. A
 * finished checkpoint is replayed in the same way instead of being believed: its result is what the tools say now.
 */
export async function runOrResume(
  runner: AgentWorkflowRunner,
  workflow: AgentWorkflow,
  input: Readonly<Record<string, string>>,
  checkpointFile: string,
  options: { readonly signal?: AbortSignal; readonly workflowVersion: string },
): Promise<RunOutcome> {
  const runInput = { input: input as unknown as JsonValue, ...(options.signal === undefined ? {} : { signal: options.signal }) };
  let restarted: string | undefined;
  let text: string | undefined;
  try {
    text = await readFile(checkpointFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      restarted = "the checkpoint file could not be read";
    }
  }
  if (text !== undefined) {
    let usable: SavedCheckpoint | undefined;
    try {
      const parsed = savedShape.safeParse(JSON.parse(text));
      if (!parsed.success) {
        restarted = "the checkpoint file is not a checkpoint";
      } else if (parsed.data.workflowId !== workflow.id || parsed.data.workflowVersion !== options.workflowVersion) {
        restarted = "the checkpoint is of another workflow or version";
      } else if (hashCanonical(parsed.data.checkpoint.state.input) !== hashCanonical(input)) {
        restarted = "the checkpoint was saved for another bug or night";
      } else if (parsed.data.checkpoint.phase === "finished") {
        restarted = undefined;
        rmSync(checkpointFile, { force: true });
      } else {
        usable = parsed.data as unknown as SavedCheckpoint;
      }
    } catch {
      restarted = "the checkpoint file is damaged";
    }
    if (usable !== undefined) {
      try {
        const output = await runner.resume(workflow, runInput, { checkpoint: usable.checkpoint });
        return { output, resumed: true };
      } catch (error) {
        if (!(error instanceof WorkflowGraphChangedError)) {
          throw error;
        }
        restarted = `the graph changed since the checkpoint was saved (${error.code})`;
      }
    }
    rmSync(checkpointFile, { force: true });
  }
  const output = await runner.run(workflow, runInput);
  return { output, resumed: false, ...(restarted === undefined ? {} : { restarted }) };
}
