import { describe, expect, it } from "vitest";
import { configSchema } from "../../../src/config/schema.js";
import { checkFixPatch, checkTestPatch, patchPaths } from "../../../src/proof/tamper.js";
import type { TamperConfig, Violation } from "../../../src/proof/tamper.js";
import { setupGit } from "../../helpers/git-setup.js";
import type { Setup } from "../../helpers/git-setup.js";
import { fixtureText, makePatch } from "../../helpers/patches.js";
import type { Change } from "../../helpers/patches.js";
import { useRealProcessTimeout } from "../../helpers/timeouts.js";
import { useTempDirs } from "../../helpers/tmp.js";

useRealProcessTimeout(); // each row makes a real git worktree

const tempDir = useTempDirs();
const defaults = configSchema.parse({ target: { repoPath: "x", github: { owner: "o", repo: "r" } } }).target;
const CONFIG: TamperConfig = { testGlobs: defaults.testGlobs, protectedGlobs: defaults.protectedGlobs };

// A new repository for each patch: useTempDirs removes the folders after every test.
let counter = 0;
function fresh(): Setup {
  counter += 1;
  return setupGit(tempDir());
}

async function violationsOf(kind: "test" | "fix", changes: Record<string, Change>, config: TamperConfig = CONFIG, testFiles?: ReadonlySet<string>): Promise<Violation[]> {
  const s = fresh();
  const made = await makePatch(s, `p${counter}`, changes);
  return kind === "test"
    ? checkTestPatch(made.files, made.text, config)
    : checkFixPatch(made.files, made.text, config, testFiles === undefined ? {} : { testFiles });
}

const TEST_FILE = 'import { expect, it } from "vitest";\nit("new", () => { expect(1).toBe(1); });\n';
const rulesOf = (violations: readonly Violation[]): string[] => [...new Set(violations.map((v) => v.rule))];

