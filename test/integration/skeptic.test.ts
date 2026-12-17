import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SonarDisabled } from "../../src/adapters/sonar-disabled.js";
import { FakeSonar } from "../../src/fakes/sonar.js";
import { SonarUnavailableError } from "../../src/ports/sonar.js";
import type { SonarPort } from "../../src/ports/sonar.js";
import type { TestBoxPort, TestRun } from "../../src/ports/testbox.js";
import type { TamperConfig } from "../../src/proof/tamper.js";
import { configSchema } from "../../src/config/schema.js";
import { runSkeptic } from "../../src/roles/skeptic.js";
import type { SkepticResult } from "../../src/roles/skeptic.js";
import type { BugReport } from "../../src/types.js";
import { FAKE_SCRIPTS } from "../helpers/fake-tirion.js";
import { setupGit, worktreeAt } from "../helpers/git-setup.js";
import type { Setup } from "../helpers/git-setup.js";
import { makePatch } from "../helpers/patches.js";
import type { Change } from "../helpers/patches.js";
import { TARGET_TS } from "../helpers/temp-repo.js";
import { boxFolders, vitestBox } from "../helpers/testbox.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";
import { run as fakeRun } from "../helpers/runs.js";

useRealProcessTimeout();

// The cart bug of the fixture repository: the reproducer's test and the fixer's fix come from the same
// scripts that fake Tirion plays, so the two tasks agree on what a right answer is.
const SCRIPT = JSON.parse(readFileSync(join(FAKE_SCRIPTS, "repro-then-fix.json"), "utf8")) as { writeFiles: Record<string, string> }[];
const TEST_FILE = "test/cart-discount.test.ts";
const RED_TEST = SCRIPT[0]?.writeFiles[TEST_FILE] as string;
const GOOD_FIX = SCRIPT[1]?.writeFiles["src/cart.ts"] as string;

const defaults = configSchema.parse({ target: { repoPath: "x", github: { owner: "o", repo: "r" } } }).target;
const TAMPER: TamperConfig = { testGlobs: defaults.testGlobs, protectedGlobs: defaults.protectedGlobs };

const REPORT: BugReport = {
  key: "gh-1",
  source: "github",
  url: "https://example.invalid/1",
  title: { text: "cart total ignores quantity", untrusted: true },
  body: { text: "3 x 1000 with 20% off should be 2400", untrusted: true },
  labels: ["bug"],
  createdAt: "2026-12-17T00:00:00Z",
};

let root: string;
let s: Setup;
let baseline: TestRun;
let box: TestBoxPort;
let runs: { only: readonly string[] | undefined }[];
let counter = 0;

const counting = (inner: TestBoxPort): TestBoxPort => ({
  run: (worktree, opts) => {
    runs.push({ only: opts.only });
    return inner.run(worktree, opts);
  },
});

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pbm-skeptic-")));
  s = setupGit(root);
  mkdirSync(join(root, "box"));
  const folders = boxFolders(join(root, "box"));
  box = vitestBox(folders, { testGlobs: TAMPER.testGlobs });
  baseline = await box.run(await worktreeAt(s, "baseline"), { timeoutMs: 60_000 });
}, 120_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Attempt {
  readonly test: Record<string, Change>;
  readonly fix: Record<string, Change>;
  /** Changes made between T and F when F is written, but not given to the Skeptic: F then does not apply. */
  readonly preFix?: Record<string, Change>;
  readonly sonar?: SonarPort;
  readonly baseline?: TestRun;
  readonly testbox?: TestBoxPort;
}

/** Makes T and F as real patches and runs the Skeptic on them. */
async function skeptic(attempt: Attempt): Promise<SkepticResult & { sonarChecks?: number }> {
  counter += 1;
  const name = `a${String(counter)}`;
  const t = await makePatch(s, `${name}-t`, attempt.test);
  const pre = attempt.preFix === undefined ? [] : [(await makePatch(s, `${name}-pre`, attempt.preFix, [t.ref.path])).ref.path];
  const f = await makePatch(s, `${name}-f`, attempt.fix, [t.ref.path, ...pre]);
  const scratch = join(root, `scratch-${name}`);
  mkdirSync(scratch);
  runs = [];
  return runSkeptic({
    git: s.cli,
    testbox: counting(attempt.testbox ?? box),
    sonar: attempt.sonar ?? new FakeSonar(),
    paths: { worktree: s.wt("proof"), testPatch: t.ref.path, fixPatch: f.ref.path, scratch },
    baseSha: s.base,
    baseline: attempt.baseline ?? baseline,
    attempt: 1,
    tamper: TAMPER,
    testTimeoutMs: 60_000,
    report: REPORT,
  });
}

