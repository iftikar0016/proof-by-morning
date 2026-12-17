import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { guardsDir, tirionHome } from "../../src/adapters/tirion-omega.js";
import { configSchema } from "../../src/config/schema.js";
import { makeRig, expectNoFakeTirionLeftBehind, NIGHT, VirtualClock } from "../helpers/adapter-setup.js";
import { isAlive, waitDead, waitFor } from "../helpers/procs.js";
import { useTempDirs } from "../helpers/tmp.js";

const tempDir = useTempDirs();
expectNoFakeTirionLeftBehind();
afterEach(() => {
  vi.unstubAllEnvs();
});

/** What a real successful run of Tirion 0.5.0.983 writes (SPEC 3.11), with the cost it reports. */
function success(micros: number | null): object {
  return {
    schema_version: 1,
    outcome: { status: "completed" },
    exit_code: 0,
    exit_classification: "success",
    usage: { session: { estimated_usd_micros: micros } },
  };
}

describe("OmegaTirionAdapter: statuses", () => {
  it("exit 0 is ok, with the answer text, the outcome and the session id", async () => {
    const rig = makeRig(tempDir, [{ answer: "I fixed it\n" }]);
    const result = await rig.adapter.run(rig.request());
    expect(result.status).toBe("ok");
    expect(result.exitCode).toBe(0);
    expect(result.outcome).toBe("completed");
    expect(result.finalText).toEqual({ text: "I fixed it\n", untrusted: true });
    expect(result.sessionId).toBe(`pbm-${NIGHT}-gh-7-fixer-a1-t1`);
    expect(result.tries).toBe(1);
    expect(result.reason).toBeUndefined();
    expect(rig.readCalls()).toHaveLength(1);
  });

  it("runs Tirion with the argv of SPEC 5.6 in the worktree and gives it the prompt on stdin, not in argv", async () => {
    const rig = makeRig(tempDir, [{}]);
    await rig.adapter.run(rig.request({ prompt: "SECRET PROMPT TEXT" }));
    const [call] = rig.readCalls();
    expect(call?.prompt).toBe("SECRET PROMPT TEXT");
    expect(call?.argv.join("\n")).not.toContain("SECRET PROMPT TEXT");
    expect(call?.argv.slice(call.argv.indexOf("--prompt"), call.argv.indexOf("--prompt") + 2)).toEqual(["--prompt", "-"]);
    expect(call?.argv).toContain("--in-process");
    expect(call?.argv[call.argv.indexOf("--session-id") + 1]).toBe(`pbm-${NIGHT}-gh-7-fixer-a1-t1`);
    expect(call?.argv[call.argv.indexOf("--cd") + 1]).toBe(rig.worktree);
    expect(call?.argv[call.argv.indexOf("--timeout") + 1]).toBe("60");
    expect(call?.cwd).toBe(rig.worktree);
  });

  it("names the hosts Tirion's commands may reach in --allow-network", async () => {
    const rig = makeRig(tempDir, [{}], { adapter: { allowNetwork: ["registry.npmjs.org"] } });
    await rig.adapter.run(rig.request());
    expect(rig.readCalls()[0]?.argv).toContain("--allow-network=registry.npmjs.org");
  });

  it("passes no --allow-network when no host is configured", async () => {
    const rig = makeRig(tempDir, [{}]);
    await rig.adapter.run(rig.request());
    expect(rig.readCalls()[0]?.argv.some((a) => a.startsWith("--allow-network"))).toBe(false);
  });

  it("maps exit 143 to timed_out", async () => {
    const rig = makeRig(tempDir, [{ exit: 143 }]);
    const result = await rig.adapter.run(rig.request());
    expect(result.status).toBe("timed_out");
    expect(result.exitCode).toBe(143);
  });

  it("maps exit 130 to cancelled", async () => {
    const rig = makeRig(tempDir, [{ exit: 130 }]);
    expect((await rig.adapter.run(rig.request())).status).toBe("cancelled");
  });

  it("maps exit 1 to failed and carries Tirion's error string as the reason", async () => {
    const failure = {
      schema_version: 1,
      outcome: { status: "failed" },
      exit_code: 1,
      exit_classification: "failure",
      usage: { session: { estimated_usd_micros: null } },
      error: "provider request failed: 404",
    };
    const rig = makeRig(tempDir, [{ exit: 1, result: failure, stderr: "boom\n" }]);
    const result = await rig.adapter.run(rig.request());
    expect(result.status).toBe("failed");
    expect(result.exitCode).toBe(1);
    expect(result.outcome).toBe("failed");
    expect(result.reason).toBe("provider request failed: 404");
    expect(result.stderrTail).toBe("boom\n");
    expect(result.finalText.text).toBe("fake-tirion: done\n"); // fake-tirion writes the answer file regardless
  });

  it.each([2, 3, 42])("maps exit %i to failed", async (code) => {
    const rig = makeRig(tempDir, [{ exit: code }]);
    expect((await rig.adapter.run(rig.request())).status).toBe("failed");
  });

  it("keeps only the last 4 KB of stderr", async () => {
    const rig = makeRig(tempDir, [{ exit: 1, stderr: `${"a".repeat(10_000)}END` }]);
    const result = await rig.adapter.run(rig.request());
    expect(Buffer.byteLength(result.stderrTail)).toBe(4096);
    expect(result.stderrTail.endsWith("END")).toBe(true);
  });

  it("passes stderr and the reason through the redaction function", async () => {
    const rig = makeRig(tempDir, [{ exit: 1, stderr: "token=abc123\n", result: { schema_version: 1, outcome: { status: "failed" }, error: "key abc123 rejected" } }], {
      adapter: { redact: (text) => text.replaceAll("abc123", "[redacted]") },
    });
    const result = await rig.adapter.run(rig.request());
    expect(result.stderrTail).toBe("token=[redacted]\n");
    expect(result.reason).toBe("key [redacted] rejected");
  });

  it.each([
    ["an unparseable file", "this is not json"],
    ["a file that is not a result", "[1,2,3]"],
    ["a missing file", null],
  ])("exit 0 with %s is failed: unparseable tirion result", async (_name, result) => {
    const rig = makeRig(tempDir, [{ result }]);
    const outcome = await rig.adapter.run(rig.request());
    expect(outcome.status).toBe("failed");
    expect(outcome.reason).toBe("unparseable tirion result");
    expect(outcome.exitCode).toBe(0);
  });

  it("exit 0 whose result says the run failed is failed, not ok", async () => {
    const result = { schema_version: 1, outcome: { status: "failed" }, exit_classification: "failure", error: "denied" };
    const rig = makeRig(tempDir, [{ result }]);
    const outcome = await rig.adapter.run(rig.request());
    expect(outcome.status).toBe("failed");
    expect(outcome.reason).toBe("denied");
  });

  it("an answer file that is missing gives empty text, not an error", async () => {
    const rig = makeRig(tempDir, [{ answer: null }]);
    const result = await rig.adapter.run(rig.request());
    expect(result.status).toBe("ok");
    expect(result.finalText.text).toBe("");
  });

  it("writes the result and answer files under the night's folder and keeps the worktree free of them", async () => {
    const rig = makeRig(tempDir, [{}]);
    const result = await rig.adapter.run(rig.request());
    const runs = join(rig.stateDir, "nights", NIGHT, "tirion-runs");
    expect(readdirSync(runs).sort()).toEqual([`${result.sessionId}.answer.txt`, `${result.sessionId}.result.json`]);
    expect(readdirSync(rig.worktree)).toEqual([]);
  });
});

