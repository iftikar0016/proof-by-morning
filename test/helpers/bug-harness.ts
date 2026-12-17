import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect } from "vitest";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import type { TestRun } from "../../src/ports/testbox.js";
import { createWorld, openWorld, realBaseline } from "./bug-world.js";
import type { World, WorldOptions } from "./bug-world.js";
import { readCalls } from "./fake-tirion.js";
import { commandOf, isAlive, killIfOurs } from "./procs.js";
import { useTempDirs } from "./tmp.js";

/**
 * For a test file that runs the whole bug workflow: a shared baseline (the real Vitest, once per file), a fresh world
 * per test, every adapter disposed after each test, and a check after the file that no fake-tirion process is left.
 */
export function useWorlds(): { make(behaviours: readonly unknown[], options?: WorldOptions): Promise<World>; tempDir: () => string; baseline: () => TestRun } {
  const tempDir = useTempDirs();
  const worlds: World[] = [];
  const seen = new Set<number>();
  let scratch: string | undefined;
  let baseline: TestRun | undefined;

  beforeAll(async () => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "pbm-baseline-")));
    baseline = await realBaseline(scratch);
  }, 120_000);
  afterEach(() => {
    for (const world of worlds.splice(0)) {
      for (const call of readCalls(world.calls)) {
        seen.add(call.pid);
      }
      world.dispose();
    }
  });
  afterAll(() => {
    if (scratch !== undefined) {
      rmSync(scratch, { recursive: true, force: true });
    }
    const alive = [...seen].filter(isAlive);
    for (const pid of alive) {
      killIfOurs(pid, "fake-tirion.mjs");
    }
    expect(alive.map((pid) => `${String(pid)}: ${commandOf(pid) ?? "?"}`)).toEqual([]);
  });

  return {
    tempDir,
    baseline: () => baseline as TestRun,
    make: async (behaviours, options = {}) => {
      // Omega allows one live supervisor per night in a process: a test that makes a second world ends the first.
      for (const earlier of worlds.splice(0)) {
        for (const call of readCalls(earlier.calls)) {
          seen.add(call.pid);
        }
        earlier.dispose();
      }
      const root = join(tempDir(), "world");
      mkdirSync(root, { recursive: true });
      await createWorld(root, behaviours, baseline as TestRun);
      const world = await openWorld(root, options);
      worlds.push(world);
      return world;
    },
  };
}
