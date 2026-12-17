import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isPbmGuard, killOrphans, psAvailable, recoverNightOrphans, recoverOrphans } from "../../src/night/orphans.js";
import type { GuardRecord } from "../../src/night/orphans.js";
import { spawnGuardTree } from "../helpers/guard-tree.js";
import type { GuardTree } from "../helpers/guard-tree.js";
import { isAlive, killIfOurs, trackProcess, useReaper, waitDead, waitFor } from "../helpers/procs.js";
import { useTempDirs } from "../helpers/tmp.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";

useRealProcessTimeout();

const tempDir = useTempDirs();
useReaper(); // first, so that it runs last
const trees: GuardTree[] = [];
const bystanders: { proc: ChildProcess; marker: string }[] = [];
afterEach(() => {
  for (const tree of trees.splice(0)) {
    tree.cleanup();
  }
  for (const { proc, marker } of bystanders.splice(0)) {
    if (proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
      killIfOurs(proc.pid, marker);
    }
  }
});

function guard(dir: string, name: string, options: { ignoreTerm?: boolean } = {}): GuardTree {
  const tree = spawnGuardTree(dir, name, options);
  trees.push(tree);
  return tree;
}

/** A process that is not a guard: it idles as its own group leader, with `marker` on its command line. */
function bystander(marker: string): { pid: number; proc: ChildProcess } {
  const proc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", marker], { detached: true, stdio: "ignore" });
  bystanders.push({ proc, marker });
  if (proc.pid !== undefined) {
    trackProcess(proc.pid, marker);
  }
  if (proc.pid === undefined) {
    throw new Error("bystander did not start");
  }
  return { pid: proc.pid, proc };
}

