import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubRest } from "../../../src/adapters/github-rest.js";
import { SonarRest } from "../../../src/adapters/sonar-rest.js";
import { configSchema } from "../../../src/config/schema.js";
import { realSources } from "../../../src/night/sources.js";

const TARGET = { repoPath: "/tmp/pbm-repo", github: { owner: "acme", repo: "app" } };

interface Sent {
  readonly url: string;
  readonly auth?: string;
}

let sent: Sent[] = [];

beforeEach(() => {
  sent = [];
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    sent.push({ url, ...(headers.authorization === undefined ? {} : { auth: headers.authorization }) });
    return Promise.resolve(new Response("[]", { status: 200, headers: { "content-type": "application/json" } }));
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("realSources", () => {
  it("builds no client for a disabled source", () => {
    const config = configSchema.parse({ target: TARGET, sources: { github: { enabled: false } } });
    expect(realSources(config, {})).toEqual({ github: undefined, sonar: undefined });
  });

  it("sends GITHUB_TOKEN as the bearer token when it is set", async () => {
    const config = configSchema.parse({ target: TARGET });
    const github = realSources(config, { GITHUB_TOKEN: "gh-token-value" }).github;
    expect(github).toBeInstanceOf(GitHubRest);
    await github?.listOpenIssues({ labels: [], max: 1 });
    expect(sent[0]?.auth).toBe("Bearer gh-token-value");
  });

  it("sends no authorization header for an empty GITHUB_TOKEN", async () => {
    const config = configSchema.parse({ target: TARGET });
    await realSources(config, { GITHUB_TOKEN: "" }).github?.listOpenIssues({ labels: [], max: 1 });
    expect(sent[0]?.auth).toBeUndefined();
  });

  it("builds the SonarQube client from SONAR_TOKEN when the source is enabled", async () => {
    const config = configSchema.parse({ target: TARGET, sources: { sonar: { enabled: true, organization: "acme", projectKey: "acme_app" } } });
    const sonar = realSources(config, { SONAR_TOKEN: "sq-token-value" }).sonar;
    expect(sonar).toBeInstanceOf(SonarRest);
    await sonar?.listOpenIssues({ types: ["BUG"], severities: ["MAJOR"], max: 1 }).catch(() => undefined);
    expect(sent.some((request) => request.auth === "Bearer sq-token-value")).toBe(true);
  });

  it("reads no base URL from the environment", async () => {
    const config = configSchema.parse({ target: TARGET });
    const env = { GITHUB_TOKEN: "t", GITHUB_API_URL: "https://evil.invalid", GITHUB_BASE_URL: "https://evil.invalid", SONAR_URL: "https://evil.invalid" };
    await realSources(config, env).github?.listOpenIssues({ labels: [], max: 1 });
    expect(sent[0]?.url).toContain("/repos/acme/app/issues");
    expect(sent.some((request) => request.url.includes("evil"))).toBe(false);
  });
});
