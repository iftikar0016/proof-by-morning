import { writeFileSync } from "node:fs";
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
  it("accepts a clone whose origin is a folder on this machine", () => {
    const dir = tempDir();
    const repo = createTempRepo(dir);
    addBareRemote(repo.path, dir);
    expect(() => assertLocalOrigin(repo.path)).not.toThrow();
  });

  it("refuses no remote, a remote with a host, a relative path and a folder that does not exist", () => {
    const dir = tempDir();
    const repo = createTempRepo(dir);
    expect(() => assertLocalOrigin(repo.path)).toThrow(/one remote named origin/);
    git(repo.path, ["remote", "add", "origin", "https://github.com/someone/demo.git"]);
    for (const url of ["https://github.com/someone/demo.git", "git@github.com:someone/demo.git", "ssh://host/path.git", "../remote.git", "/nonexistent/remote.git", "ext::sh -c evil"]) {
      git(repo.path, ["remote", "set-url", "origin", url]);
      expect(() => assertLocalOrigin(repo.path), url).toThrow(/--fake/);
    }
  });

  it("refuses a clone with no config at all", () => {
    expect(() => assertLocalOrigin(tempDir())).toThrow(/one remote named origin/);
  });
});

describe("prepareFakePorts", () => {
  const config = (repoPath: string) => configSchema.parse({ target: { repoPath, github: { owner: "o", repo: "r" } } });

  it("refuses at once, before anything is written, a script that is missing or a clone that could push away", () => {
    const dir = tempDir();
    const repo = createTempRepo(dir);
    addBareRemote(repo.path, dir);
    expect(() => prepareFakePorts(config(repo.path), { FAKE_TIRION_SCRIPT: join(dir, "missing.json") })).toThrow(/FAKE_TIRION_SCRIPT/);
    expect(() => prepareFakePorts(config(repo.path), { FAKE_AGENT_SCRIPT: join(dir, "missing.json") })).toThrow(/FAKE_AGENT_SCRIPT/);
    expect(() => prepareFakePorts(config(repo.path), { FAKE_HEALTH_SCRIPT: join(dir, "missing.json") })).toThrow(/FAKE_HEALTH_SCRIPT/);
    expect(() => prepareFakePorts(config(join(dir, "nowhere")), {})).toThrow(/origin/);
  });
});
