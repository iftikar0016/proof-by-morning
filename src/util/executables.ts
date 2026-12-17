import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/**
 * Where programs we start are looked for: system folders only, in this order. The user's PATH is never
 * consulted, so a `git` or `ps` put in front of it by something that can write there is not run.
 * `/usr/bin` and `/bin` are owned by the system on macOS and Ubuntu; `/opt/homebrew/bin` and
 * `/usr/local/bin` cover Homebrew on Apple Silicon and Intel.
 */
export const SYSTEM_BIN_DIRS: readonly string[] = ["/usr/bin", "/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/sbin", "/sbin"];

/** The PATH given to programs we start, so what they start in turn is found in the same folders. */
export const SYSTEM_PATH: string = SYSTEM_BIN_DIRS.join(":");

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) {
      return false;
    }
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const found = new Map<string, string>();

/**
 * Absolute path of `name` from `SYSTEM_BIN_DIRS`; found once and remembered. `name` is a bare file
 * name. Throws if no folder has it.
 */
export function resolveSystemExecutable(name: string, dirs: readonly string[] = SYSTEM_BIN_DIRS): string {
  if (name === "" || name.includes("/")) {
    throw new RangeError(`not a bare program name: ${JSON.stringify(name)}`);
  }
  const key = `${dirs.join(":")}\0${name}`;
  const known = found.get(key);
  if (known !== undefined) {
    return known;
  }
  for (const dir of dirs) {
    const candidate = join(dir, name);
    if (isExecutableFile(candidate)) {
      found.set(key, candidate);
      return candidate;
    }
  }
  throw new Error(`${name} not found in ${dirs.join(", ")}`);
}

/** An explicit override must be an absolute path to an executable file. */
export function checkExecutableOverride(what: string, path: string): string {
  if (!isAbsolute(path) || !isExecutableFile(path)) {
    throw new RangeError(`${what} must be the absolute path of an executable file: ${JSON.stringify(path)}`);
  }
  return path;
}
