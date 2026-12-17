import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createPbmWorld } from "../helpers/pbm-world.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";
import { useTempDirs } from "../helpers/tmp.js";

useRealProcessTimeout();
const tempDir = useTempDirs();
/** A whole night with the real Vitest in it: well over the 20 s of a test that starts one process, on a slow machine. */
const NIGHT_TIMEOUT_MS = 120_000;

function indexOfAll(types: readonly string[], wanted: readonly string[]): number[] {
  let from = 0;
  return wanted.map((type) => {
    const at = types.indexOf(type, from);
    expect(at, `${type} after position ${from} in ${types.join(" ")}`).toBeGreaterThanOrEqual(from);
    from = at + 1;
    return at;
  });
}

describe("pbm run --fake: one bug through all five roles", () => {
  it("publishes the bug, and the ledger, the fake GitHub, the events and the report tell the same story", async () => {
    const world = createPbmWorld(tempDir());
    const result = await world.fake();
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);

    const ledger = world.ledger();
    expect(ledger.phase).toBe("done");
    expect(ledger.mode).toBe("fake");
    expect(ledger.bugs["gh-1"]?.state).toBe("published");
    const prs = world.prs();
    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatchObject({ branch: "pbm/gh-1", draft: true });
    expect(ledger.bugs["gh-1"]?.pr?.url).toBe(prs[0]?.url);
    expect(ledger.counters.prsOpened).toBe(1);
    expect(world.calls()).toHaveLength(2);
    expect(ledger.counters.tirionCalls).toBe(2);

    const events = world.events();
    const types = events.map((event) => event.type);
    indexOfAll(types, ["night.started", "triage.finished", "bug.state", "night.finished"]);
    const states = events.filter((event) => event.type === "bug.state" && event.bugKey === "gh-1").map((event) => (event.data as { to: string }).to);
    expect(states).toEqual(["reproducing", "reproduced", "fixing", "checking", "accepted", "published"]);
    const positionOf = (to: string): number => events.findIndex((event) => event.type === "bug.state" && (event.data as { to: string }).to === to);
    const order = ["reproducing", "reproduced", "fixing", "checking", "accepted", "published"].map(positionOf);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(events.findIndex((event) => event.type === "night.started")).toBeLessThan(events.findIndex((event) => event.type === "triage.finished"));
    expect(events.findIndex((event) => event.type === "triage.finished")).toBeLessThan(order[0] ?? -1);
    expect(order[5] ?? -1).toBeLessThan(events.findIndex((event) => event.type === "night.finished"));
    expect(types.filter((type) => type === "night.finished")).toHaveLength(1);
    const agents = events.filter((event) => event.type === "agent.call").map((event) => (event.data as { agent: string }).agent);
    expect(agents).toEqual(expect.arrayContaining(["triage-agent", "skeptic-reviewer", "reporter-agent"]));
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
    expect(events.filter((event) => event.type === "pr.opened")).toHaveLength(1);

    // The first event says it is a fake run, and so do the report and the status.
    expect(events[0]?.type).toBe("night.started");
    expect(events[0]?.data).toMatchObject({ mode: "fake", fake: true });
    const report = world.report();
    expect(report.split("\n")[0]).toBe(`# Morning report: night ${world.nightId()} (FAKE RUN)`);
    expect(report).toContain("gh-1");
    expect(report).toContain("Draft PRs opened: 1.");
    expect(report).toContain(`[PR #${prs[0]?.number ?? 0}](${prs[0]?.url ?? ""})`);
    const status = await world.run(["status", "--config", world.configPath]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("FAKE RUN");
    expect(status.stdout).toMatch(/gh-1\s+published/);
    expect(readFileSync(join(world.runsDir, world.nightId(), "events.jsonl"), "utf8").split("\n").filter(Boolean)).toHaveLength(events.length);
  }, NIGHT_TIMEOUT_MS);
});
