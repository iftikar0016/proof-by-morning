import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { startChild } from "../helpers/child.js";
import type { Child } from "../helpers/child.js";
import { GUARD, spawnGuardTree } from "../helpers/guard-tree.js";
import type { GuardTree } from "../helpers/guard-tree.js";
import { isAlive, killIfOurs, trackProcess, useReaper, waitDead, waitFor } from "../helpers/procs.js";
import { useTempDirs } from "../helpers/tmp.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";

useRealProcessTimeout();

const tempDir = useTempDirs();
useReaper(); // first, so that it runs last
const trees: GuardTree[] = [];
const children: Child[] = [];
const cleanups: (() => void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  for (const tree of trees.splice(0)) {
    tree.cleanup();
  }
  for (const child of children.splice(0)) {
    await child.kill();
  }
});

/** Run the guard from this process around `node -e <source>`; resolves with its exit code. */
function runGuard(dir: string, source: string) {
  const pidfile = join(dir, "guard.json");
  const proc: ChildProcess = spawn(process.execPath, [GUARD, process.execPath, "-e", source], {
    detached: true,
    stdio: "ignore",
    env: { PATH: process.env.PATH ?? "", PBM_GUARD_PIDFILE: pidfile },
  });
  if (proc.pid !== undefined) {
    trackProcess(proc.pid, "pbm-guard.mjs");
  }
  const done = once(proc, "exit").then(([code, signal]) => ({ code: code as number | null, signal: signal as string | null }));
  return { proc, pidfile, done };
}

describe("pbm-guard: running the command", () => {
  it("exits with the command's exit code", async () => {
    const dir = tempDir();
    const { done } = runGuard(dir, "process.exit(3)");
    expect((await done).code).toBe(3);
  });

  it("exits 128 plus the signal number when the command is killed by a signal", async () => {
    const dir = tempDir();
    const { done } = runGuard(dir, "process.kill(process.pid, 'SIGKILL')");
    expect((await done).code).toBe(128 + 9);
  });

  it("writes its pidfile {pid, pgid, startedAt, command} while the command runs, and removes it on a normal exit", async () => {
    const dir = tempDir();
    const { proc, pidfile, done } = runGuard(dir, "setTimeout(() => {}, 700)");
    const record = await waitFor(() => {
      try {
        return JSON.parse(readFileSync(pidfile, "utf8")) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    }, 5000, "the pidfile");
    expect(record.pid).toBe(proc.pid);
    expect(record.pgid).toBe(proc.pid);
    expect(record.command).toBe("node");
    expect(Math.abs(Date.now() - Date.parse(record.startedAt as string))).toBeLessThan(10_000);
    expect((await done).code).toBe(0);
    expect(existsSync(pidfile)).toBe(false);
  });

  it("starts the command in its own group: the guard is the leader and the command is a member", async () => {
    const dir = tempDir();
    const tree = spawnGuardTree(dir, "g1");
    trees.push(tree);
    const { child, grandchild } = await tree.pids();
    const groups = [tree.guardPid, child, grandchild].map(pgidOf);
    expect(groups).toEqual([tree.guardPid, tree.guardPid, tree.guardPid]);
  });

  it.each([
    ["SIGTERM", 10],
    ["SIGINT", 11],
    ["SIGHUP", 12],
  ] as const)("forwards %s to the command and exits with the command's code", async (signal, code) => {
    const dir = tempDir();
    const ready = join(dir, "ready");
    const source = `
      const { writeFileSync } = require("node:fs");
      process.on("SIGTERM", () => process.exit(10));
      process.on("SIGINT", () => process.exit(11));
      process.on("SIGHUP", () => process.exit(12));
      writeFileSync(${JSON.stringify(ready)}, "x");
      setInterval(() => {}, 1000);`;
    const { proc, done } = runGuard(dir, source);
    await waitFor(() => (existsSync(ready) ? true : undefined), 5000, "the command to start");
    process.kill(proc.pid ?? 0, signal);
    expect((await done).code).toBe(code);
  });

  it("exits 2 with no command, and 127 (pidfile removed) when the command cannot be started", async () => {
    const dir = tempDir();
    const none = spawn(process.execPath, [GUARD], { stdio: "ignore" });
    expect((await once(none, "exit"))[0]).toBe(2);
    const pidfile = join(dir, "g.json");
    const missing = spawn(process.execPath, [GUARD, join(dir, "no-such-command")], { stdio: "ignore", env: { PBM_GUARD_PIDFILE: pidfile } });
    expect((await once(missing, "exit"))[0]).toBe(127);
    expect(existsSync(pidfile)).toBe(false);
  });

  it("works without a pidfile variable", async () => {
    const proc = spawn(process.execPath, [GUARD, process.execPath, "-e", "process.exit(4)"], { stdio: "ignore", env: { PATH: process.env.PATH ?? "" } });
    expect((await once(proc, "exit"))[0]).toBe(4);
  });

  it("does not touch the command while its parent is alive", async () => {
    const dir = tempDir();
    const tree = spawnGuardTree(dir, "calm");
    trees.push(tree);
    const { child, grandchild } = await tree.pids();
    await sleep(1200); // several polls, longer than the 1.5 s kill delay would need to start
    expect([isAlive(tree.guardPid), isAlive(child), isAlive(grandchild)]).toEqual([true, true, true]);
  });
});

function pgidOf(pid: number): number {
  return Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim());
}

