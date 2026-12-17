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
import { isAlive, killIfOurs, waitDead, waitFor } from "../helpers/procs.js";
import { useTempDirs } from "../helpers/tmp.js";

const tempDir = useTempDirs();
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
