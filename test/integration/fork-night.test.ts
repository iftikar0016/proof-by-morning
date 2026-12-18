import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitCli } from "../../src/adapters/git-cli.js";
import { UnsafeGitInputError } from "../../src/adapters/git-names.js";
import { GitHubRest } from "../../src/adapters/github-rest.js";
import { loadConfig } from "../../src/config/load.js";
import { realProblems } from "../../src/night/real.js";
import { runSetup } from "../../src/night/tirion-settings.js";
import { buildFacts, renderReport } from "../../src/report/render.js";
import { resolveSystemExecutable } from "../../src/util/executables.js";
import { FAKE_TIRION } from "../helpers/fake-tirion.js";
import { closeLocalServers, json, recorder, serve } from "../helpers/local-http.js";
import { createPbmWorld } from "../helpers/pbm-world.js";
import type { PbmWorld } from "../helpers/pbm-world.js";
import { createTempRepo, git } from "../helpers/temp-repo.js";
import { useTempDirs } from "../helpers/tmp.js";

const tempDir = useTempDirs();
afterEach(closeLocalServers);

const TOKEN = "ghp_forkSECRET0123456789abcdefghij";
const KEYS = { GITHUB_TOKEN: TOKEN, ANTHROPIC_API_KEY: "sk-ant-test-0123456789abcdef", PBM_TIRION_PROVIDER_KEY: "tirion-localstandin-0123456789" };
const UPSTREAM = "https://github.com/cheeriojs/cheerio.git";
const FORK_URL = "https://github.com/me/cheerio.git";
const AT = "2020-01-01T00:00:00Z";

