import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProviderAuthError } from "../../src/agents/provider.js";
import type { NightPorts } from "../../src/night/ports.js";
import { GitError } from "../../src/ports/git.js";
import { SonarSetupError, SonarUnavailableError } from "../../src/ports/sonar.js";
import type { TestRun } from "../../src/ports/testbox.js";
import { TestBoxError } from "../../src/ports/testbox.js";
import { TirionFailedError } from "../../src/roles/tirion-call.js";
import { mainIn, nightIn } from "../helpers/pbm-inprocess.js";
import { agentFixture, cartBacklog, createPbmWorld, tirionFixture } from "../helpers/pbm-world.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";
import { useTempDirs } from "../helpers/tmp.js";

// The night driver, in this process (the same code the CLI runs, so that it is measured), with one port made to fail where a
// test needs it to. The child-process tests of test/e2e run the built CLI on the same worlds.
useRealProcessTimeout();
const tempDir = useTempDirs();
const NIGHT_TIMEOUT_MS = 120_000;

/** Fails the first `times` Tirion calls with `error`, then lets them through. */
function tirionFailing(times: number, error: () => Error): (ports: NightPorts) => NightPorts {
  return (ports) => {
    let calls = 0;
    return { ...ports, tirion: { run: (req, signal) => (++calls <= times ? Promise.reject(error()) : ports.tirion.run(req, signal)) } };
  };
}

