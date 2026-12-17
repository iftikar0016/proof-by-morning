/** Wrong use of the command line: printed as one line with the usage, exit code 1. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export const USAGE = "usage: pbm run [--config <path>] [--fake] [--new] [--allow-local-tests]  |  pbm status [--config <path>] [--watch]  |  pbm triage [--config <path>]  |  pbm setup [--config <path>] [--force]  |  pbm city [--config <path>] [--night <id>] [--port 4321] [--replay <speed>]";

export type Command =
  | { readonly name: "run"; readonly config: string; readonly fake: boolean; readonly newNight: boolean; readonly allowLocalTests: boolean }
  | { readonly name: "status"; readonly config: string; readonly watch?: true }
  | { readonly name: "triage"; readonly config: string }
  | { readonly name: "setup"; readonly config: string; readonly force: boolean }
  | { readonly name: "city"; readonly config: string; readonly night?: string; readonly port: number; readonly replay?: number };

export const DEFAULT_CONFIG = "pbm.config.json";
export const DEFAULT_CITY_PORT = 4321;

const MAX_PORT = 65535;

/** The value of `--name value` or `--name=value`; `index` is where the next argument is and moves past a separate value. */
function valueOf(arg: string, name: string, rest: readonly string[], index: number): { readonly value: string; readonly next: number } {
  const joined = arg.startsWith(`${name}=`);
  const value = joined ? arg.slice(name.length + 1) : rest[index];
  if (value === undefined || value === "") {
    throw new UsageError(`${name} needs a value; ${USAGE}`);
  }
  return { value, next: joined ? index : index + 1 };
}

function wholeNumber(text: string, name: string): number {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 48 || code > 57) {
      throw new UsageError(`${name} needs a whole number; ${USAGE}`);
    }
  }
  return Number(text);
}

/** Reads `argv` (without `node` and the script). Throws `UsageError` for anything it does not know. */
export function parseArgs(argv: readonly string[]): Command {
  const [name, ...rest] = argv;
  if (name !== "run" && name !== "status" && name !== "triage" && name !== "setup" && name !== "city") {
    throw new UsageError(name === undefined ? `no command given; ${USAGE}` : `unknown command ${JSON.stringify(name.slice(0, 40))}; ${USAGE}`);
  }
  let config = DEFAULT_CONFIG;
  let fake = false;
  let newNight = false;
  let allowLocalTests = false;
  let force = false;
  let watch = false;
  let night: string | undefined;
  let port = DEFAULT_CITY_PORT;
  let replay: number | undefined;
  let index = 0;
  while (index < rest.length) {
    const arg = rest[index] ?? "";
    index += 1;
    if (arg === "--config" || arg.startsWith("--config=")) {
      const value = arg === "--config" ? rest[index] : arg.slice("--config=".length);
      if (arg === "--config") {
        index += 1;
      }
      if (value === undefined || value === "") {
        throw new UsageError(`--config needs a path; ${USAGE}`);
      }
      config = value;
    } else if (arg === "--fake" && name === "run") {
      fake = true;
    } else if (arg === "--new" && name === "run") {
      newNight = true;
    } else if (arg === "--allow-local-tests" && name === "run") {
      allowLocalTests = true;
    } else if (arg === "--watch" && name === "status") {
      watch = true;
    } else if (arg === "--force" && name === "setup") {
      force = true;
    } else if ((arg === "--night" || arg.startsWith("--night=")) && name === "city") {
      const read = valueOf(arg, "--night", rest, index);
      night = read.value;
      index = read.next;
    } else if ((arg === "--port" || arg.startsWith("--port=")) && name === "city") {
      const read = valueOf(arg, "--port", rest, index);
      port = wholeNumber(read.value, "--port");
      index = read.next;
      if (port > MAX_PORT) {
        throw new UsageError(`--port needs a number from 0 to ${MAX_PORT}; ${USAGE}`);
      }
    } else if ((arg === "--replay" || arg.startsWith("--replay=")) && name === "city") {
      const read = valueOf(arg, "--replay", rest, index);
      replay = Number(read.value);
      index = read.next;
      if (!Number.isFinite(replay) || replay <= 0) {
        throw new UsageError(`--replay needs a speed above 0; ${USAGE}`);
      }
    } else {
      throw new UsageError(`unknown option ${JSON.stringify(arg.slice(0, 40))} for ${name}; ${USAGE}`);
    }
  }
  if (name === "run") {
    return { name, config, fake, newNight, allowLocalTests };
  }
  if (name === "city") {
    return { name, config, port, ...(night === undefined ? {} : { night }), ...(replay === undefined ? {} : { replay }) };
  }
  if (name === "setup") {
    return { name, config, force };
  }
  return name === "status" && watch ? { name, config, watch: true } : { name, config };
}
