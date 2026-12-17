import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const FAKE_TIRION = fileURLToPath(new URL("../fixtures/fake-tirion/fake-tirion.mjs", import.meta.url));
export const FAKE_SCRIPTS = fileURLToPath(new URL("../fixtures/fake-tirion/scripts/", import.meta.url));

export interface FakeCall {
  readonly index: number;
  readonly pid: number;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly time: string;
  readonly prompt: string | null;
  /** Names of every environment variable the process saw. */
  readonly envKeys: readonly string[];
  /** Values of a few non-secret variables (HOME, TIRION_HOME, the cost cap, the pidfile path, TERM, NO_COLOR). */
  readonly env: Readonly<Record<string, string>>;
}

export interface FakeRun {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface FakeRunOptions {
  readonly script?: string | undefined;
  readonly calls?: string | undefined;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly stdin?: string;
}

/** Write a behaviour script (an array) as JSON and return its path. */
export function writeScript(dir: string, behaviours: readonly unknown[], name = "script.json"): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(behaviours));
  return path;
}

/** Start fake-tirion as a real child process with a clean environment. */
export function startFakeTirion(options: FakeRunOptions): { readonly proc: ChildProcess; readonly done: Promise<FakeRun> } {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  if (options.script !== undefined) {
    env.FAKE_TIRION_SCRIPT = options.script;
  }
  if (options.calls !== undefined) {
    env.FAKE_TIRION_CALLS = options.calls;
  }
  const proc = spawn(process.execPath, [FAKE_TIRION, ...(options.args ?? [])], {
    cwd: options.cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  proc.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  proc.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  proc.stdin?.on("error", () => undefined);
  proc.stdin?.end(options.stdin);
  const done = new Promise<FakeRun>((resolve, reject) => {
    proc.once("error", reject);
    proc.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { proc, done };
}

export function runFakeTirion(options: FakeRunOptions): Promise<FakeRun> {
  return startFakeTirion(options).done;
}

export function readCalls(path: string): FakeCall[] {
  if (!existsSync(path)) {
    return [];
  }
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as FakeCall);
}
