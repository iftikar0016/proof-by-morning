import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import {
  mapTirionStatus,
  outageDelayMs,
  parseTirionResult,
  tirionArgs,
  tirionEnv,
  tirionHome,
  tirionPath,
  tirionSessionId,
} from "../../../src/adapters/tirion-omega.js";
import { configSchema } from "../../../src/config/schema.js";

const config = configSchema.parse({ target: { repoPath: "/repo", github: { owner: "o", repo: "r" } } });

const baseArgs = {
  guardPath: "/pbm/bin/pbm-guard.mjs",
  command: "tirion",
  worktree: "/work/tree",
  resultFile: "/state/r.json",
  answerFile: "/state/a.txt",
  timeoutMs: 905_500,
  maxModelRequests: 80,
  sessionId: "pbm-2026-12-18-gh-7-fixer-a2-t1",
  sessionStorageDir: "/state/sessions",
};

describe("tirionArgs", () => {
  it("builds exactly the argv of SPEC 5.6 (snapshot)", () => {
    expect(tirionArgs(baseArgs)).toMatchInlineSnapshot(`
      [
        "/pbm/bin/pbm-guard.mjs",
        "tirion",
        "--prompt",
        "-",
        "--cd",
        "/work/tree",
        "--mode",
        "build",
        "--in-process",
        "--access",
        "workspace",
        "--shell-sandbox",
        "required",
        "--prompt-permission-mode",
        "fail-on-ask",
        "--format",
        "result-json",
        "--result-file",
        "/state/r.json",
        "--output-last-message",
        "/state/a.txt",
        "--timeout",
        "905",
        "--max-model-requests",
        "80",
        "--session-id",
        "pbm-2026-12-18-gh-7-fixer-a2-t1",
        "--session-storage-dir",
        "/state/sessions",
      ]
    `);
  });

  it("reads the prompt from stdin, runs in process, and carries night, bug, role, attempt and try in the session id", () => {
    const args = tirionArgs(baseArgs);
    expect(args.slice(args.indexOf("--prompt"), args.indexOf("--prompt") + 2)).toEqual(["--prompt", "-"]);
    expect(args).toContain("--in-process");
    const id = args[args.indexOf("--session-id") + 1];
    expect(id).toBe(tirionSessionId("2026-12-18", { bugKey: "gh-7", role: "fixer", attempt: 2 }, 1));
    expect(id).toBe("pbm-2026-12-18-gh-7-fixer-a2-t1");
    expect(id?.startsWith("sess_")).toBe(false);
  });

  it("gives every try its own session id", () => {
    const req = { bugKey: "gh-7", role: "fixer", attempt: 2 } as const;
    expect(tirionSessionId("n", req, 1)).not.toBe(tirionSessionId("n", req, 2));
  });

  it("never gives Tirion less than one second of timeout", () => {
    const args = tirionArgs({ ...baseArgs, timeoutMs: 200 });
    expect(args[args.indexOf("--timeout") + 1]).toBe("1");
  });

  it("names the hosts in --allow-network only when asked, and refuses anything that is not a host", () => {
    expect(tirionArgs(baseArgs).some((a) => a.startsWith("--allow-network"))).toBe(false);
    expect(tirionArgs({ ...baseArgs, allowNetwork: ["registry.npmjs.org"] })).toContain("--allow-network=registry.npmjs.org");
    expect(tirionArgs({ ...baseArgs, allowNetwork: ["a.example", "b.example"] })).toContain("--allow-network=a.example,b.example");
    for (const bad of ["", "a b", "x,y", "--access=full", "host;rm", "-x.example"]) {
      expect(() => tirionArgs({ ...baseArgs, allowNetwork: [bad] })).toThrow(RangeError);
    }
  });
});

