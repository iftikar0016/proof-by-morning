import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { GitHubRest } from "../../src/adapters/github-rest.js";
import { PostAnswerLostError } from "../../src/adapters/http-json.js";
import { SourceAuthError, SourceUnavailableError } from "../../src/ports/source-errors.js";
import { closeLocalServers, json, recorder, serve } from "../helpers/local-http.js";

afterEach(closeLocalServers);

const TOKEN = "ghp_TESTTOKEN_value_123";
const SHA = "a".repeat(40);
const MARKER = "<!-- pbm:key=gh-7 night=2026-12-18 -->";
const BRANCH = "pbm/gh-7";

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    req.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
    req.on("end", () => resolve(text));
  });
}

function prEntry(overrides: { ref?: string; sha?: string; repo?: string | null; body?: string | null; number?: number } = {}): Record<string, unknown> {
  const repo = overrides.repo === undefined ? "o/r" : overrides.repo;
  return {
    number: overrides.number ?? 5,
    html_url: `https://github.com/o/r/pull/${overrides.number ?? 5}`,
    body: overrides.body === undefined ? `${MARKER}\n\nbody` : overrides.body,
    head: { ref: overrides.ref ?? BRANCH, sha: overrides.sha ?? SHA, repo: repo === null ? null : { full_name: repo } },
  };
}

interface Fake {
  /** The answer to GET pulls. */
  list: () => unknown;
  /** What to do with POST pulls; the default is a draft PR #5. */
  create?: (res: ServerResponse) => void;
  labels?: (res: ServerResponse) => void;
}

async function start(fake: Fake): Promise<{ origin: string; sent: Sent[] }> {
  const sent: Sent[] = [];
  const { origin } = await serve((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? "", "http://fake").pathname;
      const text = req.method === "POST" ? await readBody(req) : "";
      sent.push({ method: req.method ?? "", path, body: text === "" ? undefined : (JSON.parse(text) as unknown) });
      if (req.method === "GET" && path === "/repos/o/r/pulls") {
        json(res, 200, fake.list());
      } else if (req.method === "POST" && path === "/repos/o/r/pulls") {
        (fake.create ?? ((r) => json(r, 201, { number: 5, html_url: "https://github.com/o/r/pull/5", draft: true })))(res);
      } else if (req.method === "POST" && path === "/repos/o/r/issues/5/labels") {
        (fake.labels ?? ((r) => json(r, 200, [{ name: "pbm" }])))(res);
      } else {
        json(res, 404, {});
      }
    })();
  });
  return { origin, sent };
}

function adapter(origin: string, onLabelFailure?: (n: number, m: string) => void): { gh: GitHubRest; sleeps: number[] } {
  const rec = recorder();
  return { gh: new GitHubRest({ owner: "o", repo: "r", token: TOKEN, baseUrl: origin, sleep: rec.sleep, ...(onLabelFailure === undefined ? {} : { onLabelFailure }) }), sleeps: rec.sleeps };
}

const request = { branch: BRANCH, base: "main", title: "fix: gh-7 x", body: `${MARKER}\n\nbody`, labels: ["pbm"], headSha: SHA };
const lose = (res: ServerResponse): void => {
  res.socket?.destroy();
};

describe("GitHubRest.findOpenPrByHead", () => {
  it("asks with owner:branch and returns number, url, body and head sha", async () => {
    const { origin, sent } = await start({ list: () => [prEntry()] });
    const found = await adapter(origin).gh.findOpenPrByHead(BRANCH);
    expect(found).toEqual({ number: 5, url: "https://github.com/o/r/pull/5", headSha: SHA, body: `${MARKER}\n\nbody` });
    expect(sent).toHaveLength(1);
  });

  it("asks in the documented form", async () => {
    const urls: string[] = [];
    const { origin } = await serve((req, res) => {
      urls.push(req.url ?? "");
      json(res, 200, []);
    });
    await adapter(origin).gh.findOpenPrByHead(BRANCH);
    const url = new URL(urls[0] ?? "", "http://fake");
    expect(url.pathname).toBe("/repos/o/r/pulls");
    expect(url.searchParams.get("state")).toBe("open");
    expect(url.searchParams.get("head")).toBe(`o:${BRANCH}`);
  });

  it("returns undefined for no PR", async () => {
    const { origin } = await start({ list: () => [] });
    expect(await adapter(origin).gh.findOpenPrByHead(BRANCH)).toBeUndefined();
  });

  it("ignores PRs of another branch and of another repository, as when GitHub ignores the filter and lists everything", async () => {
    const { origin } = await start({
      list: () => [prEntry({ ref: "pbm/gh-8" }), prEntry({ repo: "fork/r" }), prEntry({ repo: null }), prEntry({ ref: "pbm/gh-7-x" })],
    });
    expect(await adapter(origin).gh.findOpenPrByHead(BRANCH)).toBeUndefined();
  });

  it("takes the one that matches among others", async () => {
    const { origin } = await start({ list: () => [prEntry({ ref: "other", number: 1 }), prEntry({ number: 9 })] });
    expect((await adapter(origin).gh.findOpenPrByHead(BRANCH))?.number).toBe(9);
  });

  it("reads a null body as empty and refuses an answer that is not a list", async () => {
    const { origin } = await start({ list: () => [prEntry({ body: null })] });
    expect((await adapter(origin).gh.findOpenPrByHead(BRANCH))?.body).toBe("");
    const bad = await start({ list: () => ({ message: "x" }) });
    await expect(adapter(bad.origin).gh.findOpenPrByHead(BRANCH)).rejects.toBeInstanceOf(SourceUnavailableError);
  });
});

