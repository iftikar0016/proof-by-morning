import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { trackProcess } from "./procs.js";

const register = fileURLToPath(new URL("./register.mjs", import.meta.url));

export interface Child {
  readonly proc: ChildProcess;
  readonly pid: number;
  /** SIGKILL the child and wait until it is gone. */
  kill(): Promise<void>;
}

/**
 * Start a TypeScript helper in a real child process and wait until it prints a line
 * starting with "ready". Used to crash real processes in the middle of real writes.
 */
export async function startChild(script: string, args: readonly string[]): Promise<Child> {
  const scriptPath = fileURLToPath(new URL(script, import.meta.url));
  const proc = spawn(process.execPath, ["--import", register, scriptPath, ...args], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (proc.pid !== undefined) {
    trackProcess(proc.pid, script.split("/").pop() ?? script);
  }
  const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    let out = "";
    proc.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("ready")) {
        resolve();
      }
    });
    proc.once("exit", (code) => reject(new Error(`child ${script} exited early with ${String(code)}`)));
  });
  const pid = proc.pid;
  if (pid === undefined) {
    throw new Error("child has no pid");
  }
  return {
    proc,
    pid,
    async kill() {
      proc.kill("SIGKILL");
      await exited;
    },
  };
}
