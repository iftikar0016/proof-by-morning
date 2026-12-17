import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect } from "vitest";

// Helpers for tests that start real processes. They only ever deal in pids the test itself
// started (read from a calls file, a pids file or a ChildProcess), never in process names.

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  // A zombie still answers signal 0; a process that only awaits its parent's wait() is dead for us.
  return commandOf(pid) !== undefined && !isZombie(pid);
}

function isZombie(pid: number): boolean {
  try {
    return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z");
  } catch {
    return false;
  }
}

/** The full command line of a live process, or undefined. */
export function commandOf(pid: number): string | undefined {
  try {
    const text = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim();
    return text === "" ? undefined : text;
  } catch {
    return undefined;
  }
}

/** Resolves true as soon as `pid` is gone, false after `timeoutMs`. */
export async function waitDead(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isAlive(pid)) {
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(25);
  }
  return true;
}

/**
 * Clean-up for a pid the test started: SIGKILL it, but only if its command line still contains
 * `marker` (a path or argument the test put there), so a recycled pid is never touched.
 */
export function killIfOurs(pid: number, marker: string): void {
  const command = commandOf(pid);
  if (command?.includes(marker) === true) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

/** Poll until `check` returns a value that is not undefined. */
export async function waitFor<T>(check: () => T | undefined, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await sleep(25);
  }
}

export function pgidOf(pid: number): number | undefined {
  try {
    const value = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim());
    return Number.isInteger(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

// ---- reaping what a test started ----
// Every process a test starts is recorded here with `marker`, text that is on its command line (a script
// name or a path the test made up). After each test, whatever is still running is SIGKILLed, but only if
// its command line still has the marker, so a reused pid is never touched. A process that leads its own
// group takes the group with it. This runs when an assertion failed, and when the code under test is broken.

const tracked: { readonly pid: number; readonly marker: string }[] = [];

export function trackProcess(pid: number, marker: string): void {
  tracked.push({ pid, marker });
}

/** SIGKILL everything tracked that is still ours; returns descriptions of what had to be killed. */
export function reapTracked(): string[] {
  const killed: string[] = [];
  for (const { pid, marker } of tracked.splice(0)) {
    const command = commandOf(pid);
    if (command?.includes(marker) !== true || !isAlive(pid)) {
      continue;
    }
    killed.push(`${String(pid)}: ${command.slice(0, 120)}`);
    try {
      process.kill(pgidOf(pid) === pid ? -pid : pid, "SIGKILL");
    } catch {
      // gone already
    }
  }
  return killed;
}

/** Call once in a test file: reaps after every test, and fails the test that left something running. */
export function useReaper(): void {
  afterEach(() => {
    expect(reapTracked(), "processes the test left running (killed now)").toEqual([]);
  });
}

/**
 * SIGKILL every process whose command line mentions `needle`, a path this test run created (a
 * `mkdtemp` name, so no other test and no other program has it). Returns what it killed.
 * The last safety net: it finds the strays whose pid a test never learned.
 */
export function killMentioning(needle: string): string[] {
  let listing: string;
  try {
    listing = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return [];
  }
  const killed: string[] = [];
  for (const line of listing.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match?.[1] === undefined || match[2] === undefined || !match[2].includes(needle)) {
      continue;
    }
    const pid = Number(match[1]);
    if (pid === process.pid || pid === process.ppid) {
      continue;
    }
    killed.push(`${String(pid)}: ${match[2].slice(0, 100)}`);
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // gone already
    }
  }
  return killed;
}
