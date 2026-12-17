import { closeSync, fsyncSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface LockInfo {
  readonly pid: number;
  readonly startedAt: string;
  readonly hostname: string;
}

export interface Lock {
  /** Remove the lock file if it is still ours. Safe to call more than once. */
  release(): void;
  /** The stale lock that was taken over, if there was one. */
  readonly tookOver?: LockInfo | { readonly unreadable: true };
}

export class LockHeldError extends Error {
  readonly path: string;
  readonly holder: LockInfo;

  constructor(path: string, holder: LockInfo) {
    super(`lock ${path} is held by running process ${holder.pid}`);
    this.name = "LockHeldError";
    this.path = path;
    this.holder = holder;
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLock(path: string): { text: string; info: LockInfo | undefined } | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  try {
    const parsed = JSON.parse(text) as Partial<LockInfo> | null;
    if (parsed !== null && typeof parsed === "object" && Number.isInteger(parsed.pid)) {
      return { text, info: parsed as LockInfo };
    }
  } catch {
    // fall through: unreadable
  }
  return { text, info: undefined };
}

function createExclusive(path: string, info: LockInfo): boolean {
  let fd: number;
  try {
    fd = openSync(path, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw error;
  }
  try {
    writeSync(fd, `${JSON.stringify(info)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return true;
}

function makeLock(path: string, pid: number, tookOver: Lock["tookOver"]): Lock {
  return {
    ...(tookOver === undefined ? {} : { tookOver }),
    release() {
      const held = readLock(path);
      if (held?.info?.pid === pid) {
        try {
          unlinkSync(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
          }
        }
      }
    },
  };
}

/**
 * Take the lock at `path` with O_EXCL (SPEC 6.5 step 1).
 *
 * If a lock file exists and its pid is alive and `isOurProcess(pid)` says it is one of
 * ours, throws `LockHeldError`. Otherwise the lock is stale (dead pid, a reused pid that
 * is not ours, or a file that cannot be read): it is removed and taken over, and the
 * result's `tookOver` says what was there.
 */
export async function acquireLock(
  path: string,
  isOurProcess: (pid: number) => boolean | Promise<boolean>,
): Promise<Lock> {
  await mkdir(dirname(path), { recursive: true });
  const info: LockInfo = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    hostname: hostname(),
  };
  let tookOver: Lock["tookOver"];
  for (let attempt = 0; attempt < 5; ) {
    attempt++;
    if (createExclusive(path, info)) {
      return makeLock(path, info.pid, tookOver);
    }
    const existing = readLock(path);
    if (existing === undefined) {
      continue; // released between our open and our read: try again
    }
    if (existing.info === undefined) {
      // A writer may have created the file but not filled it yet; give it a moment.
      const stat = statSync(path, { throwIfNoEntry: false });
      if (stat === undefined) {
        continue;
      }
      if (Date.now() - stat.mtimeMs < 1000) {
        await sleep(50);
        attempt--; // waiting is bounded by the file's age, so it does not use up an attempt
        continue;
      }
    } else if (isProcessAlive(existing.info.pid) && (await isOurProcess(existing.info.pid))) {
      throw new LockHeldError(path, existing.info);
    }
    // Stale. Remove it only if it is still the file we judged, then retry the O_EXCL create.
    if (readLock(path)?.text === existing.text) {
      try {
        unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
      tookOver = existing.info ?? { unreadable: true };
    }
  }
  throw new Error(`could not acquire lock ${path}`);
}