describe("OmegaTirionAdapter: cost", () => {
  it("reads usage.session.estimated_usd_micros as dollars", async () => {
    const rig = makeRig(tempDir, [{ result: success(1_500_000) }]);
    const result = await rig.adapter.run(rig.request());
    expect(result.costUsd).toBeCloseTo(1.5, 9);
    expect(result.unmeasuredTries).toBe(0);
  });

  it("a null cost is unmeasured, not zero", async () => {
    const rig = makeRig(tempDir, [{ result: success(null) }]);
    const result = await rig.adapter.run(rig.request());
    expect(result.costUsd).toBeUndefined();
    expect(result.unmeasuredTries).toBe(1);
  });

  it("adds up the cost every try reported, a try that exited 75 included", async () => {
    const retried = { ...success(500_000), exit_code: 75, outcome: { status: "failed" }, exit_classification: "failure" };
    const rig = makeRig(tempDir, [{ exit: 75, result: retried }, { exit: 75, result: success(null) }, { result: success(250_000) }]);
    const result = await rig.adapter.run(rig.request());
    expect(result.status).toBe("ok");
    expect(result.tries).toBe(3);
    expect(result.costUsd).toBeCloseTo(0.75, 9);
    expect(result.unmeasuredTries).toBe(1);
  });
});