describe("tirionEnv", () => {
  const parent: NodeJS.ProcessEnv = {
    GITHUB_TOKEN: "fake-github-token-for-test",
    SONAR_TOKEN: "sonar_fake",
    ANTHROPIC_API_KEY: "fake-anthropic-key-for-test",
    ANTHROPIC_BASE_URL: "https://proxy.invalid/anthropic",
    OPENAI_API_KEY: "fake-openai-key-for-test",
    AWS_SECRET_ACCESS_KEY: "aws-fake",
    HOME: "/Users/someone",
    PATH: "/usr/bin",
    PBM_TIRION_PROVIDER_KEY: "tirion-key",
    TIRION_VORTEX_TOKEN: "no-longer-passed",
    TIRION_HOME: "/Users/someone/.tirion",
    TIRION_SESSION_COST_CAP_USD: "999",
    OTHER: "x",
  };
  const env = tirionEnv(parent, config, 10, { baseDir: "/base", guardPidfile: "/guards/x.json", guardParentPid: 4242 });

  it("keeps only the allowlist", () => {
    expect(Object.keys(env).sort()).toEqual(
      [
        "HOME",
        "NO_COLOR",
        "PBM_GUARD_PARENT_PID",
        "PBM_GUARD_PIDFILE",
        "PATH",
        "PBM_TIRION_PROVIDER_KEY",
        "TERM",
        "TIRION_DISABLE_SELF_UPDATE",
        "TIRION_DISABLE_TELEMETRY",
        "TIRION_DISABLE_UPDATE_CHECK",
        "TIRION_HOME",
        "TIRION_SESSION_COST_CAP_USD",
      ].sort(),
    );
  });

  it("drops GITHUB_TOKEN, SONAR_TOKEN and ANTHROPIC_API_KEY", () => {
    for (const name of ["GITHUB_TOKEN", "SONAR_TOKEN", "ANTHROPIC_API_KEY"]) {
      expect(env).not.toHaveProperty(name);
    }
    expect(JSON.stringify(env)).not.toMatch(/fake-github-token-for-test|sonar_fake|fake-anthropic-key-for-test/);
  });

  it("drops ANTHROPIC_BASE_URL: Tirion would use it and the request can fail with 404", () => {
    expect(env).not.toHaveProperty("ANTHROPIC_BASE_URL");
    expect(JSON.stringify(env)).not.toContain("proxy.invalid");
  });

  it("points TIRION_HOME and HOME at the pbm folder, ignoring the parent's", () => {
    expect(env.TIRION_HOME).toBe("/base/.pbm/tirion-home");
    expect(env.HOME).toBe("/base/.pbm/tirion-home/home");
    expect(tirionHome(config, "/base")).toBe("/base/.pbm/tirion-home");
  });

  it("passes the provider key through, and the guard pidfile, and no Vortex variable", () => {
    expect(env.PBM_TIRION_PROVIDER_KEY).toBe("tirion-key");
    expect(Object.keys(env).filter((name) => name.includes("VORTEX"))).toEqual([]);
    expect(env.PBM_GUARD_PIDFILE).toBe("/guards/x.json");
    expect(env.PBM_GUARD_PARENT_PID).toBe("4242");
  });

  it("sets PATH to the folder of the running Node and the system folders, never the user's own", () => {
    expect(env.PATH).toBe(tirionPath());
    expect(env.PATH?.split(":")[0]).toBe(dirname(process.execPath));
    expect(env.PATH).toContain("/usr/bin");
    expect(env.PATH).not.toContain("/Users/someone");
    const own = tirionEnv({ ...parent, PATH: "/home/me/bin:/opt/mine" }, config, 10);
    expect(own.PATH).not.toContain("/opt/mine");
    expect(tirionPath("/opt/node/bin/node")).toBe("/opt/node/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
    expect(tirionPath("/usr/bin/node")).toBe("/usr/bin:/usr/local/bin:/bin:/usr/sbin:/sbin");
  });

  it("leaves the guard variables out when it is not given a pidfile or a parent pid", () => {
    const bare = tirionEnv(parent, config, 1);
    expect(bare).not.toHaveProperty("PBM_GUARD_PIDFILE");
    expect(bare).not.toHaveProperty("PBM_GUARD_PARENT_PID");
  });

  it("turns telemetry and updates off and sets a plain terminal", () => {
    expect(env).toMatchObject({
      TIRION_DISABLE_TELEMETRY: "1",
      TIRION_DISABLE_UPDATE_CHECK: "1",
      TIRION_DISABLE_SELF_UPDATE: "1",
      TERM: "dumb",
      NO_COLOR: "1",
    });
  });

  it("caps a call at the smaller of the per-call cap and what the night has left, never the parent's value", () => {
    expect(env.TIRION_SESSION_COST_CAP_USD).toBe("2");
    expect(tirionEnv(parent, config, 0.5).TIRION_SESSION_COST_CAP_USD).toBe("0.5");
    expect(tirionEnv(parent, config, 0.123456).TIRION_SESSION_COST_CAP_USD).toBe("0.1235");
  });

  it("refuses to build an environment with no money left rather than send a cap of 0", () => {
    expect(() => tirionEnv(parent, config, 0)).toThrow(RangeError);
    expect(() => tirionEnv(parent, config, -1)).toThrow(RangeError);
    expect(() => tirionEnv(parent, config, Number.NaN)).toThrow(RangeError);
  });

  it("leaves out an unset or empty provider key", () => {
    expect(tirionEnv({}, config, 1)).not.toHaveProperty("PBM_TIRION_PROVIDER_KEY");
    expect(tirionEnv({ PBM_TIRION_PROVIDER_KEY: "" }, config, 1)).not.toHaveProperty("PBM_TIRION_PROVIDER_KEY");
  });
});

describe("mapTirionStatus", () => {
  it.each([
    ["succeeded", 0, "ok"],
    ["failed", 1, "failed"],
    ["failed", 75, "retryable"],
    ["failed", 143, "timed_out"],
    ["failed", 130, "cancelled"],
    ["failed", 2, "failed"],
    ["failed", 3, "failed"],
    ["timed_out", 1, "timed_out"],
    ["cancelled", 130, "cancelled"],
    ["cancelled", 1, "cancelled"],
  ] as const)("session %s with exit %i is %s", (session, exit, expected) => {
    expect(mapTirionStatus(session, exit)).toBe(expected);
  });

  it.each([
    ["failed", 1, "incomplete", "ok"],
    ["failed", 1, "failed", "failed"],
    ["failed", 2, "incomplete", "failed"],
    ["failed", 75, "incomplete", "retryable"],
    ["timed_out", 1, "incomplete", "timed_out"],
  ] as const)("session %s with exit %i and outcome %s is %s", (session, exit, outcome, expected) => {
    expect(mapTirionStatus(session, exit, outcome)).toBe(expected);
  });
});

describe("outage delays (SPEC 9.3)", () => {
  it("is 30 s, 60 s, 120 s and then 5 minutes", () => {
    expect([0, 1, 2, 3, 4, 10].map(outageDelayMs)).toEqual([30_000, 60_000, 120_000, 300_000, 300_000, 300_000]);
  });
});

describe("parseTirionResult", () => {
  const success = {
    schema_version: 1,
    outcome: { status: "completed" },
    exit_code: 0,
    exit_classification: "success",
    usage: { session: { estimated_usd_micros: 1_234_567 } },
    extra: "ignored",
  };

  it("reads a successful run: outcome, classification and cost in dollars", () => {
    expect(parseTirionResult(JSON.stringify(success))).toEqual({
      outcome: "completed",
      exitClassification: "success",
      costUsd: 1.234567,
    });
  });

  it("treats a null cost as not measured", () => {
    const text = JSON.stringify({ ...success, usage: { session: { estimated_usd_micros: null } } });
    expect(parseTirionResult(text)).toEqual({ outcome: "completed", exitClassification: "success" });
  });

  it("treats missing usage, an empty usage and a cost that is not a number as not measured", () => {
    for (const usage of [undefined, {}, { session: {} }, { session: { estimated_usd_micros: "5" } }, { session: { estimated_usd_micros: -1 } }]) {
      const parsed = parseTirionResult(JSON.stringify({ ...success, usage }));
      expect(parsed).toBeDefined();
      expect(parsed).not.toHaveProperty("costUsd");
    }
  });

  it("reads zero as a real cost", () => {
    expect(parseTirionResult(JSON.stringify({ ...success, usage: { session: { estimated_usd_micros: 0 } } }))?.costUsd).toBe(0);
  });

  it("reads a failed provider call with its error string", () => {
    const text = JSON.stringify({
      schema_version: 1,
      outcome: { status: "failed" },
      exit_code: 1,
      exit_classification: "failure",
      usage: {},
      error: "provider returned 404",
    });
    expect(parseTirionResult(text)).toEqual({ outcome: "failed", exitClassification: "failure", error: "provider returned 404" });
  });

  it.each(["", "not json", "[]", "null", "42", "{}", '{"schema_version":2}', '{"schema_version":"1"}'])("rejects %j", (text) => {
    expect(parseTirionResult(text)).toBeUndefined();
  });
});
