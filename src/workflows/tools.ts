import type { JsonObject, JsonValue, ToolExecutionContext, ToolRegistry } from "@future-agi/omega-core";

/** Called with every error a tool throws, before Omega turns it into a failed step and the error's type is lost. */
export type FailureTap = (error: unknown) => void;

export interface PbmToolSpec {
  readonly name: string;
  readonly description: string;
  /** Properties besides `nightId`, as JSON schema. */
  readonly properties?: Readonly<Record<string, JsonValue>>;
  /** Properties besides `nightId` and `bugKey`-like ones that must be present. Default: none. */
  readonly required?: readonly string[];
  readonly run: (input: JsonObject, context: ToolExecutionContext) => Promise<unknown>;
}

/**
 * Registers one idempotent tool (SPEC 5.2, 6.3): every tool is annotated so, and every error it throws goes to `tap` first
 * and is then thrown on, unchanged, so the step fails exactly as it would without the tap.
 */
export function registerTool(registry: ToolRegistry, spec: PbmToolSpec, tap?: FailureTap): void {
  registry.register({
    name: spec.name,
    description: spec.description,
    inputSchema: {
      type: "object",
      properties: { nightId: { type: "string" }, ...spec.properties },
      required: ["nightId", ...(spec.required ?? [])],
    },
    annotations: { idempotent: true },
    execute: async (input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> => {
      try {
        return (await spec.run(input, context)) as JsonValue;
      } catch (error) {
        tap?.(error);
        throw error;
      }
    },
  });
}
