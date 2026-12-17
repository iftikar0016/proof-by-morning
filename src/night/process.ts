import { execFile } from "node:child_process";
import { basename } from "node:path";
import { resolveSystemExecutable } from "../util/executables.js";

/** `pbm`, `pbm.js`, `pbm.ts`, `pbm.mjs`...: the name of the program, not any word that holds those letters. */
const PBM_PROGRAM = /^pbm(\.[cm]?[jt]s)?$/;

/** True when a command line (`ps -o command=`) has an argument that is the pbm program. */
export function isPbmCommand(command: string): boolean {
  return command.split(/\s+/).some((part) => PBM_PROGRAM.test(basename(part)));
}

/**
 * Is `pid` (known to be alive) a pbm process (SPEC 6.5 step 1)? Asked with `ps -o command= -p <pid>`, started from its
 * absolute path with an environment of its own. If `ps` cannot be started or prints nothing the answer is yes: a lock whose
 * holder cannot be told apart is not taken over, since two nights at once is worse than a lock that has to be removed by hand.
 */
export function isPbmProcess(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    let program: string;
    try {
      program = resolveSystemExecutable("ps");
    } catch {
      resolve(true);
      return;
    }
    try {
      execFile(program, ["-o", "command=", "-p", String(pid)], { env: { LC_ALL: "C" } }, (error, stdout) => {
        // The caller asked because the pid is alive, so an answer with no command (ps failed, or cannot see it) is not
        // "something else": only a command line that is printed and is not ours says the lock is stale.
        const command = error === null ? stdout.trim() : "";
        resolve(command === "" ? true : isPbmCommand(command));
      });
    } catch {
      resolve(true);
    }
  });
}
