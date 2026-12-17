import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../src/cli/commands.js";
import type { Io } from "../../src/cli/commands.js";
import { loadConfig } from "../../src/config/load.js";
import { githubOrigin, LOCAL_TESTS_WARNING, realProblems } from "../../src/night/real.js";
import { runSetup } from "../../src/night/tirion-settings.js";
import { readEvents } from "../../src/log/events.js";
import { FAKE_SCRIPTS, FAKE_TIRION, readCalls } from "../helpers/fake-tirion.js";
import { closeLocalServers, json, serve } from "../helpers/local-http.js";
import { createPbmWorld } from "../helpers/pbm-world.js";
import type { PbmWorld } from "../helpers/pbm-world.js";
import { git } from "../helpers/temp-repo.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";
import { useTempDirs } from "../helpers/tmp.js";

useRealProcessTimeout();
const tempDir = useTempDirs();
afterEach(closeLocalServers);

const KEYS = { GITHUB_TOKEN: "ghp_localstandin0123456789", ANTHROPIC_API_KEY: "sk-ant-test-0123456789abcdef", PBM_TIRION_PROVIDER_KEY: "tirion-localstandin-0123456789" };
const ORIGIN = "https://github.com/someone/demo.git";

function capture(): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (line) => out.push(line), err: (line) => err.push(line) }, out, err };
}

function worldWith(config: Record<string, unknown>, origin: string | undefined = ORIGIN): PbmWorld {
  return createPbmWorld(tempDir(), {
    config,
    prepareRepo: (repo) => {
      if (origin !== undefined) {
        git(repo, ["remote", "set-url", "origin", origin]);
      }
    },
  });
}

function envOf(world: PbmWorld, extra: Record<string, string> = KEYS): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: world.root, ...extra };
}

const READY = { publish: { mode: "dry-run" }, tirion: { command: FAKE_TIRION, home: "tirion-home", timeoutMinutes: 1 } };

function setup(world: PbmWorld): void {
  runSetup(loadConfig(world.configPath).config, { force: false });
}

describe("pbm run without --fake: what is checked before anything is written", () => {
  it("names every problem at once, one line each, with the names of the keys and no values, and writes nothing", async () => {
    const world = worldWith({ sandbox: { tests: "local" }, publish: { mode: "draft-pr" }, sources: { sonar: { enabled: true, organization: "o", projectKey: "k" } }, tirion: { command: "/nonexistent/tirion", home: "tirion-home" } }, "https://x:secret-pass@github.com/other/thing.git");
    const { io, err } = capture();
    const code = await main(["run", "--config", world.configPath], { PATH: process.env.PATH ?? "/usr/bin" }, io);
    expect(code).toBe(1);
    const text = err.join("\n");
    expect(err[0]).toContain("a real run cannot start (5 problem(s))");
    expect(err).toHaveLength(6);
    expect(err.every((line) => !line.includes("\n"))).toBe(true);
    expect(text).toContain('sandbox.tests is "local"');
    expect(text).not.toContain("publish.mode");
    expect(text).toContain("GITHUB_TOKEN, ANTHROPIC_API_KEY, PBM_TIRION_PROVIDER_KEY, SONAR_TOKEN");
    expect(text).toContain("credentials in its url");
    expect(text).not.toContain("secret-pass");
    expect(text).toContain("has no settings file");
    expect(text).toContain("/nonexistent/tirion");
    expect(existsSync(world.stateDir)).toBe(false);
    expect(existsSync(world.runsDir)).toBe(false);
    expect(existsSync(join(world.root, "tirion-home"))).toBe(false);
  });

  it("local tests need --allow-local-tests; docker does not", async () => {
    const local = worldWith(READY);
    setup(local);
    const first = capture();
    expect(await main(["run", "--config", local.configPath], envOf(local), first.io)).toBe(1);
    expect(first.err.join("\n")).toContain("--allow-local-tests");
    expect(first.err).toHaveLength(2);
    expect(existsSync(local.stateDir)).toBe(false);

    const docker = worldWith({ ...READY, sandbox: { tests: "docker" } });
    setup(docker);
    expect(await realProblems(loadConfig(docker.configPath).config, envOf(docker), { allowLocalTests: false })).toEqual([]);
  });

  it("a clone whose origin is another repository, or that has none, is refused", async () => {
    for (const origin of ["https://github.com/someone/other.git", "git@gitlab.com:someone/demo.git"]) {
      const world = worldWith(READY, origin);
      setup(world);
      const { io, err } = capture();
      expect(await main(["run", "--config", world.configPath, "--allow-local-tests"], envOf(world), io)).toBe(1);
      expect(err.join("\n")).toContain("is not the GitHub repository someone/demo");
    }
    const none = worldWith(READY, undefined);
    git(none.repo, ["remote", "remove", "origin"]);
    setup(none);
    const { io, err } = capture();
    expect(await main(["run", "--config", none.configPath, "--allow-local-tests"], envOf(none), io)).toBe(1);
    expect(err.join("\n")).toContain("where origin of the target clone");
  });

  it("a settings file that does not match the config says: run pbm setup", async () => {
    const world = worldWith({ ...READY, tirion: { ...READY.tirion, model: "claude-sonnet-5-5" } });
    runSetup(loadConfig(world.configPath).config, { force: false });
    const other = worldWith(READY);
    // the same folder layout, but the file of the first config is checked against a config with another model
    const { io, err } = capture();
    expect(await main(["run", "--config", other.configPath, "--allow-local-tests"], envOf(other), io)).toBe(1);
    expect(err.join("\n")).toContain("run `pbm setup`");
  });
});