/** A `git` that does everything except `push` and `ls-remote`, which it records (all arguments) and ends. */
function writeFakeGit(dir: string, log: string): string {
  const real = resolveSystemExecutable("git");
  const path = join(dir, "fake-git");
  const script = `#!/bin/sh
sub=""
skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in
    -c) skip=1 ;;
    -*) ;;
    *) sub="$a"; break ;;
  esac
done
case "$sub" in
  push|ls-remote)
    { echo "SUB $sub"; for a in "$@"; do echo "ARG $a"; done; } >> '${log}'
    exit 0
    ;;
esac
exec '${real}' "$@"
`;
  writeFileSync(path, script, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

describe("git in a night with publish.github", () => {
  function make(token: string | undefined): { cli: GitCli; log: string; repo: string; root: string; sha: string } {
    const parent = tempDir();
    const repo = createTempRepo(parent);
    git(repo.path, ["remote", "add", "origin", UPSTREAM]);
    const log = join(parent, "git-calls.log");
    const root = join(parent, "worktrees");
    const cli = new GitCli({
      repoPath: repo.path,
      worktreeRoot: root,
      gitPath: writeFakeGit(parent, log),
      helperDir: join(parent, ".pbm"),
      github: { owner: "cheeriojs", repo: "cheerio" },
      publishTo: { owner: "me", repo: "cheerio" },
      credentials: () => token,
    });
    return { cli, log, repo: repo.path, root, sha: repo.sha };
  }

  it("lists and pushes to the explicit url of the fork, never to origin or the target repository", async () => {
    const w = make(TOKEN);
    const dir = join(w.root, "a");
    await w.cli.freshWorktree(dir, w.sha);
    writeFileSync(join(dir, "extra.txt"), "x\n");
    const sha = await w.cli.commit(dir, "msg\n", AT);
    expect(await w.cli.pushBranch(dir, "pbm/gh-1", sha)).toBe("pushed");
    expect(await w.cli.remoteBranchSha("main")).toBeUndefined();
    const lines = readFileSync(w.log, "utf8").split("\n").filter((line) => line !== "");
    expect(lines.filter((line) => line.startsWith("SUB "))).toEqual(["SUB ls-remote", "SUB push", "SUB ls-remote"]);
    const args = lines.filter((line) => line.startsWith("ARG "));
    expect(args.filter((line) => line === `ARG ${FORK_URL}`)).toHaveLength(3);
    for (const line of args) {
      expect(line).not.toBe("ARG origin");
      expect(line.toLowerCase()).not.toContain("cheeriojs");
      expect(line).not.toContain(TOKEN);
    }
    expect(readFileSync(join(w.repo, ".git", "config"), "utf8")).not.toContain("me/cheerio");
    expect(git(w.repo, ["remote"]).trim()).toBe("origin");
  });

  it("refuses to push or list without the token, and calls nothing", async () => {
    const w = make(undefined);
    const dir = join(w.root, "a");
    await w.cli.freshWorktree(dir, w.sha);
    await expect(w.cli.pushBranch(dir, "pbm/gh-1", w.sha)).rejects.toBeInstanceOf(UnsafeGitInputError);
    await expect(w.cli.remoteBranchSha("main")).rejects.toBeInstanceOf(UnsafeGitInputError);
    expect(existsSync(w.log)).toBe(false);
  });

  it("refuses a publish repository that is not a plain owner and name", () => {
    const parent = tempDir();
    const repo = createTempRepo(parent);
    for (const publishTo of [{ owner: "me/x", repo: "r" }, { owner: "me", repo: "r?x" }, { owner: "", repo: "r" }]) {
      expect(() => new GitCli({ repoPath: repo.path, worktreeRoot: join(parent, "w"), github: { owner: "o", repo: "r" }, publishTo, credentials: () => TOKEN })).toThrow(UnsafeGitInputError);
    }
  });
});

describe("GitHubRest in a night with publish.github", () => {
  async function start(): Promise<{ gh: GitHubRest; seen: { method: string; path: string; body: unknown }[] }> {
    const seen: { method: string; path: string; body: unknown }[] = [];
    const { origin } = await serve((req, res) => {
      void (async () => {
        const path = new URL(req.url ?? "", "http://fake").pathname;
        const text = req.method === "POST" ? await readBody(req) : "";
        seen.push({ method: req.method ?? "", path, body: text === "" ? undefined : (JSON.parse(text) as unknown) });
        if (req.method === "POST" && path === "/repos/me/cheerio/pulls") {
          json(res, 201, { number: 3, html_url: "https://github.com/me/cheerio/pull/3", draft: true });
        } else if (req.method === "POST") {
          json(res, 200, []);
        } else if (path === "/repos/cheeriojs/cheerio/issues") {
          json(res, 200, [{ number: 5410, title: "t", body: "b", labels: ["bug"], created_at: "2026-01-01T00:00:00Z" }]);
        } else {
          json(res, 200, []);
        }
      })();
    });
    const gh = new GitHubRest({ owner: "cheeriojs", repo: "cheerio", publish: { owner: "me", repo: "cheerio" }, token: TOKEN, baseUrl: origin, sleep: recorder().sleep });
    return { gh, seen };
  }

  function readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve) => {
      let text = "";
      req.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
      req.on("end", () => resolve(text));
    });
  }

  it("reads issues from the target and opens the pull request inside the fork, from its own branch to its own base", async () => {
    const { gh, seen } = await start();
    const reports = await gh.listOpenIssues({ labels: [], max: 5 });
    expect(reports.map((r) => r.url)).toEqual(["https://github.com/cheeriojs/cheerio/issues/5410"]);
    expect(await gh.findOpenPrByHead("pbm/gh-5410")).toBeUndefined();
    const opened = await gh.openDraftPr({ branch: "pbm/gh-5410", base: "main", title: "t", body: "<!-- pbm:key=gh-5410 night=n -->\n\nb", labels: ["proof-by-morning"], headSha: "a".repeat(40) });
    expect(opened.url).toBe("https://github.com/me/cheerio/pull/3");
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      "GET /repos/cheeriojs/cheerio/issues",
      "GET /repos/me/cheerio/pulls",
      "POST /repos/me/cheerio/pulls",
      "POST /repos/me/cheerio/issues/3/labels",
    ]);
    const post = seen[2]?.body as Record<string, unknown>;
    expect(post["head"]).toBe("pbm/gh-5410");
    expect(post["base"]).toBe("main");
    expect(JSON.stringify(seen.filter((s) => s.method === "POST"))).not.toContain("cheeriojs");
  });
});

