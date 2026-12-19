import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hostAllowed, isNightName, startCityServer } from "../../../src/city/server.js";
import type { CityServer } from "../../../src/city/server.js";

const dirs: string[] = [];
const closers: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) {
    await close();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface World {
  readonly root: string;
  readonly runs: string;
  readonly state: string;
  readonly assets: { publicDir: string; stateJs: string; typesJs: string; renderJs: string };
}

function world(): World {
  const root = mkdtempSync(join(tmpdir(), "pbm-city-"));
  dirs.push(root);
  const publicDir = join(root, "public");
  mkdirSync(publicDir);
  writeFileSync(join(publicDir, "index.html"), "<!doctype html><title>city</title>");
  writeFileSync(join(publicDir, "city.css"), "body{}");
  writeFileSync(join(publicDir, "city.js"), "export {};");
  writeFileSync(join(publicDir, "skyline.js"), "export const skyline = 1;");
  writeFileSync(join(root, "state.js"), "export const state = 1;");
  writeFileSync(join(root, "types.js"), "export const types = 1;");
  writeFileSync(join(root, "render.js"), "export const render = 1;");
  writeFileSync(join(root, "secret.txt"), "do not serve");
  mkdirSync(join(root, "runs"));
  mkdirSync(join(root, "state"));
  return { root, runs: join(root, "runs"), state: join(root, "state"), assets: { publicDir, stateJs: join(root, "state.js"), typesJs: join(root, "types.js"), renderJs: join(root, "render.js") } };
}

function event(seq: number, type: string, pid = 100, data: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ v: 1, seq, ts: new Date(Date.UTC(2026, 0, 1, 2, 0, seq)).toISOString(), nightId: "n1", pid, type, data })}\n`;
}

function writeNight(w: World, night: string, lines: readonly string[]): string {
  mkdirSync(join(w.runs, night), { recursive: true });
  const file = join(w.runs, night, "events.jsonl");
  writeFileSync(file, lines.join(""));
  return file;
}

async function start(w: World, extra: Partial<Parameters<typeof startCityServer>[0]> = {}): Promise<CityServer> {
  const server = await startCityServer({ runsDir: w.runs, stateDir: w.state, port: 0, pollMs: 15, livenessMs: 25, assets: w.assets, pidAlive: () => true, ...extra });
  closers.push(() => server.close());
  return server;
}

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function get(port: number, path: string, options: { method?: string; host?: string } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: { Host: options.host ?? `127.0.0.1:${port}` } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

interface Message {
  name: string;
  data: Record<string, unknown>;
}

function listen(port: number): { messages: Message[]; waitFor: (test: (messages: Message[]) => boolean) => Promise<void>; headers: () => Record<string, string | string[] | undefined> } {
  const messages: Message[] = [];
  let buffer = "";
  let headers: Record<string, string | string[] | undefined> = {};
  const req = request({ host: "127.0.0.1", port, path: "/events", headers: { Host: `localhost:${port}` } }, (res) => {
    headers = res.headers;
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      buffer += chunk;
      let cut = buffer.indexOf("\n\n");
      while (cut !== -1) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const name = /^event: (.*)$/m.exec(block)?.[1] ?? "";
        const data = /^data: (.*)$/m.exec(block)?.[1] ?? "{}";
        messages.push({ name, data: JSON.parse(data) as Record<string, unknown> });
        cut = buffer.indexOf("\n\n");
      }
    });
  });
  req.on("error", () => undefined);
  req.end();
  closers.push(() => {
    req.destroy();
  });
  return {
    messages,
    headers: () => headers,
    async waitFor(test) {
      const until = Date.now() + 3000;
      while (!test(messages)) {
        if (Date.now() > until) {
          throw new Error(`timed out; saw ${JSON.stringify(messages.map((m) => m.name))}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
  };
}

const types = (messages: Message[], name: string): Message[] => messages.filter((m) => m.name === name);

