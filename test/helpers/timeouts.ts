import { vi } from "vitest";

/**
 * Tests that start real processes (guard, orphans, fake Tirion) take 1.5 to 3 s on a fast machine and
 * up to 5 s on a CI runner, so Vitest's default of 5 s is too tight for them. This only lifts the limit on
 * how long a whole test may run: every assertion about how fast a process must die keeps its own,
 * unchanged bound.
 */
export const REAL_PROCESS_TIMEOUT_MS = 20_000;

/** Call once at the top of a file whose tests start real processes. */
export function useRealProcessTimeout(): void {
  vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS });
}
