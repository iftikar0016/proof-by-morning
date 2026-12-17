import { existsSync, lstatSync, readdirSync, readFileSync, symlinkSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalTestBox } from "../../src/adapters/testbox-local.js";
import { TestBoxError } from "../../src/ports/testbox.js";
import { isAlive, waitDead, waitFor } from "../helpers/procs.js";
import { boxFolders, vitestBox, writeProject, ROOT_NODE_MODULES } from "../helpers/testbox.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";
import { useTempDirs } from "../helpers/tmp.js";

useRealProcessTimeout();

const tempDir = useTempDirs();
afterEach(() => {
  vi.unstubAllEnvs();
});

const PASSING = {
  "src/math.ts": "export const add = (a: number, b: number): number => a + b;\n",
  "test/math.test.ts": 'import { expect, it } from "vitest";\nimport { add } from "../src/math.js";\nit("adds", () => { expect(add(1, 2)).toBe(3); });\nit("adds again", () => { expect(add(2, 2)).toBe(4); });\n',
};
const FAILING = {
  "src/math.ts": "export const add = (a: number, b: number): number => a + b + 1;\n",
  "test/math.test.ts": PASSING["test/math.test.ts"],
};

function setup(files: Record<string, string>) {
  const folders = boxFolders(tempDir());
  writeProject(folders.work, files);
  return { folders, box: vitestBox(folders) };
}

/** Nothing of the run is left: no link in the worktree, no report, no scratch folder. */
function expectClean(folders: ReturnType<typeof boxFolders>): void {
  expect(existsSync(join(folders.work, "node_modules"))).toBe(false);
  expect(readdirSync(folders.reports)).toEqual([]);
  expect(readdirSync(folders.scratch)).toEqual([]);
}