describe("OmegaTirionAdapter: exit 75 (provider unreachable)", () => {
  it("waits 30 s then 60 s and succeeds on the third try, with a new session id each time", async () => {
    const rig = makeRig(tempDir, [{ exit: 75 }, { exit: 75 }, {}]);
    const result = await rig.adapter.run(rig.request());
    expect(result.status).toBe("ok");
    expect(result.tries).toBe(3);
    expect(rig.clock.sleeps).toEqual([30_000, 60_000]);
    expect(result.waitedMs).toBe(90_000);
    expect(rig.waits).toEqual([
      { attempt: 1, delayMs: 30_000 },
      { attempt: 2, delayMs: 60_000 },
    ]);
    const ids = rig.readCalls().map((c) => c.argv[c.argv.indexOf("--session-id") + 1]);
    expect(ids).toEqual([`pbm-${NIGHT}-gh-7-fixer-a1-t1`, `pbm-${NIGHT}-gh-7-fixer-a1-t2`, `pbm-${NIGHT}-gh-7-fixer-a1-t3`]);
    expect(result.sessionId).toBe(ids[2]);
  });

  it("counts tries up from the ledger's number so a restart never reuses a session id", async () => {
    const rig = makeRig(tempDir, [{ exit: 75 }, {}]);
    await rig.adapter.run(rig.request({ firstTry: 5 }));
    const ids = rig.readCalls().map((c) => c.argv[c.argv.indexOf("--session-id") + 1]);
    expect(ids).toEqual([`pbm-${NIGHT}-gh-7-fixer-a1-t5`, `pbm-${NIGHT}-gh-7-fixer-a1-t6`]);
  });

  it("sends the same prompt on every try", async () => {
    const rig = makeRig(tempDir, [{ exit: 75 }, {}]);
    await rig.adapter.run(rig.request({ prompt: "same words" }));
    expect(rig.readCalls().map((c) => c.prompt)).toEqual(["same words", "same words"]);
  });

  it("does not wait for exits other than 75", async () => {
    const rig = makeRig(tempDir, [{ exit: 1 }, {}]);
    await rig.adapter.run(rig.request());
    expect(rig.clock.sleeps).toEqual([]);
    expect(rig.readCalls()).toHaveLength(1);
  });

  it("gives up with retryable once the next wait would pass outage.budgetMinutes (20): 30, 60, 120, then 300 s waits", async () => {
    const rig = makeRig(tempDir, Array.from({ length: 12 }, () => ({ exit: 75 })));
    const result = await rig.adapter.run(rig.request());
    expect(result.status).toBe("retryable");
    expect(result.exitCode).toBe(75);
    expect(rig.clock.sleeps).toEqual([30_000, 60_000, 120_000, 300_000, 300_000, 300_000]);
    expect(result.tries).toBe(7);
    expect(result.waitedMs).toBe(1_110_000);
    expect(result.reason).toMatch(/outage budget/);
    expect(rig.readCalls()).toHaveLength(7);
  });

  it("a smaller budget stops sooner", async () => {
    const rig = makeRig(tempDir, Array.from({ length: 12 }, () => ({ exit: 75 })), { budgetMinutes: 3 });
    const result = await rig.adapter.run(rig.request());
    expect(result.status).toBe("retryable");
    expect(rig.clock.sleeps).toEqual([30_000, 60_000]); // 30 + 60 + 120 s would be 210 s > 180 s
  });

  it("a deadline sooner than the budget cuts the waits short", async () => {
    const rig = makeRig(tempDir, Array.from({ length: 12 }, () => ({ exit: 75 })));
    const deadlineAt = rig.clock.now() + 100_000;
    const result = await rig.adapter.run(rig.request({ deadlineAt }));
    expect(result.status).toBe("retryable");
    expect(rig.clock.sleeps).toEqual([30_000, 60_000]); // a third wait of 120 s would end after the deadline
    expect(result.tries).toBe(3);
    expect(result.reason).toMatch(/deadline/);
    expect(rig.clock.now()).toBeLessThanOrEqual(deadlineAt);
  });

  it("a deadline that is already past means no wait at all", async () => {
    const rig = makeRig(tempDir, [{ exit: 75 }, {}]);
    const result = await rig.adapter.run(rig.request({ deadlineAt: rig.clock.now() - 1 }));
    expect(result.status).toBe("retryable");
    expect(rig.clock.sleeps).toEqual([]);
    expect(result.tries).toBe(1);
  });

  it("an abort during a wait ends the call as cancelled without another try", async () => {
    const clock = new VirtualClock();
    const controller = new AbortController();
    clock.sleep = (ms: number) => {
      clock.sleeps.push(ms);
      controller.abort();
      return Promise.resolve();
    };
    const rig = makeRig(tempDir, [{ exit: 75 }, {}], { clock });
    const result = await rig.adapter.run(rig.request(), controller.signal);
    expect(result.status).toBe("cancelled");
    expect(rig.readCalls()).toHaveLength(1);
  });
});