describe("main, in this process", () => {
  it("runs a night, prints where the report is, and then says the night is finished", async () => {
    const world = createPbmWorld(tempDir());
    const first = await mainIn(world, ["run", "--config", world.configPath, "--fake"]);
    expect(first.code).toBe(0);
    expect(first.out[0]).toMatch(/^night \S+ \(FAKE RUN: .*\): phase done$/);
    expect(first.out.join("\n")).toContain("1 bug(s): 1 proven and published");
    expect(first.err).toEqual([]);
    const again = await mainIn(world, ["run", "--config", world.configPath, "--fake"]);
    expect(again.code).toBe(0);
    expect(again.out.at(-1)).toContain("this night is finished");
    const status = await mainIn(world, ["status", "--config", world.configPath]);
    expect(status.out.join("\n")).toMatch(/gh-1 {2}published PR #1/);
    const refused = await mainIn(world, ["run", "--config", world.configPath]);
    expect(refused.code).toBe(1);
    // A real run is now built: it names what is missing, one line each, and starts nothing.
    expect(refused.err[0]).toContain("a real run cannot start");
    expect(refused.err.slice(1).every((line) => line.startsWith("  - "))).toBe(true);
    expect((await mainIn(world, ["nonsense"])).code).toBe(1);
  }, NIGHT_TIMEOUT_MS);

  it("refuses to go on with a night that was started as another kind of run", async () => {
    const world = createPbmWorld(tempDir(), { agents: { "triage-agent": [{ status: 401 }] } });
    expect((await mainIn(world, ["run", "--config", world.configPath, "--fake"])).code).toBe(5);
    const file = join(world.stateDir, "nights", world.nightId(), "ledger.json");
    writeFileSync(file, readFileSync(file, "utf8").replace('"mode": "fake"', '"mode": "real"'));
    world.setAgents({});
    const result = await mainIn(world, ["run", "--config", world.configPath, "--fake"]);
    expect(result.code).toBe(4);
    expect(result.err[0]).toContain("was started as a real run and this is a fake run");
  }, NIGHT_TIMEOUT_MS);
});

describe("a draft pull request from an earlier night", () => {
  const seed = (world: ReturnType<typeof createPbmWorld>, body: string): void => {
    mkdirSync(join(world.stateDir, "fake"), { recursive: true });
    const pr = { number: 1, url: "https://github.invalid/fake/pull/1", branch: "pbm/gh-1", base: "main", title: "t", body, labels: ["proof-by-morning"], headSha: "abc", draft: true, open: true };
    writeFileSync(join(world.stateDir, "fake", "github.json"), JSON.stringify({ prs: [pr] }));
  };

  it("leaves the bug out of the night, and the log and the report say so with the link", async () => {
    const world = createPbmWorld(tempDir());
    seed(world, "<!-- pbm:key=gh-1 night=2026-12-17 -->\n\nbody");
    expect((await mainIn(world, ["run", "--config", world.configPath, "--fake"])).code).toBe(0);
    expect(world.ledger().backlog).toHaveLength(0);
    const finished = world.events().find((event) => event.type === "triage.finished");
    expect(finished?.data["leftOut"]).toEqual([{ key: "gh-1", url: "https://github.invalid/fake/pull/1" }]);
    expect(world.report()).toContain("1 bug(s) left out: a draft pull request from an earlier night is still open");
    expect(world.prs()).toHaveLength(1);
  }, NIGHT_TIMEOUT_MS);

  it("keeps a bug whose branch holds a pull request without our marker, and it ends as before", async () => {
    const world = createPbmWorld(tempDir());
    seed(world, "somebody else's work");
    expect((await mainIn(world, ["run", "--config", world.configPath, "--fake"])).code).toBe(0);
    expect(world.ledger().backlog).toHaveLength(1);
    expect(world.ledger().bugs["gh-1"]?.state).toBe("publish_skipped_cap");
  }, NIGHT_TIMEOUT_MS);

  it("is not asked about in dry-run", async () => {
    const world = createPbmWorld(tempDir(), { config: { publish: { mode: "dry-run" } } });
    seed(world, "<!-- pbm:key=gh-1 night=2026-12-17 -->");
    expect((await mainIn(world, ["run", "--config", world.configPath, "--fake"])).code).toBe(0);
    expect(world.ledger().backlog).toHaveLength(1);
  }, NIGHT_TIMEOUT_MS);
});

describe("the test box's dependencies", () => {
  it("are prepared once, from a clean base worktree, before the first test run; a box without prepare is left alone", async () => {
    const world = createPbmWorld(tempDir());
    const events: string[] = [];
    const result = await nightIn(world, (ports) => ({
      ...ports,
      testbox: {
        prepare: (baseSha, worktree) => {
          events.push(`prepare ${baseSha.length > 0 ? "sha" : "?"} ${worktree.endsWith(join("worktrees", "baseline")) ? "baseline" : worktree}`);
          return Promise.resolve();
        },
        run: (worktree, opts) => {
          events.push("run");
          return ports.testbox.run(worktree, opts);
        },
      },
    }));
    expect(result.exitCode).toBe(0);
    expect(events.filter((event) => event.startsWith("prepare"))).toEqual(["prepare sha baseline"]);
    expect(events[0]).toBe("prepare sha baseline");
    expect(events).toContain("run");
  }, NIGHT_TIMEOUT_MS);

  it("a prepare that fails with TestBoxError stops the night as an infrastructure failure", async () => {
    const world = createPbmWorld(tempDir());
    const result = await nightIn(world, (ports) => ({ ...ports, testbox: { prepare: () => Promise.reject(new TestBoxError("no lock file")), run: ports.testbox.run.bind(ports.testbox) } }));
    expect(result.exitCode).toBe(5);
    expect(result.error).toContain("no lock file");
  }, NIGHT_TIMEOUT_MS);
});

describe("failures of a bug's steps", () => {
  it("are counted in the ledger: the count survives a restart, and the third failure in a row ends the bug", async () => {
    const world = createPbmWorld(tempDir());
    // Two failures, then a refused key: the night stops, with the count of the two saved.
    let calls = 0;
    const first = await nightIn(world, (ports) => ({
      ...ports,
      tirion: {
        run: () => {
          calls += 1;
          return Promise.reject(calls <= 2 ? new TirionFailedError("reproducer", "exit 1") : new ProviderAuthError(401));
        },
      },
    }));
    expect(first.exitCode).toBe(5);
    expect(world.ledger().bugs["gh-1"]?.failures).toMatchObject({ step: "reproduce", count: 2 });

    // The same night, in a new run: one more failure at the same step is the third in a row.
    const second = await nightIn(world, tirionFailing(1, () => new TirionFailedError("reproducer", "exit 1")));
    expect(second.exitCode).toBe(0);
    const entry = world.ledger().bugs["gh-1"];
    expect(entry?.state).toBe("errored");
    expect(entry?.reason).toMatch(/^infrastructure failure at reproduce, 3 in a row/);
    expect(world.types()).toContain("night.resumed");
  }, NIGHT_TIMEOUT_MS);

  it("that are not about the infrastructure end the bug after the second one in a row", async () => {
    const world = createPbmWorld(tempDir(), { backlog: cartBacklog(2), tirion: [...tirionFixture("repro-then-fix.json")], agents: { "skeptic-reviewer": [...(agentFixture("default.json")["skeptic-reviewer"] ?? [])] } });
    const result = await nightIn(world, tirionFailing(2, () => new Error("something nobody expected")));
    expect(result.exitCode).toBe(0);
    const ledger = world.ledger();
    expect(ledger.bugs["gh-1"]?.state).toBe("errored");
    expect(ledger.bugs["gh-1"]?.reason).toMatch(/^failure at reproduce, 2 in a row: Error: something nobody expected/);
    expect(ledger.bugs["gh-2"]?.state).toBe("published");
  }, NIGHT_TIMEOUT_MS);

  it("with a full disk stop the night at once, and the report says so", async () => {
    const world = createPbmWorld(tempDir());
    const result = await nightIn(world, tirionFailing(1, () => Object.assign(new Error("write failed"), { code: "ENOSPC" })));
    expect(result.exitCode).toBe(5);
    expect(result.error).toMatch(/^pbm stopped: the disk is full: /);
    expect(world.ledger().stop?.reason).toContain("the disk is full");
    expect(world.calls()).toEqual([]);
  }, NIGHT_TIMEOUT_MS);
});

/** Fails the first `times` Sonar checks with `error`, then lets them through. `onFail` runs just before each failure. */
function sonarFailing(times: number, error: () => Error, onFail: () => void = () => undefined): (ports: NightPorts) => NightPorts {
  return (ports) => {
    let calls = 0;
    return {
      ...ports,
      sonar: {
        listOpenIssues: (q) => ports.sonar.listOpenIssues(q),
        checkChange: (worktree, files) => {
          if (++calls <= times) {
            onFail();
            return Promise.reject(error());
          }
          return ports.sonar.checkChange(worktree, files);
        },
      },
    };
  };
}

describe("retries of counted infrastructure failures wait between them", () => {
  const unavailable = (): Error => new SonarUnavailableError("HTTP 503");
  const pausedMs = (world: ReturnType<typeof createPbmWorld>): number[] => world.events().filter((e) => e.type === "night.unpaused").map((e) => (e.data as { pausedMs: number }).pausedMs);

  it("a service that blinks twice with a healthy check costs a minute and five, and the good bug is published", async () => {
    const world = createPbmWorld(tempDir());
    expect((await nightIn(world, sonarFailing(2, unavailable))).exitCode).toBe(0);
    expect(world.ledger().bugs["gh-1"]?.state).toBe("published");
    const waited = pausedMs(world);
    expect(waited).toHaveLength(2);
    expect(waited[0]).toBeGreaterThanOrEqual(60_000);
    expect(waited[0]).toBeLessThan(120_000);
    expect(waited[1]).toBeGreaterThanOrEqual(5 * 60_000);
    expect(world.events().filter((e) => e.type === "night.paused")).toHaveLength(2);
  }, NIGHT_TIMEOUT_MS);

  it("the third failure in a row still ends the bug, after the two waits", async () => {
    const world = createPbmWorld(tempDir());
    expect((await nightIn(world, sonarFailing(3, unavailable))).exitCode).toBe(0);
    expect(world.ledger().bugs["gh-1"]?.state).toBe("errored");
    expect(pausedMs(world)).toHaveLength(2);
  }, NIGHT_TIMEOUT_MS);

  it("a wait is cut at the deadline, and the bug keeps its state", async () => {
    const world = createPbmWorld(tempDir(), { config: { outage: { pauseMinutes: 719 } }, backlog: cartBacklog(2) });
    expect((await nightIn(world, sonarFailing(99, unavailable))).exitCode).toBe(0);
    const ledger = world.ledger();
    expect(ledger.phase).toBe("done");
    expect(ledger.bugs["gh-1"]?.state).toBe("checking");
    expect(ledger.bugs["gh-2"]?.state).toBe("skipped_cap");
    for (const ms of pausedMs(world)) {
      expect(ms).toBeLessThanOrEqual(12 * 3_600_000 + 60_000);
    }
  }, NIGHT_TIMEOUT_MS);

  it("the abort signal stops the run: exit 130, night.interrupted, the pause (if any) is logged as ended, and nothing is counted against the bug", async () => {
    const world = createPbmWorld(tempDir());
    const controller = new AbortController();
    const result = await nightIn(world, sonarFailing(99, unavailable, () => controller.abort(new Error("stop"))), { signal: controller.signal });
    expect(result.exitCode).toBe(130);
    const types = world.types();
    expect(types.filter((t) => t === "night.paused").length).toBe(types.filter((t) => t === "night.unpaused").length);
    expect(types.filter((t) => t === "night.interrupted")).toHaveLength(1);
    expect(world.ledger().bugs["gh-1"]?.state).not.toBe("errored");
    expect(world.ledger().bugs["gh-1"]?.failures).toBeUndefined();
  }, NIGHT_TIMEOUT_MS);

  it("in the triage stage too", async () => {
    const world = createPbmWorld(tempDir());
    let asked = 0;
    const result = await nightIn(world, (ports) => ({
      ...ports,
      github: { ...ports.github, listOpenPrs: (q) => ports.github.listOpenPrs(q), listOpenIssues: (q) => (++asked <= 2 ? Promise.reject(new GitError(["ls-remote"], 128, "fatal: blink")) : ports.github.listOpenIssues(q)) },
    }));
    expect(result.exitCode).toBe(0);
    expect(asked).toBe(3);
    expect(pausedMs(world)).toHaveLength(2);
  }, NIGHT_TIMEOUT_MS);
});

describe("a dropped connection at publish", () => {
  const dropped = (): Error => new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" }) });
  const publishFailing = (times: number) => (ports: NightPorts): NightPorts => {
    let calls = 0;
    // Explicit delegation: the fake GitHub is a class, and a spread of it would lose its methods.
    return {
      ...ports,
      github: {
        listOpenIssues: (q) => ports.github.listOpenIssues(q),
        findOpenPrByHead: (branch) => ports.github.findOpenPrByHead(branch),
        listOpenPrs: (q) => ports.github.listOpenPrs(q),
        openDraftPr: (p) => (++calls <= times ? Promise.reject(dropped()) : ports.github.openDraftPr(p)),
      },
    };
  };

  it("is infrastructure: two drops are waited out and the bug is published", async () => {
    const world = createPbmWorld(tempDir());
    const run = await nightIn(world, publishFailing(2));
    expect(run.error).toBeUndefined();
    expect(run.exitCode).toBe(0);
    expect(world.ledger().bugs["gh-1"]?.state).toBe("published");
    expect(world.ledger().bugs["gh-1"]?.failures?.count).toBe(2);
  }, NIGHT_TIMEOUT_MS);

  it("three drops do not throw a proven fix away: it is kept as proven, with its patches, in the ledger and the report", async () => {
    const world = createPbmWorld(tempDir());
    expect((await nightIn(world, publishFailing(3))).exitCode).toBe(0);
    const entry = world.ledger().bugs["gh-1"];
    expect(entry?.state).toBe("publish_skipped_cap");
    expect(entry?.reason).toMatch(/^proven fix, not published; patches in .*bugs.gh-1; infrastructure failure at publish, 3 in a row/);
    const report = world.report();
    expect(report).toContain("## Proven fixes that were not published");
    expect(report).toContain("proven fix, not published");
    expect(report).toContain(join("nights", world.nightId(), "bugs", "gh-1"));
    expect(world.prs()).toEqual([]);
    expect(world.events().some((e) => e.type === "bug.state" && (e.data as { to: string }).to === "errored")).toBe(false);
  }, NIGHT_TIMEOUT_MS);
});

describe("a damaged ledger", () => {
  it("is named, with what to do, and is not touched", async () => {
    const world = createPbmWorld(tempDir(), { agents: { "skeptic-reviewer": [{ status: 401 }] } });
    expect((await mainIn(world, ["run", "--config", world.configPath, "--fake"])).code).toBe(5);
    const file = join(world.stateDir, "nights", world.nightId(), "ledger.json");
    writeFileSync(file, '{ "version": 1, "phase": ');
    const before = readFileSync(file, "utf8");
    for (const args of [["run", "--config", world.configPath, "--fake"], ["status", "--config", world.configPath]]) {
      const result = await mainIn(world, args);
      expect(result.code).toBe(1);
      expect(result.err).toHaveLength(1);
      expect(result.err[0]).toContain(file);
      expect(result.err[0]).toMatch(/not valid \(it is not valid JSON\).*Nothing was changed.*Restore.*--new/s);
    }
    expect(readFileSync(file, "utf8")).toBe(before);
    // --new starts another night and leaves the damaged one alone.
    expect((await mainIn(world, ["run", "--config", world.configPath, "--fake", "--new"])).code).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(before);
  }, NIGHT_TIMEOUT_MS);
});

describe("the night's own caps", () => {
  it("start no new bug when the night's Tirion calls are used up", async () => {
    const world = createPbmWorld(tempDir(), { backlog: cartBacklog(2), config: { tirion: { maxCallsPerNight: 1 } } });
    const result = await nightIn(world);
    expect(result.exitCode).toBe(0);
    const ledger = world.ledger();
    expect(ledger.bugs["gh-1"]?.state).toBe("gave_up");
    expect(ledger.bugs["gh-2"]?.state).toBe("skipped_cap");
    expect(ledger.bugs["gh-2"]?.reason).toMatch(/1 of 1 Tirion calls/);
    expect(world.events().filter((event) => event.type === "cap.hit").some((event) => (event.data as { cap?: string }).cap === "night")).toBe(true);
    expect(world.report()).toContain("Skipped: 1.");
  }, NIGHT_TIMEOUT_MS);
});

describe("triage", () => {
  it("with no reports asks no model, writes a report and finishes", async () => {
    const world = createPbmWorld(tempDir(), { backlog: { github: [], sonar: [] } });
    const result = await nightIn(world);
    expect(result.exitCode).toBe(0);
    expect(world.ledger().backlog).toEqual([]);
    expect(world.types()).toContain("triage.fallback");
    expect(world.events().filter((event) => event.type === "agent.call" && (event.data as { agent: string }).agent === "triage-agent")).toEqual([]);
    expect(world.report()).toContain("Bugs looked at: 0.");
    expect(world.calls()).toEqual([]);
  }, NIGHT_TIMEOUT_MS);

  it("that keeps failing for an infrastructure reason with a healthy service stops the night after the third time", async () => {
    const world = createPbmWorld(tempDir());
    let asked = 0;
    const result = await nightIn(world, (ports) => ({
      ...ports,
      github: {
        ...ports.github,
        listOpenIssues: () => {
          asked += 1;
          return Promise.reject(new GitError(["ls-remote"], 128, "fatal: broken"));
        },
      },
    }));
    expect(result.exitCode).toBe(5);
    expect(asked).toBe(3);
    expect(result.error).toMatch(/^pbm stopped: triage failed 3 times in a row: GitError/);
  }, NIGHT_TIMEOUT_MS);

  it("that fails while the service is down waits, and stops the night at the deadline", async () => {
    const world = createPbmWorld(tempDir(), { health: Array.from({ length: 5000 }, () => false) });
    const result = await nightIn(world, (ports) => ({ ...ports, github: { ...ports.github, listOpenIssues: () => Promise.reject(new GitError(["ls-remote"], 128, "fatal: broken")) } }));
    expect(result.exitCode).toBe(5);
    expect(result.error).toContain("the night deadline passed while triage was waiting for an outage to end");
    expect(world.types().filter((type) => type === "night.paused")).toHaveLength(1);
  }, NIGHT_TIMEOUT_MS);
});

describe("the baseline run (P0)", () => {
  it("that cannot be made because the test box is broken stops the night after the third time, with no bug touched", async () => {
    const world = createPbmWorld(tempDir());
    let asked = 0;
    const result = await nightIn(world, (ports) => ({
      ...ports,
      testbox: {
        run: () => {
          asked += 1;
          return Promise.reject(new TestBoxError("the folders cannot be made"));
        },
      },
    }));
    expect(result.exitCode).toBe(5);
    expect(asked).toBe(3);
    expect(result.error).toMatch(/^pbm stopped: baseline run failed 3 times in a row: TestBoxError/);
    expect(world.ledger().bugs["gh-1"]?.state).toBe("queued");
    expect(world.calls()).toEqual([]);
  }, NIGHT_TIMEOUT_MS);

  const RED: [string, TestRun, RegExp][] = [
    [
      "failed tests: the count and the first three names",
      { ok: false, timedOut: false, files: [], tests: ["a", "b", "c", "d"].map((name) => ({ file: "t.ts", name, status: "failed" as const })) },
      /4 test\(s\) failed, the first 3: a, b, c$/u,
    ],
    ["a file that did not load", { ok: false, timedOut: false, files: [{ file: "src/x.spec.ts", loadError: "Cannot find module" }], tests: [] }, /a test file did not load: src\/x\.spec\.ts: Cannot find module$/u],
    [
      "a code the report does not explain, with the end of the output",
      { ok: false, timedOut: false, files: [], tests: [], exitCode: 1, problem: "the test command exited 1 but the report says it passed", output: "first\nEROFS: read-only\n" },
      /ended with code 1 although the report shows no failure; the end of what it printed: first \| EROFS: read-only$/u,
    ],
    ["a report that could not be read", { ok: false, timedOut: false, files: [], tests: [], problem: "report is not valid JSON" }, /the report could not be used: report is not valid JSON$/u],
  ];
  it.each(RED)("a red baseline says which it was: %s", async (_name, run, line) => {
    const world = createPbmWorld(tempDir());
    const result = await nightIn(world, (ports) => ({ ...ports, testbox: { run: () => Promise.resolve(run) } }));
    expect(result.exitCode).toBe(5);
    expect(result.error).toMatch(line);
    expect(result.error).not.toContain("\n");
  }, NIGHT_TIMEOUT_MS);

  it("is made once and kept: a restart does not run the suite again", async () => {
    const world = createPbmWorld(tempDir(), { agents: { "skeptic-reviewer": [{ status: 401 }] } });
    expect((await nightIn(world)).exitCode).toBe(5);
    world.setAgents({});
    let runs = 0;
    const result = await nightIn(world, (ports) => ({ ...ports, testbox: { run: (worktree, opts) => (runs++, ports.testbox.run(worktree, opts)) } }));
    expect(result.exitCode).toBe(0);
    expect(world.ledger().bugs["gh-1"]?.state).toBe("published");
    // The proof of the accepted attempt is a memo already; nothing but the memo's own checks is run again.
    expect(runs).toBe(0);
  }, NIGHT_TIMEOUT_MS);
});

/** Gives the Sonar port a `prepare` that records what it was asked, and fails with `error` when given one. */
function sonarPreparing(asked: { worktree: string; baseSha: string }[], error?: () => Error): (ports: NightPorts) => NightPorts {
  return (ports) => ({
    ...ports,
    sonar: {
      listOpenIssues: (q) => ports.sonar.listOpenIssues(q),
      checkChange: (worktree, files) => ports.sonar.checkChange(worktree, files),
      prepare: (worktree, baseSha) => {
        asked.push({ worktree, baseSha });
        return error === undefined ? Promise.resolve({ issues: 4 }) : Promise.reject(error());
      },
    },
  });
}

describe("the SonarQube baseline", () => {
  it("is asked once per night, after the baseline run, and logged; a restart asks again", async () => {
    const world = createPbmWorld(tempDir(), { agents: { "skeptic-reviewer": [{ status: 401 }] } });
    const asked: { worktree: string; baseSha: string }[] = [];
    expect((await nightIn(world, sonarPreparing(asked))).exitCode).toBe(5);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.worktree.endsWith(join("worktrees", "baseline"))).toBe(true);
    expect(asked[0]?.baseSha).toBe(world.ledger().baseSha);
    world.setAgents({});
    expect((await nightIn(world, sonarPreparing(asked))).exitCode).toBe(0);
    expect(asked).toHaveLength(2);
    const logged = world.events().filter((e) => e.type === "sonar.baseline");
    expect(logged).toHaveLength(2);
    expect(logged[0]?.data).toMatchObject({ issues: 4 });
    expect(typeof (logged[0]?.data as { seconds: unknown }).seconds).toBe("number");
  }, NIGHT_TIMEOUT_MS);

  it("stops the night with the line of the error when the project is missing or the token refused", async () => {
    const world = createPbmWorld(tempDir());
    const line = 'SonarQube has no scratch project "proj-pbm-scratch" that the token can see: create a project with exactly that key';
    const result = await nightIn(world, sonarPreparing([], () => new SonarSetupError(line)));
    expect(result.exitCode).toBe(5);
    expect(result.error).toContain(line);
    expect(world.ledger().stop?.reason).toContain("proj-pbm-scratch");
    expect(world.calls()).toEqual([]);
  }, NIGHT_TIMEOUT_MS);

  it("waits out an outage of SonarQube like any other step", async () => {
    const world = createPbmWorld(tempDir());
    let failed = 0;
    const result = await nightIn(world, (ports) => {
      const inner = sonarPreparing([])(ports);
      return { ...inner, sonar: { ...inner.sonar, prepare: (w, s) => (failed++ < 1 ? Promise.reject(new SonarUnavailableError("HTTP 503")) : (inner.sonar.prepare?.(w, s) ?? Promise.resolve({ issues: 0 }))) } };
    });
    expect(result.exitCode).toBe(0);
    expect(failed).toBe(2);
  }, NIGHT_TIMEOUT_MS);
});

