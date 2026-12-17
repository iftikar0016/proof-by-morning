import { describe, expect, it } from "vitest";
import { parsePatch, unquoteGitPath } from "../../../src/proof/patch.js";

const HEADER = "diff --git a/src/a.ts b/src/a.ts\nindex 1111111111111111111111111111111111111111..2222222222222222222222222222222222222222 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n";

describe("parsePatch", () => {
  it("reads added and removed lines by the counts in the hunk, not by their first characters", () => {
    const text = `${HEADER}@@ -1,2 +1,3 @@\n keep\n--- removed line\n+++ added line\n+tail\n\\ No newline at end of file\n`;
    const parsed = parsePatch(text);
    expect(parsed.problems).toEqual([]);
    expect(parsed.files).toHaveLength(1);
    expect(parsed.files[0]).toMatchObject({ path: "src/a.ts", change: "modified", removedLines: 1, added: ["++ added line", "tail"], binary: false });
  });

  it("reads several files, new and deleted files, and modes", () => {
    const text =
      "diff --git a/n.ts b/n.ts\nnew file mode 100755\nindex 0000000..2222222\n--- /dev/null\n+++ b/n.ts\n@@ -0,0 +1 @@\n+x\n" +
      "diff --git a/d.ts b/d.ts\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/d.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\n" +
      "diff --git a/l b/l\nnew file mode 120000\nindex 0000000..3333333\n--- /dev/null\n+++ b/l\n@@ -0,0 +1 @@\n+target\n\\ No newline at end of file\n";
    const { files, problems } = parsePatch(text);
    expect(problems).toEqual([]);
    expect(files.map((f) => [f.path, f.change, f.mode])).toEqual([
      ["n.ts", "added", "100755"],
      ["d.ts", "deleted", "100644"],
      ["l", "added", "120000"],
    ]);
    expect(files[1]?.removedLines).toBe(2);
  });

  it("reads a mode change with no hunks, and a binary file", () => {
    const text =
      "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n" +
      "diff --git a/img.png b/img.png\nnew file mode 100644\nindex 0000000..2222222\nGIT binary patch\nliteral 3\nKcmZQzV*mgE00jU6\n\nliteral 0\nHcmV?d00001\n\n";
    const { files, problems } = parsePatch(text);
    expect(problems).toEqual([]);
    expect(files.map((f) => [f.path, f.mode, f.binary])).toEqual([
      ["run.sh", "100755", false],
      ["img.png", "100644", true],
    ]);
  });

  it("reads rename and copy headers, which --no-renames never writes but a hand-made patch can", () => {
    const text = "diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n";
    const { files, problems } = parsePatch(text);
    expect(problems).toEqual([]);
    expect(files[0]).toMatchObject({ path: "new.ts", oldPath: "old.ts", change: "renamed" });
    expect(parsePatch("diff --git a/o b/c\ncopy from o\ncopy to c\n").files[0]).toMatchObject({ change: "copied", oldPath: "o", path: "c" });
  });

  it("reads quoted paths", () => {
    const text = 'diff --git "a/sp\\303\\251cial\\tname.ts" "b/sp\\303\\251cial\\tname.ts"\nnew file mode 100644\n--- /dev/null\n+++ "b/sp\\303\\251cial\\tname.ts"\n@@ -0,0 +1 @@\n+x\n';
    const { files, problems } = parsePatch(text);
    expect(problems).toEqual([]);
    expect(files[0]?.path).toBe("spécial\tname.ts");
  });

  it("an empty text is an empty patch with no problem", () => {
    expect(parsePatch("")).toEqual({ files: [], problems: [] });
  });

  const BAD: readonly [string, string][] = [
    ["text before the first header", "hello\ndiff --git a/x b/x\n"],
    ["text that is not a patch", "just some words\n"],
    ["an unknown header line", "diff --git a/x b/x\nsurprise\n"],
    ["a header whose paths differ and no rename lines", "diff --git a/x b/y\nnew file mode 100644\n"],
    ["a --- line with no prefix", "diff --git a/x b/x\n--- x\n"],
    ["a --- line that names another file", "diff --git a/x b/x\n--- a/y\n"],
    ["a mode that is not octal", "diff --git a/x b/x\nnew file mode 12\n"],
    ["a hunk that is cut short", `${HEADER}@@ -1,2 +1,2 @@\n keep\n`],
    ["a line in a hunk that is not context, added or removed", `${HEADER}@@ -1,2 +1,2 @@\n keep\nwhat\n`],
    ["an empty line inside a hunk", `${HEADER}@@ -1,2 +1,2 @@\n keep\n\n`],
    ["a hunk that ends early at the next file", `${HEADER}@@ -1,3 +1,3 @@\n keep\ndiff --git a/z b/z\n`],
    ["an unquote failure", 'diff --git "a/x\\q" "b/x\\q"\n'],
    ["an unterminated quote", 'diff --git "a/x b/x\n'],
  ];
  it.each(BAD)("%s is a problem", (_label, text) => {
    expect(parsePatch(text).problems.length).toBeGreaterThan(0);
  });
});

describe("unquoteGitPath", () => {
  it.each([
    ['"a b"', "a b"],
    ['"a\\\\b"', "a\\b"],
    ['"a\\"b"', 'a"b'],
    ['"\\n\\r\\a\\b\\f\\v"', "\n\r\u0007\b\f\v"],
    ['"\\344\\270\\255"', "中"],
    ['"é"', "é"],
  ])("%s", (quoted, expected) => {
    expect(unquoteGitPath(quoted)).toBe(expected);
  });

  it.each(['"a', "a", '""x"', '"a\\q"', '"a\\3"', ""])("%j is not a quoted path", (text) => {
    expect(unquoteGitPath(text)).toBeUndefined();
  });
});