describe("OmegaTirionAdapter: processes", () => {
  it("a hang with a short timeout is timed_out, and fake-tirion's pid is dead afterwards", async () => {
    const rig = makeRig(tempDir, [{ hangMs: -1 }], { backstopMs: 300 });
    const started = Date.now();
    const result = await rig.adapter.run(rig.request({ timeoutMs: 500 }));
    expect(result.status).toBe("timed_out");
    expect(Date.now() - started).toBeLessThan(10_000);
    const [call] = rig.readCalls();
    expect(call).toBeDefined();
    expect(await waitDead(call?.pid ?? 0, 3000)).toBe(true);
    // and it is really the hang that was killed: it had been writing its heartbeat
    expect(statSync(join(rig.worktree, "heartbeat.log")).size).toBeGreaterThan(0);
    // the guard ended normally and removed its pidfile
    expect(readdirSync(guardsDir(rig.stateDir, NIGHT)).filter((n) => n.endsWith(".json"))).toEqual([]);
  });

  it("does not retry a timeout", async () => {
    const rig = makeRig(tempDir, [{ hangMs: -1 }, {}], { backstopMs: 300 });
    await rig.adapter.run(rig.request({ timeoutMs: 500 }));
    expect(rig.readCalls()).toHaveLength(1);
    expect(rig.clock.sleeps).toEqual([]);
  });

  it("an abort signal cancels a running Tirion: status cancelled, process dead", async () => {
    const rig = makeRig(tempDir, [{ hangMs: -1 }]);
    const controller = new AbortController();
    const running = rig.adapter.run(rig.request(), controller.signal);
    await waitFor(() => (existsSync(join(rig.worktree, "heartbeat.log")) ? true : undefined), 10_000, "fake-tirion to start");
    const pid = rig.readCalls()[0]?.pid ?? 0;
    expect(isAlive(pid)).toBe(true);
    controller.abort();
    const result = await running;
    expect(result.status).toBe("cancelled");
    expect(await waitDead(pid, 3000)).toBe(true);
  });

  it("keeps the guard's pidfile while Tirion runs: pid, pgid, start time and command", async () => {
    const rig = makeRig(tempDir, [{ hangMs: 1500 }]);
    const running = rig.adapter.run(rig.request());
    const dir = guardsDir(rig.stateDir, NIGHT);
    const file = await waitFor(() => readdirSync(dir).find((n) => n.endsWith(".json")), 10_000, "the guard's pidfile");
    const record = JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, unknown>;
    expect(file).toBe(`pbm-${NIGHT}-gh-7-fixer-a1-t1.json`);
    expect(record.pid).toBe(record.pgid);
    expect(isAlive(record.pid as number)).toBe(true);
    expect(record.command).toBe("fake-tirion.mjs");
    expect(Date.parse(record.startedAt as string)).not.toBeNaN();
    expect((await running).status).toBe("ok");
    expect(existsSync(join(dir, file))).toBe(false);
  });
});

