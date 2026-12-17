import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DockerTestBox } from "../../src/adapters/testbox-docker.js";
import type { DockerTestBoxOptions } from "../../src/adapters/testbox-docker.js";
import { dockerEnv, resolveDocker } from "../../src/util/docker.js";
import { useTempDirs } from "../helpers/tmp.js";

// Real Docker. Skipped unless PBM_DOCKER_TESTS=1 (the image of sandbox.image must be on the machine: nothing is pulled, and the
// first prepare runs `npm ci` of this repository's own lock file with a network).
const enabled = process.env["PBM_DOCKER_TESTS"] === "1";
const tempDir = useTempDirs();
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const IMAGE = "node:22-bookworm-slim";
const SUITE_TIMEOUT_MS = 20 * 60_000;

const CONFIG = 'import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: { include: ["test/**/*.test.ts"] } });\n';

function containers(night: string): string[] {
  const out = execFileSync(resolveDocker(), ["ps", "-a", "--filter", `name=^pbm-${night}-`, "--format", "{{.Names}}"], { env: dockerEnv(), encoding: "utf8" });
  return out.split("\n").filter((line) => line !== "");
}

function setup(extra: Partial<DockerTestBoxOptions> = {}) {
  const root = tempDir();
  const night = `dockertest-${randomBytes(4).toString("hex")}`;
  const state = join(root, "state");
  const box = new DockerTestBox({
    command: ["node", "node_modules/vitest/vitest.mjs", "run"],
    image: IMAGE,
    memory: "512m",
    cpus: 2,
    nightId: night,
    stateDir: state,
    reportDir: join(state, "reports"),
    ...extra,
  });
  const base = join(state, "worktrees", "baseline");
  mkdirSync(base, { recursive: true });
  copyFileSync(join(REPO, "package.json"), join(base, "package.json"));
  copyFileSync(join(REPO, "package-lock.json"), join(base, "package-lock.json"));
  const work = join(state, "worktrees", "gh-1", "proof");
  const make = (tests: Record<string, string>): string => {
    mkdirSync(join(work, "test"), { recursive: true });
    writeFileSync(join(work, ".git"), "gitdir: /nonexistent/clone/.git/worktrees/x\n");
    writeFileSync(join(work, "package.json"), '{ "type": "module" }\n');
    writeFileSync(join(work, "vitest.config.ts"), CONFIG);
    for (const [name, text] of Object.entries(tests)) {
      writeFileSync(join(work, "test", name), text);
    }
    return work;
  };
  return { box, night, base, make };
}

const HEAD = 'import { expect, it } from "vitest";\nimport * as fs from "node:fs";\n';

