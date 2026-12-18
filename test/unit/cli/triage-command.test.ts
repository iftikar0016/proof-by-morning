import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../../../src/cli/commands.js";
import type { Io } from "../../../src/cli/commands.js";
import { SourceAuthError, SourceConfigError, SourceUnavailableError } from "../../../src/ports/source-errors.js";
import type { GitHubPort } from "../../../src/ports/github.js";
import type { SonarPort } from "../../../src/ports/sonar.js";
import type { BugReport } from "../../../src/types.js";

function report(key: BugReport["key"], title: string, overrides: Partial<BugReport> = {}): BugReport {
  return { key, source: "github", url: `https://example.invalid/${key}`, title: { text: title, untrusted: true }, body: { text: "body", untrusted: true }, labels: [], createdAt: "2026-01-01T00:00:00Z", ...overrides };
}

function github(reports: readonly BugReport[] | Error): GitHubPort {
  return {
    listOpenIssues: () => (reports instanceof Error ? Promise.reject(reports) : Promise.resolve(reports)),
  } as unknown as GitHubPort;
}

function sonar(reports: readonly BugReport[]): SonarPort {
  return { listOpenIssues: () => Promise.resolve(reports), checkChange: () => Promise.reject(new Error("not used")) };
}

function listing(dir: string): string[] {
  return readdirSync(dir, { recursive: true }).map(String).sort();
}

let root: string;
let out: string[];
let err: string[];
const io: Io = { out: (line) => out.push(line), err: (line) => err.push(line) };

