import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stepContext } from "../../src/roles/context.js";
import { describeTirionReason, produce } from "../../src/roles/tirion-call.js";
import type { WorkSpec } from "../../src/roles/tirion-call.js";
import { createWorld, KEY, NIGHT, openWorld } from "../helpers/bug-world.js";
import type { World } from "../helpers/bug-world.js";
import { tirionFixture } from "../helpers/pbm-world.js";
import { run } from "../helpers/runs.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";
import { useTempDirs } from "../helpers/tmp.js";

useRealProcessTimeout();
const tempDir = useTempDirs();

describe("describeTirionReason", () => {
  const base = { exitCode: 1, stderrTail: "" };

  it("has no reason for a call that went well", () => {
    expect(describeTirionReason({ ...base, status: "ok", exitCode: 0 })).toBeUndefined();
  });

  it("says a call that ended with a failing check ended normally, by role", () => {
    const ended = { ...base, status: "ok" as const, outcome: "incomplete" };
    expect(describeTirionReason(ended, "reproducer")).toBe("ended with a failing check, which is the reproducer's job");
    expect(describeTirionReason(ended, "fixer")).toBe("ended with a check that still fails");
  });

  it("says that a permission request stopped it, and for which tool when stderr has it", () => {
    expect(describeTirionReason({ ...base, status: "failed", reason: "permission required" })).toBe("stopped: it asked for a permission");
    expect(describeTirionReason({ ...base, status: "failed", stderrTail: "x\nfail-on-ask: permission requested for tool shell (npx vitest)\n" })).toBe(
      "stopped: it asked for a permission (tool: shell)",
    );
    expect(describeTirionReason({ ...base, status: "failed", stderrTail: 'permission denied tool="web_fetch"' })).toBe("stopped: it asked for a permission (tool: web_fetch)");
  });

  it("names the tool in the real stderr line", () => {
    const line = "permission: shell, denied under fail-on-ask: This command needs your approval: npm test";
    expect(describeTirionReason({ ...base, status: "failed", stderrTail: `x\n${line}\n` })).toBe("stopped: it asked for a permission (tool: shell)");
  });

  it("gives Tirion's own error as one line of at most 300 characters", () => {
    const reason = describeTirionReason({ ...base, status: "failed", reason: `provider  request\nfailed: ${"x".repeat(500)}` });
    expect(reason?.startsWith("provider request failed: xxx")).toBe(true);
    expect(reason?.length).toBe(300);
    expect(reason).not.toContain("\n");
  });

  it("falls back to the exit code", () => {
    expect(describeTirionReason({ ...base, status: "timed_out", exitCode: 143 })).toBe("exit code 143");
  });
});

describe("tirion.finished carries the outcome and the reason", () => {
  const worlds: World[] = [];
  afterEach(() => {
    for (const world of worlds.splice(0)) {
      world.dispose();
    }
  });

  async function finishedEvent(behaviour: Record<string, unknown>): Promise<Record<string, unknown>> {
    const [REPRODUCER] = tirionFixture("repro-then-fix.json") as [Record<string, unknown>];
    const root = join(tempDir(), "world");
    mkdirSync(root, { recursive: true });
    await createWorld(root, [{ ...REPRODUCER, ...behaviour }], run([["a.test.ts", "works", "passed"]]));
    const w = await openWorld(root);
    worlds.push(w);
    mkdirSync(w.bugDir, { recursive: true });
    const ctx = stepContext(w.deps, { nightId: NIGHT, bugKey: KEY });
    const worktree = ctx.layout.worktree("repro");
    const spec: WorkSpec = {
      role: "reproducer",
      attempt: 0,
      worktree,
      patchFile: ctx.layout.testPatch,
      prepare: () => ctx.git.freshWorktree(worktree, w.base),
      prompt: () => "write a test",
      doneFile: ctx.layout.memo("tirion-reproducer"),
      doneInputs: { v: 1, role: "reproducer" },
    };
    await produce(ctx, spec);
    const event = w.events().find((e) => e.type === "tirion.finished");
    return event?.data ?? {};
  }

  it("a failed call that left its edits: the permission request is named", async () => {
    const data = await finishedEvent({ exit: 1, stderr: "permission requested for tool shell\n" });
    expect(data).toMatchObject({ status: "failed", outcome: "failed", reason: "stopped: it asked for a permission (tool: shell)" });
  });

  it("a good call has the outcome and no reason", async () => {
    const data = await finishedEvent({});
    expect(data.status).toBe("ok");
    expect(data.outcome).toBe("completed");
    expect(data).not.toHaveProperty("reason");
  });
});