describe("pbm-guard: the parent is SIGKILLed", () => {
  async function killParent(name: string, ignoreTerm: boolean) {
    const dir = tempDir();
    const parent = await startChild("../helpers/guard-parent.ts", [dir, name, ignoreTerm ? "1" : "0"]);
    children.push(parent);
    const pidfile = join(dir, "guards", `${name}.json`);
    const guardPid = (JSON.parse(readFileSync(pidfile, "utf8")) as { pid: number }).pid;
    const pidsFile = join(dir, `${name}.pids.json`);
    const { child, grandchild } = JSON.parse(readFileSync(pidsFile, "utf8")) as { child: number; grandchild: number };
    // cleanup if an assertion fails: only pids read from our own files, and only if the command line still carries our marker
    cleanups.push(() => {
      killIfOurs(guardPid, "pbm-guard.mjs");
      killIfOurs(child, pidsFile);
      killIfOurs(grandchild, pidsFile);
    });
    expect([guardPid, child, grandchild].every(isAlive)).toBe(true);
    const killedAt = Date.now();
    await parent.kill();
    return { guardPid, child, grandchild, pidfile, killedAt };
  }

  it("kills the command and its grandchild within 3 s, and the guard ends too", async () => {
    const p = await killParent("pd1", false);
    for (const pid of [p.child, p.grandchild, p.guardPid]) {
      expect(await waitDead(pid, 3000 - (Date.now() - p.killedAt))).toBe(true);
    }
    expect(Date.now() - p.killedAt).toBeLessThan(3000);
    expect(existsSync(p.pidfile)).toBe(false);
  });

  it("SIGKILLs a command that ignores SIGTERM, after about 1.5 s and not before", async () => {
    const p = await killParent("pd2", true);
    await sleep(900 - (Date.now() - p.killedAt)); // SIGTERM has been sent by now; the SIGKILL is not due until 1.5 s
    expect([isAlive(p.child), isAlive(p.grandchild)]).toEqual([true, true]);
    for (const pid of [p.child, p.grandchild, p.guardPid]) {
      expect(await waitDead(pid, 3500 - (Date.now() - p.killedAt))).toBe(true);
    }
  });
});

// The parent that is SIGKILLed in the first milliseconds, before the guard (a new Node process) has even
// looked at its own parent. Real processes: this test process starts `parent`; `parent` starts the guard the
// way the adapter does (detached, with its own pid in PBM_GUARD_PARENT_PID) and kills itself `delayMs` later.
const EARLY_PARENT = `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const [guard, node, commandSource, pidsFile, guardPidFile, delayMs, tellParent] = process.argv.slice(1);
const env = { PATH: process.env.PATH, PBM_GUARD_PIDFILE: guardPidFile + ".pidfile" };
if (tellParent === "1") env.PBM_GUARD_PARENT_PID = String(process.pid);
const g = spawn(node, [guard, node, "-e", commandSource, pidsFile], { detached: true, stdio: "ignore", env });
writeFileSync(guardPidFile, String(g.pid));
setTimeout(() => process.kill(process.pid, "SIGKILL"), Number(delayMs));
`;
const IDLE_COMMAND = `require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);`;