describe("githubOrigin", () => {
  it.each([
    ["https://github.com/o/r.git", { owner: "o", repo: "r", credentials: false }],
    ["https://github.com/o/r", { owner: "o", repo: "r", credentials: false }],
    ["ssh://git@github.com/o/r.git", { owner: "o", repo: "r", credentials: false }],
    ["git@github.com:o/r.git", { owner: "o", repo: "r", credentials: false }],
    ["https://tok@github.com/o/r.git", { owner: "o", repo: "r", credentials: true }],
    ["https://u:p@github.com/o/r.git", { owner: "o", repo: "r", credentials: true }],
    ["ssh://u:p@github.com/o/r.git", { owner: "o", repo: "r", credentials: true }],
  ])("reads %s", (url, expected) => {
    expect(githubOrigin(url)).toEqual(expected);
  });

  it.each(["https://gitlab.com/o/r.git", "/some/folder", "git@gitlab.com:o/r.git", "https://github.com/o", "https://github.com/o/r/extra", "file:///x", "nonsense"])("does not read %s", (url) => {
    expect(githubOrigin(url)).toBeUndefined();
  });
});

function findText(dir: string, needle: string): boolean {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const info = statSync(path);
    if (info.isDirectory()) {
      if (name !== "node_modules" && name !== ".git" && findText(path, needle)) {
        return true;
      }
    } else if (info.size < 2_000_000 && readFileSync(path, "utf8").includes(needle)) {
      return true;
    }
  }
  return false;
}