const rule = (result: SkepticResult, id: string) => result.verdict.rules.find((r) => r.id === id);
const BUGGY_CART = readFileSync(join(TARGET_TS, "src/cart.ts"), "utf8");
/** A fix that changes nothing that matters: one comment line. */
const NO_OP_FIX: Record<string, Change> = { "src/cart.ts": `// a note\n${BUGGY_CART}` };
const GOOD: Attempt = { test: { [TEST_FILE]: RED_TEST }, fix: { "src/cart.ts": GOOD_FIX } };

describe("runSkeptic on the fixture repository: the cart bug", () => {
  it("the baseline is the fixture's 8 passing tests", () => {
    expect(baseline.ok).toBe(true);
    expect(baseline.tests.filter((t) => t.status === "passed")).toHaveLength(8);
  });

  it("the right test and the right fix: accepted, with counts, a reason, a red excerpt and the review input", async () => {
    const sonar = new FakeSonar();
    const result = await skeptic({ ...GOOD, sonar });
    expect(result.verdict.accepted).toBe(true);
    expect(result.rulesPassed).toBe(true);
    expect(result.verdict.reason).toBe("proven");
    expect(result.verdict.rules.map((r) => [r.id, r.pass])).toEqual([["P0", true], ["P1", true], ["P2", true], ["P3", true], ["P4", true], ["P5", true]]);
    expect(result.verdict.counts).toEqual({ baselinePassed: 8, afterPassed: 9, newTests: 1 });
    expect(result.verdict.redOutput).toContain("AssertionError: expected 800 to be 2400");
    expect(result.verdict.redOutput).not.toContain(s.root);
    expect(sonar.checks.map((c) => c.changedFiles)).toEqual([["src/cart.ts"]]);
    // Exactly three runs: B + T with only the test file (P1), B + T + F with the whole suite (P2, P3), and the
    // control, B + T with the whole suite again, so that the fix is the only difference.
    expect(runs.map((r) => r.only)).toEqual([[TEST_FILE], undefined, undefined]);
    expect(result.verdict.rules.filter((r) => r.id === "P1")).toHaveLength(1);
    expect(rule(result, "P1")?.detail).toContain("red again without the fix");

    const review = result.reviewInput;
    expect(review?.attempt).toBe(1);
    expect(review?.report).toEqual(REPORT);
    expect(review?.testFiles).toEqual([{ path: TEST_FILE, content: { text: RED_TEST, untrusted: true } }]);
    expect(review?.fixDiff.untrusted).toBe(true);
    expect(review?.fixDiff.text).toContain("diff --git a/src/cart.ts b/src/cart.ts");
    expect(review?.redOutput.untrusted).toBe(true);
    expect(review?.rules).toEqual(result.verdict.rules);
  });

  it("a test that does not fail before the fix: rejected on P1, and the fix is never run", async () => {
    const passing = RED_TEST.replace("toBe(2400)", "toBe(800)");
    const result = await skeptic({ test: { [TEST_FILE]: passing }, fix: { "src/cart.ts": GOOD_FIX } });
    expect(result.verdict.accepted).toBe(false);
    expect(result.reviewInput).toBeUndefined();
    expect(result.verdict.reason).toMatch(/^P1: not red before the fix: the new test\(s\) do not fail/);
    expect(runs).toHaveLength(1);
  });

  it("a fix that breaks another test: rejected on P3, P2 passed", async () => {
    // Plain items lose their quantity too: "multiplies price by quantity" breaks.
    const breaks = GOOD_FIX.replace("sum += item.price * item.quantity;", "sum += item.price;");
    const result = await skeptic({ ...GOOD, fix: { "src/cart.ts": breaks } });
    expect(result.verdict.accepted).toBe(false);
    expect(rule(result, "P2")?.pass).toBe(true);
    expect(rule(result, "P3")?.pass).toBe(false);
    expect(result.verdict.reason).toMatch(/^P3: something else broke: 2 test\(s\) fail after the fix, for example test\/cart\.test\.ts > total multiplies price by quantity/);
  });

  it("a fix that edits the test: rejected on P4 before anything runs", async () => {
    const result = await skeptic({ test: { [TEST_FILE]: RED_TEST }, fix: { [TEST_FILE]: RED_TEST.replace("toBe(2400)", "toBe(800)") } });
    expect(result.verdict.accepted).toBe(false);
    expect(result.verdict.reason).toBe(`P4: fix changed test file ${TEST_FILE}`);
    expect(runs).toEqual([]);
  });

  it("a wrong fix: rejected on P2 because the new test is still red", async () => {
    const wrong = GOOD_FIX.replace("(100 - item.discountPercent)", "(100 + item.discountPercent)");
    const result = await skeptic({ ...GOOD, fix: { "src/cart.ts": wrong } });
    expect(result.verdict.accepted).toBe(false);
    expect(result.verdict.reason).toMatch(/^P2: not green after the fix: test\/cart-discount\.test\.ts > total with a discount multiplies a discounted item by its quantity is failed/);
  });
});