describe.skipIf(!enabled)("DockerTestBox with real Docker", () => {
  it(
    "a normal suite passes with a correct report, and leaves no container",
    async () => {
      const t = setup();
      await t.box.prepare("base", t.base);
      const work = t.make({ "ok.test.ts": `${HEAD}it("adds", () => { expect(1 + 1).toBe(2); });\n` });
      const run = await t.box.run(work, { timeoutMs: 120_000 });
      expect(run.problem).toBeUndefined();
      expect(run).toMatchObject({ ok: true, exitCode: 0 });
      // Docker's mount point is gone, so the same worktree can be used again.
      expect(await t.box.run(work, { timeoutMs: 120_000 })).toMatchObject({ ok: true, exitCode: 0 });
      expect(run.tests.map((x) => [x.file, x.name, x.status])).toEqual([["test/ok.test.ts", "adds", "passed"]]);
      expect(containers(t.night)).toEqual([]);
    },
    SUITE_TIMEOUT_MS,
  );

  it(
    "a worktree removed and made again at the same path is seen with its new content every time",
    async () => {
      const t = setup();
      await t.box.prepare("base", t.base);
      for (let round = 0; round < 10; round += 1) {
        rmSync(join(t.base, "..", "gh-1"), { recursive: true, force: true });
        const work = t.make({ "round.test.ts": `${HEAD}it("round", () => { expect(fs.readFileSync("/work/test/value.txt", "utf8")).toBe("${String(round)}"); });\n`, "value.txt": String(round) });
        const run = await t.box.run(work, { timeoutMs: 120_000 });
        expect(run.problem, String(round)).toBeUndefined();
        expect(run.ok, String(round)).toBe(true);
      }
      expect(containers(t.night)).toEqual([]);
    },
    SUITE_TIMEOUT_MS,
  );

  it(
    "the box is closed: no network, a read-only root, no .git, no home folder, no docker socket",
    async () => {
      const t = setup();
      await t.box.prepare("base", t.base);
      const work = t.make({
        "closed.test.ts": `${HEAD}
it("has no network", async () => { await expect(fetch("https://example.com")).rejects.toThrow(); });
it("cannot write outside /tmp and the worktree", () => {
  expect(() => fs.writeFileSync("/etc/pbm-probe", "x")).toThrow();
  fs.writeFileSync("/tmp/pbm-probe", "x");
});
it("does not see the clone's .git", () => { 
  // /dev/null is mounted over it: a write goes nowhere, and it cannot be taken away.
  fs.writeFileSync("/work/.git", "x");
  expect(fs.readFileSync("/work/.git", "utf8")).toBe("");
  expect(() => fs.unlinkSync("/work/.git")).toThrow();
  expect(() => fs.renameSync("/work/.git", "/work/git2")).toThrow();
});
it("does not see the home folder or the docker socket", () => {
  for (const path of ["/Users", "/home/${process.env["USER"] ?? "nobody"}", "/var/run/docker.sock", "/run/docker.sock", "/work/.pbm"]) { expect(fs.existsSync(path), path).toBe(false); }
});
it("has none of our variables", () => { expect(Object.keys(process.env).filter((n) => /TOKEN|KEY|SECRET/.test(n))).toEqual([]); });
`,
      });
      const run = await t.box.run(work, { timeoutMs: 120_000 });
      expect(run.problem).toBeUndefined();
      expect(run.tests.map((x) => [x.name, x.status])).toEqual([
        ["has no network", "passed"],
        ["cannot write outside /tmp and the worktree", "passed"],
        ["does not see the clone's .git", "passed"],
        ["does not see the home folder or the docker socket", "passed"],
        ["has none of our variables", "passed"],
      ]);
      expect(readFileSync(join(work, ".git"), "utf8")).toBe("gitdir: /nonexistent/clone/.git/worktrees/x\n");
      expect(run.ok).toBe(true);
    },
    SUITE_TIMEOUT_MS,
  );

  it(
    "a test that writes into node_modules and a typecheck on one file: green report, no write reaches the night's dependencies",
    async () => {
      const t = setup();
      await t.box.prepare("base", t.base);
      const work = t.make({
        "typed.test.ts": `${HEAD}it("writes into node_modules", () => { fs.writeFileSync("/work/node_modules/pbm-probe", "x"); expect(1).toBe(1); });\n`,
      });
      writeFileSync(join(work, "tsconfig.json"), '{ "compilerOptions": { "module": "nodenext", "moduleResolution": "nodenext", "strict": true, "noEmit": true, "skipLibCheck": true } }\n');
      writeFileSync(
        join(work, "vitest.config.ts"),
        'import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: { include: ["test/**/*.test.ts"], typecheck: { enabled: true, include: ["test/typed.test.ts"] } } });\n',
      );
      const run = await t.box.run(work, { timeoutMs: 120_000 });
      expect(run.problem).toBeUndefined();
      expect(run).toMatchObject({ ok: true, exitCode: 0 });
      expect(existsSync(join(t.box.dependencies as string, "pbm-probe"))).toBe(false);
      expect(containers(t.night)).toEqual([]);
    },
    SUITE_TIMEOUT_MS,
  );

  it(
    "a fork bomb ends as an ordinary failed run and leaves no container",
    async () => {
      const t = setup();
      await t.box.prepare("base", t.base);
      const work = t.make({
        "bomb.test.ts": `import { it } from "vitest";\nimport { spawn } from "node:child_process";\nit("forks", () => { for (;;) { spawn("sleep", ["600"], { stdio: "ignore" }); } });\n`,
      });
      const run = await t.box.run(work, { timeoutMs: 90_000 });
      expect(run.ok).toBe(false);
      expect(containers(t.night)).toEqual([]);
    },
    SUITE_TIMEOUT_MS,
  );

  it(
    "a memory hog ends as an ordinary failed run",
    async () => {
      const t = setup({ memory: "256m" });
      await t.box.prepare("base", t.base);
      const work = t.make({
        "hog.test.ts": `import { it } from "vitest";\nit("eats", () => { const keep: Buffer[] = []; for (;;) { keep.push(Buffer.alloc(32 * 1024 * 1024, 1)); } });\n`,
      });
      const run = await t.box.run(work, { timeoutMs: 90_000 });
      expect(run.ok).toBe(false);
      expect(run.timedOut).toBe(false);
      expect(containers(t.night)).toEqual([]);
    },
    SUITE_TIMEOUT_MS,
  );

  it(
    "an endless loop is killed at the timeout and leaves no container",
    async () => {
      const t = setup();
      await t.box.prepare("base", t.base);
      const work = t.make({ "loop.test.ts": `import { it } from "vitest";\nit("spins", () => { for (;;) { /* never */ } }, 600_000);\n` });
      const run = await t.box.run(work, { timeoutMs: 8_000 });
      expect(run).toMatchObject({ ok: false, timedOut: true });
      expect(containers(t.night)).toEqual([]);
    },
    SUITE_TIMEOUT_MS,
  );
});