describe("pbm-guard: the parent is SIGKILLed just after starting the guard", () => {
  async function trial(dir: string, name: string, delayMs: number, tellParent: boolean) {
    const pidsFile = join(dir, `${name}.command-pid`);
    const guardPidFile = join(dir, `${name}.guard-pid`);
    const parent = spawn(process.execPath, ["-e", EARLY_PARENT, GUARD, process.execPath, IDLE_COMMAND, pidsFile, guardPidFile, String(delayMs), tellParent ? "1" : "0"], { stdio: "ignore" });
    const parentPid = parent.pid ?? 0;
    trackProcess(parentPid, "pbm-guard.mjs"); // its command line carries GUARD
    await once(parent, "exit");
    const guardPid = Number(await waitFor(() => (existsSync(guardPidFile) ? readFileSync(guardPidFile, "utf8") || undefined : undefined), 5000, "the guard's pid"));
    trackProcess(guardPid, "pbm-guard.mjs");
    return { guardPid, pidsFile };
  }

  const DELAYS = [0, 0, 5, 10, 20, 40];

  it("never leaves the guard or its command running: both are gone within 6 s (36 guards start at once), in every one of 36 trials", async () => {
    const dir = tempDir();
    const trials = await Promise.all(DELAYS.flatMap((delay, i) => [0, 1, 2, 3, 4, 5].map((j) => trial(dir, `t${String(i)}-${String(j)}`, delay, true))));
    const started = Date.now();
    const survivors: string[] = [];
    for (const { guardPid, pidsFile } of trials) {
      if (!(await waitDead(guardPid, Math.max(100, 6000 - (Date.now() - started))))) {
        survivors.push(`guard ${String(guardPid)}`);
      }
      if (existsSync(pidsFile)) {
        const commandPid = Number(readFileSync(pidsFile, "utf8"));
        trackProcess(commandPid, pidsFile);
        if (!(await waitDead(commandPid, Math.max(100, 6000 - (Date.now() - started))))) {
          survivors.push(`command ${String(commandPid)}`);
        }
      }
    }
    expect(survivors).toEqual([]);
    expect(trials).toHaveLength(36);
  }, 30_000);

  it("a guard whose parent was already dead when it started does not start the command at all", async () => {
    const dir = tempDir();
    const trials = await Promise.all([0, 0, 0, 0, 0, 0, 0, 0].map((delay, i) => trial(dir, `s${String(i)}`, delay, true)));
    for (const { guardPid } of trials) {
      expect(await waitDead(guardPid, 3000)).toBe(true);
    }
    // The parent is gone about 1 ms after it spawned the guard; Node needs 20 ms or more to start the guard.
    expect(trials.filter(({ pidsFile }) => existsSync(pidsFile))).toEqual([]);
  }, 30_000);

  it("without PBM_GUARD_PARENT_PID the guard keeps today's behaviour: it watches the parent it found at startup", async () => {
    const dir = tempDir();
    const { guardPid, pidsFile } = await trial(dir, "legacy", 300, false);
    expect(await waitDead(guardPid, 4000)).toBe(true);
    if (existsSync(pidsFile)) {
      expect(await waitDead(Number(readFileSync(pidsFile, "utf8")), 1000)).toBe(true);
    }
  });

  it("removes PBM_GUARD_PIDFILE and PBM_GUARD_PARENT_PID from the command's environment", async () => {
    const dir = tempDir();
    const out = join(dir, "env.json");
    const proc = spawn(process.execPath, [GUARD, process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(Object.keys(process.env)))`], {
      stdio: "ignore",
      env: { PATH: process.env.PATH ?? "", PBM_GUARD_PIDFILE: join(dir, "g.json"), PBM_GUARD_PARENT_PID: String(process.pid), KEEP_ME: "1" },
    });
    expect((await once(proc, "exit"))[0]).toBe(0);
    const keys = JSON.parse(readFileSync(out, "utf8")) as string[];
    expect(keys).toContain("KEEP_ME");
    expect(keys).not.toContain("PBM_GUARD_PIDFILE");
    expect(keys).not.toContain("PBM_GUARD_PARENT_PID");
  });

  it("a PBM_GUARD_PARENT_PID that is not this guard's parent ends the guard before it starts the command", async () => {
    const dir = tempDir();
    const marker = join(dir, "ran");
    const pidfile = join(dir, "g.json");
    const proc = spawn(process.execPath, [GUARD, process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`], {
      stdio: "ignore",
      env: { PATH: process.env.PATH ?? "", PBM_GUARD_PIDFILE: pidfile, PBM_GUARD_PARENT_PID: String(process.pid + 1) },
    });
    expect((await once(proc, "exit"))[0]).toBe(137);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(pidfile)).toBe(false);
  });

  it("ignores a PBM_GUARD_PARENT_PID that is not a pid number", async () => {
    const proc = spawn(process.execPath, [GUARD, process.execPath, "-e", "process.exit(6)"], {
      stdio: "ignore",
      env: { PATH: process.env.PATH ?? "", PBM_GUARD_PARENT_PID: "banana" },
    });
    expect((await once(proc, "exit"))[0]).toBe(6);
  });
});
