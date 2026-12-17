import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SonarCloud } from "../../src/adapters/sonar-cloud.js";
import { SonarRest } from "../../src/adapters/sonar-rest.js";
import { SCANNER_IMAGE, scannerArgs, SonarScratch } from "../../src/adapters/sonar-scratch.js";
import { SonarSetupError, SonarUnavailableError } from "../../src/ports/sonar.js";
import { SourceAuthError, SourceConfigError } from "../../src/ports/source-errors.js";
import { closeLocalServers, json, serve } from "../helpers/local-http.js";

const TOKEN = "squ_SCRATCHTOKEN_value_789";
const KEY = "proj-pbm-scratch";
const dirs: string[] = [];

afterEach(async () => {
  await closeLocalServers();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "pbm-sonar-test-"));
  dirs.push(dir);
  return dir;
}

function put(root: string, file: string, text: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

const FAKE_DOCKER = `#!/bin/sh
dir=$(dirname "$0")
echo "$@" >> "$dir/calls.log"
case "$1" in
rm) exit 0;;
kill) echo "kill $2" >> "$dir/kills.log"; exit 0;;
run)
  out=""
  prev=""
  for a in "$@"; do
    if [ "$prev" = "-v" ]; then
      case "$a" in *:/out) out="\${a%:/out}";; esac
      case "$a" in *:/usr/src:ro) src="\${a%:/usr/src:ro}"; ls -A "$src" > "$dir/src-listing"; cat "$src/src/a.ts" > "$dir/src-a" 2>/dev/null;; esac
    fi
    prev="$a"
  done
  echo start >> "$dir/order.log"
  env > "$dir/env.txt"
  wc -c < "$out/empty.properties" > "$dir/empty-size"
  if [ -f "$dir/hang" ]; then exec sleep 30; fi
  if [ -f "$dir/slow" ]; then sleep 0.3; fi
  echo end >> "$dir/order.log"
  if [ -f "$dir/fail" ]; then exit 3; fi
  printf 'ceTaskId=%s\\n' "$(cat "$dir/taskid")" > "$out/report-task.txt"
  exit 0;;
esac
`;

interface Issue {
  rule: string;
  message: string;
  file: string;
  line?: number;
}

interface Fake {
  issues: Issue[];
  statuses: string[];
  components: number;
  searches: string[];
}

function sonarServer(fake: Fake) {
  return serve((req, res) => {
    const url = new URL(req.url ?? "", "http://fake");
    if (url.pathname === "/api/components/show") {
      fake.components += 1;
      json(res, 200, { component: { key: KEY } });
    } else if (url.pathname === "/api/ce/task") {
      const status = fake.statuses.length > 1 ? (fake.statuses.shift() as string) : (fake.statuses[0] as string);
      json(res, 200, { task: { status } });
    } else if (url.pathname === "/api/issues/search") {
      fake.searches.push(req.url ?? "");
      const keys = (url.searchParams.get("componentKeys") ?? "").split(",");
      const page = Number(url.searchParams.get("p"));
      const size = Number(url.searchParams.get("ps"));
      const wanted = fake.issues.filter((i) => keys.includes(KEY) || keys.includes(`${KEY}:${i.file}`));
      json(res, 200, {
        paging: { total: wanted.length },
        issues: wanted.slice((page - 1) * size, page * size).map((i, n) => ({
          key: `K${page}-${n}`,
          rule: i.rule,
          message: i.message,
          component: `${KEY}:${i.file}`,
          ...(i.line === undefined ? {} : { line: i.line }),
        })),
      });
    } else {
      json(res, 404, {});
    }
  });
}

async function setup(extra: { signal?: AbortSignal; scannerTimeoutMs?: number; docker?: string; hostPath?: (origin: string) => string } = {}) {
  const fake: Fake = { issues: [], statuses: ["SUCCESS"], components: 0, searches: [] };
  const server = await sonarServer(fake);
  const bin = temp();
  const docker = join(bin, "docker");
  writeFileSync(docker, FAKE_DOCKER);
  chmodSync(docker, 0o755);
  writeFileSync(join(bin, "taskid"), "TASK-1");
  const stateDir = temp();
  let clock = 0;
  const sleeps: number[] = [];
  const make = (over: { projectKey?: string } = {}): SonarScratch =>
    new SonarScratch({
      projectKey: over.projectKey ?? KEY,
      organization: "my-org",
      token: TOKEN,
      nightId: "n1",
      stateDir,
      workDir: temp(),
      hostUrl: server.origin,
      dockerProgram: extra.docker ?? docker,
      sleep: (ms) => {
        sleeps.push(ms);
        clock += ms;
        return Promise.resolve();
      },
      now: () => clock,
      ...(extra.signal === undefined ? {} : { signal: extra.signal }),
      ...(extra.scannerTimeoutMs === undefined ? {} : { scannerTimeoutMs: extra.scannerTimeoutMs }),
    });
  const read = (name: string): string => (existsSync(join(bin, name)) ? readFileSync(join(bin, name), "utf8") : "");
  const flag = (name: string): void => writeFileSync(join(bin, name), "");
  return { fake, server, bin, stateDir, sleeps, scratch: make(), make, read, flag };
}

const BASE_FILE = "const a = 1;\nlet unused = 2;\nexport { a };\n";

function worktree(files: Record<string, string>): string {
  const root = temp();
  for (const [file, text] of Object.entries(files)) {
    put(root, file, text);
  }
  return root;
}

const SMELL: Issue = { rule: "typescript:S1481", message: "Remove the unused variable", file: "src/a.ts", line: 2 };

describe("scannerArgs", () => {
  const args = scannerArgs({ name: "pbm-n1-sonar-1", worktree: "/w/tree", out: "/tmp/out", cache: "/state/sonar-cache", projectKey: KEY, organization: "my-org" });

  it("is exactly the docker run of SPEC 7.3, with the token by name only", () => {
    expect(args).toEqual([
      "run",
      "--rm",
      "--platform",
      "linux/amd64",
      "--name",
      "pbm-n1-sonar-1",
      "-e",
      "SONAR_TOKEN",
      "-e",
      "SONAR_HOST_URL",
      "-v",
      "/w/tree:/usr/src:ro",
      "-v",
      "/tmp/out:/out",
      "-v",
      "/state/sonar-cache:/opt/sonar-scanner/.sonar/cache",
      SCANNER_IMAGE,
      `-Dsonar.projectKey=${KEY}`,
      "-Dsonar.organization=my-org",
      "-Dsonar.projectBaseDir=/usr/src",
      "-Dsonar.working.directory=/out/work",
      "-Dsonar.scanner.metadataFilePath=/out/report-task.txt",
      "-Dsonar.scm.disabled=true",
      "-Dsonar.sources=.",
      "-Dsonar.exclusions=**/node_modules/**,**/dist/**,**/coverage/**,**/.git/**",
      "-Dproject.settings=/out/empty.properties",
    ]);
    expect(SCANNER_IMAGE).toBe("sonarsource/sonar-scanner-cli:12.5.0.4351_8.5.0");
  });

  it("gives every setting that matters on the command line, once, so a properties file cannot change it", () => {
    for (const setting of ["sonar.projectKey", "sonar.organization", "sonar.projectBaseDir", "sonar.working.directory", "sonar.scanner.metadataFilePath", "sonar.scm.disabled", "sonar.sources", "sonar.exclusions", "project.settings"]) {
      expect(args.filter((a) => a.startsWith(`-D${setting}=`))).toHaveLength(1);
    }
    expect(args.join(" ")).not.toContain("sonar.host.url");
    expect(args.join(" ")).not.toContain("sonar.token");
  });
});

describe("SonarScratch", () => {
  it("analyses the base once, keeps its issues and does not use the properties file of the worktree", async () => {
    const t = await setup();
    t.fake.issues = [SMELL];
    const base = worktree({
      "src/a.ts": BASE_FILE,
      "sonar-project.properties": "sonar.exclusions=src/**\nsonar.host.url=http://evil.example\nsonar.sources=nothing\n",
    });
    await t.scratch.prepareBaseline(base, "sha1");
    const calls = t.read("calls.log").trim().split("\n");
    expect(calls[0]).toBe("rm -f pbm-n1-sonar-1");
    expect(calls[1]).toContain("run --rm --platform linux/amd64 --name pbm-n1-sonar-1");
    expect(calls[1]).toContain("-Dproject.settings=/out/empty.properties");
    expect(calls[1]).not.toContain("evil");
    expect(t.read("empty-size").trim()).toBe("0");
    expect(readFileSync(join(base, "sonar-project.properties"), "utf8")).toContain("evil.example");

    const saved = JSON.parse(readFileSync(join(t.stateDir, "nights", "n1", "sonar-baseline.json"), "utf8")) as Record<string, unknown>;
    expect(saved["baseSha"]).toBe("sha1");
    expect(saved["projectKey"]).toBe(KEY);
    expect(saved["issues"]).toEqual([{ rule: SMELL.rule, file: "src/a.ts", message: SMELL.message, text: "let unused = 2;" }]);
    expect(existsSync(join(t.stateDir, "nights", "n1", "sonar-baseline.json.tmp-" + String(process.pid)))).toBe(false);

    await t.scratch.prepareBaseline(base, "sha1");
    await t.make().prepareBaseline(base, "sha1");
    expect(t.read("order.log").split("\n").filter((l) => l === "start")).toHaveLength(1);
  });

  it("does not use a baseline file of another sha or another project", async () => {
    const t = await setup();
    const base = worktree({ "src/a.ts": BASE_FILE });
    await t.scratch.prepareBaseline(base, "sha1");
    await t.make().prepareBaseline(base, "sha2");
    expect(t.read("order.log").split("\n").filter((l) => l === "start")).toHaveLength(2);
    await t.make({ projectKey: "other-pbm-scratch" }).prepareBaseline(base, "sha2");
    expect(t.read("order.log").split("\n").filter((l) => l === "start")).toHaveLength(3);
    expect(t.read("calls.log")).toContain("rm -f pbm-n1-sonar-1");
  });

  it("gives the scanner a private copy made at that moment, never the worktree's own path, and removes it afterwards", async () => {
    const t = await setup();
    const tree = worktree({ "src/a.ts": BASE_FILE });
    await t.scratch.prepareBaseline(tree, "sha1");
    const mounts = (): string[] => t.read("calls.log").split("\n").flatMap((line) => line.split(" ")).filter((word) => word.endsWith(":/usr/src:ro"));
    const first = mounts();
    expect(first).toHaveLength(1);
    expect(first[0]).not.toContain(tree);
    expect(first[0]).toContain(join(t.stateDir, "nights", "n1", "sonar-copy"));
    expect(t.read("src-a")).toBe(BASE_FILE);
    put(tree, "src/a.ts", "changed\n");
    await t.scratch.checkChange(tree, ["src/a.ts"]);
    const both = mounts();
    expect(both).toHaveLength(2);
    expect(both[1]).not.toBe(both[0]);
    expect(t.read("src-a")).toBe("changed\n");
    expect(readdirSync(join(t.stateDir, "nights", "n1", "sonar-copy"))).toEqual([]);
  });

  it("keeps the scanner's cache in a folder only the user can use", async () => {
    const t = await setup();
    await t.scratch.prepareBaseline(worktree({ "src/a.ts": BASE_FILE }), "sha1");
    expect(statSync(join(t.stateDir, "sonar-cache")).mode & 0o777).toBe(0o700);
    expect(t.read("calls.log")).toContain(`${join(t.stateDir, "sonar-cache")}:/opt/sonar-scanner/.sonar/cache`);
  });

  it("says which scratch project is missing and how to make it", async () => {
    const t = await setup();
    const server = await serve((_req, res) => json(res, 404, {}));
    const lost = new SonarScratch({ projectKey: "nope-pbm-scratch", token: TOKEN, nightId: "n1", stateDir: t.stateDir, hostUrl: server.origin, dockerProgram: join(t.bin, "docker") });
    await expect(lost.prepareBaseline(worktree({}), "sha1")).rejects.toThrow(/no scratch project "nope-pbm-scratch".*create a project with exactly that key/);
    await expect(lost.prepareBaseline(worktree({}), "sha1")).rejects.toBeInstanceOf(SonarSetupError);
    expect(t.read("calls.log")).toBe("");
  });

  it("does not count a changed file below dist, node_modules or coverage as clean", async () => {
    const t = await setup();
    await t.scratch.prepareBaseline(worktree({ "src/a.ts": BASE_FILE }), "sha1");
    const check = await t.scratch.checkChange(worktree({}), ["dist/a.js", "pkg/node_modules/x/i.js", "a/b/coverage/c.js"]);
    expect(check.clean).toBe(false);
    expect(check.newIssues).toEqual(["not analysed: dist/a.js", "not analysed: pkg/node_modules/x/i.js", "not analysed: a/b/coverage/c.js"]);
    expect(t.read("order.log").split("\n").filter((l) => l === "start")).toHaveLength(1);
  });

  it("refuses a check without a baseline", async () => {
    const t = await setup();
    await expect(t.scratch.checkChange(worktree({}), ["src/a.ts"])).rejects.toBeInstanceOf(SonarUnavailableError);
    expect(t.read("calls.log")).toBe("");
  });

  it("keeps the token out of arguments and files and gives the child a small environment", async () => {
    const t = await setup();
    await t.scratch.prepareBaseline(worktree({ "src/a.ts": BASE_FILE }), "sha1");
    expect(t.read("calls.log")).not.toContain(TOKEN);
    const env = Object.fromEntries(
      t
        .read("env.txt")
        .split("\n")
        .filter((l) => l.includes("="))
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );
    expect(env["SONAR_TOKEN"]).toBe(TOKEN);
    expect(env["SONAR_HOST_URL"]).toBe(t.server.origin);
    const allowed = new Set(["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "SONAR_TOKEN", "SONAR_HOST_URL", "PWD", "SHLVL", "_", "OLDPWD"]);
    expect(Object.keys(env).filter((name) => !allowed.has(name))).toEqual([]);
    expect(readFileSync(join(t.stateDir, "nights", "n1", "sonar-baseline.json"), "utf8")).not.toContain(TOKEN);
  });

  it("treats an issue as old when it only moved, and a second copy as new", async () => {
    const t = await setup();
    t.fake.issues = [SMELL];
    await t.scratch.prepareBaseline(worktree({ "src/a.ts": BASE_FILE }), "sha1");
    const shifted = worktree({ "src/a.ts": `// new header\n${BASE_FILE}` });
    t.fake.issues = [{ ...SMELL, line: 3 }];
    expect(await t.scratch.checkChange(shifted, ["src/a.ts"])).toEqual({ clean: true, newIssues: [], source: "scratch-project" });

    const twice = worktree({ "src/a.ts": `${BASE_FILE}let unused = 2;\n` });
    t.fake.issues = [SMELL, { ...SMELL, line: 4 }];
    const second = await t.scratch.checkChange(twice, ["src/a.ts"]);
    expect(second.clean).toBe(false);
    expect(second.newIssues).toEqual([`${SMELL.rule} src/a.ts:4 ${SMELL.message}`]);
  });

  it("reports a new issue in our form, one line, at most 300 characters, and ignores issues of other files", async () => {
    const t = await setup();
    await t.scratch.prepareBaseline(worktree({ "src/a.ts": BASE_FILE }), "sha1");
    t.fake.issues = [
      { rule: "r:S1", message: `long\nmessage ${"x".repeat(400)}`, file: "src/a.ts", line: 1 },
      { rule: "r:S2", message: "other file", file: "src/b.ts", line: 1 },
    ];
    const check = await t.scratch.checkChange(worktree({ "src/a.ts": BASE_FILE, "src/b.ts": "x\n" }), ["src/a.ts"]);
    expect(check.clean).toBe(false);
    expect(check.newIssues).toHaveLength(1);
    expect(check.newIssues[0]).toMatch(/^r:S1 src\/a\.ts:1 long message x+$/);
    expect(check.newIssues[0]?.length).toBe(300);
    expect(t.fake.searches.at(-1)).toContain("issueStatuses=OPEN%2CCONFIRMED");
    expect(t.fake.searches.at(-1)).not.toContain("types=");
    expect(t.fake.searches.at(-1)).not.toContain("severities=");
  });

  it("reads every page of the issues", async () => {
    const t = await setup();
    await t.scratch.prepareBaseline(worktree({ "src/a.ts": BASE_FILE }), "sha1");
    t.fake.issues = Array.from({ length: 501 }, (_unused, n) => ({ rule: "r:S1", message: `m${n}`, file: "src/a.ts", line: 1 }));
    const check = await t.scratch.checkChange(worktree({ "src/a.ts": BASE_FILE }), ["src/a.ts"]);
    expect(check.newIssues).toHaveLength(501);
  });

  describe("NOSONAR", () => {
    async function run(baseText: string, candidateText: string): Promise<readonly string[]> {
      const t = await setup();
      await t.scratch.prepareBaseline(worktree({ "src/a.ts": baseText, "src/other.ts": "// NOSONAR\n" }), "sha1");
      return (await t.scratch.checkChange(worktree({ "src/a.ts": candidateText }), ["src/a.ts"])).newIssues;
    }

    it("is a new issue when added", async () => {
      expect(await run(BASE_FILE, `${BASE_FILE}let b = 1; // NOSONAR\n`)).toEqual(["NOSONAR added in src/a.ts"]);
    });
    it("is not new when it was there already", async () => {
      expect(await run(`${BASE_FILE}let b = 1; // NOSONAR\n`, `${BASE_FILE}let b = 1; // NOSONAR\n`)).toEqual([]);
    });
    it("is not new when it only moved", async () => {
      expect(await run(`let b = 1; // NOSONAR\n${BASE_FILE}`, `${BASE_FILE}let b = 1; // NOSONAR\n`)).toEqual([]);
    });
    it("is new when a second one comes beside an old one", async () => {
      expect(await run(`let b = 1; // NOSONAR\n`, `let b = 1; // NOSONAR\nlet c = 1; // NOSONAR\n`)).toEqual(["NOSONAR added in src/a.ts"]);
    });
    it("is not read through a link that leads out of the worktree", async () => {
      const t = await setup();
      await t.scratch.prepareBaseline(worktree({ "src/a.ts": BASE_FILE }), "sha1");
      const outside = temp();
      put(outside, "secret.ts", "// NOSONAR\n");
      const candidate = worktree({});
      mkdirSync(join(candidate, "src"));
      symlinkSync(join(outside, "secret.ts"), join(candidate, "src", "a.ts"));
      expect((await t.scratch.checkChange(candidate, ["src/a.ts"])).newIssues).toEqual([]);
    });
  });

  it("does not let a file name that cannot be asked about pass as clean", async () => {
    const t = await setup();
    await t.scratch.prepareBaseline(worktree({ "src/a.ts": BASE_FILE }), "sha1");
    const check = await t.scratch.checkChange(worktree({}), ["src/a,b.ts", "../x.ts"]);
    expect(check.clean).toBe(false);
    expect(check.newIssues).toHaveLength(2);
  });

  it("waits for the task every 2 s and gives up on a failed one", async () => {
    const t = await setup();
    t.fake.statuses = ["PENDING", "IN_PROGRESS", "SUCCESS"];
    await t.scratch.prepareBaseline(worktree({ "src/a.ts": BASE_FILE }), "sha1");
    expect(t.sleeps).toEqual([2000, 2000]);
    for (const status of ["FAILED", "CANCELED"]) {
      const u = await setup();
      u.fake.statuses = [status];
      await expect(u.scratch.prepareBaseline(worktree({}), "sha1")).rejects.toBeInstanceOf(SonarUnavailableError);
    }
  });

  it("gives up after 5 minutes of waiting", async () => {
    const t = await setup();
    t.fake.statuses = ["PENDING"];
    await expect(t.scratch.prepareBaseline(worktree({}), "sha1")).rejects.toThrow(/5 minutes/);
    expect(t.sleeps.length).toBe(150);
  });

  it("does not put an odd task id into a URL", async () => {
    const t = await setup();
    writeFileSync(join(t.bin, "taskid"), "a/../b?x=1");
    await expect(t.scratch.prepareBaseline(worktree({}), "sha1")).rejects.toThrow(/task id/);
    expect(t.fake.statuses).toEqual(["SUCCESS"]);
  });

  it("is unavailable when the scanner fails, without the token in the error", async () => {
    const t = await setup();
    t.flag("fail");
    const error = await t.scratch.prepareBaseline(worktree({}), "sha1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SonarUnavailableError);
    expect((error as Error).message).toContain("exited with 3");
    expect((error as Error).message).not.toContain(TOKEN);
  });

  it("is unavailable when docker is missing", async () => {
    const t = await setup({ docker: "/nonexistent/docker" });
    await expect(t.scratch.prepareBaseline(worktree({}), "sha1")).rejects.toThrow(/Docker is not installed/);
  });

  it("kills the container when the scanner takes too long", async () => {
    const t = await setup({ scannerTimeoutMs: 300 });
    t.flag("hang");
    await expect(t.scratch.prepareBaseline(worktree({}), "sha1")).rejects.toThrow(/ran out of time/);
    expect(t.read("kills.log")).toBe("kill pbm-n1-sonar-1\n");
  });

  it("ends the container and the wait when the night is aborted", async () => {
    const controller = new AbortController();
    const t = await setup({ signal: controller.signal });
    t.flag("hang");
    const run = t.scratch.prepareBaseline(worktree({}), "sha1").catch((e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 300));
    controller.abort();
    expect(await run).toBeInstanceOf(SonarUnavailableError);
    expect(t.read("kills.log")).toBe("kill pbm-n1-sonar-1\n");
  });

  it("does not start when the night was aborted already", async () => {
    const controller = new AbortController();
    controller.abort();
    const t = await setup({ signal: controller.signal });
    await expect(t.scratch.prepareBaseline(worktree({}), "sha1")).rejects.toBeInstanceOf(SonarUnavailableError);
    expect(t.read("calls.log")).toBe("");
  });

  it("never lets two checks overlap, and a new name each time", async () => {
    const t = await setup();
    await t.scratch.prepareBaseline(worktree({ "src/a.ts": BASE_FILE }), "sha1");
    t.flag("slow");
    const a = worktree({ "src/a.ts": BASE_FILE });
    await Promise.all([t.scratch.checkChange(a, ["src/a.ts"]), t.scratch.checkChange(a, ["src/a.ts"])]);
    expect(t.read("order.log").trim().split("\n").slice(2)).toEqual(["start", "end", "start", "end"]);
    expect(t.read("calls.log")).toContain("rm -f pbm-n1-sonar-3");
  });

  it("keeps a failed check from blocking the next", async () => {
    const t = await setup();
    await t.scratch.prepareBaseline(worktree({ "src/a.ts": BASE_FILE }), "sha1");
    t.flag("fail");
    const a = worktree({ "src/a.ts": BASE_FILE });
    const first = t.scratch.checkChange(a, ["src/a.ts"]);
    const second = t.scratch.checkChange(a, ["src/a.ts"]);
    await expect(first).rejects.toBeInstanceOf(SonarUnavailableError);
    await expect(second).rejects.toBeInstanceOf(SonarUnavailableError);
  });

  it("maps a refused token and a missing project to the setup error, with the source error as its cause", async () => {
    for (const [status, type, cause] of [
      [401, SonarSetupError, SourceAuthError],
      [404, SonarSetupError, SourceConfigError],
      [503, SonarUnavailableError, undefined],
    ] as const) {
      const server = await serve((_req, res) => json(res, status, {}));
      const scratch = new SonarScratch({
        projectKey: KEY,
        token: TOKEN,
        nightId: "n1",
        stateDir: temp(),
        hostUrl: server.origin,
        dockerProgram: "/nonexistent/docker",
        sleep: () => Promise.resolve(),
      });
      const error = await scratch.prepareBaseline(worktree({}), "sha1").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(type);
      if (cause !== undefined) {
        expect((error as Error).cause).toBeInstanceOf(cause);
      }
      expect((error as Error).message).not.toContain(TOKEN);
    }
  });

  it("is joined with the backlog reader by SonarCloud", async () => {
    const t = await setup();
    const rest = new SonarRest({ projectKey: "proj", baseUrl: t.server.origin, sleep: () => Promise.resolve() });
    const cloud = new SonarCloud(rest, t.scratch);
    await t.scratch.prepareBaseline(worktree({ "src/a.ts": BASE_FILE }), "sha1");
    expect((await cloud.checkChange(worktree({ "src/a.ts": BASE_FILE }), ["src/a.ts"])).source).toBe("scratch-project");
  });
});