function writePidfile(dir: string, name: string, record: unknown): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.json`);
  writeFileSync(path, typeof record === "string" ? record : JSON.stringify(record));
  return path;
}

const realGuard = { isGuard: (pid: number, record: GuardRecord) => isPbmGuard(pid, record) };

describe("killOrphans", () => {
  it("kills a live guard group (guard, command and grandchild), removes its pidfile and reports it", async () => {
    const dir = tempDir();
    const tree = guard(dir, "live");
    const { child, grandchild } = await tree.pids();
    await waitFor(() => (existsSync(tree.pidfile) ? true : undefined), 5000, "pidfile");

    const killed = await killOrphans(join(dir, "guards"), realGuard);

    expect(killed).toHaveLength(1);
    expect(killed[0]).toMatchObject({ pid: tree.guardPid, pgid: tree.guardPid, pidfile: tree.pidfile });
    for (const pid of [tree.guardPid, child, grandchild]) {
      expect(await waitDead(pid, 2000)).toBe(true);
    }
    expect(existsSync(tree.pidfile)).toBe(false);
  });

  it("sends SIGTERM first and waits: a group that ends on SIGTERM is reported as SIGTERM", async () => {
    const dir = tempDir();
    const tree = guard(dir, "polite");
    await tree.pids();
    const killed = await killOrphans(join(dir, "guards"), realGuard);
    expect(killed.map((k) => k.signal)).toEqual(["SIGTERM"]);
  });

  it("SIGKILLs what is still alive after the grace period", async () => {
    const dir = tempDir();
    const tree = guard(dir, "stubborn", { ignoreTerm: true });
    const { child, grandchild } = await tree.pids();
    const startedAt = Date.now();

    const killed = await killOrphans(join(dir, "guards"), { ...realGuard, graceMs: 400 });

    expect(killed.map((k) => k.signal)).toEqual(["SIGKILL"]);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(400);
    for (const pid of [tree.guardPid, child, grandchild]) {
      expect(await waitDead(pid, 2000)).toBe(true);
    }
  });

  it("ignores a pidfile whose pid is a live process that is not a guard, and removes the stale pidfile", async () => {
    const dir = tempDir();
    const other = bystander("pbm-test-bystander-1");
    const path = writePidfile(join(dir, "guards"), "stale", { pid: other.pid, pgid: other.pid, startedAt: new Date().toISOString(), command: "pbm-guard.mjs" });

    const killed = await killOrphans(join(dir, "guards"), realGuard);

    expect(killed).toEqual([]);
    expect(isAlive(other.pid)).toBe(true); // not signalled: pids are reused
    expect(existsSync(path)).toBe(false);
  });

  it("never signals a pid that isGuard has not confirmed, even if it really is a guard", async () => {
    const dir = tempDir();
    const tree = guard(dir, "unconfirmed");
    const { child } = await tree.pids();
    await waitFor(() => (existsSync(tree.pidfile) ? true : undefined), 5000, "pidfile");

    const asked: number[] = [];
    const killed = await killOrphans(join(dir, "guards"), {
      isGuard: (pid) => {
        asked.push(pid);
        return false;
      },
    });

    expect(asked).toEqual([tree.guardPid]);
    expect(killed).toEqual([]);
    expect(isAlive(tree.guardPid)).toBe(true);
    expect(isAlive(child)).toBe(true);
  });

  it("does not ask isGuard about a pid that is not alive", async () => {
    const dir = tempDir();
    const gone = bystander("pbm-test-bystander-gone");
    gone.proc.kill("SIGKILL");
    await once(gone.proc, "exit");
    const path = writePidfile(join(dir, "guards"), "dead", { pid: gone.pid, pgid: gone.pid, startedAt: new Date().toISOString(), command: "x" });
    const asked: number[] = [];
    const killed = await killOrphans(join(dir, "guards"), { isGuard: (pid) => (asked.push(pid), true) });
    expect(killed).toEqual([]);
    expect(asked).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  it.each([
    ["not json", "{oops"],
    ["a list", "[]"],
    ["a record without a pid", { pgid: 5, startedAt: new Date().toISOString(), command: "x" }],
    ["pid 1", { pid: 1, pgid: 1, startedAt: new Date().toISOString(), command: "x" }],
    ["a pgid that is not the pid", { pid: process.pid, pgid: 1, startedAt: new Date().toISOString(), command: "x" }],
    ["a start time that is not a date", { pid: process.pid, pgid: process.pid, startedAt: "yesterday-ish", command: "x" }],
    ["a pid that is a string", { pid: String(process.pid), pgid: process.pid, startedAt: new Date().toISOString(), command: "x" }],
  ])("removes a pidfile that is %s without signalling anything", async (_name, content) => {
    const dir = tempDir();
    const path = writePidfile(join(dir, "guards"), "bad", content);
    const asked: number[] = [];
    const killed = await killOrphans(join(dir, "guards"), { isGuard: (pid) => (asked.push(pid), true) });
    expect(killed).toEqual([]);
    expect(asked).toEqual([]);
    expect(existsSync(path)).toBe(false);
    expect(isAlive(process.pid)).toBe(true);
  });

  it("returns nothing when the folder does not exist, and leaves files that are not pidfiles alone", async () => {
    const dir = tempDir();
    expect(await killOrphans(join(dir, "nope"), realGuard)).toEqual([]);
    mkdirSync(join(dir, "guards"));
    writeFileSync(join(dir, "guards", "x.json.tmp-123"), "{}");
    expect(await killOrphans(join(dir, "guards"), realGuard)).toEqual([]);
    expect(readdirSync(join(dir, "guards"))).toEqual(["x.json.tmp-123"]);
  });

  it("handles several pidfiles: kills the guards and leaves the bystander", async () => {
    const dir = tempDir();
    const a = guard(dir, "a");
    const b = guard(dir, "b");
    await Promise.all([a.pids(), b.pids()]);
    const other = bystander("pbm-test-bystander-2");
    writePidfile(join(dir, "guards"), "c", { pid: other.pid, pgid: other.pid, startedAt: new Date().toISOString(), command: "x" });
    await Promise.all([a, b].map((t) => waitFor(() => (existsSync(t.pidfile) ? true : undefined), 5000, "pidfile")));

    const killed = await killOrphans(join(dir, "guards"), realGuard);

    expect(killed.map((k) => k.pid).sort()).toEqual([a.guardPid, b.guardPid].sort());
    expect(await waitDead(a.guardPid, 2000)).toBe(true);
    expect(await waitDead(b.guardPid, 2000)).toBe(true);
    expect(isAlive(other.pid)).toBe(true);
    expect(readdirSync(join(dir, "guards"))).toEqual([]);
  });
});

describe("isPbmGuard: a recycled pid is not mistaken for the guard", () => {
  it("accepts a real guard with its own pidfile record", async () => {
    const dir = tempDir();
    const tree = guard(dir, "real");
    await tree.pids();
    const record = await waitFor(() => (existsSync(tree.pidfile) ? (JSON.parse(readFileSync(tree.pidfile, "utf8")) as GuardRecord) : undefined), 5000, "pidfile");
    expect(await isPbmGuard(tree.guardPid, record)).toBe(true);
  });

  it("rejects a process that does not have pbm-guard.mjs in its command line", async () => {
    const other = bystander("pbm-test-bystander-3");
    await waitFor(() => (isAlive(other.pid) ? true : undefined), 2000, "bystander");
    expect(await isPbmGuard(other.pid, { pid: other.pid, pgid: other.pid, startedAt: new Date().toISOString(), command: "x" })).toBe(false);
  });

  it("rejects a process that names pbm-guard.mjs but started after the pidfile was written (a recycled pid)", async () => {
    const lookalike = bystander("/somewhere/else/pbm-guard.mjs");
    await waitFor(() => (isAlive(lookalike.pid) ? true : undefined), 2000, "lookalike");
    // sanity: with a start time that fits, the same process is accepted, so the time is what rejects it
    const fits = { pid: lookalike.pid, pgid: lookalike.pid, startedAt: new Date().toISOString(), command: "x" };
    expect(await isPbmGuard(lookalike.pid, fits)).toBe(true);
    // the pidfile is older than the process, so this pid was reused
    const old = { ...fits, startedAt: new Date(Date.now() - 3_600_000).toISOString() };
    expect(await isPbmGuard(lookalike.pid, old)).toBe(false);
  });

  it("rejects a process that is not the leader of the group the pidfile names", async () => {
    const lookalike = bystander("/somewhere/else/pbm-guard.mjs");
    await waitFor(() => (isAlive(lookalike.pid) ? true : undefined), 2000, "lookalike");
    const record = { pid: lookalike.pid, pgid: lookalike.pid + 1, startedAt: new Date().toISOString(), command: "x" };
    expect(await isPbmGuard(lookalike.pid, record)).toBe(false);
  });

  it("rejects a pid that does not exist", async () => {
    const gone = bystander("pbm-test-bystander-4");
    gone.proc.kill("SIGKILL");
    await once(gone.proc, "exit");
    expect(await isPbmGuard(gone.pid, { pid: gone.pid, pgid: gone.pid, startedAt: new Date().toISOString(), command: "x" })).toBe(false);
  });

  it("killOrphans with the real check leaves a lookalike with an old pidfile alone", async () => {
    const dir = tempDir();
    const lookalike = bystander("/somewhere/else/pbm-guard.mjs");
    await waitFor(() => (isAlive(lookalike.pid) ? true : undefined), 2000, "lookalike");
    writePidfile(join(dir, "guards"), "old", { pid: lookalike.pid, pgid: lookalike.pid, startedAt: new Date(Date.now() - 3_600_000).toISOString(), command: "pbm-guard.mjs" });
    expect(await killOrphans(join(dir, "guards"), realGuard)).toEqual([]);
    expect(isAlive(lookalike.pid)).toBe(true);
  });
});

describe("isPbmGuard runs ps from the system folders with an environment of its own", () => {
  it("does not run a ps found through PATH, and does not hand ps the parent's variables", async () => {
    const dir = tempDir();
    const log = join(dir, "ps-ran");
    mkdirSync(join(dir, "shim"));
    writeFileSync(join(dir, "shim", "ps"), `#!/bin/sh\nenv > '${log}'\nexit 1\n`);
    chmodSync(join(dir, "shim", "ps"), 0o755);
    vi.stubEnv("PATH", `${join(dir, "shim")}:${process.env.PATH ?? ""}`);
    vi.stubEnv("PBM_TEST_SECRET", "secret-for-test");
    try {
      // our own pid is alive and not a guard: false, from the real ps
      expect(await isPbmGuard(process.pid, { pid: process.pid, pgid: process.pid, startedAt: new Date().toISOString(), command: "x" })).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(existsSync(log)).toBe(false);
  });
});

