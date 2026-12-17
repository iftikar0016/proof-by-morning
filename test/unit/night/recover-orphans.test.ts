import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { killOrphans, recoverNightOrphans } from "../../../src/night/orphans.js";
import type { GuardRecord } from "../../../src/night/orphans.js";
import { useTempDirs } from "../../helpers/tmp.js";

// None of these needs `ps`: the checks are injected, and the processes are children of this test that it ends by their pid.
const tempDir = useTempDirs();
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
  }
});

function idle(): number {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  children.push(child);
  if (child.pid === undefined) {
    throw new Error("the idle process did not start");
  }
  return child.pid;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function pidfile(stateDir: string, night: string, name: string, record: unknown): string {
  const dir = join(stateDir, "nights", night, "guards");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.json`);
  writeFileSync(path, JSON.stringify(record));
  return path;
}

function recordOf(pid: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { pid, pgid: pid, startedAt: new Date().toISOString(), command: "x", ...extra };
}

describe("recoverNightOrphans without ps", () => {
  it("signals nothing, keeps every pidfile and says so", async () => {
    const state = tempDir();
    const pid = idle();
    const a = pidfile(state, "2026-12-18", "a", recordOf(pid));
    const b = pidfile(state, "2026-12-17", "b", recordOf(pid));
    let asked = 0;

    const result = await recoverNightOrphans(state, {
      psAvailable: () => false,
      isGuard: () => {
        asked += 1;
        return true;
      },
      graceMs: 50,
    });

    expect(result.killed).toEqual([]);
    expect(result.unchecked).toMatchObject({ pidfiles: 2 });
    expect(result.unchecked?.reason).toContain("ps");
    expect(asked).toBe(0);
    expect(alive(pid)).toBe(true);
    expect(existsSync(a)).toBe(true);
    expect(existsSync(b)).toBe(true);
  });

  it("is quiet when there are no pidfiles, whether or not ps works", async () => {
    const state = tempDir();
    expect(await recoverNightOrphans(state, { psAvailable: () => false })).toEqual({ killed: [] });
    mkdirSync(join(state, "nights", "n", "guards"), { recursive: true });
    expect(await recoverNightOrphans(state, { psAvailable: () => false })).toEqual({ killed: [] });
  });
});

describe("recoverNightOrphans with ps", () => {
  it("never signals a pid that the check does not confirm, in any night, and removes the stale pidfiles", async () => {
    const state = tempDir();
    const pid = idle();
    const files = [pidfile(state, "2026-12-17", "a", recordOf(pid)), pidfile(state, "2026-12-18", "b", recordOf(pid))];

    const result = await recoverNightOrphans(state, { psAvailable: () => true, isGuard: () => false, graceMs: 50 });

    expect(result.killed).toEqual([]);
    expect(result.unchecked).toBeUndefined();
    expect(alive(pid)).toBe(true);
    expect(files.map((file) => existsSync(file))).toEqual([false, false]);
  });

  it("signals the group of a confirmed guard of any night, reports it before its pidfile goes, and checks against its own record", async () => {
    const state = tempDir();
    const pid = idle();
    const file = pidfile(state, "2026-12-17", "a", recordOf(pid, { marker: "abcdefgh" }));
    const seen: GuardRecord[] = [];
    const told: { pid: number; existed: boolean }[] = [];

    const result = await recoverNightOrphans(state, {
      psAvailable: () => true,
      isGuard: (_pid, record) => {
        seen.push(record);
        return true;
      },
      onKilled: (killed) => {
        told.push({ pid: killed.pid, existed: existsSync(file) });
      },
      graceMs: 2000,
    });

    expect(seen[0]?.marker).toBe("abcdefgh");
    expect(result.killed.map((killed) => killed.pid)).toEqual([pid]);
    expect(told).toEqual([{ pid, existed: true }]);
    expect(existsSync(file)).toBe(false);
  });
});

describe("a pidfile that is not a guard record", () => {
  it.each([
    ["a marker of 7 characters", { marker: "1234567" }],
    ["a marker that is a number", { marker: 12345678 }],
    ["a marker that is a list", { marker: ["abcdefgh"] }],
    ["a pgid that is not the pid", { pgid: 1 }],
    ["a pid that is a string", { pid: "123" }],
    ["a start time that is no time", { startedAt: "yesterday" }],
  ])("with %s is refused: nothing is signalled and the pidfile is removed", async (_name, extra) => {
    const dir = join(tempDir(), "guards");
    const pid = idle();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "x.json");
    writeFileSync(file, JSON.stringify({ ...recordOf(pid), ...extra }));
    let asked = 0;

    const killed = await killOrphans(dir, {
      isGuard: () => {
        asked += 1;
        return true;
      },
      graceMs: 50,
    });

    expect(killed).toEqual([]);
    expect(asked).toBe(0);
    expect(alive(pid)).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  it("with a marker of 8 characters is accepted", async () => {
    const dir = join(tempDir(), "guards");
    const pid = idle();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "x.json"), JSON.stringify(recordOf(pid, { marker: "12345678" })));
    const killed = await killOrphans(dir, { isGuard: () => true, graceMs: 2000 });
    expect(killed.map((entry) => entry.pid)).toEqual([pid]);
  });
});
