// Startup sweep of guards a dead run left behind (docs/SPEC.md 6.5 step 2). The guard normally ends its
// own group within 2 s of the parent dying (5.6); this covers the case where it could not.
import { execFile } from "node:child_process";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { compareCodeUnits } from "../util/compare.js";
import { dockerEnv, resolveDocker } from "../util/docker.js";
import { resolveSystemExecutable } from "../util/executables.js";

/** What `bin/pbm-guard.mjs` writes to its pidfile. */
export interface GuardRecord {
  readonly pid: number;
  readonly pgid: number;
  /** ISO time the guard started. */
  readonly startedAt: string;
  readonly command: string;
  /**
   * Text that must be in the command line of the process, in place of the `pbm-guard.mjs` argument: what a process that has
   * no guard (the test box's) puts there that nobody else has, such as the random name of its report file.
   */
  readonly marker?: string;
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
  /** Called for each group that was signalled, before its pidfile is removed: a kill in between loses nothing from the log. */
  readonly onKilled?: (killed: KilledGuard) => void | Promise<void>;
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
  const { pid, pgid, startedAt, command, marker } = json as Record<string, unknown>;
  if (
    typeof pid !== "number" ||
    typeof pgid !== "number" ||
    typeof startedAt !== "string" ||
    typeof command !== "string" ||
    (marker !== undefined && (typeof marker !== "string" || marker.length < 8)) ||
    !Number.isSafeInteger(pid) ||
    pid <= 1 ||
    pgid !== pid ||
    Number.isNaN(Date.parse(startedAt))
  ) {
    return undefined;
  }
  return { pid, pgid, startedAt, command, ...(typeof marker === "string" ? { marker } : {}) };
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
      const entry = { pid: record.pid, pgid: record.pgid, pidfile, signal };
      killed.push(entry);
      await options.onKilled?.(entry);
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
  if (record.marker === undefined) {
    if (!command.split(/\s+/).some((part) => /(^|\/)pbm-guard\.mjs$/.test(part))) {
      return false;
    }
  } else if (!command.includes(record.marker)) {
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

/** Can `ps` be started and does it answer for this very process? Without it nothing can be proven about any pid. */
export async function psAvailable(): Promise<boolean> {
  return (await ps("pid", process.pid)) !== undefined;
}

export interface NightOrphanOptions {
  /** Default: `isPbmGuard`. */
  readonly isGuard?: OrphanOptions["isGuard"];
  /** Default: `psAvailable`. */
  readonly psAvailable?: () => boolean | Promise<boolean>;
  readonly graceMs?: number;
  readonly onKilled?: OrphanOptions["onKilled"];
}

export interface NightOrphanResult {
  readonly killed: readonly KilledGuard[];
  /** Set when there were pidfiles and `ps` could not be used: nothing was signalled and no pidfile was removed. */
  readonly unchecked?: { readonly pidfiles: number; readonly reason: string };
}

/** The pidfiles of every night below `stateDir/nights`, as `<night>/guards` folders. */
export function guardFolders(stateDir: string): string[] {
  const nights = join(stateDir, "nights");
  try {
    return readdirSync(nights).sort(compareCodeUnits).map((night) => join(nights, night, "guards"));
  } catch {
    return [];
  }
}

function pidfilesIn(folder: string): number {
  try {
    return readdirSync(folder).filter((name) => name.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

/**
 * SPEC 6.5 step 2 over every night of the state folder. Only a process that is proven to be what its pidfile describes is
 * signalled (see `isPbmGuard`). If `ps` cannot be used nothing can be proven: nothing is signalled, the pidfiles stay for a
 * run that can, and the result says so for the log.
 */
export async function recoverNightOrphans(stateDir: string, options: NightOrphanOptions = {}): Promise<NightOrphanResult> {
  const folders = guardFolders(stateDir);
  const pidfiles = folders.reduce((sum, folder) => sum + pidfilesIn(folder), 0);
  if (pidfiles === 0) {
    return { killed: [] };
  }
  if (!(await (options.psAvailable ?? psAvailable)())) {
    return { killed: [], unchecked: { pidfiles, reason: "ps could not be started, so no process could be told apart from another and none was signalled" } };
  }
  const killed: KilledGuard[] = [];
  for (const folder of folders) {
    killed.push(
      ...(await killOrphans(folder, {
        isGuard: options.isGuard ?? ((pid, record) => isPbmGuard(pid, record)),
        ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }),
        ...(options.onKilled === undefined ? {} : { onKilled: options.onKilled }),
      })),
    );
  }
  return { killed };
}

function allChars(text: string, ok: (char: string) => boolean): boolean {
  for (const char of text) {
    if (!ok(char)) {
      return false;
    }
  }
  return text !== "";
}

const isDigit = (char: string): boolean => char >= "0" && char <= "9";
const isKeyChar = (char: string): boolean => isDigit(char) || (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || char === "-" || char === "_";

/**
 * Is `name` a container this night made: `pbm-<nightId>-<what>-<n>` with `<what>` a bug key (`gh-12`, `sq-...`) or one of our own words?
 * A night whose id starts with this one's (`2026-12-18` and `2026-12-18-2`) has names that fail here, because after the prefix
 * the part must be exactly one of those.
 */
export function isNightContainer(name: string, nightId: string): boolean {
  const prefix = `pbm-${nightId}-`;
  if (!name.startsWith(prefix)) {
    return false;
  }
  const rest = name.slice(prefix.length);
  const dash = rest.lastIndexOf("-");
  if (dash <= 0) {
    return false;
  }
  const what = rest.slice(0, dash);
  const count = rest.slice(dash + 1);
  if (count.length > 9 || !allChars(count, isDigit)) {
    return false;
  }
  if (what === "deps" || what === "baseline" || what === "run" || what === "sonar") {
    return true;
  }
  if (what.startsWith("gh-")) {
    return what.length <= 18 && allChars(what.slice(3), isDigit);
  }
  return what.startsWith("sq-") && what.length <= 103 && allChars(what.slice(3), isKeyChar);
}

function docker(program: string, args: readonly string[]): Promise<{ readonly ok: boolean; readonly stdout: string; readonly error: string }> {
  return new Promise((resolve) => {
    try {
      execFile(program, [...args], { env: dockerEnv(), timeout: 60_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        resolve({ ok: error === null, stdout, error: error === null ? "" : (stderr.trim() || error.message).slice(0, 200) });
      });
    } catch (error) {
      resolve({ ok: false, stdout: "", error: error instanceof Error ? error.message.slice(0, 200) : "docker could not be started" });
    }
  });
}

export interface ContainerSweep {
  readonly removed: readonly string[];
  /** Set when Docker did not answer: noted, never fatal here. */
  readonly note?: string;
}

/** Removes the containers a dead run of THIS night left (`pbm-<nightId>-...`); the names are checked again here, whatever the filter says. */
export async function removeNightContainers(nightId: string, options: { readonly dockerProgram?: string } = {}): Promise<ContainerSweep> {
  let program: string;
  try {
    program = options.dockerProgram ?? resolveDocker();
  } catch {
    return { removed: [], note: "Docker is not installed, so no leftover containers were looked for" };
  }
  const literal = nightId.split(".").join("\\.");
  const listed = await docker(program, ["ps", "-a", "--filter", `name=^pbm-${literal}-`, "--format", "{{.Names}}"]);
  if (!listed.ok) {
    return { removed: [], note: `Docker did not answer, so no leftover containers were looked for: ${listed.error}` };
  }
  const removed: string[] = [];
  let note: string | undefined;
  for (const line of listed.stdout.split("\n")) {
    const name = line.trim();
    if (name === "" || !isNightContainer(name, nightId)) {
      continue;
    }
    const gone = await docker(program, ["rm", "-f", name]);
    if (gone.ok) {
      removed.push(name);
    } else {
      note = `a leftover container could not be removed: ${name}: ${gone.error}`;
    }
  }
  return { removed, ...(note === undefined ? {} : { note }) };
}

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
