import { afterEach, describe, expect, it } from "vitest";
import { SonarRest } from "../../src/adapters/sonar-rest.js";
import { SourceAuthError, SourceConfigError, SourceUnavailableError } from "../../src/ports/source-errors.js";
import type { SonarSeverity } from "../../src/types.js";
import type { Handler } from "../helpers/local-http.js";
import { closeLocalServers, json, recorder, serve } from "../helpers/local-http.js";

afterEach(closeLocalServers);

const PROJECT = "my-proj";
const TOKEN = "squ_TESTTOKEN_value_456";
const DATE = "2026-12-17T14:08:35+0000";
const ALL_SEVERITIES: SonarSeverity[] = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"];

function ask(extra: { types?: string[]; severities?: SonarSeverity[]; max?: number } = {}): { types: string[]; severities: SonarSeverity[]; max: number } {
  return { types: extra.types ?? ["BUG"], severities: extra.severities ?? ALL_SEVERITIES, max: extra.max ?? 50 };
}

function sonar(
  origin: string,
  extra: { projectKey?: string; organization?: string; token?: string; sleep?: (ms: number) => Promise<void> } = {},
): SonarRest {
  return new SonarRest({
    projectKey: extra.projectKey ?? PROJECT,
    baseUrl: origin,
    sleep: extra.sleep ?? recorder().sleep,
    ...(extra.organization === undefined ? {} : { organization: extra.organization }),
    ...(extra.token === undefined ? {} : { token: extra.token }),
  });
}

/** An issue as SonarCloud lists it; `extra` replaces any field. */
function issue(n: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: `AY${n}`,
    rule: "typescript:S1854",
    severity: "MAJOR",
    type: "BUG",
    message: `message ${n}`,
    component: `${PROJECT}:src/file.ts`,
    line: 10,
    creationDate: DATE,
    status: "OPEN",
    ...extra,
  };
}

function list(value: string | null): string[] {
  return value === null || value === "" ? [] : value.split(",");
}

function paramsOf(url: string | undefined): Record<string, string> {
  return Object.fromEntries(new URL(url ?? "", "http://fake").searchParams);
}

function pathOf(url: string | undefined): string {
  return new URL(url ?? "", "http://fake").pathname;
}

/**
 * A SonarCloud for `PROJECT`. The search pages by `p` and `ps` and filters by `types` and `severities`, unless `ignoreFilters`
 * (a server that does not filter). It answers 400 past the first 10,000 results, as SonarCloud does.
 */
function sonarCloud(issues: readonly Record<string, unknown>[], options: { exists?: boolean; ignoreFilters?: boolean } = {}): Handler {
  return (req, res) => {
    const url = new URL(req.url ?? "", "http://fake");
    if (url.pathname === "/api/components/show") {
      if (options.exists === false) {
        json(res, 404, { errors: [{ msg: "Component key does not exist" }] });
        return;
      }
      json(res, 200, { component: { key: url.searchParams.get("component") } });
      return;
    }
    const types = list(url.searchParams.get("types"));
    const severities = list(url.searchParams.get("severities"));
    const page = Number(url.searchParams.get("p"));
    const size = Number(url.searchParams.get("ps"));
    if (page * size > 10_000) {
      json(res, 400, { errors: [{ msg: "Can return only the first 10000 results" }] });
      return;
    }
    const matching = options.ignoreFilters
      ? issues
      : issues.filter((i) => (types.length === 0 || types.includes(String(i["type"]))) && (severities.length === 0 || severities.includes(String(i["severity"]))));
    json(res, 200, { paging: { pageIndex: page, pageSize: size, total: matching.length }, issues: matching.slice((page - 1) * size, page * size) });
  };
}

