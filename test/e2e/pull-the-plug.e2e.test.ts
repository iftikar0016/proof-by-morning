import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import type { PbmEvent } from "../../src/types.js";
import type { FakeCall } from "../helpers/fake-tirion.js";
import { createPbmWorld, tirionFixture } from "../helpers/pbm-world.js";
import type { PbmWorld, RunResult } from "../helpers/pbm-world.js";
import { isAlive, killIfOurs, waitDead, waitFor } from "../helpers/procs.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";
import { useTempDirs } from "../helpers/tmp.js";
import type { ChildProcess } from "node:child_process";

// The restart test (SPEC 13, task 10): the built program is killed in the middle of a job and started again. Every wait is for a
// condition, with a limit; nothing waits for a fixed time except a check that something that is dead stays quiet.
useRealProcessTimeout();
const tempDir = useTempDirs();
const NIGHT_TIMEOUT_MS = 150_000;
const WAIT_MS = 45_000;
const DEAD_MS = 5_000;
const [REPRODUCE, FIX] = tirionFixture("repro-then-fix.json") as [unknown, unknown];
const HANG = { note: "hangs forever, writing heartbeat.log every 200 ms", hangMs: -1 };

interface Launched {
  readonly proc: ChildProcess;
  readonly done: Promise<RunResult>;
  readonly pid: number;
}

const worlds: PbmWorld[] = [];
const procs: ChildProcess[] = [];

afterEach(() => {
  // Whatever a test left running is ended by the pid it started, and only if it is still what it was.
  for (const proc of procs.splice(0)) {
    if (proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
      killIfOurs(proc.pid, "pbm.js");
    }
  }
  for (const world of worlds.splice(0)) {
    for (const call of world.calls()) {
      killIfOurs(call.pid, "fake-tirion.mjs");
    }
  }
});

function newWorld(options: Parameters<typeof createPbmWorld>[1] = {}): PbmWorld {
  const world = createPbmWorld(tempDir(), options);
  worlds.push(world);
  return world;
}

function launch(world: PbmWorld, extra: Record<string, string> = {}): Launched {
  const started = world.start(["run", "--config", world.configPath, "--fake"], extra);
  procs.push(started.proc);
  if (started.proc.pid === undefined) {
    throw new Error("pbm did not start");
  }
  return { ...started, pid: started.proc.pid };
}

async function kill9(run: Launched): Promise<void> {
  run.proc.kill("SIGKILL");
  const result = await run.done;
  expect(result.signal).toBe("SIGKILL");
}

function call(world: PbmWorld, index: number): Promise<FakeCall> {
  return waitFor(() => world.calls()[index], WAIT_MS, `fake-tirion call ${String(index + 1)}`);
}

/** The guards around the running Tirion calls, from their pidfiles. A guard outlives its call by a moment: it ends the group first. */
function guardPids(world: PbmWorld): number[] {
  const nights = join(world.stateDir, "nights");
  return readdirSync(nights).flatMap((night) => {
    const folder = join(nights, night, "guards");
    return existsSync(folder)
      ? readdirSync(folder)
          .filter((name) => name.endsWith(".json"))
          .map((name) => (JSON.parse(readFileSync(join(folder, name), "utf8")) as { pid: number }).pid)
      : [];
  });
}

function sizeOf(file: string): number {
  return existsSync(file) ? statSync(file).size : 0;
}

/** Waits until the call has written its heartbeat and written it again: it is hanging, and alive. */
async function beating(entry: FakeCall): Promise<string> {
  const file = join(entry.cwd, "heartbeat.log");
  const first = await waitFor(() => (sizeOf(file) > 0 ? sizeOf(file) : undefined), WAIT_MS, "heartbeat.log");
  await waitFor(() => (sizeOf(file) > first ? true : undefined), WAIT_MS, "heartbeat.log to grow");
  return file;
}

function waitForEvent(world: PbmWorld, test: (event: PbmEvent) => boolean, what: string): Promise<PbmEvent> {
  return waitFor(
    () => {
      try {
        return world.events().find(test);
      } catch {
        return undefined;
      }
    },
    WAIT_MS,
    what,
  );
}

function expectOnePublishedPr(world: PbmWorld): void {
  expect(world.ledger().phase).toBe("done");
  expect(world.ledger().bugs["gh-1"]?.state).toBe("published");
  expect(world.prs()).toHaveLength(1);
}

function expectSeqIncreasing(world: PbmWorld): void {
  const seqs = world.events().map((event) => event.seq);
  expect(seqs.length).toBeGreaterThan(1);
  seqs.forEach((seq, index) => {
    if (index > 0) {
      expect(seq).toBeGreaterThan(seqs[index - 1] as number);
    }
  });
}