describe("recoverOrphans", () => {
  it("kills the guard groups first and then sweeps the stale sessions, returning both", async () => {
    const dir = tempDir();
    const tree = guard(dir, "r");
    await tree.pids();
    await waitFor(() => (existsSync(tree.pidfile) ? true : undefined), 5000, "pidfile");
    const order: string[] = [];
    const result = await recoverOrphans(
      join(dir, "guards"),
      {
        sweepStaleSessions: (reason) => {
          order.push(`sweep:${reason ?? ""}:${isAlive(tree.guardPid) ? "guard alive" : "guard dead"}`);
          return Promise.resolve([{}, {}]);
        },
      },
      realGuard,
    );
    expect(result.killed).toHaveLength(1);
    expect(result.swept).toBe(2);
    expect(order).toEqual(["sweep:orchestrator restarted:guard dead"]);
  });
});

describe("recoverNightOrphans with the real check", () => {
  it("reports that ps works, kills a guard of an earlier night and leaves a process of another program alone", async () => {
    expect(await psAvailable()).toBe(true);
    const state = tempDir();
    const tree = guard(join(state, "nights", "2026-12-17"), "old");
    await tree.pids();
    await waitFor(() => (existsSync(tree.pidfile) ? true : undefined), 5000, "pidfile");
    const other = bystander("pbm-test-bystander-night");
    const stale = writePidfile(join(state, "nights", "2026-12-18", "guards"), "stale", { pid: other.pid, pgid: other.pid, startedAt: new Date().toISOString(), command: "pbm-guard.mjs" });
    const told: number[] = [];

    const result = await recoverNightOrphans(state, { onKilled: (killed) => void told.push(killed.pid) });

    expect(result.unchecked).toBeUndefined();
    expect(result.killed.map((killed) => killed.pid)).toEqual([tree.guardPid]);
    expect(told).toEqual([tree.guardPid]);
    expect(await waitDead(tree.guardPid, 2000)).toBe(true);
    expect(isAlive(other.pid)).toBe(true);
    expect(existsSync(stale)).toBe(false);
  });

  it("signals a process that has no guard only if its command line holds the marker its pidfile names", async () => {
    const dir = tempDir();
    const marked = bystander("pbm-marker-1a2b3c4d");
    const unmarked = bystander("pbm-test-other-process");
    const at = new Date().toISOString();
    writePidfile(join(dir, "guards"), "marked", { pid: marked.pid, pgid: marked.pid, startedAt: at, command: "x", marker: "pbm-marker-1a2b3c4d" });
    writePidfile(join(dir, "guards"), "wrong", { pid: unmarked.pid, pgid: unmarked.pid, startedAt: at, command: "x", marker: "pbm-marker-1a2b3c4d" });

    const killed = await killOrphans(join(dir, "guards"), realGuard);

    expect(killed.map((entry) => entry.pid)).toEqual([marked.pid]);
    expect(await waitDead(marked.pid, 3000)).toBe(true);
    expect(isAlive(unmarked.pid)).toBe(true);
  });
});