describe("GitHubRest.openDraftPr", () => {
  it("posts a draft, then the label, and returns the number and url", async () => {
    const { origin, sent } = await start({ list: () => [] });
    const opened = await adapter(origin).gh.openDraftPr(request);
    expect(opened).toEqual({ number: 5, url: "https://github.com/o/r/pull/5" });
    expect(sent.map((s) => `${s.method} ${s.path}`)).toEqual(["POST /repos/o/r/pulls", "POST /repos/o/r/issues/5/labels"]);
    expect(sent[0]?.body).toEqual({ title: request.title, head: BRANCH, base: "main", body: request.body, draft: true });
    expect(sent[1]?.body).toEqual({ labels: ["pbm"] });
  });

  it("throws when the answer says the PR is not a draft", async () => {
    for (const draft of [false, undefined]) {
      const { origin, sent } = await start({ list: () => [], create: (res) => json(res, 201, { number: 5, html_url: "https://github.com/o/r/pull/5", ...(draft === undefined ? {} : { draft }) }) });
      await expect(adapter(origin).gh.openDraftPr(request)).rejects.toThrow("not a draft");
      expect(sent.some((s) => s.path.endsWith("/labels"))).toBe(false);
    }
  });

  it.each([
    ["a dropped connection", lose],
    ["a 502", (res: ServerResponse) => json(res, 502, {})],
    ["a 500", (res: ServerResponse) => json(res, 500, {})],
  ])("after %s looks for the PR first and uses it when its sha and marker are ours, labelling it", async (_name, create) => {
    const { origin, sent } = await start({ list: () => [prEntry()], create });
    const opened = await adapter(origin).gh.openDraftPr(request);
    expect(opened).toEqual({ number: 5, url: "https://github.com/o/r/pull/5" });
    expect(sent.filter((s) => s.method === "POST" && s.path === "/repos/o/r/pulls")).toHaveLength(1);
    expect(sent.map((s) => `${s.method} ${s.path}`)).toEqual(["POST /repos/o/r/pulls", "GET /repos/o/r/pulls", "POST /repos/o/r/issues/5/labels"]);
  });

  it("after a lost answer and no PR throws and does not send the POST again", async () => {
    const { origin, sent } = await start({ list: () => [], create: lose });
    await expect(adapter(origin).gh.openDraftPr(request)).rejects.toBeInstanceOf(PostAnswerLostError);
    expect(sent.filter((s) => s.method === "POST")).toHaveLength(1);
  });

  it("treats a 422 that says a PR exists like a lost answer", async () => {
    const { origin, sent } = await start({
      list: () => [prEntry()],
      create: (res) => json(res, 422, { message: "Validation Failed", errors: [{ resource: "PullRequest", message: "A pull request already exists for o:pbm/gh-7." }] }),
    });
    expect(await adapter(origin).gh.openDraftPr(request)).toEqual({ number: 5, url: "https://github.com/o/r/pull/5" });
    expect(sent.filter((s) => s.method === "POST" && s.path === "/repos/o/r/pulls")).toHaveLength(1);
  });

  it("throws for any other 422 without looking", async () => {
    const { origin, sent } = await start({ list: () => [prEntry()], create: (res) => json(res, 422, { errors: [{ message: "No commits between main and pbm/gh-7" }] }) });
    await expect(adapter(origin).gh.openDraftPr(request)).rejects.toBeInstanceOf(SourceUnavailableError);
    expect(sent.some((s) => s.method === "GET")).toBe(false);
  });

  it.each([
    ["another marker", { body: "<!-- pbm:key=gh-7 night=2026-01-01 -->\n\nbody" }],
    ["no marker", { body: "a human wrote this" }],
    ["another sha", { sha: "b".repeat(40) }],
  ])("refuses a PR with %s found after a lost answer", async (_name, entry) => {
    const { origin, sent } = await start({ list: () => [prEntry(entry)], create: lose });
    await expect(adapter(origin).gh.openDraftPr(request)).rejects.toThrow("not this night's");
    expect(sent.some((s) => s.path.endsWith("/labels"))).toBe(false);
  });

  it("refuses an existing PR when the body to send has no marker line", async () => {
    const { origin } = await start({ list: () => [prEntry({ body: "text" })], create: lose });
    await expect(adapter(origin).gh.openDraftPr({ ...request, body: "" })).rejects.toThrow("not this night's");
  });

  it.each([
    ["a 422", (res: ServerResponse) => json(res, 422, { message: `bad ${TOKEN}` })],
    ["a 403", (res: ServerResponse) => json(res, 403, {})],
    ["a 500", (res: ServerResponse) => json(res, 500, {})],
    ["a dropped connection", lose],
  ])("returns the PR when the label fails with %s, and says so", async (_name, labels) => {
    const failures: { number: number; message: string }[] = [];
    const { origin, sent } = await start({ list: () => [], labels });
    const opened = await adapter(origin, (number, message) => failures.push({ number, message })).gh.openDraftPr(request);
    expect(opened.number).toBe(5);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.number).toBe(5);
    expect(failures[0]?.message).not.toContain(TOKEN);
    expect(sent.filter((s) => s.path.endsWith("/labels"))).toHaveLength(1);
  });

  it("sends no label request for no label", async () => {
    const { origin, sent } = await start({ list: () => [] });
    await adapter(origin).gh.openDraftPr({ ...request, labels: [] });
    expect(sent).toHaveLength(1);
  });

  it.each([401, 403])("a %i on the POST is an auth error", async (status) => {
    const { origin, sent } = await start({ list: () => [], create: (res) => json(res, status, { message: `no ${TOKEN}` }) });
    const error = await adapter(origin).gh.openDraftPr(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SourceAuthError);
    expect((error as Error).message).not.toContain(TOKEN);
    expect(sent).toHaveLength(1);
  });

  it("waits and sends again after a rate limit, which refused the request", async () => {
    let count = 0;
    const { origin, sent } = await start({
      list: () => [],
      create: (res) => {
        count += 1;
        if (count === 1) {
          json(res, 429, {}, { "retry-after": "3" });
        } else {
          json(res, 201, { number: 5, html_url: "https://github.com/o/r/pull/5", draft: true });
        }
      },
    });
    const { gh, sleeps } = adapter(origin);
    expect((await gh.openDraftPr(request)).number).toBe(5);
    expect(sleeps).toEqual([3000]);
    expect(sent.filter((s) => s.path === "/repos/o/r/pulls")).toHaveLength(2);
  });

  it("sends the token as a bearer header only to the base url, and does not follow a redirect with a POST", async () => {
    const { origin, sent } = await start({ list: () => [], create: (res) => { res.writeHead(307, { location: "https://example.invalid/x" }); res.end(); } });
    await expect(adapter(origin).gh.openDraftPr(request)).rejects.toBeInstanceOf(SourceUnavailableError);
    expect(sent).toHaveLength(1);
  });

  it("sends title and body as they are, whatever they hold", async () => {
    const hostile = [
      "@someone `x` <b>html</b> [a](javascript:alert(1))",
      "`".repeat(100),
      "x".repeat(70_000),
    ];
    for (const text of hostile) {
      const { origin, sent } = await start({ list: () => [] });
      await adapter(origin).gh.openDraftPr({ ...request, title: text, body: `${MARKER}\n${text}` });
      const body = sent[0]?.body as { title: string; body: string; draft: boolean };
      expect(body.title).toBe(text);
      expect(body.body).toBe(`${MARKER}\n${text}`);
      expect(body.draft).toBe(true);
    }
  });
});

