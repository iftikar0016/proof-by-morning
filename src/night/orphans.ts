// Startup sweep of guards a dead run left behind (docs/SPEC.md 6.5 step 2). The guard normally ends its
// own group within 2 s of the parent dying (5.6); this covers the case where it could not.
import { execFile } from "node:child_process";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { compareCodeUnits } from "../util/compare.js";
import { resolveSystemExecutable } from "../util/executables.js";

/** What `bin/pbm-guard.mjs` writes to its pidfile. */
export interface GuardRecord {
  readonly pid: number;
  readonly pgid: number;
  /** ISO time the guard started. */
  readonly startedAt: string;
  readonly command: string;
}

export interface KilledGuard {
  readonly pid: number;
  readonly pgid: number;
  readonly pidfile: string;
  /** "SIGTERM" if the group ended in the grace period, "SIGKILL" if it had to be killed. */
  readonly signal: "SIGTERM" | "SIGKILL";
}

export interface OrphanOptions {
  /** True only if `pid` is the guard `record` describes. See `isPbmGuard` for the real one. */
  readonly isGuard: (pid: number, record: GuardRecord) => boolean | Promise<boolean>;
  /** Wait between SIGTERM and SIGKILL. Default 2000. */
  readonly graceMs?: number;
}

function parseRecord(text: string): GuardRecord | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof json !== "object" || json === null) {
    return undefined;
  }
  const { pid, pgid, startedAt, command } = json as Record<string, unknown>;
  if (
    typeof pid !== "number" ||
    typeof pgid !== "number" ||
    typeof startedAt !== "string" ||
    typeof command !== "string" ||
    !Number.isSafeInteger(pid) ||
    pid <= 1 ||
    pgid !== pid ||
    Number.isNaN(Date.parse(startedAt))
  ) {
    return undefined;
  }
  return { pid, pgid, startedAt, command };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but is not ours to signal; so it is not our guard either.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * For every pidfile in `guardsDir`: if the pid is alive and `isGuard` confirms it is the guard the
 * pidfile describes, SIGTERM its process group, wait up to `graceMs`, SIGKILL what is left. Every
 * pidfile is removed (one whose process is gone, or is not a guard, is stale). Returns the groups killed.
 * A pid that is not confirmed as a guard is never signalled: pids are reused, and a stale pidfile
 * must not let us kill someone else's process.
 */
export async function killOrphans(guardsDir: string, options: OrphanOptions): Promise<KilledGuard[]> {
  let names: string[];
  try {
    names = readdirSync(guardsDir).sort(compareCodeUnits);
  } catch {
    return [];
  }
  const graceMs = options.graceMs ?? 2000;
  const killed: KilledGuard[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) {
      continue; // also skips a guard's `.tmp-<pid>` file
    }
    const pidfile = join(guardsDir, name);
    let text: string;
    try {
      text = readFileSync(pidfile, "utf8");
    } catch {
      continue;
    }
    const record = parseRecord(text);
    if (record !== undefined && alive(record.pid) && (await options.isGuard(record.pid, record))) {
      try {
        process.kill(-record.pgid, "SIGTERM");
      } catch {
        // gone between the check and the signal
      }
      let signal: KilledGuard["signal"] = "SIGTERM";
      const deadline = Date.now() + graceMs;
      while (groupAlive(record.pgid) && Date.now() < deadline) {
        await sleep(50);
      }
      if (groupAlive(record.pgid)) {
        signal = "SIGKILL";
        try {
          process.kill(-record.pgid, "SIGKILL");
        } catch {
          // gone between the check and the kill
        }
      }
      killed.push({ pid: record.pid, pgid: record.pgid, pidfile, signal });
    }
    rmSync(pidfile, { force: true });
  }
  return killed;
}

// ---- the real `isGuard` ----

function ps(field: string, pid: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      // An absolute path from the system folders, and an environment of its own: the parent's may hold secrets.
      execFile(resolveSystemExecutable("ps"), ["-o", `${field}=`, "-p", String(pid)], { env: { LC_ALL: "C" } }, (error, stdout) => {
        resolve(error === null && stdout.trim() !== "" ? stdout.trim() : undefined);
      });
    } catch {
      // ps is missing or cannot be started: nothing is confirmed, so nothing is ever signalled.
      resolve(undefined);
    }
  });
}

/** `[[dd-]hh:]mm:ss` from `ps -o etime=` in seconds. */
export function parseEtime(text: string): number | undefined {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text);
  if (match === null) {
    return undefined;
  }
  const [, days, hours, minutes, seconds] = match;
  return ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds);
}

/** How far a process may have started after the time its pidfile says (`etime` has whole seconds). */
const START_TOLERANCE_MS = 3000;

/**
 * Is `pid` the guard that wrote `record`? All three must hold, so a recycled pid is not mistaken for it:
 * (1) its command line has a `pbm-guard.mjs` argument; (2) it is the leader of its own process group,
 * as the guard is, since we signal the group; (3) it started no later than the pidfile says. A process
 * that got the pid after the guard died started after the pidfile was written, so it fails (3).
 */
export async function isPbmGuard(pid: number, record: GuardRecord, now: () => number = Date.now): Promise<boolean> {
  const [command, pgid, etime] = await Promise.all([ps("command", pid), ps("pgid", pid), ps("etime", pid)]);
  if (command === undefined || pgid === undefined || etime === undefined) {
    return false;
  }
  if (!command.split(/\s+/).some((part) => /(^|\/)pbm-guard\.mjs$/.test(part))) {
    return false;
  }
  if (Number(pgid) !== record.pgid) {
    return false;
  }
  const elapsed = parseEtime(etime);
  if (elapsed === undefined) {
    return false;
  }
  return now() - elapsed * 1000 <= Date.parse(record.startedAt) + START_TOLERANCE_MS;
}

const REAL_GUARD_CHECK: OrphanOptions = { isGuard: (pid, record) => isPbmGuard(pid, record) };

export interface Sweeper {
  sweepStaleSessions(reason?: string): Promise<readonly unknown[]>;
}

/** SPEC 6.5 step 2 in full: kill leftover guard groups, then mark the dead run's sessions failed. */
export async function recoverOrphans(
  guardsDir: string,
  supervisor: Sweeper,
  options: OrphanOptions = REAL_GUARD_CHECK,
): Promise<{ readonly killed: KilledGuard[]; readonly swept: number }> {
  const killed = await killOrphans(guardsDir, options);
  const swept = await supervisor.sweepStaleSessions("orchestrator restarted");
  return { killed, swept: swept.length };
}
