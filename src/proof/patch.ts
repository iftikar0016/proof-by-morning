/**
 * A reader for the patches `GitPort.diffToPatch` writes (`git diff --binary --full-index --no-renames`,
 * `a/` and `b/` prefixes). The tamper checks (tamper.ts) decide from what this reads, so it is strict:
 * a line it does not understand is a problem, and a patch with a problem is never clean.
 */

export interface PatchFile {
  /** Path after the change (before it, for a deletion). */
  readonly path: string;
  /** The old path of a rename or copy. */
  readonly oldPath?: string;
  readonly change: "added" | "deleted" | "modified" | "renamed" | "copied";
  /** File mode after the change, as git writes it: `100644`, `100755`, `120000` (symlink), `160000` (submodule). */
  readonly mode?: string;
  readonly binary: boolean;
  /** Added lines, without the leading `+`. */
  readonly added: readonly string[];
  readonly removedLines: number;
  /** Size in bytes of this file's part of the patch. */
  readonly bytes: number;
}

export interface ParsedPatch {
  readonly files: readonly PatchFile[];
  /** Things the reader could not make sense of. Empty for a patch git wrote. */
  readonly problems: readonly string[];
}

const OCTAL = /^[0-7]{3}$/;
const SIMPLE_ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** Reads a path git quoted with C-style escapes (`"a\tb"`, `"caf\303\251"`); undefined if it is not one. */
export function unquoteGitPath(quoted: string): string | undefined {
  if (quoted.length < 2 || !quoted.startsWith('"') || !quoted.endsWith('"')) {
    return undefined;
  }
  const bytes: number[] = [];
  const inner = quoted.slice(1, -1);
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] as string;
    if (ch === '"') {
      return undefined;
    }
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = inner[i + 1];
    const octal = inner.slice(i + 1, i + 4);
    if (next !== undefined && SIMPLE_ESCAPES[next] !== undefined) {
      bytes.push(SIMPLE_ESCAPES[next]);
      i += 1;
    } else if (OCTAL.test(octal)) {
      bytes.push(Number.parseInt(octal, 8) & 0xff);
      i += 3;
    } else {
      return undefined;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/** A path as git writes it in a header: quoted, or bare to the end of the text. */
function headerPath(text: string): string | undefined {
  const bare = text.split("\t")[0] ?? "";
  return bare.startsWith('"') ? unquoteGitPath(bare) : bare;
}

function stripPrefix(path: string | undefined, prefix: "a/" | "b/"): string | undefined {
  return path !== undefined && path.startsWith(prefix) ? path.slice(2) : undefined;
}

/** The path from `diff --git a/X b/X` (the only form `--no-renames` writes), quoted or not. */
function pathFromDiffLine(rest: string): string | undefined {
  if (rest.startsWith('"')) {
    // "a/X" "b/X": find the end of the first quoted string.
    let end = -1;
    for (let i = 1; i < rest.length; i += 1) {
      if (rest[i] === "\\") {
        i += 1;
      } else if (rest[i] === '"') {
        end = i;
        break;
      }
    }
    if (end === -1) {
      return undefined;
    }
    const left = stripPrefix(unquoteGitPath(rest.slice(0, end + 1)), "a/");
    const right = stripPrefix(headerPath(rest.slice(end + 2)), "b/");
    return left !== undefined && left === right ? left : undefined;
  }
  // a/X b/X with the same X: the text is 5 characters of syntax plus two copies.
  const length = rest.length - 5;
  if (length < 1 || length % 2 !== 0) {
    return undefined;
  }
  const x = rest.slice(2, 2 + length / 2);
  return rest === `a/${x} b/${x}` ? x : undefined;
}

interface Draft {
  path: string | undefined;
  oldPath: string | undefined;
  change: PatchFile["change"];
  mode: string | undefined;
  binary: boolean;
  added: string[];
  removed: number;
  bytes: number;
  fromPath: string | undefined;
  toPath: string | undefined;
}

const MODE = /^[0-7]{6}$/;
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

/** Reads `text`. Never throws. */
export function parsePatch(text: string): ParsedPatch {
  const files: PatchFile[] = [];
  const problems: string[] = [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }

  let draft: Draft | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  let inBinary = false;

  const finish = (): void => {
    if (draft === undefined) {
      return;
    }
    const path = draft.toPath ?? draft.path;
    if (path === undefined) {
      problems.push("a file in the patch has a path that could not be read");
    } else {
      const base = { path, change: draft.change, binary: draft.binary, added: draft.added, removedLines: draft.removed, bytes: draft.bytes };
      files.push({ ...base, ...(draft.oldPath === undefined ? {} : { oldPath: draft.oldPath }), ...(draft.mode === undefined ? {} : { mode: draft.mode }) });
    }
    draft = undefined;
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      if (oldLeft > 0 || newLeft > 0) {
        problems.push("a hunk ends before its line counts are used up");
      }
      finish();
      oldLeft = 0;
      newLeft = 0;
      inBinary = false;
      const path = pathFromDiffLine(line.slice("diff --git ".length));
      draft = { path, oldPath: undefined, change: "modified", mode: undefined, binary: false, added: [], removed: 0, bytes: line.length + 1, fromPath: undefined, toPath: undefined };
      continue;
    }
    if (draft === undefined) {
      problems.push("text before the first `diff --git` line");
      break;
    }
    draft.bytes += line.length + 1;
    if (inBinary) {
      continue;
    }
    if (oldLeft > 0 || newLeft > 0) {
      const mark = line[0];
      if (mark === " ") {
        oldLeft -= 1;
        newLeft -= 1;
      } else if (mark === "-") {
        oldLeft -= 1;
        draft.removed += 1;
      } else if (mark === "+") {
        newLeft -= 1;
        draft.added.push(line.slice(1));
      } else if (mark === "\\") {
        // "\ No newline at end of file"
      } else {
        problems.push("a line inside a hunk is neither context, added nor removed");
        break;
      }
      if (oldLeft < 0 || newLeft < 0) {
        problems.push("a hunk has more lines than it says");
        break;
      }
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk !== null) {
      oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
      newLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      continue;
    }
    if (line.startsWith("\\")) {
      continue;
    }
    if (line.startsWith("new file mode ")) {
      draft.change = "added";
      draft.mode = line.slice("new file mode ".length);
    } else if (line.startsWith("deleted file mode ")) {
      draft.change = "deleted";
      draft.mode = line.slice("deleted file mode ".length);
    } else if (line.startsWith("new mode ")) {
      draft.mode = line.slice("new mode ".length);
    } else if (line.startsWith("old mode ")) {
      // Only the mode after the change matters.
    } else if (line.startsWith("rename from ") || line.startsWith("copy from ")) {
      draft.change = line.startsWith("rename") ? "renamed" : "copied";
      draft.oldPath = headerPath(line.slice(line.indexOf(" from ") + 6));
    } else if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
      draft.toPath = headerPath(line.slice(line.indexOf(" to ") + 4));
    } else if (line.startsWith("similarity index ") || line.startsWith("dissimilarity index ") || line.startsWith("index ")) {
      // Hashes and scores: nothing to check.
    } else if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      const raw = headerPath(line.slice(4));
      if (raw !== "/dev/null") {
        const path = stripPrefix(raw, line.startsWith("---") ? "a/" : "b/");
        if (path === undefined) {
          problems.push("a --- or +++ line has no a/ or b/ prefix");
        } else if (draft.path !== undefined && draft.path !== path && draft.change !== "renamed" && draft.change !== "copied") {
          problems.push("the paths in a diff header and its --- or +++ line differ");
        } else {
          draft.path ??= path;
        }
      }
    } else if (line === "GIT binary patch" || line.startsWith("Binary files ")) {
      draft.binary = true;
      inBinary = true;
    } else {
      problems.push(`a line in a file header is not one git writes: ${JSON.stringify(line.slice(0, 60))}`);
      break;
    }
    if (draft.mode !== undefined && !MODE.test(draft.mode)) {
      problems.push("a file mode is not six octal digits");
      break;
    }
  }
  if (oldLeft > 0 || newLeft > 0) {
    problems.push("the patch ends inside a hunk");
  }
  finish();
  if (files.length === 0 && problems.length === 0 && text.trim() !== "") {
    problems.push("the patch has no `diff --git` line");
  }
  return { files, problems };
}