describe("SonarRest.listOpenIssues: requests", () => {
  it("asks the project first, then the search with the documented parameters", async () => {
    const { origin, seen } = await serve(sonarCloud([issue(1)]));
    await sonar(origin).listOpenIssues(ask({ severities: ["BLOCKER", "CRITICAL"] }));
    expect(seen.map((s) => pathOf(s.url))).toEqual(["/api/components/show", "/api/issues/search"]);
    expect(paramsOf(seen[0]?.url)).toEqual({ component: PROJECT });
    expect(paramsOf(seen[1]?.url)).toEqual({
      componentKeys: PROJECT,
      types: "BUG",
      severities: "BLOCKER,CRITICAL",
      issueStatuses: "OPEN,CONFIRMED",
      s: "SEVERITY",
      asc: "false",
      ps: "500",
      p: "1",
    });
  });

  it("sends the token to both requests, and the organization when one is set", async () => {
    const { origin, seen } = await serve(sonarCloud([issue(1)]));
    await sonar(origin, { token: TOKEN, organization: "acme" }).listOpenIssues(ask());
    expect(seen).toHaveLength(2);
    for (const request of seen) {
      expect(request.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
      expect(paramsOf(request.url)["organization"]).toBe("acme");
    }
  });

  it("reads pages of 500 until max is found", async () => {
    const issues = Array.from({ length: 1200 }, (_, i) => issue(i + 1));
    const { origin, seen } = await serve(sonarCloud(issues));
    const reports = await sonar(origin).listOpenIssues(ask({ max: 1100 }));
    expect(reports).toHaveLength(1100);
    const searches = seen.filter((s) => pathOf(s.url) === "/api/issues/search");
    expect(searches.map((s) => paramsOf(s.url)["p"])).toEqual(["1", "2", "3"]);
    expect(searches.every((s) => paramsOf(s.url)["ps"] === "500")).toBe(true);
  });

  it("stops when the total is reached, even on a full page", async () => {
    const issues = Array.from({ length: 1000 }, (_, i) => issue(i + 1));
    const { origin, seen } = await serve(sonarCloud(issues));
    const reports = await sonar(origin).listOpenIssues(ask({ max: 5000 }));
    expect(reports).toHaveLength(1000);
    expect(seen).toHaveLength(3);
  });

  it("reads the last page of a short total, and no further", async () => {
    const issues = Array.from({ length: 1200 }, (_, i) => issue(i + 1));
    const { origin, seen } = await serve(sonarCloud(issues));
    const reports = await sonar(origin).listOpenIssues(ask({ max: 5000 }));
    expect(reports).toHaveLength(1200);
    expect(seen).toHaveLength(4);
  });

  it("never asks past 10,000 results", async () => {
    const issues = Array.from({ length: 12_000 }, (_, i) => issue(i + 1));
    const { origin, seen } = await serve(sonarCloud(issues));
    const reports = await sonar(origin).listOpenIssues(ask({ max: 20_000 }));
    expect(reports).toHaveLength(10_000);
    expect(seen.filter((s) => pathOf(s.url) === "/api/issues/search")).toHaveLength(20);
  });

  it("asks one page when max is small", async () => {
    const issues = Array.from({ length: 1200 }, (_, i) => issue(i + 1));
    const { origin, seen } = await serve(sonarCloud(issues));
    const reports = await sonar(origin).listOpenIssues(ask({ max: 10 }));
    expect(reports).toHaveLength(10);
    expect(seen).toHaveLength(2);
  });

  it("answers an empty list for a project with no open issues", async () => {
    const { origin, seen } = await serve(sonarCloud([]));
    expect(await sonar(origin).listOpenIssues(ask())).toEqual([]);
    expect(seen).toHaveLength(2);
  });
});

describe("SonarRest.listOpenIssues: mapping and selection", () => {
  it("maps an issue to a BugReport", async () => {
    const { origin } = await serve(sonarCloud([issue(7)]));
    const [report] = await sonar(origin).listOpenIssues(ask());
    expect(report).toEqual({
      key: "sq-AY7",
      source: "sonar",
      url: "https://sonarcloud.io/project/issues?id=my-proj&issues=AY7&open=AY7",
      title: { text: "message 7", untrusted: true },
      body: { text: "typescript:S1854: message 7 (src/file.ts:10)", untrusted: true },
      labels: [],
      createdAt: "2026-12-17T14:08:35.000Z",
      sonar: { rule: "typescript:S1854", severity: "MAJOR", file: "src/file.ts", line: 10 },
    });
  });

  it("leaves the line out of the body and of sonar when the issue has none", async () => {
    const { origin } = await serve(sonarCloud([issue(3, { line: undefined })]));
    const [report] = await sonar(origin).listOpenIssues(ask());
    expect(report?.body.text).toBe("typescript:S1854: message 3");
    expect(report?.sonar).not.toHaveProperty("line");
  });

  it("returns one report for a key that comes twice", async () => {
    const { origin } = await serve(sonarCloud([issue(1), issue(1)]));
    expect(await sonar(origin).listOpenIssues(ask())).toHaveLength(1);
  });

  it("normalises SonarQube's date form to ISO", async () => {
    const { origin } = await serve(sonarCloud([issue(1, { creationDate: "2026-12-17T14:08:35+0100" })]));
    const [report] = await sonar(origin).listOpenIssues(ask());
    expect(report?.createdAt).toBe("2026-12-17T13:08:35.000Z");
  });

  it("encodes the project key and the issue key in the url", async () => {
    const { origin } = await serve(sonarCloud([issue(7, { component: "my:proj:src/file.ts" })]));
    const [report] = await sonar(origin, { projectKey: "my:proj" }).listOpenIssues(ask());
    expect(report?.url).toBe("https://sonarcloud.io/project/issues?id=my%3Aproj&issues=AY7&open=AY7");
    expect(report?.sonar?.file).toBe("src/file.ts");
  });

  it("skips a key outside [A-Za-z0-9_-] and a key over 100 characters", async () => {
    const { origin } = await serve(sonarCloud([issue(1, { key: "AY 1" }), issue(2, { key: "AY.2" }), issue(3, { key: "a".repeat(101) }), issue(4)]));
    const reports = await sonar(origin).listOpenIssues(ask());
    expect(reports.map((r) => r.key)).toEqual(["sq-AY4"]);
  });

  it("takes the file from the component without its project prefix, and skips anything else", async () => {
    const components = [
      `${PROJECT}:src/a.ts`,
      PROJECT,
      `other:src/a.ts`,
      `${PROJECT}:/etc/passwd`,
      `${PROJECT}:\\server\\share\\x.ts`,
      `${PROJECT}:C:/x.ts`,
      `${PROJECT}:../secret.ts`,
      `${PROJECT}:src/../../x.ts`,
      `${PROJECT}:src\\..\\x.ts`,
      `${PROJECT}:`,
    ];
    const { origin } = await serve(sonarCloud(components.map((component, i) => issue(i + 1, { component }))));
    const reports = await sonar(origin).listOpenIssues(ask());
    expect(reports.map((r) => [r.key, r.sonar?.file])).toEqual([["sq-AY1", "src/a.ts"]]);
  });

  it("orders by severity from BLOCKER to INFO, then newest first, then by key", async () => {
    const { origin } = await serve(
      sonarCloud([
        issue(1, { key: "K-A", severity: "BLOCKER", creationDate: "2026-12-17T10:00:00+0000" }),
        issue(2, { key: "K-B", severity: "INFO", creationDate: "2026-12-18T10:00:00+0000" }),
        issue(3, { key: "K-C", severity: "CRITICAL", creationDate: "2026-12-16T10:00:00+0000" }),
        issue(4, { key: "K-D", severity: "BLOCKER", creationDate: "2026-12-18T10:00:00+0000" }),
        issue(5, { key: "K-E", severity: "BLOCKER", creationDate: "2026-12-17T10:00:00+0000" }),
      ]),
    );
    const reports = await sonar(origin).listOpenIssues(ask());
    expect(reports.map((r) => r.key)).toEqual(["sq-K-D", "sq-K-A", "sq-K-E", "sq-K-C", "sq-K-B"]);
  });

  it("keeps only the wanted types and severities when the server does not filter", async () => {
    const { origin } = await serve(
      sonarCloud(
        [issue(1, { type: "BUG", severity: "MAJOR" }), issue(2, { type: "CODE_SMELL", severity: "MAJOR" }), issue(3, { type: "BUG", severity: "INFO" })],
        { ignoreFilters: true },
      ),
    );
    const reports = await sonar(origin).listOpenIssues(ask({ severities: ["MAJOR"] }));
    expect(reports.map((r) => r.key)).toEqual(["sq-AY1"]);
  });

  it("skips an entry that does not fit, and keeps the rest of the page", async () => {
    const { origin } = await serve(
      sonarCloud(
        [
          issue(1),
          { key: "AY2" },
          issue(3, { severity: "URGENT" }),
          issue(4, { creationDate: "2026-12-17 14:08:35" }),
          issue(5, { component: "other:src/a.ts" }),
        ],
        { ignoreFilters: true },
      ),
    );
    const reports = await sonar(origin).listOpenIssues(ask());
    expect(reports.map((r) => r.key)).toEqual(["sq-AY1"]);
  });

  it("fails when no entry of a non-empty page fits", async () => {
    const { origin } = await serve(sonarCloud([{ key: "AY2" }, issue(3, { severity: "URGENT" })], { ignoreFilters: true }));
    await expect(sonar(origin).listOpenIssues(ask())).rejects.toBeInstanceOf(SourceUnavailableError);
  });

  it("fails when the search answer is not the expected shape", async () => {
    const { origin } = await serve((req, res) => {
      if (pathOf(req.url) === "/api/components/show") {
        json(res, 200, { component: { key: PROJECT } });
      } else {
        json(res, 200, { hits: [] });
      }
    });
    await expect(sonar(origin).listOpenIssues(ask())).rejects.toBeInstanceOf(SourceUnavailableError);
  });
});

describe("SonarRest.listOpenIssues: failures", () => {
  it("treats a project that does not exist as a config error, and never asks the search", async () => {
    const { origin, seen } = await serve(sonarCloud([issue(1)], { exists: false }));
    const error = await sonar(origin).listOpenIssues(ask()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SourceConfigError);
    expect((error as Error).message).toContain("SonarQube /api/components/show");
    expect(seen).toHaveLength(1);
  });

  it("treats a 401 as a refused token, with no retry", async () => {
    const { origin, seen } = await serve((_req, res) => json(res, 401, { errors: [{ msg: "Unauthorized" }] }));
    await expect(sonar(origin, { token: TOKEN }).listOpenIssues(ask())).rejects.toBeInstanceOf(SourceAuthError);
    expect(seen).toHaveLength(1);
  });

  it("retries a 503 on the search once, then succeeds, waiting 1 s", async () => {
    const rec = recorder();
    let searches = 0;
    const { origin, seen } = await serve((req, res) => {
      if (pathOf(req.url) === "/api/components/show") {
        json(res, 200, { component: { key: PROJECT } });
        return;
      }
      searches += 1;
      if (searches === 1) {
        json(res, 503, {});
        return;
      }
      sonarCloud([issue(1)])(req, res, searches);
    });
    const reports = await sonar(origin, { sleep: rec.sleep }).listOpenIssues(ask());
    expect(reports.map((r) => r.key)).toEqual(["sq-AY1"]);
    expect(seen).toHaveLength(3);
    expect(rec.sleeps).toEqual([1000]);
  });

  it("never puts the token in an error message, even when the server echoes the request back", async () => {
    const echo = (status: number): Handler => (req, res) => {
      res.writeHead(status, { "content-type": "text/plain" });
      res.end(JSON.stringify({ headers: req.headers }));
    };
    const refused = await serve(echo(401));
    const refusedError = await sonar(refused.origin, { token: TOKEN }).listOpenIssues(ask()).catch((e: unknown) => e);
    expect(refusedError).toBeInstanceOf(SourceAuthError);
    expect((refusedError as Error).message).not.toContain(TOKEN);

    const down = await serve((req, res) => {
      if (pathOf(req.url) === "/api/components/show") {
        json(res, 200, { component: { key: PROJECT } });
        return;
      }
      echo(500)(req, res, 1);
    });
    const downError = await sonar(down.origin, { token: TOKEN, sleep: recorder().sleep }).listOpenIssues(ask()).catch((e: unknown) => e);
    expect(downError).toBeInstanceOf(SourceUnavailableError);
    expect((downError as Error).message).not.toContain(TOKEN);
  });

  it("checkChange is not implemented until task 12", () => {
    expect(() => sonar("http://127.0.0.1:9").checkChange()).toThrow("not implemented (task 12)");
  });
});
