import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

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