function lockPid(world: PbmWorld): number {
  return (JSON.parse(readFileSync(join(world.stateDir, "lock"), "utf8")) as { pid: number }).pid;
}

/** Exit code 0; when it is not, the failure shows what the program printed, so a failure on a slower machine can be read. */
function expectEndedWell(result: { readonly code: number | null; readonly stdout: string; readonly stderr: string }): void {
  expect(result.code, `stderr: ${result.stderr.slice(-1500)}\nstdout: ${result.stdout.slice(-500)}`).toBe(0);
}

describe("pull the plug", () => {
  it("kill -9 while the fixer hangs: the Tirion process ends within 3 s, the lock names the dead pid, and a restart finishes the night without repeating the reproduce call", async () => {
    const world = newWorld({ tirion: "hang-on-fix.json" });
    const first = launch(world);
    const fixer = await call(world, 1);
    const heartbeat = await beating(fixer);

    await kill9(first);

    expect(await waitDead(fixer.pid, 3000)).toBe(true);
    const size = sizeOf(heartbeat);
    await sleep(500); // dead is dead: this only shows that nothing else writes the file
    expect(sizeOf(heartbeat)).toBe(size);
    expect(lockPid(world)).toBe(first.pid);
    expect(isAlive(first.pid)).toBe(false);

    const second = await world.fake();
    expect(second.code).toBe(0);

    const resumed = world.events().filter((event) => event.type === "night.resumed");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.data).toMatchObject({ previousPid: first.pid });
    expectSeqIncreasing(world);
    expect(world.calls()).toHaveLength(3);
    expectOnePublishedPr(world);
    const mine = world.events().filter((event) => event.pid === resumed[0]?.pid && event.bugKey === "gh-1");
    const reproduced = mine.filter((event) => event.data["step"] === "reproduce");
    expect(reproduced.filter((event) => event.type === "step.started").length === 0 || reproduced.filter((event) => event.type === "step.finished").every((event) => event.data["memo"] === true)).toBe(true);
  }, NIGHT_TIMEOUT_MS);

  it("kill -9 during reproduce: the reproduce call runs again in a fresh worktree and the night ends the same", async () => {
    const world = newWorld({ tirion: [HANG, REPRODUCE, FIX] });
    const first = launch(world);
    const hanging = await call(world, 0);
    const heartbeat = await beating(hanging);
    await kill9(first);
    expect(await waitDead(hanging.pid, DEAD_MS)).toBe(true);

    expectEndedWell(await world.fake());

    expect(world.calls()).toHaveLength(3);
    expect(world.calls()[1]?.cwd).toBe(hanging.cwd);
    expect(existsSync(heartbeat)).toBe(false); // a fresh worktree: what the killed call left in it is gone
    expectSeqIncreasing(world);
    expectOnePublishedPr(world);
  }, NIGHT_TIMEOUT_MS);

  it("kill -9 twice, during reproduce and then during fix: still one PR, still published", async () => {
    const world = newWorld({ tirion: [HANG, REPRODUCE, HANG, FIX] });
    const first = launch(world);
    const reproducing = await call(world, 0);
    await beating(reproducing);
    await kill9(first);

    const second = launch(world);
    const fixing = await call(world, 2);
    await beating(fixing);
    await kill9(second);
    expect(await waitDead(fixing.pid, DEAD_MS)).toBe(true);

    expectEndedWell(await world.fake());

    expect(world.calls()).toHaveLength(4);
    expect(world.events().filter((event) => event.type === "night.resumed")).toHaveLength(2);
    expectSeqIncreasing(world);
    expectOnePublishedPr(world);
  }, NIGHT_TIMEOUT_MS);

  it("kill -9 while the Skeptic reviewer's model call hangs: after the restart the bug is published and Tirion is not called again", async () => {
    const world = newWorld({ agents: { "skeptic-reviewer": [{ hangMs: 600_000 }] } });
    const first = launch(world);
    await waitForEvent(world, (event) => event.type === "step.started" && event.data["step"] === "skeptic", "the skeptic step");
    expect(world.calls()).toHaveLength(2);
    await kill9(first);
    world.setAgents({});

    expectEndedWell(await world.fake());

    expect(world.calls()).toHaveLength(2);
    expectSeqIncreasing(world);
    expectOnePublishedPr(world);
  }, NIGHT_TIMEOUT_MS);

  it("kill -9 during an outage wait: the wait starts again from zero after the restart, and the bug finishes", async () => {
    const world = newWorld({ tirion: [{ exit: 75 }, { exit: 75 }, REPRODUCE, FIX] });
    const first = launch(world, { FAKE_REAL_CLOCK: "1" });
    const waiting = await waitForEvent(world, (event) => event.type === "provider.waiting", "the first outage wait");
    await kill9(first);

    expectEndedWell(await world.fake());

    const waits = world.events().filter((event) => event.type === "provider.waiting");
    expect(waits.length).toBeGreaterThanOrEqual(2);
    const again = waits.find((event) => event.pid !== first.pid);
    expect(again?.data).toEqual(waiting.data);
    expect(again?.data).toMatchObject({ attempt: 1, waitedMs: 0 });
    expect(world.calls()).toHaveLength(4);
    expectSeqIncreasing(world);
    expectOnePublishedPr(world);
  }, NIGHT_TIMEOUT_MS);

  it("kill -9 during a watch wait: the saved wait is kept, no second watch.waiting for it, and nothing is added or worked on twice", async () => {
    const world = newWorld({ config: { night: { watch: true, watchMinutes: 30 } } });
    const first = launch(world, { FAKE_REAL_CLOCK: "1" });
    await waitForEvent(world, (event) => event.type === "watch.waiting", "the first wait on watch");
    await kill9(first);

    expectEndedWell(await world.fake());

    const waits = world.events().filter((event) => event.type === "watch.waiting");
    expect(waits.filter((event) => event.data["round"] === 1)).toHaveLength(1);
    expect(world.types()).not.toContain("triage.added");
    expect(world.ledger().backlog).toHaveLength(1);
    expect(world.calls()).toHaveLength(2);
    expectSeqIncreasing(world);
    expectOnePublishedPr(world);
  }, NIGHT_TIMEOUT_MS);

  it("a second pbm run while the first is alive exits 3 and changes nothing", async () => {
    const world = newWorld({ tirion: "hang-on-fix.json" });
    const first = launch(world);
    const fixer = await call(world, 1);
    await beating(fixer);
    const eventsBefore = world.events().length;

    const second = await world.fake();

    expect(second.code).toBe(3);
    expect(second.stderr).toContain("already running");
    expect(world.calls()).toHaveLength(2);
    expect(world.events()).toHaveLength(eventsBefore);
    expect(lockPid(world)).toBe(first.pid);
    expect(isAlive(first.pid)).toBe(true);
    const guards = guardPids(world);
    expect(guards).toHaveLength(1);
    await kill9(first);
    for (const pid of [fixer.pid, ...guards]) {
      expect(await waitDead(pid, DEAD_MS)).toBe(true);
    }
  }, NIGHT_TIMEOUT_MS);

  it.each(["SIGINT", "SIGTERM"] as const)("%s during fix: exit 130, night.interrupted, lock released, no Tirion left, and a restart finishes the night", async (name) => {
    const world = newWorld({ tirion: "hang-on-fix.json" });
    const first = launch(world);
    const fixer = await call(world, 1);
    await beating(fixer);

    first.proc.kill(name);
    const result = await first.done;

    expect(result.code).toBe(130);
    expect(world.events().filter((event) => event.type === "night.interrupted")).toHaveLength(1);
    expect(world.events().find((event) => event.type === "night.interrupted")?.data).toMatchObject({ signal: name });
    expect(existsSync(join(world.stateDir, "lock"))).toBe(false);
    expect(await waitDead(fixer.pid, 3000)).toBe(true);
    expect(world.ledger().bugs["gh-1"]?.state).not.toBe("errored");

    expectEndedWell(await world.fake());
    expect(world.calls()).toHaveLength(3);
    expectSeqIncreasing(world);
    expectOnePublishedPr(world);
  }, NIGHT_TIMEOUT_MS);

  it("a second signal ends the process at once with 130, no Tirion is left, and the night can still be resumed", async () => {
    const world = newWorld({ tirion: "hang-on-fix.json" });
    const first = launch(world);
    const fixer = await call(world, 1);
    await beating(fixer);

    first.proc.kill("SIGINT");
    first.proc.kill("SIGTERM");
    const result = await first.done;

    expect(result.code).toBe(130);
    expect(world.events().filter((event) => event.type === "night.interrupted").length).toBeLessThanOrEqual(1);
    expect(await waitDead(fixer.pid, DEAD_MS)).toBe(true);

    expectEndedWell(await world.fake());
    expect(world.calls()).toHaveLength(3);
    expectSeqIncreasing(world);
    expectOnePublishedPr(world);
  }, NIGHT_TIMEOUT_MS);
});
