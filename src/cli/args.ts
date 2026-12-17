/** Wrong use of the command line: printed as one line with the usage, exit code 1. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export const USAGE = "usage: pbm run [--config <path>] [--fake] [--new] [--allow-local-tests]  |  pbm status [--config <path>]  |  pbm triage [--config <path>]  |  pbm setup [--config <path>] [--force]";

export type Command =
  | { readonly name: "run"; readonly config: string; readonly fake: boolean; readonly newNight: boolean; readonly allowLocalTests: boolean }
  | { readonly name: "status"; readonly config: string }
  | { readonly name: "triage"; readonly config: string }
  | { readonly name: "setup"; readonly config: string; readonly force: boolean };

export const DEFAULT_CONFIG = "pbm.config.json";

/** Reads `argv` (without `node` and the script). Throws `UsageError` for anything it does not know. */
export function parseArgs(argv: readonly string[]): Command {
  const [name, ...rest] = argv;
  if (name !== "run" && name !== "status" && name !== "triage" && name !== "setup") {
    throw new UsageError(name === undefined ? `no command given; ${USAGE}` : `unknown command ${JSON.stringify(name.slice(0, 40))}; ${USAGE}`);
  }
  let config = DEFAULT_CONFIG;
  let fake = false;
  let newNight = false;
  let allowLocalTests = false;
  let force = false;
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
    } else if (arg === "--force" && name === "setup") {
      force = true;
    } else {
      throw new UsageError(`unknown option ${JSON.stringify(arg.slice(0, 40))} for ${name}; ${USAGE}`);
    }
  }
  if (name === "run") {
    return { name, config, fake, newNight, allowLocalTests };
  }
  return name === "setup" ? { name, config, force } : { name, config };
}