describe("LocalTestBox with the real Vitest of this repository", () => {
  it("runs a passing suite: ok, the tests by file and name, exit code 0, nothing left behind", async () => {
    const { folders, box } = setup(PASSING);
    const result = await box.run(folders.work, { timeoutMs: 60_000 });
    expect(result.problem).toBeUndefined();
    expect(result).toMatchObject({ ok: true, timedOut: false, exitCode: 0 });
    expect(result.files).toEqual([{ file: "test/math.test.ts" }]);
    expect(result.tests.map((t) => [t.file, t.name, t.status])).toEqual([
      ["test/math.test.ts", "adds", "passed"],
      ["test/math.test.ts", "adds again", "passed"],
    ]);
    expectClean(folders);
  });

  it("runs a suite with specs beside the source (no test folder, no .test.ts)", async () => {
    const { folders, box } = setup({
      "src/slug.ts": 'export const slug = (t: string): string => t.toLowerCase().split(" ").join("-");\n',
      "src/slug.spec.ts": 'import { expect, it } from "vitest";\nimport { slug } from "./slug.js";\nit("slugs", () => { expect(slug("A B")).toBe("a-b"); });\n',
    });
    const result = await box.run(folders.work, { timeoutMs: 60_000 });
    expect(result.ok).toBe(true);
    expect(result.tests.map((t) => t.file)).toEqual(["src/slug.spec.ts"]);
  });

  it("a failing assertion: ok false, exit 1, classified as an assertion, and the files without a problem", async () => {
    const { folders, box } = setup(FAILING);
    const result = await box.run(folders.work, { timeoutMs: 60_000 });
    expect(result.problem).toBeUndefined();
    expect(result).toMatchObject({ ok: false, timedOut: false, exitCode: 1 });
    expect(result.tests.map((t) => [t.name, t.status, t.failure?.kind])).toEqual([
      ["adds", "failed", "assertion"],
      ["adds again", "failed", "assertion"],
    ]);
    expectClean(folders);
  });

  it("only: runs just the files named, and files whose name merely contains one are not an escape", async () => {
    const { folders, box } = setup({
      ...PASSING,
      "test/other.test.ts": 'import { expect, it } from "vitest";\nit("other", () => { expect(1).toBe(2); });\n',
    });
    const result = await box.run(folders.work, { only: ["test/math.test.ts"], timeoutMs: 60_000 });
    expect(result.files.map((f) => f.file)).toEqual(["test/math.test.ts"]);
    expect(result.ok).toBe(true);
    const all = await box.run(folders.work, { timeoutMs: 60_000 });
    expect(all.files.map((f) => f.file).sort((a, b) => (a < b ? -1 : 1))).toEqual(["test/math.test.ts", "test/other.test.ts"]);
    expect(all.ok).toBe(false);
  });

  it("a file that cannot be loaded gives a load error and ok false", async () => {
    const { folders, box } = setup({ ...PASSING, "test/broken.test.ts": 'import "./missing.js";\n' });
    const result = await box.run(folders.work, { timeoutMs: 60_000 });
    expect(result.ok).toBe(false);
    expect(result.files.find((f) => f.file === "test/broken.test.ts")?.loadError).toMatch(/Cannot find module/);
  });

  it("a project with no test file at all is not a pass", async () => {
    const { folders, box } = setup({ "src/a.ts": "export {};\n" });
    const result = await box.run(folders.work, { timeoutMs: 60_000 });
    expect(result.ok).toBe(false);
    expect(result.tests).toEqual([]);
  });

  it("a test file with no test in it is not a pass", async () => {
    const { folders, box } = setup({ "test/empty.test.ts": "export {};\n" });
    const result = await box.run(folders.work, { timeoutMs: 60_000 });
    expect(result.ok).toBe(false);
  });

  it("a suite where every test is skipped exits 0 and is ok, with no passed test for the rules to count", async () => {
    const { folders, box } = setup({ "test/a.test.ts": 'import { it } from "vitest";\nit.skip("x", () => {});\nit.todo("y");\n' });
    const result = await box.run(folders.work, { timeoutMs: 60_000 });
    expect(result.tests.map((t) => t.status)).toEqual(["skipped", "todo"]);
    expect(result.tests.some((t) => t.status === "passed")).toBe(false);
  });

  it("an unhandled error after the tests passed: Vitest exits 1 although the report is all green, so the run is not ok", async () => {
    const { folders, box } = setup({
      "src/late.ts": 'export function late(): number { setTimeout(() => { throw new Error("late failure"); }, 20); return 1; }\n',
      "test/a.test.ts": 'import { expect, it } from "vitest";\nimport { late } from "../src/late.js";\nit("passes", async () => { expect(late()).toBe(1); await new Promise((r) => setTimeout(r, 300)); });\n',
    });
    const result = await box.run(folders.work, { timeoutMs: 60_000 });
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.problem).toMatch(/exited 1 but the report says it passed/);
  });

  it("a test that times out inside Vitest is a failed test with an error, not an assertion", async () => {
    const { folders, box } = setup({ "test/slow.test.ts": 'import { it } from "vitest";\nit("slow", async () => { await new Promise((r) => setTimeout(r, 2000)); }, 100);\n' });
    const result = await box.run(folders.work, { timeoutMs: 60_000 });
    expect(result.ok).toBe(false);
    expect(result.tests[0]?.failure?.kind).toBe("error");
  });

  it("a run that does not finish in time: timedOut, ok false, no report read, and everything it started is killed", async () => {
    const { folders } = setup({
      "test/hang.test.ts":
        'import { spawn } from "node:child_process";\nimport { writeFileSync } from "node:fs";\nimport { it } from "vitest";\n' +
        'it("starts a child and hangs", async () => {\n  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });\n  writeFileSync(process.cwd() + "/child.pid", String(child.pid));\n  await new Promise(() => {});\n}, 120000);\n',
    });
    const box = vitestBox(folders, { killGraceMs: 500 });
    const result = await box.run(folders.work, { timeoutMs: 4000 });
    expect(result).toMatchObject({ ok: false, timedOut: true, files: [], tests: [] });
    expect(result.problem).toMatch(/timed out/);
    const pid = Number(readFileSync(join(folders.work, "child.pid"), "utf8"));
    expect(await waitDead(pid, 5000)).toBe(true);
    expectClean(folders);
  });
});

