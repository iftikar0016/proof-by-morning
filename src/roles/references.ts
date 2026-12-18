// GitHub reads some text as a reference to an issue or a commit, or as a mention, and leaves a "mentioned this" entry there. In a
// fork that resolves to the parent project. `defuseReferences` is the one place that removes such text, one linear scan, no regular
// expression.

export interface DefuseOptions {
  /** False for text that is not Markdown (a commit message): there a fence or a code span protects nothing. Default true. */
  readonly markdown?: boolean;
}

interface Fence {
  readonly char: string;
  readonly length: number;
}

interface Run {
  readonly start: number;
  readonly length: number;
}

const MARKER_OPEN = "<!-- pbm:key=";

function isDigit(char: string | undefined): boolean {
  return char !== undefined && char >= "0" && char <= "9";
}

function isWord(char: string | undefined): boolean {
  if (char === undefined) {
    return false;
  }
  return isDigit(char) || (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || char === "_";
}

/** The length of the run of `char` that starts at `from`. */
function runLength(text: string, from: number, char: string): number {
  let end = from;
  while (text[end] === char) {
    end += 1;
  }
  return end - from;
}

function indentOf(line: string): number {
  let n = 0;
  while (n < line.length && line[n] === " ") {
    n += 1;
  }
  return n;
}

function opensFence(line: string): Fence | undefined {
  const indent = indentOf(line);
  const char = line[indent];
  if (indent > 3 || (char !== "`" && char !== "~")) {
    return undefined;
  }
  const length = runLength(line, indent, char);
  // A backtick run with a backtick after it on the line is a code span, not a fence.
  if (length < 3 || (char === "`" && line.indexOf("`", indent + length) >= 0)) {
    return undefined;
  }
  return { char, length };
}

function closesFence(line: string, fence: Fence): boolean {
  const indent = indentOf(line);
  if (indent > 3 || line[indent] !== fence.char) {
    return false;
  }
  const length = runLength(line, indent, fence.char);
  return length >= fence.length && line.slice(indent + length).trim() === "";
}

function backtickRuns(line: string): Run[] {
  const runs: Run[] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      const length = runLength(line, i, "`");
      runs.push({ start: i, length });
      i += length;
    } else {
      i += 1;
    }
  }
  return runs;
}

/** The end of a github.com address that starts at `from`, or -1 when there is none. */
function githubUrlEnd(text: string, from: number): number {
  const head = text.slice(from, from + 8).toLowerCase();
  let p = from;
  if (head.startsWith("https://")) {
    p += 8;
  } else if (head.startsWith("http://")) {
    p += 7;
  }
  if (text.slice(p, p + 4).toLowerCase() === "www.") {
    p += 4;
  }
  if (text.slice(p, p + 10).toLowerCase() !== "github.com") {
    return -1;
  }
  const after = text[p + 10];
  if (after !== undefined && !"/:?#".includes(after) && !isStop(after)) {
    return -1;
  }
  let end = p + 10;
  while (end < text.length && !isStop(text[end] ?? "")) {
    end += 1;
  }
  return end;
}

function isStop(char: string): boolean {
  return char === " " || char === "\t" || char === "\r" || char === "\n" || "`<>()[]\"".includes(char);
}

/** Text outside code: the reference shapes taken apart. */
function defuseSegment(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const char = text[i] ?? "";
    const prev = text[i - 1];
    if (char === "<" && text.startsWith(MARKER_OPEN, i)) {
      const end = text.indexOf("-->", i);
      if (end >= 0) {
        out += text.slice(i, end + 3);
        i = end + 3;
        continue;
      }
    }
    if ((char === "h" || char === "H" || char === "w" || char === "W" || char === "g" || char === "G") && !isWord(prev) && prev !== "." && prev !== "-" && prev !== "/") {
      const end = githubUrlEnd(text, i);
      if (end > i) {
        out += `\`${text.slice(i, end)}\``;
        i = end;
        continue;
      }
    }
    if ((char === "g" || char === "G") && (text[i + 1] === "h" || text[i + 1] === "H") && text[i + 2] === "-" && isDigit(text[i + 3]) && !isWord(prev)) {
      out += `${text.slice(i, i + 2)} `;
      i += 3;
      continue;
    }
    if (char === "#" && isDigit(text[i + 1])) {
      out += isWord(prev) ? " no. " : "no. ";
      i += 1;
      continue;
    }
    if (char === "@" && isWord(text[i + 1])) {
      out += isWord(prev) ? " at " : "";
      i += 1;
      continue;
    }
    out += char;
    i += 1;
  }
  return out;
}

/** One line of Markdown: inline code spans stay, the text between them is defused. */
function defuseLine(line: string): string {
  const runs = backtickRuns(line);
  // A span ends at the next run of exactly as many backticks; found from the right, so the scan stays linear.
  const closer: (number | undefined)[] = [];
  const latest = new Map<number, number>();
  let r = runs.length - 1;
  while (r >= 0) {
    const length = runs[r]?.length ?? 0;
    closer[r] = latest.get(length);
    latest.set(length, r);
    r -= 1;
  }
  let out = "";
  let pos = 0;
  let k = 0;
  while (k < runs.length) {
    const close = closer[k];
    const open = runs[k];
    const end = close === undefined ? undefined : runs[close];
    if (close === undefined || open === undefined || end === undefined) {
      k += 1;
      continue;
    }
    out += defuseSegment(line.slice(pos, open.start)) + line.slice(open.start, end.start + end.length);
    pos = end.start + end.length;
    k = close + 1;
  }
  return out + defuseSegment(line.slice(pos));
}

/**
 * `text` with everything GitHub reads as a reference taken out of it: `gh-<digits>` in any case (written "gh <digits>"), `#<digits>`
 * ("no. <digits>"), `owner/repo#<digits>`, `owner/repo@<sha>`, `@name` ("name") and an address at github.com (shown in code). Fenced
 * blocks and inline code spans stay as they are, and so does our own marker comment `<!-- pbm:key=... -->`.
 */
export function defuseReferences(text: string, options: DefuseOptions = {}): string {
  const markdown = options.markdown !== false;
  const out: string[] = [];
  let fence: Fence | undefined;
  for (const line of text.split("\n")) {
    if (!markdown) {
      out.push(defuseSegment(line));
    } else if (fence !== undefined) {
      if (closesFence(line, fence)) {
        fence = undefined;
      }
      out.push(line);
    } else {
      const opened = opensFence(line);
      if (opened === undefined) {
        out.push(defuseLine(line));
      } else {
        fence = opened;
        out.push(line);
      }
    }
  }
  return out.join("\n");
}
