import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tirionSessionId } from "../../src/adapters/tirion-omega.js";
import { stepContext } from "../../src/roles/context.js";
import type { StepContext } from "../../src/roles/context.js";
import { produce } from "../../src/roles/tirion-call.js";
import type { WorkOutcome, WorkSpec } from "../../src/roles/tirion-call.js";
import type { BugKey } from "../../src/types.js";
import { createWorld, KEY, NIGHT, openWorld } from "../helpers/bug-world.js";
import type { World } from "../helpers/bug-world.js";
import { tirionFixture } from "../helpers/pbm-world.js";
import { run } from "../helpers/runs.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";
import { useTempDirs } from "../helpers/tmp.js";

// A Tirion call that ran to its end while no process was there to record it (SPEC 6.3): the next run keeps it. The call is made
// here by the adapter itself (a real fake-tirion process that ends by itself); the ledger is then as the killed process left it.
useRealProcessTimeout();
const tempDir = useTempDirs();
const worlds: World[] = [];
afterEach(() => {
  for (const world of worlds.splice(0)) {
    world.dispose();
  }
});

const DOLLARS = 2;
const [REPRODUCER] = tirionFixture("repro-then-fix.json") as [Record<string, unknown>];
const PAID = { schema_version: 1, outcome: { status: "completed" }, exit_code: 0, exit_classification: "success", usage: { session: { estimated_usd_micros: DOLLARS * 1_000_000 } } };

async function world(behaviours: readonly unknown[]): Promise<World> {
  const root = join(tempDir(), "world");
  mkdirSync(root, { recursive: true });
  await createWorld(root, behaviours, run([["a.test.ts", "works", "passed"]]));
  const opened = await openWorld(root);
  worlds.push(opened);
  mkdirSync(opened.bugDir, { recursive: true });
  return opened;
}

function ctxOf(w: World): StepContext {
  return stepContext(w.deps, { nightId: NIGHT, bugKey: KEY });
}

function specOf(ctx: StepContext, w: World): WorkSpec {
  const worktree = ctx.layout.worktree("repro");
  return {
    role: "reproducer",
    attempt: 0,
    worktree,
    patchFile: ctx.layout.testPatch,
    prepare: () => ctx.git.freshWorktree(worktree, w.base),
    prompt: () => "write a test",
    doneFile: ctx.layout.memo("tirion-reproducer"),
    doneInputs: { v: 1, role: "reproducer" },
  };
}

/** What the first process wrote to the ledger before it started the call. */
async function countCall(ctx: StepContext): Promise<void> {
  await ctx.ledger.update((ledger) => ({
    ...ledger,
    counters: { ...ledger.counters, tirionCalls: 1 },
    bugs: { ...ledger.bugs, [KEY]: { ...(ledger.bugs["gh-1"] as NonNullable<(typeof ledger.bugs)["gh-1"]>), tirionCalls: 1, startedAt: "2026-12-18T22:00:00.000Z" } },
  }));
}

interface Who {
  readonly role?: "reproducer" | "fixer";
  readonly bugKey?: BugKey;
  readonly attempt?: number;
}

/**
 * What the first process did before it was killed: counted the call, made it (in `worktree`, a fresh one at the base), and
 * died before it wrote anything about its end. Returns what the call said.
 */
async function firstProcess(ctx: StepContext, w: World, worktree: string, who: Who = {}) {
  await countCall(ctx);
  await ctx.git.freshWorktree(worktree, w.base);
  const request = { role: who.role ?? "reproducer", bugKey: who.bugKey ?? KEY, attempt: who.attempt ?? 0 } as const;
  const result = await w.tirion.run({ ...request, worktree, prompt: "write a test", timeoutMs: 60_000, firstTry: 101 });
  expect(result.sessionId).toBe(tirionSessionId(NIGHT, request, 101));
  return result;
}