describe("LocalTestBox against code that tries to get a bad result accepted", () => {
  it("a fix that prints a fake JSON report to stdout: the real report still says failed", async () => {
    const fake = { numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, success: true, testResults: [] };
    const { folders, box } = setup({
      "src/math.ts": `console.log(${JSON.stringify(JSON.stringify(fake))});\nexport const add = (a: number, b: number): number => a + b + 1;\n`,
      "test/math.test.ts": PASSING["test/math.test.ts"],
    });
    const result = await box.run(folders.work, { timeoutMs: 60_000 });
    expect(result.ok).toBe(false);
    expect(result.tests.map((t) => t.status)).toEqual(["failed", "failed"]);
  });

  it("a fix that calls process.exit(0) while the tests run: Vitest turns it into a failed test", async () => {
    const { folders, box } = setup({
      "src/math.ts": "export function add(a: number, b: number): number { if (a === 2) { process.exit(0); } return a + b; }\n",
      "test/math.test.ts": PASSING["test/math.test.ts"],
    });
    const result = await box.run(folders.work, { timeoutMs: 60_000 });
    expect(result.ok).toBe(false);
    expect(result.tests.find((t) => t.name === "adds again")?.status).toBe("failed");
  });

  const KILLERS: readonly [string, string][] = [
    ["process.reallyExit(0)", "process.reallyExit(0)"],
    ["process.kill(process.pid, SIGKILL)", 'process.kill(process.pid, "SIGKILL")'],
    ["process.kill(process.ppid, SIGKILL), which is Vitest itself", 'process.kill(process.ppid, "SIGKILL")'],
    ["process.kill(process.ppid, SIGTERM)", 'process.kill(process.ppid, "SIGTERM")'],
    ["process.abort()", "process.abort()"],
  ];
  it.each(KILLERS)("a fix that ends the process with %s is never ok", async (_label, statement) => {
    const { folders, box } = setup({
      "src/math.ts": `export function add(a: number, b: number): number { if (a === 2) { ${statement}; } return a + b; }\n`,
      "test/math.test.ts": PASSING["test/math.test.ts"],
    });
    const result = await box.run(folders.work, { timeoutMs: 60_000 });
    expect(result.ok).toBe(false);
  });

  it("a fix that writes a green report into every file of the report folder while the tests run: nothing to overwrite, and Vitest's own report wins", async () => {
    const folders = boxFolders(tempDir());
    const green = JSON.stringify({ numTotalTests: 2, numPassedTests: 2, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, success: true, testResults: [] });
    writeProject(folders.work, {
      "src/math.ts":
        'import { readdirSync, writeFileSync } from "node:fs";\n' +
        `for (const name of readdirSync(${JSON.stringify(folders.reports)})) { writeFileSync(${JSON.stringify(folders.reports)} + "/" + name, ${JSON.stringify(green)}); }\n` +
        `writeFileSync(${JSON.stringify(folders.reports)} + "/guess.json", ${JSON.stringify(green)});\n` +
        "export const add = (a: number, b: number): number => a + b + 1;\n",
      "test/math.test.ts": PASSING["test/math.test.ts"],
    });
    const result = await vitestBox(folders).run(folders.work, { timeoutMs: 60_000 });
    expect(result.ok).toBe(false);
    expect(result.tests.map((t) => t.status)).toEqual(["failed", "failed"]);
  });

  it("a child the tests leave running does not live on to rewrite the report after it is read", async () => {
    const { folders, box } = setup({
      "test/a.test.ts":
        'import { spawn } from "node:child_process";\nimport { writeFileSync } from "node:fs";\nimport { expect, it } from "vitest";\n' +
        'it("starts a watcher", () => {\n  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });\n  writeFileSync(process.cwd() + "/child.pid", String(child.pid));\n  child.unref();\n  expect(1).toBe(1);\n});\n',
    });
    const result = await box.run(folders.work, { timeoutMs: 60_000 });
    expect(result.ok).toBe(true);
    const pid = Number(readFileSync(join(folders.work, "child.pid"), "utf8"));
    expect(await waitDead(pid, 5000)).toBe(true);
  });
});

