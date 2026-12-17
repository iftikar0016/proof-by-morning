import { describe, expect, it } from "vitest";
import { DOCKER_BIN_DIRS, dockerEnv } from "../../../src/util/docker.js";
import { SYSTEM_BIN_DIRS } from "../../../src/util/executables.js";

describe("docker helpers", () => {
  it("look in the system folders and where Docker Desktop and OrbStack install", () => {
    expect(DOCKER_BIN_DIRS.slice(0, SYSTEM_BIN_DIRS.length)).toEqual(SYSTEM_BIN_DIRS);
    expect(DOCKER_BIN_DIRS).toContain("/Applications/Docker.app/Contents/Resources/bin");
    expect(DOCKER_BIN_DIRS).toContain("/Applications/OrbStack.app/Contents/MacOS/xbin");
  });

  it("give a child only the variables docker needs", () => {
    expect(Object.keys(dockerEnv()).filter((name) => !["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT"].includes(name))).toEqual([]);
  });
});
