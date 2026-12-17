#!/usr/bin/env node
// pbm-guard: runs a command and makes sure it cannot outlive the process that started the guard.
// SPEC 5.6. Plain JavaScript, no dependencies: it runs at the edge of the crash path.
//
//   usage: pbm-guard <command> [args...]
//   env:   PBM_GUARD_PIDFILE      path of the pidfile
//          PBM_GUARD_PARENT_PID   pid of the process that started the guard (see below); both are removed
//                                  from the environment the command gets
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
// The pid of the process that started the guard, given by that process itself. `process.ppid` read
// after Node has started is already 1 if the parent died in the first milliseconds, so it cannot tell
// by itself. Without the variable the guard falls back to the parent it finds at startup.
const parentFromParent = /^[1-9]\d{0,9}$/.test(process.env.PBM_GUARD_PARENT_PID ?? "")
  ? Number(process.env.PBM_GUARD_PARENT_PID)
  : undefined;
const expectedParent = parentFromParent ?? process.ppid;
// The command must not see the guard's own settings.
const childEnv = { ...process.env };
delete childEnv.PBM_GUARD_PIDFILE;
delete childEnv.PBM_GUARD_PARENT_PID;

function parentGone() {
  return process.ppid !== expectedParent;
}

let orphaned = false;
/** @type {import("node:child_process").ChildProcess | undefined} */
let child;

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

function signalGroup(signal) {
  try {
    process.kill(-process.pid, signal);
  } catch {
    // Not a group leader (started by hand): reach at least the child.
    child?.kill(signal);
  }
}

function killedByParentDeath() {
  if (orphaned) {
    return;
  }
  orphaned = true;
  signalGroup("SIGTERM");
  // The group includes this process: the SIGKILL ends the guard too, so nothing is left behind.
  setTimeout(() => {
    removePidfile();
    signalGroup("SIGKILL");
    process.exit(ORPHANED_EXIT);
  }, KILL_AFTER_MS);
}

// Signals that arrive while the command is being started are forwarded once it exists.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => {
    child?.kill(signal);
  });
}

// Gap 1: the parent died before this process got here. Nothing has been started, so nothing needs killing.
if (parentGone()) {
  process.exit(ORPHANED_EXIT);
}

writePidfile();

// Gap 2: the parent died while the pidfile was written. It is a leftover of this guard, so remove it.
if (parentGone()) {
  removePidfile();
  process.exit(ORPHANED_EXIT);
}

// No `detached`: the child stays in this process group.
child = spawn(command, args, { stdio: "inherit", env: childEnv });
child.once("error", (error) => {
  process.stderr.write(`pbm-guard: cannot start ${basename(command)}: ${error.message}\n`);
  removePidfile();
  process.exit(127);
});

// Gap 3: the parent died while the command was being started. The command exists now, so end the group;
// the first poll would only come 250 ms later.
if (parentGone()) {
  killedByParentDeath();
}

setInterval(() => {
  if (parentGone()) {
    killedByParentDeath();
  }
}, POLL_MS);

child.once("exit", (code, signal) => {
  if (orphaned) {
    return; // the pending timer finishes the group off
  }
  removePidfile();
  process.exit(code ?? 128 + (signal === null ? 0 : (constants.signals[signal] ?? 0)));
});
