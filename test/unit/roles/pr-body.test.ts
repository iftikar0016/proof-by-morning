import { describe, expect, it } from "vitest";
import { boundedPrBody, buildPrBody, fixFiles, MAX_BODY_CHARS } from "../../../src/roles/reporter.js";
import { redact as redactPatterns } from "../../../src/log/redact.js";

const MARKER = "<!-- pbm:key=gh-7 night=2026-12-18 -->";

const base = {
  marker: MARKER,
  url: "https://github.com/o/r/issues/7",
  rules: [
    { id: "P0", pass: true, detail: "baseline is green" },
    { id: "P1", pass: true, detail: "the new test fails on the base" },
    { id: "P5", pass: false, detail: "not checked: SonarQube is disabled in the config", notChecked: true as const },
  ],
  redOutput: "expected 1 to be 2",
  title: "Parser drops the last row",
  files: [{ path: "src/parse.ts", added: 3, removed: 1 }],
  attempt: 2,
  maxAttempts: 3,
};

const none = (text: string): string => text;
// A redaction that makes the text longer, as a placeholder for a short secret does.
const longer = (text: string): string => text.replaceAll("q", "[removed-secret]");

describe("the PR body", () => {
  it("has the marker first and the sections in order", () => {
    const body = boundedPrBody(base, none);
    expect(body.split("\n")[0]).toBe(MARKER);
    const order = ["What was wrong", "https://github.com/o/r/issues/7", "The new test, red before the fix", "expected 1 to be 2", "## Proof rules", "| P1 | pass |", "| P5 | not checked |", "Fix attempts: 2 of 3.", "separate reviewer agent", "Draft from Proof by Morning. Review before merging."];
    let at = 0;
    for (const part of order) {
      const found = body.indexOf(part, at);
      expect(found, part).toBeGreaterThanOrEqual(at);
      at = found;
    }
    expect(body.endsWith("Draft from Proof by Morning. Review before merging.")).toBe(true);
  });

  it("in a fork night names the issue as code text, with no link, closing word or reference, and says it was not sent upstream", () => {
    const body = boundedPrBody({ ...base, url: "https://github.com/cheeriojs/cheerio/issues/5410", fork: { targetRepo: "cheeriojs/cheerio", issue: 5410 } }, none);
    expect(body).toContain("`cheeriojs/cheerio issue 5410`");
    expect(body).toContain("This is a fork-only draft; it was not sent to the upstream project.");
    expect(body).not.toContain("https://github.com/cheeriojs");
    expect(body).not.toContain("cheerio#");
    expect(body).not.toMatch(/\b(fixes|closes|resolves) #/i);
    expect(body).not.toContain("#5410");
  });

  it("without a fork the body is as it was: the url, no fork line", () => {
    const body = boundedPrBody(base, none);
    expect(body).toContain("Bug report: https://github.com/o/r/issues/7");
    expect(body).not.toContain("fork");
  });

  it("names the issue title and the changed files with their line counts after the link", () => {
    const body = boundedPrBody(base, none);
    const at = body.indexOf("Bug report: https://github.com/o/r/issues/7");
    expect(body.indexOf("Issue: Parser drops the last row")).toBeGreaterThan(at);
    expect(body.indexOf("- `src/parse.ts` (+3 -1)")).toBeGreaterThan(at);
    expect(body.indexOf("## The new test")).toBeGreaterThan(body.indexOf("(+3 -1)"));
  });

  it("reads the files and counts from a fix patch", () => {
    const patch = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,3 @@\n x\n-y\n+z\n+w\n";
    expect(fixFiles(patch)).toEqual([{ path: "src/a.ts", added: 2, removed: 1 }]);
  });

  it("leaves out stack lines of node_modules from the red output", () => {
    const red = "AssertionError: expected 1 to be 2\n    at Object.<anonymous> (/work/node_modules/vitest/x.js:1:1)\n    at test (/work/test/a.test.ts:3:1)";
    const body = buildPrBody({ ...base, redOutput: red, budget: 10_000 });
    expect(body).not.toContain("node_modules");
    expect(body).toContain("expected 1 to be 2");
  });

  it("writes the separator between a file and a test name so Markdown shows it", () => {
    const body = buildPrBody({ ...base, rules: [{ id: "P1", pass: true, detail: "a.test.ts > it fails" }], budget: 10_000 });
    expect(body).toContain("a.test.ts &gt; it fails");
    expect(body).not.toContain("＞");
  });

  it("cuts the red output to 40 lines and says so", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n");
    const body = buildPrBody({ ...base, redOutput: lines, budget: 10_000 });
    expect(body).toContain("line 40");
    expect(body).not.toContain("line 41");
    expect(body).toContain("cut to 40 lines");
    expect(buildPrBody({ ...base, budget: 10_000 })).not.toContain("cut to 40 lines");
  });

  it.each([
    ["a mention", "@someone please look"],
    ["backticks", "`code` and ```fence"],
    ["html", "<img src=x onerror=alert(1)> <script>x</script>"],
    ["a javascript link", "[click](javascript:alert(1)) and ](javascript:x)"],
  ])("neutralises %s in quoted text and in the rule table", (_name, hostile) => {
    const body = boundedPrBody({ ...base, redOutput: hostile, rules: [{ id: "P1", pass: true, detail: hostile }] }, none);
    expect(body).not.toContain("@");
    const table = body.split("\n").filter((line) => line.startsWith("| P1"));
    expect(table).toHaveLength(1);
    for (const line of table) {
      expect(line).not.toMatch(/[<>`[\]]/);
      expect(line.split("|")).toHaveLength(5);
    }
  });

  it("opens a fence longer than 100 backticks in the text, and closes it", () => {
    const ticks = "`".repeat(100);
    const body = boundedPrBody({ ...base, redOutput: `a${ticks}b` }, none);
    const fences = body.split("\n").filter((line) => /^`+(text)?$/.test(line));
    expect(fences).toHaveLength(2);
    expect(fences[0]).toBe(`${"`".repeat(101)}text`);
    expect(fences[1]).toBe("`".repeat(101));
  });

  it("is at most 60,000 characters and the fence still closes, for text of 70,000 characters in any shape", () => {
    const shapes = ["q".repeat(70_000), "`".repeat(70_000), "@".repeat(70_000), `${"y".repeat(100)}\n`.repeat(700), "\u{1f600}".repeat(35_000)];
    for (const [shape, text] of shapes.entries()) {
      for (const [which, redact] of [none, (t: string): string => redactPatterns(t), longer].entries()) {
        const body = boundedPrBody({ ...base, redOutput: text, rules: [{ id: "P1", pass: true, detail: text }] }, redact);
        expect(body.length).toBeLessThanOrEqual(MAX_BODY_CHARS);
        const lines = body.split("\n");
        const open = lines.findIndex((line) => /^`{3,}text$/.test(line));
        expect(open, `shape ${shape} redaction ${which}`).toBeGreaterThan(0);
        const fence = (lines[open] ?? "").slice(0, -4);
        expect(lines.indexOf(fence, open + 1)).toBeGreaterThan(open);
        expect(body.endsWith("Draft from Proof by Morning. Review before merging.")).toBe(true);
        expect(lines[0]).toBe(MARKER);
      }
    }
  });

  it("does not split a surrogate pair where it cuts", () => {
    const body = buildPrBody({ ...base, redOutput: "\u{1f600}".repeat(100), budget: 51 });
    expect(body).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });
});