describe("the report", () => {
  it("is written from the template, and the night still finishes, when the model cannot be reached for the summary", async () => {
    const world = createPbmWorld(tempDir(), { agents: { "reporter-agent": Array.from({ length: 200 }, () => ({ status: 503 })) } });
    const result = await nightIn(world);
    expect(result.exitCode).toBe(0);
    expect(world.ledger().phase).toBe("done");
    expect(world.ledger().bugs["gh-1"]?.state).toBe("published");
    expect(world.report()).toContain("No note from the Reporter agent was available");
    expect(world.types()).toContain("provider.waiting");
  }, NIGHT_TIMEOUT_MS);

  it("with a key that the API refuses stops the night, and the report is still written, without the model", async () => {
    const world = createPbmWorld(tempDir(), { agents: { "reporter-agent": [{ status: 401 }] } });
    const result = await nightIn(world);
    expect(result.exitCode).toBe(5);
    expect(world.ledger().phase).toBe("report");
    expect(world.ledger().bugs["gh-1"]?.state).toBe("published");
    expect(world.report()).toContain("**The night was stopped:**");
    // The key is fixed: the same night finishes, and the report is written again.
    world.setAgents({});
    expect((await nightIn(world)).exitCode).toBe(0);
    expect(world.ledger().phase).toBe("done");
    expect(world.report()).not.toContain("**The night was stopped:**");
  }, NIGHT_TIMEOUT_MS);
});