describe("OmegaTirionAdapter: environment", () => {
  const SECRETS = ["GITHUB_TOKEN", "SONAR_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"] as const;

  it("fake-tirion does not see GITHUB_TOKEN, SONAR_TOKEN, ANTHROPIC_API_KEY or ANTHROPIC_BASE_URL set in this process", async () => {
    vi.stubEnv("GITHUB_TOKEN", "ghp_fake_for_test");
    vi.stubEnv("SONAR_TOKEN", "sonar_fake_for_test");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-fake-for-test");
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://proxy.invalid/anthropic");
    vi.stubEnv("SOME_OTHER_SETTING", "x");
    const rig = makeRig(tempDir, [{}], { processEnv: process.env });
    expect((await rig.adapter.run(rig.request())).status).toBe("ok");
    const [call] = rig.readCalls();
    expect(call).toBeDefined();
    for (const name of SECRETS) {
      expect(process.env[name]).toBeDefined(); // the test process really has them
      expect(call?.envKeys).not.toContain(name);
    }
    expect(call?.envKeys).not.toContain("SOME_OTHER_SETTING");
    expect(call?.envKeys.filter((k) => /TOKEN|SECRET|BASE_URL|ANTHROPIC|GITHUB|SONAR/.test(k))).toEqual([]);
  });

  it("gives fake-tirion the allowlist, Omega's own variables and the host's PATH, and nothing else", async () => {
    vi.stubEnv("PBM_TIRION_PROVIDER_KEY", "tirion-key-for-test");
    vi.stubEnv("TIRION_VORTEX_PROJECT", "demo");
    vi.stubEnv("LC_ALL", "C");
    const rig = makeRig(tempDir, [{}], { processEnv: process.env });
    await rig.adapter.run(rig.request());
    const keys = rig.readCalls()[0]?.envKeys ?? [];
    for (const name of [
      "PBM_TIRION_PROVIDER_KEY",
      "TIRION_VORTEX_PROJECT",
      "TIRION_HOME",
      "HOME",
      "TIRION_SESSION_COST_CAP_USD",
      "TIRION_DISABLE_TELEMETRY",
      "TIRION_DISABLE_UPDATE_CHECK",
      "TIRION_DISABLE_SELF_UPDATE",
      "PBM_GUARD_PIDFILE",
      "TERM",
      "NO_COLOR",
      "PATH",
    ]) {
      expect(keys).toContain(name);
    }
    expect(keys).not.toContain("LC_ALL");
    const known = new Set([
      "PBM_TIRION_PROVIDER_KEY", "TIRION_VORTEX_PROJECT", "TIRION_HOME", "HOME", "TIRION_SESSION_COST_CAP_USD",
      "TIRION_DISABLE_TELEMETRY", "TIRION_DISABLE_UPDATE_CHECK", "TIRION_DISABLE_SELF_UPDATE", "PBM_GUARD_PIDFILE",
      "TERM", "NO_COLOR", "PATH", "FAKE_TIRION_SCRIPT", "FAKE_TIRION_CALLS",
      // set by Omega's sandbox or the platform, not by us
      "TMPDIR", "TMP", "TEMP", "OMEGA_SUBAGENT_DEPTH", "_OMEGA_SBX_REAP_ID", "__CF_USER_TEXT_ENCODING",
    ]);
    expect(keys.filter((k) => !known.has(k))).toEqual([]);
  });

  it("the profile's HOME overrides the sandbox's HOME in the child (SPEC 3.9 d): a regression test for Omega upgrades", async () => {
    const rig = makeRig(tempDir, [{}], { processEnv: { HOME: "/Users/someone-else" } });
    await rig.adapter.run(rig.request());
    const config = configSchema.parse({ target: { repoPath: "/unused", github: { owner: "o", repo: "r" } } });
    const home = tirionHome({ tirion: { ...config.tirion, home: join(rig.dir, "tirion-home") } });
    const env = rig.readCalls()[0]?.env;
    expect(env?.HOME).toBe(join(home, "home"));
    expect(env?.HOME).not.toBe(process.env.HOME);
    expect(env?.TIRION_HOME).toBe(home);
    expect(statSync(join(home, "home")).isDirectory()).toBe(true);
  });

  it("caps each call at the smaller of tirion.maxUsdPerCall and what the night has left, read at every try", async () => {
    let left = 5;
    const rig = makeRig(tempDir, [{ exit: 75 }, {}], { adapter: { remainingUsd: () => left } });
    const original = rig.clock.sleep.bind(rig.clock);
    rig.clock.sleep = async (ms: number) => {
      left = 0.25;
      await original(ms);
    };
    await rig.adapter.run(rig.request());
    expect(rig.readCalls().map((c) => c.env.TIRION_SESSION_COST_CAP_USD)).toEqual(["2", "0.25"]);
  });

  it("points PBM_GUARD_PIDFILE at a pidfile named after the session", async () => {
    const rig = makeRig(tempDir, [{}]);
    await rig.adapter.run(rig.request());
    expect(rig.readCalls()[0]?.env.PBM_GUARD_PIDFILE).toBe(join(guardsDir(rig.stateDir, NIGHT), `pbm-${NIGHT}-gh-7-fixer-a1-t1.json`));
  });

  it("does not run fake-tirion at all when there is no money left", async () => {
    const rig = makeRig(tempDir, [{}], { adapter: { remainingUsd: () => 0 } });
    await expect(rig.adapter.run(rig.request())).rejects.toThrow(RangeError);
    expect(rig.readCalls()).toHaveLength(0);
  });
});

describe("OmegaTirionAdapter: stable supervisor id", () => {
  it("records its sessions under pbm-<nightId> in the night's own file", async () => {
    const rig = makeRig(tempDir, [{}]);
    await rig.adapter.run(rig.request());
    const list = await rig.adapter.supervisor.list();
    expect(existsSync(join(rig.stateDir, "nights", NIGHT, "subagent-sessions.json"))).toBe(true);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ supervisorId: `pbm-${NIGHT}`, status: "succeeded" });
  });
});
