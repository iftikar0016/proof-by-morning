import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { InterruptSignal } from "../../src/night/interrupt.js";
import type { NightPorts } from "../../src/night/ports.js";
import { TirionFailedError } from "../../src/roles/tirion-call.js";
import { nightIn } from "../helpers/pbm-inprocess.js";
import { createPbmWorld, tirionFixture } from "../helpers/pbm-world.js";
import type { PbmWorld } from "../helpers/pbm-world.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";
import { useTempDirs } from "../helpers/tmp.js";

// SIGINT and SIGTERM (SPEC 6.5), in this process: the signal is aborted with the reason the CLI gives, at the moment a port is
// asked for something, or when the log says the night is waiting. Nothing here needs `ps`; the e2e test of the built program
// does the part that does (no Tirion left, the second signal).
useRealProcessTimeout();
const tempDir = useTempDirs();
const NIGHT_TIMEOUT_MS = 120_000;
const SIGNALS = ["SIGINT", "SIGTERM"] as const;
type Wrap = (ports: NightPorts) => NightPorts;

/** `target` with some members replaced; the rest are the target's own, called on the target (a class with private state works). */
function over<T extends object>(target: T, overrides: Record<string, unknown>): T {
  return new Proxy(target, {
    get(real, key) {
      if (typeof key === "string" && key in overrides) {
        return overrides[key];
      }
      const value: unknown = Reflect.get(real, key, real);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(real) : value;
    },
  });
}

interface Interrupter {
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  /** Aborts once, like the first signal does. */
  fire(): void;
}

function interrupter(name: string): Interrupter {
  const controller = new AbortController();
  return {
    controller,
    signal: controller.signal,
    fire: () => {
      if (!controller.signal.aborted) {
        controller.abort(new InterruptSignal(name));
      }
    },
  };
}

/** Fires when `seen` says so, looked at every 20 ms. */
function fireWhen(who: Interrupter, seen: () => boolean): void {
  const timer = setInterval(() => {
    if (seen()) {
      clearInterval(timer);
      who.fire();
    }
  }, 20);
  who.controller.signal.addEventListener("abort", () => clearInterval(timer));
  setTimeout(() => clearInterval(timer), NIGHT_TIMEOUT_MS).unref();
}

function logHas(world: PbmWorld, type: string): () => boolean {
  return () => {
    try {
      return world.types().includes(type);
    } catch {
      return false;
    }
  };
}

function modelAsked(who: Interrupter, agent: string): Wrap {
  return (ports) =>
    ({
      ...ports,
      model: over(ports.model, {
        generate: (request: { agent: { id: string } }, ...rest: unknown[]) => {
          if (request.agent.id === agent) {
            who.fire();
          }
          return (ports.model.generate as (...args: unknown[]) => unknown)(request, ...rest);
        },
      }),
    });
}

interface Phase {
  readonly name: string;
  readonly tirion?: string | readonly unknown[];
  readonly health?: readonly boolean[];
  /** Real time for the waits, ended by the signal. */
  readonly realClock?: boolean;
  /** Failures the interrupted run has counted, legitimately, before the signal came. */
  readonly counted?: number;
  /** Arms the interruption: returns the wrapper of the ports, or undefined if it only watches the log. */
  readonly arm: (world: PbmWorld, who: Interrupter) => Wrap | undefined;
}

const FAILS_ONCE: Wrap = (ports) => {
  let calls = 0;
  return { ...ports, tirion: over(ports.tirion, { run: (req: never, signal?: AbortSignal) => (++calls === 1 ? Promise.reject(new TirionFailedError("reproducer", "exit 1")) : ports.tirion.run(req, signal)) }) };
};

const PHASES: readonly Phase[] = [
  { name: "triage", arm: (_world, who) => modelAsked(who, "triage-agent") },
  {
    name: "the baseline",
    arm: (_world, who) => (ports) =>
      ({
        ...ports,
        testbox: over(ports.testbox, {
          run: (...args: Parameters<NightPorts["testbox"]["run"]>) => {
            who.fire();
            return ports.testbox.run(...args);
          },
        }),
      }),
  },
  {
    name: "the fix",
    tirion: "hang-on-fix.json",
    arm: (_world, who) => (ports) => {
      let calls = 0;
      return {
        ...ports,
        tirion: over(ports.tirion, {
          run: (req: Parameters<NightPorts["tirion"]["run"]>[0], signal?: AbortSignal) => {
            calls += 1;
            const running = ports.tirion.run(req, signal);
            if (calls === 2) {
              // The fixer hangs, writing heartbeat.log: the signal comes while it is running.
              fireWhen(who, () => existsSync(join(req.worktree, "heartbeat.log")));
            }
            return running;
          },
        }),
      };
    },
  },
  {
    name: "the publish",
    arm: (_world, who) => (ports) =>
      ({
        ...ports,
        github: over(ports.github, {
          openDraftPr: (...args: Parameters<NightPorts["github"]["openDraftPr"]>) => {
            who.fire();
            return ports.github.openDraftPr(...args);
          },
        }),
      }),
  },
  { name: "the report", arm: (_world, who) => modelAsked(who, "reporter-agent") },
  {
    name: "an outage wait of Tirion",
    tirion: [{ exit: 75 }, ...(tirionFixture("repro-then-fix.json"))],
    realClock: true,
    arm: (world, who) => {
      fireWhen(who, logHas(world, "provider.waiting"));
      return undefined;
    },
  },
  {
    name: "a pause for an outage",
    health: [false, true],
    realClock: true,
    arm: (world, who) => {
      fireWhen(who, logHas(world, "night.paused"));
      return FAILS_ONCE;
    },
  },
  {
    name: "a backoff",
    realClock: true,
    counted: 1,
    arm: (world, who) => {
      fireWhen(who, logHas(world, "night.paused"));
      return FAILS_ONCE;
    },
  },
];

