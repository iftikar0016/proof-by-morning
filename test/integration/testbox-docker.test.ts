import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DockerTestBox, installArgs, testRunArgs } from "../../src/adapters/testbox-docker.js";
import type { DockerTestBoxOptions } from "../../src/adapters/testbox-docker.js";
import { isNightContainer, removeNightContainers } from "../../src/night/orphans.js";
import { TestBoxError } from "../../src/ports/testbox.js";
import { installFakeDocker } from "../helpers/fake-docker.js";
import type { FakeDocker } from "../helpers/fake-docker.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";
import { useTempDirs } from "../helpers/tmp.js";

useRealProcessTimeout();
const tempDir = useTempDirs();
afterEach(() => {
  vi.unstubAllEnvs();
});

const NIGHT = "2026-12-18";
const IMAGE = "node:22-bookworm-slim";

interface World {
  readonly root: string;
  readonly state: string;
  readonly docker: FakeDocker;
  box(extra?: Partial<DockerTestBoxOptions>): DockerTestBox;
  /** A worktree like the git adapter makes: a `.git` file, a package.json and a lock file. */
  worktree(name?: string, lock?: string | null): string;
}

function world(): World {
  const root = tempDir();
  const state = join(root, "state");
  const docker = installFakeDocker(join(root, "bin"));
  return {
    root,
    state,
    docker,
    box: (extra = {}) =>
      new DockerTestBox({
        command: ["npx", "vitest", "run"],
        image: IMAGE,
        memory: "2g",
        cpus: 2,
        nightId: NIGHT,
        stateDir: state,
        reportDir: join(state, "real", "reports"),
        dockerProgram: docker.program,
        uid: 1000,
        gid: 1000,
        pollMs: 10,
        ...extra,
      }),
    worktree: (name = "gh-7/proof", lock = "{}") => {
      const path = join(state, "worktrees", name);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, ".git"), "gitdir: /somewhere/clone/.git/worktrees/x\n");
      writeFileSync(join(path, "package.json"), "{}\n");
      if (lock !== null) {
        writeFileSync(join(path, "package-lock.json"), lock);
      }
      return path;
    },
  };
}

async function ready(w: World, options: Partial<DockerTestBoxOptions> = {}): Promise<{ box: DockerTestBox; work: string }> {
  const box = w.box(options);
  const base = w.worktree("baseline", "{}");
  await box.prepare("abc", base);
  return { box, work: w.worktree() };
}

const INPUT = {
  name: "pbm-2026-12-18-gh-7-1",
  image: IMAGE,
  memory: "2g",
  cpus: 2,
  uid: 501,
  gid: 20,
  worktree: "/s/worktrees/gh-7/proof",
  nodeModules: "/s/nights/n/deps/h/node_modules",
  reportDir: "/s/real/reports/r1",
  reportName: "0123456789abcdef0123456789abcdef.json",
  command: ["npx", "vitest", "run"],
  only: ["test/a.test.ts"],
};

