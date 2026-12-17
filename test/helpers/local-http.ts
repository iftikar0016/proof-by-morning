// A local HTTP server for the issue-source tests (no network): each test starts its own on port 0 and gets every request.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from "node:http";

export type Handler = (req: IncomingMessage, res: ServerResponse, count: number) => void;

export interface Seen {
  /** The request target as sent, query included. */
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
}

export interface LocalServer {
  readonly origin: string;
  readonly seen: Seen[];
}

const servers: Server[] = [];

/** Closes every server started by `serve`; call it from `afterEach`. */
export async function closeLocalServers(): Promise<void> {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export async function serve(handler: Handler): Promise<LocalServer> {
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

export function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

/** Records the waits the adapters ask for, instead of waiting. */
export function recorder(): { readonly sleeps: number[]; readonly sleep: (ms: number) => Promise<void> } {
  const sleeps: number[] = [];
  return {
    sleeps,
    sleep: (ms: number) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  };
}