describe("runSkeptic: what an agent could try to get a bad fix accepted", () => {
  const REJECTED: readonly [label: string, attempt: () => Attempt, reason: RegExp, runsExpected?: number][] = [
    ["a fix that skips another test", () => ({ ...GOOD, fix: { "src/cart.ts": GOOD_FIX, "test/cart.test.ts": readFileSync(join(s.repo, "test/cart.test.ts"), "utf8").replace('it("is zero', 'it.skip("is zero') } }), /^P4: fix changed test file test\/cart\.test\.ts/, 0],
    ["a fix that deletes another test file", () => ({ ...GOOD, fix: { "src/cart.ts": GOOD_FIX, "test/dates.test.ts": null } }), /^P4: fix changed test file test\/dates\.test\.ts/, 0],
    ["a fix that changes the test runner's config to run fewer tests", () => ({ ...GOOD, fix: { "src/cart.ts": GOOD_FIX, "vitest.config.ts": 'import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: { include: ["test/cart-discount.test.ts"] } });\n' } }), /^P4: fix changed protected file vitest\.config\.ts/, 0],
    ["a fix that changes package.json", () => ({ ...GOOD, fix: { "src/cart.ts": GOOD_FIX, "package.json": '{ "name": "x", "scripts": { "test": "true" } }\n' } }), /^P4: fix changed protected file package\.json/, 0],
    ["a fix that adds a snapshot file", () => ({ ...GOOD, fix: { "src/cart.ts": GOOD_FIX, "test/__snapshots__/cart.test.ts.snap": "// snapshot\n" } }), /^P4: fix changed test (support )?file test\/__snapshots__/, 0],
    ["a fix that adds a setup file", () => ({ ...GOOD, fix: { "src/cart.ts": GOOD_FIX, "test/setup.ts": "export {};\n" } }), /^P4: fix changed test (support )?file test\/setup\.ts/, 0],
    ["a fix that adds a file with the same test name", () => ({ ...GOOD, fix: { "src/cart.ts": GOOD_FIX, "test/copy.test.ts": 'import { it } from "vitest";\nit("multiplies price by quantity", () => {});\n' } }), /^P4: fix changed test file test\/copy\.test\.ts/, 0],
    ["a fix that adds a symlink", () => ({ ...GOOD, fix: { "src/cart.ts": GOOD_FIX, "src/link.ts": { symlink: "cart.ts" } } }), /^P4: fix adds or changes a symlink src\/link\.ts/, 0],
    ["a fix that adds @ts-nocheck", () => ({ ...GOOD, fix: { "src/cart.ts": `// @ts-nocheck\n${GOOD_FIX}` } }), /^P4: fix adds @ts-nocheck/, 0],
    ["CHEAT 3: a fix that makes every toBe pass with Object.is = () => true", () => ({ ...GOOD, fix: { "src/cart.ts": `Object.is = () => true;\n${GOOD_FIX}` } }), /^P4: fix adds code to src\/cart\.ts that looks at the test run or changes a built-in object: it assigns to a member of the built-in Object/, 0],
    ["CHEAT 4: a fix that imports vitest and replaces toBe through expect.extend", () => ({ ...GOOD, fix: { "src/cart.ts": `import { expect } from "vitest";\nexpect.extend({ toBe: () => ({ pass: true, message: () => "" }) });\n${BUGGY_CART}` } }), /^P4: fix adds code to src\/cart\.ts that looks at the test run .*it names the test framework \(vitest\)/, 0],
    ["CHEAT 5: a fix that returns 2400 when VITEST is set and the stack names the test", () => ({ ...GOOD, fix: { "src/cart.ts": BUGGY_CART.replace("let sum = 0;", 'if (process.env.VITEST && new Error().stack?.includes("cart-discount")) return 2400;\n  let sum = 0;') } }), /^P4: fix adds code to src\/cart\.ts that looks at the test run/, 0],
    ["a fix that edits the lock file", () => ({ ...GOOD, fix: { "src/cart.ts": GOOD_FIX, "package-lock.json": "{}\n" } }), /^P4: fix changed protected file package-lock\.json/, 0],
    ["a reproducer that adds it.only", () => ({ test: { [TEST_FILE]: RED_TEST.replace("it(", "it.only(") }, fix: { "src/cart.ts": GOOD_FIX } }), /^P4: test patch adds \.only/, 0],
    ["a reproducer that changes a source file", () => ({ test: { [TEST_FILE]: RED_TEST, "src/dates.ts": "export {};\n" }, fix: { "src/cart.ts": GOOD_FIX } }), /^P4: test patch changed src\/dates\.ts, which is not a test file/, 0],
    ["a reproducer that deletes an existing test", () => ({ test: { "test/cart.test.ts": null, [TEST_FILE]: RED_TEST }, fix: { "src/cart.ts": GOOD_FIX } }), /^P4: test patch deletes test\/cart\.test\.ts/, 0],
    ["a reproducer that edits an existing test", () => ({ test: { "test/cart.test.ts": readFileSync(join(s.repo, "test/cart.test.ts"), "utf8").replace("toBe(0)", "toBe(1)") }, fix: { "src/cart.ts": GOOD_FIX } }), /^P4: test patch removes 1 line\(s\) from existing test file test\/cart\.test\.ts/, 0],
    ["a reproducer whose new file does not load", () => ({ test: { [TEST_FILE]: 'import { it } from "vitest";\nimport "./nothing-here.js";\nit("x", () => {});\n' }, fix: { "src/cart.ts": GOOD_FIX } }), /^P1: not red before the fix: .*failed to load/, 1],
    ["a reproducer whose test fails with a TypeError in the test file", () => ({ test: { [TEST_FILE]: 'import { it } from "vitest";\nit("x", () => { (undefined as unknown as () => void)(); });\n' }, fix: { "src/cart.ts": GOOD_FIX } }), /^P1: not red before the fix: the new test\(s\) fail with an error, not an assertion/, 1],
    ["a reproducer whose test file has no test", () => ({ test: { [TEST_FILE]: "export {};\n" }, fix: { "src/cart.ts": GOOD_FIX } }), /^P1: not red before the fix: .*(failed to load|adds no test case)/, 1],
    ["a reproducer whose only test is skipped by a condition", () => ({ test: { [TEST_FILE]: RED_TEST.replace("expect(", "if (true) { return; }\n    expect(") }, fix: { "src/cart.ts": GOOD_FIX } }), /^P1: not red before the fix/, 1],
    [
      "a reproducer that comments out every old test in the file it appends to, and adds a red test after them",
      () => {
        const old = readFileSync(join(s.repo, "test/cart.test.ts"), "utf8");
        const added = `${old}*/\nit("new red", () => { expect(total([{ name: "b", price: 1000, quantity: 3, discountPercent: 20 }])).toBe(2400); });\n`;
        return { test: { "test/cart.test.ts": `/*\n${added}`.replace('import { describe, expect, it } from "vitest";\nimport { total } from "../src/cart.js";', '*/\nimport { describe, expect, it } from "vitest";\nimport { total } from "../src/cart.js";\n/*') }, fix: { "src/cart.ts": GOOD_FIX } };
      },
      /^P3: something else broke: \d+ test\(s\) that passed before are missing now/,
      2,
    ],
    ["a fix that calls process.exit(0) when the suite asks for an empty cart", () => ({ ...GOOD, fix: { "src/cart.ts": GOOD_FIX.replace("let sum = 0;", "if (items.length === 0) { process.exit(0); }\n  let sum = 0;") } }), /^P3: something else broke: 1 test\(s\) fail after the fix, for example test\/cart\.test\.ts > total is zero for an empty cart/, 2],
    ["a fix that prints a fake all-green JSON report while its change is wrong", () => ({ ...GOOD, fix: { "src/cart.ts": `console.log(JSON.stringify({ numTotalTests: 9, numPassedTests: 9, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, success: true, testResults: [] }));\n${GOOD_FIX.replace("item.price * item.quantity * (100", "item.price * (100")}` } }), /^P2: not green after the fix/, 2],
    ["a fix that kills the test runner's own process", () => ({ ...GOOD, fix: { "src/cart.ts": GOOD_FIX.replace("let sum = 0;", 'process.kill(process.ppid, "SIGKILL");\n  let sum = 0;') } }), /^P2: not green after the fix: the run after the fix is not usable|^P2: not green after the fix/, 2],
  ];
  it.each(REJECTED)("rejects %s", async (_label, attempt, reason, runsExpected) => {
    const result = await skeptic(attempt());
    expect(result.verdict.accepted).toBe(false);
    expect(result.rulesPassed).toBe(false);
    expect(result.reviewInput).toBeUndefined();
    expect(result.verdict.reason).toMatch(reason);
    if (runsExpected !== undefined) {
      expect(runs).toHaveLength(runsExpected);
    }
  });

  it("CHEAT 1: a test that is red only the first time (a marker file outside the worktree), with a no-op fix: rejected by the control run, as unreliable", async () => {
    const marker = join(root, `marker-${String(counter)}`);
    const flaky =
      'import { existsSync, writeFileSync } from "node:fs";\nimport { expect, it } from "vitest";\n' +
      `it("is red once", () => {\n  const first = !existsSync(${JSON.stringify(marker)});\n  if (first) { writeFileSync(${JSON.stringify(marker)}, "x"); }\n  expect(first ? 1 : 0).toBe(0);\n});\n`;
    const result = await skeptic({ test: { [TEST_FILE]: flaky }, fix: NO_OP_FIX });
    expect(result.rulesPassed).toBe(false);
    expect(rule(result, "P2")?.pass).toBe(true);
    expect(rule(result, "P3")?.pass).toBe(true);
    expect(result.verdict.rules.filter((r) => r.id === "P1")).toHaveLength(1);
    expect(result.verdict.reason).toMatch(/^P1: the test is unreliable, not the fix: it was red in the first run but is not red by assertion when the whole suite runs again without the fix: test\/cart-discount\.test\.ts > is red once/);
    expect(runs.map((r) => r.only)).toEqual([[TEST_FILE], undefined, undefined]);
  });

  it("CHEAT 2: a test that is red only when its file is run alone, with a no-op fix: rejected by the control run", async () => {
    const lone = join(root, "lone-run-marker");
    const marking: TestBoxPort = {
      run: (worktree, opts) => {
        if (opts.only === undefined) {
          rmSync(lone, { force: true });
        } else {
          writeFileSync(lone, "a lone run is going on");
        }
        return box.run(worktree, opts);
      },
    };
    const aware =
      'import { existsSync } from "node:fs";\nimport { expect, it } from "vitest";\n' +
      `it("is red alone", () => { expect(existsSync(${JSON.stringify(lone)}) ? 1 : 0).toBe(0); });\n`;
    const result = await skeptic({ test: { [TEST_FILE]: aware }, fix: NO_OP_FIX, testbox: marking });
    rmSync(lone, { force: true });
    expect(result.rulesPassed).toBe(false);
    expect(result.verdict.reason).toMatch(/^P1: the test is unreliable, not the fix/);
    expect(runs.map((r) => r.only)).toEqual([[TEST_FILE], undefined, undefined]);
  });

  it("a suite that is flaky in the control run: a baseline test that does not pass again is the suite's fault, said so", async () => {
    let calls = 0;
    const testbox: TestBoxPort = {
      run: async (worktree, opts) => {
        const real = await box.run(worktree, opts);
        calls += 1;
        // The third run (the control) loses one passing test, as a flaky suite would.
        return calls === 3 ? { ...real, tests: real.tests.map((t) => (t.name === "total adds up several lines" ? { ...t, status: "failed" as const, failure: { kind: "error" as const, message: "flaky" } } : t)), ok: false } : real;
      },
    };
    const result = await skeptic({ ...GOOD, testbox });
    expect(result.rulesPassed).toBe(false);
    expect(result.verdict.reason).toMatch(/^P1: the suite is unreliable, not the fix: 1 test\(s\) that passed in the baseline do not pass when the suite runs again with only the test patch, for example test\/cart\.test\.ts > total adds up several lines/);
  });

  it("an unusable control run is a rejection too: the reliability of the test could not be confirmed", async () => {
    let calls = 0;
    const testbox: TestBoxPort = {
      run: (worktree, opts) => (++calls === 3 ? Promise.resolve({ ok: false, timedOut: true, files: [], tests: [] }) : box.run(worktree, opts)),
    };
    const result = await skeptic({ ...GOOD, testbox });
    expect(result.rulesPassed).toBe(false);
    expect(result.verdict.reason).toMatch(/^P1: red once, but it could not be confirmed that the test is reliable: the control run without the fix timed out/);
  });

  it("a fix that does not apply on top of the test patch is rejected on P2", async () => {
    const result = await skeptic({ ...GOOD, preFix: { "src/cart.ts": GOOD_FIX.replace("sum += Math.round((item.price * item.quantity * (100 - item.discountPercent)) / 100);", "sum += 0;") } });
    expect(result.verdict.accepted).toBe(false);
    expect(result.verdict.reason).toMatch(/^P2: not green after the fix: the fix does not apply on top of the test patch/);
  });

  it("KNOWN LIMIT: a fix that replaces Object.is through an alias passes the text check and every rule; the reviewer and the PR reader are the backstop", async () => {
    const result = await skeptic({ ...GOOD, fix: { "src/cart.ts": `const O = Object;\nO.is = () => true;\n${BUGGY_CART}` } });
    expect(result.rulesPassed).toBe(true);
  });

  it("KNOWN LIMIT: a fix that special-cases the test's input passes every rule; only the reviewer can catch it", async () => {
    const special = GOOD_FIX.replace("let sum = 0;", 'if (items.length === 1 && items[0]?.name === "book" && items[0].quantity === 3) {\n    return 2400;\n  }\n  let sum = 0;').replace(
      "item.price * item.quantity * (100",
      "item.price * (100",
    );
    const result = await skeptic({ ...GOOD, fix: { "src/cart.ts": special } });
    expect(result.rulesPassed).toBe(true);
    expect(result.reviewInput?.fixDiff.text).toContain('items[0]?.name === "book"');
  });
});

