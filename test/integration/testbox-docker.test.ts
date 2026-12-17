import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
        platform: "linux",
        arch: "x64",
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
      "type=bind,src=/s/nights/n/deps/h/node_modules,dst=/work/node_modules",
      "--mount",
      "type=bind,src=/dev/null,dst=/work/.git,readonly",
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

  describe("the private copy of the worktree (SPEC 12.4)", () => {
    const boxDir = (w: World): string => join(w.state, "real", "box");

    it("two runs of the same worktree mount two different paths, neither the worktree, and both are gone afterwards", async () => {
      const w = world();
      const { box, work } = await ready(w);
      await box.run(work, { timeoutMs: 20_000 });
      await box.run(work, { timeoutMs: 20_000 });
      const [a, b] = w.docker.workMounts();
      expect(a?.src).not.toBe(b?.src);
      for (const mount of [a, b]) {
        expect(mount?.src.endsWith(`${join("", "/work")}`)).toBe(true);
        expect(mount?.src).not.toContain(work);
        expect(mount?.src).toContain(boxDir(w));
        expect(existsSync(mount?.src as string)).toBe(false);
      }
      expect(readdirSync(boxDir(w))).toEqual([]);
    });

    it("the copy has the content of the worktree at that moment, and the folder is private", async () => {
      const w = world();
      const { box, work } = await ready(w);
      writeFileSync(join(work, "a.txt"), "one");
      await box.run(work, { timeoutMs: 20_000 });
      writeFileSync(join(work, "a.txt"), "two");
      await box.run(work, { timeoutMs: 20_000 });
      expect(w.docker.workMounts().map((m) => m.seen["a.txt"])).toEqual(["one", "two"]);
      expect(statSync(boxDir(w)).mode & 0o077).toBe(0);
    });

    it("a link in the worktree stays a link and is not followed", async () => {
      const w = world();
      const { box, work } = await ready(w);
      symlinkSync("/etc/hosts", join(work, "hosts-link"));
      symlinkSync("missing-target", join(work, "dangling"));
      await box.run(work, { timeoutMs: 20_000 });
      expect(w.docker.workMounts()[0]?.seen).toMatchObject({ "hosts-link": "link:/etc/hosts", dangling: "link:missing-target" });
    });

    it("what the container writes does not reach the worktree", async () => {
      const w = world();
      const { box, work } = await ready(w);
      w.docker.set({ scribble: true });
      const before = readdirSync(work).sort();
      await box.run(work, { timeoutMs: 20_000 });
      expect(readdirSync(work).sort()).toEqual(before);
      expect(lstatSync(join(work, ".git")).isFile()).toBe(true);
      expect(readFileSync(join(work, "package.json"), "utf8")).toBe("{}\n");
    });

    it("is removed after a time-out and after an abort, and a leftover of this night is swept at the start, another night's is not", async () => {
      const w = world();
      const { box, work } = await ready(w);
      w.docker.set({ run: "hang" });
      await box.run(work, { timeoutMs: 300 });
      expect(readdirSync(boxDir(w))).toEqual([]);
      mkdirSync(join(boxDir(w), `${NIGHT}.dead`, "work"), { recursive: true });
      mkdirSync(join(boxDir(w), "2026-01-01.other", "work"), { recursive: true });
      await w.box().prepare("abc", w.worktree("baseline"));
      expect(readdirSync(boxDir(w))).toEqual(["2026-01-01.other"]);
    });

    it("a copy that cannot be made is the box's fault", async () => {
      const w = world();
      const { box, work } = await ready(w);
      writeFileSync(join(w.state, "real", "box"), "a file where the folder should be");
      await expect(box.run(work, { timeoutMs: 1000 })).rejects.toThrow(TestBoxError);
    });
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
    it("is made once per night, in a container with the two files only, and adds nothing for Vite", async () => {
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
      expect(readdirSync(modules).filter((name) => name.startsWith(".vite"))).toEqual([]);
      // Nothing of the worktree but the two files went into the folder the container saw, and no .npmrc.
      const folder = (installs[0] as string[]).find((arg) => arg.startsWith("type=bind"))?.split(",")[1]?.slice("src=".length) as string;
      expect(folder).not.toContain(base);
      expect(JSON.stringify(w.docker.calls())).not.toContain("SECRETVALUE");
      expect(readdirSync(join(w.state, "nights", NIGHT, "deps")).filter((name) => name.includes(".tmp-"))).toEqual([]);
    });

    it("on a host that is not Linux gets a second install for the host, with its flags and its own cache folder", async () => {
      const w = world();
      const box = w.box({ platform: "darwin", arch: "arm64" });
      await box.prepare("abc", w.worktree("baseline", '{"a":1}'));
      const installs = w.docker.callsOf("run").filter((args) => args.includes("npm"));
      expect(installs).toHaveLength(2);
      expect(installs[0]?.some((arg) => arg.startsWith("--os=") || arg.startsWith("--cpu="))).toBe(false);
      expect(installs[1]?.slice(-2)).toEqual(["--os=darwin", "--cpu=arm64"]);
      expect(installs[1]).toContain("--ignore-scripts");
      expect(JSON.stringify(installs)).not.toContain("SECRET");
      const host = box.dependencies as string;
      expect(existsSync(join(host, "pkg", "index.js"))).toBe(true);
      await box.run(w.worktree(), { timeoutMs: 20_000 });
      const mounted = (w.docker.callsOf("run").slice(-1)[0] as string[]).find((arg) => arg.endsWith("dst=/work/node_modules")) as string;
      expect(mounted).not.toContain(host);
      expect(readdirSync(join(w.state, "nights", NIGHT, "deps"))).toHaveLength(2);
      // The same box prepared again installs nothing more, and another arch has its own folder.
      await box.prepare("abc", w.worktree("baseline", '{"a":1}'));
      await w.box({ platform: "darwin", arch: "x64" }).prepare("abc", w.worktree("baseline", '{"a":1}'));
      expect(w.docker.callsOf("run").filter((args) => args.includes("npm"))).toHaveLength(3);
      expect(readdirSync(join(w.state, "nights", NIGHT, "deps"))).toHaveLength(3);
    });

    it("on Linux the container's folder is used for both and no second install is made", async () => {
      const w = world();
      const box = w.box({ platform: "linux", arch: "arm64" });
      await box.prepare("abc", w.worktree("baseline"));
      expect(w.docker.callsOf("run").filter((args) => args.includes("npm"))).toHaveLength(1);
      await box.run(w.worktree(), { timeoutMs: 20_000 });
      const call = w.docker.callsOf("run").slice(-1)[0] as string[];
      expect(call.join(" ")).not.toContain(box.dependencies as string);
      expect(call.some((arg) => arg.startsWith("type=bind,src=") && arg.endsWith(",dst=/work/node_modules"))).toBe(true);
    });

    it("gives every container its own copy of the dependencies, removed with the run, and the night's own folder is never written", async () => {
      const w = world();
      const { box, work } = await ready(w);
      w.docker.set({ modulesWrite: true });
      const run = await box.run(work, { timeoutMs: 20_000 });
      expect(run.ok).toBe(true);
      const call = w.docker.callsOf("run").slice(-1)[0] as string[];
      const mount = call.find((arg) => arg.endsWith(",dst=/work/node_modules")) as string;
      const src = mount.split(",")[1]?.slice("src=".length) as string;
      expect(src).not.toContain(join("nights", NIGHT, "deps"));
      expect(existsSync(src)).toBe(false);
      expect(existsSync(join(box.dependencies as string, "written.txt"))).toBe(false);
      expect(existsSync(join(box.dependencies as string, "pkg", "index.js"))).toBe(true);
      expect(readdirSync(join(w.state, "real", "box"))).toEqual([]);
    });

    it("a run that makes its copy grow past 2 GB is failed with a plain problem, and the copy is removed", async () => {
      const w = world();
      const { box, work } = await ready(w);
      w.docker.set({ modulesBig: true });
      const run = await box.run(work, { timeoutMs: 20_000 });
      expect(run.ok).toBe(false);
      expect(run.problem).toBe("the test run made its node_modules grow past 2 GB");
      expect(readdirSync(join(w.state, "real", "box"))).toEqual([]);
      expect(existsSync(join(box.dependencies as string, "pkg", "index.js"))).toBe(true);
    });

    it("a green report with exit code 1 keeps the end of what the container printed, cleaned and at most 600 characters", async () => {
      const w = world();
      const { box, work } = await ready(w);
      w.docker.set({ run: "green-exit-1" });
      const run = await box.run(work, { timeoutMs: 20_000 });
      expect(run.ok).toBe(false);
      expect(run.exitCode).toBe(1);
      expect(run.problem).toMatch(/exited 1 but the report says it passed/u);
      expect(run.output?.length).toBeLessThanOrEqual(600);
      expect(run.output).toContain("EROFS: read-only file system red");
      expect(run.output).toContain("Unhandled error");
      expect(run.output).not.toContain("\u001b");
    });

    it("a run that fails in the ordinary way keeps no output", async () => {
      const w = world();
      const { box, work } = await ready(w);
      w.docker.set({ run: "fail" });
      expect((await box.run(work, { timeoutMs: 20_000 })).output).toBeUndefined();
    });

    it("takes only plain known words for the platform and cpu", () => {
      const w = world();
      expect(() => w.box({ platform: "darwin --network=host" })).toThrow(RangeError);
      expect(() => w.box({ arch: "x64;rm" })).toThrow(RangeError);
      expect(() => installArgs({ name: "n", image: IMAGE, memory: "2g", cpus: 2, uid: 1, gid: 2, folder: "/f", target: { os: "darwin", cpu: "a b" } })).toThrow(RangeError);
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
      expect(call.join(" ")).not.toContain(second.dependencies as string);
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
