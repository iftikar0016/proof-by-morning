import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadFakeBacklog, DEFAULT_BACKLOG } from "../../../src/fakes/backlog.js";
import { VirtualClock } from "../../../src/fakes/clock.js";
import { FakeHealth } from "../../../src/fakes/health.js";
import { assertLocalOrigin, prepareFakePorts } from "../../../src/fakes/index.js";
import { configSchema } from "../../../src/config/schema.js";
import { addBareRemote, createTempRepo, git } from "../../helpers/temp-repo.js";
import { useTempDirs } from "../../helpers/tmp.js";

const tempDir = useTempDirs();

describe("VirtualClock", () => {
  it("moves time by what was slept, at once", async () => {
    const clock = new VirtualClock();
    const before = clock.now();
    await clock.sleep(3_600_000);
    expect(clock.now() - before).toBeGreaterThanOrEqual(3_600_000);
    expect(clock.slept).toBe(3_600_000);
  });

  it("refuses to sleep when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(new VirtualClock().sleep(10, controller.signal)).rejects.toThrow();
  });
});

describe("FakeHealth", () => {
  it("passes without a script and follows a script, then passes", async () => {
    expect((await new FakeHealth().check()).ok).toBe(true);
    const health = new FakeHealth([false, true, false]);
    expect([(await health.check()).ok, (await health.check()).ok, (await health.check()).ok, (await health.check()).ok]).toEqual([false, true, false, true]);
    expect(health.asked).toBe(4);
  });

  it("reads a script file and refuses a bad one", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "ok.json"), "[false, true]");
    writeFileSync(join(dir, "bad.json"), '["no"]');
    writeFileSync(join(dir, "worse.json"), "{");
    expect(FakeHealth.fromFile(join(dir, "ok.json"))).toBeInstanceOf(FakeHealth);
    expect(() => FakeHealth.fromFile(join(dir, "bad.json"))).toThrow(/list of true and false/);
    expect(() => FakeHealth.fromFile(join(dir, "worse.json"))).toThrow(/could not be read as JSON/);
  });
});

describe("loadFakeBacklog", () => {
  it("marks the texts untrusted, once", () => {
    const backlog = loadFakeBacklog(DEFAULT_BACKLOG);
    expect(backlog.github).toHaveLength(1);
    expect(backlog.github[0]?.key).toBe("gh-1");
    expect(backlog.github[0]?.title.untrusted).toBe(true);
    expect(backlog.sonar).toEqual([]);
  });

  it("refuses a file that is not a backlog", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a.json"), JSON.stringify({ github: [{ key: "issue-1", url: "u", title: "t", body: "b", createdAt: "2026-01-01" }] }));
    writeFileSync(join(dir, "b.json"), "nope");
    expect(() => loadFakeBacklog(join(dir, "a.json"))).toThrow(/is not \{ "github"/);
    expect(() => loadFakeBacklog(join(dir, "b.json"))).toThrow(/could not be read as JSON/);
  });
});

describe("assertLocalOrigin", () => {
  it("accepts a clone whose origin is a folder on this machine", async () => {
    const dir = tempDir();
    const repo = createTempRepo(dir);
    addBareRemote(repo.path, dir);
    await expect(assertLocalOrigin(repo.path)).resolves.toBeUndefined();
  });

  it("refuses no remote, a remote with a host, a relative path and a folder that does not exist", async () => {
    const dir = tempDir();
    const repo = createTempRepo(dir);
    await expect(assertLocalOrigin(repo.path)).rejects.toThrow(/^--fake refuses to start: git could not say where origin/);
    git(repo.path, ["remote", "add", "origin", "https://github.com/someone/demo.git"]);
    for (const url of ["https://github.com/someone/demo.git", "git@github.com:someone/demo.git", "ssh://host/path.git", "../remote.git", "/nonexistent/remote.git", "ext::sh -c evil"]) {
      git(repo.path, ["remote", "set-url", "origin", url]);
      await expect(assertLocalOrigin(repo.path), url).rejects.toThrow(/^--fake refuses to start: /);
    }
  });

  it("refuses a clone with no config at all, and a folder that is not there", async () => {
    await expect(assertLocalOrigin(tempDir())).rejects.toThrow(/^--fake refuses to start: /);
    await expect(assertLocalOrigin(join(tempDir(), "nowhere"))).rejects.toThrow(/^--fake refuses to start: /);
  });

  // A second place that is on this machine too: the point is how many places git would push to, not where they are.
  const spellings: [string, (other: string) => string][] = [
    ["a url on the section's own line", (other) => `\n[remote "origin"] url = ${other}\n`],
    ["a section name in capitals", (other) => `\n[REMOTE "origin"]\n\turl = ${other}\n`],
    ["two url lines in one section", (other) => `\n[remote "origin"]\n\turl = ${other}\n`],
    ["a section name in mixed case with a comment", (other) => `\n[Remote "origin"] ; more\n\turl=${other}\n`],
  ];
  for (const [name, text] of spellings) {
    it(`refuses an origin that has a second url: ${name}`, async () => {
      const dir = tempDir();
      const repo = createTempRepo(dir);
      addBareRemote(repo.path, dir);
      const other = join(dir, "other.git");
      mkdirSync(other);
      git(other, ["init", "-q", "--bare"]);
      appendFileSync(join(repo.path, ".git", "config"), text(other));
      await expect(assertLocalOrigin(repo.path)).rejects.toThrow(/^--fake refuses to start: /);
    });
  }

  it("refuses a push url that is not the fetch url, even when both are folders", async () => {
    const dir = tempDir();
    const repo = createTempRepo(dir);
    addBareRemote(repo.path, dir);
    appendFileSync(join(repo.path, ".git", "config"), `\n[remote "origin"]\n\tpushurl = ${join(dir, "remote.git")}\n`);
    await expect(assertLocalOrigin(repo.path)).rejects.toThrow(/^--fake refuses to start: /);
  });
});

describe("prepareFakePorts", () => {
  const config = (repoPath: string) => configSchema.parse({ target: { repoPath, github: { owner: "o", repo: "r" } } });

  it("refuses at once, before anything is written, a script that is missing or a clone that could push away", async () => {
    const dir = tempDir();
    const repo = createTempRepo(dir);
    addBareRemote(repo.path, dir);
    await expect(prepareFakePorts(config(repo.path), { FAKE_TIRION_SCRIPT: join(dir, "missing.json") })).rejects.toThrow(/FAKE_TIRION_SCRIPT/);
    await expect(prepareFakePorts(config(repo.path), { FAKE_AGENT_SCRIPT: join(dir, "missing.json") })).rejects.toThrow(/FAKE_AGENT_SCRIPT/);
    await expect(prepareFakePorts(config(repo.path), { FAKE_HEALTH_SCRIPT: join(dir, "missing.json") })).rejects.toThrow(/FAKE_HEALTH_SCRIPT/);
    await expect(prepareFakePorts(config(join(dir, "nowhere")), {})).rejects.toThrow(/origin/);
  });
});