describe("city server: files and headers", () => {
  it("listens on 127.0.0.1 and serves the page and the fixed files with strict headers", async () => {
    const w = world();
    const server = await start(w);
    expect(server.url).toBe(`http://127.0.0.1:${server.port}/`);
    for (const [path, type, body] of [["/", "text/html", "city"], ["/city.css", "text/css", "body"], ["/city.js", "text/javascript", "export"], ["/skyline.js", "text/javascript", "skyline"], ["/state.js", "text/javascript", "state"], ["/types.js", "text/javascript", "types"], ["/log/render.js", "text/javascript", "render"]] as const) {
      const answer = await get(server.port, path);
      expect(answer.status, path).toBe(200);
      expect(String(answer.headers["content-type"])).toContain(type);
      expect(answer.body).toContain(body);
      const csp = String(answer.headers["content-security-policy"]);
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain("unsafe-inline");
      expect(csp).not.toContain("http");
      expect(answer.headers["x-content-type-options"]).toBe("nosniff");
      expect(answer.headers["cache-control"]).toBe("no-store");
    }
  });

  it("puts the same headers on errors and on the event stream", async () => {
    const w = world();
    const server = await start(w);
    const missing = await get(server.port, "/nope");
    expect(missing.status).toBe(404);
    expect(missing.headers["x-content-type-options"]).toBe("nosniff");
    expect(String(missing.headers["content-security-policy"])).toContain("default-src 'none'");
    const live = listen(server.port);
    await live.waitFor((m) => types(m, "mode").length > 0);
    expect(live.headers()["content-type"]).toContain("text/event-stream");
    expect(live.headers()["cache-control"]).toBe("no-store");
    expect(live.headers()["x-content-type-options"]).toBe("nosniff");
    expect(String(live.headers()["content-security-policy"])).toContain("default-src 'none'");
  });

  it("refuses another Host header, also a look-alike", async () => {
    const w = world();
    const server = await start(w);
    for (const host of ["evil.example", "localhost.evil.example", "127.0.0.1.evil.example:80", "localhost:abc", "[::1]:4321"]) {
      const answer = await get(server.port, "/", { host });
      expect(answer.status, host).toBe(403);
      expect(answer.body).not.toContain("city");
    }
    expect((await get(server.port, "/", { host: "localhost" })).status).toBe(200);
    expect((await get(server.port, "/", { host: `localhost:${server.port}` })).status).toBe(200);
    expect(hostAllowed(undefined)).toBe(false);
    expect(hostAllowed("")).toBe(false);
  });

  it("answers only GET", async () => {
    const w = world();
    const server = await start(w);
    for (const method of ["POST", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH"]) {
      const answer = await get(server.port, "/", { method });
      expect(answer.status, method).toBe(405);
      expect(answer.headers.allow).toBe("GET");
    }
  });

  it("never lets a request path reach the file system", async () => {
    const w = world();
    const server = await start(w);
    for (const path of ["/../package.json", "/..%2fpackage.json", "/%2e%2e/secret.txt", "/city.js/../secret.txt", "/secret.txt", "//etc/passwd", "/public/index.html", "/events/", "/state.js/", "/index.html", "/log/../state.js", "/\u0000"]) {
      const answer = await get(server.port, encodeURI(path).replace("%25", "%"));
      expect(answer.status, path).toBe(404);
      expect(answer.body).not.toContain("do not serve");
      expect(answer.body).not.toContain("proof-by-morning");
    }
    // A query is not part of the path.
    expect((await get(server.port, "/city.css?x=1")).status).toBe(200);
  });

  it("is a 404 when a build file is missing", async () => {
    const w = world();
    const server = await start(w, { assets: { ...w.assets, stateJs: join(w.root, "absent.js") } });
    expect((await get(server.port, "/state.js")).status).toBe(404);
  });

  it("knows what a night name is", () => {
    expect(isNightName("2026-12-18-2")).toBe(true);
    for (const bad of ["", "..", "a/b", "a\\b", "a b", "x".repeat(65), "a.b"]) {
      expect(isNightName(bad), bad).toBe(false);
    }
  });
});

describe("city server: events", () => {
  it("sends the events that are there, then new ones, then liveness of the latest pid", async () => {
    const w = world();
    const file = writeNight(w, "n1", [event(1, "night.started", 111), event(2, "heartbeat", 111)]);
    writeFileSync(join(w.state, "current-night"), "n1\n");
    const dead: number[] = [];
    const server = await start(w, { pidAlive: (pid) => (dead.push(pid), false) });
    const live = listen(server.port);
    await live.waitFor((m) => types(m, "event").length === 2 && types(m, "liveness").length > 0);
    expect(types(live.messages, "mode")[0]?.data).toEqual({ replay: null, night: "n1" });
    expect(live.messages[0]?.name).toBe("mode");
    appendFileSync(file, event(3, "bug.state", 222, { to: "fixing" }));
    // a partial line is not sent until it is whole
    appendFileSync(file, event(4, "heartbeat", 222).slice(0, 30));
    await live.waitFor((m) => types(m, "event").length === 3);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(types(live.messages, "event")).toHaveLength(3);
    appendFileSync(file, event(4, "heartbeat", 222).slice(30));
    await live.waitFor((m) => types(m, "event").length === 4);
    expect(types(live.messages, "event").map((m) => m.data.seq)).toEqual([1, 2, 3, 4]);
    await live.waitFor((m) => types(m, "liveness").some((l) => l.data.pid === 222));
    const last = types(live.messages, "liveness").at(-1);
    expect(last?.data).toEqual({ pid: 222, alive: false });
    expect(dead).toContain(222);
  });

  it("gives a late client everything from the start", async () => {
    const w = world();
    writeNight(w, "n1", [event(1, "night.started"), event(2, "heartbeat"), event(3, "heartbeat")]);
    writeFileSync(join(w.state, "current-night"), "n1");
    const server = await start(w);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const live = listen(server.port);
    await live.waitFor((m) => types(m, "event").length === 3);
    expect(types(live.messages, "event").map((m) => m.data.seq)).toEqual([1, 2, 3]);
  });

  it("waits for a night that has no file yet and skips lines that are no events", async () => {
    const w = world();
    writeFileSync(join(w.state, "current-night"), "n1");
    const server = await start(w);
    const live = listen(server.port);
    await live.waitFor((m) => types(m, "mode").length > 0);
    writeNight(w, "n1", ["garbage\n", "{\"seq\":\"x\"}\n", event(1, "night.started")]);
    await live.waitFor((m) => types(m, "event").length === 1);
    expect(types(live.messages, "event")).toHaveLength(1);
  });

  it("goes over to a newer night when it starts", async () => {
    const w = world();
    writeNight(w, "n1", [event(1, "night.started", 1)]);
    writeFileSync(join(w.state, "current-night"), "n1");
    const server = await start(w);
    const live = listen(server.port);
    await live.waitFor((m) => types(m, "event").length === 1);
    writeNight(w, "n2", [event(1, "night.started", 2), event(2, "heartbeat", 2)]);
    writeFileSync(join(w.state, "current-night"), "n2");
    await live.waitFor((m) => types(m, "event").length === 3);
    const names = live.messages.filter((m) => m.name === "reset" || m.name === "event").map((m) => m.name);
    expect(names).toEqual(["event", "reset", "event", "event"]);
    expect(types(live.messages, "reset")[0]?.data).toEqual({ night: "n2" });
  });

  it("works for a night folder kept in runs with no state folder", async () => {
    const w = world();
    writeNight(w, "kept-1", [event(1, "night.started"), event(2, "night.finished")]);
    const server = await start(w, { night: "kept-1", stateDir: join(w.root, "no-such-state") });
    const live = listen(server.port);
    await live.waitFor((m) => types(m, "event").length === 2);
    const without = await start(w, { night: "kept-1" });
    const second = listen(without.port);
    await second.waitFor((m) => types(m, "event").length === 2);
    expect(types(live.messages, "event")).toHaveLength(2);
    expect(types(second.messages, "event")).toHaveLength(2);
  });

  it("refuses a night name that is no name", async () => {
    const w = world();
    await expect(startCityServer({ runsDir: w.runs, port: 0, night: "../x" })).rejects.toThrow(/not a night name/);
  });

  it("ends cleanly with clients connected", async () => {
    const w = world();
    const server = await start(w);
    const live = listen(server.port);
    await live.waitFor((m) => types(m, "mode").length > 0);
    await server.close();
    await expect(get(server.port, "/")).rejects.toBeDefined();
  });
});

describe("city server: replay", () => {
  it("plays a recorded night with its own gaps divided by the speed, using the injected clock", async () => {
    const w = world();
    writeNight(w, "rec", [event(1, "night.started"), event(3, "heartbeat"), event(10, "night.resumed"), event(11, "night.finished")]);
    const slept: number[] = [];
    const server = await start(w, { night: "rec", replay: 4, sleep: (ms) => (slept.push(ms), Promise.resolve()) });
    const live = listen(server.port);
    await live.waitFor((m) => types(m, "event").length === 4);
    expect(slept).toEqual([500, 1750, 250]);
    expect(types(live.messages, "mode")[0]?.data).toEqual({ replay: 4, night: "rec" });
    expect(types(live.messages, "liveness")).toEqual([]);
  });

  it("waits between events until the injected sleep is released", async () => {
    const w = world();
    writeNight(w, "rec", [event(1, "night.started"), event(5, "heartbeat")]);
    const releases: (() => void)[] = [];
    const server = await start(w, { night: "rec", replay: 1, sleep: () => new Promise<void>((resolve) => releases.push(resolve)) });
    const live = listen(server.port);
    await live.waitFor((m) => types(m, "event").length === 1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(types(live.messages, "event")).toHaveLength(1);
    releases[0]?.();
    await live.waitFor((m) => types(m, "event").length === 2);
  });

  it("stops when the server is closed", async () => {
    const w = world();
    writeNight(w, "rec", [event(1, "night.started"), event(5, "heartbeat")]);
    let release: () => void = () => undefined;
    const server = await start(w, { night: "rec", replay: 1, sleep: () => new Promise<void>((resolve) => (release = resolve)) });
    await server.close();
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(fetch(`http://127.0.0.1:${String(server.port)}/`)).rejects.toThrow();
  });

  it("says so when there is nothing to replay", async () => {
    const w = world();
    await expect(startCityServer({ runsDir: w.runs, port: 0, night: "absent", replay: 2 })).rejects.toThrow(/no events\.jsonl to replay/);
    await expect(startCityServer({ runsDir: w.runs, stateDir: w.state, port: 0, replay: 2 })).rejects.toThrow(/no events\.jsonl to replay/);
  });
});

describe("the modules the city page loads", () => {
  // The page can fetch only the files the server routes: city/state.js, types.js and log/render.js. A run-time import of
  // anything else in one of them leaves the page blank (seen once: log/render.ts imported from roles/).
  it("import at run time only each other", () => {
    const served = new Map([["src/city/state.ts", "city"], ["src/types.ts", "."], ["src/log/render.ts", "log"]]);
    const allowed = new Set(["src/city/state", "src/types", "src/log/render"]);
    for (const [file, dir] of served) {
      const text = readFileSync(join(process.cwd(), file), "utf8");
      for (const line of text.split("\n")) {
        if (!line.startsWith("import ") || line.startsWith("import type ")) {
          continue;
        }
        const from = line.slice(line.lastIndexOf(" from ") + 7, line.lastIndexOf('"'));
        const target = join("src", dir, from).replace(".js", "");
        expect(allowed.has(target), `${file} imports ${from} at run time, which the city server does not serve`).toBe(true);
      }
    }
  });
});