function finishedNight(world: PbmWorld): void {
  const ledger = world.ledger();
  expect(ledger.phase).toBe("done");
  expect(ledger.bugs["gh-1"]?.state).toBe("published");
  expect(world.prs()).toHaveLength(1);
}

describe("a signal during", () => {
  for (const phase of PHASES) {
    for (const name of SIGNALS) {
      it(`${phase.name} (${name}): exit 130, one night.interrupted, lock released, no failure counted; a restart finishes the night with one PR`, async () => {
        const world = createPbmWorld(tempDir(), { ...(phase.tirion === undefined ? {} : { tirion: phase.tirion }), ...(phase.health === undefined ? {} : { health: phase.health }) });
        const who = interrupter(name);
        const wrap = phase.arm(world, who);
        if (phase.realClock === true) {
          world.env["FAKE_REAL_CLOCK"] = "1";
        }
        const first = await nightIn(world, wrap ?? ((ports) => ports), { signal: who.signal });
        delete world.env["FAKE_REAL_CLOCK"];

        expect(first.exitCode).toBe(130);
        expect(first.error).toContain(name);
        const interrupted = world.events().filter((event) => event.type === "night.interrupted");
        expect(interrupted).toHaveLength(1);
        expect(interrupted[0]?.data).toMatchObject({ signal: name });
        expect(existsSync(join(world.stateDir, "lock"))).toBe(false);
        const ledger = world.ledger();
        expect(ledger.phase).not.toBe("done");
        expect(ledger.stop).toBeUndefined();
        expect(world.types()).not.toContain("night.stopped");
        const entry = ledger.bugs["gh-1"];
        expect(entry?.state).not.toBe("errored");
        expect(entry?.failures?.count ?? 0).toBeLessThanOrEqual(phase.counted ?? 0);
        const processes = (ledger as unknown as { processes: { endReason?: string }[] }).processes;
        expect(processes.at(-1)?.endReason).toBe("interrupted");

        const second = await nightIn(world);
        expect(second.exitCode).toBe(0);
        finishedNight(world);
        expect(world.types()).toContain("night.resumed");
        expect(world.events().filter((event) => event.type === "night.interrupted")).toHaveLength(1);
      }, NIGHT_TIMEOUT_MS);
    }
  }

  it("the start, before anything was done, changes nothing and exits 130", async () => {
    const world = createPbmWorld(tempDir());
    const who = interrupter("SIGTERM");
    who.fire();
    const result = await nightIn(world, (ports) => ports, { signal: who.signal });
    expect(result.exitCode).toBe(130);
    expect(existsSync(join(world.stateDir, "current-night"))).toBe(false);
    expect(existsSync(join(world.stateDir, "lock"))).toBe(false);
    expect((await nightIn(world)).exitCode).toBe(0);
    finishedNight(world);
  }, NIGHT_TIMEOUT_MS);
});

describe("the list of processes of a night", () => {
  it("closes an entry that a kill left open, says honestly why, and names it as the previous process", async () => {
    const world = createPbmWorld(tempDir());
    const who = interrupter("SIGINT");
    expect((await nightIn(world, modelAsked(who, "reporter-agent"), { signal: who.signal })).exitCode).toBe(130);
    // A process that was killed: it was added to the list and never ended.
    const file = join(world.stateDir, "nights", world.nightId(), "ledger.json");
    const ledger = JSON.parse(readFileSync(file, "utf8")) as { processes: Record<string, unknown>[] };
    const killed = 2_000_000_000;
    ledger.processes.push({ pid: killed, startedAt: "2026-12-18T23:00:00.000Z" });
    writeFileSync(file, JSON.stringify(ledger, null, 2));

    expect((await nightIn(world)).exitCode).toBe(0);

    const processes = (world.ledger() as unknown as { processes: { pid: number; endedAt?: string; endReason?: string }[] }).processes;
    expect(processes).toHaveLength(3);
    expect(processes[0]).toMatchObject({ endReason: "interrupted" });
    expect(processes[1]?.pid).toBe(killed);
    expect(processes[1]?.endedAt).toBeUndefined();
    expect(processes[1]?.endReason).toMatch(/^no end was recorded: it was killed or the machine stopped; found by process \d+ at \d{4}-/);
    expect(processes[2]).toMatchObject({ pid: process.pid, endReason: "finished" });
    const resumed = world.events().filter((event) => event.type === "night.resumed");
    expect(resumed.at(-1)?.data).toMatchObject({ previousPid: killed });
  }, NIGHT_TIMEOUT_MS);
});