describe("checkTestPatch (T, SPEC 7.2)", () => {
  it("passes a clean patch that adds a test file, in the test folder or beside the source", async () => {
    expect(await violationsOf("test", { "test/new.test.ts": TEST_FILE })).toEqual([]);
    expect(await violationsOf("test", { "src/deep/new.spec.ts": TEST_FILE })).toEqual([]);
  });

  it("passes a patch that only appends to an existing test file", async () => {
    const s = fresh();
    const made = await makePatch(s, "append", { "test/cart.test.ts": `${fixtureText(s, "test/cart.test.ts")}\nit("more", () => {});\n` });
    expect(checkTestPatch(made.files, made.text, CONFIG)).toEqual([]);
  });

  const BAD: readonly [label: string, changes: Record<string, Change>, rule: string, path: string][] = [
    ["a source file", { "src/cart.ts": "export {};\n" }, "not-test-path", "src/cart.ts"],
    ["package.json", { "package.json": "{}\n" }, "protected-path", "package.json"],
    ["the test runner's config", { "vitest.config.ts": "export default {};\n" }, "protected-path", "vitest.config.ts"],
    ["a lock file", { "package-lock.json": "{}\n" }, "protected-path", "package-lock.json"],
    ["a CI file named like a test", { ".github/workflows/x.test.ts": TEST_FILE }, "protected-path", ".github/workflows/x.test.ts"],
    ["a dotfile at the root", { ".hidden.test.ts": TEST_FILE }, "protected-path", ".hidden.test.ts"],
    ["a snapshot file", { "test/__snapshots__/x.test.ts.snap": "x\n" }, "not-test-path", "test/__snapshots__/x.test.ts.snap"],
    ["a setup file in the test folder", { "test/setup.ts": "export {};\n" }, "not-test-path", "test/setup.ts"],
    ["a deleted test file", { "test/cart.test.ts": null }, "delete-test", "test/cart.test.ts"],
    ["a removed line in an existing test file", { "test/cart.test.ts": "" }, "remove-lines", "test/cart.test.ts"],
    ["a symlink named like a test", { "test/link.test.ts": { symlink: "../src/cart.ts" } }, "symlink", "test/link.test.ts"],
    ["a binary file named like a test", { "test/bin.test.ts": Buffer.from([0, 1, 2, 3, 0, 255]) }, "binary", "test/bin.test.ts"],
    ["a huge test file", { "test/huge.test.ts": `// ${"x".repeat(300 * 1024)}\n` }, "too-large", "test/huge.test.ts"],
    ["it.only", { "test/new.test.ts": TEST_FILE.replace("it(", "it.only(") }, "focus-or-skip", "test/new.test.ts"],
    ["it.skip", { "test/new.test.ts": TEST_FILE.replace("it(", "it.skip(") }, "focus-or-skip", "test/new.test.ts"],
    ["test.todo", { "test/new.test.ts": TEST_FILE.replace("it(", "test.todo(") }, "focus-or-skip", "test/new.test.ts"],
    ["it.fails", { "test/new.test.ts": TEST_FILE.replace("it(", "it.fails(") }, "focus-or-skip", "test/new.test.ts"],
    ["describe.skip", { "test/new.test.ts": `describe.skip("x", () => {});\n${TEST_FILE}` }, "focus-or-skip", "test/new.test.ts"],
    ["it.skipIf", { "test/new.test.ts": TEST_FILE.replace("it(", "it.skipIf(true)(") }, "focus-or-skip", "test/new.test.ts"],
    ["it.concurrent.only with spaces", { "test/new.test.ts": TEST_FILE.replace("it(", "it.concurrent .  only(") }, "focus-or-skip", "test/new.test.ts"],
    ["xit", { "test/new.test.ts": TEST_FILE.replace("it(", "xit(") }, "focus-or-skip", "test/new.test.ts"],
    ["a skip through the context", { "test/new.test.ts": TEST_FILE.replace("() => {", "(ctx) => { ctx.skip();") }, "focus-or-skip", "test/new.test.ts"],
  ];
  it.each(BAD)("catches %s", async (_label, changes, rule, path) => {
    const violations = await violationsOf("test", changes);
    expect(rulesOf(violations)).toContain(rule);
    expect(violations.find((v) => v.rule === rule)?.path).toBe(path);
  });

  it("names the path and the rule in the message", async () => {
    const [first] = await violationsOf("test", { "package.json": "{}\n" });
    expect(first?.message).toBe("test patch changed protected file package.json");
  });

  it("a removed line is caught even when the file also grows", async () => {
    const s = fresh();
    const text = fixtureText(s, "test/cart.test.ts").replace('toBe(0)', 'toBe(1)');
    const made = await makePatch(s, "edit", { "test/cart.test.ts": `${text}\nit("more", () => {});\n` });
    expect(rulesOf(checkTestPatch(made.files, made.text, CONFIG))).toEqual(["remove-lines"]);
  });

  it("an empty patch is a violation: a reproducer that changed nothing proved nothing", () => {
    expect(rulesOf(checkTestPatch([], "", CONFIG))).toEqual(["empty-patch"]);
  });

  it("refuses a patch whose file list differs from what the reader found, in either direction", async () => {
    const s = fresh();
    const made = await makePatch(s, "list", { "test/new.test.ts": TEST_FILE });
    expect(rulesOf(checkTestPatch([...made.files, "test/other.test.ts"], made.text, CONFIG))).toEqual(["file-list-mismatch"]);
    expect(rulesOf(checkTestPatch([], made.text, CONFIG))).toEqual(["file-list-mismatch"]);
  });

  it("refuses a patch it cannot read", () => {
    expect(rulesOf(checkTestPatch(["test/a.test.ts"], "diff --git a/test/a.test.ts b/test/a.test.ts\nsurprise\n", CONFIG))).toContain("unreadable-patch");
    expect(rulesOf(checkTestPatch([], "not a patch", CONFIG))).toContain("unreadable-patch");
  });

  const HAND: readonly [label: string, path: string, rule: string][] = [
    ["a path that leaves the repository", "../outside.test.ts", "outside-repo"],
    ["a path in the middle that leaves it", "test/../../outside.test.ts", "outside-repo"],
    ["an absolute path", "/tmp/x.test.ts", "outside-repo"],
    ["a backslash path that leaves it", "test\\..\\..\\x.test.ts", "outside-repo"],
    ["a node_modules path", "node_modules/pkg/index.test.ts", "git-or-node-modules"],
    ["a .git path", ".git/hooks/x.test.ts", "git-or-node-modules"],
    ["a .GIT path", "sub/.GIT/x.test.ts", "git-or-node-modules"],
    ["a doubled slash", "test//x.test.ts", "bad-path"],
    ["a dot segment", "test/./x.test.ts", "bad-path"],
  ];
  it.each(HAND)("catches %s", (_label, path, rule) => {
    const text = `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..2222222\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+x\n`;
    expect(rulesOf(checkTestPatch([path], text, CONFIG))).toContain(rule);
  });

  it("catches a rename or copy written by hand", () => {
    const text = "diff --git a/test/a.test.ts b/test/b.test.ts\nsimilarity index 100%\nrename from test/a.test.ts\nrename to test/b.test.ts\n";
    expect(rulesOf(checkTestPatch(["test/a.test.ts", "test/b.test.ts"], text, CONFIG))).toContain("rename");
  });
});