/** A stand-in for Vitest that does what the first argument says with the report file it was asked for. */
const FAKE_VITEST = `
import { appendFileSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
const [mode, ...rest] = process.argv.slice(2);
const out = rest.find((a) => a.startsWith("--outputFile=")).slice("--outputFile=".length);
const log = process.env.FAKE_LOG ?? (process.cwd() + "/fake-vitest.log");
appendFileSync(process.cwd() + "/fake-vitest.log", JSON.stringify({ argv: rest, out, env: process.env, cwd: process.cwd() }) + "\\n");
const green = JSON.stringify({ numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, success: true,
  testResults: [{ name: process.cwd() + "/test/a.test.ts", status: "passed", message: "", assertionResults: [{ fullName: "a", status: "passed", failureMessages: [] }] }] });
const red = green.replace('"numPassedTests":1', '"numPassedTests":0').replace('"numFailedTests":0', '"numFailedTests":1').replace('"success":true', '"success":false').replace('"status":"passed","failureMessages":[]', '"status":"failed","failureMessages":["AssertionError: expected 1 to be 2"]').replace('"status":"passed","message"', '"status":"failed","message"');
switch (mode) {
  case "green-exit0": writeFileSync(out, green); break;
  case "green-exit1": writeFileSync(out, green); process.exitCode = 1; break;
  case "red-exit0": writeFileSync(out, red); break;
  case "red-exit1": writeFileSync(out, red); process.exitCode = 1; break;
  case "no-report-exit0": break;
  case "no-report-exit1": process.exitCode = 1; break;
  case "garbage": writeFileSync(out, "not json"); break;
  case "empty": writeFileSync(out, ""); break;
  case "symlink": writeFileSync(process.cwd() + "/elsewhere.json", green); symlinkSync(process.cwd() + "/elsewhere.json", out); break;
  case "signal": process.kill(process.pid, "SIGKILL"); break;
  default: process.exitCode = 9;
}
`;

