import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RealHealth } from "../../src/night/health.js";
import type { RealHealthOptions } from "../../src/night/health.js";
import type { Handler, LocalServer } from "../helpers/local-http.js";
import { closeLocalServers, json, serve } from "../helpers/local-http.js";

const KEY = "sk-ant-TESTKEY-123";
const TOKEN = "ghp_TESTTOKEN_456";
const dirs: string[] = [];

afterEach(async () => {
  await closeLocalServers();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeDocker(script: string): string {
  const dir = mkdtempSync(join(tmpdir(), "pbm-health-"));
  dirs.push(dir);
  const file = join(dir, "docker");
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
  return file;
}

const ok: Handler = (_req, res) => json(res, 200, { status: "UP", data: [] });

interface World {
  readonly model: LocalServer;
  readonly provider: LocalServer;
  readonly sonar: LocalServer;
  readonly github: LocalServer;
}

async function world(handlers: Partial<Record<keyof World, Handler>> = {}): Promise<World> {
  return {
    model: await serve(handlers.model ?? ok),
    provider: await serve(handlers.provider ?? ok),
    sonar: await serve(handlers.sonar ?? ok),
    github: await serve(handlers.github ?? ok),
  };
}

function health(w: World, extra: Partial<RealHealthOptions> = {}): RealHealth {
  return new RealHealth({
    anthropicApiKey: KEY,
    github: { owner: "me", repo: "proj", token: TOKEN },
    sonar: { enabled: true, host: w.sonar.origin },
    testsLocal: false,
    modelApiUrl: w.model.origin,
    providerUrl: w.provider.origin,
    githubUrl: w.github.origin,
    dockerProgram: fakeDocker("exit 0"),
    timeoutMs: 2000,
    ...extra,
  });
}

function status(code: number): Handler {
  return (_req, res) => json(res, code, { secret: `body-${KEY}-${TOKEN}` });
}

describe("RealHealth", () => {
  it("passes when every service answers, asks each as it should and lists them", async () => {
    const w = await world();
    const result = await health(w).check();
    expect(result.ok).toBe(true);
    expect(result.detail).toBe("all reachable: the model API, Tirion's provider, Docker, SonarQube, GitHub");
    expect(w.model.seen[0]?.url).toBe("/v1/models?limit=1");
    expect(w.model.seen[0]?.headers["x-api-key"]).toBe(KEY);
    expect(w.model.seen[0]?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(w.provider.seen[0]?.headers["x-api-key"]).toBeUndefined();
    expect(w.provider.seen[0]?.headers["authorization"]).toBeUndefined();
    expect(w.sonar.seen[0]?.url).toBe("/api/system/status");
    expect(w.github.seen[0]?.url).toBe("/repos/me/proj");
    expect(w.github.seen[0]?.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
  });

  const alone: { name: string; make: () => Promise<RealHealth>; expected: string }[] = [
    { name: "model API", expected: "the model API answered 503", make: async () => health(await world({ model: status(503) })) },
    { name: "model API key", expected: "the model API refused the key", make: async () => health(await world({ model: status(401) })) },
    { name: "provider", expected: "Tirion's provider answered 500", make: async () => health(await world({ provider: status(500) })) },
    { name: "SonarQube status", expected: "SonarQube is not up", make: async () => health(await world({ sonar: (_q, res) => json(res, 200, { status: "STARTING" }) })) },
    { name: "SonarQube 5xx", expected: "SonarQube answered 502", make: async () => health(await world({ sonar: status(502) })) },
    { name: "GitHub", expected: "GitHub answered 503", make: async () => health(await world({ github: status(503) })) },
    { name: "GitHub token", expected: "GitHub refused the token", make: async () => health(await world({ github: status(401) })) },
    { name: "Docker", expected: "Docker is not running", make: async () => health(await world(), { dockerProgram: fakeDocker("echo 'Cannot connect to the secret daemon' >&2\nexit 1") }) },
    { name: "Docker missing", expected: "Docker is not installed", make: async () => health(await world(), { dockerProgram: "/nonexistent/docker" }) },
  ];
  for (const one of alone) {
    it(`names only the ${one.name} when it fails alone`, async () => {
      const result = await (await one.make()).check();
      expect(result.ok).toBe(false);
      expect(result.detail).toBe(one.expected);
      expect(result.detail).not.toContain(KEY);
      expect(result.detail).not.toContain(TOKEN);
      expect(result.detail).not.toContain("secret");
    });
  }

  it("names every service that failed", async () => {
    const w = await world({ model: status(500), github: status(404) });
    const result = await health(w).check();
    expect(result.detail).toBe("the model API answered 500; GitHub answered 404");
  });

  it("asks all at the same time, each with its own limit", async () => {
    const slow: Handler = () => undefined;
    const w = await world({ model: slow, github: slow });
    const started = Date.now();
    const result = await health(w, { timeoutMs: 300 }).check();
    expect(Date.now() - started).toBeLessThan(1500);
    expect(result.detail).toBe("the model API did not answer in time; GitHub did not answer in time");
    expect(w.provider.seen).toHaveLength(1);
  });

  it("does not retry", async () => {
    const w = await world({ github: status(503) });
    await health(w).check();
    expect(w.github.seen).toHaveLength(1);
  });

  it("skips SonarQube when it is off, and Docker only when tests are local as well", async () => {
    const w = await world();
    const broken = fakeDocker("exit 1");
    const off = { sonar: { enabled: false, host: w.sonar.origin }, dockerProgram: broken };
    const remote = await health(w, off).check();
    expect(remote.ok).toBe(false);
    expect(remote.detail).toBe("Docker is not running");
    expect(w.sonar.seen).toHaveLength(0);
    const local = await health(w, { ...off, testsLocal: true }).check();
    expect(local).toEqual({ ok: true, detail: "all reachable: the model API, Tirion's provider, GitHub" });
    const sonarOn = await health(w, { testsLocal: true, dockerProgram: broken }).check();
    expect(sonarOn.detail).toBe("Docker is not running");
  });

  it("never throws when a service is down", async () => {
    const w = await world();
    const dead = w.sonar.origin;
    await closeLocalServers();
    const result = await health(w, { modelApiUrl: dead, providerUrl: dead, githubUrl: dead }).check();
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("the model API could not be reached");
  });
});
