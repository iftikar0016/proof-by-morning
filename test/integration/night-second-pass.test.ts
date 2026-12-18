import { describe, expect, it } from "vitest";
import type { NightPorts } from "../../src/night/ports.js";
import { nightIn } from "../helpers/pbm-inprocess.js";
import { agentFixture, cartBacklog, createPbmWorld, tirionFixture } from "../helpers/pbm-world.js";
import type { AgentAnswer, PbmWorld } from "../helpers/pbm-world.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";
import { useTempDirs } from "../helpers/tmp.js";

// The second pass (SPEC 5.1) and a run that asks for a permission (SPEC 9.3), with the fake Tirion.
useRealProcessTimeout();
const tempDir = useTempDirs();
const NIGHT_TIMEOUT_MS = 120_000;
const HOUR = 3_600_000;

function deadlineIn(hours: number): string {
  const at = new Date(Date.now() + hours * HOUR);
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

const REPRO = tirionFixture("repro-then-fix.json")[0];
const FIX = tirionFixture("repro-then-fix.json")[1];
const NO_TEST = tirionFixture("cannot-reproduce.json")[0];
const NOTHING = { note: "fixer: changes nothing", answer: "I could not fix it.\n" };
const PASSING_TEST = { note: "reproducer: a test that passes", writeFiles: { "test/passes.test.ts": 'import { expect, it } from "vitest";\n\nit("passes", () => {\n  expect(1).toBe(1);\n});\n' }, answer: "Added a test.\n" };
const ASKED = { exit: 1, stderr: "permission: web_search denied under fail-on-ask: the tool is not allowed\n" };

/** The reviewer's answers for the attempts that get to it, in order (an answer names its attempt). */
function reviewers(...attempts: number[]): Record<string, AgentAnswer[]> {
  const one = agentFixture("default.json")["skeptic-reviewer"]?.[0] as { text: string } | undefined;
  if (one === undefined) {
    throw new Error("the default fixture has no reviewer answer");
  }
  return { "skeptic-reviewer": attempts.map((attempt) => ({ text: one.text.replace('"attempt":1', `"attempt":${attempt}`) })) };
}

/**
 * gh-1 proven (2 calls), gh-2 no test (1), gh-3 given up after 3 empty fixes (4), gh-4 a test that passes (1): 8 calls. The second
 * pass is gh-2's reproduce and fix (calls 8 and 9) and gh-3's one more fix (call 10).
 */
const SCRIPT = [REPRO, FIX, NO_TEST, REPRO, NOTHING, NOTHING, NOTHING, PASSING_TEST, REPRO, FIX, FIX];

function night(config: Record<string, unknown> = {}, tirion: readonly unknown[] = SCRIPT): PbmWorld {
  return createPbmWorld(tempDir(), { backlog: cartBacklog(4), tirion, agents: reviewers(1, 1, 4), config: { night: { watch: true, watchMinutes: 60, deadline: deadlineIn(3) }, spend: { maxUsdPerNight: 1000 }, ...config } });
}

const eventsOf = (world: PbmWorld, type: string): ReturnType<PbmWorld["events"]> => world.events().filter((event) => event.type === type);
const callsOf = (world: PbmWorld): ReturnType<PbmWorld["calls"]> => world.calls();

interface SecondOnDisk {
  secondPass?: { keys: string[]; endedAt?: string };
  bugs: Record<string, { state: string; attempts: number; secondPass?: { wasState: string; kind: string; endedAt?: string } }>;
}
const ledgerOf = (world: PbmWorld): SecondOnDisk => world.ledger();

/** Aborts the night on its `n`th Tirion call (counted in this run) without making the call: a kill inside a step. */
function killOnTirionCall(controller: AbortController, n: number): (ports: NightPorts) => NightPorts {
  return (ports) => {
    let calls = 0;
    const tirion = new Proxy(ports.tirion, {
      get(target, property) {
        if (property === "run") {
          return (req: Parameters<typeof target.run>[0], signal?: AbortSignal) => {
            calls += 1;
            if (calls === n) {
              controller.abort(new Error("kill"));
              return Promise.reject(new Error("killed"));
            }
            return target.run(req, signal);
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    return { ...ports, tirion };
  };
}

describe("the Tirion command line", () => {
  it("carries --deny-tool web* by default and none with denyTools []", async () => {
    const by = night();
    await nightIn(by);
    const argv = callsOf(by)[0]?.argv ?? [];
    expect(argv.slice(argv.indexOf("--deny-tool"), argv.indexOf("--deny-tool") + 2)).toEqual(["--deny-tool", "web*"]);
    const none = createPbmWorld(tempDir(), { config: { tirion: { denyTools: [] } } });
    await nightIn(none);
    expect(callsOf(none)[0]?.argv).not.toContain("--deny-tool");
  }, NIGHT_TIMEOUT_MS);
});

describe("a run that asks for a permission", () => {
  it("is tried once more at once with a line of ours, then the bug is not reproduced with the reason; no night stop after many", async () => {
    const world = createPbmWorld(tempDir(), { backlog: cartBacklog(4), tirion: Array.from({ length: 8 }, () => ASKED), config: { night: { maxBugs: 4 } } });
    const result = await nightIn(world);
    expect(result.exitCode).toBe(0);
    const ledger = ledgerOf(world) as unknown as { bugs: Record<string, { state: string; reason?: string; failures?: unknown }> };
    for (const key of ["gh-1", "gh-2", "gh-3", "gh-4"]) {
      expect(ledger.bugs[key]?.state).toBe("not_reproduced");
      expect(ledger.bugs[key]?.reason).toBe("Tirion asked for a tool it may not use (web_search)");
      expect(ledger.bugs[key]?.failures).toBeUndefined();
    }
    const calls = callsOf(world);
    expect(calls).toHaveLength(8);
    expect(calls[0]?.prompt).not.toContain("Your last run was stopped");
    expect(calls[1]?.prompt).toContain("Your last run was stopped because it asked for the tool web_search, which is not available. Do not ask for it.");
    expect(world.types()).not.toContain("night.paused");
    expect(world.types()).not.toContain("night.stopped");
  }, NIGHT_TIMEOUT_MS);

  it("leaves a hostile tool name out of the line", async () => {
    const hostile = { exit: 1, stderr: "permission: Web$Search;rm denied under fail-on-ask\n" };
    const world = createPbmWorld(tempDir(), { tirion: [hostile, REPRO, FIX], agents: reviewers(1) });
    await nightIn(world);
    const calls = callsOf(world);
    expect(calls[1]?.prompt).toContain("Your last run was stopped because it asked for a permission. Do not ask for any permission.");
    expect(calls[1]?.prompt).not.toContain("Web$Search");
    expect(world.ledger().bugs["gh-1"]?.state).toBe("published");
  }, NIGHT_TIMEOUT_MS);

  it("at the fix step uses up one attempt with that reason", async () => {
    const world = createPbmWorld(tempDir(), { tirion: [REPRO, ASKED, FIX], agents: reviewers(2) });
    expect((await nightIn(world)).exitCode).toBe(0);
    expect(world.ledger().bugs["gh-1"]?.state).toBe("published");
    expect(world.ledger().bugs["gh-1"]?.attempts).toBe(2);
    expect(callsOf(world)[2]?.prompt).toContain("Attempt 1 failed");
  }, NIGHT_TIMEOUT_MS);
});

describe("the second pass", () => {
  it("covers only the eligible bugs, in rank order, once, and says so in events, report and status lines", async () => {
    const world = night();
    expect((await nightIn(world)).exitCode).toBe(0);
    const ledger = ledgerOf(world);
    expect(ledger.secondPass?.keys).toEqual(["gh-2", "gh-3"]);
    expect(ledger.secondPass?.endedAt).toBeDefined();
    expect(ledger.bugs["gh-1"]?.secondPass).toBeUndefined();
    expect(ledger.bugs["gh-4"]?.secondPass).toBeUndefined();
    expect(ledger.bugs["gh-4"]?.state).toBe("not_reproduced");
    expect(ledger.bugs["gh-2"]).toMatchObject({ state: "published", secondPass: { wasState: "not_reproduced", kind: "reproduce" } });
    expect(ledger.bugs["gh-3"]).toMatchObject({ state: "published", attempts: 4, secondPass: { wasState: "gave_up", kind: "fix" } });
    // Exactly one more call for the given-up bug, and no second reproduce for it.
    const calls = callsOf(world);
    expect(calls).toHaveLength(11);
    expect(calls[8]?.prompt).toContain("An earlier run in this night wrote no test for this bug.");
    expect(calls[8]?.prompt).toContain("<<<DATA EARLIER_ANSWER");
    expect(calls[8]?.prompt).toContain("I could not reproduce the bug");
    expect(calls[10]?.prompt).toContain("This is attempt 4.");
    expect(calls[10]?.prompt).toContain("Attempt 3 failed");
    expect(calls[7]?.prompt).not.toContain("An earlier run in this night");

    expect(eventsOf(world, "secondpass.started")).toHaveLength(1);
    expect(eventsOf(world, "secondpass.started")[0]?.data["keys"]).toEqual(["gh-2", "gh-3"]);
    expect(eventsOf(world, "secondpass.bug").map((event) => `${event.bugKey ?? ""}:${String(event.data["was"])}`)).toEqual(["gh-2:not_reproduced", "gh-3:gave_up"]);
    expect(eventsOf(world, "secondpass.finished")).toHaveLength(1);
    expect(eventsOf(world, "secondpass.finished")[0]?.data["counts"]).toEqual({ published: 2 });
    const types = world.types();
    expect(types.indexOf("secondpass.started")).toBeLessThan(types.indexOf("watch.waiting"));
    const report = world.report();
    expect(report).toContain("Second pass: 2 bugs, 2 newly proven.");
    expect(report).toContain("result of the second pass; the first pass ended as: not reproduced");
    expect(report).toContain("the first pass ended as: given up");
  }, NIGHT_TIMEOUT_MS);

  it("is stopped by a night cap and leaves the rest as the first pass ended them", async () => {
    // 9 Tirion calls for the night: the first pass uses 8, gh-2's reproduce is the 9th, its fix is capped.
    const world = night({ tirion: { maxCallsPerNight: 9 } });
    await nightIn(world);
    const ledger = ledgerOf(world);
    expect(ledger.bugs["gh-3"]?.secondPass).toBeUndefined();
    expect(ledger.bugs["gh-3"]?.state).toBe("gave_up");
    expect(ledger.bugs["gh-2"]?.state).toBe("gave_up");
    expect(callsOf(world)).toHaveLength(9);
    expect(world.types()).toContain("cap.hit");
  }, NIGHT_TIMEOUT_MS);

  it("changes nothing with secondPass false or with watch false", async () => {
    for (const config of [{ night: { secondPass: false } }, { night: { watch: false } }]) {
      const world = night(config);
      expect((await nightIn(world)).exitCode).toBe(0);
      expect(callsOf(world)).toHaveLength(8);
      expect(ledgerOf(world).secondPass).toBeUndefined();
      expect(world.types().some((type) => type.startsWith("secondpass."))).toBe(false);
      expect(world.report()).not.toContain("Second pass");
      expect(world.ledger().bugs["gh-2"]?.state).toBe("not_reproduced");
      expect(world.ledger().bugs["gh-3"]?.state).toBe("gave_up");
    }
  }, NIGHT_TIMEOUT_MS);

  // The fake reviewer hands out its answers from the start in every process, so the restart is given the ones it will need.
  for (const kill of [{ name: "inside the first bug's step", call: 1, left: [1, 4] }, { name: "inside the second bug's step", call: 3, left: [4] }]) {
    it(`a kill ${kill.name} and a restart: finished ones are not redone, the rest is done, the events are complete and not doubled`, async () => {
      const world = night();
      const first = new AbortController();
      // The first run of the night makes the 8 calls of the first pass; the kill is the `call`th call after them.
      const wrap = killOnTirionCall(first, 8 + kill.call);
      const interrupted = await nightIn(world, wrap, { signal: first.signal });
      expect(interrupted.exitCode).toBe(130);
      expect(ledgerOf(world).secondPass?.endedAt).toBeUndefined();
      world.setAgents(reviewers(...kill.left));
      expect((await nightIn(world)).exitCode).toBe(0);
      const ledger = ledgerOf(world);
      expect(ledger.secondPass?.endedAt).toBeDefined();
      expect(ledger.bugs["gh-2"]?.state).toBe("published");
      expect(ledger.bugs["gh-3"]?.state).toBe("published");
      expect(eventsOf(world, "secondpass.started")).toHaveLength(1);
      expect(eventsOf(world, "secondpass.bug").map((event) => event.bugKey)).toEqual(["gh-2", "gh-3"]);
      expect(eventsOf(world, "secondpass.finished")).toHaveLength(1);
      expect(world.prs()).toHaveLength(3);
      expect(world.report()).toContain("Second pass: 2 bugs, 2 newly proven.");
    }, NIGHT_TIMEOUT_MS);
  }
});
