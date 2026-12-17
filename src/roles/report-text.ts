// Text helpers for ranking the reports (SPEC 5.4). Each one is a single linear pass over the text: no pattern here can backtrack,
// and each report's text is looked at once, so a body of 20,000 characters costs the same whatever it holds.

const WORD_BREAK = /[^\p{L}\p{N}]+/u;
const CODE_ITEM_BREAK = /[^\p{L}\p{N}_./-]+/u;
const REFERENCE_BREAK = /[\s()[\]<>"'`,;]+/;
const PATH_BREAK = /[\s()[\]<>"'`,;]+/;

/** Lower-case words of a text, letters and digits only; a word of one character is dropped. */
export function wordSet(text: string): Set<string> {
  const words = new Set<string>();
  for (const word of text.toLowerCase().split(WORD_BREAK)) {
    if (word.length >= 2) {
      words.add(word);
    }
  }
  return words;
}

/** The text inside code spans and fenced code blocks, one piece per line. */
export function codeText(text: string): string {
  const pieces: string[] = [];
  let inFence = false;
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      pieces.push(line);
      continue;
    }
    let open = line.indexOf("`");
    while (open !== -1) {
      const close = line.indexOf("`", open + 1);
      if (close === -1) {
        break;
      }
      pieces.push(line.slice(open + 1, close));
      open = line.indexOf("`", close + 1);
    }
  }
  return pieces.join("\n");
}

/** The file paths and identifiers inside code of a text, lower case. */
export function codeItems(text: string): Set<string> {
  const items = new Set<string>();
  for (const item of codeText(text).toLowerCase().split(CODE_ITEM_BREAK)) {
    if (item.length >= 2) {
      items.add(item);
    }
  }
  return items;
}

/** True when a line opens a fenced code block, or when a line looks like a stack frame (indented `at ` and `:<digits>`). */
export function hasCodeOrStack(text: string): boolean {
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```")) {
      return true;
    }
    if (trimmed.length < line.length && trimmed.startsWith("at ") && /:\d/.test(trimmed)) {
      return true;
    }
  }
  return false;
}

const TRAILING_PUNCTUATION = ".:!?*";

/** A token with trailing sentence punctuation taken off: `gh-12.` is `gh-12`. */
function unpunctuated(token: string): string {
  let end = token.length;
  while (end > 0 && TRAILING_PUNCTUATION.includes(token.charAt(end - 1))) {
    end -= 1;
  }
  return token.slice(0, end);
}

/** The words of a text that could name a report: a key, a URL or `#<number>`, each without the punctuation around it. */
export function referenceTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const raw of text.split(REFERENCE_BREAK)) {
    const token = unpunctuated(raw);
    if (token !== "") {
      tokens.push(token);
    }
  }
  return tokens;
}

/**
 * The repository paths a text names exactly: a word with a `/` or a dot, which is a file of the repository once a leading
 * `./` and a trailing `:<line>` are taken off. A bare word is never a path.
 */
export function pathsNamed(text: string, repoFiles: ReadonlySet<string>): string[] {
  const found: string[] = [];
  for (const raw of text.split(PATH_BREAK)) {
    let token = unpunctuated(raw);
    const colon = token.indexOf(":");
    if (colon !== -1) {
      token = token.slice(0, colon);
    }
    if (token.startsWith("./")) {
      token = token.slice(2);
    }
    if ((token.includes("/") || token.includes(".")) && repoFiles.has(token)) {
      found.push(token);
    }
  }
  return found;
}

/** Title similarity (SPEC 5.4 rule d): the Jaccard index is at least 0.6. An empty set is similar to nothing. */
export function similarWords(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size === 0 || b.size === 0) {
    return false;
  }
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const word of small) {
    if (large.has(word)) {
      shared += 1;
    }
  }
  const union = a.size + b.size - shared;
  return shared * 5 >= union * 3;
}

/** True when the two sets have an item in common. */
export function sharesItem(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of small) {
    if (large.has(item)) {
      return true;
    }
  }
  return false;
}
