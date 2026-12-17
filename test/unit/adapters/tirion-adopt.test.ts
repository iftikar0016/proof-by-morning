import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OmegaTirionAdapter, tirionSessionId } from "../../../src/adapters/tirion-omega.js";
import { configSchema } from "../../../src/config/schema.js";
import type { TirionRequest } from "../../../src/ports/tirion.js";
import { useTempDirs } from "../../helpers/tmp.js";

const tempDir = useTempDirs();
const NIGHT = "2026-12-18";
const adapters: OmegaTirionAdapter[] = [];
afterEach(() => {
  for (const adapter of adapters.splice(0)) {
    adapter.dispose();
  }
});

const request: TirionRequest = { role: "reproducer", bugKey: "gh-1", attempt: 0, worktree: "/unused", prompt: "", timeoutMs: 0 };

function setup(): { adapter: OmegaTirionAdapter; put: (tryNo: number, result: unknown, answer?: string, who?: Partial<TirionRequest>) => string } {
  const stateDir = tempDir();
  const base = configSchema.parse({ target: { repoPath: "/unused", github: { owner: "o", repo: "r" } } });
  const adapter = new OmegaTirionAdapter({ nightId: NIGHT, stateDir, config: base, processEnv: {}, remainingUsd: () => 5 });
  adapters.push(adapter);
  const dir = join(stateDir, "nights", NIGHT, "tirion-runs");
  mkdirSync(dir, { recursive: true });
  return {
    adapter,
    put: (tryNo, result, answer, who = {}) => {
      const id = tirionSessionId(NIGHT, { ...request, ...who }, tryNo);
      writeFileSync(join(dir, `${id}.result.json`), typeof result === "string" ? result : JSON.stringify(result));
      if (answer !== undefined) {
        writeFileSync(join(dir, `${id}.answer.txt`), answer);
      }
      return id;
    },
  };
}

const OK = { schema_version: 1, outcome: { status: "completed" }, exit_code: 0, exit_classification: "success", usage: { session: { estimated_usd_micros: 1_500_000 } } };

describe("OmegaTirionAdapter.adopt", () => {
  it("returns a successful finished call with its cost and its answer, as untrusted text", () => {
    const { adapter, put } = setup();
    const id = put(101, OK, "done it");
    expect(adapter.adopt(request, 101)).toMatchObject({ status: "ok", exitCode: 0, sessionId: id, costUsd: 1.5, unmeasuredTries: 0, finalText: { text: "done it", untrusted: true } });
  });

  it("returns a call that ended with a failing check (exit 1, outcome incomplete) as ok", () => {
    const { adapter, put } = setup();
    put(101, { ...OK, exit_code: 1, outcome: { status: "incomplete", reason: "recovery_exhausted" }, exit_classification: "incomplete" });
    expect(adapter.adopt(request, 101)).toMatchObject({ status: "ok", exitCode: 1, outcome: "incomplete" });
  });

  it("does not return exit 2 with outcome incomplete", () => {
    const { adapter, put } = setup();
    put(101, { ...OK, exit_code: 2, outcome: { status: "incomplete" }, exit_classification: "incomplete" });
    expect(adapter.adopt(request, 101)).toBeUndefined();
  });

  it("says a call with no measured cost is unmeasured", () => {
    const { adapter, put } = setup();
    put(101, { ...OK, usage: {} });
    const found = adapter.adopt(request, 101);
    expect(found?.costUsd).toBeUndefined();
    expect(found?.unmeasuredTries).toBe(1);
  });

  it("takes the last of the tries that follow one another", () => {
    const { adapter, put } = setup();
    put(101, { ...OK, exit_code: 75, exit_classification: "retryable" });
    const last = put(102, OK);
    expect(adapter.adopt(request, 101)?.sessionId).toBe(last);
  });

  it("does not go past a gap, and does not start before the first try", () => {
    const { adapter, put } = setup();
    put(103, OK);
    expect(adapter.adopt(request, 101)).toBeUndefined();
    expect(adapter.adopt(request, 104)).toBeUndefined();
  });

  it.each([
    ["an outage", { ...OK, exit_code: 75 }],
    ["a failure", { ...OK, exit_code: 1, outcome: { status: "failed" }, exit_classification: "failure" }],
    ["a failed outcome", { ...OK, outcome: { status: "failed" } }],
    ["a classification of failure", { ...OK, exit_classification: "failure" }],
    ["no outcome", { schema_version: 1, exit_code: 0 }],
    ["a file that is not a result", "not json"],
    ["another schema version", { ...OK, schema_version: 2 }],
  ])("does not return %s", (_name, result) => {
    const { adapter, put } = setup();
    put(101, result);
    expect(adapter.adopt(request, 101)).toBeUndefined();
  });

  it.each([
    ["another bug", { bugKey: "gh-2" as const }],
    ["another role", { role: "fixer" as const }],
    ["another attempt", { attempt: 1 }],
  ])("does not return the result of %s", (_name, who) => {
    const { adapter, put } = setup();
    put(101, OK, "x", who);
    expect(adapter.adopt(request, 101)).toBeUndefined();
  });

  it("finds nothing when the folder does not exist", () => {
    const base = configSchema.parse({ target: { repoPath: "/unused", github: { owner: "o", repo: "r" } } });
    const adapter = new OmegaTirionAdapter({ nightId: "2026-12-19", stateDir: tempDir(), config: base, processEnv: {}, remainingUsd: () => 5 });
    adapters.push(adapter);
    expect(adapter.adopt(request, 1)).toBeUndefined();
  });
});
