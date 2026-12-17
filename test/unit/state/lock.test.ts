import { existsSync, readFileSync, writeFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { acquireLock, isProcessAlive, LockHeldError } from "../../../src/state/lock.js";
import { startChild } from "../../helpers/child.js";
import { useTempDirs } from "../../helpers/tmp.js";

const tempDir = useTempDirs();

describe("acquireLock", () => {
  it("creates the lock with pid, start time and hostname, and release removes it", async () => {
    const path = join(tempDir(), ".pbm", "lock");
    const lock = await acquireLock(path, () => true);
    expect(lock.tookOver).toBeUndefined();
    const info = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    expect(info.pid).toBe(process.pid);
    expect(typeof info.startedAt).toBe("string");
    expect(typeof info.hostname).toBe("string");
    lock.release();
    expect(existsSync(path)).toBe(false);
    lock.release(); // a second release is harmless
  });

  it("refuses when a live process of ours holds it", async () => {
    const path = join(tempDir(), "lock");
    const first = await acquireLock(path, () => true);
    const seen: number[] = [];
    const error = await acquireLock(path, (pid) => {
      seen.push(pid);
      return true;
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LockHeldError);
    expect((error as LockHeldError).holder.pid).toBe(process.pid);
    expect(seen).toEqual([process.pid]);
    first.release();
  });

  it("takes over when the pid is alive but is not one of ours (pid reuse)", async () => {
    const path = join(tempDir(), "lock");
    await acquireLock(path, () => true); // never released: simulates a leftover
    const lock = await acquireLock(path, () => false);
    expect(lock.tookOver).toMatchObject({ pid: process.pid });
    lock.release();
    expect(existsSync(path)).toBe(false);
  });

  it("takes over a lock whose pid does not exist", async () => {
    const path = join(tempDir(), "lock");
    writeFileSync(path, JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: "x", hostname: "h" }));
    expect(isProcessAlive(2 ** 22 + 12345)).toBe(false);
    const lock = await acquireLock(path, () => {
      throw new Error("must not ask about a dead pid");
    });
    expect(lock.tookOver).toMatchObject({ pid: 2 ** 22 + 12345 });
    expect(JSON.parse(readFileSync(path, "utf8")) as { pid: number }).toMatchObject({ pid: process.pid });
  });

  it("takes over a lock left behind by a real process that was killed with SIGKILL", async () => {
    const path = join(tempDir(), "lock");
    const child = await startChild("./lock-holder.ts", [path]);
    expect((JSON.parse(readFileSync(path, "utf8")) as { pid: number }).pid).toBe(child.pid);
    // While the holder is alive and ours, the lock is refused.
    await expect(acquireLock(path, () => true)).rejects.toBeInstanceOf(LockHeldError);
    await child.kill();
    expect(isProcessAlive(child.pid)).toBe(false);
    const lock = await acquireLock(path, () => true);
    expect(lock.tookOver).toMatchObject({ pid: child.pid });
    lock.release();
  });

  it("takes over an unreadable lock file once it is old enough to not be a writer in progress", async () => {
    const path = join(tempDir(), "lock");
    writeFileSync(path, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);
    const lock = await acquireLock(path, () => true);
    expect(lock.tookOver).toEqual({ unreadable: true });
    lock.release();
  });

  it("waits briefly for a fresh empty lock file, then treats it as stale", async () => {
    const path = join(tempDir(), "lock");
    writeFileSync(path, "{ half");
    const started = Date.now();
    const lock = await acquireLock(path, () => true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(lock.tookOver).toEqual({ unreadable: true });
  });

  it("release leaves a lock that another process took over", async () => {
    const path = join(tempDir(), "lock");
    const lock = await acquireLock(path, () => true);
    writeFileSync(path, JSON.stringify({ pid: process.pid + 1, startedAt: "x", hostname: "h" }));
    lock.release();
    expect(existsSync(path)).toBe(true);
  });
});