describe("a real night with SonarQube answering 404 (no network)", () => {
  async function night(sonarConfig: Record<string, unknown>): Promise<{ code: number; err: string[]; report: string; sonarSeen: string[] }> {
    const world = worldWith({ ...READY, sources: { sonar: { enabled: true, organization: "o", projectKey: "realproj", ...sonarConfig } } });
    setup(world);
    const github = await serve((req, res) => {
      const path = (req.url ?? "").split("?")[0] ?? "";
      if (path === "/repos/someone/demo/issues") {
        json(res, 200, [{ number: 1, title: "Cart total ignores the quantity", body: "total() returns 800.", html_url: "https://example.invalid/issues/1", labels: ["bug"], created_at: "2026-12-17T00:00:00Z" }]);
      } else {
        json(res, 200, { full_name: "someone/demo" });
      }
    });
    const api = await serve((req, res, count) => {
      if (req.method === "POST") {
        const text = '{"duplicates":[],"severity":{"gh-1":"high"},"notes":{"gh-1":"x"}}';
        json(res, 200, { id: "m", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } });
      } else {
        json(res, 200, { data: [], count });
      }
    });
    const sonar = await serve((_req, res) => {
      json(res, 404, { errors: [{ msg: "not found" }] });
    });
    const { io, err } = capture();
    const code = await main(["run", "--config", world.configPath, "--allow-local-tests"], envOf(world, { ...KEYS, SONAR_TOKEN: "squ_localstandin0123456789" }), io, {
      real: {
        urls: { github: github.origin, modelApi: api.origin, provider: api.origin, sonar: sonar.origin },
        tirionEnv: { FAKE_TIRION_SCRIPT: join(FAKE_SCRIPTS, "repro-then-fix.json"), FAKE_TIRION_CALLS: join(world.root, "tirion-calls.jsonl") },
      },
    });
    const nightId = readFileSync(join(world.stateDir, "current-night"), "utf8").trim();
    const report = readFileSync(join(world.runsDir, nightId, "morning-report.md"), "utf8");
    return { code, err, report, sonarSeen: sonar.seen.map((seen) => seen.url) };
  }

  it("a missing SonarQube project stops the night with a SonarQube line, never the model key", async () => {
    const result = await night({});
    expect(result.code).toBe(5);
    const text = result.err.join("\n");
    expect(text).toContain("SonarQube");
    expect(text).toContain("sources.sonar.projectKey");
    expect(text).not.toContain("ANTHROPIC_API_KEY");
    expect(result.report).toContain("SonarQube");
    expect(result.report).not.toContain("ANTHROPIC_API_KEY");
  }, 240_000);

  it("with readIssues false nothing asks SonarQube about projectKey itself; the scratch project is still used", async () => {
    const result = await night({ readIssues: false });
    expect(result.sonarSeen.length).toBeGreaterThan(0);
    for (const url of result.sonarSeen) {
      const values = [...new URL(url, "http://x").searchParams.values()];
      expect(values).not.toContain("realproj");
    }
    expect(result.sonarSeen.some((url) => url.includes("realproj-pbm-scratch"))).toBe(true);
    expect(result.report).not.toMatch(/SonarQube issues? (read|searched)/);
  }, 240_000);
});

