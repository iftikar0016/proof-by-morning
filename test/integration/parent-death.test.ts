// The heart of task 05 (SPEC 3.6): the orchestrator is SIGKILLed while Tirion runs. With pbm-guard
// Tirion must die; without it, it survives, which is why the guard exists. Processes are found by the
// pids fake-tirion recorded in its calls file, never by name.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { OmegaTirionAdapter, guardsDir } from "../../src/adapters/tirion-omega.js";
import { configSchema } from "../../src/config/schema.js";
import { startChild } from "../helpers/child.js";
import type { Child } from "../helpers/child.js";
import { expectNoFakeTirionLeftBehind, NIGHT, trackedCalls } from "../helpers/adapter-setup.js";
import { FAKE_TIRION, writeScript } from "../helpers/fake-tirion.js";
import { isAlive, killIfOurs, trackProcess, useReaper, waitDead } from "../helpers/procs.js";
import { useTempDirs } from "../helpers/tmp.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";

useRealProcessTimeout();

const tempDir = useTempDirs();
useReaper(); // first, so that it runs last
expectNoFakeTirionLeftBehind();

const holders: Child[] = [];
const strays: number[] = [];
afterEach(async () => {
  for (const holder of holders.splice(0)) {
    await holder.kill();
  }
  for (const pid of strays.splice(0)) {
    killIfOurs(pid, "fake-tirion.mjs");
    killIfOurs(pid, "pbm-guard.mjs");
  }
});

async function startHolder(mode: "guard" | "direct") {
  const dir = realpathSync(tempDir());
  const worktree = join(dir, "worktree");
  mkdirSync(worktree);
  const calls = join(dir, "calls.jsonl");
  const config = {
    mode,
    fakeTirion: FAKE_TIRION,
    script: writeScript(dir, [{ hangMs: -1 }]),
    calls,
    stateDir: join(dir, "state"),
    worktree,
    home: join(dir, "tirion-home"),
  };
  const configPath = join(dir, "holder.json");
  writeFileSync(configPath, JSON.stringify(config));
  const holder = await startChild("../helpers/adapter-holder.ts", [configPath]);
  holders.push(holder);
  let guardPid: number | undefined;
  if (mode === "guard") {
    // so that a guard that fails to end is killed (with its group) whatever the test finds
    const pidfiles = guardsDir(config.stateDir, NIGHT);
    for (const name of existsSync(pidfiles) ? readdirSync(pidfiles).filter((n) => n.endsWith(".json")) : []) {
      guardPid = (JSON.parse(readFileSync(join(pidfiles, name), "utf8")) as { pid: number }).pid;
      trackProcess(guardPid, "pbm-guard.mjs");
    }
  }
  const [call] = trackedCalls(calls);
  if (call === undefined) {
    throw new Error("fake-tirion did not record a call");
  }
  strays.push(call.pid);
  trackProcess(call.pid, "fake-tirion.mjs");
  return { ...config, dir, holder, guardPid, tirionPid: call.pid, heartbeat: join(worktree, "heartbeat.log") };
}

describe("the orchestrator is SIGKILLed while Tirion runs", () => {
  it("with the guard: fake-tirion is dead within 3 s and heartbeat.log stops growing", async () => {
    const run = await startHolder("guard");
    expect(isAlive(run.tirionPid)).toBe(true);
    // negative control: while the parent lives, the heartbeat grows
    const before = statSync(run.heartbeat).size;
    await sleep(600);
    expect(statSync(run.heartbeat).size).toBeGreaterThan(before);
    expect(isAlive(run.tirionPid)).toBe(true);
    const pidfiles = join(run.stateDir, "nights", NIGHT, "guards");
    expect(existsSync(pidfiles)).toBe(true);

    const killedAt = Date.now();
    await run.holder.kill();
    expect(await waitDead(run.tirionPid, 3000)).toBe(true);
    expect(Date.now() - killedAt).toBeLessThan(3000);

    const size = statSync(run.heartbeat).size;
    await sleep(700);
    expect(statSync(run.heartbeat).size).toBe(size);
    // the guard itself ends 1.5 s after the SIGTERM, when it SIGKILLs the group it is in
    expect(await waitDead(run.guardPid ?? 0, 4000)).toBe(true);
  });

  it("with the guard: the restart finds the dead run's session and marks it failed (SPEC 3.6)", async () => {
    const run = await startHolder("guard");
    await run.holder.kill();
    expect(await waitDead(run.tirionPid, 3000)).toBe(true);
    expect(await waitDead(run.guardPid ?? 0, 4000)).toBe(true);

    const base = configSchema.parse({ target: { repoPath: "/unused", github: { owner: "o", repo: "r" } } });
    const restarted = new OmegaTirionAdapter({
      nightId: NIGHT,
      stateDir: run.stateDir,
      config: base,
      remainingUsd: () => 5,
    });
    try {
      const before = await restarted.supervisor.list();
      expect(before.map((r) => r.status)).toEqual(["running"]);
      const swept = await restarted.sweepStaleSessions();
      expect(swept).toHaveLength(1);
      expect(swept[0]?.status).toBe("failed");
      expect((await restarted.supervisor.list()).map((r) => r.status)).toEqual(["failed"]);
    } finally {
      restarted.dispose();
    }
  });

  it("without the guard (Omega running the CLI directly): fake-tirion survives and keeps writing, then the test kills it by pid", async () => {
    const run = await startHolder("direct");
    const killedAt = Date.now();
    await run.holder.kill();
    await sleep(1500);
    // This is why the guard exists: the supervisor died and Tirion did not.
    expect(isAlive(run.tirionPid)).toBe(true);
    const size = statSync(run.heartbeat).size;
    await sleep(500);
    expect(statSync(run.heartbeat).size).toBeGreaterThan(size);
    expect(Date.now() - killedAt).toBeGreaterThan(1500);

    process.kill(run.tirionPid, "SIGKILL");
    expect(await waitDead(run.tirionPid, 3000)).toBe(true);
  });

  it("with the guard: the guard process itself is gone and its pidfile removed after the parent dies", async () => {
    const run = await startHolder("guard");
    const dir = guardsDir(run.stateDir, NIGHT);
    const [file] = readdirSync(dir).filter((n) => n.endsWith(".json"));
    expect(file).toBeDefined();
    const guardPid = (JSON.parse(readFileSync(join(dir, file ?? ""), "utf8")) as { pid: number }).pid;
    strays.push(guardPid);
    trackProcess(guardPid, "pbm-guard.mjs");
    expect(isAlive(guardPid)).toBe(true);
    await run.holder.kill();
    expect(await waitDead(guardPid, 4000)).toBe(true);
    expect(await waitDead(run.tirionPid, 1000)).toBe(true);
    expect(readdirSync(dir).filter((n) => n.endsWith(".json"))).toEqual([]);
  });
});
