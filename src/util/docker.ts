// What every caller of Docker shares: where the program is found, and the environment its child gets.
import { resolveSystemExecutable, SYSTEM_BIN_DIRS } from "./executables.js";

/** The system folders, plus where Docker Desktop and OrbStack put their `docker` on macOS. */
export const DOCKER_BIN_DIRS: readonly string[] = [
  ...SYSTEM_BIN_DIRS,
  "/Applications/Docker.app/Contents/Resources/bin",
  "/Applications/OrbStack.app/Contents/MacOS/xbin",
];

/** Absolute path of `docker`; throws when no folder has it. */
export function resolveDocker(): string {
  return resolveSystemExecutable("docker", DOCKER_BIN_DIRS);
}

/** The environment of a docker child holds these and nothing else. */
export function dockerEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT"]) {
    const value = process.env[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  return env;
}
