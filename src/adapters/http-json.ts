// The one GET both issue adapters use (task 11, SPEC 9.3). The token goes only to `baseUrl`: a redirect is followed only to the
// same origin, and never with a request to another host. Every error names the service, the path and the status; none of
// them carries a header, the token or the body of an answer.
import { setTimeout as delay } from "node:timers/promises";
import { SourceAuthError, SourceConfigError, SourceUnavailableError } from "../ports/source-errors.js";

/** An answer over this many bytes is refused. */
export const MAX_ANSWER_BYTES = 20 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
/** The waits before the second, third and fourth request. */
const RETRY_DELAYS_MS: readonly number[] = [1_000, 4_000, 16_000];
/** A `Retry-After` longer than this ends the request at once. */
const MAX_RETRY_AFTER_MS = 60_000;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 307, 308]);

export interface JsonSource {
  /** Named in every error message, for example `GitHub`. */
  readonly service: string;
  /** An origin such as `https://api.github.com`. Set in code, never from the config or the environment. */
  readonly baseUrl: string;
  /** Sent as `Authorization: Bearer` to `baseUrl` only. */
  readonly token?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Per request, from the start of the request to the end of the answer. Default 30 s. */
  readonly timeoutMs?: number;
}

export type JsonQuery = Readonly<Record<string, string | number>>;

type Outcome =
  | { readonly kind: "answer"; readonly body: unknown; readonly status: number }
  | { readonly kind: "retry"; readonly why: string; readonly limited: boolean; readonly retryAfterMs?: number | undefined };

/** What a POST sends: a JSON body, once. */
interface Post {
  readonly body: string;
}

/**
 * A POST was sent and its answer was lost (no answer, a time limit, a 5xx, an answer cut short): the server may or may not have
 * acted. The request is never sent again here; the caller must look at what exists first.
 */
export class PostAnswerLostError extends SourceUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = "PostAnswerLostError";
  }
}

/**
 * POST `body` as JSON to `path`, once. A rate limit (429, or a 403 that says so) means the request was refused, so it is sent
 * again after the wait, as `getJson` does; any other fault that leaves the result unknown throws `PostAnswerLostError`. Answers
 * 2xx and 422 are returned with their status; the rest throws as in `getJson`. A redirect is never followed.
 */
export async function postJson(source: JsonSource, path: string, body: unknown): Promise<{ readonly status: number; readonly body: unknown }> {
  const url = new URL(path, source.baseUrl);
  const post: Post = { body: JSON.stringify(body) };
  const sleep = source.sleep ?? ((ms: number) => delay(ms));
  let attempt = 0;
  let outcome = await send(source, url, url.pathname, post);
  while (outcome.kind === "retry") {
    if (!outcome.limited) {
      throw new PostAnswerLostError(`${source.service} ${url.pathname} was sent, but the answer was lost: ${outcome.why}`);
    }
    if (attempt >= RETRY_DELAYS_MS.length) {
      throw new SourceUnavailableError(`${source.service} ${url.pathname} was rate limited after ${attempt + 1} requests`);
    }
    await sleep(outcome.retryAfterMs ?? RETRY_DELAYS_MS[attempt] ?? 0);
    attempt += 1;
    outcome = await send(source, url, url.pathname, post);
  }
  return { status: outcome.status, body: outcome.body };
}

/**
 * GET `path` on `source.baseUrl` with `query`, retried as task 11 says (four requests in all). Returns the parsed body,
 * not yet checked: the caller checks it with zod. Throws `SourceUnavailableError`, `SourceAuthError` or `SourceConfigError`.
 */
export async function getJson(source: JsonSource, path: string, query: JsonQuery = {}): Promise<unknown> {
  const url = new URL(path, source.baseUrl);
  const shown = url.pathname;
  for (const [name, value] of Object.entries(query)) {
    url.searchParams.set(name, String(value));
  }
  const sleep = source.sleep ?? ((ms: number) => delay(ms));
  let attempt = 0;
  let outcome = await send(source, url, shown);
  while (outcome.kind === "retry") {
    if (attempt >= RETRY_DELAYS_MS.length) {
      throw new SourceUnavailableError(`${source.service} ${shown} did not answer after ${attempt + 1} requests: ${outcome.why}`);
    }
    await sleep(outcome.retryAfterMs ?? RETRY_DELAYS_MS[attempt] ?? 0);
    attempt += 1;
    outcome = await send(source, url, shown);
  }
  return outcome.body;
}

