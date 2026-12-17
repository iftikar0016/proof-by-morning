import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkExecutableOverride, resolveSystemExecutable, SYSTEM_BIN_DIRS, SYSTEM_PATH } from "../../../src/util/executables.js";
import { useTempDirs } from "../../helpers/tmp.js";

const tempDir = useTempDirs();

describe("resolveSystemExecutable", () => {
  it("finds git and ps as absolute paths inside the system folders", () => {
    for (const name of ["git", "ps"]) {
      const path = resolveSystemExecutable(name);
      expect(path.startsWith("/")).toBe(true);
      expect(SYSTEM_BIN_DIRS).toContain(path.slice(0, path.lastIndexOf("/")));
    }
  });

  it("ignores the PATH of this process", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "pbm-only-on-path"), "#!/bin/sh\n");
    chmodSync(join(dir, "pbm-only-on-path"), 0o755);
    vi.stubEnv("PATH", dir);
    try {
      expect(() => resolveSystemExecutable("pbm-only-on-path")).toThrow(/not found/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("takes the first folder that has an executable file, skipping folders, plain files and gaps", () => {
    const a = join(tempDir(), "a");
    const b = join(tempDir(), "b");
    const c = join(tempDir(), "c");
    for (const dir of [a, b, c]) {
      mkdirSync(dir);
    }
    mkdirSync(join(a, "tool")); // a folder, not a program
    writeFileSync(join(b, "tool"), "#!/bin/sh\n"); // not executable
    writeFileSync(join(c, "tool"), "#!/bin/sh\n");
    chmodSync(join(c, "tool"), 0o755);
    expect(resolveSystemExecutable("tool", [join(a, "missing"), a, b, c])).toBe(join(c, "tool"));
  });

  it("refuses names with a slash and empty names", () => {
    for (const name of ["", "bin/git", "/usr/bin/git", "../git"]) {
      expect(() => resolveSystemExecutable(name)).toThrow(RangeError);
    }
  });

  it("covers the system folders of macOS (Homebrew on both architectures) and Ubuntu, and nothing relative", () => {
    expect(SYSTEM_BIN_DIRS).toEqual(expect.arrayContaining(["/usr/bin", "/bin", "/opt/homebrew/bin", "/usr/local/bin"]));
    expect(SYSTEM_BIN_DIRS.every((dir) => dir.startsWith("/"))).toBe(true);
    expect(SYSTEM_PATH.split(":")).toEqual([...SYSTEM_BIN_DIRS]);
  });
});

describe("checkExecutableOverride", () => {
  it("accepts an absolute path to an executable file and returns it", () => {
    const git = resolveSystemExecutable("git");
    expect(checkExecutableOverride("gitPath", git)).toBe(git);
  });

  it("rejects a bare name, a missing file and a folder", () => {
    for (const path of ["git", join(tempDir(), "none"), tempDir()]) {
      expect(() => checkExecutableOverride("gitPath", path)).toThrow(RangeError);
    }
  });
});