describe("the docker run for the tests (SPEC 12.4)", () => {
  it("is exactly this list", () => {
    expect(testRunArgs(INPUT)).toEqual([
      "run",
      "--rm",
      "--name",
      "pbm-2026-12-18-gh-7-1",
      "--init",
      "--pull",
      "never",
      "--ipc",
      "none",
      "--log-driver",
      "none",
      "--ulimit",
      "core=0",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,size=256m",
      "--user",
      "501:20",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--memory",
      "2g",
      "--memory-swap",
      "2g",
      "--cpus",
      "2",
      "--pids-limit",
      "512",
      "--network",
      "none",
      "--mount",
      "type=bind,src=/s/worktrees/gh-7/proof,dst=/work",
      "--mount",
      "type=bind,src=/s/nights/n/deps/h/node_modules,dst=/work/node_modules,readonly",
      "--mount",
      "type=bind,src=/dev/null,dst=/work/.git,readonly",
      "--mount",
      "type=tmpfs,dst=/work/node_modules/.vite-temp,tmpfs-size=16777216,tmpfs-mode=1777",
      "--mount",
      "type=tmpfs,dst=/work/node_modules/.vite,tmpfs-size=67108864,tmpfs-mode=1777",
      "--mount",
      "type=bind,src=/s/real/reports/r1,dst=/report",
      "-w",
      "/work",
      "-e",
      "CI=true",
      "-e",
      "NO_COLOR=1",
      "-e",
      "FORCE_COLOR=0",
      "-e",
      "TERM=dumb",
      "-e",
      "HOME=/tmp",
      "-e",
      "TMPDIR=/tmp",
      IMAGE,
      "npx",
      "vitest",
      "run",
      "--reporter=json",
      "--outputFile=/report/0123456789abcdef0123456789abcdef.json",
      "test/a.test.ts",
    ]);
  });

  it("never mounts the docker socket, the home folder, .pbm or the clone's .git", () => {
    const text = testRunArgs(INPUT).join(" ");
    expect(text).not.toContain("docker.sock");
    expect(text).not.toContain(".pbm");
    expect(text).not.toContain("/Users/");
    expect(text).not.toContain("--privileged");
    expect(text).not.toContain("--volume");
    expect(text).not.toContain(" -v ");
  });

  it("refuses a path with a comma or a colon (they would add options to --mount), a relative one and a bad limit or image", () => {
    for (const bad of ["/a,b", "/a:b", "/a=b", "rel/path", "/a\nb"]) {
      expect(() => testRunArgs({ ...INPUT, worktree: bad }), bad).toThrow(RangeError);
      expect(() => testRunArgs({ ...INPUT, reportDir: bad }), bad).toThrow(RangeError);
      expect(() => testRunArgs({ ...INPUT, nodeModules: bad }), bad).toThrow(RangeError);
    }
    expect(() => testRunArgs({ ...INPUT, image: "--privileged" })).toThrow(RangeError);
    expect(() => testRunArgs({ ...INPUT, memory: "2g --privileged" })).toThrow(RangeError);
    expect(() => testRunArgs({ ...INPUT, cpus: 0 })).toThrow(RangeError);
  });

  it("the install container has a network, one folder with two files, and no -e of ours", () => {
    const args = installArgs({ name: "pbm-n-deps-1", image: IMAGE, memory: "2g", cpus: 2, uid: 1, gid: 2, folder: "/s/nights/n/deps/h.tmp-x" });
    expect(args).not.toContain("--network");
    expect(args.filter((arg) => arg.startsWith("type=bind"))).toEqual(["type=bind,src=/s/nights/n/deps/h.tmp-x,dst=/work"]);
    expect(args.slice(-5)).toEqual(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
    expect(args).toContain("--cap-drop");
    expect(args.filter((_, i) => args[i - 1] === "-e")).toEqual(["HOME=/tmp", "npm_config_cache=/tmp/npm-cache", "npm_config_update_notifier=false", "CI=true"]);
  });
});

describe("DockerTestBox with a fake docker", () => {
  it("passes a good suite: the report is read, names are relative to /work, the container name has the night, the bug and a number", async () => {
    const w = world();
    const { box, work } = await ready(w);
    const run = await box.run(work, { only: ["test/a.test.ts"], timeoutMs: 20_000 });
    expect(run.problem).toBeUndefined();
    expect(run).toMatchObject({ ok: true, exitCode: 0, timedOut: false });
    expect(run.tests.map((t) => [t.file, t.name, t.status])).toEqual([["test/a.test.ts", "adds", "passed"]]);
    const [call] = w.docker.callsOf("run").slice(-1);
    expect(call?.[call.indexOf("--name") + 1]).toBe(`pbm-${NIGHT}-gh-7-2`);
    expect(call).toContain("--network");
    expect(call?.[call.indexOf("--user") + 1]).toBe("1000:1000");
    expect(call?.slice(-1)).toEqual(["test/a.test.ts"]);
    expect(readdirSync(join(w.state, "real", "reports"))).toEqual([]);
    expect(w.docker.containers()).toEqual([]);
  });

  it("a failing suite is an ordinary run, with the exit code", async () => {
    const w = world();
    const { box, work } = await ready(w);
    w.docker.set({ run: "fail" });
    const run = await box.run(work, { timeoutMs: 20_000 });
    expect(run).toMatchObject({ ok: false, exitCode: 1 });
    expect(run.tests.map((t) => [t.name, t.status, t.failure?.kind])).toEqual([["adds", "failed", "assertion"]]);
  });

  it("two runs never share a name, also when two run at once", async () => {
    const w = world();
    const { box, work } = await ready(w);
    await Promise.all([box.run(work, { timeoutMs: 20_000 }), box.run(work, { timeoutMs: 20_000 }), box.run(w.worktree("baseline"), { timeoutMs: 20_000 })]);
    const names = w.docker.callsOf("run").map((args) => args[args.indexOf("--name") + 1]);
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBe(4);
    expect(names.filter((name) => (name as string).startsWith(`pbm-${NIGHT}-baseline-`))).toHaveLength(1);
    for (const name of names) {
      expect(isNightContainer(name as string, NIGHT), name).toBe(true);
    }
  });

  it("puts no secret in argv or in docker's environment", async () => {
    const w = world();
    vi.stubEnv("GITHUB_TOKEN", "ghp_SECRETVALUE0123456789");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-SECRETVALUE0123456789");
    vi.stubEnv("SONAR_TOKEN", "sqp_SECRETVALUE0123456789");
    vi.stubEnv("NODE_OPTIONS", "--require=/tmp/evil.js");
    vi.stubEnv("DOCKER_CONTEXT", "desktop-linux");
    const { box, work } = await ready(w);
    await box.run(work, { timeoutMs: 20_000 });
    const everything = JSON.stringify(w.docker.calls());
    expect(everything).not.toContain("SECRETVALUE");
    expect(everything).not.toContain("evil.js");
    const allowed = new Set(["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "PWD", "SHLVL", "_", "OLDPWD", "__CF_USER_TEXT_ENCODING"]);
    for (const call of w.docker.calls()) {
      expect(Object.keys(call.env).filter((name) => !allowed.has(name))).toEqual([]);
    }
    expect(w.docker.calls().some((call) => call.env["DOCKER_CONTEXT"] === "desktop-linux")).toBe(true);
  });

  describe("what is the box's fault: TestBoxError", () => {
    it("docker missing", async () => {
      const w = world();
      const { box, work } = await ready(w);
      const broken = w.box({ dockerProgram: join(w.root, "no-such-docker"), image: "node:20" });
      await expect(broken.prepare("abc", w.worktree("baseline"))).rejects.toThrow(TestBoxError);
      await expect(box.run(work, { timeoutMs: 1000 })).resolves.toBeDefined();
    });

    it("run without prepare", async () => {
      const w = world();
      await expect(w.box().run(w.worktree(), { timeoutMs: 1000 })).rejects.toThrow(/not prepared/u);
    });

    it("daemon not running and image missing, each in its own words", async () => {
      const w = world();
      const { box, work } = await ready(w);
      w.docker.set({ image: "daemon-down" });
      await expect(box.run(work, { timeoutMs: 1000 })).rejects.toThrow(/daemon is not running/u);
      w.docker.set({ image: "missing" });
      await expect(box.run(work, { timeoutMs: 1000 })).rejects.toThrow(/image node:22-bookworm-slim is not on this machine/u);
      expect(w.docker.callsOf("run").filter((args) => args.includes("--network"))).toEqual([]);
    });

    it("docker's own exit 125, 126 and 127", async () => {
      const w = world();
      const { box, work } = await ready(w);
      for (const code of [125, 126, 127]) {
        w.docker.set({ run: `exit-${String(code)}` });
        const error = await box.run(work, { timeoutMs: 20_000 }).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(error, String(code)).toBeInstanceOf(TestBoxError);
        expect((error as Error).message).toContain(`exit ${String(code)}`);
      }
      expect(w.docker.containers()).toEqual([]);
    });

    it("a report folder inside the worktree", async () => {
      const w = world();
      const work = w.worktree();
      const box = w.box({ reportDir: join(work, "reports") });
      await box.prepare("abc", w.worktree("baseline"));
      await expect(box.run(work, { timeoutMs: 1000 })).rejects.toThrow(TestBoxError);
    });
  });

  describe("what the code under test can cause: an ordinary run with a problem", () => {
    it("out of memory (exit 137, no report), a fork bomb or any other exit without a report", async () => {
      const w = world();
      const { box, work } = await ready(w);
      for (const code of [137, 1, 2, 139]) {
        w.docker.set({ run: `exit-${String(code)}` });
        const run = await box.run(work, { timeoutMs: 20_000 });
        expect(run, String(code)).toMatchObject({ ok: false, timedOut: false, exitCode: code });
        expect(run.problem).toContain("no report was written");
      }
    });

    it("a symbolic link as the report, an oversized report and a damaged one", async () => {
      const w = world();
      const { box, work } = await ready(w);
      w.docker.set({ run: "symlink" });
      expect((await box.run(work, { timeoutMs: 20_000 })).problem).toBe("the report is not a regular file");
      w.docker.set({ run: "big" });
      expect((await box.run(work, { timeoutMs: 20_000 })).problem).toBe("the report is too big");
      w.docker.set({ run: "garbage" });
      expect((await box.run(work, { timeoutMs: 20_000 })).problem).toBe("report is not valid JSON");
    });

    it("a fix that adds a node_modules (or replaces .git) is a failed run and starts no container", async () => {
      const w = world();
      const { box, work } = await ready(w);
      mkdirSync(join(work, "node_modules"));
      const before = w.docker.callsOf("run").length;
      expect((await box.run(work, { timeoutMs: 20_000 })).problem).toContain("already has a node_modules");
      rmSync(join(work, "node_modules"), { recursive: true });
      rmSync(join(work, ".git"));
      mkdirSync(join(work, ".git"));
      expect((await box.run(work, { timeoutMs: 20_000 })).problem).toContain(".git");
      expect(w.docker.callsOf("run").length).toBe(before);
    });

    it("a time-out kills the container by name and waits until it is gone", async () => {
      const w = world();
      const { box, work } = await ready(w);
      w.docker.set({ run: "hang" });
      const run = await box.run(work, { timeoutMs: 300 });
      expect(run).toMatchObject({ ok: false, timedOut: true });
      const kills = w.docker.callsOf("kill");
      expect(kills).toEqual([["kill", `pbm-${NIGHT}-gh-7-2`]]);
      expect(w.docker.containers()).toEqual([]);
    });

    it("a container that stays after the kill is removed by force before the run ends", async () => {
      const w = world();
      const { box, work } = await ready(w);
      w.docker.set({ run: "hang", lingerAfterKill: true });
      const run = await box.run(work, { timeoutMs: 300 });
      expect(run.timedOut).toBe(true);
      expect(w.docker.callsOf("rm")).toEqual([["rm", "-f", `pbm-${NIGHT}-gh-7-2`]]);
      expect(w.docker.containers()).toEqual([]);
    });

    it("an abort of the night kills the container and waits for it, then the run ends with TestBoxError", async () => {
      const w = world();
      const controller = new AbortController();
      const { box, work } = await ready(w, { signal: controller.signal });
      w.docker.set({ run: "hang" });
      const pending = box.run(work, { timeoutMs: 60_000 });
      const settled = pending.then(
        () => undefined,
        (e: unknown) => e,
      );
      for (let i = 0; i < 200 && w.docker.containers().length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      controller.abort();
      expect(await settled).toBeInstanceOf(TestBoxError);
      expect(w.docker.callsOf("kill")).toHaveLength(1);
      expect(w.docker.containers()).toEqual([]);
    });

    it("a docker that cannot say whether the container is gone is the box's fault", async () => {
      const w = world();
      const { box, work } = await ready(w);
      w.docker.set({ run: "hang", psFails: true });
      await expect(box.run(work, { timeoutMs: 200 })).rejects.toThrow(/could not say whether the container/u);
    });
  });

  describe("the dependency cache", () => {
    it("is made once per night, in a container with the two files only, and has the folders for Vite", async () => {
      const w = world();
      const box = w.box();
      const base = w.worktree("baseline", '{"lockfileVersion":3}');
      writeFileSync(join(base, ".npmrc"), "//registry/:_authToken=SECRETVALUE\n");
      writeFileSync(join(base, "src.ts"), "x");
      await box.prepare("abc", base);
      await box.prepare("abc", base);
      const installs = w.docker.callsOf("run").filter((args) => args.includes("npm"));
      expect(installs).toHaveLength(1);
      expect(installs[0]?.[installs[0].indexOf("--name") + 1]).toBe(`pbm-${NIGHT}-deps-1`);
      const modules = box.dependencies as string;
      expect(modules).toContain(join("nights", NIGHT, "deps"));
      expect(modules.endsWith("node_modules")).toBe(true);
      expect(existsSync(join(modules, "pkg", "index.js"))).toBe(true);
      expect(readdirSync(modules).filter((name) => name.startsWith(".vite")).sort()).toEqual([".vite", ".vite-temp"]);
      // Nothing of the worktree but the two files went into the folder the container saw, and no .npmrc.
      const folder = (installs[0] as string[]).find((arg) => arg.startsWith("type=bind"))?.split(",")[1]?.slice("src=".length) as string;
      expect(folder).not.toContain(base);
      expect(JSON.stringify(w.docker.calls())).not.toContain("SECRETVALUE");
      expect(readdirSync(join(w.state, "nights", NIGHT, "deps")).filter((name) => name.includes(".tmp-"))).toEqual([]);
    });

    it("is reused by a new box (a resumed night) and by the next run's mounts", async () => {
      const w = world();
      const base = w.worktree("baseline", '{"a":1}');
      await w.box().prepare("abc", base);
      const second = w.box();
      await second.prepare("abc", base);
      expect(w.docker.callsOf("run").filter((args) => args.includes("npm"))).toHaveLength(1);
      const run = await second.run(w.worktree(), { timeoutMs: 20_000 });
      expect(run.ok).toBe(true);
      const call = w.docker.callsOf("run").slice(-1)[0] as string[];
      expect(call).toContain(`type=bind,src=${second.dependencies as string},dst=/work/node_modules,readonly`);
    });

    it("is not used when the lock file differs", async () => {
      const w = world();
      const box = w.box();
      await box.prepare("abc", w.worktree("baseline", '{"a":1}'));
      const first = box.dependencies;
      await box.prepare("def", w.worktree("baseline", '{"a":2}'));
      expect(box.dependencies).not.toBe(first);
      expect(w.docker.callsOf("run").filter((args) => args.includes("npm"))).toHaveLength(2);
    });

    it("is not used when the image differs", async () => {
      const w = world();
      const base = w.worktree("baseline");
      await w.box().prepare("abc", base);
      await w.box({ image: "node:20" }).prepare("abc", base);
      expect(w.docker.callsOf("run").filter((args) => args.includes("npm"))).toHaveLength(2);
    });

    it("is not used when half written: a failed install leaves nothing a later run would take", async () => {
      const w = world();
      const box = w.box();
      const base = w.worktree("baseline", '{"a":1}');
      w.docker.set({ install: "half" });
      await expect(box.prepare("abc", base)).rejects.toThrow(/dependency install \(npm ci\) failed \(exit 1\).*network dropped/u);
      expect(box.dependencies).toBeUndefined();
      expect(readdirSync(join(w.state, "nights", NIGHT, "deps"))).toEqual([]);
      // A folder a crash left, under the name of the cache but without the rename, is not taken either.
      const hashDir = join(w.state, "nights", NIGHT, "deps", "0".repeat(64));
      mkdirSync(join(hashDir, "node_modules"), { recursive: true });
      w.docker.set({});
      await box.prepare("abc", base);
      expect(box.dependencies).not.toContain("0".repeat(64));
      expect(w.docker.callsOf("run").filter((args) => args.includes("npm"))).toHaveLength(2);
    });

    it("a package.json without a lock file is a clear error, and no container is started", async () => {
      const w = world();
      const error = await w
        .box()
        .prepare("abc", w.worktree("baseline", null))
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(error).toBeInstanceOf(TestBoxError);
      expect((error as Error).message).toContain("has no lock file (package-lock.json)");
      expect(w.docker.calls()).toEqual([]);
    });

    it("a time-out of the install is the box's fault and the container is gone", async () => {
      const w = world();
      w.docker.set({ install: "hang" });
      await expect(w.box({ installTimeoutMs: 300 }).prepare("abc", w.worktree("baseline"))).rejects.toThrow(/ran out of time/u);
      expect(w.docker.containers()).toEqual([]);
    });
  });
});

describe("leftover containers of this night", () => {
  it("only the exact names of this night are removed", async () => {
    const w = world();
    const mine = [`pbm-${NIGHT}-gh-7-1`, `pbm-${NIGHT}-deps-2`, `pbm-${NIGHT}-sq-AX_9-3`, `pbm-${NIGHT}-sonar-1`];
    const others = [`pbm-${NIGHT}-2-gh-7-1`, "pbm-2026-12-19-gh-7-1", `pbm-${NIGHT}-gh-7`, `pbm-${NIGHT}-gh-x-1`, `pbm-${NIGHT}-evil-1`, `pbm-${NIGHT}-gh-7-1x`, `xpbm-${NIGHT}-gh-7-1`, `pbm-${NIGHT}-`];
    mkdirSync(join(w.docker.dir, "containers"), { recursive: true });
    for (const name of [...mine, ...others]) {
      writeFileSync(join(w.docker.dir, "containers", name), "0");
    }
    const swept = await removeNightContainers(NIGHT, { dockerProgram: w.docker.program });
    expect([...swept.removed].sort()).toEqual([...mine].sort());
    expect(w.docker.containers().sort()).toEqual([...others].sort());
    expect(swept.note).toBeUndefined();
    const ps = w.docker.callsOf("ps")[0] as string[];
    expect(ps).toEqual(["ps", "-a", "--filter", "name=^pbm-2026-12-18-", "--format", "{{.Names}}"]);
    expect(w.docker.callsOf("rm").every((args) => args[1] === "-f" && mine.includes(args[2] as string))).toBe(true);
  });

  it("a name that the filter lets through but the pattern does not is left alone", async () => {
    const w = world();
    w.docker.set({ extraNames: [`pbm-${NIGHT}-gh-7-1; rm -rf`, `pbm-${NIGHT}-gh-7-1`] });
    const swept = await removeNightContainers(NIGHT, { dockerProgram: w.docker.program });
    expect(swept.removed).toEqual([`pbm-${NIGHT}-gh-7-1`]);
  });

  it("docker not answering is noted and is not fatal; docker missing too", async () => {
    const w = world();
    w.docker.set({ psFails: true });
    const down = await removeNightContainers(NIGHT, { dockerProgram: w.docker.program });
    expect(down.removed).toEqual([]);
    expect(down.note).toContain("did not answer");
    const missing = await removeNightContainers(NIGHT, { dockerProgram: join(w.root, "nope") });
    expect(missing.removed).toEqual([]);
    expect(missing.note).toContain("did not answer");
  });
});