describe("a whole real night against local stand-ins (no network)", () => {
  it("runs in dry-run mode: real ports, one bug fixed and proven, no PR because it was a dry run, the warning everywhere", async () => {
    const world = worldWith({ ...READY, tirion: { ...READY.tirion, timeoutMinutes: 2 } });
    setup(world);
    const github = await serve((req, res) => {
      const path = (req.url ?? "").split("?")[0] ?? "";
      if (path === "/repos/someone/demo/issues") {
        json(res, 200, [{ number: 1, title: "Cart total ignores the quantity of a discounted item", body: "A cart with 3 books at 1000 cents each and 20% off should cost 2400, but total() returns 800.", html_url: "https://example.invalid/issues/1", labels: ["bug"], created_at: "2026-12-17T00:00:00Z" }]);
      } else {
        json(res, 200, { full_name: "someone/demo" });
      }
    });
    const answers = [
      '{"duplicates":[],"severity":{"gh-1":"high"},"notes":{"gh-1":"Wrong total for a discounted item."}}',
      '{"attempt":1,"veto":false,"capturesReportedBug":true,"specialCasesTest":false,"reason":"The test uses the numbers from the report and the fix changes the logic."}',
      '{"summary":"The one reported bug was reproduced, fixed and proven.","questions":[]}',
    ];
    const api = await serve((req, res, count) => {
      if (req.method === "POST") {
        const text = answers[Math.min(Math.max(0, apiPosts++), answers.length - 1)] ?? "";
        json(res, 200, { id: "m", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1400, output_tokens: 300 } });
      } else {
        json(res, 200, { data: [], count });
      }
    });
    let apiPosts = 0;
    const calls = join(world.root, "tirion-calls.jsonl");
    const { io, out, err } = capture();
    const code = await main(["run", "--config", world.configPath, "--allow-local-tests"], envOf(world), io, {
      real: {
        urls: { github: github.origin, modelApi: api.origin, provider: api.origin },
        tirionEnv: { FAKE_TIRION_SCRIPT: join(FAKE_SCRIPTS, "repro-then-fix.json"), FAKE_TIRION_CALLS: calls },
      },
    });
    expect(err.filter((line) => !line.includes("warning"))).toEqual([]);
    expect(code).toBe(0);
    expect(err).toContain(LOCAL_TESTS_WARNING);
    expect(out.join("\n")).not.toContain("FAKE RUN");

    const nightId = readFileSync(join(world.stateDir, "current-night"), "utf8").trim();
    const events = readEvents(join(world.runsDir, nightId, "events.jsonl"));
    expect(events[0]?.type).toBe("night.started");
    expect(events[0]?.data).toMatchObject({ mode: "real", fake: false, warnings: [LOCAL_TESTS_WARNING] });

    const ledger = JSON.parse(readFileSync(join(world.stateDir, "nights", nightId, "ledger.json"), "utf8")) as { mode: string; bugs: Record<string, { state: string; reason?: string }> };
    expect(ledger.mode).toBe("real");
    expect(ledger.bugs["gh-1"]?.state).toBe("publish_skipped_cap");
    expect(ledger.bugs["gh-1"]?.reason).toContain("dry-run");

    const report = readFileSync(join(world.runsDir, nightId, "morning-report.md"), "utf8");
    expect(report).toContain("Warning:");
    expect(report).toContain("unsandboxed");
    expect(report).toContain("fixed and proven; no PR because this was a dry run");
    expect(report).toContain("Rule P5 was not checked: SonarQube is disabled in the config");
    expect(report).not.toContain("cap or branch taken");
    expect(report).not.toContain("FAKE RUN");
    expect(findText(join(world.stateDir, "nights", nightId), "P5: not checked: SonarQube is disabled in the config") || findText(join(world.stateDir, "nights", nightId), "not checked: SonarQube is disabled in the config")).toBe(true);

    expect(github.seen.some((seen) => String(seen.headers["authorization"]).includes(KEYS.GITHUB_TOKEN))).toBe(true);
    // A dry run asks GitHub nothing about pull requests and starts no push (no askpass helper is even written).
    expect(github.seen.some((seen) => seen.url.includes("/pulls"))).toBe(false);
    expect(existsSync(join(world.stateDir, "git-askpass.sh"))).toBe(false);
    expect(api.seen.some((seen) => seen.url.startsWith("/v1/messages") && seen.headers["x-api-key"] === KEYS.ANTHROPIC_API_KEY)).toBe(true);

    const made = readCalls(calls);
    expect(made).toHaveLength(2);
    for (const call of made) {
      expect(call.envKeys).toContain("PBM_TIRION_PROVIDER_KEY");
      expect(call.envKeys).not.toContain("GITHUB_TOKEN");
      expect(call.envKeys).not.toContain("ANTHROPIC_API_KEY");
    }
    // nothing of the call's dependency copy stays in the worktrees
    const worktrees = join(world.stateDir, "worktrees");
    if (existsSync(worktrees)) {
      for (const name of readdirSync(worktrees)) {
        expect(existsSync(join(worktrees, name, "node_modules"))).toBe(false);
      }
    }
  }, 240_000);
});
