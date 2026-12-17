// Records the JSON reporter output of the Vitest installed at the root of this repository, from real runs
// of small throw-away projects. Nothing in the .json files next to this script is written by hand.
//
//   node test/fixtures/vitest-json/record.mjs
//
// Needs the root `node_modules` (`npm ci --ignore-scripts`). Each scenario is a tiny project in a fresh temp
// folder with the root `node_modules` linked in. Afterwards two things are rewritten in the text, and
// nothing else: the temp folder's real path becomes `/work`, and the real path of the root's
// `node_modules` (which shows up in stack frames inside Vitest) becomes `/work/node_modules`, so the files
// do not hold this machine's paths and parse the same everywhere.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = realpathSync(join(here, "..", "..", ".."));
const modules = realpathSync(join(repoRoot, "node_modules"));
const vitestMain = join(modules, "vitest", "vitest.mjs");
const version = JSON.parse(readFileSync(join(modules, "vitest", "package.json"), "utf8")).version;

const configFor = (include) => `import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: { include: ${JSON.stringify(include)} } });\n`;
const header = `import { describe, expect, it } from "vitest";\n`;

const scenarios = {
  // The fixture project's layout: tests under test/, named *.test.ts.
  "passing-suite": {
    description: "two files, all tests pass",
    files: {
      "vitest.config.ts": configFor(["test/**/*.test.ts"]),
      "src/math.ts": "export const add = (a: number, b: number): number => a + b;\n",
      "test/math.test.ts": `${header}import { add } from "../src/math.js";\ndescribe("add", () => {\n  it("adds", () => { expect(add(1, 2)).toBe(3); });\n  it("adds negatives", () => { expect(add(-1, -2)).toBe(-3); });\n});\n`,
      "test/other.test.ts": `${header}it("is true", () => { expect(true).toBe(true); });\n`,
    },
  },
  "assertion-failure": {
    description: "a test fails on expect() against a source function",
    files: {
      "vitest.config.ts": configFor(["test/**/*.test.ts"]),
      "src/math.ts": "export const add = (a: number, b: number): number => a + b + 1;\n",
      "test/math.test.ts": `${header}import { add } from "../src/math.js";\ndescribe("add", () => {\n  it("adds", () => { expect(add(1, 2)).toBe(3); });\n  it("returns a number", () => { expect(typeof add(1, 2)).toBe("number"); });\n});\n`,
    },
  },
  "load-error": {
    description: "one test file imports a module that does not exist; another file is fine",
    files: {
      "vitest.config.ts": configFor(["test/**/*.test.ts"]),
      "test/broken.test.ts": `${header}import "./missing.js";\nit("never runs", () => { expect(1).toBe(1); });\n`,
      "test/fine.test.ts": `${header}it("runs", () => { expect(1).toBe(1); });\n`,
    },
  },
  "thrown-from-source": {
    description: "a test fails because the function under test throws an Error",
    files: {
      "vitest.config.ts": configFor(["test/**/*.test.ts"]),
      "src/parse.ts": 'export function parse(text: string): number {\n  if (text === "") {\n    throw new Error("cannot parse an empty string");\n  }\n  return Number(text);\n}\n',
      "test/parse.test.ts": `${header}import { parse } from "../src/parse.js";\nit("parses an empty string as zero", () => { expect(parse("")).toBe(0); });\n`,
    },
  },
  "thrown-from-test-file": {
    description: "a test fails with a TypeError raised in the test file itself",
    files: {
      "vitest.config.ts": configFor(["test/**/*.test.ts"]),
      "src/math.ts": "export const add = (a: number, b: number): number => a + b;\n",
      "test/math.test.ts": `${header}import { add } from "../src/math.js";\nit("calls something that is not a function", () => {\n  const helper = undefined as unknown as () => number;\n  expect(helper() + add(1, 2)).toBe(3);\n});\n`,
    },
  },
  "timeout": {
    description: "a test takes longer than its own timeout",
    files: {
      "vitest.config.ts": configFor(["test/**/*.test.ts"]),
      "test/slow.test.ts": `${header}it("waits too long", async () => {\n  await new Promise((resolve) => setTimeout(resolve, 1500));\n  expect(1).toBe(1);\n}, 100);\n`,
    },
  },
  // The layout of cheerio: tests beside the source as src/**/*.spec.ts, no test folder.
  "spec-layout": {
    description: "tests beside the source as *.spec.ts; one passes, one fails, one is skipped, one is todo, nested describes",
    files: {
      "vitest.config.ts": configFor(["src/**/*.spec.ts"]),
      "src/slug.ts": 'export function slug(text: string): string {\n  return text.toLowerCase().replace(/ /g, "_");\n}\n',
      "src/slug.spec.ts": `${header}import { slug } from "./slug.js";\ndescribe("slug", () => {\n  describe("spaces", () => {\n    it("uses dashes", () => { expect(slug("Hello World")).toBe("hello-world"); });\n  });\n  it("lower-cases", () => { expect(slug("ABC")).toBe("abc"); });\n  it.skip("is skipped", () => { expect(1).toBe(2); });\n  it.todo("handles unicode");\n});\n`,
    },
  },
  "same-name-in-two-files": {
    description: "two files hold a test with the same name; one passes, one fails",
    files: {
      "vitest.config.ts": configFor(["src/**/*.spec.ts"]),
      "src/a.spec.ts": `${header}it("works", () => { expect(1).toBe(1); });\n`,
      "src/b.spec.ts": `${header}it("works", () => { expect(1).toBe(2); });\n`,
    },
  },
};

const index = {};
for (const [name, scenario] of Object.entries(scenarios)) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pbm-record-")));
  try {
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }\n');
    for (const [path, text] of Object.entries(scenario.files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    symlinkSync(modules, join(dir, "node_modules"), "dir");
    const outputFile = join(dir, "..", `pbm-record-${name}.json`);
    rmSync(outputFile, { force: true });
    const run = spawnSync(process.execPath, [vitestMain, "run", "--reporter=json", `--outputFile=${outputFile}`], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, CI: "true", NO_COLOR: "1", VITE_CONFIG_NATIVE_IGNORE_WARNING: "true" },
      encoding: "utf8",
    });
    let text = existsSync(outputFile) ? readFileSync(outputFile, "utf8") : undefined;
    rmSync(outputFile, { force: true });
    if (text !== undefined) {
      const urlOf = (path) => pathToFileURL(path).href.slice("file://".length);
      for (const [from, to] of [
        [modules, "/work/node_modules"],
        [urlOf(modules), "/work/node_modules"],
        [dir, "/work"],
        [urlOf(dir), "/work"],
      ]) {
        text = text.split(from).join(to);
      }
      writeFileSync(join(here, `${name}.json`), text);
    }
    index[name] = { description: scenario.description, exitCode: run.status, report: text !== undefined };
    console.log(`${name}: exit ${run.status}, report ${text === undefined ? "missing" : "recorded"}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
writeFileSync(join(here, "index.json"), `${JSON.stringify({ vitest: version, scenarios: index }, null, 2)}\n`);