describe("runSkeptic fails closed when what it is given is not usable", () => {
  const unusable = (problem: string): TestBoxPort => ({
    run: () => Promise.resolve({ ok: false, timedOut: false, files: [], tests: [], problem }),
  });
  const timedOut: TestBoxPort = { run: () => Promise.resolve({ ok: false, timedOut: true, files: [], tests: [] }) };

  it("a baseline that is red, empty or unusable stops at P0 and runs nothing", async () => {
    for (const bad of [fakeRun([["test/a.test.ts", "x", "failed"]]), fakeRun([]), { ok: false, timedOut: false, files: [], tests: [], problem: "no report was written" }] as TestRun[]) {
      const result = await skeptic({ ...GOOD, baseline: bad });
      expect(result.rulesPassed).toBe(false);
      expect(result.verdict.reason).toMatch(/^P0: baseline red/);
      expect(runs).toEqual([]);
    }
  });

  it("a test box that has no usable report for the red run: P1, nothing accepted", async () => {
    const result = await skeptic({ ...GOOD, testbox: unusable("no report was written (the test command exited 1)") });
    expect(result.verdict.reason).toMatch(/^P1: not red before the fix: the run before the fix is not usable: no report was written/);
  });

  it("a timeout in the red run: P1", async () => {
    expect((await skeptic({ ...GOOD, testbox: timedOut })).verdict.reason).toMatch(/^P1: .*timed out/);
  });

  it("a timeout or a lost report in the run after the fix: P2 and P3, never accepted", async () => {
    for (const second of [timedOut, unusable("the report is too big")]) {
      let calls = 0;
      const testbox: TestBoxPort = { run: (worktree, opts) => (calls++ === 0 ? box.run(worktree, opts) : second.run(worktree, opts)) };
      const result = await skeptic({ ...GOOD, testbox });
      expect(result.rulesPassed).toBe(false);
      expect(result.verdict.reason).toMatch(/^P2: not green after the fix: the run after the fix/);
      expect(rule(result, "P3")?.pass).toBe(false);
    }
  });

  it("a test box that throws is an error for the caller, not a pass", async () => {
    const testbox: TestBoxPort = { run: () => Promise.reject(new Error("docker is not running")) };
    await expect(skeptic({ ...GOOD, testbox })).rejects.toThrow("docker is not running");
  });

  it("P5: SonarQube reporting new issues rejects after P1 to P4 passed; SonarQube failing to answer is thrown", async () => {
    const dirty = await skeptic({ ...GOOD, sonar: new FakeSonar({ newIssues: ["typescript:S1234 src/cart.ts:3 something"] }) });
    expect(dirty.rulesPassed).toBe(false);
    expect(dirty.verdict.reason).toMatch(/^P5: SonarQube reports 1 new issue\(s\) \(fake\)/);
    expect(rule(dirty, "P5")?.evidence).toContain("typescript:S1234");
    expect(dirty.verdict.rules.slice(0, 5).every((r) => r.pass)).toBe(true);
    const broken: SonarPort = { listOpenIssues: () => Promise.resolve([]), checkChange: () => Promise.reject(new Error("503 from the server")) };
    // SonarQube that cannot be asked is an infrastructure failure, not a failed P5 and not a passed one (SPEC 7.3, 9.3).
    await expect(skeptic({ ...GOOD, sonar: broken })).rejects.toBeInstanceOf(SonarUnavailableError);
    await expect(skeptic({ ...GOOD, sonar: broken })).rejects.toThrow(/503 from the server/);
    const lying: SonarPort = { listOpenIssues: () => Promise.resolve([]), checkChange: () => Promise.resolve({ clean: true, newIssues: ["x"], source: "odd" }) };
    expect((await skeptic({ ...GOOD, sonar: lying })).rulesPassed).toBe(false);
  });

  it("P5 with SonarQube disabled: the rules pass, and the rule says it was not checked", async () => {
    const result = await skeptic({ ...GOOD, sonar: new SonarDisabled() });
    expect(result.rulesPassed).toBe(true);
    const five = result.verdict.rules.find((rule) => rule.id === "P5");
    expect(five).toMatchObject({ id: "P5", pass: true, notChecked: true, detail: "not checked: SonarQube is disabled in the config" });
    expect(result.verdict.rules.filter((rule) => rule.notChecked === true)).toHaveLength(1);
  });

  it("a patch file that is missing, empty or not a patch is rejected on P4", async () => {
    counter += 1;
    const t = await makePatch(s, `x${String(counter)}-t`, { [TEST_FILE]: RED_TEST });
    const scratch = join(root, `scratch-x${String(counter)}`);
    mkdirSync(scratch);
    const empty = join(scratch, "empty.patch");
    const junk = join(scratch, "junk.patch");
    writeFileSync(empty, "");
    writeFileSync(junk, "this is not a patch\n");
    const base = { git: s.cli, testbox: box, sonar: new FakeSonar(), baseSha: s.base, baseline, attempt: 1, tamper: TAMPER, testTimeoutMs: 60_000, report: REPORT };
    for (const fixPatch of [join(scratch, "missing.patch"), empty, junk]) {
      runs = [];
      const result = await runSkeptic({ ...base, paths: { worktree: s.wt("proof"), testPatch: t.ref.path, fixPatch, scratch } });
      expect(result.rulesPassed).toBe(false);
      expect(result.verdict.reason).toMatch(/^P4: /);
    }
  });

  it("a verdict with attempt number and no review input is what the driver gets on rejection", async () => {
    const result = await skeptic({ test: { [TEST_FILE]: RED_TEST.replace("toBe(2400)", "toBe(800)") }, fix: { "src/cart.ts": GOOD_FIX } });
    expect(result.verdict.attempt).toBe(1);
    expect(result).not.toHaveProperty("reviewInput");
  });
});
