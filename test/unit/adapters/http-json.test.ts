import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { getJson, MAX_ANSWER_BYTES } from "../../../src/adapters/http-json.js";
import type { JsonSource } from "../../../src/adapters/http-json.js";
import { SourceAuthError, SourceConfigError, SourceUnavailableError } from "../../../src/ports/source-errors.js";

type Handler = (req: IncomingMessage, res: ServerResponse, count: number) => void;
interface Seen {
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
}

const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function serve(handler: Handler): Promise<{ origin: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    handler(req, res, seen.length);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, seen };
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function recorder(): { sleeps: number[]; sleep: (ms: number) => Promise<void> } {
  const sleeps: number[] = [];
  return { sleeps, sleep: (ms: number) => Promise.resolve().then(() => void sleeps.push(ms)) };
}

function source(origin: string, extra: Partial<JsonSource> = {}): JsonSource {
  return { service: "Test", baseUrl: origin, sleep: recorder().sleep, ...extra };
}

describe("getJson", () => {
  it("sends a GET with the query, Accept, User-Agent and the token, and returns the parsed body", async () => {
    const { origin, seen } = await serve((_req, res) => json(res, 200, { ok: true }));
    const body = await getJson(source(origin, { token: "t0ken", headers: { "x-extra": "1" } }), "/repos/a/b/issues", { per_page: 100, page: 2 });
    expect(body).toEqual({ ok: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("/repos/a/b/issues?per_page=100&page=2");
    expect(seen[0]?.headers["authorization"]).toBe("Bearer t0ken");
    expect(seen[0]?.headers["user-agent"]).toBe("proof-by-morning");
    expect(seen[0]?.headers["accept"]).toBe("application/json");
    expect(seen[0]?.headers["x-extra"]).toBe("1");
  });

  it("sends no Authorization header without a token", async () => {
    const { origin, seen } = await serve((_req, res) => json(res, 200, []));
    await getJson(source(origin), "/x");
    expect(seen[0]?.headers["authorization"]).toBeUndefined();
  });

  it("retries a 429 after 1 s and then succeeds", async () => {
    const { origin, seen } = await serve((_req, res, count) => (count === 1 ? json(res, 429, {}) : json(res, 200, { n: count })));
    const rec = recorder();
    expect(await getJson(source(origin, { sleep: rec.sleep }), "/x")).toEqual({ n: 2 });
    expect(seen).toHaveLength(2);
    expect(rec.sleeps).toEqual([1000]);
  });

  it("gives up after four requests on 503, sleeping 1 s, 4 s and 16 s", async () => {
    const { origin, seen } = await serve((_req, res) => json(res, 503, {}));
    const rec = recorder();
    await expect(getJson(source(origin, { sleep: rec.sleep }), "/x")).rejects.toBeInstanceOf(SourceUnavailableError);
    expect(seen).toHaveLength(4);
    expect(rec.sleeps).toEqual([1000, 4000, 16000]);
  });

  it("obeys Retry-After in seconds instead of the schedule", async () => {
    const { origin } = await serve((_req, res, count) => (count === 1 ? json(res, 429, {}, { "retry-after": "7" }) : json(res, 200, [])));
    const rec = recorder();
    await getJson(source(origin, { sleep: rec.sleep }), "/x");
    expect(rec.sleeps).toEqual([7000]);
  });

  it("ends at once, with one request and no wait, when Retry-After is over 60 s", async () => {
    const { origin, seen } = await serve((_req, res) => json(res, 429, {}, { "retry-after": "61" }));
    const rec = recorder();
    await expect(getJson(source(origin, { sleep: rec.sleep }), "/x")).rejects.toBeInstanceOf(SourceUnavailableError);
    expect(seen).toHaveLength(1);
    expect(rec.sleeps).toEqual([]);
  });

  it("treats a 403 with x-ratelimit-remaining 0 as a rate limit, which is retried", async () => {
    const { origin, seen } = await serve((_req, res, count) =>
      count === 1 ? json(res, 403, {}, { "x-ratelimit-remaining": "0" }) : json(res, 200, []),
    );
    await getJson(source(origin), "/x");
    expect(seen).toHaveLength(2);
  });

  it("treats a 403 with Retry-After as a rate limit, which is retried", async () => {
    const { origin, seen } = await serve((_req, res, count) => (count === 1 ? json(res, 403, {}, { "retry-after": "2" }) : json(res, 200, [])));
    const rec = recorder();
    await getJson(source(origin, { sleep: rec.sleep }), "/x");
    expect(seen).toHaveLength(2);
    expect(rec.sleeps).toEqual([2000]);
  });

  it("treats a 403 that is not a rate limit as a refused token, with no retry", async () => {
    const { origin, seen } = await serve((_req, res) => json(res, 403, { message: "Resource not accessible" }));
    await expect(getJson(source(origin), "/x")).rejects.toBeInstanceOf(SourceAuthError);
    expect(seen).toHaveLength(1);
  });

  it("treats a 401 as a refused token, with no retry", async () => {
    const { origin, seen } = await serve((_req, res) => json(res, 401, {}));
    const error = await getJson(source(origin, { token: "t0ken" }), "/x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SourceAuthError);
    expect((error as Error).message).toBe("Test /x refused the token (401)");
    expect(seen).toHaveLength(1);
  });

  it("treats a 404 as a missing repository or project, with no retry", async () => {
    const { origin, seen } = await serve((_req, res) => json(res, 404, {}));
    const error = await getJson(source(origin), "/repos/a/b").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SourceConfigError);
    expect((error as Error).message).toContain("/repos/a/b");
    expect((error as Error).message).toContain("or the token cannot see it");
    expect(seen).toHaveLength(1);
  });

  it("treats a 410 as issues switched off: a config error, with no retry", async () => {
    const { origin, seen } = await serve((_req, res) => json(res, 410, { message: "Issues are disabled" }));
    const error = await getJson(source(origin), "/repos/a/b/issues").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SourceConfigError);
    expect((error as Error).message).toBe("Test /repos/a/b/issues answered 410 (gone): issues are switched off for it");
    expect(seen).toHaveLength(1);
  });

  it("follows a 301 to the same origin with the token", async () => {
    const { origin, seen } = await serve((req, res) => {
      if (req.url === "/old") {
        res.writeHead(301, { location: "/new?page=1" });
        res.end();
      } else {
        json(res, 200, { moved: true });
      }
    });
    expect(await getJson(source(origin, { token: "t0ken" }), "/old")).toEqual({ moved: true });
    expect(seen.map((s) => s.url)).toEqual(["/old", "/new?page=1"]);
    expect(seen[1]?.headers["authorization"]).toBe("Bearer t0ken");
  });

  it("refuses a redirect to another origin without sending that origin a request", async () => {
    const other = await serve((_req, res) => json(res, 200, { leaked: true }));
    const { origin, seen } = await serve((_req, res) => {
      res.writeHead(301, { location: `${other.origin}/steal` });
      res.end();
    });
    const error = await getJson(source(origin, { token: "t0ken" }), "/x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SourceConfigError);
    expect(seen).toHaveLength(1);
    expect(other.seen).toHaveLength(0);
  });

  it("refuses a second redirect", async () => {
    const { origin, seen } = await serve((req, res) => {
      res.writeHead(302, { location: req.url === "/a" ? "/b" : "/c" });
      res.end();
    });
    await expect(getJson(source(origin), "/a")).rejects.toBeInstanceOf(SourceUnavailableError);
    expect(seen).toHaveLength(2);
  });

  it("retries a dropped connection, and gives up after four requests", async () => {
    const { origin, seen } = await serve((req) => req.socket.destroy());
    const rec = recorder();
    await expect(getJson(source(origin, { sleep: rec.sleep }), "/x")).rejects.toBeInstanceOf(SourceUnavailableError);
    expect(seen).toHaveLength(4);
    expect(rec.sleeps).toEqual([1000, 4000, 16000]);
  });

  it("retries a request that gets no answer in time, then gives up", async () => {
    const { origin, seen } = await serve(() => undefined);
    const rec = recorder();
    await expect(getJson(source(origin, { sleep: rec.sleep, timeoutMs: 50 }), "/x")).rejects.toBeInstanceOf(SourceUnavailableError);
    expect(seen).toHaveLength(4);
  });

  it("refuses an answer over 20 MB", async () => {
    const { origin, seen } = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(Buffer.alloc(MAX_ANSWER_BYTES + 1, 0x20));
    });
    const error = await getJson(source(origin), "/x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SourceUnavailableError);
    expect((error as Error).message).toContain("more than 20 MB");
    expect(seen).toHaveLength(1);
  });

  it("refuses an answer that is not JSON, with no retry", async () => {
    const { origin, seen } = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>maintenance</html>");
    });
    await expect(getJson(source(origin), "/x")).rejects.toBeInstanceOf(SourceUnavailableError);
    expect(seen).toHaveLength(1);
  });

  it("names the service, the path and the status, and never the token, even when the server echoes the request back", async () => {
    const token = "ghp_example_secret_value";
    const { origin } = await serve((req, res) => {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end(JSON.stringify({ headers: req.headers }));
    });
    const error = await getJson(source(origin, { service: "GitHub", token }), "/repos/a/b/issues?page=1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SourceConfigError);
    expect((error as Error).message).toBe("GitHub /repos/a/b/issues was not found (404): the repository or project does not exist, or the token cannot see it");
    expect((error as Error).message).not.toContain(token);
  });

  it("keeps the token out of an unavailable error that echoes the request", async () => {
    const token = "ghp_example_secret_value";
    const { origin } = await serve((req, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(JSON.stringify({ headers: req.headers }));
    });
    const error = await getJson(source(origin, { token, sleep: recorder().sleep }), "/x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SourceUnavailableError);
    expect((error as Error).message).not.toContain(token);
    expect((error as Error).message).toContain("Test /x did not answer after 4 requests");
  });
});