function writeConfig(overrides: Record<string, unknown> = {}, repoPath = "missing-clone"): string {
  const path = join(root, "pbm.config.json");
  writeFileSync(path, JSON.stringify({ target: { repoPath, github: { owner: "acme", repo: "app" } }, night: { maxBugs: 2 }, ...overrides }));
  return path;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pbm-triage-")));
  out = [];
  err = [];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("pbm triage", () => {
  it("prints the summary, the ranked list, the cut mark and the closing note, and writes nothing", async () => {
    const config = writeConfig();
    const before = listing(root);
    const reports = [
      report("gh-1", "first", { labels: ["priority:high"] }),
      report("gh-2", "second", { labels: ["priority:high"], createdAt: "2026-01-02T00:00:00Z" }),
      report("gh-3", "third"),
    ];
    const code = await main(["triage", "--config", config], {}, io, { sources: { github: github(reports), sonar: undefined } });
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out[0]).toContain("is missing: ranking without the file bonus");
    expect(out[1]).toBe("read 3 GitHub issue(s) and SonarQube disabled; 3 bug(s) after merging; the night would work on the first 2");
    expect(out[2]).toBe("1  score 30  gh-1  first");
    expect(out[3]).toBe("    label weight (+30)");
    const cut = out.findIndex((line) => line.startsWith("---- night.maxBugs = 2"));
    expect(out[cut - 1]).toBe("    label weight (+30)");
    expect(out[cut + 1]).toBe("3  score 0  gh-3  third");
    expect(out.at(-1)).toContain("Triage agent may still reorder");
    expect(listing(root)).toEqual(before);
  });

  it("counts both sources and names the other members of a merged bug", async () => {
    const config = writeConfig({ sources: { github: { enabled: false }, sonar: { enabled: true, organization: "o", projectKey: "p" } } });
    const sq = (key: BugReport["key"]): BugReport => report(key, `sonar ${key}`, { source: "sonar", sonar: { rule: "S1", severity: "MAJOR", file: "src/a.ts" } });
    const code = await main(["triage", "--config", config], {}, io, { sources: { github: undefined, sonar: sonar([sq("sq-a"), sq("sq-b")]) } });
    expect(code).toBe(0);
    expect(out).toContain("read GitHub disabled and 2 SonarQube issue(s); 1 bug(s) after merging; the night would work on the first 1");
    expect(out.some((line) => line.includes("sq-a (+ sq-b)"))).toBe(true);
  });

  it("does not ask SonarQube and does not say it was searched when readIssues is false", async () => {
    const config = writeConfig({ sources: { sonar: { enabled: true, readIssues: false, organization: "o", projectKey: "p" } } });
    const asked: SonarPort = { listOpenIssues: () => Promise.reject(new Error("SonarQube must not be asked")), checkChange: () => Promise.reject(new Error("not used")) };
    const code = await main(["triage", "--config", config], {}, io, { sources: { github: github([report("gh-1", "first")]), sonar: asked } });
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out).toContain("read 1 GitHub issue(s) and SonarQube not read; 1 bug(s) after merging; the night would work on the first 1");
    expect(out.join("\n")).not.toMatch(/SonarQube issue/);
  });

  it("ranks with the file bonus when the clone exists, and changes nothing in it", async () => {
    const clone = join(root, "clone");
    mkdirSync(clone);
    const git = (...args: string[]): void => {
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "maintenance.auto=false", ...args], { cwd: clone, stdio: "ignore", env: { PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
    };
    git("init", "-q", "-b", "main");
    mkdirSync(join(clone, "src"));
    writeFileSync(join(clone, "src", "a.ts"), "x");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    const config = writeConfig({}, "clone");
    const before = listing(root);
    const reports = [report("gh-1", "crash", { body: { text: "see src/a.ts", untrusted: true } })];
    const code = await main(["triage", "--config", config], {}, io, { sources: { github: github(reports), sonar: undefined } });
    expect(code).toBe(0);
    expect(out.some((line) => line.includes("missing"))).toBe(false);
    expect(out).toContain("    names a file of the repository (+10)");
    expect(listing(root)).toEqual(before);
  });

  it("cuts a title at 80 characters and cleans control characters, newlines and secrets", async () => {
    const config = writeConfig();
    const secret = "s3cr3t-value-0123456789";
    const title = `bad\u001b[31m\nline ${secret} ${"x".repeat(200)}`;
    const reports = [report("gh-1", title), report("gh-2", `${"y".repeat(100)}`)];
    const code = await main(["triage", "--config", config], { MY_API_KEY: secret }, io, { sources: { github: github(reports), sonar: undefined } });
    expect(code).toBe(0);
    for (const line of out) {
      expect(line).not.toContain(secret);
      expect(line).not.toContain("\u001b");
      expect(line).not.toContain("\n");
    }
    const first = out.find((line) => line.includes("gh-1"));
    expect(first).toContain("bad");
    expect(first?.split("gh-1  ")[1]?.length).toBeLessThanOrEqual(80);
    const second = out.find((line) => line.includes("gh-2"));
    expect(second?.endsWith(`  ${"y".repeat(80)}`)).toBe(true);
  });

  it("leaves out a bug with an open draft of ours and says so with the link, when a token is set", async () => {
    const config = writeConfig();
    const drafts = { listOpenPrs: () => Promise.resolve([{ number: 5, url: "https://github.com/acme/app/pull/5", headSha: "a", branch: "pbm/gh-1", body: "<!-- pbm:key=gh-1 night=n -->" }]) };
    const source = { ...github([report("gh-1", "first"), report("gh-2", "second")]), ...drafts } as unknown as GitHubPort;
    const code = await main(["triage", "--config", config], { GITHUB_TOKEN: "t" }, io, { sources: { github: source, sonar: undefined } });
    expect(code).toBe(0);
    expect(out).toContain("1 bug(s) left out: a draft pull request from an earlier night is still open: gh-1 https://github.com/acme/app/pull/5");
    expect(out.some((line) => line.includes("gh-1  first"))).toBe(false);
    expect(out.some((line) => line.includes("gh-2  second"))).toBe(true);
  });

  it("says it could not look for drafts when no token is set, and keeps every bug", async () => {
    const config = writeConfig();
    const code = await main(["triage", "--config", config], {}, io, { sources: { github: github([report("gh-1", "first")]), sonar: undefined } });
    expect(code).toBe(0);
    expect(out).toContain("could not look for draft pull requests from an earlier night: no GitHub token is set");
    expect(out.some((line) => line.includes("gh-1  first"))).toBe(true);
  });

  it.each([
    ["an auth error", new SourceAuthError("GitHub refused the token"), 5, "GitHub refused the token"],
    ["a config error", new SourceConfigError("repository acme/app does not exist"), 5, "repository acme/app does not exist"],
    ["an unavailable source", new SourceUnavailableError("GitHub answered 503"), 1, "GitHub answered 503"],
  ])("exits for %s with one line on stderr", async (_name, error, exitCode, text) => {
    const config = writeConfig();
    const before = listing(root);
    const code = await main(["triage", "--config", config], {}, io, { sources: { github: github(error), sonar: undefined } });
    expect(code).toBe(exitCode);
    expect(err).toEqual([`pbm: ${text}`]);
    expect(out).toEqual([]);
    expect(listing(root)).toEqual(before);
  });
});
