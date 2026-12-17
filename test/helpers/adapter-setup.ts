import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, expect } from "vitest";
import { OmegaTirionAdapter } from "../../src/adapters/tirion-omega.js";
import type { AdapterClock, OmegaTirionOptions } from "../../src/adapters/tirion-omega.js";
import { configSchema } from "../../src/config/schema.js";
import type { TirionRequest } from "../../src/ports/tirion.js";
import { FAKE_TIRION, readCalls, writeScript } from "./fake-tirion.js";
import type { FakeCall } from "./fake-tirion.js";
import { commandOf, isAlive, killIfOurs } from "./procs.js";
import { useTempDirs } from "./tmp.js";

export const NIGHT = "2026-12-18";

const seenPids = new Set<number>();
const adapters: OmegaTirionAdapter[] = [];

/**
 * Call once per test file that runs fake-tirion. After the file's tests, every fake-tirion the file
 * started must be gone (SPEC task 05). Pids come from the calls files, so only processes this run
 * started are looked at; a straggler is killed (if its command line still names fake-tirion) and fails the file.
 */
export function expectNoFakeTirionLeftBehind(): void {
  // Omega allows one live supervisor per id in a process, and every rig uses the same night.
  afterEach(() => {
    for (const adapter of adapters.splice(0)) {
      adapter.dispose();
    }
  });
  afterAll(() => {
    const alive = [...seenPids].filter(isAlive);
    for (const pid of alive) {
      killIfOurs(pid, "fake-tirion.mjs");
    }
    expect(alive.map((pid) => `${String(pid)}: ${commandOf(pid) ?? "?"}`)).toEqual([]);
  });
}

/** Records the pids of fake-tirion calls so the leak check above can find them. */
export function trackedCalls(path: string): FakeCall[] {
  const calls = readCalls(path);
  for (const call of calls) {
    seenPids.add(call.pid);
  }
  return calls;
}

/** A clock that only moves when the adapter sleeps; `sleeps` lists the waits it was asked for. */
export class VirtualClock implements AdapterClock {
  readonly sleeps: number[] = [];
  time = Date.parse("2026-12-18T22:00:00Z");
  now(): number {
    return this.time;
  }
  sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    this.time += ms;
    return Promise.resolve();
  }
}

export interface AdapterRig {
  readonly dir: string;
  readonly stateDir: string;
  readonly worktree: string;
  readonly calls: string;
  readonly clock: VirtualClock;
  readonly adapter: OmegaTirionAdapter;
  readonly waits: { delayMs: number; attempt: number }[];
  request(overrides?: Partial<TirionRequest>): TirionRequest;
  readCalls(): FakeCall[];
}

export interface RigOptions {
  readonly processEnv?: NodeJS.ProcessEnv;
  readonly budgetMinutes?: number;
  readonly backstopMs?: number;
  readonly clock?: VirtualClock;
  readonly adapter?: Partial<OmegaTirionOptions>;
}

/** The temp-dir function must come from a `useTempDirs()` call in the test file. */
export function makeRig(tempDir: ReturnType<typeof useTempDirs>, behaviours: readonly unknown[], options: RigOptions = {}): AdapterRig {
  const dir = realpathSync(tempDir());
  const stateDir = join(dir, "state");
  const worktree = join(dir, "worktree");
  mkdirSync(worktree);
  const calls = join(dir, "calls.jsonl");
  const script = writeScript(dir, behaviours);
  const base = configSchema.parse({
    target: { repoPath: "/unused", github: { owner: "o", repo: "r" } },
    outage: { budgetMinutes: options.budgetMinutes ?? 20 },
  });
  const clock = options.clock ?? new VirtualClock();
  const waits: { delayMs: number; attempt: number }[] = [];
  const adapter = new OmegaTirionAdapter({
    nightId: NIGHT,
    stateDir,
    config: { ...base, tirion: { ...base.tirion, command: FAKE_TIRION, home: join(dir, "tirion-home") } },
    processEnv: options.processEnv ?? {},
    remainingUsd: () => 5,
    extraEnv: { FAKE_TIRION_SCRIPT: script, FAKE_TIRION_CALLS: calls },
    clock,
    backstopMs: options.backstopMs ?? 20_000,
    onWaiting: (info) => waits.push({ delayMs: info.delayMs, attempt: info.attempt }),
    ...options.adapter,
  });
  adapters.push(adapter);
  return {
    dir,
    stateDir,
    worktree,
    calls,
    clock,
    adapter,
    waits,
    request: (overrides = {}) => ({
      role: "fixer",
      bugKey: "gh-7",
      attempt: 1,
      worktree,
      prompt: "fix the cart\n",
      timeoutMs: 60_000,
      ...overrides,
    }),
    readCalls: () => trackedCalls(calls),
  };
}
