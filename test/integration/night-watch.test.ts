import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { NightPorts } from "../../src/night/ports.js";
import { SourceAuthError, SourceUnavailableError } from "../../src/ports/source-errors.js";
import { mainIn, nightIn } from "../helpers/pbm-inprocess.js";
import { agentFixture, cartBacklog, createPbmWorld, tirionFixture } from "../helpers/pbm-world.js";
import type { AgentAnswer, PbmWorld } from "../helpers/pbm-world.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";
import { useTempDirs } from "../helpers/tmp.js";

// A night on watch (SPEC 5.1): the fake backlog is a file that changes between two checks, on the fake clock, which only moves
// when the night sleeps.
useRealProcessTimeout();
const tempDir = useTempDirs();
const NIGHT_TIMEOUT_MS = 120_000;
const HOUR = 3_600_000;

function deadlineIn(hours: number): string {
  const at = new Date(Date.now() + hours * HOUR);
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

/** Two bugs' worth of fake answers: the script of Tirion and the reviewer's are used one bug after the other. */
function twoBugs(): { tirion: unknown[]; agents: Record<string, AgentAnswer[]> } {
  const reviewer = agentFixture("default.json")["skeptic-reviewer"] ?? [];
  return { tirion: [...tirionFixture("repro-then-fix.json"), ...tirionFixture("repro-then-fix.json")], agents: { "skeptic-reviewer": [...reviewer, ...reviewer] } };
}

/** Writes `backlog` to the fake backlog file once the night's clock has gone `afterMs` past its start. */
function changing(world: PbmWorld, changes: readonly { readonly afterMs: number; readonly backlog: unknown }[]): (ports: NightPorts) => NightPorts {
  return (ports) => {
    const start = ports.clock.now();
    const pending = [...changes];
    return {
      ...ports,
      clock: {
        now: () => ports.clock.now(),
        sleep: async (ms, signal) => {
          await ports.clock.sleep(ms, signal);
          while (pending[0] !== undefined && ports.clock.now() - start >= pending[0].afterMs) {
            writeFileSync(world.env["FAKE_BACKLOG"] ?? "", JSON.stringify(pending.shift()?.backlog));
          }
        },
      },
    };
  };
}

/** The first `skip` reads of GitHub's open issues are let through, the next `times` fail with `error`. */
function githubFailing(skip: number, times: number, error: () => Error): (ports: NightPorts) => NightPorts {
  return (ports) => {
    let calls = 0;
    const real = ports.github;
    const github = new Proxy(real, {
      get(target, property) {
        if (property === "listOpenIssues") {
          return (q: { readonly max: number }) => (++calls > skip && calls <= skip + times ? Promise.reject(error()) : target.listOpenIssues(q as never));
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    return { ...ports, github };
  };
}

const eventsOf = (world: PbmWorld, type: string): ReturnType<PbmWorld["events"]> => world.events().filter((event) => event.type === type);

describe("a night with night.watch false", () => {
  it("has no watch: the same events and a ledger without a watch", async () => {
    const world = createPbmWorld(tempDir());
    expect((await nightIn(world)).exitCode).toBe(0);
    expect(world.types()).not.toContain("watch.waiting");
    expect(world.types()).not.toContain("triage.added");
    expect(readFileSync(`${world.stateDir}/nights/${world.nightId()}/ledger.json`, "utf8")).not.toContain('"watch"');
    expect(world.report()).not.toContain("On watch");
  }, NIGHT_TIMEOUT_MS);
});

describe("a night on watch", () => {
  it("a 6-hour night with one new bug in hour 3 ends at the deadline with both bugs published", async () => {
    const { tirion, agents } = twoBugs();
    const world = createPbmWorld(tempDir(), { backlog: cartBacklog(1), tirion, agents, config: { night: { watch: true, watchMinutes: 20, deadline: deadlineIn(6) } } });
    const result = await nightIn(world, changing(world, [{ afterMs: 3 * HOUR, backlog: cartBacklog(2) }]));
    expect(result.exitCode).toBe(0);
    const ledger = world.ledger() as unknown as { phase: string; backlog: { key: string; rank: number }[]; watch: { checks: number; added: { keys: string[] }[]; endedAt: string; nextCheckAt?: string } };
    expect(ledger.phase).toBe("done");
    expect(ledger.backlog.map((bug) => `${bug.key}:${bug.rank}`)).toEqual(["gh-1:1", "gh-2:2"]);
    expect(world.ledger().bugs["gh-1"]?.state).toBe("published");
    expect(world.ledger().bugs["gh-2"]?.state).toBe("published");
    expect(world.prs()).toHaveLength(2);
    expect(ledger.watch.added).toHaveLength(1);
    expect(ledger.watch.added[0]?.keys).toEqual(["gh-2"]);
    expect(ledger.watch.nextCheckAt).toBeUndefined();
    expect(ledger.watch.checks).toBeGreaterThanOrEqual(14);
    expect(ledger.watch.checks).toBeLessThanOrEqual(18);

    const added = eventsOf(world, "triage.added");
    expect(added).toHaveLength(1);
    expect(added[0]?.data["bugs"]).toEqual([{ key: "gh-2", rank: 2, title: expect.any(String) as string, members: ["gh-2"], source: "github" }]);
    // The waits: one `watch.waiting` per wait, with its round, and none of them is a pause.
    const waits = eventsOf(world, "watch.waiting");
    expect(waits.map((event) => event.data["round"])).toEqual(Array.from({ length: waits.length }, (_, index) => index + 1));
    expect(waits.length).toBeGreaterThanOrEqual(14);
    expect(world.types()).not.toContain("night.paused");
    // The new bug's work comes after the event that announced it, and the night ends with the report.
    const types = world.types();
    expect(types.indexOf("triage.added")).toBeLessThan(types.findIndex((type, index) => index > types.indexOf("triage.added") && type === "step.started"));
    expect(types.at(-1)).toBe("night.finished");
    const report = world.report();
    expect(report).toContain("On watch: the night kept watch for ");
    expect(report).toContain("Bugs that came in during the night: gh-2");
    expect(report).toContain(`looked for new bugs ${ledger.watch.checks} time(s)`);
  }, NIGHT_TIMEOUT_MS);

  it("takes only what night.maxBugs still allows for the whole night, with the next ranks, and never adds a bug twice", async () => {
    const { tirion, agents } = twoBugs();
    const world = createPbmWorld(tempDir(), { backlog: cartBacklog(1), tirion, agents, config: { night: { maxBugs: 2, watch: true, watchMinutes: 60, deadline: deadlineIn(4) } } });
    await nightIn(world, changing(world, [{ afterMs: HOUR, backlog: cartBacklog(4) }]));
    const ledger = world.ledger();
    expect(ledger.backlog.map((bug) => bug.key)).toEqual(["gh-1", "gh-2"]);
    expect(eventsOf(world, "triage.added")).toHaveLength(1);
    expect(Object.keys(ledger.bugs)).toEqual(["gh-1", "gh-2"]);
  }, NIGHT_TIMEOUT_MS);

  it("with nothing new it waits on: no event but the waits, and a bug it already holds is not added again", async () => {
    const world = createPbmWorld(tempDir(), { config: { night: { watch: true, watchMinutes: 30, deadline: deadlineIn(3) } } });
    expect((await nightIn(world)).exitCode).toBe(0);
    expect(world.types()).not.toContain("triage.added");
    expect(world.ledger().backlog).toHaveLength(1);
    const ledger = world.ledger() as unknown as { watch: { checks: number; added: unknown[] } };
    expect(ledger.watch.added).toEqual([]);
    expect(ledger.watch.checks).toBeGreaterThanOrEqual(4);
    expect(world.report()).toContain("No bug came in during the night.");
  }, NIGHT_TIMEOUT_MS);

  it("a bug that fell below the cut of the first triage is a new candidate, taken when maxBugs allows", async () => {
    const { tirion, agents } = twoBugs();
    // maxBugs 2, three reports: the first triage keeps two, the third is not taken because the night is full.
    const full = createPbmWorld(tempDir(), { backlog: cartBacklog(3), tirion, agents, config: { night: { maxBugs: 2, watch: true, watchMinutes: 60, deadline: deadlineIn(3) } } });
    await nightIn(full);
    expect(full.ledger().backlog.map((bug) => bug.key)).toEqual(["gh-1", "gh-2"]);
    expect(eventsOf(full, "triage.added")).toHaveLength(0);
    // maxBugs 3 with the cut at the first triage's own limit of maxBugs: the third report came in at the first look.
    const roomy = createPbmWorld(tempDir(), { backlog: cartBacklog(1), tirion: [...tirion, ...tirion], agents: { "skeptic-reviewer": [...(agents["skeptic-reviewer"] ?? []), ...(agents["skeptic-reviewer"] ?? [])] }, config: { night: { maxBugs: 3, watch: true, watchMinutes: 60, deadline: deadlineIn(3) } } });
    await nightIn(roomy, changing(roomy, [{ afterMs: 1, backlog: cartBacklog(3) }]));
    expect(roomy.ledger().backlog.map((bug) => bug.key)).toEqual(["gh-1", "gh-2", "gh-3"]);
    expect(eventsOf(roomy, "triage.added")).toHaveLength(1);
  }, NIGHT_TIMEOUT_MS);

  it("a source that cannot be reached during a check is an outage: the night pauses and goes on", async () => {
    const world = createPbmWorld(tempDir(), { health: [false, true], config: { night: { watch: true, watchMinutes: 30, deadline: deadlineIn(3) } } });
    expect((await nightIn(world, githubFailing(1, 1, () => new SourceUnavailableError("HTTP 503")))).exitCode).toBe(0);
    expect(eventsOf(world, "night.paused")).toHaveLength(1);
    expect(eventsOf(world, "night.unpaused")).toHaveLength(1);
    expect(world.ledger().phase).toBe("done");
    expect(world.ledger().bugs["gh-1"]?.state).toBe("published");
  }, NIGHT_TIMEOUT_MS);

  it("a refused token during a check stops the night", async () => {
    const world = createPbmWorld(tempDir(), { config: { night: { watch: true, watchMinutes: 30, deadline: deadlineIn(3) } } });
    const result = await nightIn(world, githubFailing(1, 1, () => new SourceAuthError("HTTP 401")));
    expect(result.exitCode).toBe(5);
    expect(eventsOf(world, "night.stopped")).toHaveLength(1);
    expect(world.ledger().bugs["gh-1"]?.state).toBe("published");
  }, NIGHT_TIMEOUT_MS);

  it("an abort during a wait ends the run with exit 130, and the next run keeps the saved wait without a second watch.waiting", async () => {
    const world = createPbmWorld(tempDir(), { config: { night: { watch: true, watchMinutes: 30, deadline: deadlineIn(2) } } });
    const controller = new AbortController();
    const result = await nightIn(
      world,
      (ports) => ({
        ...ports,
        clock: {
          now: () => ports.clock.now(),
          sleep: (ms, signal) => {
            if (eventsOf(world, "watch.waiting").length > 0) {
              controller.abort(new Error("stop"));
            }
            return ports.clock.sleep(ms, signal);
          },
        },
      }),
      { signal: controller.signal },
    );
    expect(result.exitCode).toBe(130);
    expect(world.types()).toContain("night.interrupted");
    const first = eventsOf(world, "watch.waiting");
    expect(first).toHaveLength(1);
    const again = await nightIn(world);
    expect(again.exitCode).toBe(0);
    expect(eventsOf(world, "watch.waiting").filter((event) => event.data["round"] === 1)).toHaveLength(1);
    expect(world.ledger().phase).toBe("done");
  }, NIGHT_TIMEOUT_MS);

  it("a kill between the ledger write of a check and its event: the next run writes triage.added once, marked as recovered", async () => {
    const { tirion, agents } = twoBugs();
    const world = createPbmWorld(tempDir(), { backlog: cartBacklog(1), tirion, agents, config: { night: { watch: true, watchMinutes: 30, deadline: deadlineIn(3) } } });
    await nightIn(world, changing(world, [{ afterMs: 30 * 60_000, backlog: cartBacklog(2) }]));
    const file = `${world.root}/runs/${world.nightId()}/events.jsonl`;
    const lines = readFileSync(file, "utf8").split("\n").filter((line) => line !== "");
    const kept = lines.filter((line) => !line.includes('"type":"triage.added"'));
    expect(kept.length).toBe(lines.length - 1);
    writeFileSync(file, `${kept.join("\n")}\n`);
    const ledgerFile = `${world.stateDir}/nights/${world.nightId()}/ledger.json`;
    writeFileSync(ledgerFile, readFileSync(ledgerFile, "utf8").replace('"phase": "done"', '"phase": "bugs"'));
    expect((await nightIn(world)).exitCode).toBe(0);
    const added = eventsOf(world, "triage.added");
    expect(added).toHaveLength(1);
    expect(added[0]?.data["recovered"]).toBe(true);
    expect(world.ledger().backlog.map((bug) => bug.key)).toEqual(["gh-1", "gh-2"]);
    expect(world.prs()).toHaveLength(2);
  }, NIGHT_TIMEOUT_MS);

  it("pbm run after the deadline still finishes the report, and pbm status says when the next look is", async () => {
    const world = createPbmWorld(tempDir(), { config: { night: { watch: true, watchMinutes: 30, deadline: deadlineIn(2) } } });
    const controller = new AbortController();
    await nightIn(
      world,
      (ports) => ({
        ...ports,
        clock: { now: () => ports.clock.now(), sleep: (ms, signal) => { controller.abort(new Error("stop")); return ports.clock.sleep(ms, signal); } },
      }),
      { signal: controller.signal },
    );
    const status = await mainIn(world, ["status", "--config", world.configPath]);
    expect(status.out.join("\n")).toMatch(/On watch\. Next look for new bugs at \d\d:\d\d/);
    // The deadline passes while the process is dead: the next run ends the watch and writes the report.
    const ledgerFile = `${world.stateDir}/nights/${world.nightId()}/ledger.json`;
    writeFileSync(ledgerFile, readFileSync(ledgerFile, "utf8").replace(/"deadlineAt": "[^"]*"/, '"deadlineAt": "2020-01-01T00:00:00.000Z"'));
    expect((await nightIn(world)).exitCode).toBe(0);
    expect(world.ledger().phase).toBe("done");
    expect(world.report()).toContain("On watch: the night kept watch for ");
    expect(world.types().at(-1)).toBe("night.finished");
  }, NIGHT_TIMEOUT_MS);
});