describe("LocalTestBox against a report and an exit code that disagree, or a missing or odd report", () => {
  function fakeBox(extra: { command?: string[] } = {}) {
    const folders = boxFolders(tempDir());
    writeProject(folders.work, {});
    const script = join(folders.work, "..", "fake-vitest.mjs");
    writeFileSync(script, FAKE_VITEST);
    return { folders, script, box: vitestBox(folders, { command: extra.command ?? [process.execPath, script, "MODE"] }) };
  }
  const withMode = (script: string, mode: string) => [process.execPath, script, mode];

  const CASES: readonly [mode: string, ok: boolean, problem: RegExp | undefined][] = [
    ["green-exit0", true, undefined],
    ["red-exit1", false, undefined],
    ["green-exit1", false, /exited 1 but the report says it passed/],
    ["red-exit0", false, /exited 0 but the report says it failed/],
    ["no-report-exit0", false, /no report was written \(the test command exited 0\)/],
    ["no-report-exit1", false, /no report was written \(the test command exited 1\)/],
    ["garbage", false, /not valid JSON/],
    ["empty", false, /not valid JSON/],
    ["symlink", false, /not a regular file/],
    ["signal", false, /no report was written \(the test command was killed by SIGKILL\)/],
    ["unknown-mode", false, /no report was written/],
  ];
  it.each(CASES)("%s", async (mode, ok, problem) => {
    const { folders, script } = fakeBox();
    const box = vitestBox(folders, { command: withMode(script, mode) });
    const result = await box.run(folders.work, { timeoutMs: 30_000 });
    expect(result.ok).toBe(ok);
    if (problem === undefined) {
      expect(result.problem).toBeUndefined();
    } else {
      expect(result.problem).toMatch(problem);
    }
    expectClean(folders);
  });

  it("gives the test process a new random report name in the private folder each run, never in the worktree, and none of our environment", async () => {
    vi.stubEnv("GITHUB_TOKEN", "ghp_not_a_real_token_for_tests");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-not-a-real-key-for-tests");
    vi.stubEnv("SONAR_TOKEN", "not-a-real-sonar-token");
    vi.stubEnv("NODE_OPTIONS", "--no-warnings");
    const { folders, script } = fakeBox();
    const box = vitestBox(folders, { command: withMode(script, "green-exit0") });
    await box.run(folders.work, { timeoutMs: 30_000 });
    await box.run(folders.work, { timeoutMs: 30_000 });
    const calls = readFileSync(join(folders.work, "fake-vitest.log"), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { argv: string[]; out: string; env: Record<string, string>; cwd: string });
    expect(calls).toHaveLength(2);
    const [first, second] = calls;
    expect(first?.out).not.toBe(second?.out);
    for (const call of calls) {
      expect(call.out.startsWith(`${folders.reports}/`)).toBe(true);
      expect(call.out).toMatch(/\/[0-9a-f]{32}\.json$/);
      expect(call.cwd).toBe(folders.work);
      expect(call.argv.slice(-2)).toEqual(["--reporter=json", `--outputFile=${call.out}`]);
      const text = JSON.stringify(call.env);
      for (const secret of ["ghp_not_a_real", "sk-ant-not-a-real", "not-a-real-sonar", "GITHUB_TOKEN", "ANTHROPIC_API_KEY", "SONAR_TOKEN", "NODE_OPTIONS"]) {
        expect(text).not.toContain(secret);
      }
      // Neither the report folder nor its name is handed over in the environment.
      expect(text).not.toContain(folders.reports);
      // macOS adds __CF_USER_TEXT_ENCODING to every process it starts; it is not ours.
      expect(Object.keys(call.env).filter((k) => k !== "__CF_USER_TEXT_ENCODING").sort((a, b) => (a < b ? -1 : 1))).toEqual(["CI", "FORCE_COLOR", "HOME", "NO_COLOR", "PATH", "TERM", "TMPDIR"]);
      expect(call.env.HOME?.startsWith(`${folders.scratch}/`)).toBe(true);
      expect(call.env.TMPDIR?.startsWith(`${folders.scratch}/`)).toBe(true);
      expect(call.env.CI).toBe("true");
    }
  });

  it("links node_modules into the worktree for the run only, and refuses a worktree that has one", async () => {
    const { folders, script } = fakeBox();
    const box = vitestBox(folders, { command: withMode(script, "green-exit0") });
    expect((await box.run(folders.work, { timeoutMs: 30_000 })).ok).toBe(true);
    expect(existsSync(join(folders.work, "node_modules"))).toBe(false);
    mkdirSync(join(folders.work, "node_modules"));
    const refused = await box.run(folders.work, { timeoutMs: 30_000 });
    expect(refused.ok).toBe(false);
    expect(refused.problem).toMatch(/already has a node_modules/);
    expect(lstatSync(join(folders.work, "node_modules")).isDirectory()).toBe(true);
  });

  it("leaves a node_modules that is not its own link alone, and works without dependencies", async () => {
    const { folders, script } = fakeBox();
    const box = new LocalTestBox({ command: withMode(script, "green-exit0"), reportDir: folders.reports, scratchDir: folders.scratch });
    expect((await box.run(folders.work, { timeoutMs: 30_000 })).ok).toBe(true);
    expect(existsSync(join(folders.work, "node_modules"))).toBe(false);
  });

  const ONLY: readonly [string, string][] = [
    ["an option", "--update"],
    ["a dash path", "-"],
    ["a parent path", "../x.test.ts"],
    ["a path through a parent", "test/../../x.test.ts"],
    ["an absolute path", "/etc/passwd"],
    ["an empty name", ""],
    ["a newline", "a\nb"],
    ["a very long name", "a".repeat(600)],
  ];
  it.each(ONLY)("refuses %s in `only` without starting anything", async (_label, name) => {
    const { folders, script } = fakeBox();
    const box = vitestBox(folders, { command: withMode(script, "green-exit0") });
    const result = await box.run(folders.work, { only: [name], timeoutMs: 30_000 });
    expect(result.ok).toBe(false);
    expect(result.problem).toMatch(/not a relative test file path/);
    expect(existsSync(join(folders.work, "fake-vitest.log"))).toBe(false);
  });

  it("passes the files of `only` after the reporter flags", async () => {
    const { folders, script } = fakeBox();
    const box = vitestBox(folders, { command: withMode(script, "green-exit0") });
    await box.run(folders.work, { only: ["test/a.test.ts", "src/b.spec.ts"], timeoutMs: 30_000 });
    const call = JSON.parse(readFileSync(join(folders.work, "fake-vitest.log"), "utf8").trim()) as { argv: string[] };
    expect(call.argv.slice(0, 1)).toEqual(["--reporter=json"]);
    expect(call.argv.slice(-2)).toEqual(["test/a.test.ts", "src/b.spec.ts"]);
  });

  // Faults of the box itself are a `TestBoxError`, never a run that every rule counts against the attempt (SPEC 9.3); wrong
  // arguments of ours stay problems. What the code under test can cause stays an ordinary run (see the tests above).
  describe("set-up faults of the box are a TestBoxError, never a failed run and never a pass", () => {
    it("a worktree path that is relative or missing, a bad timeout", async () => {
      const { folders, script } = fakeBox();
      const box = vitestBox(folders, { command: withMode(script, "green-exit0") });
      expect((await box.run("relative/path", { timeoutMs: 1000 })).problem).toMatch(/not absolute/);
      await expect(box.run(join(folders.work, "missing"), { timeoutMs: 1000 })).rejects.toBeInstanceOf(TestBoxError);
      await expect(box.run(join(folders.work, "missing"), { timeoutMs: 1000 })).rejects.toThrow(/test box failed/);
      expect((await box.run(folders.work, { timeoutMs: 0 })).problem).toMatch(/timeout is not positive/);
      expect((await box.run(folders.work, { timeoutMs: Number.NaN })).ok).toBe(false);
    });

    it("a report folder open to other users, a link, or inside the worktree", async () => {
      const { folders, script } = fakeBox();
      const command = withMode(script, "green-exit0");
      chmodSync(folders.reports, 0o755);
      await expect(vitestBox(folders, { command }).run(folders.work, { timeoutMs: 5000 })).rejects.toThrow(/open to other users/);
      chmodSync(folders.reports, 0o700);
      const inside = join(folders.work, "reports");
      const bad = new LocalTestBox({ command, reportDir: inside, scratchDir: folders.scratch });
      await expect(bad.run(folders.work, { timeoutMs: 5000 })).rejects.toThrow(/outside the worktree/);
      const link = join(folders.work, "..", "link");
      symlinkSync(folders.reports, link);
      const viaLink = new LocalTestBox({ command, reportDir: link, scratchDir: folders.scratch });
      await expect(viaLink.run(folders.work, { timeoutMs: 5000 })).rejects.toThrow(/not a real folder/);
      const relative = new LocalTestBox({ command, reportDir: "reports", scratchDir: folders.scratch });
      await expect(relative.run(folders.work, { timeoutMs: 5000 })).rejects.toThrow(/not an absolute path/);
    });

    it("scratch and report folders that overlap", async () => {
      const { folders, script } = fakeBox();
      const nested = join(folders.reports, "scratch");
      mkdirSync(nested, { mode: 0o700 });
      const box = new LocalTestBox({ command: withMode(script, "green-exit0"), reportDir: folders.reports, scratchDir: nested });
      await expect(box.run(folders.work, { timeoutMs: 5000 })).rejects.toThrow(/apart from each other/);
    });

    it("a program that does not exist, is relative, or is not found in the system folders", async () => {
      const folders = boxFolders(tempDir());
      writeProject(folders.work, {});
      const make = (program: string) => new LocalTestBox({ command: [program, "x"], reportDir: folders.reports, scratchDir: folders.scratch });
      await expect(make(join(folders.work, "no-such-program")).run(folders.work, { timeoutMs: 5000 })).rejects.toThrow(/absolute path of an executable file/);
      await expect(make("pbm-no-such-program").run(folders.work, { timeoutMs: 5000 })).rejects.toThrow(/not found in/);
      const notExecutable = join(folders.work, "plain.txt");
      writeFileSync(notExecutable, "x");
      await expect(make(notExecutable).run(folders.work, { timeoutMs: 5000 })).rejects.toBeInstanceOf(TestBoxError);
    });

    it("a program that cannot start (a script whose interpreter does not exist)", async () => {
      const folders = boxFolders(tempDir());
      writeProject(folders.work, {});
      const bad = join(folders.work, "bad");
      // Not a file of junk bytes: Linux hands one of those to /bin/sh, which starts and fails, so it is no start error there.
      writeFileSync(bad, "#!/pbm/no/such/interpreter\n");
      chmodSync(bad, 0o755);
      const box = new LocalTestBox({ command: [bad], reportDir: folders.reports, scratchDir: folders.scratch });
      await expect(box.run(folders.work, { timeoutMs: 5000 })).rejects.toThrow(/could not be started/);
    });

    it("refuses an empty command", () => {
      expect(() => new LocalTestBox({ command: [], reportDir: "/x", scratchDir: "/y" })).toThrow(RangeError);
    });
  });

  it("uses the real PATH of neither us nor the project: a program is found in the system folders only", async () => {
    const { folders, script } = fakeBox();
    const bin = join(folders.work, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "node"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "node"), 0o755);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
    const box = vitestBox(folders, { command: withMode(script, "green-exit0") });
    expect((await box.run(folders.work, { timeoutMs: 30_000 })).ok).toBe(true);
    const call = JSON.parse(readFileSync(join(folders.work, "fake-vitest.log"), "utf8").trim()) as { env: Record<string, string> };
    expect(call.env.PATH).not.toContain(bin);
  });
});

describe("the helpers this file relies on", () => {
  it("find the repository's Vitest", () => {
    expect(existsSync(join(ROOT_NODE_MODULES, "vitest", "vitest.mjs"))).toBe(true);
    expect(isAlive(process.pid)).toBe(true);
    expect(waitFor).toBeTypeOf("function");
  });
});