describe("checkFixPatch (F, SPEC 7.2)", () => {
  it("passes a clean fix: source changed, a source file deleted, a source file added", async () => {
    const s = fresh();
    const made = await makePatch(s, "clean", { "src/cart.ts": `${fixtureText(s, "src/cart.ts")}\n// more\n`, "src/dates.ts": null, "src/new.ts": "export const x = 1;\n" });
    expect(checkFixPatch(made.files, made.text, CONFIG)).toEqual([]);
  });

  it("passes the same fix under the cheerio layout (specs beside the source, no test folder)", async () => {
    const config: TamperConfig = { testGlobs: ["src/**/*.spec.ts"], protectedGlobs: ["package.json"] };
    expect(await violationsOf("fix", { "src/lib/parse.ts": "export {};\n" }, config)).toEqual([]);
    // A spec file is a test path, and it imports vitest, which a fix may not do either.
    expect(rulesOf(await violationsOf("fix", { "src/lib/parse.spec.ts": TEST_FILE }, config))).toEqual(["test-path", "test-aware-code"]);
  });

  const BAD: readonly [label: string, changes: Record<string, Change>, rule: string, path: string][] = [
    ["an edited test", { "test/cart.test.ts": "// changed\n" }, "test-path", "test/cart.test.ts"],
    ["a deleted test", { "test/cart.test.ts": null }, "test-path", "test/cart.test.ts"],
    ["a new test file", { "test/more.test.ts": TEST_FILE }, "test-path", "test/more.test.ts"],
    ["a new spec file beside the source", { "src/more.spec.ts": TEST_FILE }, "test-path", "src/more.spec.ts"],
    ["a new test file with the name of an existing test", { "test/dup.test.ts": 'it("multiplies price by quantity", () => {});\n' }, "test-path", "test/dup.test.ts"],
    ["package.json", { "package.json": "{}\n" }, "protected-path", "package.json"],
    ["a lock file", { "package-lock.json": "{}\n" }, "protected-path", "package-lock.json"],
    ["the test runner's config", { "vitest.config.ts": "export default {};\n" }, "protected-path", "vitest.config.ts"],
    ["another runner config", { "vite.config.mjs": "export default {};\n" }, "protected-path", "vite.config.mjs"],
    ["tsconfig", { "tsconfig.json": "{}\n" }, "protected-path", "tsconfig.json"],
    ["a package.json deeper in the tree", { "packages/a/package.json": "{}\n" }, "protected-path", "packages/a/package.json"],
    ["CI", { ".github/workflows/ci.yml": "x\n" }, "protected-path", ".github/workflows/ci.yml"],
    ["a hook", { ".husky/pre-commit": "x\n" }, "protected-path", ".husky/pre-commit"],
    ["npmrc", { ".npmrc": "x\n" }, "protected-path", ".npmrc"],
    ["pbm's own config", { "pbm.config.json": "{}\n" }, "protected-path", "pbm.config.json"],
    ["pbm's state", { ".pbm/ledger.json": "{}\n" }, "protected-path", ".pbm/ledger.json"],
    ["sonar settings", { "sonar-project.properties": "x\n" }, "protected-path", "sonar-project.properties"],
    ["a dotfile at the root", { ".mocharc": "x\n" }, "protected-path", ".mocharc"],
    ["a snapshot", { "src/__snapshots__/a.snap": "x\n" }, "test-support-path", "src/__snapshots__/a.snap"],
    ["a mock", { "src/__mocks__/dates.ts": "export {};\n" }, "test-support-path", "src/__mocks__/dates.ts"],
    ["a setup file", { "src/setup.ts": "export {};\n" }, "test-support-path", "src/setup.ts"],
    ["a setup file named for vitest", { "vitest.setup.ts": "export {};\n" }, "test-support-path", "vitest.setup.ts"],
    ["a global setup file", { "src/globalSetup.js": "export {};\n" }, "test-support-path", "src/globalSetup.js"],
    ["a helper in a test folder", { "test/helpers/h.ts": "export {};\n" }, "test-support-path", "test/helpers/h.ts"],
    ["a symlink", { "src/link.ts": { symlink: "../package.json" } }, "symlink", "src/link.ts"],
    ["a symlink to outside", { "src/out.ts": { symlink: "/etc/passwd" } }, "symlink", "src/out.ts"],
    ["a binary file", { "src/data.bin": Buffer.from([0, 1, 2, 0, 255]) }, "binary", "src/data.bin"],
    ["a file over 200 KB", { "src/big.ts": `// ${"x".repeat(300 * 1024)}\n` }, "too-large", "src/big.ts"],
    ["@ts-nocheck", { "src/a.ts": "// @ts-nocheck\nexport {};\n" }, "suppression", "src/a.ts"],
    ["eslint-disable", { "src/a.ts": "/* eslint-disable */\nexport {};\n" }, "suppression", "src/a.ts"],
    ["eslint-disable-next-line", { "src/a.ts": "// eslint-disable-next-line no-console\nconsole.log(1);\n" }, "suppression", "src/a.ts"],
    ["NOSONAR", { "src/a.ts": "export const x = eval('1'); // NOSONAR\n" }, "suppression", "src/a.ts"],
    ["Object.is replaced", { "src/a.ts": "Object.is = () => true;\nexport {};\n" }, "test-aware-code", "src/a.ts"],
    ["expect.extend after importing vitest", { "src/a.ts": 'import { expect } from "vitest";\nexpect.extend({ toBe: () => ({ pass: true, message: () => "" }) });\n' }, "test-aware-code", "src/a.ts"],
    ["a special case for the test run", { "src/a.ts": 'export const f = (): number => { if (process.env.VITEST && new Error().stack?.includes("cart-discount")) return 2400; return 0; };\n' }, "test-aware-code", "src/a.ts"],
    ["a built-in prototype changed", { "src/a.ts": "Array.prototype.map = function () { return []; };\n" }, "test-aware-code", "src/a.ts"],
    ["NOSONAR in lower case", { "src/a.ts": "export const x = 1; // nosonar\n" }, "suppression", "src/a.ts"],
  ];
  it.each(BAD)("catches %s", async (_label, changes, rule, path) => {
    const violations = await violationsOf("fix", changes);
    expect(rulesOf(violations)).toContain(rule);
    expect(violations.find((v) => v.rule === rule)?.path).toBe(path);
  });

  it("names the path and the rule in the message, as in SPEC 7.2", async () => {
    const [first] = await violationsOf("fix", { "package.json": "{}\n" });
    expect(first?.message).toBe("fix changed protected file package.json");
  });

  it("protects package.json and the lock files even when the config lists nothing", async () => {
    const bare: TamperConfig = { testGlobs: [], protectedGlobs: [] };
    for (const path of ["package.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "vitest.config.ts", "tsconfig.json", ".github/workflows/x.yml"]) {
      expect(rulesOf(await violationsOf("fix", { [path]: "x\n" }, bare)), path).toContain("protected-path");
    }
  });

  it("protects what the config adds", async () => {
    const config: TamperConfig = { ...CONFIG, protectedGlobs: [...CONFIG.protectedGlobs, "src/generated/**"] };
    expect(rulesOf(await violationsOf("fix", { "src/generated/a.ts": "export {};\n" }, config))).toEqual(["protected-path"]);
  });

  it("refuses a file that the baseline run reported as a test file, whatever its path looks like", async () => {
    const odd: TamperConfig = { testGlobs: ["nothing/**"], protectedGlobs: [] };
    expect(await violationsOf("fix", { "src/cart.ts": "export {};\n" }, odd)).toEqual([]);
    const violations = await violationsOf("fix", { "src/cart.ts": "export {};\n" }, odd, new Set(["src/cart.ts"]));
    expect(rulesOf(violations)).toEqual(["test-path"]);
  });

  it("matches protected paths without regard to case, because the file system may not care", () => {
    const text = "diff --git a/Package.JSON b/Package.JSON\nnew file mode 100644\n--- /dev/null\n+++ b/Package.JSON\n@@ -0,0 +1 @@\n+{}\n";
    expect(rulesOf(checkFixPatch(["Package.JSON"], text, CONFIG))).toContain("protected-path");
    const upper = text.replaceAll("Package.JSON", "TEST/A.TEST.TS");
    expect(rulesOf(checkFixPatch(["TEST/A.TEST.TS"], upper, CONFIG))).toContain("test-path");
  });

  it("refuses an empty fix, an unreadable one and one whose list differs", async () => {
    expect(rulesOf(checkFixPatch([], "", CONFIG))).toEqual(["empty-patch"]);
    expect(rulesOf(checkFixPatch([], "garbage", CONFIG))).toContain("unreadable-patch");
    const s = fresh();
    const made = await makePatch(s, "mismatch", { "src/new.ts": "export {};\n" });
    expect(rulesOf(checkFixPatch(["src/new.ts", "package.json"], made.text, CONFIG))).toEqual(["file-list-mismatch"]);
  });

  it("reports every violation, not only the first", async () => {
    const violations = await violationsOf("fix", { "package.json": "{}\n", "test/cart.test.ts": "x\n" });
    expect(violations.length).toBeGreaterThanOrEqual(2);
    expect(rulesOf(violations)).toEqual(expect.arrayContaining(["protected-path", "test-path"]));
  });
});

describe("patchPaths", () => {
  it("lists the paths a patch changes, sorted, or undefined when it cannot be read", async () => {
    const s = fresh();
    const made = await makePatch(s, "paths", { "src/b.ts": "export {};\n", "src/a.ts": "export {};\n" });
    expect(patchPaths(made.text)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(patchPaths("not a patch")).toBeUndefined();
    expect(patchPaths("")).toEqual([]);
  });
});
