import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentFixture, cartBacklog, createPbmWorld, tirionFixture } from "../helpers/pbm-world.js";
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
    const humanLog = readFileSync(join(world.runsDir, world.nightId(), "run.log"), "utf8");
    expect(humanLog.endsWith("\n")).toBe(true);
    expect(humanLog.split("\n").filter(Boolean)).toHaveLength(events.length);
  }, NIGHT_TIMEOUT_MS);

  it("with a triage agent that answers garbage it still publishes, and logs triage.fallback", async () => {
    const world = createPbmWorld(tempDir(), { agents: agentFixture("triage-garbage.json") });
    const result = await world.fake();
    expect(result.code).toBe(0);
    expect(world.ledger().bugs["gh-1"]?.state).toBe("published");
    expect(world.prs()).toHaveLength(1);
    const types = world.types();
    expect(types).toContain("triage.fallback");
    expect(types.indexOf("triage.fallback")).toBeLessThan(types.indexOf("triage.finished"));
    const fallback = world.events().find((event) => event.type === "triage.fallback");
    expect((fallback?.data as { reason: string }).reason).not.toContain("Sorry");
    const unusable = world.events().filter((event) => event.type === "agent.unusable");
    expect(unusable).toHaveLength(1);
  }, NIGHT_TIMEOUT_MS);

  it("with a reviewer whose answers cannot be used, the bug ends unreviewed: proven, no PR, and the report says so", async () => {
    const world = createPbmWorld(tempDir(), { agents: agentFixture("review-stale.json") });
    const result = await world.fake();
    expect(result.code).toBe(0);
    expect(world.ledger().bugs["gh-1"]?.state).toBe("unreviewed");
    expect(world.prs()).toEqual([]);
    expect(world.calls()).toHaveLength(2);
    expect(world.types()).toContain("review.unusable");
    const report = world.report();
    expect(report).toContain("proven, not reviewed");
    expect(report).toContain("Draft PRs opened: 0. Proven but not published: 0. Proven, disputed: 0. Proven, not reviewed: 1.");
  }, NIGHT_TIMEOUT_MS);

  it("with a model key that is refused, the night stops with exit 5, a report that says why, and nothing was started", async () => {
    const world = createPbmWorld(tempDir(), { agents: { "triage-agent": [{ status: 401 }] } });
    const result = await world.fake();
    expect(result.code).toBe(5);
    expect(result.stderr).toContain("refused the key");
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(result.stderr).toMatch(/^pbm stopped: /);
    expect(result.stdout).toContain("phase triage");
    expect(result.stdout).toContain("stopped: the model API refused the key");
    const stopped = world.events().filter((event) => event.type === "night.stopped");
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.data).toMatchObject({ unrecoverable: true });
    expect(world.types()).not.toContain("night.finished");
    expect(world.ledger().stop?.reason).toContain("refused the key");
    expect(world.ledger().phase).toBe("triage");
    expect(world.report()).toContain("**The night was stopped:**");
    expect(world.report()).toContain("refused the key");
    expect(world.calls()).toEqual([]);
    expect(world.prs()).toEqual([]);
  }, NIGHT_TIMEOUT_MS);

  it("running again on a finished night does nothing and exits 0", async () => {
    const world = createPbmWorld(tempDir());
    expect((await world.fake()).code).toBe(0);
    const before = { events: world.events().length, calls: world.calls().length, prs: world.prs().length, report: world.report() };
    const again = await world.fake();
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("this night is finished: nothing was done");
    expect({ events: world.events().length, calls: world.calls().length, prs: world.prs().length, report: world.report() }).toEqual(before);
  }, NIGHT_TIMEOUT_MS);

  it("pbm status prints the night's phase and each bug with its state, also before the first night", async () => {
    const world = createPbmWorld(tempDir());
    const empty = await world.run(["status", "--config", world.configPath]);
    expect(empty.code).toBe(0);
    expect(empty.stdout).toContain("no night has been started");
    await world.fake();
    const status = await world.run(["status", "--config", world.configPath]);
    expect(status.stdout).toContain(`night ${world.nightId()} (FAKE RUN`);
    expect(status.stdout).toContain("phase done");
    expect(status.stdout).toMatch(/gh-1 {2}published PR #1 https:\/\/github\.invalid\/fake\/pull\/1/);
  }, NIGHT_TIMEOUT_MS);

  it("a bug whose step keeps failing for an infrastructure reason ends errored after 3 failures in a row, and the night goes on", async () => {
    const failing = { note: "broken", exit: 1, answer: "it did not work\n" };
    const world = createPbmWorld(tempDir(), {
      backlog: cartBacklog(2),
      tirion: [failing, failing, failing, ...tirionFixture("repro-then-fix.json")],
      agents: { "skeptic-reviewer": [...agentFixture("default.json")["skeptic-reviewer"] ?? [], ...agentFixture("default.json")["skeptic-reviewer"] ?? []] },
    });
    const result = await world.fake();
    expect(result.code).toBe(0);
    const ledger = world.ledger();
    expect(ledger.bugs["gh-1"]?.state).toBe("errored");
    expect(ledger.bugs["gh-1"]?.reason).toMatch(/infrastructure failure at reproduce, 3 in a row/);
    expect(ledger.bugs["gh-1"]?.failures).toMatchObject({ step: "reproduce", count: 3 });
    expect(ledger.bugs["gh-2"]?.state).toBe("published");
    expect(world.calls()).toHaveLength(5);
    expect(world.events().filter((event) => event.type === "step.finished" && (event.data as { failed?: boolean }).failed === true)).toHaveLength(3);
    expect(world.prs().map((pr) => pr.branch)).toEqual(["pbm/gh-2"]);
    expect(world.report()).toMatch(/\| 1 \| \[gh-1\].*errored/);
  }, NIGHT_TIMEOUT_MS);

  it("two failures at a step and then success is not an error: finishing a step resets the count", async () => {
    const failing = { exit: 1 };
    const world = createPbmWorld(tempDir(), { tirion: [failing, failing, ...tirionFixture("repro-then-fix.json")] });
    expect((await world.fake()).code).toBe(0);
    expect(world.ledger().bugs["gh-1"]?.state).toBe("published");
    expect(world.calls()).toHaveLength(4);
  }, NIGHT_TIMEOUT_MS);
});
