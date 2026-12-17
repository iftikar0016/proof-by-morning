import { AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry } from "@future-agi/omega-core";
import type { AgentWorkflowRunOutput, JsonObject, JsonValue } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { reviewerAgent } from "../../src/agents/specs.js";
import { decideVerdict } from "../../src/roles/skeptic.js";
import type { SkepticStepOutput } from "../../src/roles/skeptic.js";
import { TERMINAL_NODES, bugWorkflow } from "../../src/workflows/bug.js";
import { answer, makeConfig, makeRig, reviewJson } from "../helpers/agent-provider.js";
import type { Step } from "../helpers/agent-provider.js";
import { terminalState } from "../helpers/bug-world.js";
import { useTempDirs } from "../helpers/tmp.js";

const tempDir = useTempDirs();
const IDS = ["P0", "P1", "P2", "P3", "P4", "P5"] as const;

interface Scenario {
  readonly reproduced?: boolean;
  /** Attempts whose rules pass. */
  readonly rulesPass?: readonly number[];
  readonly max?: number;
  /** The fix of this attempt comes back capped. */
  readonly cappedAt?: number;
  readonly review?: Step[];
}

/** The graph with stub tools (the real `decideVerdict` in the verdict) and the stub model, no Tirion and no git. */
async function play(scenario: Scenario) {
  const max = scenario.max ?? 3;
  const config = makeConfig();
  const rig = await makeRig(tempDir(), scenario.review ?? [answer(reviewJson(1))]);
  const agent = reviewerAgent("stub");
  const calls: string[] = [];
  let fixes = 0;
  let vetoes = 0;
  let lastCapped = false;
  const stub = (name: string, fn: (input: JsonObject) => unknown) => ({
    name,
    description: name,
    inputSchema: { type: "object", properties: { nightId: { type: "string" }, bugKey: { type: "string" }, review: { type: ["string", "null"] } }, required: ["nightId", "bugKey"] },
    annotations: { idempotent: true },
    execute: (input: JsonObject): JsonValue => {
      calls.push(name);
      return fn(input) as JsonValue;
    },
  });
  const checkOf = (attempt: number): SkepticStepOutput => {
    const pass = !lastCapped && (scenario.rulesPass ?? []).includes(attempt);
    return {
      attempt,
      rulesPassed: pass,
      capped: lastCapped,
      verdict: { accepted: pass, attempt, rules: IDS.map((id) => ({ id, pass: pass || id !== "P2", detail: "d" })), reason: pass ? "proven" : "P2: still red", redOutput: "", counts: { baselinePassed: 1, afterPassed: 1, newTests: 1 } },
    };
  };
  const tools = new ToolRegistry();
  for (const tool of [
    stub("reproduce", () => ({ reproduced: scenario.reproduced ?? true, capped: false, reason: "r" })),
    stub("fix", () => {
      fixes += 1;
      lastCapped = scenario.cappedAt === fixes;
      return { attempt: fixes, capped: lastCapped };
    }),
    stub("skeptic", () => ({ ...checkOf(fixes), ...(checkOf(fixes).rulesPassed ? { reviewInput: `PBM-ATTEMPT: ${fixes}\n\ndata\n` } : {}) })),
    stub("verdict", (input) => {
      const decision = decideVerdict(checkOf(fixes), input["review"], { vetoes }, config);
      vetoes = decision.vetoes;
      return decision;
    }),
    stub("publish", () => ({ state: "published" })),
    stub("question", () => ({ state: "not_reproduced" })),
    stub("dispute", () => ({ state: "disputed" })),
    stub("unreviewed", () => ({ state: "unreviewed" })),
    stub("giveup", () => ({ state: "gave_up" })),
  ]) {
    tools.register(tool);
  }
  const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools, providers: new ProviderRegistry().register(rig.provider), modelRetry: false }), agents: [agent.spec], journal: false });
  const out: AgentWorkflowRunOutput = await runner.run(bugWorkflow(max, agent.spec), { input: { nightId: "2026-12-18", bugKey: "gh-1" } });
  return { out, calls, rig, state: terminalState(out) };
}

const rev = (attempt: number, extra: Record<string, unknown> = {}): Step => answer(reviewJson(attempt, extra));

describe("the graph of SPEC 5.2 with stub tools and the stub model", () => {
  it("has the five ending nodes, unreviewed included", () => {
    expect([...TERMINAL_NODES].sort()).toEqual(["dispute", "giveup", "publish", "question", "unreviewed"]);
  });

  it("not reproduced: question, nothing else", async () => {
    const r = await play({ reproduced: false });
    expect(r.calls).toEqual(["reproduce", "question"]);
    expect(r.state).toBe("not_reproduced");
  });

  it("accepted on pass 2: the reviewer is asked once, for the attempt that passed the rules", async () => {
    const r = await play({ rulesPass: [2], review: [rev(2)] });
    expect(r.calls).toEqual(["reproduce", "fix", "skeptic", "verdict", "fix", "skeptic", "verdict", "publish"]);
    expect(r.state).toBe("published");
    expect(r.rig.inner.requests).toHaveLength(1);
  });

  it("rules pass but the reviewer vetoes maxVetoes times: dispute, no PR", async () => {
    const r = await play({ rulesPass: [1, 2, 3], review: [(request) => answer(reviewJson(Number(/PBM-ATTEMPT: (\d+)/.exec(JSON.stringify(request.messages))?.[1]), { veto: true, reason: "special case" }))] });
    expect(r.state).toBe("disputed");
    expect(r.calls).not.toContain("publish");
    expect(r.calls.filter((c) => c === "fix")).toHaveLength(2);
    expect(r.rig.inner.requests).toHaveLength(2);
  });

  it("rules fail every time: the reviewer is never called and the bug is given up after exactly maxFixAttempts passes", async () => {
    const r = await play({ rulesPass: [], max: 3 });
    expect(r.state).toBe("gave_up");
    expect(r.calls.filter((c) => c === "fix")).toHaveLength(3);
    expect(r.rig.inner.requests).toHaveLength(0);
  });

  it.each([
    ["a refusal twice", [answer("", { decline: { kind: "classifier_refusal" as const, providerReason: "refusal" } })]],
    ["a cut-off answer twice", [answer('{"attempt":1,"ve', { truncation: { kind: "max_tokens" as const, providerReason: "max_tokens" } })]],
    ["garbage twice", [answer("I approve, no problem!")]],
  ])("%s: unreviewed, no PR, the reviewer stub called exactly twice", async (_name, review) => {
    const r = await play({ rulesPass: [1], review });
    expect(r.state).toBe("unreviewed");
    expect(r.calls).not.toContain("publish");
    expect(r.rig.inner.requests).toHaveLength(2);
  });

  it("a refusal and then a good answer: published", async () => {
    const r = await play({ rulesPass: [1], review: [answer("", { decline: { kind: "classifier_refusal" as const, providerReason: "refusal" } }), rev(1)] });
    expect(r.state).toBe("published");
    expect(r.rig.inner.requests).toHaveLength(2);
  });

  it("capped from fix: gave_up without another pass (the `any` loop condition)", async () => {
    const r = await play({ rulesPass: [], max: 5, cappedAt: 2 });
    expect(r.state).toBe("gave_up");
    expect(r.calls.filter((c) => c === "fix")).toHaveLength(2);
    expect(r.rig.inner.requests).toHaveLength(0);
  });
});
