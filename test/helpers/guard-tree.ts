import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { killIfOurs, trackProcess, waitFor } from "./procs.js";

export const GUARD = fileURLToPath(new URL("../../bin/pbm-guard.mjs", import.meta.url));

// The guarded command: a node process that starts a grandchild and records both pids. argv: pidsFile, ignoreTerm.
// `ignoreTerm` "1" makes both ignore SIGTERM, so only SIGKILL ends them.
const TREE_SOURCE = `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const [pidsFile, ignoreTerm] = process.argv.slice(1);
if (ignoreTerm === "1") process.on("SIGTERM", () => {});
const grandchild = spawn(process.execPath, ["-e", "if (process.argv[1] === '1') process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)", ignoreTerm, pidsFile], { stdio: "ignore" });
writeFileSync(pidsFile, JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));
setInterval(() => {}, 1000);
`;

export interface GuardTree {
  readonly proc: ChildProcess;
  readonly guardPid: number;
  readonly pidfile: string;
  readonly pidsFile: string;
  /** Pids of the guarded command and its grandchild, once they have started. */
  pids(): Promise<{ readonly child: number; readonly grandchild: number }>;
  /** Clean-up: SIGKILL whichever of the three is still ours. */
  cleanup(): void;
}

/**
 * Start pbm-guard from this process, as its own process group leader (as Omega starts it), around a
 * command that has a grandchild. `PBM_GUARD_PIDFILE` goes to `<dir>/guards/<name>.json`.
 */
export function spawnGuardTree(dir: string, name: string, options: { ignoreTerm?: boolean } = {}): GuardTree {
  const pidfile = join(dir, "guards", `${name}.json`);
  const pidsFile = join(dir, `${name}.pids.json`);
  const proc = spawn(process.execPath, [GUARD, process.execPath, "-e", TREE_SOURCE, pidsFile, options.ignoreTerm === true ? "1" : "0"], {
    detached: true,
    stdio: "ignore",
    env: { PATH: process.env.PATH ?? "", PBM_GUARD_PIDFILE: pidfile },
  });
  const guardPid = proc.pid;
  if (guardPid === undefined) {
    throw new Error("guard did not start");
  }
  trackProcess(guardPid, "pbm-guard.mjs");
  const read = (): { child: number; grandchild: number } | undefined => {
    if (!existsSync(pidsFile)) {
      return undefined;
    }
    try {
      return JSON.parse(readFileSync(pidsFile, "utf8")) as { child: number; grandchild: number };
    } catch {
      return undefined;
    }
  };
  return {
    proc,
    guardPid,
    pidfile,
    pidsFile,
    async pids() {
      const found = await waitFor(read, 10_000, "the guarded command's pids");
      trackProcess(found.child, pidsFile);
      trackProcess(found.grandchild, pidsFile);
      return found;
    },
    cleanup() {
      if (proc.exitCode === null && proc.signalCode === null) {
        killIfOurs(guardPid, "pbm-guard.mjs");
      }
      const pids = read();
      if (pids !== undefined) {
        killIfOurs(pids.child, pidsFile);
        killIfOurs(pids.grandchild, pidsFile);
      }
    },
  };
}