async function send(source: JsonSource, first: URL, path: string, post?: Post): Promise<Outcome> {
  const label = `${source.service} ${path}`;
  const origin = new URL(source.baseUrl).origin;
  let url = first;
  let followed = false;
  for (;;) {
    let response: Response;
    try {
      response = await (source.fetch ?? fetch)(url, requestInit(source, post));
    } catch (error) {
      return { kind: "retry", why: `no answer (${faultName(error)})`, limited: false };
    }
    if (!REDIRECT_STATUSES.has(response.status)) {
      return answerOf(response, label, post !== undefined);
    }
    await discard(response);
    if (post !== undefined) {
      throw new SourceUnavailableError(`${label} answered ${response.status}: a POST is not sent anywhere else`);
    }
    const location = response.headers.get("location");
    if (location === null) {
      throw new SourceUnavailableError(`${label} answered ${response.status} without a location`);
    }
    let target: URL;
    try {
      target = new URL(location, url);
    } catch {
      throw new SourceUnavailableError(`${label} answered ${response.status} with a location that is not a URL`);
    }
    if (target.origin !== origin) {
      throw new SourceConfigError(`${label} moved to another host (${response.status}); the request was not sent there`);
    }
    if (followed) {
      throw new SourceUnavailableError(`${label} redirected more than once`);
    }
    followed = true;
    url = target;
  }
}

async function answerOf(response: Response, label: string, isPost: boolean): Promise<Outcome> {
  const status = response.status;
  const hasRetryAfter = response.headers.get("retry-after") !== null;
  const retryAfter = retryAfterMs(response.headers.get("retry-after"));
  const rateLimited = status === 429 || (status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || hasRetryAfter));
  if (status === 401 || (status === 403 && !rateLimited)) {
    await discard(response);
    throw new SourceAuthError(`${label} refused the token (${status})`);
  }
  if (status === 404) {
    await discard(response);
    throw new SourceConfigError(`${label} was not found (404): the repository or project does not exist, or the token cannot see it`);
  }
  if (status === 410) {
    await discard(response);
    throw new SourceConfigError(`${label} answered 410 (gone): issues are switched off for it`);
  }
  if (isPost && !rateLimited && status >= 500) {
    await discard(response);
    return { kind: "retry", why: `server error (${status})`, limited: false };
  }
  if (rateLimited || status >= 500) {
    await discard(response);
    if (retryAfter !== undefined && retryAfter > MAX_RETRY_AFTER_MS) {
      throw new SourceUnavailableError(`${label} asked to wait ${Math.ceil(retryAfter / 1000)} s (${status}); not waiting that long`);
    }
    return { kind: "retry", why: rateLimited ? `rate limited (${status})` : `server error (${status})`, limited: rateLimited, retryAfterMs: retryAfter };
  }
  if (isPost && status === 422) {
    return { kind: "answer", status, body: await readAnswer(response, label) };
  }
  if (status < 200 || status > 299) {
    await discard(response);
    throw new SourceUnavailableError(`${label} answered ${status}`);
  }
  try {
    return { kind: "answer", status, body: await readAnswer(response, label) };
  } catch (error) {
    if (error instanceof SourceUnavailableError) {
      throw error;
    }
    return { kind: "retry", why: `answer cut short (${faultName(error)})`, limited: false };
  }
}

async function readAnswer(response: Response, label: string): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_ANSWER_BYTES) {
    await discard(response);
    throw tooLarge(label);
  }
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader();
  if (reader === undefined) {
    throw new SourceUnavailableError(`${label} answered with no body`);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let next = await reader.read();
  while (!next.done) {
    total += next.value.byteLength;
    if (total > MAX_ANSWER_BYTES) {
      await reader.cancel();
      throw tooLarge(label);
    }
    chunks.push(next.value);
    next = await reader.read();
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SourceUnavailableError(`${label} answered with something that is not JSON`);
  }
}

function tooLarge(label: string): SourceUnavailableError {
  return new SourceUnavailableError(`${label} answered with more than ${MAX_ANSWER_BYTES / (1024 * 1024)} MB`);
}

function requestInit(source: JsonSource, post?: Post): RequestInit {
  const headers: Record<string, string> = { accept: "application/json", "user-agent": "proof-by-morning", ...source.headers };
  if (post !== undefined) {
    headers["content-type"] = "application/json";
  }
  if (source.token !== undefined && source.token !== "") {
    headers["authorization"] = `Bearer ${source.token}`;
  }
  const signal = AbortSignal.timeout(source.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  return post === undefined ? { method: "GET", redirect: "manual", headers, signal } : { method: "POST", redirect: "manual", headers, body: post.body, signal };
}

/** `Retry-After` in seconds, as milliseconds; undefined when absent or not a whole number of seconds. */
function retryAfterMs(value: string | null): number | undefined {
  if (value === null || value.trim() === "") {
    return undefined;
  }
  const seconds = Number(value);
  return Number.isInteger(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

/** The error's name and, when it has one, the system code of the error or of its cause: never the message. */
function faultName(error: unknown): string {
  const name = error instanceof Error ? error.name : "error";
  const code = codeOf(error) ?? codeOf(error instanceof Error ? error.cause : undefined);
  return code === undefined ? name : `${name} ${code}`;
}

function codeOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const code = (value as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}
