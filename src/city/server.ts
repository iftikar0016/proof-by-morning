import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PbmEvent } from "../types.js";
import { createTail } from "./tail.js";
import type { Tail } from "./tail.js";

// The city screen's server (SPEC 10.3). It reads `events.jsonl` and the name of the current night, nothing else: no driver, no ledger, no lock.

export interface CityAssets {
  /** The page and its style and script. */
  readonly publicDir: string;
  /** The browser loads the rules from the build: state.js and what it imports. */
  readonly stateJs: string;
  readonly typesJs: string;
  readonly renderJs: string;
}

export interface CityOptions {
  /** `paths.runs`: the night folders. */
  readonly runsDir: string;
  /** `paths.state`: only its `current-night` is read, and only without `night`. It may be missing. */
  readonly stateDir?: string;
  readonly night?: string;
  /** 0 picks a free port. */
  readonly port: number;
  /** Plays a recorded night with its own gaps divided by this. */
  readonly replay?: number;
  readonly pollMs?: number;
  readonly livenessMs?: number;
  readonly pidAlive?: (pid: number) => boolean;
  /** For replay; tests inject one. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly assets?: CityAssets;
}

export interface CityServer {
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

const HOST = "127.0.0.1";
const LIVENESS_MS = 5000;
const POLL_MS = 500;

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const BASE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": CSP,
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
};

function defaultAssets(): CityAssets {
  const here = dirname(fileURLToPath(import.meta.url));
  return { publicDir: join(here, "public"), stateJs: join(here, "state.js"), typesJs: join(here, "..", "types.js"), renderJs: join(here, "..", "log", "render.js") };
}

/** The fixed list: a request path is looked up here as it is and never reaches the file system any other way. */
function routes(assets: CityAssets): ReadonlyMap<string, { readonly file: string; readonly type: string }> {
  const js = "text/javascript; charset=utf-8";
  return new Map([
    ["/", { file: join(assets.publicDir, "index.html"), type: "text/html; charset=utf-8" }],
    ["/city.css", { file: join(assets.publicDir, "city.css"), type: "text/css; charset=utf-8" }],
    ["/city.js", { file: join(assets.publicDir, "city.js"), type: js }],
    ["/skyline.js", { file: join(assets.publicDir, "skyline.js"), type: js }],
    ["/state.js", { file: assets.stateJs, type: js }],
    ["/types.js", { file: assets.typesJs, type: js }],
    ["/log/render.js", { file: assets.renderJs, type: js }],
  ]);
}

/** A night name is what a night id is made of; anything else never becomes a path. */
export function isNightName(name: string): boolean {
  if (name === "" || name.length > 64) {
    return false;
  }
  for (let i = 0; i < name.length; i += 1) {
    const c = name.charCodeAt(i);
    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95;
    if (!ok) {
      return false;
    }
  }
  return true;
}

/** Only this machine's own names are let in (a page on another name could be a DNS rebinding). */
export function hostAllowed(host: string | undefined): boolean {
  if (host === undefined) {
    return false;
  }
  const colon = host.lastIndexOf(":");
  let name = host;
  if (colon !== -1) {
    const port = host.slice(colon + 1);
    let digits = port !== "";
    for (let i = 0; i < port.length; i += 1) {
      digits = digits && port.charCodeAt(i) >= 48 && port.charCodeAt(i) <= 57;
    }
    if (!digits) {
      return false;
    }
    name = host.slice(0, colon);
  }
  return name === "localhost" || name === "127.0.0.1";
}

function defaultPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseEvent(line: string): PbmEvent | undefined {
  try {
    const parsed = JSON.parse(line) as Partial<PbmEvent> | null;
    if (parsed !== null && typeof parsed === "object" && Number.isInteger(parsed.seq) && typeof parsed.type === "string") {
      return parsed as PbmEvent;
    }
  } catch {
    // not JSON
  }
  return undefined;
}

function message(name: string, data: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

export async function startCityServer(options: CityOptions): Promise<CityServer> {
  const assets = options.assets ?? defaultAssets();
  const table = routes(assets);
  const pidAlive = options.pidAlive ?? defaultPidAlive;
  const sleep = options.sleep ?? defaultSleep;
  const replay = options.replay;
  if (options.night !== undefined && !isNightName(options.night)) {
    throw new Error(`not a night name: ${JSON.stringify(options.night.slice(0, 40))}`);
  }

  const clients = new Set<ServerResponse>();
  let events: PbmEvent[] = [];
  let activeNight: string | undefined;
  let tail: Tail | undefined;
  let closed = false;

  const broadcast = (text: string): void => {
    for (const client of clients) {
      client.write(text);
    }
  };

  const currentNight = (): string | undefined => {
    if (options.night !== undefined) {
      return options.night;
    }
    if (options.stateDir === undefined) {
      return undefined;
    }
    try {
      const name = readFileSync(join(options.stateDir, "current-night"), "utf8").trim();
      return isNightName(name) ? name : undefined;
    } catch {
      return undefined;
    }
  };

  const eventsFile = (night: string): string => join(options.runsDir, night, "events.jsonl");

  const accept = (line: string): void => {
    const event = parseEvent(line);
    if (event !== undefined) {
      events.push(event);
      broadcast(message("event", event));
    }
  };

  const follow = (): void => {
    const night = currentNight();
    if (night === undefined) {
      return;
    }
    if (night !== activeNight) {
      tail?.stop();
      activeNight = night;
      events = [];
      broadcast(message("reset", { night }));
      tail = createTail({ file: eventsFile(night), onLine: accept });
    }
    tail?.poll();
  };

  const liveness = (): void => {
    const pid = events.at(-1)?.pid;
    broadcast(message("liveness", { pid: pid ?? null, alive: pid === undefined ? null : pidAlive(pid) }));
  };

  const timers: NodeJS.Timeout[] = [];
  if (replay === undefined) {
    follow();
    timers.push(setInterval(follow, options.pollMs ?? POLL_MS), setInterval(liveness, options.livenessMs ?? LIVENESS_MS));
  } else {
    const night = currentNight();
    if (night === undefined || !existsSync(eventsFile(night))) {
      throw new Error(`no events.jsonl to replay${night === undefined ? "" : ` for night ${night}`}`);
    }
    activeNight = night;
    const recorded: PbmEvent[] = [];
    for (const line of readFileSync(eventsFile(night), "utf8").split("\n")) {
      const event = parseEvent(line);
      if (event !== undefined) {
        recorded.push(event);
      }
    }
    void (async () => {
      let previous: number | undefined;
      for (const event of recorded) {
        const ms = Date.parse(event.ts);
        if (previous !== undefined && !Number.isNaN(ms)) {
          await sleep(Math.max(0, ms - previous) / replay);
        }
        if (closed) {
          return;
        }
        if (!Number.isNaN(ms)) {
          previous = ms;
        }
        events.push(event);
        broadcast(message("event", event));
      }
    })();
  }
  for (const timer of timers) {
    timer.unref();
  }

  const refuse = (res: ServerResponse, status: number, extra: Record<string, string> = {}): void => {
    res.writeHead(status, { ...BASE_HEADERS, "Content-Type": "text/plain; charset=utf-8", ...extra });
    res.end(`${status}\n`);
  };

  const stream = (req: IncomingMessage, res: ServerResponse): void => {
    res.writeHead(200, { ...BASE_HEADERS, "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive" });
    res.write(message("mode", { replay: replay ?? null, night: activeNight ?? null }));
    if (events.length > 0) {
      res.write(events.map((event) => message("event", event)).join(""));
    }
    if (replay === undefined) {
      const pid = events.at(-1)?.pid;
      res.write(message("liveness", { pid: pid ?? null, alive: pid === undefined ? null : pidAlive(pid) }));
    }
    clients.add(res);
    req.on("close", () => clients.delete(res));
  };

  const server: Server = createServer((req, res) => {
    if (!hostAllowed(req.headers.host)) {
      refuse(res, 403);
      return;
    }
    if (req.method !== "GET") {
      refuse(res, 405, { Allow: "GET" });
      return;
    }
    const url = req.url ?? "";
    let end = url.length;
    for (let i = 0; i < url.length; i += 1) {
      if (url[i] === "?" || url[i] === "#") {
        end = i;
        break;
      }
    }
    const path = url.slice(0, end);
    if (path === "/events") {
      stream(req, res);
      return;
    }
    const route = table.get(path);
    if (route === undefined) {
      refuse(res, 404);
      return;
    }
    readFile(route.file).then(
      (body) => {
        res.writeHead(200, { ...BASE_HEADERS, "Content-Type": route.type });
        res.end(body);
      },
      () => refuse(res, 404),
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    url: `http://${HOST}:${port}/`,
    async close() {
      closed = true;
      tail?.stop();
      for (const timer of timers) {
        clearInterval(timer);
      }
      for (const client of clients) {
        client.end();
      }
      clients.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