describe("produce after a kill that left a finished Tirion call", () => {
  it("keeps the call: no new call, the cost counted once, `tirion.finished` logged as recovered", async () => {
    const w = await world([{ ...REPRODUCER, result: PAID }]);
    const ctx = ctxOf(w);
    const spec = specOf(ctx, w);
    const first = await firstProcess(ctx, w, spec.worktree);
    expect(w.tirionCalls()).toHaveLength(1);

    const outcome: WorkOutcome = await produce(ctx, { ...spec, prepare: () => Promise.reject(new Error("the worktree must not be prepared again")) });

    expect(outcome).toMatchObject({ kind: "done", reused: true });
    expect(outcome.kind === "done" ? outcome.patch.files.length : 0).toBeGreaterThan(0);
    expect(w.tirionCalls()).toHaveLength(1);
    const ledger = await w.readLedger();
    expect(ledger.counters.tirionCalls).toBe(1);
    expect(ledger.counters.tirionPaid).toEqual([first.sessionId]);
    expect(ledger.counters.spendUsd.tirion).toBe(DOLLARS);
    expect(ledger.counters.spendUsd.tirionUnmeasuredCalls).toBe(0);
    const finished = w.events().filter((event) => event.type === "tirion.finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]?.data).toMatchObject({ role: "reproducer", recovered: true, costUsd: DOLLARS });
  });

  it("counts the cost once however often it is asked, also when the process was killed between the record and the cost", async () => {
    const w = await world([{ ...REPRODUCER, result: PAID }]);
    const ctx = ctxOf(w);
    const spec = specOf(ctx, w);
    await firstProcess(ctx, w, spec.worktree);
    await produce(ctx, spec);

    // Killed between the record of the finished call and its cost: the record is there, the cost is not.
    await ctx.ledger.update((ledger) => ({ ...ledger, counters: { ...ledger.counters, tirionPaid: [], spendUsd: { ...ledger.counters.spendUsd, tirion: 0 } } }));
    const again = await produce(ctx, spec);
    const third = await produce(ctx, spec);

    expect(again).toMatchObject({ kind: "done", reused: true });
    expect(third).toMatchObject({ kind: "done", reused: true });
    const ledger = await w.readLedger();
    expect(ledger.counters.spendUsd.tirion).toBe(DOLLARS);
    expect(ledger.counters.tirionPaid).toHaveLength(1);
    expect(w.tirionCalls()).toHaveLength(1);
    expect(w.events().filter((event) => event.type === "tirion.finished")).toHaveLength(1);
  });

  it("counts a call whose cost was not measured once, as unmeasured", async () => {
    const w = await world([REPRODUCER]);
    const ctx = ctxOf(w);
    const spec = specOf(ctx, w);
    await firstProcess(ctx, w, spec.worktree);
    await produce(ctx, spec);
    await produce(ctx, spec);
    const ledger = await w.readLedger();
    expect(ledger.counters.spendUsd.tirionUnmeasuredCalls).toBe(1);
    expect(ledger.counters.spendUsd.tirion).toBe(0);
  });

  it.each([
    ["of another bug", { bugKey: "gh-2" as const }],
    ["of another role", { role: "fixer" as const }],
    ["of another attempt", { attempt: 1 }],
  ])("does not keep a result %s: the call is made", async (_name, who) => {
    const w = await world([{ ...REPRODUCER, result: PAID }, { ...REPRODUCER, result: PAID }]);
    const ctx = ctxOf(w);
    const other = await firstProcess(ctx, w, ctx.layout.worktree("a1"), who);

    const outcome = await produce(ctx, specOf(ctx, w));

    expect(outcome).toMatchObject({ kind: "done", reused: false });
    expect(w.tirionCalls()).toHaveLength(2);
    const ledger = await w.readLedger();
    expect(ledger.counters.tirionPaid).not.toContain(other.sessionId);
    expect(ledger.counters.tirionCalls).toBe(2);
  });

  it("does not keep a call that failed", async () => {
    const w = await world([{ ...REPRODUCER, exit: 1 }, { ...REPRODUCER, result: PAID }]);
    const ctx = ctxOf(w);
    const spec = specOf(ctx, w);
    const failed = await firstProcess(ctx, w, spec.worktree);
    expect(failed.status).toBe("failed");

    const outcome = await produce(ctx, spec);

    expect(outcome).toMatchObject({ kind: "done", reused: false });
    expect(w.tirionCalls()).toHaveLength(2);
  });

  it("does not keep a call whose worktree holds no change", async () => {
    const w = await world([{ note: "writes nothing" }, { ...REPRODUCER, result: PAID }]);
    const ctx = ctxOf(w);
    const spec = specOf(ctx, w);
    const empty = await firstProcess(ctx, w, spec.worktree);
    expect(empty.status).toBe("ok");

    const outcome = await produce(ctx, spec);

    expect(outcome).toMatchObject({ kind: "done", reused: false });
    expect(w.tirionCalls()).toHaveLength(2);
  });

  it("does not keep the call of an earlier count: only the one the ledger counted last can be one", async () => {
    const w = await world([{ ...REPRODUCER, result: PAID }, { ...REPRODUCER, result: PAID }]);
    const ctx = ctxOf(w);
    const spec = specOf(ctx, w);
    await firstProcess(ctx, w, spec.worktree);
    // A second call was counted since: its tries start at 201, and nothing of it was written.
    await ctx.ledger.update((ledger) => ({ ...ledger, counters: { ...ledger.counters, tirionCalls: 2 } }));

    const outcome = await produce(ctx, spec);

    expect(outcome).toMatchObject({ kind: "done", reused: false });
    expect(w.tirionCalls()).toHaveLength(2);
  });

  it("makes the first call when nothing was counted", async () => {
    const w = await world([{ ...REPRODUCER, result: PAID }]);
    const ctx = ctxOf(w);
    const outcome = await produce(ctx, specOf(ctx, w));
    expect(outcome).toMatchObject({ kind: "done", reused: false });
    expect(w.tirionCalls()).toHaveLength(1);
    expect((await w.readLedger()).counters.tirionPaid).toEqual([tirionSessionId(NIGHT, { bugKey: KEY, role: "reproducer", attempt: 0 }, 101)]);
  });
});

describe("the reservation of a Tirion call", () => {
  it("is saved with the count, at the cost cap the call is given, and replaced by the measured cost", async () => {
    const w = await world([{ ...REPRODUCER, result: PAID }]);
    const ctx = ctxOf(w);
    const seen: Record<string, number>[] = [];
    const watching = {
      ...ctx,
      tirion: {
        ...ctx.tirion,
        run: async (...args: Parameters<StepContext["tirion"]["run"]>) => {
          seen.push({ ...(await w.readLedger()).counters.tirionReserved });
          return ctx.tirion.run(...args);
        },
      },
    } as StepContext;
    await produce(watching, specOf(ctx, w));
    expect(seen).toEqual([{ "101": 2 }]);
    const ledger = await w.readLedger();
    expect(ledger.counters.tirionReserved).toEqual({});
    expect(ledger.counters.spendUsd.tirion).toBe(DOLLARS);
  });

  it("settles a call adopted after a resume at its recorded cost", async () => {
    const w = await world([{ ...REPRODUCER, result: PAID }]);
    const ctx = ctxOf(w);
    const spec = specOf(ctx, w);
    await firstProcess(ctx, w, spec.worktree);
    await ctx.ledger.update((ledger) => ({ ...ledger, counters: { ...ledger.counters, tirionReserved: { "101": 2 } } }));
    await produce(ctx, spec);
    const ledger = await w.readLedger();
    expect(ledger.counters.tirionReserved).toEqual({});
    expect(ledger.counters.spendUsd.tirion).toBe(DOLLARS);
  });

  it("stays counted at its cap when the cost was not measured", async () => {
    const w = await world([REPRODUCER]);
    const ctx = ctxOf(w);
    await produce(ctx, specOf(ctx, w));
    const ledger = await w.readLedger();
    expect(ledger.counters.tirionReserved).toEqual({ "101": 2 });
    expect(ledger.counters.spendUsd.tirionUnmeasuredCalls).toBe(1);
  });

  it("keeps kills in a row under spend.maxUsdPerNight, and logs the cap once", async () => {
    const w = await world([]);
    const ctx = ctxOf(w);
    // $10 are spent already: $5 are left for the night, and every killed call keeps its cap ($2, then what is left).
    await ctx.ledger.update((ledger) => ({ ...ledger, counters: { ...ledger.counters, spendUsd: { ...ledger.counters.spendUsd, agents: 10 } } }));
    const killed = { ...ctx, tirion: { run: () => Promise.reject(new Error("killed")) } } as unknown as StepContext;
    let capped = 0;
    for (let i = 0; i < 8; i += 1) {
      try {
        const outcome = await produce(killed, specOf(ctx, w));
        capped += outcome.kind === "capped" ? 1 : 0;
      } catch {
        // the kill
      }
    }
    const ledger = await w.readLedger();
    const reserved = Object.values(ledger.counters.tirionReserved ?? {}).reduce((sum, usd) => sum + usd, 0);
    expect(reserved).toBeLessThanOrEqual(5);
    expect(reserved + 10).toBeGreaterThanOrEqual(14.99);
    expect(capped).toBeGreaterThan(0);
    const hits = w.events().filter((event) => event.type === "cap.hit");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.data).toMatchObject({ cap: "tirion", detail: expect.stringContaining("spend cap") as unknown });
  });
});
