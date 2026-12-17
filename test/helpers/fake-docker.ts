import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface DockerControl {
  image?: "ok" | "missing" | "daemon-down";
  /** "pass", "fail", "symlink", "big", "garbage", "green-exit-1", "hang" or "exit-<code>". */
  run?: string;
  /** "ok", "half" (leaves a node_modules and exits 1) or "hang". */
  install?: string;
  lingerAfterKill?: boolean;
  psFails?: boolean;
  /** A test run writes a file into its /work. */
  scribble?: boolean;
  /** A test run writes a file into the node_modules it was given. */
  modulesWrite?: boolean;
  /** A test run makes a file in its node_modules bigger than 2 GB. */
  modulesBig?: boolean;
  extraNames?: string[];
}

export interface FakeDocker {
  readonly program: string;
  readonly dir: string;
  set(control: DockerControl): void;
  /** Every call: the arguments and the environment the program was started with. */
  calls(): { args: string[]; env: Record<string, string> }[];
  /** The calls whose first argument is `command`. */
  callsOf(command: string): string[][];
  containers(): string[];
  /** For each test run: the host folder mounted as /work and what was in it at the start. */
  workMounts(): { src: string; seen: Record<string, string> }[];
}

/** Copies the fake `docker` into `dir` (a temp folder) and returns what the tests need to steer and read it. */
export function installFakeDocker(dir: string): FakeDocker {
  mkdirSync(dir, { recursive: true });
  const program = join(dir, "docker");
  copyFileSync(fileURLToPath(new URL("./fake-docker.mjs", import.meta.url)), program);
  const text = readFileSync(program, "utf8").split("\n");
  text[0] = `#!${process.execPath}`;
  writeFileSync(program, text.join("\n"));
  chmodSync(program, 0o755);
  const calls = (): { args: string[]; env: Record<string, string> }[] => {
    const file = join(dir, "calls.jsonl");
    return existsSync(file)
      ? readFileSync(file, "utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line) as { args: string[]; env: Record<string, string> })
      : [];
  };
  return {
    program,
    dir,
    set: (control) => writeFileSync(join(dir, "control.json"), JSON.stringify(control)),
    calls,
    callsOf: (command) => calls().filter((call) => call.args[0] === command).map((call) => call.args),
    workMounts: () => {
      const file = join(dir, "mounts.jsonl");
      return existsSync(file)
        ? readFileSync(file, "utf8")
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => JSON.parse(line) as { src: string; seen: Record<string, string> })
        : [];
    },
    containers: () => (existsSync(join(dir, "containers")) ? readdirSync(join(dir, "containers")) : []),
  };
}
