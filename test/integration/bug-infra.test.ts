import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelRequest } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { attemptOfInput } from "../../src/agents/input.js";
import { inputTextOf } from "../../src/agents/provider.js";
import { GitError } from "../../src/ports/git.js";
import type { GitPort } from "../../src/ports/git.js";
import type { SonarPort } from "../../src/ports/sonar.js";
import { TestBoxError } from "../../src/ports/testbox.js";
import type { TestBoxPort, TestRun } from "../../src/ports/testbox.js";
import { answer, reviewJson } from "../helpers/agent-provider.js";
import { FAKE_SCRIPTS } from "../helpers/fake-tirion.js";
import { useWorlds } from "../helpers/bug-harness.js";
import { KEY, terminalState } from "../helpers/bug-world.js";
import type { World, WorldOptions } from "../helpers/bug-world.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";

useRealProcessTimeout();
const harness = useWorlds();
const script = (): unknown[] => JSON.parse(readFileSync(join(FAKE_SCRIPTS, "repro-then-fix.json"), "utf8")) as unknown[];
const approve = (request: ModelRequest) => answer(reviewJson(attemptOfInput(inputTextOf(request)) ?? 0));

/**
 * SPEC 9.3: a tool that is broken is not a verdict about the bug. For each fault below the step fails once, writes no memo
 * and no terminal state, counts no new attempt and pays for no new Tirion call; the failed checkpoint is kept; and a resume
 * after the tool has recovered ends in `published` with the two Tirion calls an undisturbed run makes.
 */
async function expectResumable(make: (down: () => boolean) => WorldOptions, settleDown: () => void, phase: "reproduce" | "skeptic"): Promise<void> {
  let down = true;
  const w: World = await harness.make(script(), { review: [approve], ...make(() => down) });
  const failed = await w.run();
  expect(failed.output.status).toBe("failed");
  expect(existsSync(w.checkpointFile)).toBe(true);
  const ledger = await w.readLedger();
  const entry = ledger.bugs[KEY];
  expect(entry?.state).toBe(phase === "reproduce" ? "reproducing" : "checking");
  expect(entry?.attempts).toBe(phase === "reproduce" ? 0 : 1);
  expect(entry?.vetoes).toBe(0);
  expect(existsSync(join(w.bugDir, phase === "reproduce" ? "reproduce.json" : "check-a1.json"))).toBe(false);
  expect(existsSync(join(w.bugDir, "skeptic-a1.json"))).toBe(false);
  const paid = w.tirionCalls().length;
  expect(paid).toBe(phase === "reproduce" ? 1 : 2);
  // The workflow was not retried inside the step: one failed step, one call to the broken tool's caller.
  expect(failed.output.steps.filter((s) => s.status === "failed")).toHaveLength(1);

  down = false;
  settleDown();
  const done = await w.run();
  expect(done.resumed).toBe(true);
  expect(terminalState(done.output)).toBe("published");
  expect(w.tirionCalls()).toHaveLength(2);
  expect(w.github.prs()).toHaveLength(1);
  const after = await w.readLedger();
  expect(after.bugs[KEY]?.attempts).toBe(1);
  expect(after.counters.tirionCalls).toBe(2);
  expect(after.counters.prsOpened).toBe(1);
}

describe("an infrastructure failure fails the step and is resumed later; it is never a verdict about the bug", () => {
  const boxDown = (from: number) => (down: () => boolean): WorldOptions => ({
    wrapBox: (box: TestBoxPort): TestBoxPort => {
      let calls = 0;
      return {
        run: (worktree, opts) => {
          calls += 1;
          return down() && calls >= from ? Promise.reject(new TestBoxError("Cannot connect to the Docker daemon")) : box.run(worktree, opts);
        },
      };
    },
  });

  it("the test box cannot run while the reproduction is judged: not `not_reproduced`", async () => {
    await expectResumable(boxDown(1), () => undefined, "reproduce");
  });

  it("the test box cannot run in the skeptic step: no attempt is rejected, no Tirion call is paid again", async () => {
    await expectResumable(boxDown(2), () => undefined, "skeptic");
  });

  it("SonarQube answers 503 in the skeptic step: not a failed P5", async () => {
    await expectResumable(
      (down) => ({
        wrapSonar: (sonar: SonarPort): SonarPort => ({
          listOpenIssues: (q) => sonar.listOpenIssues(q),
          checkChange: (worktree, files) => (down() ? Promise.reject(new Error("HTTP 503")) : sonar.checkChange(worktree, files)),
        }),
      }),
      () => undefined,
      "skeptic",
    );
  });

  it("git cannot write (no space left) while the reproduction is judged: not `not_reproduced`", async () => {
    await expectResumable(
      (down) => ({
        wrapGit: (git: GitPort): GitPort =>
          new Proxy(git, {
            get(target, prop, receiver) {
              const value = Reflect.get(target, prop, receiver) as unknown;
              if (typeof value !== "function") {
                return value;
              }
              return (...args: unknown[]) =>
                prop === "applyPatch" && down()
                  ? Promise.reject(new GitError(["apply"], 1, "error: unable to write file src/x.ts mode 100644: No space left on device"))
                  : (value as (...a: unknown[]) => unknown).apply(target, args);
            },
          }),
      }),
      () => undefined,
      "reproduce",
    );
  });

  it("a baseline that is red or unusable is not the attempt's fault: the step fails and is resumed", async () => {
    let red = true;
    const w = await harness.make(script(), {
      review: [approve],
      baselineOf: (real: TestRun): TestRun => (red ? { ...real, ok: false, problem: "the baseline run is gone" } : real),
    });
    const failed = await w.run();
    expect(failed.output.status).toBe("failed");
    expect(JSON.stringify(failed.output.steps)).toContain("baseline is not usable");
    expect((await w.readLedger()).bugs[KEY]?.state).toBe("reproducing");
    expect(existsSync(join(w.bugDir, "reproduce.json"))).toBe(false);
    red = false;
    expect(terminalState((await w.run()).output)).toBe("published");
    expect(w.tirionCalls()).toHaveLength(2);
  });

  it("the baseline going bad only when the skeptic step starts also fails the step", async () => {
    let broken = true;
    let reproduced = (): boolean => false;
    const w = await harness.make(script(), {
      review: [approve],
      // Good while the reproduction is judged; bad from the moment its memo is on disk, so the skeptic step meets it.
      baselineOf: (real: TestRun): TestRun => (broken && reproduced() ? { ...real, ok: false, timedOut: true } : real),
    });
    reproduced = () => existsSync(join(w.bugDir, "reproduce.json"));
    const failed = await w.run();
    expect(failed.output.status).toBe("failed");
    expect(existsSync(join(w.bugDir, "check-a1.json"))).toBe(false);
    broken = false;
    expect(terminalState((await w.run()).output)).toBe("published");
    expect(w.tirionCalls()).toHaveLength(2);
  });
});