describe("start checks with publish.github", () => {
  function worldOf(config: Record<string, unknown>): PbmWorld {
    const world = createPbmWorld(tempDir(), {
      config: { tirion: { command: FAKE_TIRION, home: "tirion-home", timeoutMinutes: 1 }, ...config },
      prepareRepo: (repo) => git(repo, ["remote", "set-url", "origin", "https://github.com/someone/demo.git"]),
    });
    runSetup(loadConfig(world.configPath).config, { force: false });
    return world;
  }

  const env = (world: PbmWorld): NodeJS.ProcessEnv => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: world.root, ...KEYS });

  async function problems(world: PbmWorld, answer: (path: string) => { status: number; body: unknown }): Promise<{ lines: string[]; paths: string[] }> {
    const paths: string[] = [];
    const { origin } = await serve((req, res) => {
      const path = new URL(req.url ?? "", "http://fake").pathname;
      paths.push(path);
      const a = answer(path);
      json(res, a.status, a.body);
    });
    const lines = await realProblems(loadConfig(world.configPath).config, env(world), { allowLocalTests: true, urls: { github: origin } });
    return { lines, paths };
  }

  const FORK = { owner: "me", repo: "demo" };
  const good = (path: string): { status: number; body: unknown } =>
    path === "/repos/me/demo" ? { status: 200, body: { permissions: { push: true } } } : { status: 200, body: { name: "main" } };

  it("passes when the fork is reachable, can be pushed to and has the base branch", async () => {
    const world = worldOf({ publish: { mode: "draft-pr", github: FORK } });
    const { lines, paths } = await problems(world, good);
    expect(lines).toEqual([]);
    expect(paths).toEqual(["/repos/me/demo", "/repos/me/demo/branches/main"]);
  });

  it("refuses a fork that cannot be reached, one the token cannot push to, and one without the base branch", async () => {
    const world = worldOf({ publish: { mode: "draft-pr", github: FORK } });
    expect((await problems(world, () => ({ status: 404, body: {} }))).lines).toEqual(["publish.github me/demo is not reachable with the token"]);
    expect((await problems(world, () => ({ status: 200, body: { permissions: { push: false } } }))).lines).toEqual(["the token cannot push to publish.github me/demo"]);
    expect((await problems(world, (path) => (path === "/repos/me/demo" ? good(path) : { status: 404, body: {} }))).lines).toEqual(["the base branch main does not exist in publish.github me/demo"]);
  });

  it("refuses the target repository as the fork, without asking GitHub", async () => {
    const world = worldOf({ publish: { mode: "draft-pr", github: { owner: "Someone", repo: "demo" } } });
    const { lines, paths } = await problems(world, good);
    expect(lines).toEqual(["publish.github is the same repository as target.github: leave publish.github out"]);
    expect(paths).toEqual([]);
  });

  it("makes no call in dry-run", async () => {
    const world = worldOf({ publish: { mode: "dry-run", github: FORK } });
    const { lines, paths } = await problems(world, () => ({ status: 500, body: {} }));
    expect(lines).toEqual([]);
    expect(paths).toEqual([]);
  });
});

describe("the report of a fork night", () => {
  it("says once, near the top, where the pull requests are", () => {
    const world = createPbmWorld(tempDir(), { config: {} });
    const config = loadConfig(world.configPath).config;
    const ledger = {
      nightId: "n1",
      mode: "real",
      phase: "done",
      startedAt: AT,
      backlog: [],
      bugs: {},
      counters: { tirionCalls: 0, agentCalls: 0, prsOpened: 0, spendUsd: { agents: 0, tirion: 0, tirionUnmeasuredCalls: 0 } },
    } as unknown as Parameters<typeof buildFacts>[0];
    const target = `${config.target.github.owner}/${config.target.github.repo}`;
    const fork = buildFacts(ledger, [], undefined, { fork: { publish: "me/cheerio", target } });
    const text = renderReport(fork, { questionPaths: {} });
    const line = `Pull requests were opened in me/cheerio, a fork; nothing was sent to ${target}.`;
    expect(text.split(line)).toHaveLength(2);
    expect(text.indexOf(line)).toBeLessThan(text.indexOf("## Summary"));
    expect(renderReport(buildFacts(ledger, []), { questionPaths: {} })).not.toContain("a fork");
  });
});
