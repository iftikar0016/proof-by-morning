import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FAKE_SCRIPTS, readCalls } from "../helpers/fake-tirion.js";
import { startChild } from "../helpers/child.js";
import { useWorlds } from "../helpers/bug-harness.js";
import { KEY } from "../helpers/bug-world.js";
import type { World } from "../helpers/bug-world.js";
import { isAlive, waitDead, waitFor } from "../helpers/procs.js";
import { git } from "../helpers/temp-repo.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";

useRealProcessTimeout();
const harness = useWorlds();
const script = (name: string): unknown[] => JSON.parse(readFileSync(join(FAKE_SCRIPTS, name), "utf8")) as unknown[];

/** A child process on the world; resolves with what it printed when it exits by itself or is killed. */
async function child(world: World, mode: string) {
  const c = await startChild("./bug-child.ts", [world.root, mode]);
  let out = "";
  c.proc.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString()));
  return {
    kill: () => c.kill(),
    finished: async () => {
      if (c.proc.exitCode === null && c.proc.signalCode === null) {
        await once(c.proc, "exit");
      }
      return out;
    },
  };
}

/** The bug ends in the state an undisturbed run ends in: published, once, attempt 1, no veto. */
async function expectSameAsUndisturbed(w: World): Promise<void> {
  const ledger = await w.readLedger();
  const entry = ledger.bugs[KEY];
  expect(entry?.state).toBe("published");
  expect(entry?.attempts).toBe(1);
  expect(entry?.vetoes).toBe(0);
  expect(ledger.counters.prsOpened).toBe(1);
  expect(w.github.prs()).toHaveLength(1);
  expect(entry?.pr?.headSha).toBe(git(w.remote, ["rev-parse", "refs/heads/pbm/gh-1"]));
  const seqs = w.events().map((e) => e.seq);
  expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  expect(new Set(seqs).size).toBe(seqs.length);
}

describe("SIGKILL and a resume in a new process", () => {
  it("in the review: the unfinished model call is made again, a finished one is a memo hit; no second Tirion run and one PR", async () => {
    const w = await harness.make(script("repro-then-fix.json"));
    const first = await child(w, "hang-review");
    // The child said "ready" from inside the review: the checkpoint after the skeptic is on disk.
    const beforeReview = readFileSync(w.checkpointFile, "utf8");
    await first.kill();
    expect((JSON.parse(beforeReview) as { checkpoint: { completedNodeIds: string[] } }).checkpoint.completedNodeIds).toContain("skeptic");

    const second = await child(w, "run");
    expect(await second.finished()).toContain("done:published");
    const ledger = await w.readLedger();
    expect(ledger.counters.agentCalls).toBe(2);
    expect(readCalls(w.calls)).toHaveLength(2);
    await expectSameAsUndisturbed(w);

    // Resume once more from the checkpoint taken before the review: the answer is in the memo, nothing is called or paid.
    writeFileSync(w.checkpointFile, beforeReview);
    const third = await child(w, "run");
    expect(await third.finished()).toContain("done:published");
    expect((await w.readLedger()).counters.agentCalls).toBe(2);
    expect(readCalls(w.calls)).toHaveLength(2);
    await expectSameAsUndisturbed(w);
  });

  it("while Tirion is fixing: its process group dies with the parent, the fix is run again, the call is counted, one PR", async () => {
    const [repro, fix] = script("repro-then-fix.json");
    const w = await harness.make([repro, { hangMs: -1 }, fix]);
    const first = await child(w, "run");
    const calls = await waitFor(() => (readCalls(w.calls).length === 2 ? readCalls(w.calls) : undefined), 15_000, "the hanging fix call");
    await first.kill();
    const pid = calls[1]?.pid ?? 0;
    expect(await waitDead(pid, 5000)).toBe(true);
    expect(isAlive(pid)).toBe(false);

    expect(await (await child(w, "run")).finished()).toContain("done:published");
    expect(readCalls(w.calls)).toHaveLength(3);
    expect((await w.readLedger()).counters.tirionCalls).toBe(3);
    await expectSameAsUndisturbed(w);
  });

  it("while the PR is being opened: the resume finds the PR, there is still one", async () => {
    const w = await harness.make(script("repro-then-fix.json"));
    const first = await child(w, "hang-publish");
    await waitFor(() => (w.github.prs().length === 1 ? true : undefined), 20_000, "the PR");
    await first.kill();
    expect((await w.readLedger()).counters.prsOpened).toBe(0);
    expect(await (await child(w, "run")).finished()).toContain("done:published");
    expect(readCalls(w.calls)).toHaveLength(2);
    await expectSameAsUndisturbed(w);
  });

  it("while the Skeptic runs the tests: the check is made again, nothing before it is", async () => {
    const w = await harness.make(script("repro-then-fix.json"));
    const first = await child(w, "hang-box:3");
    await waitFor(() => (readCalls(w.calls).length === 2 ? true : undefined), 15_000, "two tirion calls");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await first.kill();
    expect(await (await child(w, "run")).finished()).toContain("done:published");
    expect(readCalls(w.calls)).toHaveLength(2);
    await expectSameAsUndisturbed(w);
  });

  it.each([1, 2, 3, 4, 5, 6])("killed after checkpoint %i, between two steps: same end state, no second Tirion call", async (n) => {
    const w = await harness.make(script("repro-then-fix.json"));
    const first = await child(w, `kill-after:${n}`);
    await first.finished();
    const second = await child(w, "run");
    expect(await second.finished()).toContain("done:published");
    expect(readCalls(w.calls)).toHaveLength(2);
    await expectSameAsUndisturbed(w);
  });
});