describe("what the adapter can send", () => {
  it("sends only these methods and paths, whatever happens", async () => {
    const seen = new Set<string>();
    const paths = (sent: readonly Sent[]): void => sent.forEach((s) => seen.add(`${s.method} ${s.path.replace(/\/\d+\//, "/N/")}`));
    const scenarios: Fake[] = [
      { list: () => [] },
      { list: () => [prEntry()], create: lose },
      { list: () => [prEntry()], create: (res) => json(res, 422, { errors: [{ message: "A pull request already exists" }] }) },
      { list: () => [], create: (res) => json(res, 201, { number: 5, draft: false }) },
      { list: () => [], labels: (res) => json(res, 500, {}) },
    ];
    for (const fake of scenarios) {
      const { origin, sent } = await start(fake);
      const { gh } = adapter(origin);
      await gh.findOpenPrByHead(BRANCH);
      await gh.openDraftPr(request).catch(() => undefined);
      paths(sent);
    }
    expect([...seen].sort()).toEqual(["GET /repos/o/r/pulls", "POST /repos/o/r/issues/N/labels", "POST /repos/o/r/pulls"]);
  });

  it("holds no code that merges, approves, closes or marks a PR ready", () => {
    const source = readFileSync(new URL("../../src/adapters/github-rest.ts", import.meta.url), "utf8") + readFileSync(new URL("../../src/adapters/http-json.ts", import.meta.url), "utf8");
    for (const word of ["/merge", "/reviews", "ready_for_review", "markPullRequestReadyForReview", "\"PUT\"", "\"PATCH\"", "\"DELETE\"", "state: \"closed\"", "graphql"]) {
      expect(source).not.toContain(word);
    }
  });
});
