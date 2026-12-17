import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect } from "vitest";
import { killMentioning } from "./procs.js";

/** A fresh temp directory per call, removed after each test. */
export function useTempDirs(): () => string {
  const dirs: string[] = [];
  afterEach(() => {
    const strays: string[] = [];
    for (const dir of dirs.splice(0)) {
      // A process still running with this folder on its command line was started by the test and not ended.
      strays.push(...killMentioning(dir));
      rmSync(dir, { recursive: true, force: true });
    }
    expect(strays, "processes the test left running (killed now)").toEqual([]);
  });
  return () => {
    const dir = mkdtempSync(join(tmpdir(), "pbm-test-"));
    dirs.push(dir);
    return dir;
  };
}
