import { describe, expect, it } from "vitest";
import { defuseReferences } from "../../../src/roles/references.js";
import { publishTexts } from "../../../src/roles/reporter.js";

/** The text outside fenced blocks and inline code spans, found without the code under test. */
function outsideCode(text: string): string {
  let fence = 0;
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    const ticks = line.length - line.trimStart().length === 0 ? line.length - line.replace(/^`+/, "").length : 0;
    if (fence === 0 && ticks >= 3) {
      fence = ticks;
    } else if (fence > 0 && ticks >= fence && line.replaceAll("`", "") === "") {
      fence = 0;
    } else if (fence === 0 && !line.startsWith("<!-- pbm:key=")) {
      kept.push(line.replace(/`[^`]*`/g, ""));
    }
  }
  return kept.join("\n");
}

const SHAPES = [/gh-\d/i, /#\d/, /@\w/, /github\.com/i];

describe("defuseReferences", () => {
  const table: [string, string, string][] = [
    ["gh key", "see gh-3237 now", "see gh 3237 now"],
    ["upper case key", "GH-3237 and Gh-5", "GH 3237 and Gh 5"],
    ["key in a test name", "a.test.ts > gh-12: .attr(...)", "a.test.ts > gh 12: .attr(...)"],
    ["hash number", "fixes #12", "fixes no. 12"],
    ["title with hash and mention", "#5 and @bob", "no. 5 and bob"],
    ["owner repo hash", "o/r#7", "o/r no. 7"],
    ["owner repo sha", "o/r@0123abc", "o/r at 0123abc"],
    ["issue url", "see https://github.com/o/r/issues/5.", "see `https://github.com/o/r/issues/5.`"],
    ["pull url, mixed case", "HTTPS://GitHub.com/o/r/pull/5 x", "`HTTPS://GitHub.com/o/r/pull/5` x"],
    ["not a key", "high-5 and a-gh-2", "high-5 and a-gh 2"],
    ["other host", "https://github.com.example.org/x", "https://github.com.example.org/x"],
    ["inline code stays", "`gh-3237` and gh-3237", "`gh-3237` and gh 3237"],
    ["double backtick span stays", "``a ` #1`` #2", "``a ` #1`` no. 2"],
    ["unmatched backtick is text", "` #1", "` no. 1"],
    ["fence stays", "a #1\n```\n#2 @x gh-3\n```\n#4", "a no. 1\n```\n#2 @x gh-3\n```\nno. 4"],
    ["a shorter fence does not close a longer one", "````text\n```\n#2\n````\n#3", "````text\n```\n#2\n````\nno. 3"],
    ["tilde fence is not closed by backticks", "~~~\n```\n#2\n~~~\n#3", "~~~\n```\n#2\n~~~\nno. 3"],
    ["marker stays", "<!-- pbm:key=gh-3237 night=2026-01-01 -->\n\n#1", "<!-- pbm:key=gh-3237 night=2026-01-01 -->\n\nno. 1"],
  ];
  for (const [name, input, expected] of table) {
    it(name, () => {
      expect(defuseReferences(input)).toBe(expected);
    });
  }

  it("is stable when applied twice", () => {
    for (const [, input] of table) {
      const once = defuseReferences(input);
      expect(defuseReferences(once)).toBe(once);
    }
  });

  it("treats a commit message as plain text: code protects nothing", () => {
    expect(defuseReferences("`gh-3\n```\n#4\n```", { markdown: false })).toBe("`gh 3\n```\nno. 4\n```");
  });

  it("stays fast on many unmatched backtick runs", () => {
    const hostile = Array.from({ length: 3000 }, (_, i) => "`".repeat(i + 1)).join(" a ");
    expect(defuseReferences(hostile)).toBe(hostile);
  });
});

describe("the texts of a fork night", () => {
  const hostile = "gh-12: it ```\n#5 and @bob https://github.com/cheeriojs/cheerio/pull/9 o/r#3 o/r@abcdef1";
  const input = {
    key: "gh-3237",
    nightId: "2026-05-01T00-00-00Z",
    marker: "<!-- pbm:key=gh-3237 night=2026-05-01T00-00-00Z -->",
    url: "https://github.com/cheeriojs/cheerio/issues/3237",
    rules: [{ id: "P1", pass: true, detail: `cheerio.test.ts > ${hostile}` }],
    redOutput: `FAIL cheerio > ${hostile}\n\`\`\`\n#6 @eve\n`,
    title: `Fails on ${hostile}`,
    files: [{ path: "src/a.ts", added: 1, removed: 0 }],
    attempt: 1,
    maxAttempts: 3,
    redact: (text: string): string => text,
  };

  it("leave no reference shape outside code, and keep the marker", () => {
    const texts = publishTexts({ ...input, fork: { targetRepo: "cheeriojs/cheerio" } });
    expect(texts.message).toBe("fix: issue 3237\n\nProof by Morning draft fix for issue 3237 of cheeriojs/cheerio (night 2026-05-01T00-00-00Z). The bug report is linked in the pull request.");
    expect(texts.title.startsWith("fix: Fails on ")).toBe(true);
    expect(texts.title.endsWith(" (issue 3237)")).toBe(true);
    expect(texts.body.split("\n")[0]).toBe(input.marker);
    for (const [where, text] of [["message", texts.message], ["title", texts.title], ["body", texts.body]] as const) {
      for (const shape of SHAPES) {
        expect(outsideCode(text), `${where} ${String(shape)}`).not.toMatch(shape);
      }
    }
  });

  it("change nothing without publish.github", () => {
    const texts = publishTexts(input);
    expect(texts.message).toBe(`fix: gh-3237\n\nProof by Morning draft fix for gh-3237 (night ${input.nightId}). The bug report is linked in the pull request.`);
    expect(texts.title.startsWith("fix: gh-3237 ")).toBe(true);
    expect(texts.body).toContain(`Bug report: ${input.url}`);
    expect(texts.body).toContain("#5");
  });
});
