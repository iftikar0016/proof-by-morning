#!/usr/bin/env node
// pbm-guard: runs a command and makes sure it cannot outlive the process that started the guard.
// SPEC 5.6. Plain JavaScript, no dependencies: it runs at the edge of the crash path.
//
//   usage: pbm-guard <command> [args...]      env: PBM_GUARD_PIDFILE (path of the pidfile)
//
// The guard expects to be the leader of its own process group (Omega starts it detached), so the
// command it spawns, and everything that command starts, is in the same group.
import { spawn } from "node:child_process";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { constants } from "node:os";

const POLL_MS = 250;
const KILL_AFTER_MS = 1500;
const ORPHANED_EXIT = 137;

const [command, ...args] = process.argv.slice(2);
if (command === undefined) {
  process.stderr.write("usage: pbm-guard <command> [args...]\n");
  process.exit(2);
}

const pidfile = process.env.PBM_GUARD_PIDFILE;
const parentAtStart = process.ppid;
let orphaned = false;

function writePidfile() {
  if (pidfile === undefined || pidfile === "") {
    return;
  }
  const record = { pid: process.pid, pgid: process.pid, startedAt: new Date().toISOString(), command: basename(command) };
  mkdirSync(dirname(pidfile), { recursive: true });
  const tmp = `${pidfile}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(record)}\n`);
  renameSync(tmp, pidfile);
}

function removePidfile() {
  if (pidfile !== undefined && pidfile !== "") {
    rmSync(pidfile, { force: true });
  }
}

writePidfile();

// No `detached`: the child stays in this process group.
const child = spawn(command, args, { stdio: "inherit" });
child.once("error", (error) => {
  process.stderr.write(`pbm-guard: cannot start ${basename(command)}: ${error.message}\n`);
  removePidfile();
  process.exit(127);
});

function signalGroup(signal) {
  try {
    process.kill(-process.pid, signal);
  } catch {
    // Not a group leader (started by hand): reach at least the child.
    child.kill(signal);
  }
}

function killedByParentDeath() {
  orphaned = true;
  signalGroup("SIGTERM");
  // The group includes this process: the SIGKILL ends the guard too, so nothing is left behind.
  setTimeout(() => {
    removePidfile();
    signalGroup("SIGKILL");
    process.exit(ORPHANED_EXIT);
  }, KILL_AFTER_MS);
}

setInterval(() => {
  if (!orphaned && process.ppid !== parentAtStart) {
    killedByParentDeath();
  }
}, POLL_MS);

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => {
    child.kill(signal);
  });
}

child.once("exit", (code, signal) => {
  if (orphaned) {
    return; // the pending timer finishes the group off
  }
  removePidfile();
  process.exit(code ?? 128 + (signal === null ? 0 : (constants.signals[signal] ?? 0)));
});
